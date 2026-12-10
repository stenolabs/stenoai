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

MAX_FILE_BYTES = 25 * 1024 * 1024
MAX_TEXT_CHARS = 300_000
# The largest .docx part we are willing to inflate: a zip bomb's declared size
# is checked before reading. Generous for text (it is XML), tiny for anything else.
MAX_DOCX_XML_BYTES = 64 * 1024 * 1024
MAX_PDF_PAGES = 2000

KINDS = {
    '.pdf': 'pdf',
    '.docx': 'docx',
    '.txt': 'text',
    '.md': 'markdown',
    '.csv': 'csv',
}

_WORD_NS = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
_CONTROL_CHARS = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')


class AttachmentError(Exception):
    """A file this chat cannot attach, with a stable code for the UI."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def supported_extensions() -> list[str]:
    return sorted(KINDS)


def _clean(text: str) -> str:
    text = _CONTROL_CHARS.sub('', text.replace('\r\n', '\n').replace('\r', '\n'))
    # Collapse runs of blank lines so page breaks and empty paragraphs do not
    # eat the character budget.
    return re.sub(r'\n{3,}', '\n\n', text).strip()


def _read_text(path: Path) -> str:
    raw = path.read_bytes()
    if raw.startswith(b'\xef\xbb\xbf'):
        raw = raw[3:]
    return raw.decode('utf-8', errors='replace')


def _read_csv(path: Path) -> str:
    # Re-emit rows as tab-separated lines: quoting noise goes away and a model
    # reads a table far better than raw commas inside quoted cells.
    text = _read_text(path)
    try:
        rows = list(csv.reader(io.StringIO(text)))
    except csv.Error:
        return text
    return '\n'.join('\t'.join(cell.strip() for cell in row) for row in rows)


def _read_pdf(path: Path) -> str:
    try:
        from pypdf import PdfReader
    except ImportError as exc:  # pragma: no cover - a packaging error
        raise AttachmentError('unsupported', 'PDF support is not available in this build.') from exc
    try:
        reader = PdfReader(str(path))
        if reader.is_encrypted:
            # Try the empty user password many "protected" PDFs use; anything
            # else needs a password we do not ask for.
            try:
                if not reader.decrypt(''):
                    raise AttachmentError('encrypted', 'This PDF is password protected.')
            except AttachmentError:
                raise
            except Exception as exc:
                raise AttachmentError('encrypted', 'This PDF is password protected.') from exc
        pages = []
        total = 0
        for index, page in enumerate(reader.pages):
            if index >= MAX_PDF_PAGES:
                break
            try:
                text = page.extract_text() or ''
            except Exception:
                # One broken page should not lose the rest of the document.
                text = ''
            pages.append(text)
            total += len(text)
            if total > MAX_TEXT_CHARS:
                break
    except AttachmentError:
        raise
    except Exception as exc:
        raise AttachmentError('unreadable', 'This PDF could not be read.') from exc
    return '\n\n'.join(pages)


def _read_docx(path: Path) -> str:
    try:
        with zipfile.ZipFile(path) as archive:
            try:
                info = archive.getinfo('word/document.xml')
            except KeyError as exc:
                raise AttachmentError('unreadable', 'This Word document has no text part.') from exc
            if info.file_size > MAX_DOCX_XML_BYTES:
                raise AttachmentError('too-large', 'This Word document is too large to read.')
            with archive.open(info) as stream:
                # Parse from the stream: no entity expansion is involved in a
                # tree parse of WordprocessingML, and iterparse keeps memory flat.
                paragraphs = []
                current: list[str] = []
                for _event, element in ElementTree.iterparse(stream, events=('end',)):
                    tag = element.tag
                    if tag == f'{_WORD_NS}t':
                        current.append(element.text or '')
                    elif tag == f'{_WORD_NS}tab':
                        current.append('\t')
                    elif tag in (f'{_WORD_NS}br', f'{_WORD_NS}cr'):
                        current.append('\n')
                    elif tag == f'{_WORD_NS}p':
                        paragraphs.append(''.join(current))
                        current = []
                        element.clear()
                        if sum(len(p) for p in paragraphs) > MAX_TEXT_CHARS:
                            break
                if current:
                    paragraphs.append(''.join(current))
    except AttachmentError:
        raise
    except (zipfile.BadZipFile, ElementTree.ParseError, OSError) as exc:
        raise AttachmentError('unreadable', 'This Word document could not be read.') from exc
    return '\n'.join(paragraphs)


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
        text = _clean(_READERS[kind](path))
    except AttachmentError:
        raise
    except OSError as exc:
        raise AttachmentError('unreadable', 'This file could not be read.') from exc
    if not text:
        raise AttachmentError('empty', 'No text was found in this file.')
    truncated = len(text) > MAX_TEXT_CHARS
    if truncated:
        text = text[:MAX_TEXT_CHARS]
    return {
        'name': path.name,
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
