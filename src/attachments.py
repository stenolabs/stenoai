"""On-device text extraction for documents attached to a chat.

A chat attachment is a file the user picks (or drops) into the composer. The
Electron main process asks this module for its text through the
``extract-attachment`` CLI command, stores that text next to the chat
sessions, and sends it to the model as reference material with later
questions. The original file is read once and never copied.

Only documents are supported: PDF (``pypdf``, pure Python), Word ``.docx``
(the ``word/document.xml`` part, read with the standard library) and plain
text (``.txt``, ``.md``, ``.csv``). File contents are data, never executed or
interpreted: a PDF's scripts, forms and embedded files are ignored, and a
``.docx`` is opened as a zip of XML. Images are not supported yet.

Caps keep a single attachment from swamping a prompt or the process:
``MAX_FILE_BYTES`` on the file, ``MAX_TEXT_CHARS`` on the extracted text
(``truncated`` says when the text was cut).
"""
from __future__ import annotations

import csv
import io
import json
import re
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree
from xml.parsers import expat

MAX_FILE_BYTES = 25 * 1024 * 1024
MAX_TEXT_CHARS = 300_000
# The largest .docx text part we are willing to inflate: a zip bomb's declared
# size is checked before reading (zipfile never inflates past it). Word splits
# text into many small runs with their own properties, so the XML of an
# ordinary long document can be a hundred times the size of its text.
MAX_DOCX_XML_BYTES = 32 * 1024 * 1024
# Display names are shown on cards and written into prompt headers.
MAX_NAME_CHARS = 120
MAX_PDF_PAGES = 2000

KINDS = {
    '.pdf': 'pdf',
    '.docx': 'docx',
    '.txt': 'text',
    '.md': 'markdown',
    '.csv': 'csv',
}

_WORD_NS = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
# Word's "Strict Open XML Document" uses the same tags under another name.
_WORD_NS_STRICT = '{http://purl.oclc.org/ooxml/wordprocessingml/main}'
_CONTROL_CHARS = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')
_NAME_NOISE = re.compile(r'[\x00-\x1f\x7f\u2028\u2029]+')


def _encodable(text: str) -> str:
    """Text that can be written as UTF-8: a damaged PDF font map, or a file name
    that is not UTF-8, yields lone surrogates, which nothing downstream takes."""
    return text.encode('utf-16', 'surrogatepass').decode('utf-16', 'replace')


def safe_name(name) -> str:
    """A file name fit for a card and a prompt header: one line, no control
    characters, bounded length. Also strips path separators a caller forgot."""
    text = _encodable(str(name or ''))
    text = text.replace('\\', '/').rsplit('/', 1)[-1]
    text = _NAME_NOISE.sub(' ', text)
    text = re.sub(r'\s+', ' ', text).strip()
    return (text or 'document')[:MAX_NAME_CHARS]


# … ‘ ’ “ ” • – — ™, no-break space, « and » in Windows-1252.
_WINDOWS_PUNCTUATION = frozenset(b'\x85\x91\x92\x93\x94\x95\x96\x97\x99\xa0\xab\xbb')


class AttachmentError(Exception):
    """A file this chat cannot attach, with a stable code for the UI."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def supported_extensions() -> list[str]:
    return sorted(KINDS)


def _clean(text: str) -> str:
    text = _CONTROL_CHARS.sub('', _encodable(text).replace('\r\n', '\n').replace('\r', '\n'))
    # Collapse runs of blank lines so page breaks and empty paragraphs do not
    # eat the character budget. Leading tabs and spaces stay: they are a
    # table's empty first cell or an indent.
    return re.sub(r'\n{3,}', '\n\n', text).strip('\n').rstrip() if text.strip() else ''


def _read_text(path: Path) -> str:
    raw = path.read_bytes()
    if raw.startswith((b'\xff\xfe', b'\xfe\xff')):
        return raw.decode('utf-16', errors='replace')
    try:
        return raw.decode('utf-8-sig')
    except UnicodeDecodeError:
        pass
    # Not clean UTF-8: a UTF-8 file with a few bad bytes, or one in the old
    # Windows encoding (Excel's plain "CSV" export), whose umlauts would all be
    # lost. Characters that only make sense as UTF-8 decide it.
    text = raw.decode('utf-8-sig', errors='replace')
    if raw.startswith(b'\xef\xbb\xbf'):
        return text
    bad = text.count('\ufffd')
    good = sum(
        1 for i, ch in enumerate(text)
        if ch > '\x7f' and ch != '\ufffd' and not _may_be_windows_text(ch, text[i + 1:i + 2])
    )
    return raw.decode('cp1252', errors='replace') if bad > 3 * good else text


def _may_be_windows_text(ch: str, following: str) -> bool:
    """Whether the bytes of this UTF-8 character also read naturally in the old
    Windows encoding: a letter and then closing punctuation or a no-break
    space, as in \u201cCaf\u00e9\u2026\u201d, with no letter right after it
    unless it is \u00c9, \u00d6, \u00dc or \u00df, which start only rare UTF-8 characters."""
    lead, *rest = ch.encode('utf-8', 'replace')
    # 0xC2 and 0xC3 start the common accented letters of UTF-8.
    return lead > 0xC3 and all(b in _WINDOWS_PUNCTUATION for b in rest) and (
        lead in b'\xc9\xd6\xdc\xdf' or not following.isalpha())


def _read_csv(path: Path) -> str:
    # Re-emit rows as tab-separated lines: quoting noise goes away and a model
    # reads a table far better than raw commas inside quoted cells.
    text = _read_text(path)
    try:
        rows = list(csv.reader(io.StringIO(text)))
    except csv.Error:
        return text
    return '\n'.join('\t'.join(' '.join(cell.split()) for cell in row) for row in rows)


def _read_pdf(path: Path) -> tuple[str, bool]:
    try:
        from pypdf import PdfReader
    except ImportError as exc:  # pragma: no cover - a packaging error
        raise AttachmentError('unsupported', 'PDF support is not available in this build.') from exc
    try:
        reader = PdfReader(str(path))
        if reader.is_encrypted:
            # Try the empty user password many "protected" PDFs use. Anything
            # else (a real password, or AES encryption, which needs the
            # `cryptography` package this build does not ship) is refused with
            # one clear message rather than a provider-style generic error.
            try:
                if not reader.decrypt(''):
                    raise AttachmentError('encrypted', 'Encrypted or password-protected PDFs are not supported yet.')
            except AttachmentError:
                raise
            except Exception as exc:
                raise AttachmentError('encrypted', 'Encrypted or password-protected PDFs are not supported yet.') from exc
        pages = []
        total = 0
        cut = False
        for index, page in enumerate(reader.pages):
            if index >= MAX_PDF_PAGES:
                cut = True
                break
            try:
                text = page.extract_text() or ''
            except Exception:
                # One broken page should not lose the rest of the document.
                text = ''
            pages.append(text)
            total += len(text)
            if total > MAX_TEXT_CHARS:
                cut = True
                break
    except AttachmentError:
        raise
    except Exception as exc:
        raise AttachmentError('unreadable', 'This PDF could not be read.') from exc
    return '\n\n'.join(pages), cut


class _PrologEnd(Exception):
    pass


def _refuse_doctype(stream) -> None:
    """Refuse XML that declares a document type before anything expands it.

    Word never writes one, and entity declarations live in it, so a crafted
    file could otherwise blow a few bytes up into gigabytes.
    """
    def doctype(*_args):
        raise AttachmentError('unreadable', 'This Word document could not be read.')

    def first_element(*_args):
        raise _PrologEnd

    parser = expat.ParserCreate()
    parser.StartDoctypeDeclHandler = doctype
    parser.StartElementHandler = first_element
    try:
        parser.ParseFile(stream)
    except _PrologEnd:
        pass


def _read_docx(path: Path) -> tuple[str, bool]:
    try:
        with zipfile.ZipFile(path) as archive:
            try:
                info = archive.getinfo('word/document.xml')
            except KeyError as exc:
                raise AttachmentError('unreadable', 'This Word document has no text part.') from exc
            if info.file_size > MAX_DOCX_XML_BYTES:
                raise AttachmentError('too-large', 'This Word document is too large to read.')
            with archive.open(info) as stream:
                _refuse_doctype(stream)
            with archive.open(info) as stream:
                paragraphs = []
                current: list[str] = []
                total = 0  # running count: the cap check stays O(1) per paragraph
                cut = False
                # Paragraph properties hold tab STOPS under the same tag name
                # as a typed tab; only the latter is text.
                in_properties = False
                for event, element in ElementTree.iterparse(stream, events=('start', 'end')):
                    tag = element.tag.replace(_WORD_NS_STRICT, _WORD_NS, 1)
                    if tag == f'{_WORD_NS}pPr':
                        in_properties = event == 'start'
                    if event == 'start':
                        continue
                    if tag == f'{_WORD_NS}t':
                        piece = element.text or ''
                        current.append(piece)
                        total += len(piece)
                    elif tag == f'{_WORD_NS}tab' and not in_properties:
                        current.append('\t')
                        total += 1
                    elif tag in (f'{_WORD_NS}br', f'{_WORD_NS}cr'):
                        current.append('\n')
                        total += 1
                    elif tag == f'{_WORD_NS}p':
                        paragraphs.append(''.join(current))
                        current = []
                        total += 1
                    # Drop each element's content once read; a long document
                    # stops at the cap.
                    element.clear()
                    if total > MAX_TEXT_CHARS:
                        cut = True
                        break
                if current:
                    paragraphs.append(''.join(current))
    except AttachmentError:
        raise
    except Exception as exc:
        # Damaged or crafted files fail in many ways (zlib.error, an encrypted
        # or unsupported zip entry, bad XML, an unknown encoding): all of them
        # must come back as the CLI's JSON refusal, not as a traceback.
        raise AttachmentError('unreadable', 'This Word document could not be read.') from exc
    return '\n'.join(paragraphs), cut


_READERS = {
    'pdf': _read_pdf,
    'docx': _read_docx,
    'text': _read_text,
    'markdown': _read_text,
    'csv': _read_csv,
}


def extract_attachment(file_path: str | Path) -> dict:
    """Extract a document's text: ``{name, kind, chars, text, truncated}``.

    Raises ``AttachmentError`` (``unsupported`` | ``missing`` | ``too-large``
    | ``empty`` | ``encrypted`` | ``unreadable``) for a file that cannot be
    attached.
    """
    path = Path(file_path)
    kind = KINDS.get(path.suffix.lower())
    if kind is None:
        allowed = ', '.join(supported_extensions())
        raise AttachmentError('unsupported', f'Only these document types can be attached: {allowed}.')
    try:
        if not path.is_file():
            raise AttachmentError('missing', 'This file could not be found.')
        size = path.stat().st_size
    except OSError as exc:
        raise AttachmentError('missing', 'This file could not be found.') from exc
    if size > MAX_FILE_BYTES:
        raise AttachmentError('too-large', f'Files up to {MAX_FILE_BYTES // (1024 * 1024)} MB can be attached.')
    try:
        read = _READERS[kind](path)
        # PDF and Word stop reading at a cap, which the length of the cleaned
        # text does not always show (a page limit, collapsed blank lines).
        raw, cut = read if isinstance(read, tuple) else (read, False)
        text = _clean(raw)
    except AttachmentError:
        raise
    except OSError as exc:
        raise AttachmentError('unreadable', 'This file could not be read.') from exc
    if not text:
        raise AttachmentError('empty', 'No text was found in this file.')
    truncated = cut or len(text) > MAX_TEXT_CHARS
    text = text[:MAX_TEXT_CHARS]
    return {
        'name': safe_name(path.name),
        'kind': kind,
        'chars': len(text),
        'text': text,
        'truncated': truncated,
    }


def run_extract_attachment(file_path: str) -> None:
    """CLI body: print one JSON object; a refusal is JSON too, exit 1."""
    try:
        result = extract_attachment(file_path)
    except AttachmentError as exc:
        print(json.dumps({'success': False, 'code': exc.code, 'error': str(exc)}), flush=True)
        sys.exit(1)
    print(json.dumps({'success': True, **result}, ensure_ascii=False), flush=True)
