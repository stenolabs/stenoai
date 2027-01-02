#!/usr/bin/env python3
"""
Simple Audio Recorder & Transcriber for Electron App

Backend script that handles:
1. Transcribing captured audio with Whisper/Parakeet
2. Summarizing with Ollama
3. Saving everything locally

Audio capture is done in the Electron renderer (Web Audio); this backend
transcribes/summarizes the resulting file. Usage (called by Electron):
    python simple_recorder.py process-streaming recording.webm --name "Session"
    python simple_recorder.py transcribe-stream   # live partials over stdin
    python simple_recorder.py process-streaming recording.wav --name "Session"
    python simple_recorder.py status
"""

import click
import asyncio
import filelock
import glob
import hashlib
import logging
import json
import os
import queue
import re
import sys
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Optional

# Force UTF-8 on stdout/stderr so emoji and non-ASCII prints don't crash under
# Windows' default cp1252 codepage. Must run before any print() in this module.
# newline="\n" disables Windows' \n -> \r\n translation: the Electron host parses
# our streaming protocol line-by-line and matches exact sentinels (e.g.
# STREAM_COMPLETE); a translated trailing \r would make those exact matches fail
# and strand the UI "in analysis". (main.js also splits CRLF-tolerantly as a
# belt-and-suspenders, but fixing it at the source covers every sentinel.)
if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", newline="\n")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace", newline="\n")
    except (AttributeError, OSError):
        pass

# Wire stdlib SSL up to an explicit operator CA or certifi before any HTTPS
# call. PyInstaller's compiled-in cert paths may not exist on a customer
# machine, so the adapter request in summarizer.py could otherwise fail with
# CERTIFICATE_VERIFY_FAILED.
from src import tls_bootstrap  # noqa: F401
# The local Ollama is always Steno's own server on 127.0.0.1, whatever
# OLLAMA_HOST or a proxy say (src/local_ollama.py). Before anything imports
# ollama, which reads OLLAMA_HOST when it is imported.
from src import local_ollama  # noqa: F401

# Import modules with graceful fallback for missing dependencies
try:
    from src.transcriber import WhisperTranscriber
except ImportError:
    WhisperTranscriber = None
    
try:
    from src.summarizer import OllamaSummarizer
except ImportError:
    OllamaSummarizer = None

from src.cloud_providers import error_text
from src.language_detect import detect_transcript_language
from src.frontmatter import join_frontmatter, opens_frontmatter, split_frontmatter
from src.note_sections import my_notes_text, transcript_line, user_notes_line

# Setup logging
logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(levelname)s - %(message)s')


class _WithoutCloudKey(logging.Formatter):
    """Some gateways repeat the key in their error text, tracebacks included."""

    def format(self, record):
        return error_text(super().format(record))


for _handler in logging.getLogger().handlers:
    _handler.setFormatter(_WithoutCloudKey('%(asctime)s - %(levelname)s - %(message)s'))
logger = logging.getLogger(__name__)

def resolve_output_language(
    configured_language: str,
    detected_language: Optional[str] = None,
    transcript_text: Optional[str] = None,
) -> str:
    """Resolve the summary/title/query output language, in strict priority order.

    1. an explicit user pin (``configured_language != "auto"``) always wins;
    2. an engine-detected language — whisper.cpp reports one; Parakeet never
       does (#283);
    3. a text-based detection over the transcript body, filling Parakeet's gap
       so an auto-mode German/French/… meeting isn't summarised in English;
    4. ``"en"`` as the final fallback when nothing above is conclusive.

    Kept module-level (the ``MeetingPipeline`` method delegates here) so the
    resolution logic is unit-testable without constructing the pipeline.
    """
    if configured_language and configured_language != "auto":
        return configured_language

    if detected_language:
        return detected_language

    if transcript_text:
        detected = detect_transcript_language(transcript_text)
        if detected:
            # Privacy: log the code only, never the transcript content.
            logger.info(
                "Detected transcript language: %s (auto mode, engine gave none)",
                detected,
            )
            return detected

    return "en"


def _apply_chinese_variant(text: Optional[str]) -> Optional[str]:
    """Convert ``text`` to the user's selected Chinese script, if any.

    whisper.cpp and Parakeet (and the summariser LLM) emit Simplified for
    Chinese; a user who picked Traditional (``zh-Hant``) gets an s2t pass here.
    A thin, never-throwing hook: non-Chinese languages, a missing OpenCC, or a
    conversion error all fall through to the input unchanged so transcription
    is never broken by variant conversion.
    """
    if not text:
        return text
    try:
        from src.config import get_config
        from src.chinese import apply_variant

        variant = get_config().get_chinese_variant()
        if variant:
            return apply_variant(text, variant)
    except Exception as e:
        logger.warning(f"Chinese variant conversion skipped: {e}")
    return text


def resolve_persisted_output_language(
    session_info: dict,
    transcript_text: Optional[str],
    fallback_configured: str,
) -> str:
    """Resolve output language for a note that already has a persisted value.

    Recovery paths (reprocess / generate-report / regen-title) reopen a saved
    note whose ``session_info`` carries an ``output_language`` from when it was
    first processed. That persisted value is only trustworthy when we can prove
    its *provenance*: it was written from a real user pin
    (``configured_language != "auto"``) or from an engine detection
    (``detected_language``, i.e. Whisper). Old Parakeet auto-mode notes instead
    persisted ``"en"`` purely from the buggy fallback (#283) with no pin and no
    engine language behind it - trusting that value would re-pin every such note
    to English forever, defeating this fix.

    So: honour the persisted value only when pin- or engine-backed; otherwise
    fall through to ``resolve_output_language`` (which re-detects from the
    transcript, then lands on "en" if inconclusive). Re-detecting a
    previously text-detected note is idempotent, so this is safe to re-run.

    Only STORED provenance may authenticate the persisted value: the caller's
    current pin must NOT retroactively legitimise a stale value it never
    produced. So a legacy note {output_language: "en"} with no stored provenance
    does not become trustworthy just because config is now pinned to "fr" - the
    current "fr" pin wins instead. ``fallback_configured`` (the caller's current
    configured language) therefore feeds ONLY the untrusted-path resolve, never
    the trust check.
    """
    stored_configured = session_info.get("configured_language")
    detected = session_info.get("detected_language")
    persisted = session_info.get("output_language")
    if persisted and ((stored_configured and stored_configured != "auto") or detected):
        return persisted
    # Untrusted persisted value: resolve fresh. Prefer a real stored pin (which
    # only reaches here when no output_language was persisted), then the
    # caller's current pin, then engine/text detection.
    return resolve_output_language(
        stored_configured or fallback_configured, detected, transcript_text
    )


# Session names that should trigger AI title regeneration after summarization.
# Covers manual placeholders (Meeting / Note / Meeting-ABC123 / Note-ABC123) and
# the auto-detect-meetings shape "<AppName> — YYYY-MM-DD HH:MM" produced by
# requestAutoRecord in app/main.js. Keep in sync if the auto-detect format changes.
_AUTO_NAMED_PATTERN = re.compile(
    r'^(?:(?:Meeting|Note)(?:-[A-Z0-9]{6})?'
    r'|.+ — \d{4}-\d{2}-\d{2} \d{2}:\d{2})$'
)

# Regex to normalize markdown headers that incorrectly start on the same line as
# the closing tag of a reasoning block (e.g. `</thought>## Summary`). This ensures
# the parser correctly splits and identifies sections. Scoped to think/thought
# tags specifically (not any HTML-like tag) so unrelated inline markup in the
# model's output can't be mistaken for a reasoning block and get a spurious
# section break inserted ahead of it.
#   Mirrored in app/main.js as REASONING_TAG_HEADER_PATTERN /
#   normalizeMarkdownForParsing (the detail-page parser). The two MUST stay
#   equivalent — see #346. Any edit here has to land there too.
_REASONING_TAG_HEADER_PATTERN = re.compile(r'(</(?:think|thought|thinking|reasoning)>)\s*(#{1,6}\s)', re.IGNORECASE)

# Opts one-off/manual diarization CLI invocations (never the normal
# per-meeting pipeline) into GPU instead of the steno-diarize sidecar's own
# power/thermal-efficient ANE default -- exactly the escape hatch
# main.swift's resolveComputeUnits() documents for "bulk backfill runs
# where throughput matters more than power/thermal efficiency". Benchmarked
# on a real ~21-minute recording (post-highContextV2 config swap): ANE
# 23.0s vs GPU 18.0s wall-clock (~1.28x), with near-identical speaker
# clusters/segment totals between the two -- a real, worthwhile win for a
# manual/background bulk run. Not wired into the normal live pipeline,
# which keeps the ANE default (see Phase 6 of the plan doc for the
# power/thermal tradeoff discussion -- that's a user-facing decision, not
# made here).
_DIARIZE_BULK_ENV = {"STENOAI_DIARIZE_COMPUTE_UNITS": "cpuAndGPU"}

def _normalize_markdown_for_parsing(md_text: str) -> str:
    """Ensure headers immediately following a reasoning tag start on a new line."""
    return _REASONING_TAG_HEADER_PATTERN.sub(r'\1\n\2', md_text)


# The sections the summary prompt asks for. The parsers here and in
# app/meeting-markdown.js read them at level two, and topics under Key Topics
# at level three.
_SUMMARY_SECTIONS = {n.lower(): n for n in ('Summary', 'Key Topics', 'Key Points', 'Action Items')}
# ASCII only, so that every match is one of the names above.
_SUMMARY_SECTION_HEADING = re.compile(
    r'\s*(#{1,6})\s+(' + '|'.join(_SUMMARY_SECTIONS) + r')\s*:?\s*', re.IGNORECASE | re.ASCII)
_HEADING = re.compile(r'\s*(#{1,6})\s+(\S.*?)\s*')
# Before Key Topics come the first headings of these names, after it the last:
# a topic may be named like a later section ('### Action Items'), never the
# section itself.
_FIRST_SECTIONS = ('Summary', 'Key Topics')


def _summary_section_choice(lines: list, outside: list) -> dict:
    """Line index -> section name of the one heading taken for each section."""
    found: dict = {}
    for i, line in enumerate(lines):
        match = _SUMMARY_SECTION_HEADING.fullmatch(line) if outside[i] else None
        if match:
            name = _SUMMARY_SECTIONS[match.group(2).lower()]
            if name not in _FIRST_SECTIONS or name not in found:
                found[name] = i
    return {i: name for name, i in found.items()}


def _summary_heading_levels_fixed(lines: list, outside: list) -> list:
    """The reply's lines with its section headings at level two.

    Small models sometimes write '### Key Points' or '# Summary:'. Each section
    is taken once: the first heading of Summary and Key Topics, the last of Key
    Points and Action Items. When Key Topics itself is at another level, the
    headings one level below it are its topics and become '### ', up to the
    next heading at its level or above. Headings in the model's reasoning or
    in a Transcript or User Notes section it repeated (``outside`` false) are
    left alone. A reply that leaves out Key Points or
    Action Items and names a topic exactly like it gets that topic as the
    section: telling them apart would mean guessing from the text.
    """
    at = _summary_section_choice(lines, outside)
    fixed = list(lines)
    topics_level = None
    for i, line in enumerate(lines):
        if i in at:
            level = len(_SUMMARY_SECTION_HEADING.fullmatch(line).group(1))
            # Always the plain name: the streamed parser reads '## Key Points:'
            # and the saved-note parser does not.
            fixed[i] = f'## {at[i]}'
            topics_level = level if at[i] == 'Key Topics' and level != 2 else None
        elif topics_level is not None and outside[i]:
            heading = _HEADING.fullmatch(line)
            if heading and len(heading.group(1)) <= topics_level:
                topics_level = None  # another section: Key Topics ended
            elif heading and len(heading.group(1)) == topics_level + 1:
                fixed[i] = f'### {heading.group(2)}'
    return fixed


def _summary_sections_joined(lines: list, fixed: list, outside: list, starts: list) -> tuple:
    """Each section once, with the text of every copy the model wrote of it.

    ``lines`` is the reply, ``fixed`` the same lines with the headings fixed.
    A heading of a section at level one or two that was not taken is a copy.
    The text below the heading taken and below each copy, up to the next
    '## ' heading, then stands below the heading taken, in the order of the
    reply. The streamed parser read every copy and the saved note only the
    last; now both read all of it. A section is left as the model wrote it
    when the text of one of its headings holds reasoning, or when Key Topics
    is written at another level, and the whole reply when it repeats a
    Transcript or User Notes section: moving lines there could split the
    reasoning or move a section into or out of the part that is left out.
    Returns the new lines, ``outside`` and ``starts``.
    """
    if any(starts):
        return fixed, outside, starts
    at = _summary_section_choice(lines, outside)
    copy_of = {}
    for i, line in enumerate(fixed):
        match = _SUMMARY_SECTION_HEADING.fullmatch(line) if outside[i] and i not in at else None
        if match and len(match.group(1)) <= 2:
            copy_of[i] = _SUMMARY_SECTIONS[match.group(2).lower()]
    heads = {**at, **copy_of}
    # The text of each heading: the lines up to the next '## ' heading.
    span: dict = {}
    owner = None
    for i, line in enumerate(fixed):
        if i in heads:
            owner = i
            span[i] = []
        elif outside[i] and re.match(r'\s*##\s', line):
            owner = None
        elif owner is not None:
            span[owner].append(i)
    joined = {}
    for i, name in at.items():
        mine = sorted(j for j, n in heads.items() if n == name)
        if len(mine) < 2:
            continue
        if any(not outside[k] or _REASONING_TAG_PATTERN.search(fixed[k]) for j in mine for k in span[j]):
            continue
        if name == 'Key Topics' and any(len(_SUMMARY_SECTION_HEADING.fullmatch(lines[j]).group(1)) != 2 for j in mine):
            continue
        joined[i] = mine
    if not joined:
        return fixed, outside, starts
    moved = set()
    for mine in joined.values():
        for j in mine:
            moved.update(span[j])
            moved.add(j)
    order = []
    for i in range(len(fixed)):
        if i in joined:
            order.append(i)
            for j in joined[i]:
                order.extend(span[j])
        elif i not in moved:
            order.append(i)
    return ([fixed[i] for i in order], [outside[i] for i in order], [starts[i] for i in order])


def _summary_topics_heading_added(lines: list, fixed: list, outside: list, starts: list) -> tuple:
    """A Key Topics heading above '### ' topics written straight under Summary.

    The prompt asks for Key Topics between Summary and Key Points or Action
    Items, and both parsers read topics only under it. When a reply leaves
    the heading out, its topics end up as subheadings of Summary. Only taken
    as topics when the reply has no Key Topics heading, one Summary that
    starts with text of its own, at least two '### ' headings after that text,
    and Key Points or Action Items as the next section; a Summary with
    subheadings of its own looks the same otherwise. ``lines`` is the reply,
    ``fixed`` the same lines with the headings fixed; the heading goes into
    both. Returns them with ``outside`` and ``starts``.
    """
    unchanged = lines, fixed, outside, starts
    names = [(i, _SUMMARY_SECTIONS[m.group(2).lower()], len(m.group(1))) for i, m in (
        (i, _SUMMARY_SECTION_HEADING.fullmatch(line)) for i, line in enumerate(lines) if outside[i]) if m]
    summaries = [i for i, name, level in names if name == 'Summary' and level <= 2]
    if any(name == 'Key Topics' for _, name, _ in names) or len(summaries) != 1:
        return unchanged
    first, topics, lead = None, 0, False
    for i in range(summaries[0] + 1, len(fixed)):
        line = fixed[i]
        if not outside[i] or _REASONING_TAG_PATTERN.search(line):
            return unchanged
        if re.match(r'\s*#{1,2}\s', line):
            section = _SUMMARY_SECTION_HEADING.fullmatch(line)
            if not section or section.group(2).lower() not in ('key points', 'action items') or topics < 2:
                return unchanged
            return (lines[:first] + ['## Key Topics'] + lines[first:], fixed[:first] + ['## Key Topics'] + fixed[first:],
                    outside[:first] + [True] + outside[first:], starts[:first] + [False] + starts[first:])
        if re.match(r'\s*###\s+\S', line):
            if not lead:
                return unchanged
            first = i if first is None else first
            topics += 1
        elif line.strip() and first is None:
            lead = True
    return unchanged


# A list item written with another marker: '* ', '+ ', '• ', '1. ' or '1) '.
_OTHER_LIST_ITEM = re.compile(r'\s*(?:[*+\u2022]|\d{1,3}[.)])\s+(\S.*)')
_THEMATIC_BREAK = re.compile(r'\s*([*_-])(?:\s*\1){2,}\s*')
# The sections whose items the parsers read as '- ' lines.
_LIST_SECTIONS = ('## Key Points', '## Action Items')


def _summary_list_items_fixed(lines: list, outside: list) -> list:
    """Items of Key Points and Action Items as '- ' items.

    Small models often write '* item' or '1. item'. The parsers here and in
    app/meeting-markdown.js read only '- ', so those sections came out empty.
    Expects the section headings already fixed; other sections and the model's
    reasoning (``outside`` false) are left alone.
    """
    fixed = list(lines)
    in_list = False
    for i, line in enumerate(lines):
        if not outside[i]:
            continue
        if re.match(r'\s*##\s', line):
            in_list = line.strip() in _LIST_SECTIONS
        elif in_list:
            item = _OTHER_LIST_ITEM.fullmatch(line)
            # '* * *' is a rule, not an item, and a line with reasoning in it
            # is left as the model wrote it.
            if item and not _THEMATIC_BREAK.fullmatch(line) and not _REASONING_TAG_PATTERN.search(line):
                fixed[i] = f'- {item.group(1)}'
    return fixed


# A topic written as a list item at the start of the line.
_TOPIC_LIST_ITEM = re.compile(r'(?:[-*+\u2022]|\d{1,3}[.)])\s+(\S.*)')


def _summary_topic_list_fixed(lines: list, outside: list) -> list:
    """Topics written as a list directly under Key Topics as '### ' topics.

    Small models sometimes list the topics instead of writing a '### ' heading
    for each, and both parsers read only '### ' topics. Only when Key Topics
    has no '### ' topic at all: then every item at the start of a line is a
    topic and the indented lines below it its text. Expects the section
    headings already fixed.
    """
    fixed = list(lines)
    start = None
    for i, line in enumerate(lines + ['## end']):
        if i < len(lines) and not outside[i]:
            continue
        if re.match(r'\s*#{1,2}\s', line):
            if start is not None:
                block = range(start + 1, i)
                if not any(outside[j] and lines[j].lstrip().startswith('### ') for j in block):
                    for j in block:
                        item = _TOPIC_LIST_ITEM.fullmatch(lines[j]) if outside[j] else None
                        if item and not _THEMATIC_BREAK.fullmatch(lines[j]) and not _REASONING_TAG_PATTERN.search(lines[j]):
                            fixed[j] = f'### {item.group(1)}'
                        elif outside[j] and lines[j][:1] in (' ', '\t'):
                            fixed[j] = lines[j].strip()
            start = i if line.strip() == '## Key Topics' else None
    return fixed


# Steno writes these two sections itself, below the model's markdown.
_RESERVED_SECTION_PATTERN = re.compile(r'##\s+(?:transcript|user notes)\s*:?', re.IGNORECASE)
_REASONING_TAG_PATTERN = re.compile(r'<(/?)(?:think|thought|thinking|reasoning)>', re.IGNORECASE)


def _summary_from_model(chunks) -> str:
    """The streamed summary as it goes into the note.

    A model that is given the transcript and the user's notes sometimes repeats
    them under '## Transcript' or '## User Notes'. In the note those would be
    taken for the real sections, so they are left out, up to the next section.
    Raises ValueError when no section with text is left, like the summarizer
    does for an empty reply, so that no caller saves an empty summary.
    """
    text = (_apply_chinese_variant(''.join(chunks)) or '').replace('\r\n', '\n').replace('\r', '\n')
    kept = []
    sections = skipping = has_text = False
    lines = _normalize_markdown_for_parsing(text.strip()).split('\n')
    # Which lines are outside the model's reasoning (counted as below) and
    # outside a Transcript or User Notes section the model repeated, which is
    # left out below up to the next '## ' heading.
    # A section heading at level one ends such a section too, other headings
    # at level one do not. ``starts`` holds, for each line outside the
    # reasoning that starts a section, whether that section is left out.
    outside, starts, depth, reserved = [], [], 0, False
    for line in lines:
        start = None
        if depth == 0:
            section = _SUMMARY_SECTION_HEADING.fullmatch(line)
            if re.match(r'\s*##\s', line) or (section and len(section.group(1)) == 1):
                reserved = _RESERVED_SECTION_PATTERN.fullmatch(line.strip()) is not None
                start = reserved
        outside.append(depth == 0 and not reserved)
        starts.append(start)
        for slash in _REASONING_TAG_PATTERN.findall(line):
            depth = max(0, depth - 1) if slash else depth + 1
    open_tags = 0
    lines, fixed, outside, starts = _summary_topics_heading_added(
        lines, _summary_heading_levels_fixed(lines, outside), outside, starts)
    fixed, outside, starts = _summary_sections_joined(lines, fixed, outside, starts)
    fixed = _summary_list_items_fixed(fixed, outside)
    for i, line in enumerate(_summary_topic_list_fixed(fixed, outside)):
        tags = _REASONING_TAG_PATTERN.findall(line)
        # A heading the fix above made a '### ' topic starts no section.
        start = starts[i] if re.match(r'\s*#{1,2}\s', line) else None
        if start is not None or re.match(r'\s*##\s', line):
            sections = True
            skipping = start if start is not None else (
                _RESERVED_SECTION_PATTERN.fullmatch(line.strip()) is not None)
        else:
            if skipping and open_tags and '/' in tags:
                skipping = False  # never drop the tag that closes the reasoning
            elif sections and not skipping and line.strip():
                has_text = True
        if skipping:
            continue
        kept.append(line)
        for slash in tags:
            open_tags = max(0, open_tags - 1) if slash else open_tags + 1
    # A reply without any heading is left as it is, as before.
    if sections and not has_text:
        raise ValueError("Model returned an empty summary")
    return '\n'.join(kept).strip()


# Shared atomic writers (tempfile + os.replace + Windows PermissionError
# retry). One implementation for the summary JSON and config.json (recorder_state.json
# is no longer written — see MeetingPipeline.state_file) and one for the summary
# Markdown — re-exported here so existing imports keep working. The canonical
# copies live in src.config because this module already imports from src (the
# reverse import would be circular).
from src.config import _atomic_write_json, _atomic_write_text  # noqa: E402
# Imported at start-up on purpose: it records the parent that started this
# process, which a stop after a broken stdout compares against.
from src._heartbeat import stop_if_orphaned  # noqa: E402


def _start_summary_heartbeat(label: str = "summarize", interval_s: int = 60, max_beats: int = 30):
    """Print ``HEARTBEAT:<label>:<n>`` lines from a daemon thread.

    Covers the silent window between "Generating summary" and the model's
    first streamed token — prompt eval of a context-capped transcript on a
    CPU-only machine can exceed the Electron inactivity watchdog's window
    with zero stdout. Capped at ``max_beats`` so a genuinely hung Ollama
    can't keep the watchdog alive forever (30 beats ≈ the old fixed 30-min
    budget). Returns a ``threading.Event``; set it to stop the beats — the
    caller stops it on the first streamed chunk, after which real output is
    the liveness signal.

    Single ``sys.stdout.write`` per line (TextIOWrapper writes are locked)
    so a beat can never tear a concurrently streamed CHUNK: line.
    """
    import threading

    stop = threading.Event()

    def _beat():
        beats = 0
        while beats < max_beats and not stop.wait(interval_s):
            beats += 1
            try:
                sys.stdout.write(f"HEARTBEAT:{label}:{beats}\n")
                sys.stdout.flush()
            except BrokenPipeError:
                # The main thread may be blocked on the summariser with no
                # timeout; a stop here is the only one that reaches it.
                stop_if_orphaned(from_thread=True)
                return

    threading.Thread(target=_beat, daemon=True, name="summary-heartbeat").start()
    return stop


class _PartHeartbeat:
    """A summary heartbeat whose cap counts per part of a long meeting.

    Working through many parts can outlast the cap of a single heartbeat on a
    slow machine although every part makes progress. ``next_part`` is a
    ``progress_callback``: it forwards to ``on_part`` and starts a fresh one.
    """

    def __init__(self, label: str, on_part):
        self._label = label
        self._on_part = on_part
        self._stop = _start_summary_heartbeat(label=label)

    def next_part(self, step: int, total: int) -> None:
        self._stop.set()
        self._on_part(step, total)
        self._stop = _start_summary_heartbeat(label=self._label)

    def set(self) -> None:
        self._stop.set()


def _emit_progress(step: int, total: int) -> None:
    """Emit a PROGRESS: line to stdout for the map-reduce summarization step."""
    if step > total:
        label = "reducing"
    else:
        label = f"{step}/{total}"
    sys.stdout.write(f"PROGRESS:summarize:{label}\n")
    sys.stdout.flush()


def _find_recording_for_stem(recordings_dir, stem: str):
    """Return the source recording whose filename stem matches ``stem``, else None.

    The recording filename stem equals the note stem (``<stem>_summary.md`` →
    ``<stem>``), with an arbitrary extension (native ``.wav``, system-audio
    ``.webm``, imported ``.m4a`` / ``.mp3``). Iterating and comparing stems keeps
    the match extension-agnostic and avoids treating ``stem`` as a glob pattern.
    Used by re-transcribe (#266) to locate the audio to re-run ASR on; returns
    None when keep-recordings was off and the source is gone (the MVP audio-gate).

    Deterministic + safe when the stem is not unique: collect ALL stem-matching
    regular files and return one only when there is EXACTLY ONE. If several files
    share the stem (e.g. a retained ``.wav`` next to an imported ``.m4a``),
    decline (return None) rather than guess the wrong source — the caller already
    surfaces ``RETRANSCRIBE_NO_AUDIO``. Symlinks are rejected (``is_symlink()``)
    to match the JS ``recording-available`` handler's ``Dirent.isFile()`` posture
    and to never re-transcribe through a symlinked recording. The app enforces
    stem uniqueness, so the ambiguity guard is defensive.
    """
    from pathlib import Path
    matches = []
    try:
        for entry in Path(recordings_dir).iterdir():
            # is_file() follows symlinks; also reject symlinks so both sides agree
            # (the JS handler's Dirent.isFile() does not follow symlinks).
            if entry.is_file() and not entry.is_symlink() and Path(entry.name).stem == stem:
                matches.append(entry)
    except (FileNotFoundError, NotADirectoryError):
        return None
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        logger.warning(
            "Re-transcribe: %d recordings share stem %r in %s; declining as ambiguous",
            len(matches), stem, recordings_dir,
        )
    return None


# Renderer-driven recordings are named ``sysaudio-<epoch ms>-<name>`` by the
# capture open() in main.js, so the stem carries the moment recording started.
_RECORDING_START_STEM = re.compile(r'^sysaudio-(\d{13})-')


def _notes_generated_automatically(config) -> bool:
    """Whether a note is written after transcription: auto-summarize is on,
    and notes were not left to be set up later ("Set up notes later" in
    setup) while the provider is the local one, which would download a model
    unasked. Any other provider writes notes as before."""
    if not config.get_auto_summarize_enabled():
        return False
    return not (config.get_ai_provider() == "local" and config.get_summaries_deferred() is True)


def _meeting_start_iso(summary_path: Path) -> str:
    """The ``date:`` to write for a note: when its meeting started (#596).

    ``date:`` is what the notes list sorts by and what the note shows as its
    time, so it must not move to whenever processing happened to finish. In
    order: the recording start encoded in the stem, the date an existing note
    at ``summary_path`` already carries (an imported file processed again),
    and only then the current time.
    """
    match = _RECORDING_START_STEM.match(summary_path.stem)
    if match:
        try:
            started = datetime.fromtimestamp(int(match.group(1)) / 1000)
        except (OverflowError, OSError, ValueError):
            started = None
        if started is not None and datetime(2020, 1, 1) <= started <= datetime.now():
            return started.isoformat()
    if summary_path.suffix == '.md' and summary_path.exists():
        try:
            existing = _parse_meeting_markdown(summary_path)['session_info'].get('processed_at')
        except Exception as e:  # an unreadable note must not block saving a new one
            logger.warning(f"Could not read the date of {summary_path}: {e}")
            existing = None
        if isinstance(existing, str) and existing:
            return existing
    return datetime.now().isoformat()


def _render_frontmatter(meta: dict) -> list[str]:
    """Render a meeting .md YAML frontmatter block (including the enclosing
    ``---`` fences) from a flat dict, with the type-specific scalar
    formatting the streaming save paths use.

    Shared by ``process_recording_streaming``, ``process_streaming`` and the
    transcription-failure writer so the frontmatter format stays in one place.
    ``bool`` is checked before ``int`` because ``bool`` is an ``int`` subclass.
    """
    lines = ['---']
    for k, v in meta.items():
        if v is None:
            lines.append(f'{k}: null')
        elif isinstance(v, bool):
            lines.append(f'{k}: {"true" if v else "false"}')
        elif isinstance(v, int):
            lines.append(f'{k}: {v}')
        elif isinstance(v, list):
            # `folders: ["id"]` — the shape _parse_meeting_markdown and
            # src/folders.py read and patch.
            lines.append(f'{k}: {json.dumps(v)}')
        else:
            escaped = str(v).replace('\\', '\\\\').replace('"', '\\"')
            lines.append(f'{k}: "{escaped}"')
    lines.append('---')
    return lines


def _persist_speaker_sidecar(output_dir, meeting_stem: str, transcript_data: dict) -> bool:
    """Write the `{stem}_speakers.json` sidecar from diarization output a
    run has ALREADY computed. Returns True when a sidecar was written.

    Every path that finishes a meeting must call this, and the reason is
    that the cost of the work is already sunk long before any of them
    decide what to do next: diarization and embedding extraction happen
    inside transcription, so by the time a path reaches its own `return`
    the clusters are sitting in `transcript_data` fully paid for. Skipping
    the write does not save anything -- it only discards the embeddings,
    and with them the meeting's entire Speakers panel, permanently once
    the source audio is gone (keep_recordings defaults off).

    Three paths used to reach a `return` without writing it, all with the
    clusters in hand:
      - MeetingPipeline.process_recording's auto-summarize gate (#258)
      - process_streaming's auto-summarize gate (the same gate, second copy)
      - reprocess --retranscribe, which re-runs the FULL transcription
        (diarization included, at full cost) and then dropped the result
    The shared symptom was that turning OFF automatic note generation
    silently turned off speaker identification too, with no setting saying
    so, no error, and no way to recover the embeddings afterwards -- the
    diarization itself ran normally and the transcript carried its speaker
    labels, so nothing on screen suggested anything had been lost.

    Deliberately NOT called from the continue-recording (`append_to`) path.
    That path folds a segment into an EXISTING note, and this sidecar is
    keyed by the segment's own audio stem, which belongs to no note --
    writing there produces exactly the orphaned sidecar that has to be
    cleaned up by hand later. Continuations keeping the original
    recording's sidecar is the correct outcome; merging a continuation's
    clusters into it is a separate piece of work (the cluster ids of two
    independent diarization runs are unrelated).
    """
    speaker_clusters = transcript_data.get("speaker_clusters") or {}
    if not speaker_clusters:
        return False
    from src.speaker_suggestions import (
        count_review_markings, read_speakers_sidecar, write_speakers_sidecar,
    )
    # Read before overwriting, purely to report what this run discards. A
    # fresh diarization numbers its clusters from SPEAKER_0 again, so every
    # marking a human made against the old ids stops describing anything --
    # carrying them forward would attach a person's statement to whichever
    # voice inherited the id. Losing them is right; losing them silently is
    # not, and they are the one thing in this file no re-run reproduces.
    # `reprocess` streams lines rather than one JSON document, so the report
    # is a warning plus one greppable stdout line, mirroring the backfill's
    # wording.
    lost = count_review_markings(read_speakers_sidecar(output_dir, meeting_stem))
    if lost["multi_speaker"] or lost["review_state"]:
        message = (
            f"{meeting_stem}: re-diarization discards "
            f"{lost['multi_speaker']} cluster(s) marked as containing multiple speakers "
            f"and {lost['review_state']} kept generic."
        )
        logger.warning("Speaker markings lost: %s", message)
        print(f"LOST_SPEAKER_MARKINGS: {message}", flush=True)
    try:
        write_speakers_sidecar(
            output_dir, meeting_stem, speaker_clusters,
            turn_manifest=transcript_data.get("turn_manifest"),
        )
    except (OSError, ValueError):
        # Speaker review is optional. A concurrent review can hold the
        # sidecar lock, and malformed internal channel data must not turn an
        # otherwise valid transcription into a failed meeting.
        logger.warning("Could not persist the optional speaker analysis.")
        return False
    return True


class MeetingPipeline:
    """Simple audio recorder and transcriber."""
    
    def __init__(self):
        # Only initialize transcriber/summarizer when needed to save memory
        self.transcriber = None
        self.summarizer = None
        # A re-run of an existing meeting (reprocess --retranscribe,
        # full-reprocess) sets this: its transcript files are then held back
        # and written by save_note_with_transcripts() together with the new
        # note, so a run that fails before (another segment, the summary, a
        # quit) or while writing leaves the old note and the old transcript
        # side by side.
        self.defer_transcript_writes = False
        self._deferred_transcript_writes: list = []

        # Directories - centralised via get_data_dirs()
        from src.config import get_data_dirs
        dirs = get_data_dirs()
        self.recordings_dir = dirs["recordings"]
        self.transcripts_dir = dirs["transcripts"]
        self.output_dir = dirs["output"]
        
        # Legacy state file. Recording state now lives in the Electron main
        # process (capture is renderer-driven) -- see the status() docstring --
        # so nothing writes recorder_state.json anymore; the old
        # save_state()/load_state() pair was removed. The only remaining uses
        # are the defensive .unlink() cleanups (here via clear_state, plus the
        # transcription-failure paths) that remove a stale file left by a
        # pre-migration build. Kept CWD-relative on purpose: a legacy build
        # wrote it CWD-relative to the backend's working dir, which
        # getBackendCwd() (app/main.js) resolves to a single, deterministic
        # location, so the cleanup reliably finds and removes that same file.
        # Routing this through get_user_data_dir() would point cleanup at the
        # wrong directory. Because nothing writes it, the CWD-relative path
        # never touches the read-only packaged bundle and cannot leak across
        # the STENOAI_USER_DATA_DIR isolation boundary (real user data goes
        # through get_data_dirs(), which honors that env var).
        self.state_file = Path("recorder_state.json")

    def _resolve_output_language(
        self,
        configured_language: str,
        detected_language: Optional[str] = None,
        transcript_text: Optional[str] = None,
    ) -> str:
        """Resolve which language should be used for summary/title/query output.

        Thin delegate to the module-level ``resolve_output_language`` so the
        priority (pin > engine-detected > text-detected > "en") lives in one
        unit-testable place.
        """
        return resolve_output_language(
            configured_language, detected_language, transcript_text
        )

    def _transcript_file_path(self, audio_path: Path) -> Path:
        """Canonical on-disk path for a meeting's transcript text file.

        Single source of truth so the normal path and the live-transcript /
        crash fallback always agree on the filename (#207).
        """
        return self.transcripts_dir / f"{audio_path.stem}_transcript.txt"

    def save_note_with_transcripts(self, write_note) -> None:
        """Write the held-back transcript files and then the note as one unit.

        With ``defer_transcript_writes`` off nothing is held back and this
        just calls ``write_note``. Otherwise each transcript file is copied
        before it is replaced, then the note is written; if any of these
        writes fails (a full disk, a file Windows keeps locked), every file
        already replaced is put back and the error is raised, so the meeting
        is left as it was rather than half old and half new. The copies use
        the ``.bak-`` naming of ``_backup_meeting_files``, so one a hard kill
        leaves behind is still removed with its meeting.
        """
        pending = getattr(self, "_deferred_transcript_writes", None) or []
        self._deferred_transcript_writes = []
        replaced = []  # (transcript path, copy of the old file or None)
        try:
            for transcript_write in pending:
                path = self._transcript_file_path(transcript_write["audio_path"])
                copies = _backup_meeting_files((path,))
                replaced.append((path, Path(copies[0]) if copies else None))
                self._write_transcript_file(**transcript_write)
                print(f"📄 Transcript saved: {path}")
            write_note()
        except BaseException:
            for path, copy in reversed(replaced):
                try:
                    if copy is None:
                        if path.exists():
                            path.unlink()
                    else:
                        os.replace(copy, path)
                except OSError as e:
                    logger.warning(f"Could not restore {path.name} (copy kept at {copy}): {e}")
            raise
        for _path, copy in replaced:
            if copy is not None:
                try:
                    copy.unlink()
                except OSError:
                    pass

    def _write_transcript_file(
        self,
        audio_path: Path,
        transcript_body: str,
        session_name: str,
        configured_language: str,
        detected_language: Optional[str] = None,
        output_language: Optional[str] = None,
    ) -> Path:
        """Format + write the transcript .txt with the standard header.

        Used by both the normal transcription path and the fallback paths so
        the file format and name stay identical (#207). Returns the path.
        """
        from src.config import get_config
        config = get_config()

        if output_language is None:
            output_language = self._resolve_output_language(
                configured_language, detected_language, transcript_text=transcript_body
            )
        detected_language_name = (
            config.get_language_name(detected_language) if detected_language else "Unknown"
        )

        transcript_path = self._transcript_file_path(audio_path)
        transcript_content = f"""Session: {session_name}
File: {audio_path.name}
Date: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}
Language setting: {config.get_language_name(configured_language)}
Detected language: {detected_language_name}
Summary output language: {config.get_language_name(output_language)}

{'='*60}

{transcript_body}
"""
        # Atomic: quitting the app stops a re-transcription, and a stop
        # mid-write must not leave a truncated transcript behind.
        _atomic_write_text(transcript_path, transcript_content)
        return transcript_path

    @staticmethod
    def _load_user_notes(session_name: str, output_dir) -> Optional[str]:
        """Load user notes file saved by Electron during recording."""
        safe_name = re.sub(r'[^a-zA-Z0-9_-]', '_', session_name)
        for candidate in [
            Path(output_dir) / f"{safe_name}_notes.txt",
            Path(output_dir) / f"{session_name}_notes.txt",
        ]:
            if candidate.exists():
                try:
                    text = candidate.read_text(encoding='utf-8').strip()
                    if text:
                        logger.info(f"Loaded user notes ({len(text)} chars)")
                        return text
                except (OSError, UnicodeDecodeError):
                    pass
                break
        return None

    @staticmethod
    def _parse_streamed_markdown(md_text: str) -> dict:
        """Parse streamed markdown summary into structured fields."""
        md_text = _normalize_markdown_for_parsing(md_text)

        summary_parts = []
        participants = []
        discussion_areas = []
        key_points = []
        action_items = []
        current_section = None
        current_topic_title = None
        current_topic_lines = []

        for line in md_text.split('\n'):
            stripped = line.strip()
            if stripped.startswith('## Summary'):
                current_section = 'summary'
            elif stripped.startswith('## Participants'):
                current_section = 'participants'
            elif stripped.startswith('## Key Topics'):
                current_section = 'topics'
            elif stripped.startswith('## Key Points'):
                current_section = 'keypoints'
            elif stripped.startswith('## Action Items'):
                current_section = 'actions'
            elif stripped.startswith('### ') and current_section == 'topics':
                if current_topic_title:
                    discussion_areas.append({"title": current_topic_title, "analysis": '\n'.join(current_topic_lines).strip()})
                current_topic_title = stripped[4:]
                current_topic_lines = []
            elif current_section == 'summary' and stripped:
                summary_parts.append(stripped)
            elif current_section == 'participants' and stripped:
                participants.extend([p.strip() for p in stripped.split(',') if p.strip()])
            elif current_section == 'topics' and current_topic_title:
                current_topic_lines.append(stripped)
            elif current_section == 'keypoints' and stripped.startswith('- '):
                key_points.append(stripped[2:])
            elif current_section == 'actions' and stripped.startswith('- '):
                action_items.append(stripped[2:].replace('[ ] ', '').replace('[x] ', ''))

        if current_topic_title:
            discussion_areas.append({"title": current_topic_title, "analysis": '\n'.join(current_topic_lines).strip()})

        return {
            "summary": ' '.join(summary_parts),
            "participants": participants,
            "discussion_areas": discussion_areas,
            "key_points": key_points,
            "action_items": action_items,
        }

    async def transcribe_audio(self, audio_file: str, session_name: str = "Recording") -> dict:
        """Transcribe audio file."""
        audio_path = Path(audio_file)

        if not audio_path.exists():
            raise FileNotFoundError(f"Audio file not found: {audio_file}")

        print(f"📝 Transcribing: {audio_path.name}")

        from src.config import get_config
        config = get_config()

        # Initialize transcriber only when needed
        if self.transcriber is None:
            self.transcriber = WhisperTranscriber(model_size=config.get_whisper_model())

        # Get configured language
        configured_language = config.get_language()
        # ASR only knows "zh" for Chinese; the Simplified/Traditional choice is
        # applied as a post-transcription conversion, not an ASR mode.
        asr_language = config.get_whisper_language()

        # Transcribe with diarisation support (stereo → [You]/[Others])
        transcript_result = self.transcriber.transcribe_diarised(audio_path, language=asr_language)

        # A transcription crash (e.g. an OOM on a long file) is not silence:
        # propagate the flag and skip writing a normal transcript file so the
        # caller preserves the audio and saves a marked, reprocessable meeting
        # instead of a fake-empty one.
        if isinstance(transcript_result, dict) and transcript_result.get("transcription_failed"):
            return {
                "audio_file": str(audio_path),
                "session_name": session_name,
                "duration_seconds": transcript_result.get("duration_seconds"),
                "configured_language": configured_language,
                "transcription_failed": True,
                "error": transcript_result.get("error") or "transcription failed",
            }

        # Handle different return types
        duration_seconds = None
        detected_language = None
        if isinstance(transcript_result, dict):
            transcript_text = transcript_result.get("text") or ""
            duration_seconds = transcript_result.get("duration_seconds")
            detected_language = transcript_result.get("detected_language")
        elif hasattr(transcript_result, 'text'):
            transcript_text = transcript_result.text
        elif isinstance(transcript_result, str):
            transcript_text = transcript_result
        else:
            transcript_text = str(transcript_result)

        # Extract diarisation fields
        is_diarised = False
        diarised_text = None
        speaker_clusters: dict = {}
        turn_manifest: list = []
        if isinstance(transcript_result, dict):
            is_diarised = transcript_result.get("is_diarised", False)
            diarised_text = transcript_result.get("diarised_text")
            speaker_clusters = transcript_result.get("speaker_clusters") or {}
            turn_manifest = transcript_result.get("turn_manifest") or []

        # Convert the transcript to the selected Chinese script (no-op otherwise).
        transcript_text = _apply_chinese_variant(transcript_text)
        diarised_text = _apply_chinese_variant(diarised_text)

        output_language = self._resolve_output_language(
            configured_language, detected_language, transcript_text=diarised_text or transcript_text
        )

        # Save transcript (use diarised text if available for the saved file)
        saved_transcript = diarised_text if diarised_text else transcript_text
        transcript_write = dict(
            audio_path=audio_path,
            transcript_body=saved_transcript,
            session_name=session_name,
            configured_language=configured_language,
            detected_language=detected_language,
            output_language=output_language,
        )
        if getattr(self, "defer_transcript_writes", False):
            if getattr(self, "_deferred_transcript_writes", None) is None:
                self._deferred_transcript_writes = []
            self._deferred_transcript_writes.append(transcript_write)
            transcript_path = self._transcript_file_path(audio_path)
        else:
            transcript_path = self._write_transcript_file(**transcript_write)
            print(f"📄 Transcript saved: {transcript_path}")

        return {
            "audio_file": str(audio_path),
            "transcript_file": str(transcript_path),
            "transcript_text": transcript_text,
            "session_name": session_name,
            "duration_seconds": duration_seconds,
            "configured_language": configured_language,
            "detected_language": detected_language,
            "is_diarised": is_diarised,
            "diarised_text": diarised_text,
            "output_language": output_language,
            "speaker_clusters": speaker_clusters,
            "turn_manifest": turn_manifest,
            # The recording was too small to transcribe: transcript_text is
            # the transcriber's message, not words (see _unusable_batch_reason
            # and the re-run paths, which refuse to save it).
            "audio_too_small": bool(
                isinstance(transcript_result, dict) and transcript_result.get("audio_too_small")
            ),
            # Fraction of audio read by usable transcription windows, worst
            # channel, or None where the backend does no windowing of its own.
            # None means "unknown", not "complete" -- see the live-transcript
            # fallback in process_streaming.
            "window_coverage": (
                transcript_result.get("window_coverage")
                if isinstance(transcript_result, dict) else None
            ),
            # There is no or hardly any text for audio that is not silent.
            "unheard_audio": bool(
                isinstance(transcript_result, dict) and transcript_result.get("unheard_audio")
            ),
        }

    def _handle_transcription_failure(
        self,
        audio_path: Path,
        session_name: str,
        transcript_data: dict,
        notes_text: Optional[str] = None,
    ) -> dict:
        """Save a marked, reprocessable meeting when transcription crashed.

        A crash (e.g. an MLX OOM on a long file) is not silence. Rather than
        summarise a fake-empty transcript and delete the recording, we:

        * **preserve** the source audio regardless of ``keep_recordings`` —
          it's the only copy and the retry material;
        * **skip** Ollama summarisation entirely;
        * write a clearly-marked ``<stem>_summary.md`` with
          ``transcription_failed`` / ``reprocessable`` / ``audio_file`` so the
          meeting surfaces honestly and can be retried later;
        * emit ``TRANSCRIPTION_FAILED:`` (for an honest error toast) alongside
          ``SAVED:`` (so the renderer still navigates to the marked meeting).
        """
        error = str(transcript_data.get("error") or "transcription failed")
        # Collapse whitespace/newlines: the error becomes a single-line YAML
        # frontmatter scalar, and a literal newline would break the round-trip
        # through _parse_meeting_markdown.
        short_error = " ".join(error.split())[:200]
        summary_path = self.output_dir / f"{audio_path.stem}_summary.md"
        processed_at = _meeting_start_iso(summary_path)
        duration_seconds = transcript_data.get("duration_seconds")
        md_meta = {
            'title': session_name,
            'date': processed_at,
            'duration_seconds': int(duration_seconds) if duration_seconds else None,
            'language': transcript_data.get("configured_language"),
            'configured_language': transcript_data.get("configured_language"),
            'detected_language': transcript_data.get("detected_language"),
            'is_diarised': False,
            'transcription_failed': True,
            'reprocessable': True,
            'audio_file': str(audio_path),
            'error': short_error,
        }
        # The note already at this path (instant stop) is readable while the
        # transcription runs: keep the space it was moved into and the short
        # live transcript it shows.
        on_disk = _read_note_edits(summary_path)
        if on_disk.get('folders'):
            md_meta['folders'] = on_disk['folders']
        kept_transcript = (on_disk.get('transcript') or '').strip()
        if kept_transcript == _SILENCE_SENTINEL:
            kept_transcript = ''
        if kept_transcript:
            md_meta['is_live_transcript'] = on_disk.get('is_live_transcript', False)
            md_meta['is_diarised'] = on_disk.get('is_diarised', False)
        md_lines = _render_frontmatter(md_meta)
        md_lines.append('')
        # Write the message under a `## Summary` heading so it survives
        # _parse_meeting_markdown (which only captures text under `## `
        # sections) and renders as the meeting's summary instead of a blank
        # note. Copy is honest about current capability: the audio is
        # preserved, but there is no in-app retry yet (tracked follow-up).
        md_lines.append('## Summary')
        md_lines.append('')
        md_lines.append(
            'Transcription failed, so no notes were generated for this recording. '
            'Your audio was preserved (not deleted), so nothing was lost.'
        )
        if kept_transcript:
            md_lines += ['', '## Transcript', '', kept_transcript]
        if notes_text:
            md_lines.append('')
            md_lines.append('## User Notes')
            md_lines.append('')
            md_lines.append(my_notes_text(notes_text))
        _atomic_write_text(summary_path, '\n'.join(md_lines))

        print(f"⚠️ Transcription failed; preserved audio: {audio_path}")
        print(f"TRANSCRIPTION_FAILED:{short_error}", flush=True)
        print(f"SAVED:{summary_path}", flush=True)

        # Clear recording state (the recording itself is done; only its
        # transcription failed) so a stale state file doesn't linger.
        state_file = Path("recorder_state.json")
        if state_file.exists():
            try:
                state_file.unlink()
            except OSError:
                pass

        return {
            "session_info": {
                "name": session_name,
                "audio_file": str(audio_path),
                # No transcript was produced, but the process CLI handlers read
                # this key unconditionally — keep it present
                # and empty so a failure doesn't KeyError and turn a graceful
                # exit into a non-zero crash.
                "transcript_file": "",
                "summary_file": str(summary_path),
                "transcription_failed": True,
                "error": short_error,
            }
        }

    async def process_recording_streaming(self, audio_file: str, session_name: str = "Recording", notes_text: Optional[str] = None) -> dict:
        """Process recording with streaming summary output via CHUNK: protocol."""
        import base64
        print(f"🔄 Processing recording: {audio_file}")

        if not audio_file:
            raise Exception("No audio file specified")

        audio_path = Path(audio_file)
        if not audio_path.exists():
            raise Exception(f"Audio file not found: {audio_file}")

        # Step 1: Transcribe
        transcript_data = await self.transcribe_audio(audio_file, session_name)

        # A transcription crash is not silence — preserve the audio and save a
        # marked, reprocessable meeting instead of summarising a fake-empty one.
        if transcript_data.get("transcription_failed"):
            return self._handle_transcription_failure(audio_path, session_name, transcript_data, notes_text)

        transcript_text = transcript_data.get("transcript_text", "")
        diarised_text = transcript_data.get("diarised_text")
        text_for_summary = diarised_text or transcript_text

        duration_seconds = transcript_data.get("duration_seconds")
        duration_minutes = int(duration_seconds / 60) if duration_seconds else 0

        if duration_seconds:
            print(f"📏 Audio duration: {duration_seconds} seconds ({int(duration_seconds)}s)")

        print(f"TRANSCRIPTION_COMPLETE:{len(transcript_text)}", flush=True)

        # Auto-summarize gate (#258): mirror process_streaming's transcript-only
        # path so this method stays consistent even though it has no live caller.
        from src.config import get_config
        gate_config = get_config()
        if not _notes_generated_automatically(gate_config):
            output_language = self._resolve_output_language(
                gate_config.get_language(),
                transcript_data.get("detected_language"),
                transcript_text=text_for_summary,
            )
            summary_path = self.output_dir / f"{audio_path.stem}_summary.md"
            processed_at = _meeting_start_iso(summary_path)
            md_meta = {
                'title': session_name,
                'date': processed_at,
                'duration_seconds': int(duration_seconds) if duration_seconds else None,
                'language': output_language,
                'configured_language': gate_config.get_language(),
                'detected_language': transcript_data.get('detected_language'),
                'is_diarised': transcript_data.get('is_diarised', False),
                'notes_generated': False,
            }
            md_lines = _render_frontmatter(md_meta)
            md_lines.append('')
            md_lines.append('## Transcript')
            md_lines.append('')
            md_lines.append(diarised_text or transcript_text)
            if notes_text:
                md_lines.append('')
                md_lines.append('## User Notes')
                md_lines.append('')
                md_lines.append(my_notes_text(notes_text))
            _atomic_write_text(summary_path, '\n'.join(md_lines))
            # Before the audio is deleted below: the sidecar is the only
            # place these embeddings survive, and this gate is about
            # skipping the SUMMARY, not about discarding diarization that
            # already ran.
            _persist_speaker_sidecar(self.output_dir, audio_path.stem, transcript_data)
            if _batch_has_gaps(transcript_data):
                logger.warning(
                    "Keeping %s: the transcript is missing part of the audio", audio_path.name
                )
            elif not gate_config.get_keep_recordings():
                try:
                    audio_path.unlink()
                except OSError:
                    pass
            print("SUMMARY_SKIPPED", flush=True)
            print(f"SAVED:{summary_path}", flush=True)
            return {
                "session_info": {
                    "name": session_name,
                    "transcript_file": str(transcript_data.get("transcript_file", "")),
                    "summary_file": str(summary_path),
                }
            }

        # Step 2: Streaming summary
        if self.summarizer is None:
            self.summarizer = OllamaSummarizer()

        from src.config import get_config
        config = get_config()
        configured_language = config.get_language()
        output_language = self._resolve_output_language(
            configured_language,
            transcript_data.get("detected_language"),
            transcript_text=text_for_summary,
        )

        print("🧠 Generating summary...", flush=True)
        streamed_chunks = []
        try:
            for chunk in self.summarizer.summarize_transcript_streaming(
                text_for_summary, duration_minutes, output_language, notes_text,
                progress_callback=_emit_progress,
            ):
                encoded = base64.b64encode(chunk.encode('utf-8')).decode('ascii')
                sys.stdout.write(f"CHUNK:{encoded}\n")
                sys.stdout.flush()
                streamed_chunks.append(chunk)
            streamed_md = _summary_from_model(streamed_chunks)
        except Exception as e:
            # Surface as STREAM_ERROR so the renderer shows the "try a smaller
            # model" recommendation (same as reprocess) rather than a generic
            # failure, then re-raise to preserve this method's existing error
            # contract for its caller.
            logger.error(f"Summarization failed: {e}")
            err_msg = str(e).replace('\n', ' ').replace('\r', ' ')
            print(f"STREAM_ERROR:{err_msg}", flush=True)
            raise

        print("STREAM_COMPLETE", flush=True)

        # Step 3: Generate title. generate_title logs its own failure detail
        # (provider/model/response length on an empty result, or a traceback)
        # and returns None rather than raising, so a failure simply leaves the
        # placeholder name standing — no extra logging needed here.
        if _AUTO_NAMED_PATTERN.match(session_name):
            generated_title = self.summarizer.generate_title(
                streamed_md, transcript_text, language=output_language
            )
            generated_title = _apply_chinese_variant(generated_title)
            if generated_title:
                session_name = generated_title
                print(f"TITLE:{session_name}", flush=True)
                print(f"Auto-generated title: {session_name}")

        # Step 5: Save as .md (primary format for new meetings)
        summary_path = self.output_dir / f"{audio_path.stem}_summary.md"
        processed_at = _meeting_start_iso(summary_path)
        md_meta = {
            'title': session_name,
            'date': processed_at,
            'duration_seconds': int(duration_seconds) if duration_seconds else None,
            'language': output_language,
            'configured_language': configured_language,
            'detected_language': transcript_data.get('detected_language'),
            'is_diarised': transcript_data.get('is_diarised', False),
        }
        md_lines = _render_frontmatter(md_meta)
        md_lines.append('')
        md_lines.append(streamed_md)
        md_lines.append('')
        md_lines.append('## Transcript')
        md_lines.append('')
        md_lines.append(diarised_text or transcript_text)
        if notes_text:
            md_lines.append('')
            md_lines.append('## User Notes')
            md_lines.append('')
            md_lines.append(my_notes_text(notes_text))
        _atomic_write_text(summary_path, '\n'.join(md_lines))
        _write_original_snapshot(summary_path)

        # Persist the raw diarization clusters/embeddings this run already
        # computed (zero extra diarization cost -- see
        # src.transcriber._tag_channel_segments' clusters_out param) so
        # src.speaker_suggestions has something to read for this meeting.
        # Previously only the separate, manual backfill-speaker-embeddings
        # CLI command ever wrote this sidecar, so a normally-recorded
        # meeting never got a Speakers review panel at all, even when
        # diarization succeeded (is_diarised: true).
        _persist_speaker_sidecar(self.output_dir, audio_path.stem, transcript_data)

        # Clean up
        from src.config import get_config
        if _batch_has_gaps(transcript_data):
            logger.warning(
                "Keeping %s: the transcript is missing part of the audio", audio_path.name
            )
        elif not get_config().get_keep_recordings():
            try:
                audio_path.unlink()
                print(f"🗑️ Cleaned up audio file: {audio_path}")
            except OSError:
                pass

        state_file = Path("recorder_state.json")
        if state_file.exists():
            try:
                state_file.unlink()
            except OSError:
                pass

        print(f"✅ Complete processing saved: {summary_path}")
        print(f"SAVED:{summary_path}", flush=True)
        return {
            "session_info": {
                "name": session_name,
                "transcript_file": str(transcript_data.get("transcript_file", "")),
                "summary_file": str(summary_path),
            }
        }


def _write_original_snapshot(summary_path) -> None:
    """Persist the model's own output next to a freshly written note.

    The note file is rebuilt from scratch by reprocess, so the snapshot cannot
    live inside it. It is the diff base the note editor needs in order to warn
    before a regenerate discards user corrections, and it is best-effort: a
    failure here must never fail a pipeline run that produced a good note.

    This writer OVERWRITES an existing sidecar unconditionally, while the JS
    writer (app/note-snapshot.js captureSnapshot) never does. That is one rule,
    not two conventions: only the writer that just (re)generated the note's
    content may replace its snapshot. The rule, the reasoning and its accepted
    downgrade consequence are written down once, in the "WHO MAY OVERWRITE"
    block at the top of app/note-snapshot.js.

    Reads the note back from disk and parses it with `_parse_meeting_markdown`
    (the mirror of app/main.js's parseMeetingMarkdown) rather than reusing a
    streamed-markdown parse: `_parse_streamed_markdown` collapses whitespace
    differently (joins the summary with spaces, strips each topic line), so
    snapshotting its output would disagree with what the note editor itself
    reads back from this same file - a spurious diff on every unedited note.
    Parsing the just-written file is what makes the two agree by construction.
    """
    try:
        summary_path = Path(summary_path)
        str_path = str(summary_path)
        suffix = '_summary.md'
        # Anchored on the end of the path, matching app/note-snapshot.js's
        # noteSnapshotPath. An unanchored str.replace() would silently derive
        # the wrong sidecar path for a summary file that doesn't end in
        # "_summary.md" (e.g. reprocess called on a bare ".md" file) and the
        # write below would then land on - and destroy - the note itself
        # instead of a sidecar next to it. Raise here instead: the except
        # below turns it into a logged warning, never a note-destroying write.
        if not str_path.endswith(suffix):
            raise ValueError(
                f"expected a path ending in '{suffix}', got: {str_path}"
            )
        snapshot_path = Path(str_path[: -len(suffix)] + '_original.json')
        parsed = _parse_meeting_markdown(summary_path)
        payload = {
            'version': 1,
            'captured_at': datetime.now().isoformat(),
            'capture': 'generation',
            'original': {
                'summary': parsed.get('summary', ''),
                'key_points': parsed.get('key_points', []),
                'action_items': parsed.get('action_items', []),
                'discussion_areas': parsed.get('discussion_areas', []),
                'participants': parsed.get('participants', []),
            },
            # A regenerated note starts clean: its corrections were either
            # confirmed as discarded by the user or never existed.
            'edited_fields': [],
            'edited_at': None,
        }
        # Atomic write (tempfile + os.replace): a plain write_text() truncates
        # first, and a crash mid-write leaves a torn JSON file. That's worse
        # than a transient bad read here - readSnapshot (app/note-snapshot.js)
        # treats unparseable JSON as "absent", but captureSnapshot refuses to
        # overwrite a FILE that already exists, so a torn sidecar permanently
        # loses this note's diff base and silences the regenerate warning for
        # it forever.
        _atomic_write_json(snapshot_path, payload)
    except Exception as exc:
        logger.warning(f"Could not write original snapshot for {summary_path}: {exc}")


def generate_default_template_report(summary_path, transcript, notes, language,
                                     duration_minutes, config, summarizer):
    """Best-effort: if the configured default template is not 'standard', generate
    its report into the meeting's sidecar and make it active. Additive — the
    Standard note is untouched. Never raises (a new recording must not fail because
    of the extra report)."""
    try:
        from src import reports as _reports
        from src import report_store as _store
        tid = config.get_default_template_id()
        if not tid or tid == "standard":
            return None
        tmpl = config.get_template(tid)
        if not tmpl or not (tmpl.get("prompt") or "").strip():
            return None
        report_language = tmpl["language"] if tmpl.get("language") and tmpl["language"] != "auto" else language
        # This generation produces NO CHUNK:/PROGRESS: output, so the main-process
        # inactivity watchdog would otherwise fire on a slow model and FAIL the
        # recording AFTER the Standard note was already saved. Heartbeat keeps it
        # alive; a distinct label avoids polluting the parsed summary stream.
        # Not PROGRESS for the parts of a long meeting: that would restart the
        # summary's progress bar after the note is already done.
        def _beat(detail):
            sys.stdout.write(f"HEARTBEAT:default-report:{detail}\n")
            sys.stdout.flush()

        heartbeat = _PartHeartbeat(
            "default-report",
            lambda step, total: _beat(f"{step}/{total}" if step <= total else "merge"),
        )
        last_beat = 0.0
        try:
            # Without a readable sidecar the report could not be saved: skip it
            # before the model work, not after.
            _store.check_sidecar_readable(summary_path)
            chunks = []
            for chunk in summarizer.summarize_transcript_streaming(
                transcript, duration_minutes, report_language, notes,
                progress_callback=heartbeat.next_part,
                template_prompt=tmpl["prompt"],
            ):
                chunks.append(chunk)
                # From here on only real text counts as progress, so a model that
                # hangs mid-report is still stopped. It is collected silently,
                # so say that it is flowing.
                heartbeat.set()
                now = time.monotonic()
                if now - last_beat >= 10:
                    last_beat = now
                    _beat("stream")
        finally:
            heartbeat.set()
        content = "".join(chunks).strip()
        if not content:
            return None
        sidecar = _store.load_sidecar(summary_path)
        report = _reports.make_report(tid, tmpl["name"], summarizer.model_name, content)
        _reports.append_report(sidecar, report)
        _store.save_sidecar(summary_path, sidecar)
        return report
    except Exception as e:
        logger.warning(f"Default-template report generation skipped: {e}")
        return None


# CLI Commands for Electron
@click.group()
def cli():
    """Simple Audio Recorder & Transcriber Backend"""
    pass


# Detect a silence-only batch result exactly, kept in sync with the
# transcriber that produces the sentinel. Mirrors the graceful-import pattern
# above so a missing transcriber dependency doesn't break the CLI.
try:
    from src.transcriber import SILENCE_SENTINEL as _SILENCE_SENTINEL
except ImportError:
    _SILENCE_SENTINEL = "No speech detected in audio"

# Below this share of audio read by usable windows, a batch transcript stops
# being "the transcript" and the complete live transcript is the better
# rescue. Deliberately low: a meeting that lost a window or two is still far
# better than the streaming text, and swapping too eagerly is how the old
# length threshold made things worse (see the fallback in process_streaming).
# Half the file missing is not a gap, it is a different recording.
_MIN_BATCH_WINDOW_COVERAGE = 0.5


def _unusable_batch_reason(
    batch_text: str,
    batch_failed: bool,
    window_coverage: Optional[float],
    audio_too_small: bool = False,
) -> Optional[str]:
    """Why the batch transcript can't stand as the meeting's transcript, or
    None when it can.

    Three ways it can't: the transcription crashed, it came back as exactly
    the silence sentinel, or it lost more than half its audio
    (see _MIN_BATCH_WINDOW_COVERAGE). Deliberately NOT length -- a five-minute
    stand-up is allowed to be short, and an earlier length threshold here
    replaced correct transcripts because of it.

    ``window_coverage`` is None for a backend that does no windowing of its
    own; unknown is not a reason to throw a result away.

    Lives outside process_streaming so the decision can be tested as itself
    rather than restated in a test that could drift away from it.
    """
    if batch_failed:
        return "failed"
    if audio_too_small:
        # The recording held (almost) no audio; the batch "text" is a message.
        return "had no audio to read"
    if batch_text.strip() == _SILENCE_SENTINEL:
        return "returned only silence"
    if window_coverage is not None and window_coverage < _MIN_BATCH_WINDOW_COVERAGE:
        return f"read only {window_coverage:.0%} of the audio"
    return None


def _worse_than_existing(result: dict, existing: str) -> Optional[str]:
    """Why a re-transcription must not replace the transcript part a note
    already has, or None when it may.

    A silent part that is silent again, or a fragment that still holds more
    text than the note does, is fine.
    """
    existing = existing.strip()
    if not existing or existing == _SILENCE_SENTINEL:
        return None
    text = result.get("transcript_text") or ""
    reason = _unusable_batch_reason(
        text.strip() or _SILENCE_SENTINEL, False, result.get("window_coverage"),
    )
    if reason and text.strip() != _SILENCE_SENTINEL:
        # Letters, not words: some languages write without spaces. The time and
        # speaker in front of a line are not speech.
        found, known = (
            len(_without_labels(t).replace(' ', '')) for t in (text, existing)
        )
        if found > known:
            return None
    return reason


def _much_shorter_than(text: str, existing: str) -> bool:
    """True when ``text`` holds less than half the letters and digits of a
    transcript part the note already has.

    Only for a re-transcription whose summary failed: it keeps the note as it
    was rather than trade a transcript for a fragment ("Yes, okay.", or
    "Thank you." that Whisper hears in silence) that also has no notes to
    show for it. The time and speaker in front of a line are not speech.
    """
    def speech(transcript: str) -> str:
        # Neither a "Resumed" separator nor a silent part is speech.
        return '\n'.join(
            line for line in (raw.strip() for raw in transcript.splitlines())
            if line and line != _SILENCE_SENTINEL and not _RESUMED_SEPARATOR_RE.match(line)
        )

    existing = speech(existing)
    if not existing:
        return False
    found, known = (
        sum(ch.isalnum() for ch in _without_labels(t)) for t in (speech(text), existing)
    )
    return found * 2 < known


def _keep_transcript_if_worse(result: dict, existing: str) -> None:
    """End a re-transcription that would trade ``existing`` for less."""
    worse = _worse_than_existing(result, existing)
    if worse:
        logger.info(f"Re-transcription kept the existing transcript: the new one {worse}")
        print("STREAM_ERROR:RETRANSCRIBE_WORSE", flush=True)
        sys.exit(1)


def _batch_has_gaps(transcript_data: Optional[dict]) -> bool:
    """True when the batch transcript is known to be missing part of the audio.

    A transcript that covers at least _MIN_BATCH_WINDOW_COVERAGE of the
    recording stands as the note's transcript (see _unusable_batch_reason),
    but the windows the backend skipped are words that exist nowhere except in
    the recording. Deleting the audio then makes the gap permanent, so every
    clean-up site keeps the recording while this is true, whatever
    keep_recordings says -- the same rule as the live-transcript fallback and
    the transcription-failure path. With the audio on disk the note keeps its
    re-transcribe action.

    None (a backend that does no windowing of its own) is "unknown", never a
    gap. ``unheard_audio`` is one, though nobody may have spoken there: the
    cloud provider returned no text for part of the audio, or for a whole
    channel, that is not silent, or Whisper hardly any after a long, noisy start.
    """
    if not isinstance(transcript_data, dict):
        return False
    if transcript_data.get("unheard_audio"):
        return True
    coverage = transcript_data.get("window_coverage")
    if coverage is None:
        return False
    try:
        return float(coverage) < 1.0
    except (TypeError, ValueError):
        return False


# The separator _append_segment_to_note writes between a note's recordings.
_RESUMED_SEPARATOR_RE = re.compile(r'^--- Resumed\b.*---$', re.MULTILINE)


def _frontmatter_key(line: str) -> str:
    """The key of a frontmatter line as the readers see it ('' when none):
    the text before the first ':', trimmed, so `key :` is the same key.
    Note frontmatter is one key per line (the readers know no YAML block
    values), and where a key repeats the last one is the one they read."""
    key, colon, _ = line.partition(':')
    return key.strip() if colon else ''


def _parse_continued_recordings(frontmatter: str) -> list:
    """The `continued_recordings` list from a .md note's raw frontmatter.
    The last key wins, as in the readers: an older writer could leave a
    spaced `continued_recordings :` above the one it appended."""
    found: list = []
    for line in frontmatter.split('\n'):
        if _frontmatter_key(line) == 'continued_recordings':
            try:
                value = json.loads(line.partition(':')[2].strip())
            except ValueError:
                value = None
            found = [v for v in value if isinstance(v, str)] if isinstance(value, list) else []
    return found


def _add_to_my_notes(body: str, notes_text: Optional[str]) -> str:
    """The note body with `notes_text` at the end of My notes, the last section
    of a note, which is started when there is none."""
    if not notes_text:
        return body
    lines = body.split('\n')
    heading = '\n\n## User Notes' if user_notes_line(lines) == len(lines) else ''
    return f'{body.rstrip()}{heading}\n\n{my_notes_text(notes_text)}\n'


def _add_to_json_notes(data: dict, notes_text: Optional[str]) -> None:
    """The same for a JSON note, which keeps My notes in a field."""
    if notes_text:
        data['user_notes'] = f"{(data.get('user_notes') or '').rstrip()}\n\n{notes_text}".lstrip('\n')


def _append_typed_notes(target: Path, notes_text: str) -> None:
    """Add notes typed during a silent continuation to My notes, nothing else."""
    if target.suffix == '.md':
        content = target.read_text(encoding='utf-8')
        split = split_frontmatter(content)
        if split.frontmatter is None and opens_frontmatter(content):
            raise ValueError(f"{target.name}: frontmatter is never closed; not appending")
        body = _add_to_my_notes(split.body, notes_text)
        _atomic_write_text(
            target, body if split.frontmatter is None else join_frontmatter(split.frontmatter, body))
    else:
        data = json.loads(target.read_text(encoding='utf-8'))
        _add_to_json_notes(data, notes_text)
        _atomic_write_json(target, data)


def _append_segment_to_note(target: Path, new_text: str, duration_seconds,
                            recording_stem: Optional[str] = None,
                            notes_text: Optional[str] = None,
                            has_gaps: bool = False):
    """Fold a continue-recording segment into an existing note.

    Appends `new_text` (with a resumed-at separator) to the note's Transcript
    section, marks the note `notes_stale: true` (the UI's cue to offer
    "Regenerate notes"), and extends duration_seconds. Supports both note
    formats: .md (frontmatter surgery, summary body untouched) and legacy
    .json. `reprocess` clears the stale flag when it rewrites the note.

    `recording_stem` (the continuation's recording filename stem) is added to
    the note's `continued_recordings` list, so re-transcribe can find every
    segment's audio: the note's own stem only matches the first recording.
    `notes_text`, typed during the continuation, goes to the end of My notes in
    the same write. ``has_gaps`` marks the note ``transcript_gaps: true``.
    """
    if not target.exists():
        raise FileNotFoundError(f"append target not found: {target}")
    if not new_text or not new_text.strip():
        raise ValueError("continuation produced no transcript text")

    separator = f"--- Resumed {datetime.now().strftime('%H:%M')} ---"
    segment = f"\n\n{separator}\n\n{new_text.strip()}"
    added_seconds = int(duration_seconds) if duration_seconds else 0

    if target.suffix == '.md':
        content = target.read_text(encoding='utf-8')

        # 1. Frontmatter surgery: upsert notes_stale + extend duration.
        #    String-level on purpose — a parse→rebuild would lose the summary
        #    body's original LLM formatting.
        #    The boundaries come from src/frontmatter.py, the reader's own
        #    helper: a split on every '---' cut quoted values such as a title
        #    "A---B" in half and wrote the tail into the body.
        split = split_frontmatter(content)
        fm_lines = None
        if split.frontmatter is None and opens_frontmatter(content):
            # Opens like frontmatter but never closes: refuse, as the old
            # split did by failing, rather than append without the metadata.
            raise ValueError(f"{target.name}: frontmatter is never closed; not appending")
        if split.frontmatter is not None:
            mid = split.frontmatter
            fm_lines = [
                ln for ln in mid.strip().split('\n')
                if _frontmatter_key(ln) not in ('notes_stale', 'continued_recordings')
                and not (has_gaps and _frontmatter_key(ln) == 'transcript_gaps')
            ]
            continued = _parse_continued_recordings(mid)
            # The last duration key, the one the readers see.
            for i in reversed(range(len(fm_lines))):
                ln = fm_lines[i]
                if _frontmatter_key(ln) == 'duration_seconds':
                    try:
                        prev = int(ln.partition(':')[2].strip())
                        fm_lines[i] = f'duration_seconds: {prev + added_seconds}'
                    except ValueError:
                        pass
                    break
            fm_lines.append('notes_stale: true')
            if has_gaps:
                fm_lines.append('transcript_gaps: true')
            # Written back even without a new stem: the filter above removed it.
            if recording_stem or continued:
                stems = continued + [recording_stem] if recording_stem else continued
                fm_lines.append(f'continued_recordings: {json.dumps(stems)}')
        # (A .md note without frontmatter shouldn't exist; append-only below.)

        # 2. Append to the Transcript section: insert before a trailing
        #    "## User Notes" section, else at the end of the file. A note whose
        #    transcription failed has no such section yet; without it no reader
        #    would find the words, and regenerating the note would drop them.
        lines = split.body.split('\n')
        notes_at = user_notes_line(lines)
        if transcript_line(lines) == -1:
            segment = f"\n\n## Transcript{segment}"
        if notes_at < len(lines):
            content = '\n'.join(lines[:notes_at]) + segment + '\n\n' + '\n'.join(lines[notes_at:])
        else:
            content = split.body.rstrip('\n') + segment + '\n'
        content = _add_to_my_notes(content, notes_text)
        if fm_lines is not None:
            content = join_frontmatter('\n'.join(fm_lines), content)
        _atomic_write_text(target, content)
    else:
        with open(target, 'r', encoding='utf-8') as f:
            data = json.load(f)
        data['transcript'] = (data.get('transcript') or '').rstrip('\n') + segment
        if data.get('diarised_text'):
            # The text the app shows for a note with speakers.
            data['diarised_text'] = data['diarised_text'].rstrip('\n') + segment
        _add_to_json_notes(data, notes_text)
        si = data.setdefault('session_info', {})
        si['notes_stale'] = True
        if has_gaps:
            si['transcript_gaps'] = True
        if recording_stem:
            data['continued_recordings'] = (
                list(data.get('continued_recordings') or []) + [recording_stem]
            )
        if added_seconds and isinstance(si.get('duration_seconds'), int):
            si['duration_seconds'] += added_seconds
        _atomic_write_json(target, data)

    logger.info(
        "Appended %d chars (+%ds) to %s and marked notes_stale",
        len(new_text), added_seconds, target,
    )


def _read_existing_user_notes(summary_path: Path):
    """Return the text of a note's '## User Notes' section, or None if the file
    or section is absent.

    Instant-stop writes a placeholder note (from the live transcript) at stop;
    the user may edit My notes on it while the batch pass runs. When
    process-streaming rewrites the note it must prefer that on-disk edit over
    the (older) --notes draft — this reads it back so the rewrite can preserve
    it. '## User Notes' is the LAST section written by every writer (main's
    placeholder and process-streaming alike), so it runs to end-of-file — do
    NOT stop at the next heading, or a user who types a '## ' line inside their
    own notes would lose everything after it.
    """
    try:
        if not summary_path.exists():
            return None
        content = summary_path.read_text(encoding='utf-8')
    except (OSError, UnicodeDecodeError):
        return None
    lines = split_frontmatter(content).body.split('\n')
    return '\n'.join(lines[user_notes_line(lines) + 1:]).strip() or None


def _read_note_edits(summary_path: Path) -> dict:
    """What the user may have changed on a note while a pass was rewriting it.

    An early note (instant transcript) and a note being regenerated are both
    readable for the whole run: the user can rename them, move them into a
    space (``folders`` in the frontmatter, patched by src/folders.py) and edit
    My notes. A writer that rebuilds the note from its start-of-run snapshot
    would silently undo those, so it re-reads them right before the write.

    Returns ``{}`` when there is no readable note at ``summary_path``;
    otherwise ``{'title', 'folders', 'user_notes', 'transcript', 'is_diarised',
    'is_live_transcript'}`` as they are on disk now.
    """
    try:
        if not summary_path.exists():
            return {}
        if summary_path.suffix == '.md':
            data = _parse_meeting_markdown(summary_path)
        else:
            data = json.loads(summary_path.read_text(encoding='utf-8'))
    except Exception as e:
        logger.debug(f"Could not re-read the note's edits: {e}")
        return {}
    folders = data.get('folders')
    return {
        'title': data.get('session_info', {}).get('name'),
        'folders': [f for f in folders if isinstance(f, str) and f] if isinstance(folders, list) else [],
        'user_notes': data.get('user_notes'),
        'transcript': data.get('transcript'),
        'is_diarised': bool(data.get('is_diarised')),
        'is_live_transcript': bool(data.get('session_info', {}).get('is_live_transcript')),
    }


def _without_md_section(markdown: str, heading: str) -> str:
    """``markdown`` without its ``## <heading>`` section (up to the next ``## ``)."""
    kept, skipping = [], False
    for line in markdown.split('\n'):
        if line.startswith('## '):
            skipping = line[3:].strip().lower() == heading.lower()
        if not skipping:
            kept.append(line)
    return '\n'.join(kept).strip()


def _take_over_newer_transcript(existing_data: dict, summary_path: Path,
                                transcript_at_start: str, retranscribed: bool) -> bool:
    """Bring transcript changes made on disk since a reprocess started into
    ``existing_data``, right before the note is rewritten from it.

    A continued recording may be appended while the summary streams. Its audio
    is usually deleted right after, so writing back the start-of-run transcript
    would lose that part of the meeting for good.

    Returns True when the summary that is about to be written does not cover
    the words the note then holds (a segment was appended, or another run
    transcribed the recording again), so the note stays ``notes_stale``. A note
    that exists but cannot be read raises, so the caller leaves it alone.
    """
    if not summary_path.exists():
        return False
    if summary_path.suffix == '.md':
        current = _parse_meeting_markdown(summary_path)
    else:
        current = json.loads(summary_path.read_text(encoding='utf-8'))
    # Read together with the transcript: a continuation adds its typed notes and
    # its segment in one write, which may come after the edits were read.
    existing_data['user_notes'] = current.get('user_notes')
    now = current.get('transcript') or ''
    separate_diarised = summary_path.suffix != '.md' and not retranscribed
    if separate_diarised and 'diarised_text' in current:
        # A .json note keeps its speaker text apart from the plain transcript;
        # a speaker renamed meanwhile changed only this one.
        existing_data['diarised_text'] = current['diarised_text']
        existing_data['is_diarised'] = current.get('is_diarised', False)
    session_info = existing_data.setdefault('session_info', {})
    has_gaps = current.get('session_info', {}).get('transcript_gaps')
    if not retranscribed:
        # Another run may have found or filled a gap without changing a word.
        session_info.pop('transcript_gaps', None)
        if has_gaps:
            session_info['transcript_gaps'] = True
    if now.strip() == transcript_at_start.strip():
        return False

    known = len(_RESUMED_SEPARATOR_RE.findall(transcript_at_start))
    separators = list(_RESUMED_SEPARATOR_RE.finditer(now))
    appended = stale = len(separators) > known
    if appended and has_gaps:
        session_info['transcript_gaps'] = True
    if not retranscribed:
        # Appended to, a speaker was renamed, or the recording was transcribed
        # again: either way the newer text.
        existing_data['transcript'] = now
        existing_data['is_diarised'] = current.get('is_diarised', False)
        stale = appended or _without_labels(now) != _without_labels(transcript_at_start)
    elif appended:
        # The fresh transcript replaces the recordings known at the start; the
        # new segment was transcribed with the same settings moments ago.
        existing_data['transcript'] = (
            f"{existing_data['transcript'].rstrip()}\n\n{now[separators[known].start():]}"
        )
    if not separate_diarised:
        existing_data['diarised_text'] = (
            existing_data['transcript'] if existing_data.get('is_diarised') else None
        )
    if appended:
        existing_data['continued_recordings'] = current.get('continued_recordings') or []
        existing_data.setdefault('session_info', {})['duration_seconds'] = (
            current.get('session_info', {}).get('duration_seconds')
        )
    return stale


def _without_labels(transcript: str) -> str:
    """The words of a transcript, without the ``[time] [speaker]`` its lines start with."""
    return ' '.join(re.sub(r'(?m)^(?:[ \t]*\[[^\]\n]*\]){1,2}', ' ', transcript).split())


def _stream_summary_markdown(summarizer, text, duration_minutes, output_language,
                             notes_text, *, emit_chunks=True):
    """Run the streaming summariser; returns ``(markdown, error)``.

    ``emit_chunks=True`` relays every chunk as ``CHUNK:<base64>`` (and map-reduce
    steps as ``PROGRESS:``) so the renderer streams the summary in. ``False`` is
    the background refine of an early note: the note the user is reading must
    not be replaced by a second stream mid-read, so only ``HEARTBEAT:`` lines are
    printed -- enough for Electron's inactivity watchdog, invisible in the UI.
    The final note write is what brings the refined summary on screen.
    """
    import base64
    streamed_chunks = []
    # Keep the watchdog alive through model load + prompt eval -- the silent
    # stretch before the first streamed token.
    summary_heartbeat = _start_summary_heartbeat()
    last_beat = [0.0]

    def _silent_progress(step, total):
        sys.stdout.write(f"HEARTBEAT:refine-summarize:{step}/{total}\n")
        sys.stdout.flush()

    try:
        for chunk in summarizer.summarize_transcript_streaming(
            text, duration_minutes, output_language, notes_text,
            progress_callback=_emit_progress if emit_chunks else _silent_progress,
        ):
            if emit_chunks:
                # From the first chunk on, the chunks are the liveness signal.
                summary_heartbeat.set()
                encoded = base64.b64encode(chunk.encode('utf-8')).decode('ascii')
                sys.stdout.write(f"CHUNK:{encoded}\n")
                sys.stdout.flush()
            else:
                now = time.monotonic()
                if now - last_beat[0] >= 10:
                    last_beat[0] = now
                    sys.stdout.write("HEARTBEAT:refine-summarize:stream\n")
                    sys.stdout.flush()
            streamed_chunks.append(chunk)
        return _summary_from_model(streamed_chunks), None
    except Exception as e:
        return None, e
    finally:
        summary_heartbeat.set()


def _write_early_note(recorder, audio_path, name, snapshot, refresh_notes,
                      refresh_title=lambda title: title):
    """Instant transcript: summarise the LIVE transcript and save the note
    before the batch re-transcription runs, so the note has notes seconds after
    Stop instead of after the full transcribe + diarize + summarise pass.

    The note is written with ``refining: true`` and ``is_live_transcript:
    true``; process-streaming's final write replaces it (refined transcript,
    batch speaker labels, a fresh summary) and drops both flags. Prints
    ``EARLY_SAVED:<path>`` on success. Returns a dict the final pass reuses
    (summary markdown, title), or None when no early note was written --
    auto-summarize off, or the summary failed/came back empty, in which case
    ``EARLY_SUMMARY_FAILED`` is printed and the full pass runs exactly as it
    would have without an early summary.
    """
    from src.config import get_config
    config = get_config()
    if not _notes_generated_automatically(config):
        return None
    configured_language = config.get_language()
    text = snapshot.text_for_note
    streamed_md, error, summary_notes = None, None, None
    output_language = configured_language
    try:
        if recorder.summarizer is None:
            recorder.summarizer = OllamaSummarizer()
        _set_call_context(recorder.summarizer, recorder.output_dir, audio_path.stem)
        output_language = recorder._resolve_output_language(
            configured_language, None, transcript_text=text,
        )
        duration_minutes = int(snapshot.duration_seconds / 60) if snapshot.duration_seconds else 0
        summary_notes = refresh_notes()
        streamed_md, error = _stream_summary_markdown(
            recorder.summarizer, text, duration_minutes, output_language,
            summary_notes, emit_chunks=True,
        )
    except Exception as e:
        error = e
    if error is not None or not (streamed_md or '').strip():
        logger.warning(
            "Early summary from the live transcript failed (%s); the full pass will summarise",
            error or "empty result",
        )
        print("EARLY_SUMMARY_FAILED", flush=True)
        return None

    # A placeholder renamed since Stop keeps its title and skips the AI one.
    session_name = refresh_title(name)
    title_generated = False
    if session_name == name and _AUTO_NAMED_PATTERN.match(name):
        try:
            generated_title = _apply_chinese_variant(recorder.summarizer.generate_title(
                streamed_md, snapshot.transcript_text, language=output_language
            ))
            if generated_title:
                # Announce it only if no rename landed during generation.
                session_name = refresh_title(generated_title)
                title_generated = session_name == generated_title
                if title_generated:
                    print(f"TITLE:{session_name}", flush=True)
        except Exception as e:
            logger.warning(f"Early title generation failed: {e}")
    session_name = refresh_title(session_name)

    summary_path = recorder.output_dir / f"{audio_path.stem}_summary.md"
    md_meta = {
        'title': session_name,
        'date': _meeting_start_iso(summary_path),
        'duration_seconds': int(snapshot.duration_seconds) if snapshot.duration_seconds else None,
        'language': output_language,
        'configured_language': configured_language,
        'is_diarised': snapshot.is_diarised,
        'is_live_transcript': True,
        'refining': True,
    }
    # A space the user already moved the placeholder into lives only in its
    # frontmatter, so carry it over.
    carried_folders = _read_note_edits(summary_path).get('folders')
    if carried_folders:
        md_meta['folders'] = carried_folders
    md_lines = _render_frontmatter(md_meta)
    md_lines += ['', streamed_md, '', '## Transcript', '', text]
    notes_text = refresh_notes()
    if notes_text:
        md_lines += ['', '## User Notes', '', my_notes_text(notes_text)]
    _atomic_write_text(summary_path, '\n'.join(md_lines))
    _add_callers_to_participants(recorder.output_dir, audio_path.stem)
    _write_original_snapshot(summary_path)
    print(f"EARLY_SAVED:{summary_path}", flush=True)
    return {
        'streamed_md': streamed_md,
        'session_name': session_name,
        'title_generated': title_generated,
        'summary_has_notes': bool(summary_notes),
    }


class ReprocessTranscriptionFailed(Exception):
    """Raised by process-streaming in keep-existing-note mode (full-reprocess)
    when the transcription failed: the meeting being re-run is left as it was."""


@cli.command(name='process-streaming')
@click.argument('audio_file', default='')
@click.option('--name', '-n', default='Recording', help='Session name')
@click.option('--notes', default=None, help='Path to user notes file')
@click.option('--notes-on-note', 'notes_on_note', is_flag=True, default=False,
              help='The placeholder note was written with these notes: if it has '
                   'none now, the user cleared them.')
@click.option('--live-transcript', 'live_transcript', default=None,
              help='Path to the live transcript captured during recording, '
                   'used as a fallback if batch transcription returns empty (#207)')
@click.option('--early-summary', 'early_summary', is_flag=True, default=False,
              help='Summarise the --live-transcript first and save the note '
                   '(refining: true) before the batch re-transcription, which '
                   'then refines the transcript and notes in the background.')
@click.option('--append-to', 'append_to', default=None,
              help='Path to an existing note to append this transcription to '
                   '(continue-recording): the new transcript is appended to the '
                   "note's Transcript section, the note is marked notes_stale, "
                   'and no summary/title generation runs.')
def process_streaming(audio_file, name, notes, live_transcript, append_to, early_summary=False,
                      keep_existing_note=False, notes_on_note=False):
    """Process audio with streaming summary output.

    Transcribes audio, then streams the summary as CHUNK: prefixed lines
    to stdout for Electron to relay to the renderer in real time.

    ``keep_existing_note`` is for full-reprocess, which re-runs a meeting that
    already has a note: nothing of that meeting is written until the new note
    is (the transcript file waits for it), and a failed transcription raises
    ``ReprocessTranscriptionFailed`` instead of replacing the note with a
    "Transcription failed" one. Not a CLI option.
    """
    import sys

    async def run():
        recorder = MeetingPipeline()
        recorder.defer_transcript_writes = bool(keep_existing_note)

        # Read user notes
        notes_text = None
        if notes:
            try:
                notes_text = Path(notes).read_text(encoding='utf-8').strip()
                if notes_text:
                    logger.info(f"Loaded user notes ({len(notes_text)} chars)")
            except Exception as e:
                logger.warning(f"Failed to read notes file: {e}")
                if append_to:
                    raise  # finishing without them would drop the marker's copy

        # Instant-stop: if a placeholder note already exists at the target path
        # (main wrote it from the live transcript at stop), prefer ITS
        # '## User Notes' over the --notes draft — the user may edit My notes on
        # the placeholder WHILE this (minutes-long) batch pass runs. Reading only
        # here at command start would clobber any edit made during the window:
        # the final rewrite would restore this stale snapshot. So re-read right
        # before EACH write below via this helper, shrinking the race to ms.
        # Append runs a different path (never rewrites the note wholesale), so
        # this only affects the new-recording writes.
        placeholder_note = None if append_to else (
            recorder.output_dir / f"{Path(audio_file).stem}_summary.md"
        )

        placeholder_had_notes = bool(notes_on_note)
        early_notes = None

        def _refresh_edited_notes(current):
            nonlocal placeholder_had_notes
            if placeholder_note is None:
                return current
            try:
                edited = _read_existing_user_notes(placeholder_note)
                if edited is None:
                    # Cleared by the user while the recording was processed,
                    # unless the note just could not be read.
                    on_disk = _read_note_edits(placeholder_note)
                    content = placeholder_note.read_text(encoding='utf-8')
                    if split_frontmatter(content).frontmatter is None:
                        return current  # not a whole note
                    if on_disk and (placeholder_had_notes or on_disk['user_notes']):
                        placeholder_had_notes = True
                        return on_disk['user_notes'] or None
                if edited is not None:
                    placeholder_had_notes = True
                    logger.info(f"Preserved edited My notes from placeholder ({len(edited)} chars)")
                    return edited
            except Exception as e:
                logger.debug(f"No placeholder notes to preserve: {e}")
            return current

        notes_text = _refresh_edited_notes(notes_text)

        # The title counterpart: main wrote the placeholder with `title: name`,
        # so a different title on disk is a rename the user made while this
        # pass ran (or the early note's own title). Re-read before each write.
        # Only a note still marked in progress counts: a finished one (a
        # re-run) takes --name, and the file stem is never a title.
        # Not for full-reprocess: its title comes from the meeting's own note,
        # which may be a .json beside an older .md at this path.
        def _refresh_edited_title(current):
            if placeholder_note is None or keep_existing_note:
                return current
            try:
                content = placeholder_note.read_text(encoding='utf-8')
                frontmatter = split_frontmatter(content).frontmatter or ''
                info = _parse_meeting_markdown(placeholder_note)['session_info']
            except Exception as e:
                logger.debug(f"Could not re-read the note's title: {e}")
                return current
            has_title = any(
                _frontmatter_key(line) == 'title'
                for line in frontmatter.split('\n')
            )
            if not has_title or not (info.get('processing') or info.get('refining')):
                return current
            on_disk = info.get('name')
            if isinstance(on_disk, str) and on_disk.strip() and on_disk != name:
                return on_disk
            return current

        # Read the live transcript fallback (#207). The renderer accumulates
        # live segments during recording; Electron writes them to this file so
        # we can rescue a meeting whose batch transcription came back empty.
        # The snapshot carries speakers + timestamps (v1 JSON) or, from an older
        # app build, plain text -- see src/live_snapshot.py.
        from src.live_snapshot import parse_live_snapshot
        live_snapshot = None
        live_transcript_text = None
        live_speech_heard = False
        if live_transcript:
            try:
                live_snapshot = parse_live_snapshot(
                    Path(live_transcript).read_text(encoding='utf-8')
                )
                if live_snapshot:
                    live_speech_heard = live_snapshot.heard
                    if not live_snapshot.transcript_text:
                        live_snapshot = None
                if live_snapshot:
                    live_transcript_text = live_snapshot.transcript_text
                    logger.info(f"Loaded live transcript fallback ({len(live_transcript_text)} chars)")
            except Exception as e:
                logger.warning(f"Failed to read live transcript file: {e}")

        # Instant transcript: notes from the live transcript first, then the
        # batch pass below refines them. Never for a continuation (append
        # never rewrites a note wholesale).
        early = None
        if early_summary and live_snapshot is not None and not append_to:
            def _refresh_early_notes():
                nonlocal early_notes, notes_text
                notes_text = early_notes = _refresh_edited_notes(notes_text)
                return early_notes

            early = _write_early_note(
                recorder, Path(audio_file), name, live_snapshot,
                _refresh_early_notes, _refresh_edited_title,
            )
            if early is not None and early_notes:
                placeholder_had_notes = True  # the early note has them now

        # Step 1: Transcribe. HEARTBEAT: lines are a liveness signal for the
        # Electron inactivity watchdog — without them a long transcription is
        # silent on stdout until TRANSCRIPTION_COMPLETE and indistinguishable
        # from a hung process. Electron routes them to the debug log.
        # A heartbeat must never break transcription — if the registry can't
        # even import, transcribe without one.
        try:
            from src.parakeet import set_chunk_heartbeat
        except Exception:
            def set_chunk_heartbeat(_cb):
                pass

        def _heartbeat_sink(done, total):
            try:
                sys.stdout.write(f"HEARTBEAT:transcribe:{done}/{total}\n")
                sys.stdout.write(f"PROGRESS:transcribe:{done}/{total}\n")
                sys.stdout.flush()
            except BrokenPipeError:
                # The heartbeat registry swallows errors, which kept an
                # orphaned run transcribing to the end once the app had quit.
                stop_if_orphaned()
                raise

        print("HEARTBEAT:transcribe:start", flush=True)
        set_chunk_heartbeat(_heartbeat_sink)
        try:
            transcript_data = await recorder.transcribe_audio(audio_file, name)
        finally:
            set_chunk_heartbeat(None)

        # Live-transcript fallback (#207): rescue the meeting with the live
        # transcript the user watched stream in, instead of discarding it as
        # "No speech detected", but ONLY when the batch result is genuinely
        # unusable:
        #   - the batch transcription crashed (transcription_failed), or
        #   - it came back as exactly the silence sentinel.
        # A correct-but-short batch transcript (e.g. a 5-minute stand-up) must
        # NOT be replaced — the old length threshold did exactly that (Fix 4).
        # We only swap in the live text when the batch result is genuinely
        # unusable (failed or silence sentinel). Any non-whitespace live content
        # is better than a silent failure — even a brief session deserves rescue.
        # Third case, added later: a batch that neither crashed nor returned
        # silence, but lost most of its audio. The onnx
        # backend skips a window whose recognize() raises on purpose, so one
        # bad window doesn't fail a meeting -- but the transcript then covers
        # less audio than the recording holds, and nothing said so. Such a
        # result is not empty, so it used to pass this gate and silently
        # replace a complete live transcript with a full-of-holes one.
        #
        # Keyed on COVERAGE, not on length: the length threshold this gate
        # used to have was removed for good reason (Fix 4) because it
        # replaced correct-but-short transcripts. Coverage says how much of
        # the audio was actually read, independent of how much was said in
        # it. None means the backend does no windowing of its own and cannot
        # report -- unknown is never treated as bad.
        batch_text = transcript_data.get("transcript_text", "") or ""
        batch_failed = bool(transcript_data.get("transcription_failed"))
        reason = _unusable_batch_reason(
            batch_text, batch_failed, transcript_data.get("window_coverage"),
            audio_too_small=bool(transcript_data.get("audio_too_small")),
        )
        # Words the batch run skipped exist only in the recording: keep it
        # (see _batch_has_gaps). Read here, before the fallback below swaps
        # transcript_data for the live text.
        batch_has_gaps = _batch_has_gaps(transcript_data)
        if batch_has_gaps:
            logger.warning(
                "Batch transcript is missing part of the audio; keeping the recording"
            )
        elif live_speech_heard and batch_text.strip() == _SILENCE_SENTINEL:
            batch_has_gaps = True
            logger.warning(
                "Batch transcript is silent but the live model heard speech; keeping the recording"
            )
        is_live_transcript = False
        if reason and live_transcript_text and live_transcript_text.strip():
            logger.warning(
                "Batch transcription %s; falling back to the live transcript "
                "captured during recording (%d chars)",
                reason,
                len(live_transcript_text),
            )
            is_live_transcript = True
            # Always (re)write _transcript.txt with the live text via the shared
            # formatter so the on-disk file matches the markdown/summary the user
            # sees and uses the canonical filename/header (#207, review-2
            # Finding 3). The silence path may already have written the sentinel
            # (Fix 6); the crash path (transcription_failed) wrote NO transcript
            # file at all and exposes no "transcript_file" key — the old code
            # only overwrote a pre-existing file, so the crash fallback left the
            # .txt missing entirely. Writing unconditionally fixes both.
            fallback_audio_path = Path(audio_file)
            existing_transcript_file = None
            try:
                written_path = recorder._write_transcript_file(
                    fallback_audio_path,
                    live_transcript_text,
                    name,
                    transcript_data.get("configured_language") or "auto",
                    detected_language=transcript_data.get("detected_language"),
                )
                existing_transcript_file = str(written_path)
                logger.info(
                    "Wrote transcript file with live transcript: %s",
                    existing_transcript_file,
                )
            except Exception as e:
                logger.warning(
                    "Failed to write transcript file with live text: %s", e
                )
            # Rebuild transcript_data so the rest of the pipeline (summary, save)
            # uses the live transcript. Live transcripts are not channel-diarised.
            # Keep the live You/Others labels (v1 snapshot); a legacy
            # plain-text snapshot has none, so it stays undiarised.
            transcript_data = {
                "transcript_text": live_transcript_text,
                "diarised_text": live_snapshot.diarised_text,
                "is_diarised": live_snapshot.is_diarised,
                "duration_seconds": (
                    transcript_data.get("duration_seconds") or live_snapshot.duration_seconds
                ),
                "detected_language": transcript_data.get("detected_language"),
                "transcript_file": existing_transcript_file,
            }

        # A transcription crash (e.g. an MLX OOM on a long system-audio
        # recording) is not silence — preserve the audio and save a marked,
        # reprocessable meeting instead of summarising a fake-empty one.
        # (Only when there's no live transcript to fall back on.)
        if keep_existing_note and transcript_data.get("audio_too_small"):
            print("TRANSCRIPTION_FAILED:recording is too small or empty to transcribe", flush=True)
            raise ReprocessTranscriptionFailed("recording is too small or empty to transcribe")
        if transcript_data.get("transcription_failed"):
            if append_to:
                # A failed CONTINUATION must never touch the existing note —
                # no failed-note write (that would clobber the target), no
                # stale flag. Exit non-zero so the renderer surfaces the
                # hard-failure notification; the audio is preserved on disk.
                print(
                    "Transcription failed (audio preserved): continuation "
                    f"not appended to {append_to}",
                    flush=True,
                )
                sys.exit(1)
            if keep_existing_note:
                error = " ".join(str(transcript_data.get("error") or "transcription failed").split())[:200]
                print(f"TRANSCRIPTION_FAILED:{error}", flush=True)
                raise ReprocessTranscriptionFailed(error)
            recorder._handle_transcription_failure(
                Path(audio_file), _refresh_edited_title(name), transcript_data,
                _refresh_edited_notes(notes_text),
            )
            return

        transcript_text = transcript_data.get("transcript_text", "")
        diarised_text = transcript_data.get("diarised_text")
        text_for_summary = diarised_text or transcript_text

        duration_seconds = transcript_data.get("duration_seconds")
        duration_minutes = int(duration_seconds / 60) if duration_seconds else 0

        print(f"TRANSCRIPTION_COMPLETE:{len(transcript_text)}", flush=True)

        # Continue-recording (append) path: fold this segment's transcript
        # into the target note, mark it stale, and stop — no summary, no
        # title, no new note. The user regenerates notes on demand (the
        # floating "Regenerate notes" CTA drives `reprocess`, which reads the
        # combined Transcript section and clears the stale flag on rewrite).
        if append_to:
            from src.config import get_config as _get_config
            segment_text = diarised_text or transcript_text
            # A silent continuation is not a crash (transcription_failed is
            # handled above) but it must not pollute the note with the
            # silence sentinel or mark it stale for nothing. Exit non-zero so
            # the renderer surfaces the failure notification; the target note
            # only gets the notes typed meanwhile. CONTINUATION_SILENT tells
            # the app this run is done with the recording (nothing to recover
            # at the next launch), so it comes after that write.
            # A recording that is too small or empty is the same case: its
            # "text" is the transcriber's message.
            if (
                transcript_data.get("audio_too_small")
                or not segment_text.strip()
                or segment_text.strip() == _SILENCE_SENTINEL
            ):
                print(
                    "No speech detected in continuation; nothing appended "
                    f"to {append_to}",
                    flush=True,
                )
                if notes_text:
                    _append_typed_notes(Path(append_to), notes_text)
                print("CONTINUATION_SILENT", flush=True)
                sys.exit(1)
            _append_segment_to_note(
                Path(append_to),
                segment_text,
                duration_seconds,
                recording_stem=Path(audio_file).stem,
                notes_text=notes_text,
                has_gaps=batch_has_gaps and not is_live_transcript,
            )
            audio_path = Path(audio_file)
            if not (is_live_transcript or batch_has_gaps) and not _get_config().get_keep_recordings():
                try:
                    audio_path.unlink()
                except OSError:
                    pass
            print("SUMMARY_SKIPPED", flush=True)
            print(f"SAVED:{append_to}", flush=True)
            return

        # Auto-summarize gate (#258): when the user has turned off automatic
        # note generation, stop at a transcript-only note. This runs BEFORE the
        # summarizer is constructed and before any title / template-report LLM
        # call — with the toggle off there are zero Ollama calls and Ollama need
        # not be running at all. The user generates notes on demand later
        # (reprocess), which regenerates the summary and drops notes_generated.
        from src.config import get_config
        gate_config = get_config()

        def _save_transcript_only_note(keep_audio=False):
            nonlocal notes_text
            output_language = recorder._resolve_output_language(
                gate_config.get_language(),
                transcript_data.get("detected_language"),
                transcript_text=text_for_summary,
            )
            audio_path = Path(audio_file)
            summary_path = recorder.output_dir / f"{audio_path.stem}_summary.md"
            processed_at = _meeting_start_iso(summary_path)
            md_meta = {
                'title': _refresh_edited_title(name),
                'date': processed_at,
                'duration_seconds': int(duration_seconds) if duration_seconds else None,
                'language': output_language,
                'configured_language': gate_config.get_language(),
                'detected_language': transcript_data.get('detected_language'),
                'is_diarised': transcript_data.get('is_diarised', False),
                'notes_generated': False,
            }
            if is_live_transcript:
                md_meta['is_live_transcript'] = True
            elif batch_has_gaps:
                md_meta['transcript_gaps'] = True
            # A space the user moved the note into while this ran lives only in
            # its frontmatter, so carry it over.
            carried_folders = _read_note_edits(summary_path).get('folders')
            if carried_folders:
                md_meta['folders'] = carried_folders
            md_lines = _render_frontmatter(md_meta)
            md_lines.append('')
            md_lines.append('## Transcript')
            md_lines.append('')
            md_lines.append(diarised_text or transcript_text)
            # Re-read My notes right before writing (see _refresh_edited_notes):
            # catches an edit made during this pass so the write doesn't clobber it.
            notes_text = _refresh_edited_notes(notes_text)
            if notes_text:
                md_lines.append('')
                md_lines.append('## User Notes')
                md_lines.append('')
                md_lines.append(my_notes_text(notes_text))
            recorder.save_note_with_transcripts(
                lambda: _atomic_write_text(summary_path, '\n'.join(md_lines))
            )
            _add_callers_to_participants(recorder.output_dir, audio_path.stem)

            # Before the audio is deleted below: the sidecar is the only
            # place these embeddings survive, and this gate is about
            # skipping the SUMMARY, not about discarding diarization that
            # already ran.
            _persist_speaker_sidecar(recorder.output_dir, audio_path.stem, transcript_data)

            if not (keep_audio or is_live_transcript or batch_has_gaps) and not gate_config.get_keep_recordings():
                try:
                    audio_path.unlink()
                except OSError:
                    pass

            print("SUMMARY_SKIPPED", flush=True)
            print(f"SAVED:{summary_path}", flush=True)
            return summary_path

        # An early note already has a summary, so a toggle flipped mid-run must
        # not strip it back to a transcript-only note.
        if early is None and not _notes_generated_automatically(gate_config):
            _save_transcript_only_note()
            return

        # Step 2: Stream summary
        # Creating the summarizer already fails when the AI service is not set up,
        # or Ollama does not start. That is a failed summary like any other.
        summarizer_error = None
        if recorder.summarizer is None:
            try:
                recorder.summarizer = OllamaSummarizer()
            except Exception as e:
                if keep_existing_note:
                    raise
                summarizer_error = e
        if summarizer_error is None:
            _set_call_context(recorder.summarizer, recorder.output_dir, Path(audio_file).stem)

        from src.config import get_config
        config = get_config()
        configured_language = config.get_language()
        output_language = recorder._resolve_output_language(
            configured_language,
            transcript_data.get("detected_language"),
            transcript_text=text_for_summary,
        )

        notes_stale = False
        # My notes may have been edited or cleared during the transcription.
        notes_text = _refresh_edited_notes(notes_text)
        early_has_cleared_notes = early is not None and early['summary_has_notes'] and not notes_text
        if early is not None and is_live_transcript and not early_has_cleared_notes:
            # The batch pass was unusable and fell back to the same live
            # transcript the early summary was made from: that summary already
            # covers it, so don't summarise the same text twice.
            streamed_md = early['streamed_md']
        else:
            from src.summarizer import SummaryTruncatedError

            # An early note is already on screen: refine its summary silently
            # (no CHUNK stream replacing what the user is reading).
            if summarizer_error is not None:
                streamed_md, _stream_error = None, summarizer_error
            else:
                streamed_md, _stream_error = _stream_summary_markdown(
                    recorder.summarizer, text_for_summary, duration_minutes,
                    output_language, notes_text, emit_chunks=early is None,
                )
            if early is not None and (_stream_error is not None or not streamed_md.strip()):
                # Keep the early (live-transcript) summary rather than fail a
                # meeting that already has notes; flag it stale so the note
                # offers "Generate notes" against the refined transcript.
                logger.warning(f"Refine summary failed, keeping the early summary: {_stream_error or 'empty result'}")
                streamed_md = early['streamed_md']
                notes_stale = True
            elif isinstance(_stream_error, SummaryTruncatedError) and not keep_existing_note:
                # The model stopped at its length limit. Half a summary must
                # not pass for a finished note, but the transcript is good:
                # keep it and My notes, and offer "Generate notes".
                logger.warning(f"{_stream_error}; saving the transcript without a summary")
                # The half summary is on screen: tell the app to take it down
                # now, not when the job (and a template report) is done.
                print("SUMMARY_DISCARDED", flush=True)
                summary_path = _save_transcript_only_note()
                # The template report is a request of its own and may well fit.
                # "Generate notes" does not make it later, so try it here.
                generate_default_template_report(
                    summary_path, text_for_summary, notes_text, output_language,
                    duration_minutes, config, recorder.summarizer,
                )
                return
            elif _stream_error is not None:
                # The app classifies this line: for the statistics, and for the
                # banner on the recording's note when that is open.
                logger.error(f"Summarization failed: {_stream_error}")
                err_msg = error_text(_stream_error).replace('\n', ' ').replace('\r', ' ').strip()
                # Some errors (a bare TimeoutError) have no text.
                print(f"STREAM_ERROR:{err_msg or type(_stream_error).__name__}", flush=True)
                if keep_existing_note:
                    sys.exit(1)
                # The transcript is good: keep it in the note with My notes, and
                # offer "Generate notes". Not a failed run, or "Try again" would
                # transcribe a copy into a second note. The recording stays even
                # with keep_recordings off, as it did when this run failed.
                print("SUMMARY_DISCARDED", flush=True)
                _save_transcript_only_note(keep_audio=True)
                return

        print("STREAM_COMPLETE", flush=True)

        # Step 3: Generate title (an early note already generated one)
        if early is None:
            session_name = _refresh_edited_title(name)
        else:
            session_name = early['session_name']
            # The early note was on screen for the whole refine pass: keep a
            # rename the user made there instead of restoring the early title.
            try:
                on_disk = _parse_meeting_markdown(placeholder_note)['session_info'].get('name')
                if on_disk:
                    session_name = on_disk
            except Exception as e:
                logger.debug(f"Could not re-read the early note's title: {e}")
        # Still auto-named only when there was no early note, or its title
        # generation failed and the user hasn't renamed it since.
        if session_name == name and _AUTO_NAMED_PATTERN.match(session_name):
            try:
                generated_title = recorder.summarizer.generate_title(
                    streamed_md, transcript_text, language=output_language
                )
                generated_title = _apply_chinese_variant(generated_title)
                if generated_title:
                    session_name = _refresh_edited_title(generated_title)
                    if session_name == generated_title:
                        print(f"TITLE:{session_name}", flush=True)
            except Exception as e:
                logger.warning(f"Title generation failed: {e}")

        # Step 4: Save as .md
        audio_path = Path(audio_file)
        summary_path = recorder.output_dir / f"{audio_path.stem}_summary.md"

        # Save as .md only (primary format for new meetings)
        summary_path = summary_path.with_suffix('.md')
        processed_at = _meeting_start_iso(summary_path)
        md_meta = {
            'title': _refresh_edited_title(session_name),
            'date': processed_at,
            'duration_seconds': int(duration_seconds) if duration_seconds else None,
            'language': output_language,
            'configured_language': configured_language,
            'detected_language': transcript_data.get('detected_language'),
            'is_diarised': transcript_data.get('is_diarised', False),
        }
        # Mark live-sourced meetings (#207) so the UI and future code know this
        # transcript came from the live capture, not a batch transcription.
        if is_live_transcript:
            md_meta['is_live_transcript'] = True
        elif batch_has_gaps:
            md_meta['transcript_gaps'] = True
        if notes_stale:
            md_meta['notes_stale'] = True
        # The early note was readable for the whole refine pass: a space the
        # user moved it into lives only in its frontmatter, so carry it over
        # (the title is re-read above, My notes just below).
        carried_folders = _read_note_edits(summary_path).get('folders')
        if carried_folders:
            md_meta['folders'] = carried_folders
        md_lines = _render_frontmatter(md_meta)
        md_lines.append('')
        md_lines.append(streamed_md)
        md_lines.append('')
        md_lines.append('## Transcript')
        md_lines.append('')
        md_lines.append(diarised_text or transcript_text)
        # Re-read My notes right before writing (see _refresh_edited_notes): the
        # summary just streamed for seconds/minutes, during which the user may
        # have edited My notes on the note — don't clobber that with the snapshot.
        notes_text = _refresh_edited_notes(notes_text)
        if notes_text:
            md_lines.append('')
            md_lines.append('## User Notes')
            md_lines.append('')
            md_lines.append(my_notes_text(notes_text))
        recorder.save_note_with_transcripts(
            lambda: _atomic_write_text(summary_path, '\n'.join(md_lines))
        )
        _add_callers_to_participants(recorder.output_dir, audio_path.stem)
        _write_original_snapshot(summary_path)

        # Persist the raw diarization clusters/embeddings this run already
        # computed (zero extra diarization cost -- see
        # src.transcriber._tag_channel_segments' clusters_out param) so
        # src.speaker_suggestions has something to read for this meeting.
        # Previously only the separate, manual backfill-speaker-embeddings
        # CLI command ever wrote this sidecar, so a normally-recorded
        # meeting never got a Speakers review panel at all, even when
        # diarization succeeded (is_diarised: true).
        _persist_speaker_sidecar(recorder.output_dir, audio_path.stem, transcript_data)

        # Clean up audio. When we fell back to the live transcript the batch
        # transcription was empty/failed, so KEEP the audio regardless of the
        # keep_recordings setting — it's the user's only retry material if they
        # want a proper batch transcript later (mirrors the failure path).
        from src.config import get_config
        if not (is_live_transcript or batch_has_gaps) and not get_config().get_keep_recordings():
            try:
                audio_path.unlink()
            except OSError:
                pass

        print(f"SAVED:{summary_path}", flush=True)

        # B3: if a non-Standard default template is configured, additionally
        # generate its report into the sidecar (best-effort; the Standard note
        # is already saved above).
        generate_default_template_report(
            summary_path, text_for_summary, notes_text, output_language,
            duration_minutes, config, recorder.summarizer,
        )

    asyncio.run(run())


@cli.command(name='get-whisper-model')
def get_whisper_model_cmd():
    """Get the configured Whisper model size."""
    from src.config import get_config
    config = get_config()
    print(json.dumps({
        "whisper_model": config.get_whisper_model(),
        "supported_models": list(config.SUPPORTED_WHISPER_MODELS),
    }))


@cli.command(name='list-whisper-models')
def list_whisper_models_cmd():
    """List supported Whisper models with metadata + installed status (UI)."""
    from src.config import get_config
    from src.whisper_models import (
        LANGUAGE_WHISPER_MODELS,
        SUPPORTED_WHISPER_MODELS,
        is_installed,
    )
    config = get_config()
    current = config.get_whisper_model()
    # An explicit field list: the download URL and hash stay in the backend.
    supported = {
        key: {
            "name": meta["name"],
            "size": meta["size"],
            "description": meta["description"],
            "speed": meta["speed"],
            "quality": meta["quality"],
            "installed": is_installed(key),
        }
        for key, meta in SUPPORTED_WHISPER_MODELS.items()
    }
    # Kept out of supported_models: those are the selectable main models,
    # and the renderer treats supported_models[0] as the Whisper engine's.
    language_models = {
        key: {
            "name": meta["name"],
            "language": meta["language"],
            "size": meta["size"],
            "description": meta["description"],
            "installed": is_installed(key),
        }
        for key, meta in LANGUAGE_WHISPER_MODELS.items()
    }
    print(json.dumps({
        "current_model": current,
        "supported_models": supported,
        "language_models": language_models,
        "language_models_enabled": config.get_language_models_enabled(),
        "provider": "local",
    }))


@cli.command(name='pull-whisper-model')
@click.argument('model_name')
def pull_whisper_model_cmd(model_name):
    """Download a Whisper model from HuggingFace, streaming progress lines."""
    from src.whisper_models import (
        LANGUAGE_WHISPER_MODELS,
        SUPPORTED_WHISPER_MODELS,
        ensure_model,
        get_last_download_error as get_whisper_download_error,
    )
    if model_name not in SUPPORTED_WHISPER_MODELS and model_name not in LANGUAGE_WHISPER_MODELS:
        print(json.dumps({"success": False, "error": f"Unknown model: {model_name}"}))
        return

    def emit(pct, done, total):
        # Match the Ollama pull format ("<status> <pct>%") so the Electron
        # progress parser can reuse the same regex.
        print(f"Downloading {pct}%", flush=True)

    # A damaged model fails verification (which removes it) and is
    # downloaded again instead of being reported as installed.
    ok, already_installed = ensure_model(model_name, emit)
    if ok and already_installed:
        print(json.dumps({"success": True, "model": model_name, "already_installed": True}))
    elif ok:
        print(json.dumps({"success": True, "model": model_name}))
    else:
        print(json.dumps({"success": False, "error": get_whisper_download_error() or "Download failed"}))


@cli.command(name='set-whisper-model')
@click.argument('model_size')
def set_whisper_model_cmd(model_size: str):
    """Set the Whisper model size."""
    from src.config import get_config
    config = get_config()
    if config.set_whisper_model(model_size):
        print(json.dumps({"success": True, "whisper_model": model_size}))
    else:
        print(json.dumps({
            "success": False,
            "error": f"Unsupported model: {model_size}",
            "supported_models": list(config.SUPPORTED_WHISPER_MODELS),
        }))


@cli.command(name='set-language-models-enabled')
@click.argument('enabled', type=bool)
def set_language_models_enabled_cmd(enabled: bool):
    """Set whether installed language-specific Whisper models are used."""
    from src.config import get_config
    config = get_config()
    if config.set_language_models_enabled(enabled):
        print(json.dumps({"success": True, "language_models_enabled": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to persist setting"}))


@cli.command(name='get-transcription-engine')
def get_transcription_engine_cmd():
    """Get the active ASR engine."""
    from src.config import get_config
    config = get_config()
    if config.load_failed:
        print(json.dumps({"success": False, "error": "Could not read transcription configuration"}))
        return
    print(json.dumps({
        "engine": config.get_transcription_engine(),
        "valid_engines": list(config.VALID_TRANSCRIPTION_ENGINES),
    }))


@cli.command(name='set-transcription-engine')
@click.argument('engine')
@click.option('--whisper-model', help='Save this main Whisper model together with the engine.')
@click.option('--expected-engine', help='Save only if this engine is still active.')
def set_transcription_engine_cmd(
    engine: str, whisper_model: Optional[str], expected_engine: Optional[str]
):
    """Set the active ASR engine. Used by Settings → Transcribe."""
    from src.config import TranscriptionEngineChangedError, get_config
    config = get_config()
    try:
        saved = config.set_transcription_engine(
            engine, whisper_model=whisper_model, expected_engine=expected_engine
        )
    except TranscriptionEngineChangedError as error:
        print(json.dumps({
            "success": False,
            "error": str(error),
            "error_code": "transcription_engine_changed",
        }))
        return
    if saved:
        print(json.dumps({"success": True, "engine": engine}))
    else:
        print(json.dumps({
            "success": False,
            "error": (
                "Could not save the Whisper engine and model" if whisper_model is not None
                else f"Invalid engine: {engine}" if engine not in config.VALID_TRANSCRIPTION_ENGINES
                else "Could not save the transcription engine"
            ),
            "valid_engines": list(config.VALID_TRANSCRIPTION_ENGINES),
        }))


@cli.command(name='get-diarization-engine')
def get_diarization_engine_cmd():
    """Get the macOS speaker-diarization engine ('sortformer' or 'nemotron3')."""
    from src.config import get_config
    config = get_config()
    print(json.dumps({
        "engine": config.get_diarization_engine(),
        "valid_engines": list(config.VALID_DIARIZATION_ENGINES),
    }))


@cli.command(name='set-diarization-engine')
@click.argument('engine')
def set_diarization_engine_cmd(engine: str):
    """Set the speaker-diarization engine. Used by Settings -> Transcribe.

    Anything but the Sortformer default is only saved once its models are
    ready: meeting processing never downloads models, so saving an engine
    whose models are missing would silently degrade every later meeting to
    channel-only "You"/"Others" labels.
    """
    from src.config import get_config
    config = get_config()
    if engine not in config.VALID_DIARIZATION_ENGINES:
        print(json.dumps({
            "success": False,
            "error": f"Invalid engine: {engine}",
            "valid_engines": list(config.VALID_DIARIZATION_ENGINES),
        }))
        return
    if engine != "sortformer":
        status = _run_speaker_model_command("model-status", timeout=15, engine=engine)
        if not (status.get("success") and status.get("ready")):
            print(json.dumps({
                "success": False,
                "models_ready": False,
                "error": "The models for this speaker detection engine are not downloaded",
            }))
            return
    if config.set_diarization_engine(engine):
        print(json.dumps({"success": True, "engine": engine}))
    else:
        print(json.dumps({"success": False, "error": "Failed to persist setting"}))


@cli.command(name='list-parakeet-models')
def list_parakeet_models_cmd():
    """List Parakeet models with metadata + installed status (UI)."""
    from src.parakeet_models import SUPPORTED_PARAKEET_MODELS, is_installed, DEFAULT_MODEL_ID
    supported = {
        key: {**meta, "installed": is_installed(key)}
        for key, meta in SUPPORTED_PARAKEET_MODELS.items()
    }
    print(json.dumps({
        "current_model": DEFAULT_MODEL_ID,
        "supported_models": supported,
        "provider": "local",
    }))


@cli.command(name='parakeet-status')
def parakeet_status_cmd():
    """Cheap check the Setup wizard polls to decide whether step 2 can be skipped."""
    from src.parakeet_models import is_installed, DEFAULT_MODEL_ID
    print(json.dumps({
        "model": DEFAULT_MODEL_ID,
        "installed": is_installed(DEFAULT_MODEL_ID),
    }))


@cli.command(name='get-openai-asr-config')
def get_openai_asr_config_cmd():
    """Return the current OpenAI-compatible ASR endpoint config (non-secret)."""
    from src.config import get_config
    config = get_config()
    print(json.dumps({
        "success": True,
        "api_url": config.get_openai_asr_api_url(),
        # Never return the actual key. This reflects only whether the env-var
        # key is present in THIS process; the Electron main process overrides
        # it with its safeStorage-backed hasOpenAiAsrKey() check, which is the
        # authoritative source of truth.
        "api_key_set": bool(config.get_openai_asr_api_key()),
        "model": config.get_openai_asr_model(),
    }))


@cli.command(name='set-openai-asr-config')
@click.option('--api-url', default=None, help='Base URL of the OpenAI-compatible STT endpoint')
@click.option('--model', default=None, help='Model name (e.g. whisper-1)')
@click.option('--if-api-url', default=None, hidden=True)
@click.option('--if-model', default=None, hidden=True)
def set_openai_asr_config_cmd(api_url, model, if_api_url, if_model):
    """Persist OpenAI-compatible ASR endpoint settings (url/model only).

    The API key is intentionally NOT accepted here -- it is a credential and
    is stored encrypted by the Electron main process (safeStorage), never
    passed through argv or written to config.json. Omit an option to leave it
    unchanged.
    """
    from src.config import get_config
    config = get_config()
    errors = []

    # Every mutation needs an authoritative locked read. A model-only update
    # must not turn an unreadable existing file into a defaults-based rewrite
    # that drops a legacy key or unrelated settings.
    guarded = bool(if_api_url and if_model)
    if (if_api_url is not None or if_model is not None) and not guarded:
        errors.append("A config restore requires both the current endpoint and model")
    elif not config.begin_transaction(require_readable_disk=True):
        errors.append("Failed to start config transaction")
    else:
        try:
            # Compare under the write lock so a concurrent Settings update
            # is left in place along with its credentials.
            unchanged = not guarded or (
                config.get_openai_asr_api_url() == if_api_url
                and config.get_openai_asr_model() == if_model
            )
            if unchanged:
                if api_url is not None:
                    # A legacy plaintext key added after Electron migration
                    # would risk being bound to the wrong origin on cleanup.
                    if config.has_legacy_openai_asr_api_key():
                        errors.append("Legacy ASR credential must be migrated before changing endpoint")
                    elif not config.set_openai_asr_api_url(api_url, restore_disabled=guarded):
                        errors.append("Failed to save api_url")
                if model is not None and not config.set_openai_asr_model(model):
                    errors.append("Failed to save model")

            if errors:
                config.rollback_transaction()
            elif not config.commit_transaction():
                errors.append("Failed to save config")
        except Exception:
            config.rollback_transaction()
            raise

    if errors:
        print(json.dumps({"success": False, "error": "; ".join(errors)}))
    else:
        print(json.dumps({
            "success": True,
            "api_url": config.get_openai_asr_api_url(),
            "api_key_set": bool(config.get_openai_asr_api_key()),
            "model": config.get_openai_asr_model(),
        }))


@cli.command(name='remove-legacy-openai-asr-api-key')
def remove_legacy_openai_asr_api_key_cmd():
    """Remove a plaintext legacy ASR key after safeStorage migration.

    The value is never accepted, printed, or logged by this CLI. Electron has
    already encrypted and read it back before invoking this command. Its
    SHA-256 snapshot digest reaches this command only through a targeted env
    variable, so a concurrent replacement cannot be deleted by mistake.
    """
    import os

    from src.config import get_config
    config = get_config()
    expected_snapshot_digest = os.environ.get(
        "STENOAI_OAI_LEGACY_SNAPSHOT_DIGEST", ""
    )
    if config.remove_legacy_openai_asr_api_key(expected_snapshot_digest):
        print(json.dumps({"success": True}))
    else:
        print(json.dumps({"success": False, "error": "Legacy ASR key changed or was not removed"}))


@cli.command(name='onnx-selftest')
def onnx_selftest_cmd():
    """Prove ONNX Runtime's native libraries load + run inside the bundle.

    CI's other smoke tests (``parakeet-status``) only touch a Python id
    string and never construct an InferenceSession, so a missing or broken
    onnxruntime native DLL — the well-documented PyInstaller-on-Windows
    gotcha (microsoft/onnxruntime#25193) — would still build green and only
    fail at the user's first transcription. This loads the bundled Silero
    VAD model (a few hundred KB, no network) and runs one inference, which
    forces the native session libs to load and execute. The same DLLs back
    the onnx-asr Parakeet path on Windows/Linux, so a pass here means the
    ASR session libs are present too.

    Prints ``ONNX_SELFTEST_OK`` and exits 0 on success; prints the error and
    exits 1 on any failure so CI fails the build.
    """
    try:
        import numpy as np
        from src.silero_vad import SileroVAD, VAD_CHUNK_SAMPLES
        vad = SileroVAD()
        prob = vad.predict(np.zeros((VAD_CHUNK_SAMPLES,), dtype=np.float32))
        # On non-darwin the Parakeet backend is onnx-asr. Importing it here
        # catches bundling gaps the VAD check misses — notably onnx_asr's
        # `importlib.metadata.version("onnx-asr")` at import, which needs the
        # package metadata copied into the bundle (copy_metadata in the spec).
        if sys.platform != "darwin":
            import onnx_asr  # noqa: F401

        # Long-file windowing self-check. The actual ASR weights (670 MB)
        # aren't in CI, so we can't recognise real audio here — but we CAN
        # prove the manual windowing in _parakeet_onnx.transcribe_file slices
        # a >120 s array into multiple windows and merges them, end-to-end in
        # the frozen bundle, by driving it with a stub recogniser. This catches
        # a numpy/slicing bundling gap or a windowing regression offline.
        from src import _parakeet_onnx as _onnx
        long_samples = np.zeros(130 * _onnx._SAMPLE_RATE, dtype=np.float32)

        class _CountingModel:
            def __init__(self):
                self.calls = 0

            def recognize(self, window, sample_rate=None):
                self.calls += 1
                from types import SimpleNamespace
                return SimpleNamespace(text="", tokens=[], timestamps=[])

        counter = _CountingModel()
        merged = _onnx._transcribe_windows(counter, long_samples)
        if counter.calls < 2:
            raise RuntimeError(
                f"windowing produced {counter.calls} window(s) for a 130 s array; expected >= 2"
            )
        if not isinstance(merged, _onnx._SimpleResult):
            raise RuntimeError("windowing did not return a _SimpleResult")

        print(f"ONNX_SELFTEST_OK prob={float(prob):.4f} windows={counter.calls}")
    except Exception as e:
        print(f"ONNX_SELFTEST_FAIL: {e}", file=sys.stderr)
        sys.exit(1)


@cli.command(name='warmup-parakeet')
def warmup_parakeet_cmd():
    """Pre-load Parakeet weights to warm the OS page cache.

    Fired by Electron at app launch (best-effort, non-blocking). The
    subprocess loads the model end-to-end and exits — when the actual
    recording subprocess later spawns and calls ``ensure_loaded``, the
    model files are already in the OS page cache so disk I/O is
    near-instant. Does NOT eliminate the per-subprocess MLX parse cost
    (that requires a long-running daemon), but it shaves the visible
    portion of "first record after launch is slow" by ~1 s on modern
    SSDs and more on cold caches.

    Silent on success — Electron parses only the exit code. On
    'model not installed' (fresh user before Setup runs), exits 0
    without loading; the cost of trying to load a missing model is
    higher than just skipping.
    """
    from src.parakeet_models import is_installed, DEFAULT_MODEL_ID
    if not is_installed(DEFAULT_MODEL_ID):
        return
    try:
        from src.parakeet import ensure_loaded
        ensure_loaded()
    except Exception as e:
        # Best-effort: a warmup failure must never block app startup.
        # Log to stderr so the Electron debug log captures it, but
        # exit 0 so main.js doesn't surface it as an error to the user.
        print(f"warmup-parakeet failed: {e}", file=sys.stderr)


@cli.command(name='download-parakeet-model')
@click.argument('model_id', required=False)
def download_parakeet_model_cmd(model_id):
    """Download a snapshot, emitting structured progress before the result."""
    from src.parakeet_models import (
        DEFAULT_MODEL_ID,
        SUPPORTED_PARAKEET_MODELS,
        download,
        get_last_download_error,
        is_installed,
    )
    target = model_id or DEFAULT_MODEL_ID
    if target not in SUPPORTED_PARAKEET_MODELS:
        print(json.dumps({"success": False, "error": f"Unknown model: {target}"}))
        return
    if is_installed(target):
        print(json.dumps({"success": True, "model": target, "already_installed": True}))
        return

    def emit(progress: dict):
        print("PARAKEET_PULL_PROGRESS:" + json.dumps(progress), flush=True)

    ok = download(target, emit)
    if ok:
        print(json.dumps({"success": True, "model": target}))
    else:
        print(json.dumps({"success": False, "error": get_last_download_error() or "Download failed"}))


@cli.command(name='get-keep-recordings')
def get_keep_recordings_cmd():
    """Get whether recordings are kept after processing."""
    from src.config import get_config
    config = get_config()
    print(json.dumps({"keep_recordings": config.get_keep_recordings()}))


@cli.command(name='set-keep-recordings')
@click.argument('enabled', type=bool)
def set_keep_recordings_cmd(enabled: bool):
    """Set whether recordings are kept after processing."""
    from src.config import get_config
    config = get_config()
    if config.set_keep_recordings(enabled):
        print(json.dumps({"success": True, "keep_recordings": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to persist setting"}))


@cli.command(name='get-auto-install-when-idle')
def get_auto_install_when_idle_cmd():
    """Get whether updates auto-install when the app is idle."""
    from src.config import get_config
    config = get_config()
    print(json.dumps({"auto_install_when_idle": config.get_auto_install_when_idle()}))


@cli.command(name='set-auto-install-when-idle')
@click.argument('enabled', type=bool)
def set_auto_install_when_idle_cmd(enabled: bool):
    """Set whether updates auto-install when the app is idle."""
    from src.config import get_config
    config = get_config()
    if config.set_auto_install_when_idle(enabled):
        print(json.dumps({"success": True, "auto_install_when_idle": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to persist setting"}))


@cli.command(name='set-keep-running')
@click.argument('enabled', type=bool)
def set_keep_running_cmd(enabled: bool):
    """Set whether Steno keeps running when its window is closed."""
    from src.config import get_config
    config = get_config()
    if config.set_keep_running_enabled(enabled):
        print(json.dumps({"success": True, "keep_running_enabled": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to persist setting"}))


@cli.command(name='set-spellcheck')
@click.argument('enabled', type=bool)
def set_spellcheck_cmd(enabled: bool):
    """Set whether spelling is checked while typing."""
    from src.config import get_config
    config = get_config()
    if config.set_spellcheck_enabled(enabled):
        print(json.dumps({"success": True, "spellcheck_enabled": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to persist setting"}))


@cli.command(name='get-identity-matching-enabled')
def get_identity_matching_enabled_cmd():
    """Get whether cross-recording speaker identification is enabled."""
    from src.config import get_config
    config = get_config()
    print(json.dumps({"identity_matching_enabled": config.get_identity_matching_enabled()}))


@cli.command(name='set-identity-matching-enabled')
@click.argument('enabled', type=bool)
def set_identity_matching_enabled_cmd(enabled: bool):
    """Set whether cross-recording speaker identification is enabled."""
    from src.config import get_config
    config = get_config()
    if config.set_identity_matching_enabled(enabled):
        print(json.dumps({"success": True, "identity_matching_enabled": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to persist setting"}))


@cli.command(name='get-summaries-deferred')
def get_summaries_deferred_cmd():
    """Whether notes were left to be set up later."""
    from src.config import get_config
    print(json.dumps({"summaries_deferred": get_config().get_summaries_deferred()}))


@cli.command(name='defer-summaries')
def defer_summaries_cmd():
    """"Set up notes later" in first-run setup: record and transcribe now,
    choose where notes are written in Settings. Downloads nothing and keeps
    the provider; while it is the local one, no note is written (see
    _notes_generated_automatically)."""
    from src.config import get_config
    ok = get_config().set_summaries_deferred(True)
    print(json.dumps({"success": bool(ok)}))
    if not ok:
        sys.exit(1)


@cli.command(name='get-auto-summarize')
def get_auto_summarize_cmd():
    """Get whether notes are generated automatically after transcription."""
    from src.config import get_config
    config = get_config()
    print(json.dumps({"auto_summarize_enabled": config.get_auto_summarize_enabled()}))


@cli.command(name='set-auto-summarize')
@click.argument('enabled', type=bool)
def set_auto_summarize_cmd(enabled: bool):
    """Set whether notes are generated automatically after transcription."""
    from src.config import get_config
    config = get_config()
    if config.set_auto_summarize_enabled(enabled):
        print(json.dumps({"success": True, "auto_summarize_enabled": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to persist setting"}))


@cli.command(name='get-obsidian-sync')
def get_obsidian_sync_cmd():
    """Get whether notes are mirrored to an Obsidian vault (#413)."""
    from src.config import get_config
    config = get_config()
    print(json.dumps({"obsidian_sync_enabled": config.get_obsidian_sync_enabled()}))


@cli.command(name='set-obsidian-sync')
@click.argument('enabled', type=bool)
def set_obsidian_sync_cmd(enabled: bool):
    """Enable/disable mirroring notes to an Obsidian vault."""
    from src.config import get_config
    config = get_config()
    if config.set_obsidian_sync_enabled(enabled):
        print(json.dumps({"success": True, "obsidian_sync_enabled": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to persist setting"}))


@cli.command(name='get-obsidian-vault-path')
def get_obsidian_vault_path_cmd():
    """Get the configured Obsidian vault folder (empty = not configured)."""
    from src.config import get_config
    config = get_config()
    print(json.dumps({"obsidian_vault_path": config.get_obsidian_vault_path()}))


@cli.command(name='set-obsidian-vault-path')
@click.argument('vault_path', default='')
def set_obsidian_vault_path_cmd(vault_path):
    """Set the Obsidian vault folder (empty to clear)."""
    from src.config import get_config
    config = get_config()
    if config.set_obsidian_vault_path(vault_path):
        print(json.dumps({"success": True, "obsidian_vault_path": vault_path}))
    else:
        print(json.dumps({"success": False, "error": "Failed to set vault path"}))


def _mcp_settings_payload(config) -> dict:
    return {
        "mcp_folder_allowlist": config.get_mcp_folder_allowlist(),
        "mcp_exclude_transcripts": config.get_mcp_exclude_transcripts(),
    }


@cli.command(name='get-mcp-settings')
def get_mcp_settings_cmd():
    """Get what the Steno MCP server lets AI assistants read."""
    from src.config import get_config
    print(json.dumps(_mcp_settings_payload(get_config())))


@cli.command(name='set-mcp-settings')
@click.option('--exclude-transcripts', type=bool, default=None,
              help='Serve notes only (no transcripts) to AI assistants.')
@click.option('--folders', 'folders_json', default=None,
              help='JSON array of folder ids assistants may read, or "all".')
def set_mcp_settings_cmd(exclude_transcripts, folders_json):
    """Set the Steno MCP server's scope (folder allowlist, transcripts)."""
    from src.config import get_config
    config = get_config()
    if folders_json is not None:
        if folders_json == 'all':
            folder_ids = None
        else:
            try:
                folder_ids = json.loads(folders_json)
            except ValueError:
                print(json.dumps({"success": False, "error": "Invalid folder list"}))
                return
            if not isinstance(folder_ids, list):
                print(json.dumps({"success": False, "error": "Invalid folder list"}))
                return
        if not config.set_mcp_folder_allowlist(folder_ids):
            print(json.dumps({"success": False, "error": "Invalid folder list"}))
            return
    if exclude_transcripts is not None:
        if not config.set_mcp_exclude_transcripts(exclude_transcripts):
            print(json.dumps({"success": False, "error": "Failed to persist setting"}))
            return
    print(json.dumps({"success": True, **_mcp_settings_payload(config)}))


@cli.command(name='get-silence-auto-stop')
def get_silence_auto_stop_cmd():
    """Get whether recordings auto-stop on a stretch of silence + the duration."""
    from src.config import get_config
    config = get_config()
    print(json.dumps({
        "silence_auto_stop_enabled": config.get_silence_auto_stop_enabled(),
        "silence_auto_stop_minutes": config.get_silence_auto_stop_minutes(),
        "supported_minutes": list(config.SUPPORTED_SILENCE_AUTO_STOP_MINUTES),
    }))


@cli.command(name='set-silence-auto-stop-enabled')
@click.argument('enabled', type=bool)
def set_silence_auto_stop_enabled_cmd(enabled: bool):
    from src.config import get_config
    config = get_config()
    if config.set_silence_auto_stop_enabled(enabled):
        print(json.dumps({"success": True, "silence_auto_stop_enabled": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to persist setting"}))


@cli.command(name='set-silence-auto-stop-minutes')
@click.argument('minutes', type=int)
def set_silence_auto_stop_minutes_cmd(minutes: int):
    from src.config import get_config
    config = get_config()
    if config.set_silence_auto_stop_minutes(minutes):
        print(json.dumps({"success": True, "silence_auto_stop_minutes": minutes}))
    else:
        print(json.dumps({
            "success": False,
            "error": f"Unsupported minutes value; expected one of {list(config.SUPPORTED_SILENCE_AUTO_STOP_MINUTES)}",
        }))


@cli.command()
def status():
    """Show recorder status.

    Recording state is tracked in the Electron main process now (capture is
    renderer-driven), not in recorder_state.json — so this reports backend
    readiness ("READY") plus recent recordings. Used by main.js as a backend
    health check (get-status).
    """
    recorder = MeetingPipeline()

    print("🎙️ Steno Recorder Status")
    print("=" * 25)
    print("STATUS: READY")

    # Show recent recordings
    recordings = list(recorder.recordings_dir.glob("*.wav"))
    if recordings:
        recent = sorted(recordings, key=lambda x: x.stat().st_mtime, reverse=True)[:3]
        print(f"\nRecent recordings ({len(recordings)} total):")
        for recording in recent:
            size_mb = recording.stat().st_size / (1024 * 1024)
            print(f"  • {recording.name} ({size_mb:.1f}MB)")


class _PendingFinalsCoordinator:
    """Holds each channel's finalised-but-unshown utterance for up to
    ``PER_SEGMENT_BLEED_WINDOW_S`` so a same-instant utterance on the OTHER
    channel has a chance to arrive before either reaches the user — the
    live equivalent of the batch pipeline's ``_drop_per_segment_bleed``
    (``src/transcriber.py``), reusing its constants and Jaccard function
    directly instead of re-deriving them.

    An entry releases early, after ``MIN_HOLD_S``, once the other
    channel's VAD is confirmed idle — there's no plausible overlap
    incoming, so holding it out for the full window would just be added
    latency with no dedup benefit. This bounds mic-only recordings (system
    channel never active) and ordinary non-overlapping turn-taking to a
    fixed ``MIN_HOLD_S`` floor rather than the old single-channel path's
    true zero delay — a deliberate, small (500 ms) latency trade for the
    bleed-detection window; only genuine cross-channel overlap pays the
    full window.
    """

    # Grace period after the other channel goes idle before giving up on a
    # possible bleed match. Bridges the gap between a SpeechEnd event and
    # that channel's _finalise() actually landing an entry here (VAD flush
    # + Parakeet decode aren't instantaneous).
    MIN_HOLD_S = 0.5

    def __init__(self):
        self._pending = []
        # (entry, emitted_at) pairs already released to the user, kept for
        # PER_SEGMENT_BLEED_WINDOW_S so a late-arriving bleed partner whose
        # counterpart already left self._pending can still be caught — see
        # _resolve_against_recent.
        self._recent_emitted = []
        # The same for unclear entries, which come without text to match but
        # can end long after the speech they are an echo of.
        self._recent_for_unclear = []

    def add(self, channel, text, start, end, samples, unclear=False):
        if not text and not unclear:
            return
        self._pending.append({
            "channel": channel,
            "text": text,
            "start": start,
            "end": end,
            "samples": samples,
            "unclear": unclear,
            "added_at": time.monotonic(),
        })

    def _is_bleed_pair(self, e, other):
        """True if `e` and `other` (opposite channels) overlap in time and
        their text is similar enough to be the same underlying speech —
        the shared Jaccard/window/min-chars gate used by both
        _resolve_bleed and _resolve_against_recent."""
        from src.transcriber import (
            _token_jaccard, PER_SEGMENT_BLEED_JACCARD,
            PER_SEGMENT_BLEED_WINDOW_S, PER_SEGMENT_BLEED_MIN_CHARS,
        )
        if abs(other["start"] - e["start"]) > PER_SEGMENT_BLEED_WINDOW_S:
            return False
        if (len(e["text"]) < PER_SEGMENT_BLEED_MIN_CHARS
                or len(other["text"]) < PER_SEGMENT_BLEED_MIN_CHARS):
            return False
        return _token_jaccard(e["text"], other["text"]) >= PER_SEGMENT_BLEED_JACCARD

    def _resolve_bleed(self, entries):
        """Return the set of entry ids (all still in `entries`, i.e. not
        yet shown) to drop as bleed echoes. Compares every entry against
        every OTHER-channel entry in ``entries`` (ready or not — a
        not-yet-ready entry still carries real text and RMS, so there's
        no reason to wait on it before using it as a comparison point).
        Same rule as batch: Jaccard >= threshold on time-overlapping text
        means bleed; the lower-RMS side is the echo and gets dropped.
        Ties always favor mic ('You'), matching src/transcriber.py's
        _drop_per_segment_bleed default (`if mic_rms >= sys_rms:
        drop_sys`) — entries are compared from the mic side's
        perspective regardless of loop/insertion order, so a tie can't
        non-deterministically drop mic depending on which channel
        happened to finalise first."""
        drop_ids = set()
        for e in entries:
            for other in entries:
                if other is e or other["channel"] == e["channel"]:
                    continue
                if e["unclear"] or other["unclear"]:
                    continue
                if id(e) in drop_ids or id(other) in drop_ids:
                    continue
                if not self._is_bleed_pair(e, other):
                    continue
                mic_entry, sys_entry = (e, other) if e["channel"] == "You" else (other, e)
                mic_rms = _samples_rms(mic_entry["samples"])
                sys_rms = _samples_rms(sys_entry["samples"])
                if mic_rms >= sys_rms:
                    drop_ids.add(id(sys_entry))
                else:
                    drop_ids.add(id(mic_entry))
        return drop_ids

    def _is_echo_of(self, e, other):
        """True if the unclear entry `e` is probably `other` (opposite
        channel) heard once more. There is no text to compare, so this goes
        by time and loudness: `other` covers most of `e` and is no quieter.
        Between two unclear ones a tie favors mic, as in _resolve_bleed.
        Text is never dropped for an unclear entry."""
        if other["channel"] == e["channel"]:
            return False
        shared = min(e["end"], other["end"]) - max(e["start"], other["start"])
        if shared < (e["end"] - e["start"]) / 2:
            return False
        own_rms, other_rms = _samples_rms(e["samples"]), _samples_rms(other["samples"])
        if other["unclear"] and e["channel"] == "You":
            return other_rms > own_rms
        return other_rms >= own_rms

    def _resolve_against_recent(self, ready_entries):
        """Return the set of `ready_entries` ids to drop because they
        bleed-match something already emitted (in self._recent_emitted).

        A genuine bleed pair's two sides can become "ready" in different
        flush_ready() calls — the earlier side is already gone from
        self._pending by the time the later side is checked, so
        _resolve_bleed alone misses it (see flush_ready). There's no
        retraction mechanism (v1 constraint — see the module's live-
        speaker-fix design notes), so the earlier, already-shown side
        can't be un-shown; the only thing left to do is suppress the
        later duplicate outright, regardless of which side has higher
        RMS."""
        drop_ids = set()
        for e in ready_entries:
            for other, _emitted_at in self._recent_emitted:
                if other["channel"] == e["channel"]:
                    continue
                if e["unclear"] or other["unclear"]:
                    continue
                if self._is_bleed_pair(e, other):
                    drop_ids.add(id(e))
                    break
        return drop_ids

    def _resolve_unclear(self, drop_ids):
        """Return the ids of the pending unclear entries that are an echo of
        something shown or still to be shown. `drop_ids` are the text entries
        that will not be."""
        drop_ids = drop_ids | self._resolve_against_recent(self._pending)
        shown = [entry for entry, _ in self._recent_for_unclear]
        candidates = [e for e in [*self._pending, *shown] if id(e) not in drop_ids]
        unclear = [e for e in self._pending if e["unclear"]]
        echo_ids = {
            id(e) for e in unclear
            if any(not other["unclear"] and self._is_echo_of(e, other) for other in candidates)
        }
        # Loudest first, so that an echo cannot take another one with it.
        for e in sorted(unclear, key=lambda e: -_samples_rms(e["samples"])):
            if any(
                other["unclear"] and id(other) not in echo_ids and self._is_echo_of(e, other)
                for other in candidates
            ):
                echo_ids.add(id(e))
        return echo_ids

    def _remember_emitted(self, results, now):
        """Prune self._recent_emitted to the bleed window and record newly
        -released entries in it, so a later-arriving bleed partner can
        still be matched against them (_resolve_against_recent)."""
        from src.transcriber import PER_SEGMENT_BLEED_WINDOW_S
        self._recent_emitted = [
            (e, t) for (e, t) in self._recent_emitted
            if now - t <= PER_SEGMENT_BLEED_WINDOW_S
        ]
        self._recent_emitted.extend((e, now) for e in results)
        self._recent_for_unclear = [
            (e, t) for (e, t) in self._recent_for_unclear
            if now - t <= 2 * _LiveVadPipeline.MAX_UTTERANCE_S
        ] + [(e, now) for e in results]

    def flush_ready(self, other_idle, speech_starts=None):
        """``other_idle``: ``{"You": bool, "Others": bool}`` — True when
        that channel's VAD is not currently mid-utterance.
        ``speech_starts``: when its current utterance began, in seconds of the
        recording. Returns entries
        ready to emit (bleed losers already excluded), removing them from
        the pending set."""
        from src.transcriber import PER_SEGMENT_BLEED_WINDOW_S
        now = time.monotonic()
        drop_ids = self._resolve_bleed(self._pending)
        ready, not_ready = [], []
        for e in self._pending:
            age = now - e["added_at"]
            other_channel = "Others" if e["channel"] == "You" else "You"
            released = other_idle.get(other_channel, True) and age >= self.MIN_HOLD_S
            if not e["unclear"]:
                released = released or age >= PER_SEGMENT_BLEED_WINDOW_S
            elif not released and age >= self.MIN_HOLD_S:
                # A placeholder waits for the end of what the other side is
                # saying, unless that began too late for it to be an echo.
                other_start = (speech_starts or {}).get(other_channel, 0)
                released = other_start > (e["start"] + e["end"]) / 2
            (ready if released else not_ready).append(e)
        drop_ids |= self._resolve_unclear(drop_ids)
        self._pending = not_ready
        drop_ids |= self._resolve_against_recent(
            [e for e in ready if id(e) not in drop_ids],
        )
        results = [e for e in ready if id(e) not in drop_ids]
        results.sort(key=lambda e: e["start"])
        self._remember_emitted(results, now)
        return results

    def flush_all(self):
        """Force-emit every remaining entry regardless of hold age. Called
        once at shutdown so a trailing utterance inside the hold window
        still reaches the user instead of being silently dropped."""
        now = time.monotonic()
        drop_ids = self._resolve_bleed(self._pending)
        drop_ids |= self._resolve_unclear(drop_ids)
        drop_ids |= self._resolve_against_recent(
            [e for e in self._pending if id(e) not in drop_ids],
        )
        results = [e for e in self._pending if id(e) not in drop_ids]
        self._pending = []
        results.sort(key=lambda e: e["start"])
        self._remember_emitted(results, now)
        return results


def _samples_rms(samples) -> float:
    """Mean RMS amplitude of an in-memory float32 sample array. Live
    analogue of src/transcriber.py's ``_segment_rms`` (which reads the
    same metric from a WAV file) — the live path already holds each
    channel's utterance in memory, so there's no file to read. Only used
    to compare RMS BETWEEN the two channels for the same utterance, so the
    absolute scale doesn't need to match ``_segment_rms``'s PCM16 scale."""
    if samples is None or len(samples) == 0:
        return 0.0
    import numpy as np
    return float(np.sqrt(np.mean(np.square(samples, dtype=np.float64))))


def _emit_live_seg(speaker, text, start, end, is_final, unclear=False):
    """Print one LIVE_SEG line. An ``unclear`` segment has no text: the panel
    shows a placeholder for it, and everything that reads the live text (chat,
    early notes, fallback transcript) skips it like any empty segment."""
    if not text and not unclear:
        return
    print("LIVE_SEG:" + json.dumps({
        "text": text,
        "start": start,
        "end": end,
        "is_final": is_final,
        "speaker": speaker,
        **({"unclear": True} if unclear else {}),
    }), flush=True)


class _LiveVadPipeline:
    """VAD-gated batch transcription pipeline for ONE audio channel (mic or
    system) of the live-transcript consumer.

    Replaces the earlier parakeet-mlx streaming approach with the
    Granola / OpenOats / Meetily pattern: Silero VAD detects utterance
    boundaries; each closed utterance is batch-transcribed by Parakeet
    for a stable, finalised segment. While speech is in progress, a
    throttled re-transcribe of the trailing few seconds emits a partial
    so the user sees text forming in real time without flicker between
    unrelated decoder hypotheses.

    Two independent instances are driven by ``_live_stdin_consumer`` (see
    ``create_pair()``) — one per channel, each with its own Silero VAD
    state — so speaker identity comes from which channel actually
    contains the speech, not a post-hoc RMS guess on a pre-mixed mono
    stream. ``process()`` itself is channel-agnostic; it only touches this
    instance's own state.

    Protocol emitted on stdout (unchanged from earlier streaming consumer
    so main.js / preload / ipc.ts wiring is reused, plus a new `speaker`
    field):

      LIVE_READY:<config json>     once, after both models are loaded
      LIVE_SEG:<segment json>      per partial OR final; carries "speaker"
      LIVE_ERROR:<error json>      on any unrecoverable failure

    Partials are emitted directly (``_emit`` → stdout, no delay). Finals
    are NOT emitted directly — ``_finalise`` hands them to a shared
    ``_PendingFinalsCoordinator`` so a same-instant utterance on the other
    channel can be checked for bleed before either reaches the user; see
    ``_live_stdin_consumer``.

    Architecture notes:
      * Audio is consumed at 16 kHz mono float32, already split to this
        channel by the caller (the combined stdin stream is interleaved
        stereo; ``_live_stdin_consumer`` de-interleaves before calling
        ``process()``). The pipeline itself doesn't resample or split.
      * Preroll ring holds the most recent ``PREROLL_CHUNKS`` chunks of
        pre-speech audio so the first syllable of every utterance is
        recovered after VAD fires (Silero always trips slightly late).
      * Partials see the trailing ``PARTIAL_WINDOW_S`` of the utterance.
        At 15 s, a 4-5 sentence monologue stays fully visible in the live
        bubble (the prior 5 s window meant the rolling view dropped
        earlier sentences off-screen during continuous speech). Parakeet
        decodes 15 s in ~150-250 ms on Apple Silicon, comfortably under
        the 400 ms partial interval. Going wider (e.g. matching MAX at
        30 s) would risk decode time creeping past the interval and
        back-pressuring the stdin pipe.
      * Final fires on Silero's SpeechEnd OR when the utterance hits
        ``MAX_UTTERANCE_S`` so a monologue still produces output.
    """

    PARTIAL_INTERVAL_S = 0.4
    PARTIAL_WINDOW_S = 15.0
    MIN_UTTERANCE_S = 0.5
    MAX_UTTERANCE_S = 30.0
    PREROLL_CHUNKS = 2  # ≈ 512 ms at 256 ms per callback

    # Keep-pace guard (issue #357). Read + VAD + partial/final decode run
    # synchronously on the single stdin-consumer thread, so a partial decode
    # that takes longer than the audio it represents back-pressures the stdin
    # pipe and the sidecar drifts behind real time (measured ~670 ms partial
    # decode on a fanless M1 Air vs the 400 ms interval → ~94 % of partials
    # over budget, audio backing up across the recording). Partials are
    # best-effort display only — finals accumulate every sample regardless —
    # so when decode is slow we stretch the *effective* partial cadence to an
    # EWMA of measured decode time, dropping the partials that would otherwise
    # queue up while always draining stdin. On fast machines (decode ≪ the
    # interval) the effective cadence is the base interval, unchanged.
    #
    # Scope + known limits (kept deliberately per-channel; the shared decode
    # coordinator belongs with the strategic ANE/threading rework):
    #   * Cadence is tracked per channel, so two channels in *sustained*
    #     simultaneous speech each keep their own pace but their decodes still
    #     run serially on the one consumer thread — combined load can exceed
    #     real time. The dominant single-speaker case (and the issue's own
    #     measurements) is fully covered; continuous cross-talk on a fanless
    #     Air is the residual gap, bounded by the stdin queue on the JS side.
    #   * The EWMA only samples when a partial actually decodes, and its ALPHA
    #     smoothing means a one-off spike inflates the interval only partly and
    #     decays back over the next few partials of sustained speech.
    KEEP_PACE_SAFETY = 1.15         # headroom over measured decode time
    KEEP_PACE_ALPHA = 0.3           # EWMA weight for the newest decode sample
    # Ceiling on the stretched cadence. High enough that a genuinely slow
    # decoder (e.g. onnx-asr on a Windows CPU, several seconds per 15 s window)
    # can still stretch far enough to keep pace, while ALPHA smoothing keeps a
    # spurious spike from pinning partials at the ceiling.
    KEEP_PACE_MAX_INTERVAL_S = 8.0

    @classmethod
    def _load_shared(cls, source_rate, source_label):
        """Load Parakeet config shared by both channel pipelines. Returns
        ``(init_kwargs, ready_payload)`` — ``init_kwargs`` is a dict of
        shared __init__ kwargs (np, sr, SpeechStart, SpeechEnd,
        transcribe_samples, language); ``ready_payload`` is the LIVE_READY
        body for the caller to print once it has also finished
        constructing the per-channel VAD state. Returns ``None`` if any
        setup step fails (after emitting LIVE_ERROR). Callers should bail
        out on ``None``. Does NOT emit LIVE_READY itself — see
        ``create_pair``.
        """
        try:
            import numpy as _np
        except ImportError:
            print("LIVE_ERROR:" + json.dumps({"stage": "import_numpy"}), flush=True)
            return None

        # Live transcription is Parakeet-only. Whisper users get the
        # post-stop pipeline (src.transcriber.WhisperTranscriber) and no
        # live drawer; main.js gates this by not spawning the
        # `transcribe-stream` sidecar for whisper recordings. The defensive
        # check below catches anyone driving the CLI directly with a whisper
        # config.
        try:
            from src.config import get_config
            _cfg = get_config()
            engine = _cfg.get_transcription_engine()
            language = _cfg.get_language() or "auto"
        except Exception as e:
            print("LIVE_ERROR:" + json.dumps({
                "stage": "load_config", "error": str(e),
            }), flush=True)
            return None

        if engine != "parakeet":
            print("LIVE_ERROR:" + json.dumps({
                "stage": "engine_not_supported_for_live",
                "engine": engine,
                "message": (
                    f"Live transcription is Parakeet-only; engine is {engine!r}. "
                    "Switch to Parakeet in Settings → Transcribe, or rely on the "
                    "post-stop transcription pipeline."
                ),
            }), flush=True)
            return None

        try:
            from src.parakeet import (
                transcribe_samples, ensure_loaded, model_sample_rate,
            )
        except ImportError as e:
            print("LIVE_ERROR:" + json.dumps({
                "stage": "import_parakeet", "error": str(e),
            }), flush=True)
            return None

        try:
            from src.silero_vad import (
                SpeechStart, SpeechEnd, VAD_SAMPLE_RATE, VAD_CHUNK_SAMPLES,
            )
        except ImportError as e:
            print("LIVE_ERROR:" + json.dumps({
                "stage": "import_silero", "error": str(e),
            }), flush=True)
            return None

        try:
            sr = model_sample_rate()
        except Exception as e:
            print("LIVE_ERROR:" + json.dumps({
                "stage": f"load_{engine}", "error": str(e),
            }), flush=True)
            return None

        if sr != VAD_SAMPLE_RATE:
            # Silero is hard-pinned to 16 kHz; if Parakeet's expected rate
            # ever diverges we'd need a real resampler here. Surface it
            # loudly rather than silently producing garbage.
            print("LIVE_ERROR:" + json.dumps({
                "stage": "rate_mismatch",
                "error": f"parakeet_rate={sr} != silero_rate={VAD_SAMPLE_RATE}",
            }), flush=True)
            return None

        ready_payload = {
            "engine": engine,
            "language": language,
            "sample_rate": sr,
            "vad_chunk_samples": VAD_CHUNK_SAMPLES,
            "min_utterance_s": cls.MIN_UTTERANCE_S,
            "max_utterance_s": cls.MAX_UTTERANCE_S,
            "partial_interval_s": cls.PARTIAL_INTERVAL_S,
        }
        if source_rate is not None:
            ready_payload["source_rate"] = source_rate
        if source_label is not None:
            ready_payload["source"] = source_label

        # Pre-load the active engine so the first SpeechEnd doesn't pay
        # warm-load latency on the user's very first utterance.
        try:
            ensure_loaded()
        except Exception as e:
            print("LIVE_ERROR:" + json.dumps({
                "stage": "ensure_loaded", "error": str(e),
            }), flush=True)
            return None

        # LIVE_READY is NOT emitted here — the caller (create_pair) still
        # has to construct both channels' Silero VAD instances, and
        # LIVE_READY is documented (and main.js relies on it) to mean
        # "fully ready, both models loaded." Emitting it before that would
        # let the renderer flip to 'streaming' and then immediately get a
        # LIVE_ERROR if VAD construction fails.
        return {
            "np": _np,
            "sr": sr,
            "SpeechStart": SpeechStart,
            "SpeechEnd": SpeechEnd,
            "transcribe_samples": transcribe_samples,
            "language": language,
        }, ready_payload

    @classmethod
    def create_pair(cls, source_rate, source_label):
        """Load the shared model/VAD config once, construct both channels'
        Silero VAD state, and only THEN emit LIVE_READY (once) — so
        LIVE_READY genuinely means "both models loaded," matching what
        main.js/the renderer treat it as. Returns two independent pipeline
        instances — mic ("You") and system ("Others") — each with its own
        VAD state and a shared ``_PendingFinalsCoordinator`` for
        cross-channel bleed dedup. Returns ``(None, None)`` on failure
        (LIVE_ERROR already emitted)."""
        loaded = cls._load_shared(source_rate, source_label)
        if loaded is None:
            return None, None
        shared, ready_payload = loaded
        try:
            from src.silero_vad import SileroProcessor
            mic_vad = SileroProcessor()
            sys_vad = SileroProcessor()
        except Exception as e:
            print("LIVE_ERROR:" + json.dumps({
                "stage": "load_silero", "error": str(e),
            }), flush=True)
            return None, None
        print("LIVE_READY:" + json.dumps(ready_payload), flush=True)
        pending_finals = _PendingFinalsCoordinator()
        mic_pipeline = cls(vad=mic_vad, speaker="You",
                            pending_finals=pending_finals, **shared)
        sys_pipeline = cls(vad=sys_vad, speaker="Others",
                            pending_finals=pending_finals, **shared)
        return mic_pipeline, sys_pipeline

    def __init__(self, np, vad, sr, SpeechStart, SpeechEnd, transcribe_samples,
                 speaker, pending_finals, language="auto"):
        self.np = np
        self.vad = vad
        self.sr = sr
        self.SpeechStart = SpeechStart
        self.SpeechEnd = SpeechEnd
        self.transcribe_samples = transcribe_samples
        # "You" (mic) or "Others" (system) — fixed for this instance's
        # lifetime, carried on every emitted LIVE_SEG.
        self.speaker = speaker
        self.pending_finals = pending_finals
        # The language the user picked. Parakeet guesses the language of each
        # utterance on its own, so transcribe_in_language() checks the text
        # against this one. "auto" takes whatever the model returns.
        self.language = "auto" if language in (None, "", "auto") else language
        self.partial_interval_samples = int(sr * self.PARTIAL_INTERVAL_S)
        self.partial_window_samples = int(sr * self.PARTIAL_WINDOW_S)
        self.min_utterance_samples = int(sr * self.MIN_UTTERANCE_S)
        self.max_utterance_samples = int(sr * self.MAX_UTTERANCE_S)

        # Mutable state for the run.
        self.speech_samples = np.empty((0,), dtype=np.float32)
        self.speech_start_offset = 0
        self.last_partial_count = 0
        self.last_partial_text = ""
        self.preroll: list = []
        self.cursor = 0
        # Keep-pace guard state (issue #357): EWMA of measured partial-decode
        # wall-time, used to stretch the effective partial cadence so a slow
        # decode can't back-pressure stdin. 0.0 until the first partial has
        # been timed (until then the fast path uses the base interval).
        self._partial_decode_ewma_s = 0.0
        # Set by the consumer: whether there is time for a second decode
        # (may_retry in src/live_language.py).
        self.has_time_for = lambda seconds, pace: True
        # Set by the consumer: whether decoding has to catch up with the audio.
        self.is_behind = lambda: False
        self._keep_pace_max_interval_samples = int(sr * self.KEEP_PACE_MAX_INTERVAL_S)

    def parse_float32_bytes(self, raw_bytes):
        """Parse raw little-endian float32 bytes into a 1-D float32 array.

        Used by the stdin consumer so the consumer itself doesn't need a
        guarded numpy import — the pipeline already failed at
        create_pair() time if numpy was missing, so by the time we get
        here it exists.
        ``.copy()`` because ``frombuffer`` returns a read-only view of
        the input bytes; downstream VAD code mutates in place.
        """
        return self.np.frombuffer(raw_bytes, dtype=self.np.float32).copy()

    def process(self, chunk):
        """Feed one float32 1-D chunk through the VAD + transcribe pipeline."""
        if chunk.size == 0:
            return
        was_in_speech = self.vad.in_speech
        events = self.vad.process(chunk)
        self.cursor += len(chunk)

        for ev in events:
            if isinstance(ev, self.SpeechStart):
                preroll_audio = (
                    self.np.concatenate(self.preroll) if self.preroll
                    else self.np.empty((0,), dtype=self.np.float32)
                )
                self.speech_samples = preroll_audio
                self.speech_start_offset = max(
                    0, self.cursor - len(chunk) - len(preroll_audio),
                )
                self.last_partial_count = 0
                self.last_partial_text = ""
            elif isinstance(ev, self.SpeechEnd):
                self._finalise()

        if self.vad.in_speech:
            self.speech_samples = self.np.concatenate([self.speech_samples, chunk])
            self.preroll = []
            if len(self.speech_samples) >= self.max_utterance_samples:
                self._finalise()
            else:
                self._maybe_emit_partial()
        else:
            self.preroll.append(chunk)
            if len(self.preroll) > self.PREROLL_CHUNKS:
                self.preroll.pop(0)

        if was_in_speech != self.vad.in_speech:
            logger.debug(
                "VAD transition: in_speech=%s buffer=%d samples",
                self.vad.in_speech, len(self.speech_samples),
            )

    def finalize(self):
        """Drain VAD on shutdown so a trailing utterance still emits.

        Callers should call this once after their input loop exits (EOF,
        stop_event set, etc.)."""
        for ev in self.vad.flush():
            if isinstance(ev, self.SpeechEnd):
                self._finalise()
        if len(self.speech_samples) >= self.min_utterance_samples:
            self._finalise()

    def _emit(self, text, start_samples, end_samples, is_final):
        _emit_live_seg(
            speaker=self.speaker,
            text=text,
            start=start_samples / self.sr,
            end=end_samples / self.sr,
            is_final=is_final,
        )

    def _transcribe(self, samples, may_retry):
        from src.live_language import transcribe_in_language
        return transcribe_in_language(
            samples, self.language, self.transcribe_samples, self.sr, may_retry=may_retry,
        )

    def _finalise(self):
        if len(self.speech_samples) < self.min_utterance_samples:
            self.speech_samples = self.np.empty((0,), dtype=self.np.float32)
            self.last_partial_count = 0
            self.last_partial_text = ""
            return
        try:
            text = self._transcribe(self.speech_samples, may_retry=self.has_time_for)
        except Exception as e:
            print("LIVE_ERROR:" + json.dumps({
                "stage": "transcribe_final", "error": str(e),
            }), flush=True)
            self.speech_samples = self.np.empty((0,), dtype=self.np.float32)
            self.last_partial_count = 0
            self.last_partial_text = ""
            return
        end_sample = self.speech_start_offset + len(self.speech_samples)
        # Route through the shared coordinator instead of emitting
        # directly — it holds the segment briefly so a same-instant
        # utterance on the other channel can be checked for bleed before
        # either reaches the user (see _live_stdin_consumer).
        self.pending_finals.add(
            channel=self.speaker,
            text=text or "",
            start=self.speech_start_offset / self.sr,
            end=end_sample / self.sr,
            samples=self.speech_samples,
            unclear=text is None,
        )
        # Advance the offset so a continued utterance (e.g. when
        # MAX_UTTERANCE_S forces a mid-monologue final) doesn't reuse the
        # just-emitted segment's start time on its next partial/final.
        self.speech_start_offset = end_sample
        self.speech_samples = self.np.empty((0,), dtype=self.np.float32)
        self.last_partial_count = 0
        self.last_partial_text = ""

    def _effective_partial_interval_samples(self):
        """Adaptive partial cadence in samples (issue #357 keep-pace guard).

        Base cadence is ``partial_interval_samples`` (0.4 s of audio). Once a
        partial decode has been timed and its EWMA exceeds that budget, the
        sidecar would fall behind real time, so we require at least as much
        *audio* between partials as the decode takes wall-clock (× a safety
        margin), capped at ``KEEP_PACE_MAX_INTERVAL_S`` so a one-off spike
        can't starve partials entirely. On fast machines (decode ≪ budget)
        this returns the base cadence unchanged.
        """
        if self._partial_decode_ewma_s <= 0.0:
            return self.partial_interval_samples
        pace_samples = int(self._partial_decode_ewma_s * self.KEEP_PACE_SAFETY * self.sr)
        effective = max(self.partial_interval_samples, pace_samples)
        return min(effective, self._keep_pace_max_interval_samples)

    def _record_partial_decode_time(self, dt_s):
        """Fold a measured partial-decode wall-time into the keep-pace EWMA."""
        if dt_s < 0:
            return
        if self._partial_decode_ewma_s <= 0.0:
            self._partial_decode_ewma_s = dt_s
        else:
            self._partial_decode_ewma_s = (
                (1.0 - self.KEEP_PACE_ALPHA) * self._partial_decode_ewma_s
                + self.KEEP_PACE_ALPHA * dt_s
            )

    def _maybe_emit_partial(self):
        delta = len(self.speech_samples) - self.last_partial_count
        if delta < self._effective_partial_interval_samples():
            return
        if len(self.speech_samples) < self.min_utterance_samples:
            return
        # A preview of old audio helps nobody, and the time it takes is missing
        # for the finals.
        if self.is_behind():
            return
        # Only the trailing window — re-transcribing the full utterance
        # every partial would scale O(n²) with utterance length.
        tail = self.speech_samples[-self.partial_window_samples:]
        decode_started = time.monotonic()
        try:
            # A preview in the wrong language is not worth a second decode: the
            # last one stays until the next, or the final.
            text = self._transcribe(tail, may_retry=lambda seconds, pace: False)
        except Exception as e:
            # Partials are best-effort. Don't tear down the consumer over
            # a transient decode hiccup; the next partial/final retries.
            # Still fold the wall-time spent into the keep-pace EWMA — a
            # decode that burns 700 ms before throwing is exactly the kind of
            # cost that must widen the cadence, or a failing decoder would
            # rebuild the backlog at the tight interval it was meant to relieve.
            self._record_partial_decode_time(time.monotonic() - decode_started)
            logger.debug("partial transcribe failed: %s", e)
            self.last_partial_count = len(self.speech_samples)
            return
        # Fold real decode wall-time into the keep-pace EWMA before anything
        # can early-return, so a slow machine widens the next interval even
        # when the text is empty or unchanged.
        self._record_partial_decode_time(time.monotonic() - decode_started)
        self.last_partial_count = len(self.speech_samples)
        if text and text != self.last_partial_text:
            self.last_partial_text = text
            self._emit(
                text,
                start_samples=self.speech_start_offset + max(
                    0, len(self.speech_samples) - self.partial_window_samples,
                ),
                end_samples=self.speech_start_offset + len(self.speech_samples),
                is_final=False,
            )


class _LiveLanguageSetting:
    """The picked language, followed while a recording runs: the live panel
    has a language picker. Reads the file itself, since constructing a Config
    can write migrations back."""

    def __init__(self, path, language):
        self._path = path
        self._language = language
        self._mtime = None

    def current(self):
        try:
            mtime = os.stat(self._path).st_mtime_ns
            if mtime != self._mtime:
                with open(self._path, encoding="utf-8") as f:
                    language = json.load(f).get("language")
                self._language = language if isinstance(language, str) and language else "auto"
                self._mtime = mtime
        except (OSError, ValueError, AttributeError):
            pass  # missing or half written: keep the last one, look again
        return self._language


class _LiveAudioInput:
    """Reads the audio on its own thread, so that the consumer knows how much is
    waiting while it decodes and whether the recording has ended."""

    # main.js gives the live process a few seconds after the recording stops.
    # What is not transcribed by then is missing from the live text, so extra
    # work has to fit into this time together with everything that waits.
    SPARE_S = 2.5
    # With this much audio waiting, previews are skipped.
    BEHIND_S = 1.0

    def __init__(self, stream, block_bytes, block_s):
        # Unbuffered: a thread that blocks in a buffered read would hold its
        # lock and crash the interpreter on exit.
        self._stream = getattr(stream, "raw", stream)
        self._block_bytes = block_bytes
        self._block_s = block_s
        # Bounded, so that main.js still notices a machine that is too slow.
        self._blocks = queue.Queue(maxsize=int(2 * self.SPARE_S / block_s))
        self._ended_at = None
        self._error = None
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        block = b""
        try:
            while True:
                data = self._stream.read(self._block_bytes - len(block))
                if not data:
                    break
                block += data
                if len(block) == self._block_bytes:
                    self._blocks.put(block)
                    block = b""
        except Exception as e:
            self._error = e  # next_block raises it
        self._ended_at = time.monotonic()
        if block:
            self._blocks.put(block)
        self._blocks.put(None)

    def next_block(self, stopped):
        """The next block, or ``None`` at the end or once ``stopped()``."""
        while not stopped():
            try:
                block = self._blocks.get(timeout=0.5)
            except queue.Empty:
                continue
            if block is None and self._error:
                raise self._error
            return block
        return None

    def is_behind(self):
        """Whether the recording has ended or a lot of audio waits."""
        return (self._ended_at is not None
                or self._blocks.qsize() * self._block_s > self.BEHIND_S)

    def has_time_for(self, seconds, pace):
        """Whether ``seconds`` of extra work would not cost any live text, on a
        machine that needs ``pace`` seconds to decode a second of audio."""
        if self._blocks.full():
            return False  # and nobody knows how much more waits in main.js
        # Twice, because the previews have to be decoded as well.
        waiting = self._blocks.qsize() * self._block_s * min(1, 2 * pace)
        since_end = 0.0 if self._ended_at is None else time.monotonic() - self._ended_at
        return waiting + since_end + seconds <= self.SPARE_S


def _live_stdin_consumer():
    """Live consumer fed by raw float32 stdin (renderer-driven system-audio
    path). The renderer captures mic + system audio via Web Audio and
    pushes 16 kHz INTERLEAVED STEREO float32 chunks (mic=L, system=R) to
    main.js over IPC; main.js spawns this subprocess and writes those
    chunks to our stdin. Each channel is de-interleaved here and driven
    through its own independent ``_LiveVadPipeline`` so speaker identity
    is a structural fact (which channel the audio came from), not a
    post-hoc RMS guess on a pre-mixed mono stream.

    Exits cleanly on stdin EOF (main.js closes the pipe on stop) or on
    SIGTERM. Input format is contract: 16 kHz interleaved stereo float32,
    native byte order. Any other input is undefined behaviour.
    """
    import sys
    import signal

    # numpy is imported (and guarded) inside _LiveVadPipeline._load_shared()
    # so an absent install emits LIVE_ERROR and returns None rather than
    # crashing the subprocess before main.js sees any signal.
    mic_pipeline, sys_pipeline = _LiveVadPipeline.create_pair(
        source_rate=None, source_label="stdin",
    )
    if mic_pipeline is None or sys_pipeline is None:
        return
    coordinator = mic_pipeline.pending_finals  # shared with sys_pipeline
    from src.config import get_config
    language_setting = _LiveLanguageSetting(get_config().config_path, mic_pipeline.language)

    # Signal handler: SIGTERM from main.js (on stop) should flush + exit
    # cleanly. SIGINT covers terminal Ctrl-C in dev runs.
    stop_flag = [False]
    def _on_signal(signum, frame):
        stop_flag[0] = True
    try:
        signal.signal(signal.SIGTERM, _on_signal)
        signal.signal(signal.SIGINT, _on_signal)
    except (AttributeError, ValueError):
        pass

    def _flush_ready():
        other_idle = {
            "You": not mic_pipeline.vad.in_speech,
            "Others": not sys_pipeline.vad.in_speech,
        }
        speech_starts = {
            pipe.speaker: pipe.speech_start_offset / pipe.sr
            for pipe in (mic_pipeline, sys_pipeline)
        }
        for e in coordinator.flush_ready(other_idle, speech_starts):
            _emit_live_seg(
                speaker=e["channel"], text=e["text"],
                start=e["start"], end=e["end"], is_final=True,
                unclear=e["unclear"],
            )

    # Read stdin in 4 KB blocks (~512 stereo frames per read at 16 kHz).
    # The block size is a latency-vs-syscall-overhead trade; smaller
    # blocks give finer VAD timing but more read() calls. 4 KB is
    # comfortable. Must stay a multiple of 8 bytes (one stereo frame = 2
    # float32 samples) — the pending-tail slicing below enforces that.
    BLOCK_BYTES = 4096
    pending = bytearray()
    try:
        audio = _LiveAudioInput(sys.stdin.buffer, BLOCK_BYTES, BLOCK_BYTES / 8 / mic_pipeline.sr)
        for pipe in (mic_pipeline, sys_pipeline):
            pipe.has_time_for = audio.has_time_for
            pipe.is_behind = audio.is_behind
        while True:
            block = audio.next_block(lambda: stop_flag[0])
            if not block:
                break  # EOF or SIGTERM
            pending.extend(block)
            n_frames = (len(pending) // 4) // 2  # stereo frames (L+R pairs)
            if n_frames == 0:
                continue
            # Slice off complete stereo frames; leave any partial-frame
            # tail in pending for the next read.
            usable_bytes = n_frames * 2 * 4
            usable = bytes(pending[:usable_bytes])
            del pending[:usable_bytes]
            mic_pipeline.language = sys_pipeline.language = language_setting.current()
            stereo = mic_pipeline.parse_float32_bytes(usable).reshape(-1, 2)
            mic_pipeline.process(mic_pipeline.np.ascontiguousarray(stereo[:, 0]))
            sys_pipeline.process(sys_pipeline.np.ascontiguousarray(stereo[:, 1]))
            _flush_ready()
        mic_pipeline.finalize()
        sys_pipeline.finalize()
        for e in coordinator.flush_all():
            _emit_live_seg(
                speaker=e["channel"], text=e["text"],
                start=e["start"], end=e["end"], is_final=True,
                unclear=e["unclear"],
            )
    except Exception as e:
        print("LIVE_ERROR:" + json.dumps({
            "stage": "consumer_loop", "error": str(e),
        }), flush=True)


@cli.command(name='transcribe-stream')
def transcribe_stream_cmd():
    """Run the VAD-gated live transcription consumer over raw stdin audio.

    The pipe contract: caller writes raw 16 kHz INTERLEAVED STEREO
    float32 little-endian samples (mic=L, system=R) to our stdin; we emit
    LIVE_READY / LIVE_SEG / LIVE_ERROR NDJSON lines to stdout, each
    LIVE_SEG carrying a "speaker": "You"|"Others" field set directly from
    which channel produced it. Used by main.js for the renderer-driven
    system-audio path, where the Web Audio capture is downsampled and
    interleaved in the renderer and pushed to us through IPC.
    """
    _live_stdin_consumer()


@cli.command()
def test():
    """Quick system test - check components can initialize"""
    print("🧪 Quick system test...")
    
    try:
        # Test transcriber availability
        print("🗣️ Testing Whisper transcriber...")
        if not WhisperTranscriber:
            print("❌ Whisper transcriber not available")
            print("ERROR: Whisper not installed")
            return
            
        try:
            from src.config import get_config
            transcriber = WhisperTranscriber(model_size=get_config().get_whisper_model())
            print("✅ Whisper transcriber ready")
        except Exception as e:
            print(f"❌ Whisper initialization failed: {e}")
            print(f"ERROR: {e}")
            return
        
        # Test Ollama availability (lightweight check)
        print("🧠 Testing Ollama availability...")
        if not OllamaSummarizer:
            print("❌ Ollama summarizer not available")
            print("ERROR: Ollama dependencies missing")
            return
            
        try:
            # Just check if we can initialize without making API calls
            summarizer = OllamaSummarizer()
            print("✅ Ollama summarizer ready")
        except Exception as e:
            print(f"❌ Ollama initialization failed: {e}")
            print(f"ERROR: {e}")
            return
        
        print("🎉 System check passed!")
        print("SUCCESS: All components are working correctly")
        
    except Exception as e:
        print(f"❌ System test failed: {e}")
        print(f"ERROR: {e}")
        return


def _parse_meeting_markdown(md_path):
    """Parse a .md meeting file into the standard meeting dict.

    Mirrored by parseMeetingMarkdown in app/meeting-markdown.js (the detail-page /
    get-meeting parser, which reads the .md directly to avoid a Python
    round-trip). The two MUST surface the same session_info / meeting-dict
    contract — they drift silently otherwise (see #346, and #313 for a prior
    drift). Any change here has to land there too.
    """
    content = md_path.read_text(encoding='utf-8')

    # Frontmatter boundaries come from the helper the note writers use, so
    # the list, detail and edit paths agree on where it ends (src/frontmatter.py,
    # mirrored by app/frontmatter.js).
    meta = {}
    split = split_frontmatter(content)
    body = split.body
    if split.frontmatter is not None:
        # ASCII whitespace only, as meeting-markdown.js trims it: a bare
        # strip() also removes Unicode spaces the JS parser keeps.
        body = body.strip(' \t\n\r\f\v')
        for line in split.frontmatter.strip().split('\n'):
            if ':' in line:
                key, _, value = line.partition(':')
                value = value.strip()
                if value.startswith('"') and value.endswith('"'):
                    import re as _re
                    value = _re.sub(r'\\(.)', lambda m: m.group(1), value[1:-1])
                elif value.startswith('['):
                    try:
                        value = json.loads(value)
                    except (ValueError, TypeError):
                        value = []
                elif value == 'null':
                    value = None
                elif value == 'true':
                    value = True
                elif value == 'false':
                    value = False
                else:
                    try:
                        value = int(value)
                    except (ValueError, TypeError):
                        pass
                meta[key.strip()] = value

    body = _normalize_markdown_for_parsing(body)

    # Parse markdown body into sections
    sections = {}
    current_section = None
    current_lines = []

    lines = body.split('\n')
    notes_at = user_notes_line(lines)
    for i, line in enumerate(lines):
        if line.startswith('## ') and i <= notes_at:
            if current_section:
                sections[current_section] = '\n'.join(current_lines).strip()
            current_section = line[3:].strip().lower()
            current_lines = []
        else:
            current_lines.append(line)
    if current_section:
        sections[current_section] = '\n'.join(current_lines).strip()

    # Extract structured fields
    participants = []
    if 'participants' in sections:
        participants = [p.strip() for p in sections['participants'].split(',') if p.strip()]

    key_points = []
    if 'key points' in sections:
        for line in sections['key points'].split('\n'):
            line = line.strip()
            if line.startswith('- '):
                key_points.append(line[2:])

    action_items = []
    if 'action items' in sections:
        for line in sections['action items'].split('\n'):
            line = line.strip()
            if line.startswith('- '):
                action_items.append(line[2:].replace('[ ] ', '').replace('[x] ', ''))

    discussion_areas = []
    if 'key topics' in sections:
        current_topic = None
        topic_lines = []
        for line in sections['key topics'].split('\n'):
            if line.startswith('### '):
                if current_topic:
                    discussion_areas.append({
                        'title': current_topic,
                        'analysis': '\n'.join(topic_lines).strip()
                    })
                current_topic = line[4:].strip()
                topic_lines = []
            else:
                topic_lines.append(line)
        if current_topic:
            discussion_areas.append({
                'title': current_topic,
                'analysis': '\n'.join(topic_lines).strip()
            })

    session_info = {
        'name': meta.get('title', md_path.stem),
        'processed_at': meta.get('date', ''),
        'duration_seconds': meta.get('duration_seconds'),
        'summary_file': str(md_path),
        'output_language': meta.get('language'),
        # Provenance of the output language, so recovery paths (reprocess /
        # generate-report / regen-title / chat) can tell a real user pin or
        # Whisper engine detection from a bare Parakeet fallback (#283). Old .md
        # files predating these keys read as None -> treated as no provenance
        # (re-detect), preserving prior behaviour.
        'configured_language': meta.get('configured_language'),
        'detected_language': meta.get('detected_language'),
    }
    # A meeting whose transcription crashed carries these markers so the UI
    # can render an honest failure state (and a future retry) rather than a
    # blank note. Only thread them through when present so normal meetings'
    # session_info shape is unchanged.
    if meta.get('transcription_failed'):
        session_info['transcription_failed'] = True
        session_info['reprocessable'] = bool(meta.get('reprocessable'))
        if meta.get('audio_file'):
            session_info['audio_file'] = meta.get('audio_file')
        if meta.get('error'):
            session_info['error'] = meta.get('error')
    # A live-sourced meeting (#207): the batch transcription was empty so this
    # transcript came from the live capture. Surface the flag so the UI can
    # tell the user no batch transcript exists.
    if meta.get('is_live_transcript'):
        session_info['is_live_transcript'] = True
    # The transcript is missing part of the audio (see _batch_has_gaps), and the
    # recording was kept: the UI says so and offers Re-transcribe.
    if meta.get('transcript_gaps'):
        session_info['transcript_gaps'] = True
    # A transcript-only meeting (#258): auto-summarize was off, so this note has
    # a transcript but no summary yet. Surface the flag so the UI can offer a
    # "Generate notes" CTA instead of a blank/"no summary" state.
    if meta.get('notes_generated') is False:
        session_info['notes_generated'] = False
    # A continued meeting whose transcript grew after its notes were generated
    # (continue-recording append): the summary no longer reflects the full
    # transcript. Surface the flag so the UI offers "Regenerate notes";
    # reprocess clears it when it rewrites the note.
    if meta.get('notes_stale'):
        session_info['notes_stale'] = True
    # An instant-stop placeholder: written from the live transcript at stop
    # while batch transcribe/summarise upgrades it in the background. Surface
    # the flag so the detail view shows a quiet "finishing up" affordance.
    if meta.get('processing'):
        session_info['processing'] = True
    # An early note (instant transcript): notes written from the live
    # transcript while the batch pass refines transcript + notes. Readable and
    # chat-able; the detail view shows a small "Refining transcript" marker.
    if meta.get('refining'):
        session_info['refining'] = True

    return {
        'session_info': session_info,
        'summary': sections.get('summary', ''),
        'participants': participants,
        'discussion_areas': discussion_areas,
        'key_points': key_points,
        'action_items': action_items,
        'transcript': sections.get('transcript', ''),
        'is_diarised': meta.get('is_diarised', False),
        'diarised_text': sections.get('transcript', '') if meta.get('is_diarised') else None,
        'user_notes': sections.get('user notes'),
        'folders': meta.get('folders', []),
        # Recording stems of continue-recording segments, in order (see
        # _append_segment_to_note). Re-transcribe needs them to find every
        # segment's audio.
        'continued_recordings': (
            meta['continued_recordings']
            if isinstance(meta.get('continued_recordings'), list) else []
        ),
    }


def _single_line(text: str) -> str:
    """Collapse any run of whitespace (including newlines/carriage returns) in
    a single participant name or action item down to one space, so one entry
    can only ever render as one `- ` line. Without this, a value containing
    its own blank line and text (e.g. "Alice\\n\\nACTION ITEMS:\\n- ...")
    would land in the assembled context looking like a second, forged section
    header rather than one list entry.
    """
    return ' '.join(text.split())


def _build_meeting_chat_context_parts(meeting_data: dict) -> list[str]:
    """Assemble the labelled sections sent to the model for single-meeting
    chat (the `query` / `query-streaming` commands), in the same order the
    note itself lays them out: summary, participants, key topics, key
    points, action items, transcript. Editing any of these sections in the
    note editor changes what the chat sees, because both read from the same
    parsed meeting_data dict.

    A section with nothing to say is omitted entirely rather than emitting
    an empty heading - that would waste context on a local model's small
    window and invite it to invent content to fill the gap.
    """
    parts = []
    if meeting_data.get('summary'):
        parts.append(f"SUMMARY:\n{meeting_data['summary']}")
    if meeting_data.get('participants'):
        names = '\n'.join(f"- {_single_line(p)}" for p in meeting_data['participants'])
        parts.append(f"PARTICIPANTS:\n{names}")
    if meeting_data.get('discussion_areas'):
        topics = '\n'.join(f"- {d['title']}: {d['analysis']}" for d in meeting_data['discussion_areas'])
        parts.append(f"KEY TOPICS:\n{topics}")
    if meeting_data.get('key_points'):
        points = '\n'.join(f"- {p}" for p in meeting_data['key_points'])
        parts.append(f"KEY POINTS:\n{points}")
    if meeting_data.get('action_items'):
        items = '\n'.join(f"- {_single_line(a)}" for a in meeting_data['action_items'])
        parts.append(f"ACTION ITEMS:\n{items}")
    if meeting_data.get('transcript'):
        parts.append(f"TRANSCRIPT:\n{meeting_data['transcript']}")
    return parts

def _has_transfer_audio(summary_file, stem, receipt):
    """Only report retained tracks in this meeting's own non-symlink media tree."""
    if not isinstance(receipt, dict) or not re.fullmatch(
        r"transfer_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", stem
    ):
        return False
    tracks = receipt.get("audio")
    if receipt.get("mediaDirectory") != stem or not isinstance(tracks, list) or len(tracks) > 15:
        return False
    try:
        root = summary_file.parent.resolve() / ".meeting-transfer"
        media = root / stem
        for directory in (root, media):
            if directory.is_symlink() or not directory.is_dir() or directory.resolve() != directory:
                return False
        for index, track in enumerate(tracks, 1):
            name = f"track-{index}.caf"
            if not isinstance(track, dict) or track.get("name") != name:
                continue
            candidate = media / name
            if not candidate.is_symlink() and candidate.is_file() and candidate.stat().st_size > 0:
                return True
    except OSError:
        pass
    return False


@cli.command()
def list_meetings():
    """List all processed meetings - optimized for fast loading"""
    from src.config import get_data_dirs, get_config
    dirs = get_data_dirs()
    output_dir = dirs["output"]

    # Ensure output directory exists
    output_dir.mkdir(parents=True, exist_ok=True)

    # Stems that still have their source recording on disk. Read as ONE
    # directory listing rather than a per-meeting existence check, because
    # this command is on the app's cold-start path and is deliberately
    # "optimized for fast loading" -- with a listing the cost is a single
    # syscall regardless of library size, and each meeting is then a set
    # lookup. Extension-agnostic on purpose: the capture pipeline saves
    # whatever the source produced (.webm system audio, .wav native
    # captures, .m4a/.mp3 imports), so only the stem is meaningful.
    def _recorded_stems(recordings_dir) -> set:
        try:
            # FILES only. A directory that happens to be named like a
            # recording (`recordings/note.wav/`) would otherwise report the
            # note as having audio it does not have. scandir keeps this a
            # single listing -- the is_file() check comes from the entry
            # already returned, not from an extra stat per name.
            return {
                Path(entry.name).stem
                for entry in os.scandir(recordings_dir)
                if entry.is_file()
            }
        except OSError:
            # No recordings dir yet (fresh install) is not an error -- it
            # just means nothing has audio.
            return set()

    def _summary_stem(summary_path) -> str:
        """`<stem>_summary.{md,json}` -> `<stem>`, stripping only a TRAILING
        marker. `str.replace` removes every occurrence, so a note whose own
        name contains the marker (`client_summary.v1_summary.md`) came back
        as `client.v1`. That was harmless while the stem only fed the
        dedup set, where a wrong-but-consistent key still dedups; matching
        it against real filenames on disk is what makes it visible. Same
        rule reprocess and app/main.js's delete path already use."""
        name = summary_path.stem
        return name[:-len('_summary')] if name.endswith('_summary') else name

    audio_stems = _recorded_stems(dirs["recordings"])

    # Collect summary files from current output dir (JSON preferred over MD)
    seen_files = set()
    seen_stems = set()
    summaries = []
    # JSON first — if both .json and .md exist, JSON wins (it has structured data)
    for pattern in ("*_summary.json", "*_summary.md"):
        for f in output_dir.glob(pattern):
            stem = _summary_stem(f)
            if stem not in seen_stems:
                summaries.append((f, stem))
                seen_files.add(f.resolve())
                seen_stems.add(stem)

    # Also scan the default location if a custom path is set,
    # so meetings stored before the path change remain visible
    custom = get_config().get_storage_path()
    if custom:
        from src.config import is_bundled, get_user_data_dir
        if is_bundled():
            default_output = get_user_data_dir() / "output"
        else:
            default_output = Path(__file__).parent / "output"
        if default_output.exists():
            # Meetings found here keep their audio in the DEFAULT recordings
            # dir, not the custom one -- they predate the path change.
            audio_stems |= _recorded_stems(default_output.parent / "recordings")
            for pattern in ("*_summary.json", "*_summary.md"):
                for f in default_output.glob(pattern):
                    stem = _summary_stem(f)
                    if f.resolve() not in seen_files and stem not in seen_stems:
                        summaries.append((f, stem))
                        seen_files.add(f.resolve())
                        seen_stems.add(stem)

    meetings = []

    # Single-pass: read each file once, extract sort key and data together
    for summary_file, stem in summaries:
        try:
            transfer_receipt = None
            if summary_file.suffix == '.md':
                parsed = _parse_meeting_markdown(summary_file)
                sort_key = parsed.get('session_info', {}).get('processed_at', '')
                # Strip the transcript (and diarised copy) from the LIST payload
                # to match the JSON path — the full text is fetched lazily by
                # get-meeting for the detail page. Keep has_transcript so the UI
                # still knows a transcript exists.
                essential_meeting = parsed
                essential_meeting['has_transcript'] = bool(parsed.get('transcript'))
                essential_meeting.pop('transcript', None)
                essential_meeting.pop('diarised_text', None)
            else:
                with open(summary_file, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                    transfer_receipt = data.get("steno_transfer")
                    sort_key = data.get('session_info', {}).get('processed_at', '')
                    essential_meeting = {
                        "session_info": data.get("session_info", {}),
                        "summary": data.get("summary", ""),
                        "participants": data.get("participants", []),
                        "discussion_areas": data.get("discussion_areas", []),
                        "key_points": data.get("key_points", []),
                        "action_items": data.get("action_items", []),
                        "has_transcript": bool(data.get("transcript")),
                        "is_diarised": data.get("is_diarised", False),
                        "diarised_text": data.get("diarised_text"),
                        "folders": data.get("folders", []),
                        "user_notes": data.get("user_notes"),
                    }
            # Whether the ORIGINAL audio is still on disk. keep_recordings
            # defaults off, so for most notes it is not -- and everything
            # that needs the audio (re-transcribe, speaker samples, any
            # future re-diarization) is silently unavailable without it,
            # with nothing in the list saying so until you open the note
            # and find the action missing.
            essential_meeting['has_audio'] = stem in audio_stems or _has_transfer_audio(
                summary_file, stem, transfer_receipt
            )
            # A date edited by hand into null, a number or a list is no date:
            # new Date(2026) in the app would show 1970. Such a note sorts
            # last and shows as undated.
            if not isinstance(sort_key, str):
                sort_key = ''
                info = essential_meeting.get('session_info')
                if isinstance(info, dict) and 'processed_at' in info:
                    info['processed_at'] = ''
            meetings.append((sort_key, essential_meeting))
        except Exception as e:
            logger.warning(f"Failed to load {summary_file}: {e}")
            continue

    meetings.sort(key=lambda x: x[0], reverse=True)
    meetings = [m for _, m in meetings]
    
    # Output as compact JSON for Electron (no indentation for speed)
    print(json.dumps(meetings, separators=(',', ':')))


def _discard_unneeded_backup(backup_path: Path) -> None:
    """Remove a `<name>.bak-<stamp>-<id>` copy whose original is byte-identical."""
    # The stamp and id after the last `.bak-` contain no `.bak-` of their own;
    # a stem may.
    try:
        original = backup_path.with_name(backup_path.name.rsplit('.bak-', 1)[0])
        if original.read_bytes() == backup_path.read_bytes():
            backup_path.unlink()
    except (OSError, ValueError):
        pass


def _backup_meeting_files(paths, stamp=None):
    """Copy each EXISTING file in `paths` to `<name>.bak-<YYYYmmddHHMMSS>-<unique id>`
    next to it (shutil.copy2) and return the backup paths. Missing files are
    skipped. The `.bak-` suffix keeps backups out of every `*_summary.md|json`
    / `*_speakers.json` enumeration. Raises OSError if a copy fails."""
    import shutil
    import uuid

    if stamp is None:
        stamp = datetime.now().strftime("%Y%m%d%H%M%S")
    backed_up = []
    try:
        for existing_path in paths:
            existing_path = Path(existing_path)
            if existing_path.exists():
                backup_path = existing_path.with_name(f"{existing_path.name}.bak-{stamp}-{uuid.uuid4().hex}")
                # Reserve exclusively: neither concurrent runs nor rollback may
                # overwrite or remove an earlier invocation's safety copy.
                fd = os.open(backup_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                # Track the reservation before close or copy can fail, so
                # rollback includes empty placeholders and partial copies.
                backed_up.append(str(backup_path))
                os.close(fd)
                shutil.copy2(existing_path, backup_path)
    except OSError:
        # All or nothing: a caller that aborts on a failed backup must not be
        # left with the copies that did succeed, nor with a truncated one.
        for made in backed_up:
            try:
                os.unlink(made)
            except OSError:
                pass
        raise
    return backed_up


@cli.command()
@click.argument('summary_file', required=True)
@click.option('--regenerate-title', is_flag=True, default=False, help='Also regenerate the meeting title')
@click.option('--retranscribe', is_flag=True, default=False,
              help='Re-run transcription on the source recording (requires the audio to '
                   'still exist) with the current settings before re-summarising')
def reprocess(summary_file, regenerate_title, retranscribe):
    """Reprocess a failed summary by re-running Ollama analysis on existing transcript"""
    import json
    from pathlib import Path

    import base64

    recorder = MeetingPipeline()
    summary_path = Path(summary_file)

    if not summary_path.exists():
        print(f"ERROR: Summary file not found: {summary_file}")
        sys.exit(1)

    try:
        # Load existing summary file (JSON or MD)
        if summary_path.suffix == '.md':
            existing_data = _parse_meeting_markdown(summary_path)
        else:
            with open(summary_path, 'r', encoding='utf-8') as f:
                existing_data = json.load(f)
        # What the note held as the run started, see _take_over_newer_transcript.
        transcript_at_start = existing_data.get('transcript') or ''

        # The current summary is kept in the reports sidecar before the note is
        # rewritten (#249, below). When that file cannot be read there is no
        # way to keep it: say so now, not after minutes of model work.
        from src import report_store
        if report_store.read_meeting(summary_path)["summary_markdown"].strip():
            try:
                report_store.check_sidecar_readable(summary_path)
            except report_store.SidecarUnreadable as e:
                print(f"STREAM_ERROR:The current summary could not be backed up: {e}", flush=True)
                sys.exit(1)

        # Set by a re-transcription whose text is much shorter than the note's:
        # if its summary fails too, nothing is saved (below).
        much_shorter = False
        # The safety copies this re-transcription makes before its first write.
        retranscribe_backups = []
        # Re-transcribe (#266): re-run ASR on the ORIGINAL recording with the
        # CURRENT global engine/model/language settings, then fall through into
        # the normal summarise+rewrite path below so the rewritten note carries a
        # fresh transcript AND a fresh summary (the #249 standard-backup still
        # runs). MVP gate: only possible when the source audio still exists on
        # disk (keep-recordings was on); if it's gone, fail cleanly and touch
        # nothing. The non-retranscribe path is unchanged (flag defaults false).
        if retranscribe:
            import asyncio
            session_name = existing_data.get('session_info', {}).get('name', 'Reprocessed')
            stem = summary_path.stem
            if stem.endswith('_summary'):
                stem = stem[:-len('_summary')]
            recording = _find_recording_for_stem(recorder.recordings_dir, stem)
            # A continued note (continue-recording) spans several recordings:
            # the note's stem names only the first, the rest are listed in
            # continued_recordings. Every segment is re-transcribed, or the
            # rewrite below would replace the whole transcript with the first
            # segment's and drop the rest.
            continued_stems = existing_data.get('continued_recordings') or []
            continued = [
                _find_recording_for_stem(recorder.recordings_dir, s)
                for s in continued_stems
            ]
            old_separators = _RESUMED_SEPARATOR_RE.findall(existing_data.get('transcript') or '')
            # More separators than listed segments means a segment appended
            # before continued_recordings existed: its audio can't be found,
            # so refuse rather than drop that part of the transcript.
            if len(old_separators) > len(continued_stems):
                print("STREAM_ERROR:RETRANSCRIBE_UNLINKED_SEGMENTS", flush=True)
                sys.exit(1)
            if recording is None or None in continued:
                # Distinct marker so the renderer surfaces "recording no longer
                # available" rather than a generic failure — nothing is written.
                print("STREAM_ERROR:RETRANSCRIBE_NO_AUDIO", flush=True)
                sys.exit(1)

            # Keep the Electron inactivity watchdog alive across ASR using the
            # backend's REAL per-chunk progress signal — the same mechanism
            # process-streaming uses (not the capped summary heartbeat, which
            # stops after ~30 beats and could let the 8-min watchdog kill a
            # genuinely long transcription, e.g. a multi-hour meeting on CPU).
            # A heartbeat must never break transcription — if the registry can't
            # even import, transcribe without one.
            try:
                from src.parakeet import set_chunk_heartbeat
            except Exception:
                def set_chunk_heartbeat(_cb):
                    pass

            def _transcribe_heartbeat(done, total):
                try:
                    sys.stdout.write(f"HEARTBEAT:transcribe:{done}/{total}\n")
                    sys.stdout.flush()
                except BrokenPipeError:
                    # As in process-streaming: stop an orphaned run.
                    stop_if_orphaned()
                    raise

            # Nothing of the meeting is written until the new note is: the
            # transcript files wait for it (see save_note_with_transcripts),
            # so a failed segment, a failed summary or a quit leaves the old
            # note and the old transcripts together.
            recorder.defer_transcript_writes = True
            results = []
            old_parts = _RESUMED_SEPARATOR_RE.split(existing_data.get('transcript') or '')
            for segment_recording in [recording] + continued:
                print(f"Re-transcribing recording: {segment_recording.name}", flush=True)
                print("HEARTBEAT:transcribe:start", flush=True)
                set_chunk_heartbeat(_transcribe_heartbeat)
                try:
                    segment_result = asyncio.run(
                        recorder.transcribe_audio(str(segment_recording), session_name)
                    )
                finally:
                    set_chunk_heartbeat(None)

                if segment_result.get("transcription_failed"):
                    err_msg = str(
                        segment_result.get("error") or "transcription failed"
                    ).replace('\n', ' ').replace('\r', ' ')
                    # The prefix tells the app that speech recognition failed,
                    # not the AI service: a network error here is the speech
                    # model's download (reprocess-error.js).
                    print(f"STREAM_ERROR:Transcription failed: {err_msg}", flush=True)
                    sys.exit(1)
                if segment_result.get("audio_too_small"):
                    # The "transcript" would be the transcriber's message.
                    # No file name: it is the note's title, and this is logged.
                    logger.info("Re-transcription kept the transcript: a recording is too small or empty")
                    print("STREAM_ERROR:RETRANSCRIBE_WORSE", flush=True)
                    sys.exit(1)
                # The note may hold words this run did not find, for example a
                # live transcript saved because the batch pass came back
                # silent the first time. Never trade them for silence or for a
                # shorter fragment.
                if len(old_parts) == 1 + len(continued):
                    _keep_transcript_if_worse(segment_result, old_parts[len(results)])
                    much_shorter = much_shorter or _much_shorter_than(
                        segment_result.get("transcript_text") or "", old_parts[len(results)])
                results.append(segment_result)
            if len(old_parts) != 1 + len(continued):
                # A separator is missing, so the parts can only be compared
                # as a whole.
                coverages = [r["window_coverage"] for r in results if r.get("window_coverage") is not None]
                whole = "\n".join(
                    t for t in ((r.get("transcript_text") or "").strip() for r in results)
                    if t != _SILENCE_SENTINEL
                )
                _keep_transcript_if_worse(
                    {
                        "transcript_text": whole,
                        "window_coverage": min(coverages) if coverages else None,
                    },
                    existing_data.get('transcript') or '',
                )
                much_shorter = _much_shorter_than(whole, existing_data.get('transcript') or '')
            transcribe_result = results[0]

            # Mirror process_streaming's `## Transcript` content exactly:
            # diarised text when diarisation ran, else the flat transcript.
            def _segment_text(result):
                return result.get("diarised_text") or result.get("transcript_text") or ""

            fresh_transcript = _segment_text(transcribe_result)
            # Rejoin continued segments the way _append_segment_to_note joined
            # them, keeping their original "Resumed HH:MM" separators. Every
            # segment keeps its place, even a silent one: dropping it would
            # leave fewer separators than listed recordings for the next
            # re-transcribe. A silent part reads as the silence sentinel, as a
            # silent first recording already does.
            segment_texts = [_segment_text(r).strip() or _SILENCE_SENTINEL for r in results[1:]]
            if len(old_separators) != len(segment_texts):
                old_separators = ["--- Resumed ---"] * len(segment_texts)
            for separator, text in zip(old_separators, segment_texts):
                fresh_transcript = f"{fresh_transcript.rstrip()}\n\n{separator}\n\n{text}"
            existing_data['transcript'] = fresh_transcript
            existing_data['is_diarised'] = transcribe_result.get("is_diarised", False)
            existing_data['diarised_text'] = (
                fresh_transcript if existing_data['is_diarised'] else None
            )
            # Refresh language provenance from the NEW transcribe result — the
            # transcript changed, so the persisted configured/detected/output
            # values no longer describe it. resolve_persisted_output_language
            # (below) then trusts this fresh, pin/engine-backed output_language.
            _si = existing_data.setdefault('session_info', {})
            _si['configured_language'] = transcribe_result.get("configured_language")
            _si['detected_language'] = transcribe_result.get("detected_language")
            _si['output_language'] = transcribe_result.get("output_language")
            # A full re-transcribe replaces any live-sourced transcript, so the
            # live-transcript flag (#207) no longer applies to this note.
            _si.pop('is_live_transcript', None)
            # A part that stays silent fills no gap the note already had.
            had_gaps = _si.pop('transcript_gaps', None)
            if any(
                _batch_has_gaps(r)
                or had_gaps and (_segment_text(r).strip() or _SILENCE_SENTINEL) == _SILENCE_SENTINEL
                for r in results
            ):
                _si['transcript_gaps'] = True

            # This re-transcribe just re-ran diarization at full cost on the
            # original audio, so the new clusters describe the transcript
            # that is being written here -- the OLD sidecar (if any) now
            # describes a transcript that no longer exists, and its cluster
            # ids no longer line up with anything. Overwriting it is the
            # correct outcome, not a loss.
            #
            # KNOWN CONSEQUENCE, deliberately not worked around: a re-run
            # produces its own independent cluster numbering, so any
            # confirmations already recorded against the old ids are left
            # pointing at clusters that may now be different people. The
            # user is re-transcribing precisely because they consider the
            # old result wrong, and silently carrying old confirmations onto
            # new clusters would be the worse failure -- it would attach a
            # real person's name to whichever voice happened to inherit
            # their id. Re-confirming after a re-transcribe is intended.
            # Written to the CONFIGURED output dir, not next to the summary
            # path this command happens to be handed. Every reader --
            # suggest-speakers, confirm-speaker, speaker-naming-status,
            # backfill -- resolves the sidecar through
            # get_data_dirs()["output"] and nowhere else, so a sidecar
            # beside a summary living anywhere else would be written and
            # then never found by anything.
            #
            # Only the first segment's clusters go to the sidecar: the
            # continue-recording path never wrote a continued segment's
            # clusters either, so the Speakers panel keeps describing the
            # same part of the meeting it did before.
            from src.config import get_data_dirs as _get_data_dirs
            _output_dir = _get_data_dirs()["output"]
            # #599: keep the old transcript and speaker clusters before the
            # first write. All segments transcribed fine and the gates above
            # passed, so a refused/failed run never leaves a backup behind.
            # Never rewrite without the safety copy. The transcript file is
            # still the old one (its write waits for the note), so it is
            # copied too. Only the first recording's: the meeting's delete
            # finds copies by that stem only, and the note itself (copied
            # here) holds every continued segment's text.
            try:
                retranscribe_backups = _backup_meeting_files(
                    (summary_path, _output_dir / f"{stem}_speakers.json",
                     recorder._transcript_file_path(recording))
                )
            except OSError as backup_err:
                err_msg = f"could not back up the meeting before re-transcribing: {backup_err}"
                print(f"STREAM_ERROR:{err_msg.replace(chr(10), ' ').replace(chr(13), ' ')}", flush=True)
                sys.exit(1)
            # Written with the note below, not now: a summary that fails after
            # this point must not leave new clusters next to the old note.
            _pending_sidecar = (_output_dir, stem, transcribe_result)

        # Get transcript from the data
        transcript = existing_data.get('transcript', '')
        if not transcript:
            print("ERROR: No transcript found in summary file")
            sys.exit(1)

        session_name = existing_data.get('session_info', {}).get('name', 'Reprocessed')
        # The title as the run started: a rename made while the summary
        # streams is told apart from a title this run generates.
        title_at_start = session_name
        duration_minutes = existing_data.get('session_info', {}).get('duration_minutes', 10)
        if duration_minutes is None:
            ds = existing_data.get('session_info', {}).get('duration_seconds')
            duration_minutes = int(ds / 60) if ds else 10

        # Load user notes from the meeting data
        notes_text = existing_data.get('user_notes')

        if retranscribe:
            # Recognition and the meeting's own files are done: from here on
            # a failure is the notes', and the app may name the AI service
            # as its cause. Before this, a network error or a hang is the
            # speech model's or the disk's (main.js, reprocess-meeting). Also
            # on stderr, since the app reads the two pipes in no fixed order
            # and drops what was logged before the marker.
            print("STENOAI_RECOGNITION_DONE", file=sys.stderr, flush=True)
            print(f"TRANSCRIPTION_COMPLETE:{len(transcript)}", flush=True)

        print(f"Reprocessing summary for: {session_name}")
        print(f"Transcript length: {len(transcript)} characters")
        if notes_text:
            print(f"User notes: {len(notes_text)} characters")

        # Resolve output language. A persisted value is only trusted when it was
        # pin- or engine-backed; a stale Parakeet auto-mode "en" (buggy fallback,
        # #283) is re-detected from the transcript instead of re-pinning English.
        from src.config import get_config
        existing_session_info = existing_data.get("session_info", {})
        output_language = resolve_persisted_output_language(
            existing_session_info, transcript, get_config().get_language()
        )

        # Use streaming summarization (same as new recordings). Creating the
        # summarizer already fails when the AI service is not set up: after a
        # re-transcription that is a failed summary like any other (below).
        _stream_error = None
        if recorder.summarizer is None:
            try:
                from src.summarizer import OllamaSummarizer
                recorder.summarizer = OllamaSummarizer()
            except Exception as e:
                if not retranscribe:
                    raise
                _stream_error = e
        if _stream_error is None:
            _set_call_context(recorder.summarizer, summary_path.parent, _summary_stem(summary_path))

        print("Generating summary...", flush=True)
        streamed_chunks = []
        # Same watchdog-liveness cover as process_streaming: model load +
        # prompt eval is silent until the first streamed token.
        summary_heartbeat = _start_summary_heartbeat()
        try:
            if _stream_error is None:
                for chunk in recorder.summarizer.summarize_transcript_streaming(
                    transcript, duration_minutes, output_language, notes_text,
                    progress_callback=_emit_progress,
                ):
                    summary_heartbeat.set()
                    encoded = base64.b64encode(chunk.encode('utf-8')).decode('ascii')
                    sys.stdout.write(f"CHUNK:{encoded}\n")
                    sys.stdout.flush()
                    streamed_chunks.append(chunk)
                streamed_md = _summary_from_model(streamed_chunks)
        except Exception as e:
            _stream_error = e
        finally:
            summary_heartbeat.set()

        # After a re-transcription whose summary failed, the fresh transcript
        # is saved anyway, as process-streaming does: transcribing again may
        # have taken many minutes, and a note that had no transcript (its
        # processing never finished) has no other way to get one. The note
        # keeps the summary it had, marked stale, or stays without notes.
        summary_failed = False
        if _stream_error is not None:
            logger.error(f"Summarization failed: {_stream_error}")
            # The renderer's parser reads STREAM_ERROR line-by-line, so a
            # message containing newlines (tracebacks can) would be truncated
            # to its first line. Flatten newlines into spaces so the whole
            # message survives on one line.
            err_msg = error_text(_stream_error).replace('\n', ' ').replace('\r', ' ').strip()
            # Some errors (a bare TimeoutError) have no text.
            stream_error_line = f"STREAM_ERROR:{err_msg or type(_stream_error).__name__}"
            # A re-transcription that found much less than the note holds is
            # not saved without notes either: the note stays as it was, as
            # after any failed summary. Its transcript may be the better one.
            # That holds for a note whose transcription had failed too: its
            # message is under Summary, never in the transcript, and what
            # transcript it has is the live text or a continuation. Without
            # one it has no speech, and a fragment is saved (_much_shorter_than).
            if not retranscribe or much_shorter:
                if much_shorter:
                    logger.info("Re-transcription not saved: its summary failed and it is much shorter than the current transcript")
                    # Nothing was written, so a copy that still matches its
                    # file byte for byte backs up nothing; one that does not
                    # (the file changed meanwhile) stays.
                    for backup in retranscribe_backups:
                        _discard_unneeded_backup(Path(backup))
                print(stream_error_line, flush=True)
                sys.exit(1)
            # Printed once the note is saved, as STREAM_COMPLETE is.
            summary_failed = True

        # Regenerate the title when explicitly forced OR when the note still has
        # an auto/placeholder name. The latter is the common case now that the
        # pipeline is transcript-first (#276): with auto-summarize off, a fresh
        # recording is saved transcript-only as "Note", and the user fills it in
        # later via "Generate notes" — which reprocesses with regenerate_title
        # False. Without this, that path produced a summary but left the title
        # stuck at "Note" forever. Gating on _AUTO_NAMED_PATTERN mirrors
        # process_streaming's title step and protects a user-renamed note from
        # being overwritten.
        # `not session_name` guards a note whose title is null/empty: it should
        # be named (treat as auto), and it must short-circuit before the regex
        # since re.match(None) raises.
        if not summary_failed and (
                regenerate_title or not session_name or _AUTO_NAMED_PATTERN.match(session_name)):
            # generate_title logs its own failure detail and returns None rather
            # than raising, so a failure just leaves the current name standing.
            generated_title = recorder.summarizer.generate_title(
                streamed_md, transcript, language=output_language
            )
            generated_title = _apply_chinese_variant(generated_title)
            if generated_title:
                session_name = generated_title
                existing_data["session_info"]["name"] = generated_title
                print(f"TITLE:{session_name}", flush=True)
                print(f"Auto-generated title: {session_name}")

        # Add reprocess timestamp
        existing_data["session_info"]["reprocessed_at"] = datetime.now().isoformat()

        # #249: snapshot the prior Standard note as a switchable backup BEFORE we
        # overwrite the note file, so a regenerate never loses the previous
        # summary. read_meeting + the sidecar are format-agnostic, so this runs
        # once for BOTH .md and .json meetings (above the format branch below).
        # Only snapshot an existing file — a brand-new meeting has nothing to
        # back up.
        # Not when the summary failed: the note keeps the one it has.
        if summary_path.exists() and not summary_failed:
            from src import reports as _reports
            _backup_md = report_store.read_meeting(summary_path)["summary_markdown"]
            if _backup_md.strip():
                _stamp = datetime.now().strftime("%Y-%m-%d %H:%M")
                try:
                    _sidecar = report_store.load_sidecar(summary_path)
                except report_store.SidecarUnreadable as e:
                    # No backup of the current summary can be stored, and a
                    # blind write would drop the earlier ones: leave the note
                    # as it is rather than regenerate without a way back.
                    print(f"STREAM_ERROR:The current summary could not be backed up: {e}", flush=True)
                    sys.exit(1)
                _reports.append_report(_sidecar, _reports.make_report(
                    "standard-backup", f"Standard · {_stamp}",
                    existing_data.get("session_info", {}).get("model")
                    or recorder.summarizer.model_name, _backup_md))
                # append_report sets active_report to the backup; the live note
                # should stay the default view after regenerate, so clear it:
                _sidecar["active_report"] = None
                report_store.save_sidecar(summary_path, _sidecar)

        # Read now, so nothing slow stands between re-reading My notes and the write.
        if summary_failed:
            parsed, people = None, []
        else:
            parsed = recorder._parse_streamed_markdown(streamed_md)
            listed = _listed_participants(streamed_md) if summary_path.suffix == '.md' else parsed["participants"]
            people = _people_to_restore(summary_path.parent, _summary_stem(summary_path), listed)

        # The note stayed readable while the summary streamed: re-read the
        # title, folders and My notes right before the write (the same idea as
        # process_streaming's _refresh_edited_notes) instead of rebuilding them
        # from the start-of-run snapshot.
        edits = _read_note_edits(summary_path)
        if edits:
            if edits.get('title') and edits['title'] != title_at_start:
                # Renamed mid-run: the user's name wins over a generated one.
                existing_data.setdefault('session_info', {})['name'] = edits['title']
            existing_data['folders'] = edits.get('folders', [])
        notes_stale = _take_over_newer_transcript(
            existing_data, summary_path, transcript_at_start, retranscribe)
        notes_text = existing_data.get('user_notes')
        # Without a new summary the note keeps what it holds now (it stayed
        # readable while this ran): notes it had no longer cover the new
        # transcript, and a note without notes stays so ("Generate notes" is
        # offered for both). A failed transcription's message is no summary.
        no_notes = False
        if summary_failed:
            if summary_path.suffix == '.md':
                current = _parse_meeting_markdown(summary_path)
            else:
                current = json.loads(summary_path.read_text(encoding='utf-8'))
            current_info = current.get('session_info') or {}
            was_failed = bool(current_info.get('transcription_failed'))
            # A note without notes may still list its participants (confirmed
            # speakers, a caller): they stay, the failure message does not.
            streamed_md = report_store.read_meeting(summary_path)["summary_markdown"].strip()
            if was_failed:
                streamed_md = _without_md_section(streamed_md, 'Summary')
            no_notes = (was_failed or current_info.get('notes_generated') is False
                        or not _without_md_section(streamed_md, 'Participants'))
            if not no_notes:
                notes_stale = True
            if summary_path.suffix != '.md':
                for key in ('summary', 'participants', 'discussion_areas', 'key_points', 'action_items'):
                    # A field removed meanwhile stays removed.
                    existing_data[key] = current.get(key, '' if key == 'summary' else [])
                if was_failed:
                    existing_data['summary'] = ''
                    for key in ('discussion_areas', 'key_points', 'action_items'):
                        existing_data[key] = []
                    for key in ('transcription_failed', 'reprocessable', 'error'):
                        existing_data.setdefault('session_info', {}).pop(key, None)

        # Save updated summary
        if summary_path.suffix == '.md':
            if people:
                # Into the model's text, before the one write of the note: a
                # second one could undo an edit the app saves in between.
                generated = _normalize_markdown_for_parsing(streamed_md).strip()
                streamed_md = '\n'.join(
                    _splice_participants(generated.split('\n') + [''], people)).rstrip('\n')
            session_name = existing_data.get('session_info', {}).get('name', 'Reprocessed')
            transcript = existing_data['transcript']
            md_lines = ['---']
            # This rebuild intentionally omits notes_generated and, unless the
            # transcript changed meanwhile, notes_stale:
            # reprocessing generates a current summary, so the rewritten
            # frontmatter naturally flips the meeting out of both "no notes yet"
            # and "notes are stale" states.
            md_meta = {
                'title': session_name,
                'date': existing_data.get('session_info', {}).get('processed_at', datetime.now().isoformat()),
                'duration_seconds': existing_data.get('session_info', {}).get('duration_seconds'),
                'language': output_language,
                # Carry the ORIGINAL provenance forward, not the re-resolved
                # output_language: a text-detected value must not masquerade as a
                # pin/engine detection (it stays re-detectable, idempotently).
                'configured_language': existing_session_info.get('configured_language'),
                'detected_language': existing_session_info.get('detected_language'),
                'is_diarised': existing_data.get('is_diarised', False),
                # Carry forward folder membership so a regenerate never silently
                # removes the meeting from its folders (matches _parse_meeting_markdown's
                # default-to-[] shape; patched surgically by src/folders.py).
                'folders': existing_data.get('folders', []),
            }
            # Preserve the live-transcript flag (#207) only when true, matching the
            # "only set when true, never explicit false" pattern used elsewhere.
            if existing_data.get('session_info', {}).get('is_live_transcript'):
                md_meta['is_live_transcript'] = True
            if existing_data.get('session_info', {}).get('transcript_gaps'):
                md_meta['transcript_gaps'] = True
            # Keep the continued segments' recordings findable for a later
            # re-transcribe; only written for a continued note.
            if existing_data.get('continued_recordings'):
                md_meta['continued_recordings'] = existing_data['continued_recordings']
            if notes_stale:
                md_meta['notes_stale'] = True
            if no_notes:
                md_meta['notes_generated'] = False
            for k, v in md_meta.items():
                if v is None:
                    md_lines.append(f'{k}: null')
                elif isinstance(v, bool):
                    md_lines.append(f'{k}: {"true" if v else "false"}')
                elif isinstance(v, int):
                    md_lines.append(f'{k}: {v}')
                elif isinstance(v, list):
                    md_lines.append(f'{k}: {json.dumps(v)}')
                else:
                    escaped = str(v).replace('\\', '\\\\').replace('"', '\\"')
                    md_lines.append(f'{k}: "{escaped}"')
            md_lines.append('---')
            md_lines.append('')
            # Write the raw streamed markdown (preserves LLM formatting)
            md_lines.append(streamed_md)
            md_lines.append('')
            md_lines.append('## Transcript')
            md_lines.append('')
            md_lines.append(transcript)
            if notes_text:
                md_lines.append('')
                md_lines.append('## User Notes')
                md_lines.append('')
                md_lines.append(my_notes_text(notes_text))
            recorder.save_note_with_transcripts(
                lambda: _atomic_write_text(summary_path, '\n'.join(md_lines))
            )
            # The snapshot is the model's own text: none was written this time.
            if not summary_failed:
                _write_original_snapshot(summary_path)
        else:
            # JSON format: parse streamed markdown into structured fields
            # (a failed summary leaves the fields the note has).
            if not summary_failed:
                existing_data.update({
                    "summary": parsed.get("summary", "") or "",
                    "participants": people or parsed["participants"],
                    "discussion_areas": parsed.get("discussion_areas", []) or [],
                    "key_points": parsed.get("key_points", []) or [],
                    "action_items": parsed.get("action_items", []) or [],
                })
            # The regenerated summary covers the full transcript, unless that
            # changed meanwhile. Clear both cues that tell the UI to
            # offer Generate notes; the .md branch does the same by omitting
            # them from its rebuilt frontmatter.
            session_info = existing_data.get("session_info", {})
            session_info.pop("notes_generated", None)
            session_info.pop("notes_stale", None)
            if notes_stale:
                session_info["notes_stale"] = True
            if no_notes:
                session_info["notes_generated"] = False
            recorder.save_note_with_transcripts(
                lambda: _atomic_write_text(summary_path, json.dumps(existing_data, indent=2))
            )

        # Signal completion only AFTER the note file is fully written. The
        # renderer reads the note the instant it sees STREAM_COMPLETE, so
        # emitting it before the write above is a write-after-complete race
        # (the #249 backup widened the window). It surfaced as a stale read on
        # Windows CI — map-reduce-chunking.t2 saw the pre-reprocess summary —
        # while macOS happened to win the race. Mirrors process_streaming's
        # write-before-complete intent.
        if retranscribe:
            # The note and its transcript files are saved: now the speaker
            # clusters. Optional, as everywhere: anything going wrong here
            # (an unreadable old sidecar included) keeps the old sidecar and
            # must not turn the saved re-transcription into a failure.
            try:
                _persist_speaker_sidecar(*_pending_sidecar)
            except Exception as sidecar_err:
                logger.warning(f"Could not update the speaker analysis: {sidecar_err}")

        if summary_failed:
            # The transcript is saved, the notes are not: still a failure for
            # the app, which names the cause and offers Generate notes.
            print(stream_error_line, flush=True)
            sys.exit(1)

        print("STREAM_COMPLETE", flush=True)

        print(f"Summary reprocessed successfully: {summary_path}")

    except Exception as e:
        print(f"ERROR: Failed to reprocess summary: {e}")
        sys.exit(1)


def _patch_summary_date(summary_path: Path, date_value: str) -> bool:
    """Overwrite a .md summary's frontmatter `date:` field in place.

    process-streaming always stamps `date` with "now" -- correct for a
    brand-new recording, wrong for full-reprocess's re-run of an existing
    meeting, since the app displays this date as when the meeting happened.
    Returns whether a `date:` line was actually found and patched."""
    try:
        original = summary_path.read_text(encoding="utf-8")
    except OSError as e:
        logger.warning(f"Could not read {summary_path} to patch date: {e}")
        return False
    patched = _set_frontmatter_string(original, 'date', str(date_value))
    if patched is None:
        return False
    _atomic_write_text(summary_path, patched)
    return True


def _set_frontmatter_string(text: str, key: str, value: str) -> Optional[str]:
    """Set `key` to the quoted `value` in a note's frontmatter, or return None.

    Only the frontmatter block is searched, never the body. A line counts as
    the key the way _parse_meeting_markdown reads it (text before the first
    colon, stripped), and the last such line is rewritten, since the reader
    keeps the last. The text before the colon is kept as it is, so the
    rewrite cannot change where split_frontmatter ends the block. The value
    is written literally, with line breaks folded into spaces.
    """
    parts = split_frontmatter(text)
    if parts.frontmatter is None:
        return None
    # One line per key: a line break in the value would end the quoted
    # string early, and a '---' after it could end the frontmatter itself.
    flat = re.sub(r'[\r\n]+', ' ', value)
    escaped = flat.replace('\\', '\\\\').replace('"', '\\"')
    lines = parts.frontmatter.split('\n')
    for index in range(len(lines) - 1, -1, -1):
        name, colon, _ = lines[index].partition(':')
        if colon and name.strip() == key:
            lines[index] = f'{name}: "{escaped}"'
            return join_frontmatter('\n'.join(lines), parts.body)
    return None


@cli.command(name='apply-call-info')
@click.argument('meeting_stem')
@click.option('--calls', 'calls_json', required=True,
              help='JSON list of the calls the recording captured, as the app found them through iMCP.')
@click.option('--sidecar-only', is_flag=True, default=False,
              help="Store the calls but leave the note alone: its processing is still running "
                   "and reads them before it saves.")
def apply_call_info(meeting_stem, calls_json, sidecar_only):
    """Store the phone or FaceTime call a recording captured (src.call_info) and
    add the caller to the note's Participants. macOS only, fed by app/main.js.
    The calls are added to those already stored, so a continued note keeps the
    callers of its earlier recordings."""
    from src.call_info import merge_calls, normalize_calls, read_calls, write_calls
    from src.config import get_data_dirs

    if not meeting_stem or meeting_stem in ('.', '..') or '/' in meeting_stem or '\\' in meeting_stem:
        print(json.dumps({"success": False, "error": "Invalid meeting stem."}))
        sys.exit(1)
    try:
        calls = normalize_calls(json.loads(calls_json))
    except ValueError:
        print(json.dumps({"success": False, "error": "--calls is not valid JSON."}))
        sys.exit(1)
    if not calls:
        print(json.dumps({"success": False, "error": "No usable call in --calls."}))
        sys.exit(1)

    output_dir = Path(get_data_dirs()["output"])
    calls = merge_calls(read_calls(output_dir, meeting_stem), calls)
    write_calls(output_dir, meeting_stem, calls)
    note_updated = False
    if not sidecar_only and any(
        (output_dir / f"{meeting_stem}_summary{ext}").exists() for ext in ('.md', '.json')
    ):
        # The note's snapshot (_write_original_snapshot) was taken before this
        # caller arrived and is left alone: only the writer that generated the
        # note may replace it (app/note-snapshot.js), and the caller is not an
        # edit, so edited_fields stays as it was.
        note_updated = _add_callers_to_participants(output_dir, meeting_stem)
    print(json.dumps({"success": True, "calls": len(calls), "note_updated": note_updated}))


@cli.command(name='full-reprocess')
@click.argument('meeting_stem')
@click.option(
    '--audio-file', 'audio_file_override', default=None,
    help="Use this audio file instead of looking one up by meeting_stem in the recordings dir "
         "(e.g. a manually preserved copy saved under a different name).",
)
def full_reprocess(meeting_stem, audio_file_override):
    """Re-run the FULL pipeline (transcribe + diarize + summarize) for one
    already-processed meeting, from its original source audio.

    A developer/maintenance tool for re-validating a meeting after a pipeline
    code change (e.g. a diarization fix) -- distinct from `reprocess`, which
    only re-runs summarization on an already-saved transcript. Not wired into
    the UI.

    Requires the meeting's original source audio to still be on disk (only
    true when keep_recordings was enabled at record time) -- pass
    --audio-file to point at a manually preserved copy instead. Always backs
    up the existing transcript/summary/speakers sidecar (as `<file>.bak-
    <timestamp>`) before overwriting -- this command's whole purpose is to
    overwrite, but never without a safety copy first.

    Restores the meeting's name, user notes, folder membership, original
    date (process-streaming always stamps "now", which would otherwise make
    an old meeting show up as recorded today), and the `## Participants`
    section (from already-confirmed person profiles) afterward, since
    process-streaming has no knowledge of any of these. Does NOT carry
    forward old per-line transcript speaker relabels -- a
    fresh diarization run assigns new cluster ids, so previously confirmed
    speakers need a fresh `confirm-speaker` pass against the new
    {stem}_speakers.json sidecar to relabel the new transcript.
    """
    from src.config import get_config, get_data_dirs
    from src.folders import get_folders_manager
    from src.speaker_sidecar_store import validate_meeting_stem
    from src.speaker_suggestions import confirmed_participant_names

    try:
        validate_meeting_stem(meeting_stem)
    except ValueError as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)

    dirs = get_data_dirs()
    output_dir = dirs["output"]
    recordings_dir = dirs["recordings"]
    transcripts_dir = dirs["transcripts"]

    # Resolve the existing summary (JSON preferred over MD), matching every
    # other stem-keyed lookup in this codebase (_update_summary_participants,
    # list_meetings).
    json_path = output_dir / f"{meeting_stem}_summary.json"
    md_path = output_dir / f"{meeting_stem}_summary.md"
    if json_path.exists():
        summary_path = json_path
        try:
            existing_data = json.loads(json_path.read_text(encoding='utf-8'))
        except (OSError, ValueError) as e:
            print(json.dumps({"success": False, "error": f"Could not read {json_path}: {e}"}))
            sys.exit(1)
    elif md_path.exists():
        summary_path = md_path
        existing_data = _parse_meeting_markdown(md_path)
    else:
        print(json.dumps({"success": False, "error": f"No summary found for meeting {meeting_stem!r}"}))
        sys.exit(1)

    # This maintenance command rebuilds from an owned recording and may delete
    # its source. Transfer tracks instead belong to an immutable import receipt;
    # do not hand one to that pipeline or replace its metadata with a new note.
    if existing_data.get("steno_transfer") is not None:
        print(json.dumps({
            "success": False,
            "error": "full-reprocess is not supported for imported Steno packages. "
                     "Use reprocess to regenerate notes from the saved transcript.",
        }))
        sys.exit(1)

    if audio_file_override:
        audio_path = Path(audio_file_override)
        if not audio_path.exists():
            print(json.dumps({"success": False, "error": f"--audio-file not found: {audio_file_override}"}))
            sys.exit(1)
    else:
        audio_path = _find_recording_file(recordings_dir, meeting_stem)
        if audio_path is None:
            print(json.dumps({
                "success": False,
                "error": f"No source audio on disk for {meeting_stem!r} -- keep_recordings must have "
                         "been enabled when it was recorded, or pass --audio-file.",
            }))
            sys.exit(1)

    # Back up every existing file for this stem before anything is touched --
    # process-streaming itself has zero overwrite protection.
    stamp = datetime.now().strftime("%Y%m%d%H%M%S")
    transcript_path = transcripts_dir / f"{meeting_stem}_transcript.txt"
    speakers_path = output_dir / f"{meeting_stem}_speakers.json"
    try:
        backed_up = _backup_meeting_files((summary_path, transcript_path, speakers_path), stamp)
    except OSError as e:
        # All or nothing (see _backup_meeting_files): nothing was copied or written.
        print(json.dumps({"success": False, "meeting_stem": meeting_stem,
                          "error": f"could not back up the meeting: {e}"}))
        sys.exit(1)

    # Preserve what process-streaming has no way to know about on its own.
    session_name = existing_data.get('session_info', {}).get('name') or meeting_stem
    notes_text = existing_data.get('user_notes')
    folder_ids = existing_data.get('folders') or []
    original_date = existing_data.get('session_info', {}).get('processed_at') or None
    notes_file = None
    if notes_text:
        notes_file = str(output_dir / f".full_reprocess_notes_{meeting_stem}_{stamp}.txt")
        try:
            Path(notes_file).write_text(notes_text, encoding='utf-8')
        except OSError as e:
            try:
                Path(notes_file).unlink()
            except OSError:
                pass
            for backup in backed_up:
                _discard_unneeded_backup(Path(backup))
            print(json.dumps({"success": False, "meeting_stem": meeting_stem,
                              "error": f"could not stage the meeting's notes: {e}"}))
            sys.exit(1)

    failure = None
    exit_code = 1
    try:
        process_streaming.callback(
            str(audio_path), session_name, notes_file, None, None, keep_existing_note=True,
        )
    except ReprocessTranscriptionFailed as e:
        failure = f"transcription failed: {e}"
    except SystemExit as e:
        # process-streaming exits non-zero on a failed summary (STREAM_ERROR
        # already printed); exit 0 is a normal end.
        if e.code not in (0, None):
            failure = "processing failed; see the output above"
            exit_code = e.code if isinstance(e.code, int) else 1
    except Exception as e:
        # E.g. the summariser could not be started: same outcome, the meeting
        # stays as it was.
        failure = f"processing failed: {' '.join(str(e).split())[:200]}"
    finally:
        if notes_file:
            try:
                Path(notes_file).unlink()
            except OSError:
                pass

    if failure is not None:
        # Nothing of the meeting was written (the note, the transcript and the
        # speakers sidecar are only written after the new note), so the safety
        # copies taken above hold exactly what is still on disk: remove them
        # rather than leave unlisted duplicates behind. A copy that no longer
        # matches its original is kept.
        for backup in backed_up:
            _discard_unneeded_backup(Path(backup))
        print(json.dumps({
            "success": False,
            "meeting_stem": meeting_stem,
            "error": failure,
            "transcription_failed": failure.startswith("transcription failed"),
        }))
        sys.exit(exit_code)

    # process-streaming always writes .md (never .json), regardless of the
    # pre-reprocess format -- the new summary lives here from now on.
    new_summary_path = output_dir / f"{meeting_stem}_summary.md"

    if folder_ids:
        folders_mgr = get_folders_manager()
        for folder_id in folder_ids:
            folders_mgr.add_meeting_to_folder(new_summary_path, folder_id)

    date_preserved = bool(original_date) and _patch_summary_date(new_summary_path, original_date)

    # Restore the Participants section from already-confirmed person
    # profiles -- process-streaming has no knowledge of them, and a fresh
    # run wipes any prior participants section.
    config = get_config()
    participant_names = confirmed_participant_names(meeting_stem, config.get_person_profiles())
    _update_summary_participants(output_dir, meeting_stem, participant_names)

    turn_manifest_entries = 0
    if speakers_path.exists():
        try:
            sidecar_data = json.loads(speakers_path.read_text(encoding='utf-8'))
            turn_manifest_entries = len(sidecar_data.get("transcript_lines") or [])
        except (OSError, ValueError):
            pass

    print(json.dumps({
        "success": True,
        "meeting_stem": meeting_stem,
        "audio_file_used": str(audio_path),
        "backed_up": backed_up,
        "folders_restored": folder_ids,
        "turn_manifest_entries": turn_manifest_entries,
        "participants_restored": participant_names,
        "notes_preserved": bool(notes_text),
        "date_preserved": date_preserved,
        "note": "Previously confirmed per-line speaker labels in the transcript were reset by this "
                "reprocess (new diarization run -> new cluster ids). Re-run confirm-speaker against "
                "the new speakers sidecar to restore them.",
    }))


@cli.command(name='set-active-report')
@click.argument('summary_file')
@click.argument('report_id')
def set_active_report(summary_file, report_id):
    """Persist which report version is shown (report_id 'standard' clears it)."""
    from src import report_store, reports as _reports
    if not Path(summary_file).exists():
        print(json.dumps({"success": False, "error": "Summary file not found"}))
        sys.exit(1)
    try:
        sidecar = report_store.load_sidecar(summary_file)
    except report_store.SidecarUnreadable as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)
    ok = _reports.set_active(sidecar, report_id)
    if ok:
        report_store.save_sidecar(summary_file, sidecar)
    print(json.dumps({"success": ok} if ok else {"success": False, "error": "Unknown report"}))
    if not ok:
        sys.exit(1)


@cli.command(name='delete-report')
@click.argument('summary_file')
@click.argument('report_id')
def delete_report(summary_file, report_id):
    """Delete a saved report version from a meeting."""
    from src import report_store, reports as _reports
    if not Path(summary_file).exists():
        print(json.dumps({"success": False, "error": "Summary file not found"}))
        sys.exit(1)
    try:
        sidecar = report_store.load_sidecar(summary_file)
    except report_store.SidecarUnreadable as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)
    ok = _reports.remove_report(sidecar, report_id)
    if ok:
        report_store.save_sidecar(summary_file, sidecar)
    print(json.dumps({"success": ok} if ok else {"success": False, "error": "Unknown report"}))
    if not ok:
        sys.exit(1)


@cli.command(name='generate-report')
@click.argument('summary_file', required=True)
@click.argument('template_id', required=True)
def generate_report(summary_file, template_id):
    """Generate a template-based report and write it to the meeting sidecar."""
    import base64
    from src import report_store, reports as _rpts
    from src.config import get_config

    recorder = MeetingPipeline()
    summary_path = Path(summary_file)

    if not summary_path.exists():
        print(f"ERROR: Summary file not found: {summary_file}")
        sys.exit(1)

    try:
        meeting = report_store.read_meeting(summary_path)
    except Exception as e:
        print(f"ERROR: Failed to load summary file: {e}")
        sys.exit(1)

    # Unknown template → surface as a stream error so the IPC handler (which only
    # watches the streaming protocol) reports failure instead of silent success.
    config = get_config()
    tmpl = config.get_template(template_id)
    if tmpl is None:
        print("STREAM_ERROR:Unknown template", flush=True)
        sys.exit(1)

    transcript = meeting["transcript"]
    if not transcript:
        print("ERROR: No transcript found in summary file")
        sys.exit(1)

    duration_minutes = meeting["duration_minutes"] or 10
    notes_text = meeting["notes"]

    # Resolve output language: template language takes precedence over "auto"
    if tmpl.get("language") and tmpl["language"] != "auto":
        output_language = tmpl["language"]
    else:
        # Trust the meeting's persisted language only when pin-/engine-backed;
        # otherwise re-detect from the transcript so a stale Parakeet auto-mode
        # "en" (#283) doesn't force English reports. read_meeting surfaces the
        # provenance fields (None for markdown, which never stored them).
        persisted_info = {
            "output_language": meeting["language"],
            "configured_language": meeting.get("configured_language"),
            "detected_language": meeting.get("detected_language"),
        }
        output_language = resolve_persisted_output_language(
            persisted_info, transcript, config.get_language()
        )

    # The report goes into the sidecar. When that cannot be read it could not
    # be saved: say so now, not after minutes of model work.
    try:
        report_store.check_sidecar_readable(summary_path)
    except report_store.SidecarUnreadable as e:
        print(f"STREAM_ERROR:The report could not be saved: {e}", flush=True)
        sys.exit(1)

    if recorder.summarizer is None:
        from src.summarizer import OllamaSummarizer
        recorder.summarizer = OllamaSummarizer()
    _set_call_context(recorder.summarizer, summary_path.parent, _summary_stem(summary_path))

    print("Generating report...", flush=True)
    streamed_chunks = []
    summary_heartbeat = _PartHeartbeat("summarize", _emit_progress)
    _stream_error = None
    try:
        for chunk in recorder.summarizer.summarize_transcript_streaming(
            transcript, duration_minutes, output_language, notes_text,
            progress_callback=summary_heartbeat.next_part,
            template_prompt=tmpl["prompt"],
        ):
            summary_heartbeat.set()
            encoded = base64.b64encode(chunk.encode('utf-8')).decode('ascii')
            sys.stdout.write(f"CHUNK:{encoded}\n")
            sys.stdout.flush()
            streamed_chunks.append(chunk)
    except Exception as e:
        _stream_error = e
    finally:
        summary_heartbeat.set()

    if _stream_error is not None:
        logger.error(f"Report generation failed: {_stream_error}")
        err_msg = error_text(_stream_error).replace('\n', ' ').replace('\r', ' ')
        print(f"STREAM_ERROR:{err_msg}", flush=True)
        sys.exit(1)

    streamed_md = _apply_chinese_variant(''.join(streamed_chunks)) or ''

    # Do NOT persist an empty report — surface a stream error instead.
    if not streamed_md.strip():
        print("STREAM_ERROR:Model returned an empty report", flush=True)
        sys.exit(1)

    # Write the sidecar BEFORE emitting STREAM_COMPLETE so the renderer's
    # refetch (triggered by the completion event) never reads stale data.
    try:
        sidecar = report_store.load_sidecar(summary_path)
    except report_store.SidecarUnreadable as e:
        # Saving now would replace the reports the file still holds.
        print(f"STREAM_ERROR:The report could not be saved: {e}", flush=True)
        sys.exit(1)
    report = _rpts.make_report(
        template_id, tmpl["name"], recorder.summarizer.model_name, streamed_md
    )
    _rpts.append_report(sidecar, report)
    report_store.save_sidecar(summary_path, sidecar)
    print("STREAM_COMPLETE", flush=True)
    print(f"SAVED:{report_store.sidecar_path(summary_path)}")


@cli.command('regen-title')
@click.argument('summary_file', required=True)
def regen_title(summary_file):
    """Regenerate only the title for an existing meeting."""
    import json
    from pathlib import Path

    recorder = MeetingPipeline()
    summary_path = Path(summary_file)

    if not summary_path.exists():
        print(f"ERROR: Summary file not found: {summary_file}")
        sys.exit(1)

    try:
        if summary_path.suffix == '.md':
            existing_data = _parse_meeting_markdown(summary_path)
        else:
            with open(summary_path, 'r', encoding='utf-8') as f:
                existing_data = json.load(f)

        transcript = existing_data.get('transcript', '')
        summary = existing_data.get('summary', '')
        session_info = existing_data.get('session_info', {})

        if not transcript and not summary:
            print("ERROR: No transcript or summary found in file")
            sys.exit(1)

        # Trust the persisted language only when pin-/engine-backed; otherwise
        # re-detect so a stale Parakeet auto-mode "en" (#283) doesn't force an
        # English title. Fall back to the summary text when there's no
        # transcript (summary is already in the note's language).
        from src.config import get_config
        output_language = resolve_persisted_output_language(
            session_info, transcript or summary, get_config().get_language()
        )

        if recorder.summarizer is None:
            from src.summarizer import OllamaSummarizer
            recorder.summarizer = OllamaSummarizer()
        _set_call_context(recorder.summarizer, summary_path.parent, _summary_stem(summary_path))

        generated_title = recorder.summarizer.generate_title(summary, transcript, language=output_language)
        generated_title = _apply_chinese_variant(generated_title)
        if not generated_title:
            print("ERROR: Title generation returned empty result")
            sys.exit(1)

        # Update and save
        existing_data['session_info']['name'] = generated_title
        if summary_path.suffix == '.md':
            # Rewrite the title in the YAML front matter only
            text = summary_path.read_text(encoding='utf-8')
            patched = _set_frontmatter_string(text, 'title', generated_title)
            if patched is None:
                print("ERROR: Note has no frontmatter title to update")
                sys.exit(1)
            _atomic_write_text(summary_path, patched)
        else:
            # Atomic like the Markdown path: quitting the app stops this job,
            # and a stop between truncate and dump would empty the note.
            _atomic_write_json(summary_path, existing_data)

        print(f"TITLE:{generated_title}", flush=True)
        print(f"Title updated: {generated_title}")

    except Exception as e:
        print(f"ERROR: Failed to regenerate title: {e}")
        sys.exit(1)


@cli.command('suggest-actions')
@click.argument('summary_file', required=True)
@click.option('--tools-file', required=True, help='JSON file with the enabled action tools (written by the app)')
def suggest_actions(summary_file, tools_file):
    """Propose MCP tool calls from a note's summary and action items.

    Prints one JSON object: {"success": true, "proposals": [...], "note": {...}}. Only the
    note's title, summary and action items reach the model; nothing runs here.
    """
    from pathlib import Path
    from src import action_suggest

    summary_path = Path(summary_file)
    try:
        if summary_path.suffix == '.md':
            meeting = _parse_meeting_markdown(summary_path)
        else:
            with open(summary_path, 'r', encoding='utf-8') as f:
                meeting = json.load(f)
        with open(tools_file, 'r', encoding='utf-8') as f:
            catalogue = json.load(f)
    except Exception as e:
        print(json.dumps({"success": False, "error_code": "read-failed", "error": f"Could not read input: {type(e).__name__}"}))
        return

    tools = catalogue.get('tools') if isinstance(catalogue, dict) else None
    if not isinstance(tools, list):
        print(json.dumps({"success": False, "error_code": "invalid-tools", "error": "Tool list is invalid"}))
        return
    max_proposals = catalogue.get('max_proposals', action_suggest.MAX_PROPOSALS)

    try:
        summarizer = None

        def complete(prompt):
            nonlocal summarizer
            if summarizer is None:
                summarizer = OllamaSummarizer()
            return summarizer.complete_json(prompt, 120)

        proposals = action_suggest.suggest(meeting, tools, complete, max_proposals)
        # The note context the model saw, so the app can re-check citations
        # and identifiers itself (app/mcp-proposals.js).
        note = action_suggest.note_context(meeting)
        print(json.dumps({"success": True, "proposals": proposals, "note": note}, ensure_ascii=False))
    except Exception as e:
        logger.error(f"suggest-actions failed: {type(e).__name__}")
        print(json.dumps({"success": False, "error_code": "provider-failed", "error": f"Suggestion failed: {type(e).__name__}"}))
        return


@cli.command()
@click.argument('transcript_file')
@click.option('--question', '-q', required=True, help='Question to ask about the transcript')
def query(transcript_file, question):
    """Query a transcript with AI."""
    from pathlib import Path

    transcript_path = Path(transcript_file)
    # Collected from the meeting file (if any) so the language resolver can weigh
    # the note's persisted output_language against its provenance (#283). Plain
    # .txt transcripts leave this empty -> pure text-detection / config fallback.
    session_info = {}
    # Language detection must run over the RAW transcript only, not the combined
    # summary+topics+transcript context below: detection samples the first ~8000
    # chars, so a legacy English summary would flip a German meeting to "en"
    # before the transcript is ever reached. Falls back to transcript_text when a
    # note has no separate transcript body.
    detect_text = None

    # Handle summary JSON files (extract transcript from them)
    if transcript_file.endswith('.json'):
        if not transcript_path.exists():
            print(json.dumps({"success": False, "error": f"File not found: {transcript_file}"}))
            return

        try:
            with open(transcript_path, 'r', encoding='utf-8') as f:
                data = json.load(f)
                transcript_text = data.get('transcript', '')
                if not transcript_text:
                    print(json.dumps({"success": False, "error": "No transcript found in summary file"}))
                    return
                session_info = data.get("session_info", {})
        except Exception as e:
            print(json.dumps({"success": False, "error": f"Failed to read summary file: {e}"}))
            return
    elif transcript_file.endswith('.md'):
        # Handle markdown summary files — parse sections
        if not transcript_path.exists():
            print(json.dumps({"success": False, "error": f"File not found: {transcript_file}"}))
            return

        try:
            meeting_data = _parse_meeting_markdown(transcript_path)
            raw_transcript = meeting_data.get('transcript', '')
            # Build rich context: summary + participants + key topics + key
            # points + action items + transcript (see
            # _build_meeting_chat_context_parts for the shared assembly logic).
            transcript_text = '\n\n'.join(_build_meeting_chat_context_parts(meeting_data))
            detect_text = raw_transcript
            session_info = meeting_data.get("session_info", {})
        except Exception as e:
            print(json.dumps({"success": False, "error": f"Failed to read summary file: {e}"}))
            return
    else:
        # Handle plain text transcript files
        if not transcript_path.exists():
            print(json.dumps({"success": False, "error": f"File not found: {transcript_file}"}))
            return

        try:
            with open(transcript_path, 'r', encoding='utf-8') as f:
                transcript_text = f.read()
        except Exception as e:
            print(json.dumps({"success": False, "error": f"Failed to read transcript: {e}"}))
            return

    if not transcript_text or transcript_text.strip() == "":
        print(json.dumps({"success": False, "error": "Transcript is empty"}))
        return

    # Use the user's configured model for all providers
    try:
        from src.config import get_config
        config = get_config()
        # The note's saved output_language is only a real pin when provenance-
        # backed (a user pin or a Whisper detection). A stale Parakeet auto-mode
        # "en" fallback (#283) must not lock chat to English, so re-detect from
        # the RAW transcript in that case. CLI contract is unchanged: the caller
        # still passes only <file> -q <question>; provenance comes from the note.
        language = resolve_persisted_output_language(
            session_info, detect_text or transcript_text, config.get_language()
        )
        summarizer = OllamaSummarizer()
        answer = summarizer.query_transcript(transcript_text, question, language=language)

        if answer:
            print(json.dumps({"success": True, "answer": answer}))
        else:
            print(json.dumps({"success": False, "error": "Failed to get response from AI"}))
    except Exception as e:
        print(json.dumps({"success": False, "error": f"Query failed: {e}"}))


@cli.command(name='query-streaming')
@click.argument('transcript_file')
@click.option('--question', '-q', required=True, help='Question to ask about the transcript')
def query_streaming(transcript_file, question):
    """Query a transcript with streaming output. Emits CHUNK:base64 lines then STREAM_COMPLETE."""
    import sys
    import base64
    from pathlib import Path

    transcript_path = Path(transcript_file)
    # Collected from the meeting file (if any) so the language resolver can weigh
    # the note's persisted output_language against its provenance (#283). Plain
    # .txt transcripts leave this empty -> pure text-detection / config fallback.
    session_info = {}
    # Detect language over the RAW transcript only (not the combined context
    # below), so a legacy English summary in the first ~8000 chars can't flip a
    # German meeting to "en". Falls back to transcript_text when absent.
    detect_text = None

    if transcript_file.endswith('.json'):
        if not transcript_path.exists():
            print(f"STREAM_ERROR:File not found: {transcript_file}", flush=True)
            return
        try:
            with open(transcript_path, 'r', encoding='utf-8') as f:
                data = json.load(f)
                transcript_text = data.get('transcript', '')
                if not transcript_text:
                    print("STREAM_ERROR:No transcript found in summary file", flush=True)
                    return
                session_info = data.get("session_info", {})
        except Exception as e:
            print(f"STREAM_ERROR:Failed to read file: {e}", flush=True)
            return
    elif transcript_file.endswith('.md'):
        if not transcript_path.exists():
            print(f"STREAM_ERROR:File not found: {transcript_file}", flush=True)
            return
        try:
            meeting_data = _parse_meeting_markdown(transcript_path)
            # Same shared assembly as `query` (see
            # _build_meeting_chat_context_parts): summary + participants + key
            # topics + key points + action items + transcript.
            transcript_text = '\n\n'.join(_build_meeting_chat_context_parts(meeting_data))
            detect_text = meeting_data.get('transcript', '')
            session_info = meeting_data.get("session_info", {})
        except Exception as e:
            print(f"STREAM_ERROR:Failed to read file: {e}", flush=True)
            return
    else:
        if not transcript_path.exists():
            print(f"STREAM_ERROR:File not found: {transcript_file}", flush=True)
            return
        try:
            transcript_text = transcript_path.read_text(encoding='utf-8')
        except Exception as e:
            print(f"STREAM_ERROR:Failed to read file: {e}", flush=True)
            return

    from src.config import get_config
    # Provenance-aware: honour the note's saved language only when it was a real
    # pin or a Whisper detection, else re-detect (over the RAW transcript) so a
    # stale Parakeet "en" (#283) doesn't lock chat to English. CLI contract
    # unchanged (<file> -q <question>).
    language = resolve_persisted_output_language(
        session_info, detect_text or transcript_text, get_config().get_language()
    )

    try:
        summarizer = OllamaSummarizer()
        for chunk in summarizer.query_transcript_streaming(transcript_text, question, language=language):
            encoded = base64.b64encode(chunk.encode('utf-8')).decode('ascii')
            sys.stdout.write(f"CHAT_CHUNK:{encoded}\n")
            sys.stdout.flush()
        print("CHAT_STREAM_COMPLETE", flush=True)
    except Exception as e:
        print(f"CHAT_STREAM_ERROR:{error_text(e)}", flush=True)


def _chat_corpus_char_budget(ai_provider: str, model: str) -> int:
    """Char budget for the cross-note chat corpus, sized to the active model.

    Cloud/adapter models have large windows (Anthropic 200k, recent OpenAI
    128k+ tokens), so we use a generous fixed budget. Local/remote Ollama
    windows are smaller, so we derive the budget from the model's num_ctx (the
    same window the summariser requests) — a smaller local model then answers
    over fewer, most-recent notes instead of overflowing. ~3.5 chars/token;
    reserve ~45% of the window for the question, prompt scaffold and reply.
    Pure function so it's unit-testable without notes or a model.
    """
    if ai_provider in ("local", "remote"):
        from src.summarizer import resolve_num_ctx
        return int(resolve_num_ctx(model) * 3.5 * 0.55)
    return 400_000


def _load_saved_notes(folder=None):
    """Every saved note as (id, data), newest first, optionally in one folder.

    Reads .md (the current format) and legacy .json; the id is the file stem
    without "_summary". Shared by cross-note chat and the chat agent's Steno
    read tools (search_meetings / get_note)."""
    from src.config import get_data_dirs

    output_dir = get_data_dirs()["output"]
    summaries: list[tuple[Path, dict]] = []
    seen = set()
    for f in sorted(output_dir.glob("*_summary.md")):
        try:
            data = _parse_meeting_markdown(f)
            summaries.append((f, data))
            seen.add(f.stem.replace('_summary', ''))
        except Exception:
            # Best-effort listing: a single malformed/legacy note must never
            # break the whole meeting list — skip it and keep scanning.
            continue
    for f in sorted(output_dir.glob("*_summary.json")):
        if f.stem.replace('_summary', '') in seen:
            continue
        try:
            with open(f, 'r', encoding='utf-8') as fh:
                summaries.append((f, json.load(fh)))
        except (OSError, ValueError):
            continue
    # Folder scoping: each note carries a 'folders' array of ids. Empty or
    # 'all' means no filter.
    if folder and folder != 'all':
        summaries = [
            (path, data) for (path, data) in summaries
            if isinstance(data.get('folders'), list) and folder in data['folders']
        ]
    summaries.sort(key=lambda item: item[1].get("session_info", {}).get("processed_at") or "", reverse=True)
    return [(path.stem.replace('_summary', ''), data) for path, data in summaries]


def _build_chat_corpus(folder=None, budget=None):
    """Bounded saved-note context, shared by global and recording-time chat."""
    from src.config import get_config
    from src.reports import _item_text

    config = get_config()
    # Most-recent first so the model weights newer context higher when token
    # budget is tight. Each block is kept compact (title + summary +
    # participants + key points + action items) - full transcripts would blow
    # even a 200k window.
    summaries = [(None, data) for _, data in _load_saved_notes(folder)]
    if not summaries:
        return ""

    # Cap the assembled corpus so a user with hundreds of meetings can't blow
    # past the active model's context window (see _chat_corpus_char_budget).
    CORPUS_CHAR_BUDGET = budget if budget is not None else _chat_corpus_char_budget(
        config.get_ai_provider(), config.get_model()
    )
    blocks = []
    used_chars = 0
    truncated = 0
    for _, data in summaries:
        info = data.get("session_info", {}) or {}
        name = info.get("name") or "Untitled"
        date = (info.get("processed_at") or "")[:10]
        summary = (data.get("summary") or "").strip()
        participants = data.get("participants") or []
        key_points = data.get("key_points") or []
        action_items = data.get("action_items") or []
        block = [f"## {name}" + (f" — {date}" if date else "")]
        if summary:
            block.append(summary)
        # _item_text before _single_line on every list entry. Legacy `.json`
        # notes are read here with a raw json.load, so an entry can be a dict
        # ({'name': ...}, {'decision': ...}, {'description': ..., 'owner': ...})
        # rather than a string - the same shapes src/reports.py and the note
        # view already normalise. _item_text renders the dict's text (and
        # str()s anything else), so _single_line always receives a str.
        #
        # _single_line then collapses embedded newlines: an entry carrying its
        # own newlines would otherwise render as several lines here, and one of
        # them can look like a forged "Action items:" label or a "## " block
        # header for the NEXT meeting. The single-meeting builder
        # (_build_meeting_chat_context_parts) does the same for participants
        # and action items; it does not collapse key points, which only matters
        # in this corpus because blocks here are separated by "## " headings.
        # The entries are editable in the note editor, so this is reachable
        # without any adversary.
        if participants:
            block.append("Participants:\n" + "\n".join(
                f"- {_single_line(_item_text(p, 'name', 'text'))}" for p in participants))
        if key_points:
            block.append("Key points:\n" + "\n".join(
                f"- {_single_line(_item_text(p, 'decision', 'point', 'text'))}" for p in key_points))
        if action_items:
            block.append("Action items:\n" + "\n".join(
                f"- {_single_line(_item_text(a, 'description', 'text'))}" for a in action_items))
        block_text = "\n".join(block)
        # +5 accounts for the "\n\n---\n\n" separator added later.
        if used_chars + len(block_text) + 5 > CORPUS_CHAR_BUDGET:
            # If the very first block is already larger than the budget,
            # truncate it so we still send something representative rather
            # than blasting the model with an oversized prompt.
            if not blocks:
                budget_left = max(0, CORPUS_CHAR_BUDGET - used_chars - 80)
                if budget_left > 0:
                    truncated_block = block_text[:budget_left].rstrip() + "\n…(truncated)"
                    blocks.append(truncated_block)
                    used_chars += len(truncated_block) + 5
            truncated = len(summaries) - len(blocks)
            break
        blocks.append(block_text)
        used_chars += len(block_text) + 5

    corpus = "\n\n---\n\n".join(blocks)
    if truncated:
        corpus += (
            f"\n\n---\n\n_Note: {truncated} older note(s) omitted to stay within"
            " the model's context window. Ask about a specific older meeting"
            " to pull it in directly._"
        )

    return corpus


@cli.command(name='chat-global-streaming')
@click.option('--question', '-q', required=True, help='Question to ask across notes')
@click.option('--folder', '-f', default=None, help='Folder ID to scope the corpus to (default: all notes)')
def chat_global_streaming(question, folder):
    """Cross-note chat: gather meeting title + summary + participants + key
    points + action items, feed as context to the configured LLM, stream the
    answer. Optionally scope to a single folder; default queries every note.

    Works with every provider — cloud / org adapter / local / remote Ollama.
    The assembled corpus is capped to the active model's context window
    (model-aware budget below), so a local model with a smaller window simply
    answers over fewer (most-recent) notes rather than overflowing. We don't
    have retrieval (RAG) yet, so older notes beyond the budget are omitted."""
    import sys
    import base64
    from src.config import get_config

    config = get_config()
    corpus = _build_chat_corpus(folder)
    if not corpus:
        error = ("No notes in this folder yet. Pick another or remove the filter."
                 if folder and folder != 'all' else "No notes found yet. Record a meeting first.")
        print(f"CHAT_STREAM_ERROR:{error_text(error)}", flush=True)
        return

    language = config.get_language()
    if language == "auto":
        language = "en"

    try:
        summarizer = OllamaSummarizer()
        for chunk in summarizer.query_transcript_streaming(corpus, question, language=language):
            encoded = base64.b64encode(chunk.encode('utf-8')).decode('ascii')
            sys.stdout.write(f"CHAT_CHUNK:{encoded}\n")
            sys.stdout.flush()
        print("CHAT_STREAM_COMPLETE", flush=True)
    except Exception as e:
        print(f"CHAT_STREAM_ERROR:{error_text(e)}", flush=True)


@cli.command(name='chat-context-streaming')
def chat_context_streaming():
    """Chat over explicit context. Content travels over bounded stdin, never argv."""
    from src.chat_query import run_chat_query
    run_chat_query(_parse_meeting_markdown, _build_chat_corpus, resolve_persisted_output_language)


@cli.command(name='extract-attachment')
@click.argument('file_path', type=click.Path())
def extract_attachment(file_path):
    """Extract the text of a document attached to a chat (PDF, .docx, .txt, .md, .csv).

    Prints one JSON object: {success, name, kind, chars, text, truncated}, or
    {success: false, code, error} with exit 1 for a file that cannot be attached.
    Reads the file as data only; nothing in it is executed."""
    from src.attachments import run_extract_attachment
    run_extract_attachment(file_path)


# A concrete, Notion-ready sample note for manually testing Suggested actions
# and chat-as-an-agent against a real Notion connection. Development only:
# hidden from --help and never written unless run by hand.
DEV_NOTION_SAMPLE = {
    "name": "Website review (sample)",
    "summary": (
        "We reviewed the public website. The Defence and Law enforcement pages "
        "are too long and repeat the product overview, so we will trim them and "
        "track the work on one Notion page."
    ),
    "key_points": [
        "The Defence page repeats the product overview and needs trimming.",
        "The Law enforcement page has three paragraphs that say the same thing.",
    ],
    "action_items": [
        "Create a Notion page called 'Website content cleanup' listing the pages to trim: Defence, Law enforcement",
        "Ask the design team for a shorter hero section on the Defence page",
    ],
    "participants": ["You", "Sam"],
}


@cli.command(name='dev-seed-notion-note', hidden=True)
def dev_seed_notion_note():
    """[dev] Write a sample note whose action items are concrete and Notion-ready."""
    import datetime
    from src.config import get_data_dirs

    output_dir = get_data_dirs()["output"]
    output_dir.mkdir(parents=True, exist_ok=True)
    now = datetime.datetime.now()
    stem = now.strftime("%Y%m%d_%H%M%S") + "_website-review-sample"
    path = output_dir / f"{stem}_summary.json"
    data = {
        "session_info": {
            "name": DEV_NOTION_SAMPLE["name"],
            "summary_file": str(path),
            "processed_at": now.isoformat(timespec="seconds"),
            "duration_seconds": 900,
        },
        "summary": DEV_NOTION_SAMPLE["summary"],
        "participants": DEV_NOTION_SAMPLE["participants"],
        "key_points": DEV_NOTION_SAMPLE["key_points"],
        "action_items": DEV_NOTION_SAMPLE["action_items"],
        "transcript": "",
    }
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    print(json.dumps({"success": True, "summary_file": str(path)}))


@cli.command(name='chat-agent-step')
def chat_agent_step():
    """One model call of chat-as-an-agent, with tools. Driven by app/chat-agent.js."""
    from src.chat_agent import run_chat_agent_step
    run_chat_agent_step(_parse_meeting_markdown, _build_chat_corpus, resolve_persisted_output_language)


@cli.command(name='chat-tool')
def chat_tool():
    """Run one of Steno's read tools (search_meetings / get_note) for the chat agent."""
    from src.chat_agent import run_chat_tool
    run_chat_tool(_load_saved_notes)


@cli.command()
def list_failed():
    """List summary files that failed processing (have fallback summaries)"""
    import json
    from src.config import get_data_dirs, get_config
    dirs = get_data_dirs()
    output_dir = dirs["output"]

    # Collect from current and default locations
    seen_files = set()
    summaries = []
    for f in output_dir.glob("*_summary.json"):
        summaries.append(f)
        seen_files.add(f.resolve())
    custom = get_config().get_storage_path()
    if custom:
        from src.config import is_bundled, get_user_data_dir
        if is_bundled():
            default_output = get_user_data_dir() / "output"
        else:
            default_output = Path(__file__).parent / "output"
        if default_output.exists():
            for f in default_output.glob("*_summary.json"):
                if f.resolve() not in seen_files:
                    summaries.append(f)

    failed_summaries = []
    
    for summary_file in summaries:
        try:
            with open(summary_file, 'r', encoding='utf-8') as f:
                data = json.load(f)
                
                # Check for signs of failed processing
                summary_text = data.get("summary", "")
                if (summary_text.startswith("Meeting transcript recorded but detailed analysis failed") or 
                    summary_text.startswith("No transcript was generated") or
                    len(data.get("participants", [])) == 0 and len(data.get("key_points", [])) == 0):
                    failed_summaries.append({
                        "file": str(summary_file),
                        "name": data.get("session_info", {}).get("name", "Unknown"),
                        "processed_at": data.get("session_info", {}).get("processed_at", "Unknown"),
                        "summary": summary_text[:100] + "..." if len(summary_text) > 100 else summary_text
                    })
        except Exception as e:
            continue
    
    if failed_summaries:
        print("🔍 Failed Summaries Found:")
        print("=" * 50)
        for failed in failed_summaries:
            print(f"📁 File: {failed['file']}")
            print(f"📊 Name: {failed['name']}")
            print(f"🕐 Processed: {failed['processed_at']}")
            print(f"📝 Summary: {failed['summary']}")
            print(f"🔄 Reprocess: python simple_recorder.py reprocess \"{failed['file']}\"")
            print("-" * 50)
        print(f"Total failed summaries: {len(failed_summaries)}")
    else:
        print("✅ No failed summaries found - all processing completed successfully!")


@cli.command()
def clear_state():
    """Clear recording state (useful for resetting stuck recordings)"""
    recorder = MeetingPipeline()
    
    if recorder.state_file.exists():
        recorder.state_file.unlink()
        print("SUCCESS: Recording state cleared")
    else:
        print("SUCCESS: No state file found - already clear")


_SPEAKER_PROGRESS_PREFIX = "STENO_PROGRESS "
_SPEAKER_PROGRESS_PHASES = {"listing", "downloading", "compiling"}


def _parse_speaker_progress_line(line: str) -> Optional[dict]:
    """Validate one sidecar ``STENO_PROGRESS {json}`` stderr line.

    Only a whole percent and a known phase name are passed on; any other
    stderr text (CoreML diagnostics, error detail) is dropped here so it never
    reaches the renderer.
    """
    if not line.startswith(_SPEAKER_PROGRESS_PREFIX):
        return None
    try:
        event = json.loads(line[len(_SPEAKER_PROGRESS_PREFIX):])
    except json.JSONDecodeError:
        return None
    if not isinstance(event, dict):
        return None
    percent, phase = event.get("percent"), event.get("phase")
    if not isinstance(percent, int) or isinstance(percent, bool) or not 0 <= percent <= 100:
        return None
    if not isinstance(phase, str) or phase not in _SPEAKER_PROGRESS_PHASES:
        return None
    return {"percent": percent, "phase": phase}


def _run_sidecar_with_progress(args: list, timeout: int, on_progress, env=None):
    """Like ``subprocess.run(capture_output=True)`` but relays progress lines
    from stderr to ``on_progress`` while the sidecar runs."""
    import subprocess
    import threading

    stdout_chunks: list = []
    stderr_lines: list = []
    with subprocess.Popen(
        args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env
    ) as proc:
        def pump_stderr():
            for line in proc.stderr:
                stderr_lines.append(line)
                event = _parse_speaker_progress_line(line.strip())
                if event is not None:
                    on_progress(event)

        # Both pipes drain on threads so wait() below enforces the timeout
        # even if the sidecar hangs with its pipes open.
        pumps = [
            threading.Thread(target=pump_stderr, daemon=True),
            threading.Thread(target=lambda: stdout_chunks.append(proc.stdout.read()), daemon=True),
        ]
        for pump in pumps:
            pump.start()
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            raise
        finally:
            for pump in pumps:
                pump.join(timeout=5)
    return subprocess.CompletedProcess(args, proc.returncode, "".join(stdout_chunks), "".join(stderr_lines))


def _run_speaker_model_command(
    command: str, timeout: int, engine: Optional[str] = None, on_progress=None
) -> dict:
    """Run a non-audio command on the diarization sidecar.

    The sidecar is the single authority for its model cache layout. Keep
    this wrapper deliberately narrow and return only validated JSON so stderr
    from model loaders never crosses the renderer IPC boundary. With
    ``on_progress``, validated download progress is relayed as it arrives.

    ``engine`` targets a specific diarization engine's models (Settings
    preparing a choice before it is saved); unset uses the saved setting, the
    same engine meeting processing will run.
    """
    import subprocess
    from src.transcriber import _steno_diarize_command, _steno_diarize_env

    sidecar = _steno_diarize_command()
    if not sidecar:
        return {
            "success": False,
            "ready": False,
            "error": "Speaker diarization is unavailable on this system",
        }
    if command == "prepare-models" and sys.platform == "linux":
        # Here and not in the sidecar: it inherits an environment without the
        # variable, so it cannot tell. The macOS one uses the system's certificates.
        from src import tls_bootstrap

        ca_error = tls_bootstrap.missing_ca_error("Speaker")
        if ca_error:
            return {"success": False, "ready": False, "error": ca_error}
    try:
        env = _steno_diarize_env(engine=engine)
        if on_progress is None:
            result = subprocess.run(
                [*sidecar, command],
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
                env=env,
            )
        else:
            result = _run_sidecar_with_progress([*sidecar, command], timeout, on_progress, env=env)
    except (OSError, subprocess.TimeoutExpired):
        logger.warning("Speaker diarization model command could not complete")
        return {
            "success": False,
            "ready": False,
            "error": "Speaker diarization model setup could not complete",
        }

    payload = None
    decoder = json.JSONDecoder()
    # CoreML can write native E5RT diagnostics to stdout without a trailing
    # newline, directly before the sidecar's JSON response. Decode each object
    # start and keep the last complete model-status object. Native libraries
    # may also print teardown diagnostics after the JSON, so neither prefix
    # nor suffix noise is part of the response contract.
    for offset, character in enumerate(result.stdout):
        if character != "{":
            continue
        try:
            candidate, _end = decoder.raw_decode(result.stdout, offset)
        except json.JSONDecodeError:
            continue
        if (
            isinstance(candidate, dict)
            and isinstance(candidate.get("ready"), bool)
            and isinstance(candidate.get("required_models"), list)
            and isinstance(candidate.get("missing_models"), list)
            and isinstance(candidate.get("cache_directory"), str)
        ):
            payload = candidate

    allowed_return_codes = {0, 3} if command == "model-status" else {0}
    if result.returncode not in allowed_return_codes or payload is None:
        logger.warning(
            "Speaker diarization model command failed with exit code %s",
            result.returncode,
        )
        return {
            "success": False,
            "ready": False,
            "error": "Speaker diarization model setup failed",
        }

    return {"success": True, **payload}


_DIARIZATION_ENGINE_OPTION = click.option(
    "--engine",
    type=click.Choice(["sortformer", "nemotron3"]),
    default=None,
    help="Diarization engine whose models to target (default: the saved setting).",
)


@cli.command(name="speaker-model-status")
@_DIARIZATION_ENGINE_OPTION
def speaker_model_status(engine: Optional[str]):
    """Report whether the local speaker-diarization models are ready."""
    print(json.dumps(_run_speaker_model_command("model-status", timeout=15, engine=engine)))


@cli.command(name="prepare-speaker-models")
@_DIARIZATION_ENGINE_OPTION
def prepare_speaker_models(engine: Optional[str]):
    """Download the speaker-diarization models (and compile them on macOS).

    Prints ``SPEAKER_MODELS_PROGRESS:{"percent": n, "phase": ...}`` lines while
    it runs (main.js relays them to the UI), then the JSON status last.
    """
    def relay(event):
        print(f"SPEAKER_MODELS_PROGRESS:{json.dumps(event)}", flush=True)

    payload = _run_speaker_model_command(
        "prepare-models", timeout=60 * 60, engine=engine, on_progress=relay
    )
    print(json.dumps(payload))
    if not payload.get("success") or not payload.get("ready"):
        sys.exit(1)


@cli.command(name="speaker-sidecar", hidden=True)
@click.argument("command", type=click.Choice(["model-status", "prepare-models", "diarize"]))
@click.argument("audio_file", required=False)
def speaker_sidecar(command: str, audio_file: Optional[str]):
    """Linux: speaker separation in a process of its own (src/speaker_onnx.py).

    Started by src.transcriber._steno_diarize_command in place of the macOS
    steno-diarize binary.
    """
    from src import speaker_onnx

    sys.exit(speaker_onnx.main(command, audio_file))


@cli.command()
@click.option('--json', 'as_json', is_flag=True,
              help='Emit a single machine-readable JSON object instead of the human-readable report.')
def setup_check(as_json):
    """Check system setup and dependencies"""
    import subprocess
    import sys
    import os

    from src.subprocess_env import credential_free_env

    if not as_json:
        print("🔧 Steno Setup Check")
        print("=" * 25)

    checks = []
    
    # Check Python version
    try:
        version = sys.version_info
        if version.major >= 3 and version.minor >= 8:
            checks.append(("✅ Python", f"{version.major}.{version.minor}.{version.micro}"))
        else:
            checks.append(("❌ Python", f"{version.major}.{version.minor}.{version.micro} (need 3.8+)"))
    except Exception as e:
        checks.append(("❌ Python", f"Error: {e}"))
    
    # Check required directories - uses centralised get_data_dirs()
    from src.config import get_data_dirs
    base_dirs = get_data_dirs()
    
    for dir_name, dir_path in base_dirs.items():
        if dir_path.exists():
            checks.append((f"✅ {dir_name}/", f"exists at {dir_path}"))
        else:
            dir_path.mkdir(parents=True, exist_ok=True)
            checks.append((f"✅ {dir_name}/", f"created at {dir_path}"))
    
    # Check Ollama - use bundled or system Ollama
    try:
        from src.ollama_manager import get_bundled_ollama_dir, get_ollama_binary
        ollama_path = get_ollama_binary()
        if ollama_path:
            if ollama_path.parent == get_bundled_ollama_dir():
                checks.append(("✅ Ollama", "bundled"))
            else:
                checks.append(("✅ Ollama", f"found at {ollama_path}"))
        else:
            checks.append(("❌ Ollama", "not found"))
    except Exception as e:
        checks.append(("❌ Ollama", f"Error: {e}"))
    
    # Check ffmpeg (bundled locations first, then system)
    try:
        ffmpeg_found = False
        possible_ffmpeg_paths = []
        ffmpeg_exe_suffix = ".exe" if sys.platform == "win32" else ""
        ffmpeg_binary = f"ffmpeg{ffmpeg_exe_suffix}"

        # Check bundled ffmpeg (PyInstaller bundle)
        if getattr(sys, 'frozen', False):
            exe_dir = Path(sys.executable).parent
            for candidate in [
                exe_dir / ffmpeg_binary,                # bundle root (stenoai.spec places it at '.')
                exe_dir / '_internal' / ffmpeg_binary,  # _internal subdirectory
            ]:
                if candidate.exists():
                    possible_ffmpeg_paths.append(('bundled', str(candidate)))

        possible_ffmpeg_paths.append((None, 'ffmpeg'))  # PATH (Windows resolves via PATHEXT)
        if sys.platform != "win32":
            possible_ffmpeg_paths.extend([
                (None, '/opt/homebrew/bin/ffmpeg'),     # Homebrew Apple Silicon
                (None, '/usr/local/bin/ffmpeg'),        # Homebrew Intel
                (None, '/usr/bin/ffmpeg'),              # System
            ])

        for label, path in possible_ffmpeg_paths:
            try:
                result = subprocess.run([path, '-version'],
                                      capture_output=True, timeout=5,
                                      env=credential_free_env())
                if result.returncode == 0:
                    checks.append(("✅ ffmpeg", label or f"found at {path}"))
                    ffmpeg_found = True
                    break
            except (subprocess.TimeoutExpired, FileNotFoundError):
                continue

        if not ffmpeg_found:
            install_hint = (
                "winget install Gyan.FFmpeg" if sys.platform == "win32"
                else "brew install ffmpeg"
            )
            checks.append(("❌ ffmpeg", f"not found - run: {install_hint}"))
    except Exception as e:
        checks.append(("❌ ffmpeg", f"Error: {e}"))

    # Acoustic speaker diarization is not enabled on Windows. Its model-status
    # command is read-only: a missing cache routes the user through onboarding
    # instead of silently downloading models during their first meeting.
    if sys.platform in ("darwin", "linux"):
        speaker_models = _run_speaker_model_command("model-status", timeout=15)
        if speaker_models.get("success") and speaker_models.get("ready"):
            checks.append(("✅ speaker-diarization-model", "ready"))
        elif speaker_models.get("success"):
            checks.append(("⚠️ speaker-diarization-model", "not installed (optional)"))
        else:
            checks.append(("⚠️ speaker-diarization-model", "unavailable (optional)"))
    
    # Skip Ollama model check during setup - service starts automatically when needed
    # Just verify Ollama binary is installed
    # The model will be downloaded during setup if needed
    
    # Check Python dependencies
    # Check for whisper backend (prefer pywhispercpp, fallback to openai-whisper)
    whisper_found = False
    try:
        # The package alone imports without its native library; the model does not.
        from pywhispercpp.model import Model  # noqa: F401
        checks.append(("✅ whisper", "pywhispercpp (fast)"))
        whisper_found = True
    except ImportError:
        pass

    if not whisper_found:
        try:
            import whisper
            checks.append(("✅ whisper", "openai-whisper"))
            whisper_found = True
        except ImportError:
            pass

    if not whisper_found:
        checks.append(("❌ whisper", "pip install pywhispercpp"))
    
    try:
        import ollama
        checks.append(("✅ ollama-python", "LLM client"))
    except ImportError:
        checks.append(("❌ ollama-python", "pip install ollama"))

    # Check if whisper model is downloaded. pywhispercpp uses platformdirs, so
    # the cache dir varies per OS — check the canonical location for each.
    whisper_candidates = [
        Path.home() / "Library" / "Application Support" / "pywhispercpp" / "models",
        Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local"))) / "pywhispercpp" / "models",
        Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local" / "share"))) / "pywhispercpp" / "models",
    ]
    whisper_models = []
    for whisper_model_path in whisper_candidates:
        if whisper_model_path.exists():
            whisper_models = list(whisper_model_path.glob("ggml-*.bin"))
            if whisper_models:
                break
    if whisper_models:
        model_name = whisper_models[0].stem.replace("ggml-", "")
        checks.append(("✅ whisper-model", f"{model_name} downloaded"))
    else:
        checks.append(("⚠️ whisper-model", "will download on first use (~500MB)"))

    # Check if LLM model is downloaded (check ~/.ollama/models/)
    ollama_models_path = Path.home() / ".ollama" / "models" / "manifests" / "registry.ollama.ai" / "library"
    if ollama_models_path.exists() and any(ollama_models_path.iterdir()):
        model_names = [d.name for d in ollama_models_path.iterdir() if d.is_dir()]
        checks.append(("✅ llm-model", ", ".join(model_names[:2])))
    else:
        checks.append(("❌ llm-model", "no model installed - needed for summaries"))

    # Derive a structured, machine-readable view of the checks. This is the
    # single source of truth for each check's (name, status, detail) and for the
    # overall verdict; both the JSON output and the human summary below read from
    # it, so the pass/fail logic is never duplicated. Status is decoded from the
    # emoji the check-building code above attached to each label:
    #   ✅ -> pass (ok),  ⚠️ -> warn (ok),  ❌ -> fail (not ok).
    structured = []
    all_good = True
    for label, detail in checks:
        if label.startswith("❌"):
            status, ok = "fail", False
            all_good = False
        elif label.startswith("⚠"):
            status, ok = "warn", True
        else:
            status, ok = "pass", True
        # Strip the leading status emoji to get the bare check name.
        name = label.split(" ", 1)[1] if " " in label else label
        structured.append({"name": name, "ok": ok, "status": status, "detail": detail})

    if as_json:
        print(json.dumps({"allGood": all_good, "checks": structured}))
        return {"success": all_good, "checks": checks}

    # Human-readable summary
    for label, detail in checks:
        print(f"{label:<20} {detail}")

    print("\n" + "=" * 25)
    if all_good:
        print("🎉 System check passed! Ready to record meetings.")
    else:
        print("⚠️ Setup incomplete. Please install missing dependencies.")

    return {"success": all_good, "checks": checks}


def _local_runtime_tag(config, installed=None):
    """The Ollama tag the summarizer runs for the configured model, resolved as
    OllamaSummarizer._ensure_model_available does; None off the local provider.
    `installed` is what Ollama lists; it is asked only where it matters (a Mac
    with too little memory for NVFP4)."""
    from src.config import resolve_runtime_tag, is_low_memory_mac
    from src.summarizer import _low_memory_runtime_tag

    if config.get_ai_provider() != "local":
        return None
    tag = resolve_runtime_tag(config.get_model())
    if not is_low_memory_mac():
        return tag
    if installed is None:
        import ollama
        installed = [getattr(m, 'model', '') for m in (getattr(ollama.list(), 'models', []) or [])]
    return _low_memory_runtime_tag(tag, list(installed))


def _protected_low_memory_tag(config, installed=None):
    """On a Mac with too little memory for NVFP4, the tag Settings must not
    offer for deleting (list-models) and delete-model refuses: the one the
    summarizer runs. None elsewhere, and after "Set up notes later", when
    nothing runs yet and the default model may go."""
    from src.config import is_low_memory_mac
    if not is_low_memory_mac() or config.get_summaries_deferred():
        return None
    return _local_runtime_tag(config, installed)


@cli.command()
def list_models():
    """List all supported models with metadata"""
    from src.config import get_config

    config = get_config()
    provider = config.get_ai_provider()
    current_model = config.get_model()

    if provider == "remote":
        remote_url = config.get_remote_ollama_url()
        if not remote_url:
            result = {
                "current_model": current_model,
                "supported_models": {},
                "provider": "remote",
                "error": "No remote Ollama URL configured"
            }
            print(json.dumps(result, indent=2))
            return

        try:
            import ollama as ollama_pkg
            client = ollama_pkg.Client(host=remote_url)
            response = client.list()
            raw_models = getattr(response, 'models', []) or []
            models = {}
            for m in raw_models:
                name = getattr(m, 'model', '')
                if not name:
                    continue
                # Extract human-readable size
                size_bytes = getattr(m, 'size', 0) or 0
                if size_bytes >= 1_000_000_000:
                    size_str = f"{size_bytes / 1_000_000_000:.1f}GB"
                elif size_bytes >= 1_000_000:
                    size_str = f"{size_bytes / 1_000_000:.0f}MB"
                else:
                    size_str = f"{size_bytes}B"

                # Extract details string
                details = getattr(m, 'details', None)
                detail_parts = []
                if details:
                    family = getattr(details, 'family', '') or ''
                    param_size = getattr(details, 'parameter_size', '') or ''
                    quant = getattr(details, 'quantization_level', '') or ''
                    if family:
                        detail_parts.append(family)
                    if param_size:
                        detail_parts.append(param_size)
                    if quant:
                        detail_parts.append(quant)

                models[name] = {
                    "size": size_str,
                    "description": " / ".join(detail_parts) if detail_parts else "",
                    "installed": True
                }

            result = {
                "current_model": current_model,
                "supported_models": models,
                "provider": "remote"
            }
        except Exception as e:
            error_msg = "Could not connect to remote Ollama server"
            if "Connection refused" in str(e) or "ConnectError" in str(e):
                error_msg = "Remote Ollama server is not reachable"
            elif "timed out" in str(e).lower() or "Timeout" in str(e):
                error_msg = "Remote Ollama server timed out"
            result = {
                "current_model": current_model,
                "supported_models": {},
                "provider": "remote",
                "error": error_msg
            }
    else:
        # Per-entry dicts must be copied, not mutated in place: list_supported_models()
        # returns a shallow copy whose nested dicts are the SAME objects as
        # Config.SUPPORTED_MODELS. Mutating them directly would leak 'installed' /
        # 'mlx_tag' / 'mlx_installed' into the class-level dict, contaminating any
        # later call within the same process (e.g. repeated invocations in tests).
        models = {model_id: dict(info) for model_id, info in config.list_supported_models().items()}
        try:
            import ollama as ollama_pkg
            installed_names = {getattr(m, 'model', '') for m in (getattr(ollama_pkg.list(), 'models', []) or [])}
        except Exception:
            # Best-effort: Ollama may be absent, not running, or unreachable
            # (import or HTTP/connection errors) — treat nothing as installed
            # rather than failing the model-status listing.
            installed_names = set()
        from src.config import is_apple_silicon, is_low_memory_mac, Config
        # With too little memory for NVFP4 the GGUF build is what runs, so
        # Settings offers and downloads that one.
        low_memory = provider == "local" and is_low_memory_mac()
        apple_silicon = provider == "local" and is_apple_silicon() and not low_memory
        # The tag the summarizer would run, worked out exactly as it does
        # (_ensure_model_available), so that one is never offered for deleting.
        runtime_tag = _protected_low_memory_tag(config, installed_names) if low_memory else None
        for model_id, info in models.items():
            # Match exactly, or where Ollama appended extra detail after the tag
            # e.g. "deepseek-r1:14b" matches "deepseek-r1:14b-qwen-distill-q4_K_M"
            gguf_installed = any(
                name == model_id or name.startswith(model_id + '-')
                for name in installed_names
            )
            # Kept distinct from 'installed' below: a model pulled straight to
            # its NVFP4 tag (general "Select" resolves to that on Apple
            # Silicon) never has the GGUF blob itself in Ollama, so callers
            # that need to know "is the GGUF id actually there" (e.g. the
            # Settings delete-to-free-space action, which must not try to
            # delete a tag that was never pulled) can't rely on 'installed'
            # alone once it's true-via-NVFP4-fallback.
            info['gguf_installed'] = gguf_installed
            info['installed'] = gguf_installed
            if apple_silicon:
                mlx_tag = Config._MLX_EQUIVALENTS.get(model_id)
                if mlx_tag:
                    info['mlx_tag'] = mlx_tag
                    mlx_size = Config._MLX_SIZES.get(mlx_tag)
                    if mlx_size:
                        info['mlx_size'] = mlx_size
                    info['mlx_installed'] = any(
                        name == mlx_tag or name.startswith(mlx_tag + '-')
                        for name in installed_names
                    )
                    # Fully usable even though the GGUF id itself was never
                    # downloaded -- report it installed rather than leaving
                    # "Select" re-offered.
                    if info['mlx_installed']:
                        info['installed'] = True
            elif low_memory:
                # An NVFP4 build an earlier version pulled here is not used
                # (the GGUF build runs), but it takes space: reported apart,
                # so Settings can delete it and never selects or pulls it.
                # Never the one that runs (runtime_tag), for instance the
                # configured model's only build. Matched exactly, as it is
                # deleted by that name.
                mlx_tag = Config._MLX_EQUIVALENTS.get(model_id)
                if mlx_tag and mlx_tag in installed_names and mlx_tag != runtime_tag:
                    info['unused_mlx_tag'] = mlx_tag
                    unused_size = Config._MLX_SIZES.get(mlx_tag)
                    if unused_size:
                        info['unused_mlx_size'] = unused_size
        result = {
            "current_model": current_model,
            "supported_models": models,
            # The actual configured provider ('local', 'cloud', 'adapter').
            # This used to be hardcoded "local", which made debug logs claim
            # a local provider while summaries went through the org adapter.
            "provider": provider
        }

    print(json.dumps(result, indent=2))


@cli.command()
def get_model():
    """Get the currently configured model"""
    from src.config import get_config

    config = get_config()
    current_model = config.get_model()
    model_info = config.get_model_info(current_model)

    result = {
        "model": current_model,
        "info": model_info
    }

    print(json.dumps(result, indent=2))


@cli.command()
@click.argument('model_name')
def set_model(model_name):
    """Set the preferred model for summarization"""
    from src.config import get_config

    config = get_config()

    # Validate model
    if model_name not in config.SUPPORTED_MODELS:
        print(f"WARNING: Model '{model_name}' is not in the recommended list.")
        print(f"Supported models: {', '.join(config.SUPPORTED_MODELS.keys())}")
        print(f"Setting anyway (make sure it's installed with 'ollama pull {model_name}')")

    # Choosing a local model ends "notes set up later": setup and Settings
    # call this once the model is there. A model on the user's own Ollama
    # server does not: switching back to local would then download unasked.
    # Both are written in one save, so a failure leaves neither changed.
    success = config.set_model(
        model_name,
        end_deferred=config.get_ai_provider() == "local" and config.get_summaries_deferred(),
    )

    if success:
        print(f"SUCCESS: Model set to {model_name}")
        print(json.dumps({"success": True, "model": model_name}))
    else:
        print(f"ERROR: Failed to save model configuration")
        print(json.dumps({"success": False, "error": "Failed to save config"}))
        # Exit non-zero so callers (e.g. the setup-ollama-and-model reuse path in
        # main.js) can't read a config-write failure as success — the model was
        # NOT persisted as active. sys.exit (not bare exit) for the PyInstaller bundle.
        sys.exit(1)


@cli.command(name='list-templates')
def list_templates():
    """List all report templates (built-in + custom) and the default id."""
    from src.config import get_config
    config = get_config()
    print(json.dumps({
        "templates": config.get_templates(),
        "default_template_id": config.get_default_template_id(),
    }))


@cli.command(name='save-template')
@click.argument('template_json')
def save_template(template_json):
    """Create or update a template from a JSON object."""
    from src.config import get_config
    try:
        payload = json.loads(template_json)
    except json.JSONDecodeError as e:
        print(json.dumps({"success": False, "error": f"Invalid JSON: {e}"}))
        sys.exit(1)
    ok, err, saved = get_config().save_template(payload)
    # Exit 0 regardless: the JSON on stdout IS the result. The IPC handler parses
    # it directly; non-zero exit would cause runPythonScript to reject and throw
    # away the structured error message (returning raw stderr instead).
    print(json.dumps({"success": ok, "template": saved} if ok
                     else {"success": False, "error": err}))


@cli.command(name='delete-template')
@click.argument('template_id')
def delete_template(template_id):
    """Delete a custom template by id."""
    from src.config import get_config
    ok = get_config().delete_template(template_id)
    print(json.dumps({"success": ok}))
    if not ok:
        sys.exit(1)


@cli.command(name='set-default-template')
@click.argument('template_id')
def set_default_template(template_id):
    """Set the default template used for auto-generation."""
    from src.config import get_config
    ok = get_config().set_default_template(template_id)
    print(json.dumps({"success": ok} if ok
                     else {"success": False, "error": "Failed to save config"}))
    if not ok:
        sys.exit(1)


@cli.command(name='reset-template')
@click.argument('template_id')
def reset_template(template_id):
    """Reset a built-in template to its shipped default (drops the override)."""
    from src.config import get_config
    ok = get_config().reset_template(template_id)
    print(json.dumps({"success": ok}))
    if not ok:
        sys.exit(1)


@cli.command(name='enroll-voiceprint')
@click.argument('name')
@click.argument('audio_file')
@click.option('--self', 'is_self', is_flag=True, default=False,
              help='Enroll as the device owner\'s own voice (matched to "You" on the mic channel).')
def enroll_voiceprint(name, audio_file, is_self):
    """Extract a voiceprint embedding from an audio clip and save it under NAME.

    Runs the real steno-diarize sidecar on the clip — the same embedding
    extraction pipeline used for actual meetings (FluidAudio's WeSpeaker
    model, overlap-excluded and averaged across chunks — see
    diarize-sidecar/Sources/main.swift) — rather than a separate ad-hoc
    embedding path, so enrollment-time and match-time embeddings are
    directly comparable. A clean solo clip should diarize as effectively
    one speaker; whichever speaker has the most total speaking time is
    used. Testing surface for the voiceprint-identification feature before
    any Settings/renderer UI exists — mirrors the existing template CLI
    commands (list/save/delete) in shape.
    """
    from src.config import get_config
    from src.transcriber import STENO_DIARIZE_TIMEOUT_FLOOR_S, _run_steno_diarize

    audio_path = Path(audio_file)
    if not audio_path.exists():
        print(json.dumps({"success": False, "error": f"Audio file not found: {audio_file}"}))
        sys.exit(1)

    result = _run_steno_diarize(audio_path, STENO_DIARIZE_TIMEOUT_FLOOR_S, extra_env=_DIARIZE_BULK_ENV)
    if not result:
        print(json.dumps({"success": False, "error": "Diarization/embedding failed (see logs)"}))
        sys.exit(1)
    segments, embeddings = result
    if not embeddings:
        print(json.dumps({"success": False, "error": "No voiceprint embedding extracted from clip"}))
        sys.exit(1)

    totals: dict = {}
    for seg in segments:
        totals[seg["speaker"]] = totals.get(seg["speaker"], 0.0) + (seg["end"] - seg["start"])
    candidates = [sid for sid in totals if sid in embeddings]
    if not candidates:
        print(json.dumps({"success": False, "error": "No embedded speaker found in clip"}))
        sys.exit(1)
    dominant = max(candidates, key=lambda sid: totals[sid])

    saved = get_config().save_voiceprint(
        name, embeddings[dominant], is_self=is_self, duration=totals[dominant],
    )
    if saved is None:
        print(json.dumps({"success": False, "error": "Could not save the voice profile."}))
        sys.exit(1)
    print(json.dumps({
        "success": True,
        "name": saved["name"],
        "centroid_sample_count": saved["centroid_sample_count"],
        "is_self": saved["is_self"],
    }))


@cli.command(name='enroll-self-from-person')
@click.argument('person')
def enroll_self_from_person(person):
    """Build the self ("You") voiceprint from an already-confirmed
    PersonProfile's evidence, instead of a fresh audio clip.

    The named-person store (PersonProfile/SpeakerPrototype, see
    src.config.add_speaker_prototype) and the self voiceprint
    (Config.save_voiceprint, is_self=True) are two separate systems --
    someone who confirmed themselves as a named person via confirm-speaker
    (e.g. because they were a guest in someone else's recording before
    becoming the device owner, or just used "New person" for themselves)
    had no way to power self-matching from that evidence. This bridges
    them: PERSON's positive prototypes (never hard_negatives) are fed
    through the existing save_voiceprint running-centroid + recent-samples
    machinery unchanged -- same math enroll-voiceprint uses, just sourced
    from whole-meeting, overlap-excluded, multi-chunk-averaged embeddings
    already sitting in the profile instead of a fresh solo clip.

    PERSON is a person_id or, failing that, a case/whitespace-insensitive
    display name (same resolution order as confirm-speaker's --person-id,
    but as a single positional argument since there's no --new-person
    ambiguity to guard against here).

    Prefers mic-channel prototypes -- self-match only ever runs on the mic
    channel (src.transcriber._apply_voiceprint_matches), so mic evidence is
    what the resulting voiceprint will actually be compared against. Falls
    back to every positive prototype if the person has none on mic.
    Prototypes are applied oldest-first so centroid_sample_count and the
    recent-samples FIFO end up exactly as if each had been confirmed via
    enroll-voiceprint in that original order.
    """
    from src.config import get_config
    from src.speaker_suggestions import prototype_channel_matches

    config = get_config()
    profiles = config.get_person_profiles()
    profile = next((p for p in profiles if p.get("person_id") == person), None)
    if profile is None:
        normalized = person.strip().casefold()
        matches = [p for p in profiles if (p.get("display_name") or "").strip().casefold() == normalized]
        if len(matches) == 1:
            profile = matches[0]
        elif len(matches) > 1:
            print(json.dumps({
                "success": False,
                "error": f"Multiple people named {person!r} -- use their person_id instead",
            }))
            sys.exit(1)
    if profile is None:
        print(json.dumps({"success": False, "error": f"No person found matching {person!r}"}))
        sys.exit(1)

    prototypes = profile.get("prototypes") or []
    mic_prototypes = [p for p in prototypes if prototype_channel_matches(p, "mic", "in_person")]
    mic_only = bool(mic_prototypes)
    pool = mic_prototypes if mic_only else prototypes
    if not pool:
        print(json.dumps({
            "success": False,
            "error": f"{profile['display_name']!r} has no confirmed prototypes to enroll from",
        }))
        sys.exit(1)

    pool = sorted(pool, key=lambda p: p.get("created_at") or 0)
    saved = None
    for prototype in pool:
        saved = config.save_voiceprint(
            profile["display_name"], prototype["embedding_mean"], is_self=True,
            duration=prototype.get("speech_duration_seconds"),
        )
        if saved is None:
            print(json.dumps({
                "success": False,
                "error": "Could not save the self voice profile.",
            }))
            sys.exit(1)

    print(json.dumps({
        "success": True,
        "name": saved["name"],
        "prototypes_used": len(pool),
        "mic_only": mic_only,
        "centroid_sample_count": saved["centroid_sample_count"],
    }))


@cli.command(name='list-voiceprints')
def list_voiceprints():
    """List stored voiceprints (name, centroid sample count, recent-sample
    count, self-flag) — never prints the raw embedding vectors."""
    from src.config import get_config
    voiceprints = get_config().get_voiceprints()
    print(json.dumps({
        "voiceprints": [
            {
                "name": v.get("name"),
                "centroid_sample_count": v.get("centroid_sample_count", 0),
                "recent_sample_count": len(v.get("embeddings") or []),
                "updated_at": v.get("updated_at"),
                "is_self": v.get("is_self", False),
            }
            for v in voiceprints
        ],
    }))


@cli.command(name='delete-voiceprint')
@click.argument('name')
def delete_voiceprint(name):
    """Delete a stored voiceprint by name."""
    from src.config import get_config
    ok = get_config().delete_voiceprint(name)
    print(json.dumps({"success": ok}))
    if not ok:
        sys.exit(1)


@cli.command(name='list-person-profiles')
def list_person_profiles():
    """List named (non-self) person profiles: display name, prototype/
    hard-negative counts per recording_type — never prints raw embeddings.
    Testing surface for the human-confirmed speaker-suggestion feature
    (see src.speaker_suggestions) before any approval UI exists — mirrors
    the existing template/voiceprint CLI commands in shape."""
    from src.config import get_config, get_data_dirs
    profiles = get_config().get_person_profiles()
    dirs = get_data_dirs()
    sample_lookup_cache = {"sidecars": {}, "clusters": {}, "recordings": {}}

    def _counts_by_context(entries):
        counts: dict = {}
        for e in entries:
            rt = e.get("recording_type", "unknown")
            counts[rt] = counts.get(rt, 0) + 1
        return counts

    print(json.dumps({
        "person_profiles": [
            {
                "person_id": p.get("person_id"),
                "display_name": p.get("display_name"),
                "prototype_counts": _counts_by_context(p.get("prototypes") or []),
                "hard_negative_counts": _counts_by_context(p.get("hard_negatives") or []),
                "sample_available": _resolve_person_sample(
                    p, dirs, lookup_cache=sample_lookup_cache,
                ) is not None,
                "updated_at": p.get("updated_at"),
            }
            for p in profiles
        ],
    }))


def _resolve_person_sample(
    profile: dict,
    dirs: dict,
    *,
    lookup_cache: Optional[dict] = None,
) -> Optional[dict]:
    """Return the best currently playable positive prototype for a person.

    The returned provenance stays inside Python. Renderer-facing profile
    listings expose only whether a sample is available, and the playback
    command resolves this again at click time so a deleted recording or a
    replaced diarization run cannot be played through stale UI state.
    """
    from src.speaker_suggestions import (
        clusters_from_sidecar_channel,
        merge_same_channel_fragments,
        prototype_run_matches,
        read_speakers_sidecar,
    )

    if not isinstance(profile, dict):
        return None

    cache = lookup_cache if isinstance(lookup_cache, dict) else {}
    sidecar_cache = cache.setdefault("sidecars", {})
    cluster_cache = cache.setdefault("clusters", {})
    recording_cache = cache.setdefault("recordings", {})

    prototypes = profile.get("prototypes") or []
    if not isinstance(prototypes, list):
        return None

    candidates = []
    for prototype in prototypes:
        if not isinstance(prototype, dict):
            continue
        meeting_id = prototype.get("meeting_id")
        channel = prototype.get("channel")
        speaker_id = prototype.get("diarization_speaker_id")
        if not all(isinstance(value, str) and value for value in (meeting_id, channel, speaker_id)):
            continue

        if meeting_id not in sidecar_cache:
            try:
                sidecar_cache[meeting_id] = read_speakers_sidecar(
                    Path(dirs["output"]), meeting_id,
                )
            except ValueError:
                sidecar_cache[meeting_id] = None
        sidecar = sidecar_cache[meeting_id]
        if not isinstance(sidecar, dict):
            continue
        diarization_run = sidecar.get("diarization_run") or {}
        if not isinstance(diarization_run, dict):
            continue
        sidecar_run_id = diarization_run.get("run_id")
        if not prototype_run_matches(prototype, sidecar_run_id):
            continue

        channels = sidecar.get("channels") or {}
        if not isinstance(channels, dict):
            continue
        channel_data = channels.get(channel)
        if not isinstance(channel_data, dict):
            continue
        cluster_key = (meeting_id, channel)
        if cluster_key not in cluster_cache:
            raw_clusters_by_id = channel_data.get("clusters") or {}
            resolved = None
            if isinstance(raw_clusters_by_id, dict):
                valid_clusters = {
                    sid: cluster
                    for sid, cluster in raw_clusters_by_id.items()
                    if isinstance(sid, str)
                    and isinstance(cluster, dict)
                    and isinstance(cluster.get("embedding"), list)
                    and bool(cluster["embedding"])
                    and all(
                        isinstance(value, (int, float))
                        for value in cluster["embedding"]
                    )
                }
                try:
                    raw_clusters = clusters_from_sidecar_channel(
                        meeting_id,
                        {**channel_data, "clusters": valid_clusters},
                    )
                    clusters, id_resolution = merge_same_channel_fragments(raw_clusters)
                    resolved = (raw_clusters_by_id, clusters, id_resolution)
                except (IndexError, KeyError, TypeError, ValueError, ZeroDivisionError):
                    pass
            cluster_cache[cluster_key] = resolved

        cluster_resolution = cluster_cache[cluster_key]
        if cluster_resolution is None:
            continue
        raw_clusters_by_id, clusters, id_resolution = cluster_resolution
        resolved_id = id_resolution.get(speaker_id)
        if resolved_id not in clusters:
            continue
        context = clusters[resolved_id][1]

        pooled_segments = [
            segment
            for fragment_id in [resolved_id, *context.merged_from]
            for segment in (raw_clusters_by_id.get(fragment_id, {}).get("segments") or [])
            if isinstance(segment, dict)
            and isinstance(segment.get("start"), (int, float))
            and isinstance(segment.get("end"), (int, float))
            and segment["end"] > segment["start"]
        ]
        if not pooled_segments:
            continue

        if meeting_id not in recording_cache:
            recording_cache[meeting_id] = _find_recording_file(
                Path(dirs["recordings"]), meeting_id,
            )
        recording_path = recording_cache[meeting_id]
        if recording_path is None:
            continue

        def _number(value) -> float:
            try:
                return float(value)
            except (TypeError, ValueError):
                return 0.0

        candidates.append({
            "meeting_id": meeting_id,
            "channel": channel,
            "diarization_speaker_id": speaker_id,
            "recording_path": recording_path,
            "pooled_segments": pooled_segments,
            "quality_score": _number(prototype.get("quality_score")),
            "created_at": _number(prototype.get("created_at")),
        })

    if not candidates:
        return None
    return min(
        candidates,
        key=lambda candidate: (
            -candidate["quality_score"],
            -candidate["created_at"],
            candidate["meeting_id"],
            candidate["channel"],
            candidate["diarization_speaker_id"],
        ),
    )


@cli.command(name="get-person-sample-audio")
@click.argument("person_id")
def get_person_sample_audio(person_id):
    """Return one representative, currently playable clip for a person.

    Profile provenance stays private to the backend. Missing people, stale
    sidecars, removed recordings, and extraction failures intentionally share
    one fixed response so local meeting and filesystem details cannot leak to
    the renderer through an error message.
    """
    import base64
    import tempfile

    from src.config import get_config, get_data_dirs
    from src.speaker_suggestions import extract_speaker_sample_audio

    profile = get_config().get_person_profile(person_id)
    sample = _resolve_person_sample(profile, get_data_dirs()) if profile else None
    if sample is None:
        print(json.dumps({"success": False, "error": "voice sample unavailable"}))
        return

    output_path = (
        Path(tempfile.gettempdir())
        / f"steno_person_sample_{os.getpid()}_{time.time_ns()}.wav"
    )
    try:
        ok = extract_speaker_sample_audio(
            sample["recording_path"],
            sample["channel"],
            sample["pooled_segments"],
            output_path,
        )
        if not ok:
            print(json.dumps({"success": False, "error": "voice sample unavailable"}))
            return
        audio_bytes = output_path.read_bytes()
        print(json.dumps({
            "success": True,
            "audio_base64": base64.b64encode(audio_bytes).decode("ascii"),
        }))
    except (OSError, ValueError):
        print(json.dumps({"success": False, "error": "voice sample unavailable"}))
    finally:
        output_path.unlink(missing_ok=True)


@cli.command(name='create-person-profile')
@click.argument('display_name')
def create_person_profile(display_name):
    """Create a new, empty named person profile."""
    from src.config import get_config
    config = get_config()
    if not config.begin_transaction():
        print(json.dumps({
            "success": False,
            "error": "Could not lock the person profile store.",
        }))
        sys.exit(1)
    try:
        profile = config.create_person_profile(display_name)
    except ValueError as e:
        config.rollback_transaction()
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)
    if not config.commit_transaction():
        print(json.dumps({
            "success": False,
            "error": "Could not save the person profile.",
        }))
        sys.exit(1)
    print(json.dumps({"success": True, "person_id": profile["person_id"], "display_name": profile["display_name"]}))


def _refresh_participants_for_person(config, output_dir, person) -> None:
    """Recompute+rewrite the Participants list in every meeting summary
    `person` has a confirmed prototype in -- called after a rename (so a
    typo fix doesn't leave a stale old name behind) or a delete (the
    person naturally drops out since get_person_profiles() no longer
    includes them). `person` must be captured BEFORE the rename/delete
    (its prototypes are the only record of which meetings it touched)."""
    from src.speaker_suggestions import confirmed_participant_names

    if not person:
        return
    meeting_ids = sorted({
        p.get("meeting_id") for p in (person.get("prototypes") or []) if p.get("meeting_id")
    })
    if not meeting_ids:
        return
    profiles = config.get_person_profiles()
    for meeting_id in meeting_ids:
        _update_summary_participants(output_dir, meeting_id, confirmed_participant_names(meeting_id, profiles))


@cli.command(name='rename-person-profile')
@click.argument('person_id')
@click.argument('display_name')
def rename_person_profile(person_id, display_name):
    """Rename an existing person profile, and refresh the Participants
    list in every meeting summary this person was confirmed in."""
    from src.config import get_config, get_data_dirs
    config = get_config()
    person_before = config.get_person_profile(person_id)
    try:
        ok = config.rename_person_profile(person_id, display_name)
    except ValueError as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)
    if ok:
        _refresh_participants_for_person(config, get_data_dirs()["output"], person_before)
    print(json.dumps({"success": ok}))
    if not ok:
        sys.exit(1)


@cli.command(name='delete-person-profile')
@click.argument('person_id')
def delete_person_profile(person_id):
    """Delete a person profile and all its prototypes/hard-negatives, and
    refresh the Participants list in every meeting summary this person was
    confirmed in (they simply no longer appear)."""
    from src.config import get_config, get_data_dirs
    config = get_config()
    person_before = config.get_person_profile(person_id)
    ok = config.delete_person_profile(person_id)
    if ok:
        _refresh_participants_for_person(config, get_data_dirs()["output"], person_before)
    print(json.dumps({"success": ok}))
    if not ok:
        sys.exit(1)


@cli.command(name='confirm-speaker')
@click.argument('meeting_stem')
@click.argument('channel')
@click.argument('diarization_speaker_id')
@click.option('--person-id', default=None, help="Confirm as this existing known person.")
@click.option('--new-person', default=None, help="Confirm as a brand-new person with this display name.")
@click.option('--expected-run-id', default=None, help="Reject the change if diarization was replaced.")
@click.option(
    '--relabel-transcript', is_flag=True, default=False,
    help="Also rewrite this speaker's turns in the meeting's saved transcript with their real name.",
)
def confirm_speaker(
    meeting_stem,
    channel,
    diarization_speaker_id,
    person_id,
    new_person,
    expected_run_id,
    relabel_transcript,
):
    """Confirm one diarized cluster as a real person.

    Creates the person's first SpeakerPrototype (or adds another if they
    already have some) from the cluster's embedding in the
    `{meeting_stem}_speakers.json` sidecar. For every OTHER speaker already
    confirmed in this same meeting+channel, records MUTUAL hard-negative
    evidence between them -- confirming speakers one at a time (as a human
    naturally would) still builds the full hard-negative graph once all of
    a meeting's speakers are confirmed, no batch call needed.

    Exactly one of --person-id/--new-person is required -- two explicit
    modes rather than one fuzzy name-lookup, so a typo can never silently
    create a duplicate person instead of matching an existing one.

    Re-confirming a cluster REASSIGNS it: any previous confirmation of the
    same cluster (same meeting+channel, including merged fragments) is
    removed first -- the stale person loses that positive prototype and the
    hard negatives the wrongful confirm created, and the new prototype is
    recorded as created_from="user_corrected". Re-confirming the same
    person replaces their prototype instead of duplicating it.

    By default does NOT touch the meeting's saved transcript -- this keeps
    the plain CLI/backfill-validation workflow's existing behavior
    unchanged. Pass --relabel-transcript (what the approval UI always
    does) to also rewrite this speaker's turns with their real name, via
    timestamp-overlap matching against the sidecar's stored segments (see
    src.speaker_suggestions.relabel_transcript_speaker) -- never fails the
    confirm itself if the transcript is missing or nothing matches.
    """
    from src.config import get_config, get_data_dirs
    from src.speaker_schema import validate_display_name
    from src.speaker_sidecar_store import SpeakerSidecarStore, StaleDiarizationRun
    from src.speaker_suggestions import (
        clear_cluster_review_state,
        clusters_from_sidecar_channel,
        confirmed_participant_names,
        merge_same_channel_fragments,
        prototype_channel_matches,
        prototype_run_matches,
        record_original_labels,
        relabel_transcript_exact,
        relabel_transcript_speaker,
        relabel_transcript_text_speaker,
        restore_transcript_text_labels,
    )

    if bool(person_id) == bool(new_person):
        print(json.dumps({"success": False, "error": "Specify exactly one of --person-id or --new-person"}))
        sys.exit(1)

    config = get_config()
    if not config.get_identity_matching_enabled():
        print(json.dumps({
            "success": False,
            "error": "Speaker identification is disabled in settings.",
        }))
        sys.exit(1)

    output_dir = get_data_dirs()["output"]
    store = SpeakerSidecarStore(output_dir)
    sidecar_lock = store.lock(meeting_stem)
    try:
        sidecar_lock.acquire()
    except (filelock.Timeout, OSError):
        print(json.dumps({"success": False, "error": "Could not lock the speaker analysis."}))
        sys.exit(1)
    click.get_current_context().call_on_close(sidecar_lock.release)
    sidecar = store.read(meeting_stem)
    if not isinstance(sidecar, dict):
        print(json.dumps({"success": False, "error": f"No speakers sidecar found for {meeting_stem!r}"}))
        sys.exit(1)
    current_run_token = store.run_token(sidecar)
    if expected_run_id is not None and current_run_token != expected_run_id:
        error = StaleDiarizationRun(expected_run_id, current_run_token)
        print(json.dumps({
            "success": False,
            "error": str(error),
            "error_code": error.error_code,
        }))
        sys.exit(1)
    channel_data = (sidecar.get("channels") or {}).get(channel)
    if channel_data is None:
        print(json.dumps({"success": False, "error": f"No {channel!r} channel in sidecar for {meeting_stem!r}"}))
        sys.exit(1)

    # Read once from the loaded sidecar rather than re-reading per call --
    # every prototype and hard negative this command writes below describes
    # a cluster from THIS sidecar, so they all carry the same run id. `None`
    # on a legacy sidecar with no diarization_run block, which every
    # add_speaker_prototype call already treats as "no run to record".
    run_id = (sidecar.get("diarization_run") or {}).get("run_id")

    raw_clusters = clusters_from_sidecar_channel(meeting_stem, channel_data)
    if diarization_speaker_id not in raw_clusters:
        print(json.dumps({
            "success": False,
            "error": f"No cluster {diarization_speaker_id!r} in {channel!r} channel of {meeting_stem!r}",
        }))
        sys.exit(1)

    # Same-recording diarizer fragments of one continuous voice (e.g. one
    # real speaker split into multiple IDs over a long call) collapse into
    # one entry here first, so confirming ANY of the fragment ids produces
    # the same high-quality, duration-weighted-combined prototype -- see
    # the plan doc's Phase 3.6.
    clusters, id_resolution = merge_same_channel_fragments(raw_clusters)
    resolved_id = id_resolution[diarization_speaker_id]

    # Refused HERE rather than only hidden in the panel, because this is
    # the point where the damage would become permanent and unattributable:
    # a confirm turns the cluster's embedding into a stored SpeakerPrototype
    # and, for every other person confirmed in this channel, into mutual
    # hard-negative evidence. A blended two-voice centroid enrolled as one
    # person degrades every future suggestion scored against that profile,
    # in meetings that have nothing to do with this one, with nothing in
    # the result pointing back at the cause. The panel's hiding is a
    # convenience; this is the guarantee.
    if clusters[resolved_id][1].contains_multiple_speakers:
        print(json.dumps({
            "success": False,
            "error": (
                f"Cluster {diarization_speaker_id!r} is marked as containing more than "
                "one person, so it cannot be confirmed as a single person. Clear the "
                "marking first if that was wrong."
            ),
        }))
        sys.exit(1)

    embedding, context = clusters[resolved_id]
    fragment_ids = {resolved_id, *context.merged_from}
    channel_recording_type = channel_data.get("recording_type")
    prepared_transcript_path = None
    prepared_transcript_body = None
    prepared_turn_manifest = None
    prepared_relabel_target_ids = None
    prepared_summary_sync_marker = None
    summary_sync_outcome = None

    if not config.begin_transaction():
        print(json.dumps({
            "success": False,
            "error": "Could not lock the person profile store.",
        }))
        sys.exit(1)
    target_ids = {(channel, sid) for sid in fragment_ids}
    try:
        profiles = config.get_person_profiles()
        # Every confirmed profile from this meeting can participate in the
        # evidence and Participants updates below. Do not let a persisted
        # reserved/self lookalike become biometric or display evidence just
        # because it is adjacent to, rather than selected by, this confirm.
        for existing_profile in profiles:
            if any(
                prototype.get("meeting_id") == meeting_stem
                for prototype in (existing_profile.get("prototypes") or [])
            ):
                validate_display_name(existing_profile.get("display_name"))
        if new_person:
            normalized_new_person = validate_display_name(new_person)
            retry_person = (
                _pending_new_person_confirmation_retry(
                    profiles,
                    sidecar,
                    meeting_stem,
                    channel,
                    resolved_id,
                    fragment_ids,
                    run_id,
                    normalized_new_person,
                )
                if relabel_transcript
                else None
            )
            selected_person = None
            intended_display_name = normalized_new_person
        else:
            retry_person = None
            selected_person = config.get_person_profile(person_id)
            if selected_person is None:
                config.rollback_transaction()
                print(json.dumps({
                    "success": False,
                    "error": f"No person profile with id {person_id!r}",
                }))
                sys.exit(1)
            intended_display_name = validate_display_name(
                selected_person.get("display_name"),
            )
            if selected_person.get("display_name") != intended_display_name:
                # Keep the durable profile and every operation artefact on
                # the same canonical spelling. Without this, the pending
                # marker hashes the validated value while transcript writes
                # use the raw persisted spelling, making an otherwise exact
                # retry look like a foreign operation.
                if not config.rename_person_profile(person_id, intended_display_name):
                    config.rollback_transaction()
                    print(json.dumps({
                        "success": False,
                        "error": "Could not normalize the person profile.",
                    }))
                    sys.exit(1)
                selected_person = config.get_person_profile(person_id)
                if selected_person is None:
                    config.rollback_transaction()
                    print(json.dumps({
                        "success": False,
                        "error": f"No person profile with id {person_id!r}",
                    }))
                    sys.exit(1)
    except ValueError as error:
        config.rollback_transaction()
        print(json.dumps({"success": False, "error": str(error)}))
        sys.exit(1)

    pending_transcript_path = (
        get_data_dirs()["transcripts"] / f"{meeting_stem}_transcript.txt"
    )
    if not _reconcile_pending_summary_transcript_sync(
        output_dir,
        meeting_stem,
        pending_transcript_path,
        target_ids,
        intended_display_name,
        allow_operation_retry=relabel_transcript,
    ):
        config.rollback_transaction()
        print(json.dumps({
            "success": False,
            "error": "Could not safely reconcile a pending transcript update.",
        }))
        sys.exit(1)

    if new_person:
        try:
            person = retry_person
            if person is None:
                person = config.create_person_profile(normalized_new_person)
        except ValueError as e:
            config.rollback_transaction()
            print(json.dumps({"success": False, "error": str(e)}))
            sys.exit(1)
    else:
        person = selected_person

    if relabel_transcript:
        prepared_transcript_path = (
            get_data_dirs()["transcripts"] / f"{meeting_stem}_transcript.txt"
        )
        prepared_transcript_body, transcript_read_failed = _read_saved_transcript_body(
            prepared_transcript_path
        )
        if transcript_read_failed:
            config.rollback_transaction()
            print(json.dumps({
                "success": False,
                "error": "Could not read the transcript. Retry the confirmation.",
            }))
            sys.exit(1)
        prepared_turn_manifest = sidecar.get("transcript_lines")
        if prepared_transcript_body is not None:
            if prepared_turn_manifest:
                expected_transcript_body, _ = restore_transcript_text_labels(
                    prepared_transcript_body,
                    prepared_turn_manifest,
                    target_ids,
                    replacement_label=person["display_name"],
                )
            else:
                raw_clusters_by_id = channel_data.get("clusters") or {}
                pooled_segments = [
                    segment
                    for fragment_id in [resolved_id, *context.merged_from]
                    for segment in (
                        raw_clusters_by_id.get(fragment_id, {}).get("segments") or []
                    )
                ]
                expected_transcript_body, _ = relabel_transcript_text_speaker(
                    prepared_transcript_body,
                    pooled_segments,
                    person["display_name"],
                )
            summary_sync_ready, prepared_summary_sync_marker = (
                _prepare_summary_transcript_sync(
                    output_dir,
                    meeting_stem,
                    prepared_transcript_body,
                    expected_transcript_body,
                    target_ids,
                    person["display_name"],
                    whole_copy_retry=not bool(prepared_turn_manifest),
                )
            )
            if not summary_sync_ready:
                config.rollback_transaction()
                print(json.dumps({
                    "success": False,
                    "error": "Could not prepare the transcript update. Retry the confirmation.",
                }))
                sys.exit(1)

        if prepared_turn_manifest:
            # Only persist reversible transcript provenance after the pending
            # marker is durable. A marker failure must leave the sidecar,
            # profile, transcript, summary and Participants state unchanged.
            try:
                record_original_labels(
                    output_dir,
                    meeting_stem,
                    prepared_transcript_path,
                    target_ids,
                    lock_held=True,
                )
            except OSError as error:
                config.rollback_transaction()
                logger.warning(
                    "Could not record transcript provenance for %s: %s",
                    meeting_stem,
                    error,
                )
                print(json.dumps({
                    "success": False,
                    "error": "Could not prepare the transcript update. Retry the confirmation.",
                }))
                sys.exit(1)
            refreshed_sidecar = store.read(meeting_stem)
            if isinstance(refreshed_sidecar, dict):
                sidecar = refreshed_sidecar
                prepared_turn_manifest = (
                    sidecar.get("transcript_lines") or prepared_turn_manifest
                )
        prepared_relabel_target_ids = target_ids

    # Reassignment: if this exact cluster (or one of its merged fragments)
    # was already confirmed as someone, this confirm supersedes that -- the
    # review UI's "Change" flow is literally a re-confirm with a different
    # person. Remove the stale positive prototype(s); for a DIFFERENT
    # person, also remove the hard negatives that wrongful confirmation
    # created (theirs from this meeting+channel, and every profile's
    # negatives citing this cluster), since they were only recorded because
    # that person was believed present here. The mutual-negative loop below
    # rebuilds correct negatives against the people still confirmed in this
    # channel. A same-person re-confirm just replaces the prototype instead
    # of appending a duplicate.
    #
    # Every removal here is scoped to THIS sidecar's run, because the cluster
    # ids only identify a voice within one diarization run -- a re-diarization
    # renumbers from SPEAKER_0 with no memory of who held that id, so
    # unscoped these removals would treat a stranger's confirmation as this
    # cluster's previous owner and delete it.
    #
    # The cost is more than a stale positive prototype left standing: a
    # confirmation made against a superseded run can no longer be corrected
    # by re-confirming that id, which freezes the hard negatives it minted
    # too. The mutual-negative loop further down records each confirmed
    # cluster as negative evidence against the other people confirmed in this
    # channel, so a confirm that got the owner wrong leaves somebody holding
    # their OWN voice as a reason to refuse a future match -- and that entry
    # now outlives every later confirm instead of being rebuilt away by the
    # idempotency removals below. Clearing it takes `repair-speaker-profiles`,
    # which drops entries by prototype_id and is not run-scoped.
    reassigned_from = []
    for existing_person in config.get_person_profiles():
        removed = config.remove_speaker_evidence(
            existing_person["person_id"], meeting_id=meeting_stem,
            channel=channel, channel_recording_type=channel_recording_type,
            sids=fragment_ids, diarization_run_id=run_id,
        )
        if not removed or existing_person["person_id"] == person["person_id"]:
            continue
        reassigned_from.append(existing_person["display_name"])
        # Their negatives here rest on them having been present in this
        # channel at all, not on this one cluster -- so drop them only once
        # they own NO cluster here any more. Under many-to-one one person
        # legitimately owns several clusters of a meeting; taking one away
        # used to strip the negatives the clusters they KEEP still justify,
        # and the rebuild below only restores negatives for the person being
        # confirmed now, so that evidence was simply lost.
        #
        # Run-scoped like the removal it guards, and it has to be: a
        # leftover prototype from a superseded run would otherwise read as
        # "still owns a cluster here" and suppress the cleanup for good,
        # since nothing ever deletes that prototype. "Present" here means
        # present in the meeting as it is diarized NOW, which is the only
        # sense in which the negatives below are still justified.
        still_present = any(
            p.get("meeting_id") == meeting_stem
            and prototype_channel_matches(p, channel, channel_recording_type)
            and prototype_run_matches(p, run_id)
            for p in (config.get_person_profile(existing_person["person_id"]) or {}).get(
                "prototypes",
            ) or []
        )
        if not still_present:
            config.remove_speaker_evidence(
                existing_person["person_id"], meeting_id=meeting_stem,
                channel=channel, channel_recording_type=channel_recording_type,
                negative=True, diarization_run_id=run_id,
            )
        for other in config.get_person_profiles():
            if other["person_id"] == existing_person["person_id"]:
                continue
            config.remove_speaker_evidence(
                other["person_id"], meeting_id=meeting_stem,
                channel=channel, channel_recording_type=channel_recording_type,
                sids=fragment_ids, negative=True, diarization_run_id=run_id,
            )

    prototype = config.add_speaker_prototype(
        person["person_id"], embedding,
        recording_type=context.recording_type, meeting_id=meeting_stem,
        diarization_speaker_id=resolved_id,
        speech_duration_seconds=context.speech_duration_seconds,
        segment_count=context.segment_count,
        created_from="user_corrected" if reassigned_from else "user_confirmed",
        channel=channel, diarization_run_id=run_id,
    )

    # Mutual hard negatives against any OTHER speaker already confirmed in
    # this same meeting+channel -- scoped to this channel only (not
    # cross-channel): a hybrid meeting's mic and system speakers aren't
    # necessarily confirmed-different (e.g. echo/feedback bleed), so only
    # within-channel confirmations are trustworthy negative evidence.
    # prototype_channel_matches is what actually enforces the channel scope:
    # a (meeting_id, diarization_speaker_id) pair alone is ambiguous because
    # both channels number clusters from SPEAKER_0 independently, and
    # matching without it recorded hard negatives built from the wrong
    # channel's clusters whenever the ids happened to collide.
    # A cluster marked as mixed is excluded as a SOURCE of negative evidence
    # too, not just as a name. "Speaker B is not the person in cluster A" is
    # only true if cluster A is one person; when A is a blend of two voices,
    # the negative is recorded against a voice nobody has, and it suppresses
    # real matches for B in unrelated meetings. Reachable in practice:
    # confirm A, later discover A is mixed and mark it, then confirm B --
    # without this filter B inherits A's blended embedding as a hard
    # negative. (Marking A also strips A's own prototype; see
    # mark-speaker-cluster.)
    other_sids = [
        sid for sid in clusters
        if sid != resolved_id and not clusters[sid][1].contains_multiple_speakers
    ]
    # Rebuild rather than append. Confirming the same cluster as the same
    # person again -- the review UI's Approve on an already-confirmed row, or
    # simply redoing an assignment -- used to run the loop below a second
    # time and stack a duplicate of every negative in both directions, once
    # more on each repeat. Dropping the evidence this cluster produced first
    # makes the whole step idempotent: the loop then writes exactly the set
    # the current assignments justify.
    for existing_person in config.get_person_profiles():
        config.remove_speaker_evidence(
            existing_person["person_id"], meeting_id=meeting_stem,
            channel=channel, channel_recording_type=channel_recording_type,
            sids=fragment_ids, negative=True, diarization_run_id=run_id,
        )
    config.remove_speaker_evidence(
        person["person_id"], meeting_id=meeting_stem,
        channel=channel, channel_recording_type=channel_recording_type,
        negative=True, diarization_run_id=run_id,
    )

    hard_negatives_added = []
    for other_person in config.get_person_profiles():
        if other_person["person_id"] == person["person_id"]:
            continue
        # EVERY cluster that person owns here, not just the first one. One
        # person legitimately owns several clusters of a meeting -- the
        # diarizer splits a voice, and the reviewer assigns both halves to
        # them. Matching only the first prototype left the second cluster
        # with no negative evidence at all, so a later meeting could still
        # match this speaker to it.
        #
        # Run-scoped, because this selects a prototype by meeting+sid+channel
        # and then mints a negative from the CURRENT run's embedding for that
        # id. Unscoped, a prototype confirmed against a superseded run would
        # produce a negative about a voice that person was never confirmed
        # next to -- permanent suppression evidence built from a coincidence
        # of cluster numbering, in both directions, and it would keep firing
        # for as long as the meeting exists since the superseded prototype is
        # deliberately never deleted.
        matches = [
            p for p in (other_person.get("prototypes") or [])
            if p.get("meeting_id") == meeting_stem
            and p.get("diarization_speaker_id") in other_sids
            and prototype_channel_matches(p, channel, channel_recording_type)
            and prototype_run_matches(p, run_id)
        ]
        if not matches:
            continue
        # One negative per THEIR cluster, in this direction only: "the person
        # I am confirming is none of those clusters".
        for match in matches:
            other_sid = match["diarization_speaker_id"]
            other_embedding, other_context = clusters[other_sid]
            config.add_speaker_prototype(
                person["person_id"], other_embedding,
                recording_type=other_context.recording_type, meeting_id=meeting_stem,
                diarization_speaker_id=other_sid,
                speech_duration_seconds=other_context.speech_duration_seconds,
                segment_count=other_context.segment_count,
                created_from="user_confirmed", negative=True,
                channel=channel, diarization_run_id=run_id,
            )
        # And exactly ONE the other way: THIS cluster is a single piece of
        # evidence about them, however many clusters they own. Adding it per
        # match duplicated it, and every copy is another reason the matcher
        # refuses a real match for them later.
        config.add_speaker_prototype(
            other_person["person_id"], embedding,
            recording_type=context.recording_type, meeting_id=meeting_stem,
            diarization_speaker_id=resolved_id,
            speech_duration_seconds=context.speech_duration_seconds,
            segment_count=context.segment_count,
            created_from="user_confirmed", negative=True,
            channel=channel, diarization_run_id=run_id,
        )
        hard_negatives_added.append(other_person["display_name"])

    if not config.commit_transaction():
        print(json.dumps({
            "success": False,
            "error": "Could not save the speaker profile.",
        }))
        sys.exit(1)

    relabeled_lines = 0
    if relabel_transcript:
        transcript_path = prepared_transcript_path or (
            get_data_dirs()["transcripts"] / f"{meeting_stem}_transcript.txt"
        )
        previous_transcript_body = (
            prepared_transcript_body
            if prepared_transcript_path is not None
            else _saved_transcript_body(transcript_path)
        )
        turn_manifest = prepared_turn_manifest or sidecar.get("transcript_lines")
        retry_relabel_target_ids = prepared_relabel_target_ids
        summary_sync_marker = prepared_summary_sync_marker
        try:
            if turn_manifest:
                # Exact recorded provenance -- immune to the fuzzy-matching
                # cross-channel/same-channel mislabeling below (see
                # relabel_transcript_exact's docstring and the plan doc's
                # Phase 8). Only meetings processed after this manifest
                # existed have one; everything else falls back.
                target_ids = prepared_relabel_target_ids or {
                    (channel, sid) for sid in [resolved_id, *context.merged_from]
                }
                retry_relabel_target_ids = target_ids
                relabeled_lines = relabel_transcript_exact(
                    transcript_path, turn_manifest, target_ids, person["display_name"],
                )
            else:
                raw_clusters_by_id = channel_data.get("clusters") or {}
                pooled_segments = []
                for fragment_id in [resolved_id, *context.merged_from]:
                    pooled_segments.extend(
                        raw_clusters_by_id.get(fragment_id, {}).get("segments") or []
                    )
                relabeled_lines = relabel_transcript_speaker(
                    transcript_path, pooled_segments, person["display_name"]
                )
        except OSError:
            logger.warning("Could not update canonical transcript during speaker confirmation")
            print(json.dumps({
                "success": False,
                "error": "Could not update the transcript. Retry the confirmation.",
            }))
            sys.exit(1)
        if (
            previous_transcript_body is not None
            and (relabeled_lines > 0 or summary_sync_marker is not None)
        ):
            sync_outcome = _update_summary_transcript(
                output_dir,
                meeting_stem,
                transcript_path,
                previous_transcript_body,
                restore_manifest=turn_manifest,
                restore_target_ids=retry_relabel_target_ids,
                retry_relabel_to=person["display_name"],
                sync_marker=summary_sync_marker,
            )
            summary_sync_outcome = sync_outcome

    # Naming the cluster supersedes "a human kept this generic": the row is
    # now decided, and leaving the marking would have the panel report a
    # confirmed row as still parked. Swept across every fragment, because
    # the merged row reads generic when ANY member carries the key.
    clear_cluster_review_state(
        output_dir,
        meeting_stem,
        channel,
        fragment_ids,
        current_run_token,
        lock_held=True,
    )
    review_state_cleared = _cluster_review_state_is_clear(
        store.read(meeting_stem), channel, fragment_ids,
    )

    # Cheap and always-safe (unlike transcript relabeling, no reason to
    # gate this behind a flag) -- keeps the meeting's Participants chip in
    # sync with every confirm, including plain CLI/backfill-validation use.
    participant_names = confirmed_participant_names(meeting_stem, config.get_person_profiles())
    participants_updated = _update_summary_participants(
        output_dir, meeting_stem, participant_names,
    )

    if prepared_summary_sync_marker is not None:
        if not review_state_cleared:
            print(json.dumps({
                "success": False,
                "error": "Could not clear the speaker review state. Retry the confirmation.",
            }))
            sys.exit(1)
        if not participants_updated:
            print(json.dumps({
                "success": False,
                "error": "Could not update summary participants. Retry the confirmation.",
            }))
            sys.exit(1)
        finalization_failure = _finalize_summary_transcript_sync(
            output_dir,
            meeting_stem,
            prepared_summary_sync_marker,
            summary_sync_outcome or "unsafe",
        )
        if finalization_failure is not None:
            errors = {
                "io_error": "Could not update the summary transcript. Retry the confirmation.",
                "unsafe": "Could not safely update the summary transcript. Retry the confirmation.",
                "clear_error": "Could not finalize the pending transcript update. Retry the confirmation.",
            }
            print(json.dumps({
                "success": False,
                "error": errors[finalization_failure],
            }))
            sys.exit(1)

    print(json.dumps({
        "success": True,
        "person_id": person["person_id"],
        "display_name": person["display_name"],
        "prototype_id": prototype["prototype_id"],
        "resolved_diarization_speaker_id": resolved_id,
        "merged_from": context.merged_from,
        "relabeled_lines": relabeled_lines,
        "hard_negatives_added_against": hard_negatives_added,
        "reassigned_from": reassigned_from,
        "participants_updated": participant_names,
    }))


@cli.command(name='speaker-timestamps')
@click.argument('meeting_stem')
@click.argument('channel')
@click.argument('diarization_speaker_id')
def speaker_timestamps(meeting_stem, channel, diarization_speaker_id):
    """Print every timestamp range where a diarized cluster was detected
    speaking -- for manually cross-referencing against your own memory of
    the meeting (or the saved transcript's [MM:SS] markers) before running
    `confirm-speaker`, since a cluster id and a duration total alone don't
    tell you WHO it actually is.
    """
    from src.config import get_data_dirs
    from src.speaker_suggestions import read_speakers_sidecar
    from src.transcriber import _format_timestamp

    output_dir = get_data_dirs()["output"]
    sidecar = read_speakers_sidecar(output_dir, meeting_stem)
    if sidecar is None:
        print(json.dumps({"success": False, "error": f"No speakers sidecar found for {meeting_stem!r}"}))
        sys.exit(1)
    channel_data = (sidecar.get("channels") or {}).get(channel)
    if channel_data is None:
        print(json.dumps({"success": False, "error": f"No {channel!r} channel in sidecar for {meeting_stem!r}"}))
        sys.exit(1)
    cluster = (channel_data.get("clusters") or {}).get(diarization_speaker_id)
    if cluster is None:
        print(json.dumps({
            "success": False,
            "error": f"No cluster {diarization_speaker_id!r} in {channel!r} channel of {meeting_stem!r}",
        }))
        sys.exit(1)

    segments = cluster.get("segments") or []
    print(f"{meeting_stem} [{channel}] {diarization_speaker_id}: "
          f"{cluster.get('speech_duration_seconds', 0):.1f}s total across {len(segments)} turns")
    for seg in segments:
        print(f"  [{_format_timestamp(seg['start'])} - {_format_timestamp(seg['end'])}]")


@cli.command(name='set-cluster-review-state')
@click.argument('meeting_stem')
@click.argument('channel')
@click.argument('diarization_speaker_id')
@click.option(
    '--generic/--clear', 'generic', default=True,
    help="--generic (default) records that a human reviewed this cluster and "
         "chose to leave it unnamed; --clear removes that marking.",
)
@click.option('--expected-run-id', default=None, help="Reject the change if diarization was replaced.")
def set_cluster_review_state_command(
    meeting_stem, channel, diarization_speaker_id, generic, expected_run_id,
):
    """Record how far the review got on one diarized cluster.

    "Keep generic" is the only review outcome that leaves no other trace. A
    confirm writes a prototype, a mixed marking writes its own key, but
    deciding to leave a row alone used to change nothing on disk -- so a
    restart, or merely navigating away and back, re-presented every row the
    reviewer had already dealt with. That is the work the button exists to
    save, undone by the panel unmounting.

    It changes no score and no suggestion: it says the reviewer stopped
    here, not that the voice is unidentifiable. Naming the cluster or
    marking it as holding several people supersedes it, and both clear it.
    """
    from src.config import get_data_dirs
    from src.speaker_sidecar_store import StaleDiarizationRun
    from src.speaker_suggestions import (
        REVIEW_STATE_GENERIC,
        clusters_from_sidecar_channel,
        merge_same_channel_fragments,
        set_cluster_review_state,
    )

    output_dir = get_data_dirs()["output"]
    state = REVIEW_STATE_GENERIC if generic else None
    try:
        sidecar = set_cluster_review_state(
            output_dir,
            meeting_stem,
            channel,
            diarization_speaker_id,
            state,
            expected_run_id,
        )
    except StaleDiarizationRun as error:
        print(json.dumps({
            "success": False,
            "error": str(error),
            "error_code": error.error_code,
        }))
        sys.exit(1)
    if sidecar is None:
        print(json.dumps({
            "success": False,
            "error": f"No cluster {diarization_speaker_id!r} in {channel!r} channel of {meeting_stem!r}",
        }))
        sys.exit(1)

    # The reach, not just the id: the panel shows merged rows, so a caller
    # needs to know which raw clusters the row it just marked covers --
    # same reporting mark-speaker-cluster does, and the same reason.
    channel_data = (sidecar.get("channels") or {}).get(channel) or {}
    resolved_id = diarization_speaker_id
    fragment_ids = [diarization_speaker_id]
    try:
        clusters, id_resolution = merge_same_channel_fragments(
            clusters_from_sidecar_channel(meeting_stem, channel_data)
        )
    except (KeyError, TypeError, ValueError):
        # The mark is already on disk by now; only the merge that computes
        # its reach can still fail, and it does whenever any OTHER cluster
        # in this channel lacks a usable embedding. Report the raw id
        # rather than failing an action that already succeeded.
        # (A structurally wrong channels/clusters map cannot get this far --
        # the write refuses it first; see _freshest_channel.)
        clusters, id_resolution = {}, {}
    resolved_id = id_resolution.get(diarization_speaker_id, diarization_speaker_id)
    if resolved_id in clusters:
        fragment_ids = [resolved_id, *clusters[resolved_id][1].merged_from]

    print(json.dumps({
        "success": True,
        "meeting_id": meeting_stem,
        "channel": channel,
        "diarization_speaker_id": diarization_speaker_id,
        "resolved_diarization_speaker_id": resolved_id,
        "fragment_ids": fragment_ids,
        "review_state": state,
    }))


@cli.command(name='mark-speaker-cluster')
@click.argument('meeting_stem')
@click.argument('channel')
@click.argument('diarization_speaker_id')
@click.option(
    '--multiple/--single', 'multiple', default=True,
    help="--multiple (default) marks the cluster as holding more than one person; "
         "--single clears the marking.",
)
@click.option('--expected-run-id', default=None, help="Reject the change if diarization was replaced.")
def mark_speaker_cluster(
    meeting_stem, channel, diarization_speaker_id, multiple, expected_run_id,
):
    """Record that one diarized cluster holds MORE THAN ONE person -- the
    one fact about a cluster that cannot be measured, only witnessed.

    Diarizers fail in two directions. Splitting one person across several
    clusters is recoverable from the data itself (see
    merge_same_channel_fragments, which does it automatically at distance
    <= 0.10). Merging several people INTO one cluster is not: measured
    against a real three-person call, a cluster contaminated by someone
    briefly talking over the main speaker sat at cosine distance 0.8270
    from the person who contaminated it -- indistinguishable from any two
    unrelated speakers. No threshold finds that, and the per-chunk
    embeddings that might are not in the sidecar's contract. Somebody who
    was in the room is the only instrument that detects it.

    Marking a cluster takes it out of naming and out of voice
    identification entirely: it is withheld from suggestions, refused by
    `confirm-speaker`, and never enrolled as anyone's voice evidence. It
    also raises the meeting's reported `minimum_speaker_count`, since a
    mixed cluster is at least two people -- see that function on why
    nothing consumes that number yet.
    """
    from src.config import get_config, get_data_dirs
    from src.speaker_schema import validate_display_name
    from src.speaker_sidecar_store import SpeakerSidecarStore, StaleDiarizationRun
    from src.speaker_suggestions import (
        clear_cluster_review_state,
        confirmed_participant_names,
        merge_same_channel_fragments,
        clusters_from_sidecar_channel,
        minimum_speaker_count,
        prototype_channel_matches,
        prototype_run_matches,
        restore_transcript_labels,
        restore_transcript_speaker_labels,
        restore_transcript_text_speaker,
        restore_transcript_text_labels,
        set_cluster_multi_speaker,
    )

    output_dir = get_data_dirs()["output"]
    store = SpeakerSidecarStore(output_dir)
    sidecar_lock = store.lock(meeting_stem)
    try:
        sidecar_lock.acquire()
    except (filelock.Timeout, OSError):
        print(json.dumps({"success": False, "error": "Could not lock the speaker analysis."}))
        sys.exit(1)
    click.get_current_context().call_on_close(sidecar_lock.release)
    sidecar = store.read(meeting_stem)
    if not isinstance(sidecar, dict):
        print(json.dumps({
            "success": False,
            "error": "The speaker analysis is missing or invalid.",
        }))
        sys.exit(1)
    current_run_token = store.run_token(sidecar)
    if expected_run_id is not None and current_run_token != expected_run_id:
        error = StaleDiarizationRun(expected_run_id, current_run_token)
        print(json.dumps({
            "success": False,
            "error": str(error),
            "error_code": error.error_code,
        }))
        sys.exit(1)
    channels = sidecar.get("channels")
    channel_data = channels.get(channel) if isinstance(channels, dict) else None
    raw_clusters = channel_data.get("clusters") if isinstance(channel_data, dict) else None
    if not isinstance(raw_clusters, dict) or not isinstance(
        raw_clusters.get(diarization_speaker_id), dict,
    ):
        print(json.dumps({
            "success": False,
            "error": f"No cluster {diarization_speaker_id!r} in {channel!r} channel of {meeting_stem!r}",
        }))
        sys.exit(1)

    # Report the marking's reach, not just the raw id it was written to: a
    # cluster that merge_same_channel_fragments folded into another is
    # reviewed and displayed under its primary's id, so marking any
    # fragment withholds the whole merged cluster. Saying so here keeps
    # the CLI honest about what just happened.
    channel_recording_type = channel_data.get("recording_type")
    # From the rewritten document set_cluster_multi_speaker returned, which
    # carries the existing run forward -- marking a cluster is an annotation
    # of this diarization output, not a new one. `None` on a legacy sidecar.
    run_id = (sidecar.get("diarization_run") or {}).get("run_id")
    try:
        clusters, id_resolution = merge_same_channel_fragments(
            clusters_from_sidecar_channel(meeting_stem, channel_data)
        )
    except (KeyError, TypeError, ValueError):
        # Another malformed cluster can prevent merged-reach computation.
        # The raw target remains safe to withdraw and mark.
        clusters, id_resolution = {}, {}
    resolved_id = id_resolution.get(diarization_speaker_id, diarization_speaker_id)
    fragment_ids = {diarization_speaker_id}
    if resolved_id in clusters:
        fragment_ids = {resolved_id, *clusters[resolved_id][1].merged_from}
    prepared_transcript_path = None
    prepared_transcript_body = None
    prepared_restore_target_ids = None
    prepared_summary_sync_marker = None
    summary_sync_outcome = None
    review_state_cleared = True
    config = get_config()
    legacy_display_names = set()
    try:
        profiles = config.get_person_profiles()
        # A confirmation can update hard-negative evidence and Participants
        # for another confirmed profile in this meeting. Validate all of
        # those profiles before either a mixed mark or a --single clear
        # changes durable state.
        for person in profiles:
            if any(
                prototype.get("meeting_id") == meeting_stem
                for prototype in (person.get("prototypes") or [])
            ):
                validate_display_name(person.get("display_name"))
        for person in profiles:
            if not any(
                prototype.get("meeting_id") == meeting_stem
                and prototype.get("diarization_speaker_id") in fragment_ids
                and prototype_channel_matches(
                    prototype, channel, channel_recording_type,
                )
                and prototype_run_matches(prototype, run_id)
                for prototype in person.get("prototypes") or []
            ):
                continue
            legacy_display_names.add(validate_display_name(person.get("display_name")))
    except ValueError as error:
        print(json.dumps({"success": False, "error": str(error)}))
        sys.exit(1)
    legacy_target_ids = {(channel, fid) for fid in fragment_ids}
    pending_transcript_path = (
        get_data_dirs()["transcripts"] / f"{meeting_stem}_transcript.txt"
    )
    if not _reconcile_pending_summary_transcript_sync(
        output_dir,
        meeting_stem,
        pending_transcript_path,
        legacy_target_ids,
        None,
        # A --single clear is never the recovery operation that wrote a
        # pending marker. It must finalize a proved-complete marker or fail
        # closed, rather than clearing the mixed state underneath it.
        allow_operation_retry=multiple,
    ):
        print(json.dumps({
            "success": False,
            "error": "Could not safely reconcile a pending transcript update.",
        }))
        sys.exit(1)
    sidecar = store.read(meeting_stem)
    if not isinstance(sidecar, dict):
        print(json.dumps({
            "success": False,
            "error": "The speaker analysis is missing or invalid.",
        }))
        sys.exit(1)
    pending_marker = sidecar.get(_PENDING_SUMMARY_TRANSCRIPT_SYNC_KEY)
    if (
        not sidecar.get("transcript_lines")
        and isinstance(pending_marker, dict)
        and pending_marker.get("recovery_mode") == "whole_copy"
        and pending_marker.get("operation_sha256")
        == _summary_sync_operation_hash(legacy_target_ids, None)
    ):
        label_hashes = pending_marker.get("legacy_label_sha256s")
        if not isinstance(label_hashes, list) or not all(
            isinstance(label_hash, str) for label_hash in label_hashes
        ):
            print(json.dumps({
                "success": False,
                "error": "Could not safely recover the speaker marking.",
            }))
            sys.exit(1)
        unresolved_hashes = set(label_hashes)
        try:
            for person in profiles:
                # Legacy markers contain the validated canonical name. Validate before
                # comparing hashes so valid non-canonical Unicode names can reconcile.
                # Do not skip malformed or reserved neighbouring profiles.
                display_name = validate_display_name(person.get("display_name"))
                display_name_hash = hashlib.sha256(
                    display_name.encode("utf-8"),
                ).hexdigest()
                if display_name_hash in unresolved_hashes:
                    legacy_display_names.add(display_name)
                    unresolved_hashes.remove(display_name_hash)
        except ValueError as error:
            print(json.dumps({"success": False, "error": str(error)}))
            sys.exit(1)
        if unresolved_hashes:
            print(json.dumps({
                "success": False,
                "error": "Could not safely recover the speaker marking.",
            }))
            sys.exit(1)
    raw_clusters_by_id = channel_data.get("clusters") or {}
    pooled_segments = [
        segment
        for fragment_id in fragment_ids
        for segment in raw_clusters_by_id.get(fragment_id, {}).get("segments") or []
    ]

    if multiple and fragment_ids:
        prepared_transcript_path = (
            get_data_dirs()["transcripts"] / f"{meeting_stem}_transcript.txt"
        )
        prepared_transcript_body, transcript_read_failed = _read_saved_transcript_body(
            prepared_transcript_path
        )
        if transcript_read_failed:
            print(json.dumps({
                "success": False,
                "error": "Could not read the transcript. Retry the speaker marking.",
            }))
            sys.exit(1)
        prepared_restore_target_ids = {(channel, fid) for fid in fragment_ids}
        if prepared_transcript_body is None:
            _summary_format, embedded_body, summary_read_failed = (
                _summary_transcript_copy(output_dir, meeting_stem)
            )
            if (
                sidecar.get("transcript_lines")
                or sidecar.get(_PENDING_SUMMARY_TRANSCRIPT_SYNC_KEY) is not None
                or summary_read_failed
                or embedded_body is not None
            ):
                print(json.dumps({
                    "success": False,
                    "error": "The transcript is missing. Restore it before marking the speaker.",
                }))
                sys.exit(1)
        else:
            if sidecar.get("transcript_lines"):
                expected_transcript_body, _ = restore_transcript_text_labels(
                    prepared_transcript_body,
                    sidecar.get("transcript_lines") or [],
                    prepared_restore_target_ids,
                )
            else:
                expected_transcript_body, _ = restore_transcript_text_speaker(
                    prepared_transcript_body,
                    pooled_segments,
                    legacy_display_names,
                )
            summary_sync_ready, prepared_summary_sync_marker = (
                _prepare_summary_transcript_sync(
                    output_dir,
                    meeting_stem,
                    prepared_transcript_body,
                    expected_transcript_body,
                    prepared_restore_target_ids,
                    None,
                    whole_copy_retry=not bool(sidecar.get("transcript_lines")),
                    legacy_recovery_labels=(
                        legacy_display_names
                        if not sidecar.get("transcript_lines")
                        else None
                    ),
                )
            )
            if not summary_sync_ready:
                print(json.dumps({
                    "success": False,
                    "error": "Could not prepare the transcript update. Retry the speaker marking.",
                }))
                sys.exit(1)

    # Marking a cluster mixed must UNDO any name already on it, not just
    # stop future ones. Order matters: someone typically confirms a cluster
    # first and only later -- on listening to a second excerpt -- realises
    # two people are in it. Leaving the earlier confirmation standing would
    # keep a blended two-voice embedding enrolled as that person, which is
    # the exact state this marking exists to prevent, and it stays reachable
    # from three other directions: enroll-self-from-person copies any
    # existing prototype into the self voiceprint, confirm-speaker treats a
    # confirmed neighbour as hard-negative evidence, and every future
    # suggestion is scored against the poisoned profile.
    #
    # Also removes the hard negatives that confirmation created -- they were
    # only ever recorded because this cluster was believed to be that
    # person, and a negative derived from a blended voice is wrong in both
    # directions.
    cleared_from = []
    restored_lines = 0
    if multiple and fragment_ids:
        if not config.begin_transaction():
            print(json.dumps({
                "success": False,
                "error": "Could not lock the person profile store.",
            }))
            sys.exit(1)
        # Run-scoped for the same reason the confirm path is: the cluster
        # this marking describes exists only within this run, so an entry
        # from a superseded run shares nothing with it but a reused id.
        for person in config.get_person_profiles():
            removed = config.remove_speaker_evidence(
                person["person_id"], meeting_id=meeting_stem,
                channel=channel, channel_recording_type=channel_recording_type,
                sids=fragment_ids, diarization_run_id=run_id,
            )
            if not removed:
                continue
            cleared_from.append(person["display_name"])
            # Restricted to THIS cluster's ids, same as the loop below. A
            # person's negatives in this meeting are earned one cluster at a
            # time -- "that voice over there is not Person Alpha" is evidence about
            # that other cluster, and marking this one does not touch it.
            # Clearing them all destroyed evidence silently, and the only
            # symptom would have been a worse suggestion months later.
            config.remove_speaker_evidence(
                person["person_id"], meeting_id=meeting_stem,
                channel=channel, channel_recording_type=channel_recording_type,
                sids=fragment_ids, negative=True, diarization_run_id=run_id,
            )
            for other in config.get_person_profiles():
                if other["person_id"] == person["person_id"]:
                    continue
                config.remove_speaker_evidence(
                    other["person_id"], meeting_id=meeting_stem,
                    channel=channel, channel_recording_type=channel_recording_type,
                    sids=fragment_ids, negative=True, diarization_run_id=run_id,
                )
        if not config.commit_transaction():
            print(json.dumps({
                "success": False,
                "error": "Could not update the speaker profiles.",
            }))
            sys.exit(1)

    # Persist the marking only after the profile cleanup is durable. If the
    # config write fails, leaving the cluster unmarked is recoverable by a
    # retry; leaving a poisoned biometric prototype active is not.
    try:
        sidecar = set_cluster_multi_speaker(
            output_dir,
            meeting_stem,
            channel,
            diarization_speaker_id,
            multiple,
            current_run_token,
            lock_held=True,
        )
    except (OSError, StaleDiarizationRun) as error:
        if isinstance(error, StaleDiarizationRun):
            print(json.dumps({
                "success": False,
                "error": str(error),
                "error_code": error.error_code,
            }))
            sys.exit(1)
        sidecar = None
    if sidecar is None:
        print(json.dumps({
            "success": False,
            "error": "Could not save the speaker marking.",
            "cleared_confirmation_from": cleared_from,
        }))
        sys.exit(1)

    if multiple and fragment_ids:
        # "A human kept this generic" is superseded by "a human says it is
        # several people". Clear it only after the stronger marking is safe.
        clear_cluster_review_state(
            output_dir,
            meeting_stem,
            channel,
            fragment_ids,
            current_run_token,
            lock_held=True,
        )
        review_state_cleared = _cluster_review_state_is_clear(
            store.read(meeting_stem), channel, fragment_ids,
        )
        # Derive the readable artefacts from durable state on every attempt.
        # A previous attempt can commit profile cleanup and then fail its
        # sidecar write. Retrying then has no newly-cleared person to report,
        # but it must still repair the transcript and Participants section.
        transcript_path = prepared_transcript_path or (
            get_data_dirs()["transcripts"] / f"{meeting_stem}_transcript.txt"
        )
        previous_transcript_body = (
            prepared_transcript_body
            if prepared_transcript_path is not None
            else _saved_transcript_body(transcript_path)
        )
        restore_target_ids = prepared_restore_target_ids or {
            (channel, fid) for fid in fragment_ids
        }
        summary_sync_marker = prepared_summary_sync_marker
        try:
            if sidecar.get("transcript_lines"):
                restored_lines = restore_transcript_labels(
                    transcript_path,
                    sidecar.get("transcript_lines") or [],
                    restore_target_ids,
                )
            else:
                restored_lines = restore_transcript_speaker_labels(
                    transcript_path,
                    pooled_segments,
                    legacy_display_names,
                )
        except OSError:
            logger.warning("Could not update canonical transcript during speaker marking")
            print(json.dumps({
                "success": False,
                "error": "Could not update the transcript. Retry the speaker marking.",
                "cleared_confirmation_from": cleared_from,
            }))
            sys.exit(1)
        if (
            previous_transcript_body is not None
            and (restored_lines > 0 or summary_sync_marker is not None)
        ):
            sync_outcome = _update_summary_transcript(
                output_dir,
                meeting_stem,
                transcript_path,
                previous_transcript_body,
                restore_manifest=sidecar.get("transcript_lines") or [],
                restore_target_ids=restore_target_ids,
                sync_marker=summary_sync_marker,
            )
            summary_sync_outcome = sync_outcome
        participants_updated = _update_summary_participants(
            output_dir, meeting_stem,
            confirmed_participant_names(meeting_stem, config.get_person_profiles()),
        )
        if prepared_summary_sync_marker is not None:
            if not review_state_cleared:
                print(json.dumps({
                    "success": False,
                    "error": "Could not clear the speaker review state. Retry the speaker marking.",
                    "cleared_confirmation_from": cleared_from,
                }))
                sys.exit(1)
            if not participants_updated:
                print(json.dumps({
                    "success": False,
                    "error": "Could not update summary participants. Retry the speaker marking.",
                    "cleared_confirmation_from": cleared_from,
                }))
                sys.exit(1)
            finalization_failure = _finalize_summary_transcript_sync(
                output_dir,
                meeting_stem,
                prepared_summary_sync_marker,
                summary_sync_outcome or "unsafe",
            )
            if finalization_failure is not None:
                errors = {
                    "io_error": "Could not update the summary transcript. Retry the speaker marking.",
                    "unsafe": "Could not safely update the summary transcript. Retry the speaker marking.",
                    "clear_error": "Could not finalize the pending transcript update. Retry the speaker marking.",
                }
                print(json.dumps({
                    "success": False,
                    "error": errors[finalization_failure],
                    "cleared_confirmation_from": cleared_from,
                }))
                sys.exit(1)

    print(json.dumps({
        "success": True,
        "meeting_id": meeting_stem,
        "channel": channel,
        "diarization_speaker_id": diarization_speaker_id,
        "resolved_diarization_speaker_id": resolved_id,
        "contains_multiple_speakers": multiple,
        # Names whose confirmation of THIS cluster was withdrawn by the
        # marking, so a caller can say so rather than letting a person
        # quietly disappear from the meeting.
        "cleared_confirmation_from": cleared_from,
        # How many transcript lines stopped carrying the withdrawn name.
        # Reported rather than assumed: a manifest that no longer describes
        # the transcript is refused outright (see restore_transcript_labels),
        # and then the name IS still in the file -- a caller that says
        # "removed" regardless would be lying about the artefact.
        "transcript_lines_restored": restored_lines,
        "minimum_speaker_count": minimum_speaker_count(sidecar.get("channels") or {}),
    }))


@cli.command(name='speaker-naming-status')
@click.argument('meeting_stem')
def speaker_naming_status(meeting_stem):
    """How many of this meeting's speaker clusters still have no name.

    Deliberately cheap and side-effect free -- no profile scoring, no
    transcript reads, no ffmpeg -- because it is called to decide whether
    to show one sentence in a delete confirmation, on a path where a slow
    or failing check must never stand between a user and deleting their
    own recording.

    Why it exists: a CONFIRMED person survives deleting the meeting (their
    prototype lives in config.json's person_profiles, bound to no meeting
    -- verified against a real library, where 5 of 19 working prototypes
    came from meetings deleted long ago). An UNNAMED cluster does not
    survive it, and cannot be recovered afterwards by any means: naming a
    voice requires hearing it, hearing it requires the source audio, and
    the delete takes the audio. So the last moment at which an unnamed
    cluster can still be named is just before the delete -- which is
    exactly when nobody is thinking about it.

    Reports `success: true` with zero counts for a meeting that has no
    sidecar at all (not diarized, or diarized before sidecars existed):
    nothing is at risk there, and a caller deciding whether to show a
    warning wants "nothing to warn about", not an error to handle.
    """
    from src.config import get_config, get_data_dirs
    from src.speaker_suggestions import (
        MULTI_SPEAKER_KEY,
        merge_same_channel_fragments,
        clusters_from_sidecar_channel,
        prototype_channel_matches,
        prototype_run_matches,
        read_speakers_sidecar,
    )

    config = get_config()
    if not config.get_identity_matching_enabled():
        print(json.dumps({
            "success": True, "meeting_id": meeting_stem, "has_sidecar": False,
            "total_clusters": 0, "named_clusters": 0, "unnamed_clusters": 0,
        }))
        return

    dirs = get_data_dirs()
    sidecar = read_speakers_sidecar(dirs["output"], meeting_stem)
    if sidecar is None:
        print(json.dumps({
            "success": True, "meeting_id": meeting_stem, "has_sidecar": False,
            "total_clusters": 0, "named_clusters": 0, "unnamed_clusters": 0,
        }))
        return

    # A name from a superseded diarization run does not name anything here:
    # the run this sidecar describes renumbered its clusters, so that
    # prototype's id now belongs to whichever voice inherited it. Counting
    # it as named is the one error direction that costs data -- it hides an
    # unnamed cluster from the delete warning, and an unnamed cluster cannot
    # be named again once the audio is gone.
    run_id = (sidecar.get("diarization_run") or {}).get("run_id")
    profiles = config.get_person_profiles()
    total = 0
    named = 0
    for channel_name, channel_data in (sidecar.get("channels") or {}).items():
        raw_clusters_by_id = channel_data.get("clusters") or {}
        recording_type = channel_data.get("recording_type")
        merged, _ = merge_same_channel_fragments(
            clusters_from_sidecar_channel(meeting_stem, channel_data)
        )
        for sid, (_embedding, context) in merged.items():
            # A cluster marked as mixed is not "waiting to be named" -- it
            # is one a human has already looked at and ruled out, so
            # counting it as unnamed would nag about the one row that can
            # never be resolved.
            if context.contains_multiple_speakers or any(
                raw_clusters_by_id.get(fid, {}).get(MULTI_SPEAKER_KEY)
                for fid in [sid, *context.merged_from]
            ):
                continue
            total += 1
            fragment_ids = [sid, *context.merged_from]
            if any(
                any(
                    p.get("meeting_id") == meeting_stem
                    and p.get("diarization_speaker_id") in fragment_ids
                    and prototype_channel_matches(p, channel_name, recording_type)
                    and prototype_run_matches(p, run_id)
                    for p in (person.get("prototypes") or [])
                )
                for person in profiles
            ):
                named += 1

    print(json.dumps({
        "success": True,
        "meeting_id": meeting_stem,
        "has_sidecar": True,
        "total_clusters": total,
        "named_clusters": named,
        "unnamed_clusters": total - named,
    }))


@cli.command(name='suggest-speakers')
@click.argument('meeting_stem')
def suggest_speakers(meeting_stem):
    """Suggest names for every diarized speaker cluster in one meeting.

    Reads the `{meeting_stem}_speakers.json` sidecar (written by the live
    pipeline or the backfill command — see src.speaker_suggestions) and
    ranks known person profiles as candidates per cluster. NEVER
    auto-assigns a name to the meeting's saved transcript — this only
    prints suggestions for review; applying one is a separate, explicit
    action (not yet wired to a command — the approval UI is the intended
    surface, see the plan doc).
    """
    from src.config import get_config
    from src.speaker_sidecar_store import SpeakerSidecarStore
    from src.speaker_suggestions import (
        SUGGESTION_MIN_AVG_TURN_SECONDS,
        build_transcript_manifest_index,
        clusters_from_sidecar_channel,
        extract_segment_samples,
        merge_same_channel_fragments,
        minimum_speaker_count,
        prototype_channel_matches,
        prototype_run_matches,
        read_speakers_sidecar,
        sample_text_from_samples,
        suggest_speakers_for_meeting,
    )
    from src.config import get_data_dirs
    from src.transcriber import _format_timestamp

    config = get_config()
    if not config.get_identity_matching_enabled():
        print(json.dumps({
            "success": True,
            "schema_version": 1,
            "diarization_run_id": None,
            "meeting_id": meeting_stem,
            "recording_available": False,
            "minimum_speaker_count": 0,
            "channels": {},
        }))
        return

    dirs = get_data_dirs()
    sidecar = read_speakers_sidecar(dirs["output"], meeting_stem)
    if sidecar is None:
        print(json.dumps({
            "success": True,
            "schema_version": 1,
            "diarization_run_id": None,
            "meeting_id": meeting_stem,
            "recording_available": False,
            "minimum_speaker_count": 0,
            "channels": {},
        }))
        return

    # Whether a play button can appear at all -- checked once per meeting,
    # not per cluster, since it's the same source recording either way.
    # Most historical meetings have no source audio left (keep_recordings
    # defaults off) -- the panel needs to know this upfront rather than
    # discovering it only after a failed play click.
    recording_path = _find_recording_file(dirs["recordings"], meeting_stem)
    transcript_path = dirs["transcripts"] / f"{meeting_stem}_transcript.txt"

    # Exact per-line provenance, present only on meetings recorded after the
    # manifest existed. Without it no excerpt TEXT is shown at all: a
    # backfill-produced sidecar re-diarized the audio in its own run, so its
    # segment timestamps were never the ones the saved transcript's [MM:SS]
    # markers came from, and matching text by proximity across the two put a
    # DIFFERENT participant's sentences under the owner's own mic cluster
    # (measured -- see cluster_transcript_lines). The play buttons are
    # unaffected; they cut audio at this run's own segments.
    turn_manifest = sidecar.get("transcript_lines")
    transcript_index = build_transcript_manifest_index(transcript_path, turn_manifest)

    # Which diarization run the clusters below belong to. A prototype
    # confirmed against a DIFFERENT run describes a voice this run may have
    # given to somebody else -- the diarizer numbers from SPEAKER_0 every
    # time with no memory of who held that id -- so it may not speak for
    # any row here. `None` on a legacy sidecar, where the predicate's
    # both-absent rule keeps every existing confirmation current.
    run_id = (sidecar.get("diarization_run") or {}).get("run_id")
    run_token = SpeakerSidecarStore(dirs["output"]).run_token(sidecar)

    profiles = config.get_person_profiles()
    # Merge fragments per channel first, then suggest for ALL channels in
    # one call -- used-person exclusivity is meeting-wide (a person can't
    # be the confirmed suggestion on both mic and system), so suggestion
    # must see every channel's clusters together.
    merged_by_channel = {}
    for channel_name, channel in (sidecar.get("channels") or {}).items():
        raw_clusters = clusters_from_sidecar_channel(meeting_stem, channel)
        # Same-recording diarizer fragments of one voice (see the plan
        # doc's Phase 3.6) collapse before scoring, so they're suggested as
        # one cluster instead of several partial-duration ones.
        merged_by_channel[channel_name], _ = merge_same_channel_fragments(raw_clusters)
    results_by_channel = suggest_speakers_for_meeting(merged_by_channel, profiles)

    channels_out = {}
    # People whose confirmation in this meeting was made against a run that
    # no longer describes anything on screen, keyed by person id so someone
    # who lost several clusters is reported once. Insertion-ordered, so the
    # notice reads in the order the clusters appear.
    stale_assignments = {}
    for channel_name, channel in (sidecar.get("channels") or {}).items():
        clusters = merged_by_channel[channel_name]
        results = results_by_channel[channel_name]
        raw_clusters_by_id = channel.get("clusters") or {}
        recording_type = channel.get("recording_type")
        cluster_out = {}
        for sid, r in results.items():
            context = clusters[sid][1]
            fragment_ids = [sid, *context.merged_from]
            pooled_segments = [
                seg
                for fragment_id in fragment_ids
                for seg in (raw_clusters_by_id.get(fragment_id, {}).get("segments") or [])
            ]
            avg_turn = (
                context.speech_duration_seconds / context.segment_count
                if context.segment_count else 0.0
            )
            target_ids = {(channel_name, fid) for fid in fragment_ids}
            # Built once per cluster: the collapsed row's quote is derived
            # from this same list below, and asking for it separately meant
            # a second transcript parse and manifest check per cluster.
            cluster_samples = extract_segment_samples(
                transcript_path, pooled_segments,
                turn_manifest=turn_manifest, target_ids=target_ids,
                transcript_index=transcript_index,
            )
            # Whether a human has ALREADY confirmed this exact cluster,
            # derived from real persisted state (an existing prototype),
            # not transient UI state -- a suggestion's status/tier can stay
            # "possible" even after a real confirm (SUGGESTION_MIN_CONFIRMED_MEETINGS
            # not yet met), and any client-side "just confirmed" feedback
            # is gone the moment the panel unmounts (e.g. navigating away
            # and back). This survives both.
            #
            # Only evidence from THIS run counts. A prototype confirmed
            # against a superseded run would otherwise show up as a
            # confirmation the user appears to have made themselves, on a
            # row that may be a different person entirely -- and unlike a
            # wrong suggestion, nothing about it invites a second look.
            confirmed_by_user = None
            confirmed_person_id = None
            superseded_owners = []
            for person in profiles:
                owned = [
                    p for p in (person.get("prototypes") or [])
                    if p.get("meeting_id") == meeting_stem
                    and p.get("diarization_speaker_id") in fragment_ids
                    and prototype_channel_matches(p, channel_name, recording_type)
                ]
                if not owned:
                    continue
                if any(prototype_run_matches(p, run_id) for p in owned):
                    if confirmed_by_user is None:
                        confirmed_by_user = person["display_name"]
                        # The id as well as the name: display names are not a
                        # stable identity (a rename can make two profiles read
                        # alike), and the panel uses this to tell which people
                        # already hold a cluster of THIS meeting.
                        confirmed_person_id = person["person_id"]
                else:
                    superseded_owners.append(person)
            # Reported per cluster and only while the cluster is still
            # unclaimed, so the notice this feeds can actually go away.
            # Nothing ever deletes a superseded prototype -- that is the
            # point of the run scoping -- so a notice derived from the
            # prototypes alone would outlive every action the user could
            # take to answer it.
            if confirmed_by_user is None:
                for person in superseded_owners:
                    stale_assignments.setdefault(person["person_id"], person["display_name"])
            cluster_out[sid] = {
                "status": r.status,
                "suggested_person_id": r.suggested_person_id,
                "suggested_name": r.suggested_name,
                "merged_from": context.merged_from,
                "candidates": [
                    {"person_id": c.person_id, "display_name": c.display_name,
                     "distance": round(c.distance, 4), "hard_negative_conflict": c.hard_negative_conflict,
                     "negative_distance": (
                         round(c.negative_distance, 4) if c.negative_distance is not None else None
                     )}
                    for c in r.candidates
                ],
                "reasons": r.reasons,
                # Nothing here identifies WHO a cluster is -- without some
                # anchor into the recording, a human reviewing an
                # "Unidentified speaker" row has no way to go listen and
                # figure out who it actually is. speech_duration_seconds/
                # segment_count give a sense of how substantial this
                # speaker's presence is; first_timestamp (MM:SS, earliest of
                # this cluster's pooled segments) is where in the recording
                # to go listen; sample_text quotes what they actually said
                # at the longest (most trustworthy) segment.
                "speech_duration_seconds": round(context.speech_duration_seconds, 1),
                "segment_count": context.segment_count,
                "first_timestamp": (
                    _format_timestamp(min(seg["start"] for seg in pooled_segments))
                    if pooled_segments else None
                ),
                # Derived from `samples` below rather than recomputed: both
                # come from the same excerpt list by construction, and
                # asking twice meant parsing the transcript and re-checking
                # the manifest a second time for every cluster.
                "sample_text": sample_text_from_samples(cluster_samples),
                # Several excerpts, chronological, each independently
                # playable (see extract_segment_samples / sample_segments --
                # `samples[i]` is what `get-speaker-sample-audio
                # --segment-index i` plays). One excerpt is a single roll of
                # the dice on whether the longest turn happens to contain
                # anything recognizable; several spread across the recording
                # are what let a human actually place a voice -- and hearing
                # two different voices under one cluster is the only way the
                # contamination behind `contains_multiple_speakers` becomes
                # visible at all.
                "samples": cluster_samples,
                # Set by `mark-speaker-cluster`, never derived: no measurable
                # property of a centroid distinguishes one voice from two
                # blended ones (0.8270 to the contaminating speaker in the
                # real case this was built for). True means a human said so,
                # and this cluster is out of naming for good.
                "contains_multiple_speakers": context.contains_multiple_speakers,
                # Set by `set-cluster-review-state`. Echoed so the panel can
                # read a reviewer's "leave this one generic" back out of
                # persisted state instead of component state -- which is
                # what makes it survive a remount and a restart. Changes no
                # score and no status: it is progress, not evidence.
                "review_state": context.review_state,
                # Same signal already used to gate suggestion status (real-
                # data-validated this session against the echo/crosstalk
                # artifact pattern) -- reused here to flag likely-artifact
                # rows so the review panel can hide them by default instead
                # of showing every raw diarizer cluster as equally
                # actionable noise. Never excludes a cluster from the
                # sidecar or from confirm-speaker -- purely a UI hint.
                "is_likely_artifact": avg_turn < SUGGESTION_MIN_AVG_TURN_SECONDS,
                "confirmed_by_user": confirmed_by_user,
                "confirmed_person_id": confirmed_person_id,
            }
        channels_out[channel_name] = cluster_out

    print(json.dumps({
        "success": True,
        "schema_version": 1,
        "diarization_run_id": run_token,
        "meeting_id": meeting_stem,
        "recording_available": recording_path is not None,
        # Clusters plus one extra for each cluster marked as mixed. Worth
        # surfacing because the real ceiling is invisible in the output:
        # Sortformer's four-slot architecture returns a five-person channel
        # as four clusters with nothing indicating anything was dropped.
        # No caller acts on this number today -- see minimum_speaker_count.
        "minimum_speaker_count": minimum_speaker_count(sidecar.get("channels") or {}),
        # Confirmations this meeting's re-diarization orphaned. The panel
        # renders one meeting-level notice from this: the clusters were
        # renumbered, these people's assignments no longer point at anything
        # on screen, and re-confirming them is the only thing that restores
        # the link. Empty is the normal case, including on every legacy
        # library, and their voice evidence is untouched either way -- it
        # keeps scoring candidates in every meeting.
        #
        # Known gap, accepted: someone whose only superseded prototype names
        # a cluster id the new run does not produce at all is never listed,
        # because the collection walks this run's clusters. Their assignment
        # really is orphaned, but no row here can carry them and the notice
        # says "re-confirm them", which they cannot. It only goes unnoticed
        # once every surviving cluster is confirmed -- until then the notice
        # is up anyway for the others.
        "stale_assignments": [
            {"person_id": pid, "display_name": name}
            for pid, name in stale_assignments.items()
        ],
        "channels": channels_out,
    }))


@cli.command(name='get-speaker-sample-audio')
@click.argument('meeting_stem')
@click.argument('channel')
@click.argument('diarization_speaker_id')
@click.option(
    '--segment-index', type=int, default=None,
    help="Play this entry of the cluster's `samples` list (as returned by "
         "suggest-speakers) instead of its longest turn.",
)
@click.option('--expected-run-id', default=None, help="Reject playback if diarization was replaced.")
def get_speaker_sample_audio(
    meeting_stem, channel, diarization_speaker_id, segment_index, expected_run_id,
):
    """Extract a short audio clip of one diarized cluster, for the review
    UI's play button. Picks the cluster's single LONGEST pooled segment
    (primary + merged fragments) to avoid cross-voice contamination --
    mirrors pasrom/meeting-transcriber's SpeakerNamingView.swift and uses
    the exact same time range `suggest-speakers`' `sample_text` quotes, so
    what a human reads matches what they'd hear.

    With `--segment-index i`, plays `samples[i]` from the same cluster's
    `suggest-speakers` output instead -- the two commands derive that list
    from identically-pooled segments via the shared `sample_segments`, so
    the clip always matches the excerpt shown next to it. An out-of-range
    index is an error rather than a silent fall back to the longest turn:
    hearing the wrong excerpt with no indication is how someone concludes
    two different speakers sound the same.

    Always fails gracefully (`{"success": false, "error": ...}`, never a
    non-JSON crash) when there's no source recording left on disk (the
    common case for an older backfilled meeting -- keep_recordings
    defaults off) or ffmpeg extraction otherwise fails -- this is a
    best-effort UI aid, never something that can break the review panel.
    """
    import tempfile

    from src.config import get_data_dirs
    from src.speaker_sidecar_store import SpeakerSidecarStore, StaleDiarizationRun
    from src.speaker_suggestions import (
        clusters_from_sidecar_channel,
        extract_segment_samples,
        extract_speaker_sample_audio,
        merge_same_channel_fragments,
        read_speakers_sidecar,
    )

    dirs = get_data_dirs()
    if expected_run_id is not None:
        try:
            SpeakerSidecarStore(dirs["output"]).assert_current(meeting_stem, expected_run_id)
        except StaleDiarizationRun as error:
            print(json.dumps({
                "success": False,
                "error": str(error),
                "error_code": error.error_code,
            }))
            sys.exit(1)
    sidecar = read_speakers_sidecar(dirs["output"], meeting_stem)
    if sidecar is None:
        print(json.dumps({"success": False, "error": f"No speakers sidecar found for {meeting_stem!r}"}))
        sys.exit(1)
    channel_data = (sidecar.get("channels") or {}).get(channel)
    if channel_data is None:
        print(json.dumps({"success": False, "error": f"No {channel!r} channel in sidecar for {meeting_stem!r}"}))
        sys.exit(1)

    raw_clusters = clusters_from_sidecar_channel(meeting_stem, channel_data)
    if diarization_speaker_id not in raw_clusters:
        print(json.dumps({
            "success": False,
            "error": f"No cluster {diarization_speaker_id!r} in {channel!r} channel of {meeting_stem!r}",
        }))
        sys.exit(1)

    clusters, id_resolution = merge_same_channel_fragments(raw_clusters)
    resolved_id = id_resolution[diarization_speaker_id]
    context = clusters[resolved_id][1]

    recording_path = _find_recording_file(dirs["recordings"], meeting_stem)
    if recording_path is None:
        print(json.dumps({"success": False, "error": "no source audio available"}))
        return

    raw_clusters_by_id = channel_data.get("clusters") or {}
    pooled_segments = [
        seg
        for fragment_id in [resolved_id, *context.merged_from]
        for seg in (raw_clusters_by_id.get(fragment_id, {}).get("segments") or [])
    ]

    # Resolve the index against the SAME list suggest-speakers rendered, so
    # the clip and the text beside it are the same moment. Built here rather
    # than inside the extractor because the list depends on the sidecar's
    # turn manifest, which only this command has loaded.
    target = None
    if segment_index is not None:
        samples = extract_segment_samples(
            dirs["transcripts"] / f"{meeting_stem}_transcript.txt",
            pooled_segments,
            turn_manifest=sidecar.get("transcript_lines"),
            target_ids={(channel, fid) for fid in [resolved_id, *context.merged_from]},
        )
        if not 0 <= segment_index < len(samples):
            print(json.dumps({
                "success": False,
                "error": f"No sample {segment_index} for {diarization_speaker_id!r}",
            }))
            return
        target = {"start": samples[segment_index]["start"], "end": samples[segment_index]["end"]}

    with tempfile.NamedTemporaryFile(
        prefix="steno-sample-",
        suffix=".wav",
        delete=False,
    ) as temp_audio:
        output_path = Path(temp_audio.name)
    try:
        ok = extract_speaker_sample_audio(
            recording_path, channel, pooled_segments, output_path,
            segment_index=target,
        )
        if not ok:
            print(json.dumps({"success": False, "error": "could not extract audio sample"}))
            return

        # Return the clip's bytes inline (base64), not a filesystem path: the
        # renderer's strict CSP (media-src 'self' blob:) has no file: allowance,
        # so a raw path could never actually play in the packaged app.
        import base64
        audio_bytes = output_path.read_bytes()
        print(json.dumps({
            "success": True,
            "audio_base64": base64.b64encode(audio_bytes).decode("ascii"),
        }))
    finally:
        output_path.unlink(missing_ok=True)


def _find_recording_file(recordings_dir, stem, extension=None):
    """Locate a meeting's source recording.

    `extension` (e.g. "webm"), if given, is the ONLY format considered --
    no auto-detection, no fallback to any other format present for that
    stem. Without it: the capture pipeline saves whatever format the
    source produced (`.webm` is the dominant one in real libraries, plus
    `.wav`/`.m4a`), so this prefers an exact `.wav` if one exists
    (already-decoded PCM), otherwise takes whatever's there -- ffmpeg
    (used throughout _split_stereo_to_channels/the Swift sidecar) decodes
    any container, so the extension doesn't otherwise matter."""
    if extension:
        path = recordings_dir / f"{stem}.{extension.lstrip('.')}"
        return path if path.exists() else None
    wav_path = recordings_dir / f"{stem}.wav"
    if wav_path.exists():
        return wav_path
    # Imported names can contain [ ] * ?, which must not act as a pattern.
    # `<stem>.*` also matches `<stem>.en.webm`, another meeting's recording.
    matches = sorted(
        p for p in recordings_dir.glob(f"{glob.escape(stem)}.*")
        if os.path.normcase(p.stem) == os.path.normcase(stem)
    )
    return matches[0] if matches else None


def _enumerate_meeting_stems(output_dir):
    """Every meeting stem with a saved summary, JSON preferred over MD when
    both exist for the same stem -- same glob+dedupe shape as list_meetings/
    list_failed, without their "also rescan the default location after a
    custom storage_path change" migration handling (out of scope for a
    backfill/testing command)."""
    seen = set()
    stems = []
    for pattern in ("*_summary.json", "*_summary.md"):
        for f in sorted(output_dir.glob(pattern)):
            stem = f.stem.replace("_summary", "")
            if stem not in seen:
                seen.add(stem)
                stems.append(stem)
    return sorted(stems)


_MD_SECTION_HEADER_RE = re.compile(r"^## (.+?)\s*$")
_PENDING_SUMMARY_TRANSCRIPT_SYNC_KEY = "pending_summary_transcript_sync"
_PENDING_SUMMARY_TRANSCRIPT_SYNC_VERSION = 2
_LEGACY_PENDING_SUMMARY_TRANSCRIPT_SYNC_VERSION = 1


def _transcript_body_hash(body: str) -> str:
    """Hash the exact extracted body without persisting its contents."""
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def _summary_transcript_copy(
    output_dir: Path, meeting_stem: str,
) -> tuple[Optional[str], Optional[str], bool]:
    """Return ``(format, body, io_failed)`` using the normal JSON priority."""
    json_path = output_dir / f"{meeting_stem}_summary.json"
    md_path = output_dir / f"{meeting_stem}_summary.md"
    if json_path.exists():
        try:
            data = json.loads(json_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            logger.warning("Could not read %s to prepare transcript sync: %s", json_path, error)
            return "json", None, True
        embedded = data.get("diarised_text")
        return "json", embedded if isinstance(embedded, str) else None, False

    if not md_path.exists():
        return None, None, False
    try:
        original = md_path.read_text(encoding="utf-8")
    except OSError as error:
        logger.warning("Could not read %s to prepare transcript sync: %s", md_path, error)
        return "md", None, True

    lines = original.split("\n")
    i = 0
    while i < len(lines):
        match = _MD_SECTION_HEADER_RE.match(lines[i])
        if not match:
            i += 1
            continue
        body_end = i + 1
        while body_end < len(lines) and not _MD_SECTION_HEADER_RE.match(lines[body_end]):
            body_end += 1
        if match.group(1).strip().lower() == "transcript":
            return "md", "\n".join(lines[i + 1:body_end]).strip(), False
        i = body_end
    return "md", None, False


def _summary_sync_operation_hash(target_ids: set, replacement_label: Optional[str]) -> str:
    payload = {
        "replacement_label_sha256": (
            hashlib.sha256(replacement_label.encode("utf-8")).hexdigest()
            if replacement_label is not None else None
        ),
        "target_ids": sorted([list(target_id) for target_id in target_ids]),
    }
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _pending_new_person_confirmation_retry(
    profiles: list,
    sidecar: dict,
    meeting_stem: str,
    channel: str,
    resolved_id: str,
    fragment_ids: set,
    run_id,
    display_name: str,
) -> Optional[dict]:
    """Resolve only the profile created by this exact interrupted request.

    ``--new-person`` normally rejects every duplicate name. The sole exception
    is a retry whose still-pending marker proves the same name and cluster
    operation, and whose profile has the matching committed prototype. This
    keeps the real CLI request idempotent without turning name collisions into
    a general existing-person lookup.
    """
    marker = sidecar.get(_PENDING_SUMMARY_TRANSCRIPT_SYNC_KEY)
    target_ids = {(channel, fragment_id) for fragment_id in fragment_ids}
    if not (
        isinstance(marker, dict)
        and marker.get("version") in {
            _LEGACY_PENDING_SUMMARY_TRANSCRIPT_SYNC_VERSION,
            _PENDING_SUMMARY_TRANSCRIPT_SYNC_VERSION,
        }
        and marker.get("operation_sha256")
        == _summary_sync_operation_hash(target_ids, display_name)
    ):
        return None
    candidates = [
        profile
        for profile in profiles
        if profile.get("display_name") == display_name
        and any(
            prototype.get("meeting_id") == meeting_stem
            and prototype.get("channel") == channel
            and prototype.get("diarization_speaker_id") == resolved_id
            and prototype.get("diarization_run_id") == run_id
            and prototype.get("created_from") in {"user_confirmed", "user_corrected"}
            for prototype in profile.get("prototypes") or []
        )
    ]
    return candidates[0] if len(candidates) == 1 else None


def _prepare_summary_transcript_sync(
    output_dir: Path,
    meeting_stem: str,
    previous_transcript_body: str,
    expected_transcript_body: str,
    target_ids: set,
    replacement_label: Optional[str],
    *,
    whole_copy_retry: bool = False,
    legacy_recovery_labels: Optional[set] = None,
) -> tuple[bool, Optional[dict]]:
    """Persist exact pre-write provenance for an interrupted operation.

    The marker contains hashes and operation identity only. It is written to
    the already crash-safe speaker sidecar while the caller holds its meeting
    lock, before either transcript artifact changes. The operation identity is
    durable even when the Summary is absent or already divergent, so a failed
    canonical write can still retry the exact committed profile operation.
    Legacy fuzzy marking stores only hashes of withdrawn profile labels, enough
    to recover them after the first attempt has removed their prototypes.
    """
    from src.speaker_sidecar_store import SpeakerSidecarStore, StaleDiarizationRun

    store = SpeakerSidecarStore(output_dir)
    sidecar = store.read(meeting_stem)
    if not isinstance(sidecar, dict):
        return False, None
    operation_hash = _summary_sync_operation_hash(target_ids, replacement_label)
    existing = sidecar.get(_PENDING_SUMMARY_TRANSCRIPT_SYNC_KEY)
    if existing is not None:
        if (
            isinstance(existing, dict)
            and existing.get("version") in {
                _LEGACY_PENDING_SUMMARY_TRANSCRIPT_SYNC_VERSION,
                _PENDING_SUMMARY_TRANSCRIPT_SYNC_VERSION,
            }
            and existing.get("operation_sha256") == operation_hash
        ):
            return True, existing
        # Never replace proof for a transition that has not been reconciled.
        return False, None

    summary_format, embedded_body, io_failed = _summary_transcript_copy(output_dir, meeting_stem)
    if io_failed:
        return False, None

    marker = {
        "version": _PENDING_SUMMARY_TRANSCRIPT_SYNC_VERSION,
        "target_ids": sorted([list(target_id) for target_id in target_ids]),
        "summary_format": summary_format,
        "canonical_before_sha256": _transcript_body_hash(previous_transcript_body),
        "embedded_before_sha256": (
            _transcript_body_hash(embedded_body)
            if isinstance(embedded_body, str) else None
        ),
        "canonical_after_sha256": _transcript_body_hash(expected_transcript_body),
        "operation_sha256": operation_hash,
    }
    if whole_copy_retry:
        marker["recovery_mode"] = "whole_copy"
    if legacy_recovery_labels is not None:
        marker["legacy_label_sha256s"] = sorted(
            hashlib.sha256(label.encode("utf-8")).hexdigest()
            for label in legacy_recovery_labels
        )

    def persist(document):
        document[_PENDING_SUMMARY_TRANSCRIPT_SYNC_KEY] = marker

    try:
        store.mutate_locked(meeting_stem, store.run_token(sidecar), persist)
    except (FileNotFoundError, OSError, StaleDiarizationRun, ValueError) as error:
        logger.warning("Could not persist pending transcript sync for %s: %s", meeting_stem, error)
        return False, None
    return True, marker


def _marker_review_state_is_clear(sidecar: dict, marker: dict) -> bool:
    """Verify every review target recorded by a pending v2 operation."""
    raw_target_ids = marker.get("target_ids")
    if not isinstance(raw_target_ids, list) or not raw_target_ids:
        return False
    targets_by_channel = {}
    for target_id in raw_target_ids:
        if (
            not isinstance(target_id, list)
            or len(target_id) != 2
            or not all(isinstance(value, str) and value for value in target_id)
        ):
            return False
        channel, speaker_id = target_id
        targets_by_channel.setdefault(channel, set()).add(speaker_id)
    return all(
        _cluster_review_state_is_clear(sidecar, channel, speaker_ids)
        for channel, speaker_ids in targets_by_channel.items()
    )


def _reconcile_pending_summary_transcript_sync(
    output_dir: Path,
    meeting_stem: str,
    transcript_path: Path,
    target_ids: set,
    replacement_label: Optional[str],
    *,
    allow_operation_retry: bool = True,
) -> bool:
    """Clear only a proved-complete marker before a different operation.

    A marker is deliberately retained after a summary I/O failure so the
    same operation can safely retry.  It must not, however, turn a later
    confirmation or mixed-speaker marking into a silent partial success.  A
    completed v2 marker records the expected canonical result, so it can be
    removed only when both artifacts exactly have that result.  Anything
    else is either the retry itself or ambiguous and must fail closed before
    callers mutate profiles, sidecar state, or Participants.
    """
    from src.speaker_sidecar_store import SpeakerSidecarStore

    store = SpeakerSidecarStore(output_dir)
    sidecar = store.read(meeting_stem)
    if not isinstance(sidecar, dict):
        return False
    marker = sidecar.get(_PENDING_SUMMARY_TRANSCRIPT_SYNC_KEY)
    if marker is None:
        return True

    operation_hash = _summary_sync_operation_hash(target_ids, replacement_label)
    transcript_body = _saved_transcript_body(transcript_path)
    if transcript_body is None:
        logger.warning("Could not safely reconcile pending transcript sync for %s", meeting_stem)
        return False

    if (
        allow_operation_retry
        and isinstance(marker, dict)
        and marker.get("version") in {
            _LEGACY_PENDING_SUMMARY_TRANSCRIPT_SYNC_VERSION,
            _PENDING_SUMMARY_TRANSCRIPT_SYNC_VERSION,
        }
        and marker.get("operation_sha256") == operation_hash
    ):
        # This is the exact interrupted operation. Its later update path
        # preserves an absent Summary and still verifies the original embedded
        # hash before changing a divergent one.
        return True

    summary_format, embedded_body, io_failed = _summary_transcript_copy(
        output_dir, meeting_stem,
    )
    if io_failed or summary_format is None or embedded_body is None:
        logger.warning("Could not safely reconcile pending transcript sync for %s", meeting_stem)
        return False

    expected_after_hash = (
        marker.get("canonical_after_sha256") if isinstance(marker, dict) else None
    )
    marker_is_complete = (
        isinstance(marker, dict)
        and marker.get("version") == _PENDING_SUMMARY_TRANSCRIPT_SYNC_VERSION
        and marker.get("summary_format") == summary_format
        and isinstance(expected_after_hash, str)
        and _transcript_body_hash(transcript_body) == expected_after_hash
        and _transcript_body_hash(embedded_body) == expected_after_hash
        and _marker_review_state_is_clear(sidecar, marker)
    )
    if marker_is_complete:
        if _clear_summary_transcript_sync(output_dir, meeting_stem, marker):
            return True
        logger.warning("Could not clear completed pending transcript sync for %s", meeting_stem)
        return False

    logger.warning("Pending transcript sync for %s cannot be safely reconciled", meeting_stem)
    return False


def _clear_summary_transcript_sync(
    output_dir: Path, meeting_stem: str, marker: dict,
) -> bool:
    """Remove only the exact marker this operation consumed."""
    from src.speaker_sidecar_store import SpeakerSidecarStore, StaleDiarizationRun

    store = SpeakerSidecarStore(output_dir)
    sidecar = store.read(meeting_stem)
    if not isinstance(sidecar, dict):
        return False
    if sidecar.get(_PENDING_SUMMARY_TRANSCRIPT_SYNC_KEY) != marker:
        return True

    def clear(document):
        if document.get(_PENDING_SUMMARY_TRANSCRIPT_SYNC_KEY) == marker:
            document.pop(_PENDING_SUMMARY_TRANSCRIPT_SYNC_KEY, None)

    try:
        store.mutate_locked(meeting_stem, store.run_token(sidecar), clear)
    except (FileNotFoundError, OSError, StaleDiarizationRun, ValueError) as error:
        logger.warning("Could not clear pending transcript sync for %s: %s", meeting_stem, error)
        return False
    return True


def _cluster_review_state_is_clear(
    sidecar: Optional[dict],
    channel: str,
    diarization_speaker_ids: set,
) -> bool:
    """Verify that every raw cluster in a completed merged-row action is clear."""
    if not isinstance(sidecar, dict):
        return False
    channels = sidecar.get("channels")
    channel_data = channels.get(channel) if isinstance(channels, dict) else None
    clusters = channel_data.get("clusters") if isinstance(channel_data, dict) else None
    if not isinstance(clusters, dict):
        return False
    for speaker_id in diarization_speaker_ids:
        cluster = clusters.get(speaker_id)
        if not isinstance(cluster, dict) or cluster.get("review_state") is not None:
            return False
    return True


def _finalize_summary_transcript_sync(
    output_dir: Path,
    meeting_stem: str,
    marker: dict,
    sync_outcome: str,
) -> Optional[str]:
    """Consume a pending marker only after an unambiguously safe outcome.

    I/O failures and ambiguous provenance remain retryable and visible to the
    caller. Unexpected outcomes fail closed rather than silently discarding
    the only durable evidence that can authorize a later repair.
    """
    safe_outcomes = {"updated", "complete", "diverged", "missing"}
    if sync_outcome not in safe_outcomes:
        if sync_outcome not in {"io_error", "unsafe"}:
            logger.warning(
                "Unexpected summary transcript sync outcome for %s",
                meeting_stem,
            )
        return "io_error" if sync_outcome == "io_error" else "unsafe"
    if not _clear_summary_transcript_sync(output_dir, meeting_stem, marker):
        return "clear_error"
    return None


def _read_saved_transcript_body(transcript_path: Path) -> tuple[Optional[str], bool]:
    """Read the user-facing body from a recorder-written transcript file.

    `_write_transcript_file` prefixes metadata and a line of `=` characters.
    Legacy/imported transcripts can be body-only, so a missing separator is a
    valid fallback rather than an error.
    """
    try:
        content = transcript_path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None, False
    except OSError as e:
        logger.warning(f"Could not read {transcript_path} to update summary transcript: {e}")
        return None, True
    lines = content.split("\n")
    separator = (
        next((i for i, line in enumerate(lines[:12]) if re.fullmatch(r"={20,}\s*", line)), None)
        if lines and lines[0].startswith("Session:")
        else None
    )
    body = "\n".join(lines[separator + 1:]) if separator is not None else content
    return body.strip(), False


def _saved_transcript_body(transcript_path: Path) -> Optional[str]:
    body, _io_failed = _read_saved_transcript_body(transcript_path)
    return body


def _update_summary_transcript(
    output_dir: Path,
    meeting_stem: str,
    transcript_path: Path,
    previous_transcript_body: str,
    restore_manifest: Optional[list] = None,
    restore_target_ids: Optional[set] = None,
    retry_relabel_to: Optional[str] = None,
    sync_marker: Optional[dict] = None,
) -> str:
    """Keep a summary's embedded diarised transcript aligned after naming.

    The separate transcript is the relabel operation's canonical artifact. An
    embedded copy is replaced only when it still exactly matches the canonical
    body from before relabeling. A retry additionally needs the crash-safe hash
    marker written before that first canonical change. Manifest/timestamps alone
    are never authority to overwrite a divergent copy. The return value lets the
    caller retain the marker for I/O failures or ambiguous provenance and clear
    it only after a completed update or a deliberate user-edit no-op.
    """
    transcript_body = _saved_transcript_body(transcript_path)
    if not transcript_body:
        return "io_error"

    expected_operation_hash = None
    if restore_target_ids is not None:
        expected_operation_hash = _summary_sync_operation_hash(
            restore_target_ids, retry_relabel_to,
        )

    def _marker_allows_retry(summary_format: str, embedded_body: str) -> bool:
        return bool(
            isinstance(sync_marker, dict)
            and sync_marker.get("version") in {
                _LEGACY_PENDING_SUMMARY_TRANSCRIPT_SYNC_VERSION,
                _PENDING_SUMMARY_TRANSCRIPT_SYNC_VERSION,
            }
            and sync_marker.get("summary_format") == summary_format
            and sync_marker.get("operation_sha256") == expected_operation_hash
            and sync_marker.get("canonical_before_sha256")
            == sync_marker.get("embedded_before_sha256")
            and sync_marker.get("embedded_before_sha256")
            == _transcript_body_hash(embedded_body)
        )

    def _marker_allows_whole_copy_retry(
        summary_format: str,
        embedded_body: str,
    ) -> bool:
        return bool(
            _marker_allows_retry(summary_format, embedded_body)
            and sync_marker.get("recovery_mode") == "whole_copy"
            and sync_marker.get("canonical_after_sha256")
            == _transcript_body_hash(transcript_body)
        )

    def _repair_embedded_labels(embedded_body: str) -> tuple[str, int]:
        if restore_manifest is None or restore_target_ids is None:
            return embedded_body, 0
        from src.speaker_suggestions import restore_transcript_text_labels

        return restore_transcript_text_labels(
            embedded_body,
            restore_manifest,
            restore_target_ids,
            require_unique_target_timestamps=True,
            replacement_label=retry_relabel_to,
        )

    json_path = output_dir / f"{meeting_stem}_summary.json"
    md_path = output_dir / f"{meeting_stem}_summary.md"

    if json_path.exists():
        try:
            data = json.loads(json_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            logger.warning(f"Could not read {json_path} to update transcript: {e}")
            return "io_error"
        embedded_body = data.get("diarised_text")
        if not isinstance(embedded_body, str):
            return "diverged"
        if embedded_body == transcript_body:
            return "complete"
        if embedded_body == previous_transcript_body:
            replacement_body = transcript_body
            repaired_labels = False
        elif _marker_allows_whole_copy_retry("json", embedded_body):
            replacement_body = transcript_body
            repaired_labels = False
        elif (
            restore_manifest is not None
            and restore_target_ids is not None
            and _marker_allows_retry("json", embedded_body)
        ):
            replacement_body, restored_lines = _repair_embedded_labels(embedded_body)
            if restored_lines == 0:
                return "unsafe"
            repaired_labels = True
        else:
            return "diverged"
        if repaired_labels and replacement_body != transcript_body:
            return "unsafe"
        if replacement_body == embedded_body:
            return "complete"
        data["diarised_text"] = replacement_body
        try:
            _atomic_write_json(json_path, data)
        except OSError as e:
            logger.warning(f"Could not update transcript in {json_path}: {e}")
            return "io_error"
        return "updated"

    if not md_path.exists():
        return "missing"
    try:
        original = md_path.read_text(encoding="utf-8")
    except OSError as e:
        logger.warning(f"Could not read {md_path} to update transcript: {e}")
        return "io_error"

    lines = original.split("\n")
    section_start = None
    section_end = None
    i = 0
    while i < len(lines):
        match = _MD_SECTION_HEADER_RE.match(lines[i])
        if not match:
            i += 1
            continue
        body_end = i + 1
        while body_end < len(lines) and not _MD_SECTION_HEADER_RE.match(lines[body_end]):
            body_end += 1
        if match.group(1).strip().lower() == "transcript":
            section_start, section_end = i, body_end
            break
        i = body_end

    if section_start is None:
        return "diverged"
    embedded_body = "\n".join(lines[section_start + 1:section_end]).strip()
    if embedded_body == transcript_body:
        return "complete"
    if embedded_body == previous_transcript_body:
        replacement_body = transcript_body
        repaired_labels = False
    elif _marker_allows_whole_copy_retry("md", embedded_body):
        replacement_body = transcript_body
        repaired_labels = False
    elif (
        restore_manifest is not None
        and restore_target_ids is not None
        and _marker_allows_retry("md", embedded_body)
    ):
        replacement_body, restored_lines = _repair_embedded_labels(embedded_body)
        if restored_lines == 0:
            return "unsafe"
        repaired_labels = True
    else:
        return "diverged"
    if repaired_labels and replacement_body != transcript_body:
        return "unsafe"
    if replacement_body == embedded_body:
        return "complete"
    new_section = ["## Transcript", "", *replacement_body.split("\n"), ""]
    spliced = lines[:section_start] + new_section + lines[section_end:]
    if spliced == lines:
        return "complete"
    try:
        _atomic_write_text(md_path, "\n".join(spliced))
    except OSError as e:
        logger.warning(f"Could not update transcript in {md_path}: {e}")
        return "io_error"
    return "updated"


def _summary_stem(summary_path) -> str:
    """The meeting stem of a `<stem>_summary.{md,json}` path."""
    stem = Path(summary_path).stem
    return stem[:-len('_summary')] if stem.endswith('_summary') else stem


def _set_call_context(summarizer, output_dir, meeting_stem: str) -> None:
    """Tell the summarizer who a phone or FaceTime recording was with
    (src.call_info); clears it for a recording that captured no call."""
    from src.call_info import meeting_context, read_calls
    summarizer.meeting_context = meeting_context(read_calls(output_dir, meeting_stem))


def _add_callers_to_participants(output_dir, meeting_stem: str) -> bool:
    """Put the recording's named callers (src.call_info) into Participants,
    keeping whoever is listed already. A no-op when no call has a name.
    Returns whether the note is now current, as _update_summary_participants."""
    from src.call_info import read_calls
    if not any(call.get("name") for call in read_calls(output_dir, meeting_stem)):
        return True
    output_dir = Path(output_dir)
    json_path = output_dir / f"{meeting_stem}_summary.json"
    md_path = output_dir / f"{meeting_stem}_summary.md"
    current = []
    try:
        if json_path.exists():
            current = json.loads(json_path.read_text(encoding="utf-8")).get("participants") or []
        elif md_path.exists():
            current = _parse_meeting_markdown(md_path).get("participants") or []
    except (OSError, ValueError) as e:
        # Not knowing who is listed, writing the callers alone would drop them.
        logger.warning(f"Could not read participants for {meeting_stem}: {e}")
        return False
    return _update_summary_participants(output_dir, meeting_stem, current)


def _listed_participants(markdown: str) -> list:
    """The names in the Participants section, found the way
    _splice_participants and _parse_meeting_markdown find it."""
    body, inside = [], False
    for line in _normalize_markdown_for_parsing(markdown).strip().split('\n'):
        header = _MD_SECTION_HEADER_RE.match(line)
        if header:
            inside = header.group(1).strip().lower() == 'participants'
            if inside:
                body = []  # the last such section counts
        elif inside:
            body.append(line)
    return [name.strip() for name in '\n'.join(body).split(',') if name.strip()]


def _people_to_restore(output_dir, meeting_stem: str, listed: list) -> list:
    """Participants for a regenerated note whose new text lists ``listed``: the
    speakers confirmed in this meeting (as full-reprocess does), else
    ``listed``, plus the callers. Empty when neither is known, so the new text
    stays as it is. Best-effort: nothing here may cost the new summary."""
    # A lone surrogate from a damaged file cannot be written as UTF-8.
    def writable(names):
        return [name for name in names if not re.search('[\ud800-\udfff]', name)]

    names, calls = [], []
    try:
        from src.config import get_config
        from src.speaker_suggestions import confirmed_participant_names
        # Read from disk: the summary took minutes, and the config loaded
        # at the start misses a person renamed or confirmed meanwhile.
        names = writable(confirmed_participant_names(meeting_stem, get_config().read_person_profiles()))
    except Exception as e:
        logger.warning(f"Could not read the confirmed speakers of {meeting_stem}: {e}")
    try:
        from src.call_info import read_calls, with_callers
        calls = [call for call in read_calls(output_dir, meeting_stem) if call.get("name")]
        if calls:
            names = with_callers(calls, names or listed)
    except Exception as e:
        logger.warning(f"Could not read the callers of {meeting_stem}: {e}")
    return writable(names)


def _update_summary_participants(
    output_dir: Path,
    meeting_stem: str,
    participant_names: list,
) -> bool:
    """Overwrite {meeting_stem}_summary.{json,md}'s participants with
    `participant_names` (a full replace, not an append -- so a later
    Change/rename/delete on the person-profile side stays in sync the next
    time this is called for the same meeting). JSON preferred over MD when
    both exist, matching list_meetings' convention. Silently no-ops if
    neither summary file exists (a meeting can be deleted out from under a
    stale sidecar) -- this is a best-effort enhancement on a successful
    confirm/rename/delete. Returns whether the existing Summary was safely
    updated or already current; a missing Summary is also a successful no-op.

    A phone or FaceTime recording's callers (src.call_info) are always kept:
    they are a fact about the recording, not a confirmed voice, so a rewrite
    from the speaker side must not drop them.
    """
    from src.call_info import read_calls, with_callers
    participant_names = with_callers(read_calls(output_dir, meeting_stem), participant_names)
    json_path = output_dir / f"{meeting_stem}_summary.json"
    md_path = output_dir / f"{meeting_stem}_summary.md"

    if json_path.exists():
        try:
            with open(json_path, "r", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError) as e:
            logger.warning(f"Could not read {json_path} to update participants: {e}")
            return False
        if data.get("participants") == participant_names:
            return True
        data["participants"] = participant_names
        try:
            _atomic_write_json(json_path, data)
        except OSError as e:
            logger.warning(f"Could not write {json_path} to update participants: {e}")
            return False
        return True

    if not md_path.exists():
        return True
    try:
        original = md_path.read_text(encoding="utf-8")
    except OSError as e:
        logger.warning(f"Could not read {md_path} to update participants: {e}")
        return False

    # Only the body: a frontmatter line can look like a section heading.
    body = split_frontmatter(original).body
    lines = body.split("\n")
    spliced = _splice_participants(lines, participant_names)
    if spliced == lines:
        return True

    head = original[:len(original) - len(body)]
    if head and not head.endswith("\n"):
        head += "\n"  # an older fence with the body's first heading glued to it
    try:
        _atomic_write_text(md_path, head + "\n".join(spliced))
    except OSError as e:
        logger.warning(f"Could not write {md_path} to update participants: {e}")
        return False
    return True


def _splice_participants(lines: list, participant_names: list) -> list:
    """The note's ``lines`` with its Participants section set to
    ``participant_names``, or without one when there are none."""
    # Locate an existing "## Participants" section's span (header line plus
    # every following line up to the next "## " header or EOF) via a raw
    # line-level splice -- NOT a full parse/re-render through
    # _parse_meeting_markdown (which lowercases headers and loses exact
    # section order/formatting), so every other section's exact text is
    # left byte-for-byte untouched.
    section_start = None
    section_end = None
    summary_end = None  # line AFTER "## Summary"'s body, for insertion when no Participants section exists
    transcript_start = None  # the "## Transcript" line, the insertion point without a Summary
    i = 0
    notes_at = user_notes_line(lines)  # headings in My notes are the user's
    while i < notes_at:
        m = _MD_SECTION_HEADER_RE.match(lines[i])
        if m:
            header = m.group(1).strip().lower()
            body_start = i + 1
            body_end = body_start
            while body_end < len(lines) and not _MD_SECTION_HEADER_RE.match(lines[body_end]):
                body_end += 1
            if header == "participants":
                section_start, section_end = i, body_end
            elif header == "summary" and summary_end is None:
                summary_end = body_end
            elif header == "transcript" and transcript_start is None:
                transcript_start = i
            i = body_end
            continue
        i += 1

    new_section = ["## Participants", ""]
    if participant_names:
        new_section.append(", ".join(participant_names))
        new_section.append("")

    if section_start is not None:
        if participant_names:
            spliced = lines[:section_start] + new_section + lines[section_end:]
        else:
            # No participants left (e.g. the only confirmed person was
            # deleted) -- drop the section entirely rather than writing an
            # empty one, so the parser's `if 'participants' in sections`
            # branch correctly falls back to [].
            spliced = lines[:section_start] + lines[section_end:]
    elif participant_names:
        if summary_end is None and transcript_start is not None:
            # The model left out the "## Summary" heading. Never after the
            # transcript: My notes come last and are read to the end of file.
            spliced = lines[:transcript_start] + new_section + lines[transcript_start:]
        elif summary_end is None:
            # Neither section found (shouldn't happen for any summary this
            # codebase writes) -- append at the end rather than silently
            # dropping the update.
            spliced = lines[:notes_at] + [""] + new_section + lines[notes_at:]
        else:
            # Every section this codebase writes already ends its body with
            # a blank separator line before the next "## " header (or EOF),
            # so `lines[:summary_end]` already ends in "" -- no extra blank
            # needed here, or every insertion would leave a double blank.
            spliced = lines[:summary_end] + new_section + lines[summary_end:]
    else:
        return lines  # nothing to add, nothing to remove
    return spliced


@cli.command(name='backfill-speaker-embeddings')
@click.option('--limit', type=int, default=None,
              help='Process at most N meetings that actually need it (already-processed/no-audio '
                   'meetings don\'t count against this).')
@click.option('--extension', 'extension', default=None,
              help='Only consider recordings with this extension (e.g. "webm"), no auto-detection/fallback to '
                   'other formats for the same meeting. Default: prefer .wav, else whatever format is present.')
@click.option('--force', is_flag=True, default=False,
              help='Reprocess meetings that already have a {stem}_speakers.json sidecar '
                   '(default: skip them -- diarization + embedding extraction is expensive, '
                   'sometimes 10+ minutes for a long recording).')
@click.option('--meeting', 'meeting_stem', default=None,
              help='Process only this one meeting stem, ignoring --limit/the already-processed skip '
                   '(always reprocesses it) -- for refreshing a single meeting (e.g. after a sidecar '
                   'schema change) without re-doing the whole library via --force.')
def backfill_speaker_embeddings(limit, extension, force, meeting_stem):
    """Re-diarize + extract speaker embeddings for every existing meeting
    whose source audio is still on disk, writing {stem}_speakers.json
    sidecars for src.speaker_suggestions to read.

    Diarizes and embeds only -- explicitly skips ASR/_tag_channel_segments/
    transcribe_diarised entirely, so this never re-transcribes anything and
    NEVER touches a meeting's saved transcript file.

    Skips meetings that already have a sidecar by default -- pass --force
    to redo them all (e.g. after a diarize-sidecar/embedding-quality
    change), or --meeting <stem> to refresh just one. Meetings with no
    source recording on disk (keep_recordings defaults to False, so many
    historical meetings won't have one) are always skipped and reported,
    never treated as failures. The capture pipeline saves whatever format
    the source produced (.webm/.wav/.m4a, no single fixed extension) --
    use --extension to restrict to exactly one format instead of the
    default auto-detection.
    """
    from src.config import get_config, get_data_dirs
    from src.transcriber import WhisperTranscriber, STENO_DIARIZE_TIMEOUT_FLOOR_S, _run_steno_diarize
    from src.speaker_suggestions import (
        build_clusters_from_diarization, count_review_markings,
        determine_recording_type, read_speakers_sidecar,
        speakers_sidecar_path, write_speakers_sidecar,
    )

    # This command exists specifically to extract+persist speaker
    # embeddings outside the normal per-meeting pipeline, which is exactly
    # what identity_matching_enabled=False turns off there (see
    # src.transcriber._identity_matching_enabled) -- without this check,
    # the setting would be silently bypassable by just running this CLI.
    if not get_config().get_identity_matching_enabled():
        print(json.dumps({
            "success": False,
            "error": "Identity matching is disabled in settings; not extracting speaker embeddings.",
        }))
        sys.exit(1)

    dirs = get_data_dirs()
    output_dir = dirs["output"]
    recordings_dir = dirs["recordings"]

    skipped_already_processed = []
    if meeting_stem:
        all_stems = [meeting_stem]
        stems = [meeting_stem]  # explicitly named -> always (re)process it
    else:
        all_stems = _enumerate_meeting_stems(output_dir)
        stems = []
        for stem in all_stems:
            if not force and speakers_sidecar_path(output_dir, stem).exists():
                skipped_already_processed.append(stem)
                continue
            stems.append(stem)
        if limit:
            stems = stems[:limit]

    # No model load needed -- _split_stereo_to_channels/_check_rms_energy
    # are pure audio-file helpers that don't touch instance state.
    transcriber = WhisperTranscriber.__new__(WhisperTranscriber)

    processed = []
    skipped_no_audio = []
    skipped_no_clusters = []
    lost_multi_speaker_markings = []
    lost_review_state_markings = []
    errors = []

    for stem in stems:
        recording_path = _find_recording_file(recordings_dir, stem, extension=extension)
        if recording_path is None:
            skipped_no_audio.append(stem)
            continue
        # Read BEFORE the re-diarization overwrites it, so the report below
        # can name what this run is about to discard.
        previous_sidecar = read_speakers_sidecar(output_dir, stem)
        try:
            mic_path, system_path, duration = transcriber._split_stereo_to_channels(recording_path)
            channel_paths = [("mic", mic_path), ("system", system_path)] if mic_path else [("mic", recording_path)]

            channels_out = {}
            for channel_name, channel_path in channel_paths:
                if channel_path is None:
                    continue
                has_audio = transcriber._check_rms_energy(channel_path)
                if not has_audio:
                    continue
                timeout = max(STENO_DIARIZE_TIMEOUT_FLOOR_S, int(duration or 0))
                result = _run_steno_diarize(channel_path, timeout, extra_env=_DIARIZE_BULK_ENV)
                if not result:
                    continue
                segments, embeddings = result
                if not embeddings:
                    continue

                clusters = build_clusters_from_diarization(segments, embeddings)
                if not clusters:
                    continue
                channels_out[channel_name] = {
                    "recording_type": determine_recording_type(channel_name, has_audio=True),
                    "clusters": clusters,
                }

            if channels_out:
                # Re-diarizing replaces the sidecar wholesale, and a
                # human's "this cluster holds more than one person" marking
                # cannot survive that: the new run numbers its clusters
                # independently, so the old ids describe nothing here. The
                # marking is genuinely gone rather than transferable -- but
                # it is the one thing in that file no re-run can reproduce,
                # so losing it is reported instead of silent.
                # Counted by the shared helper, so this report and
                # _persist_speaker_sidecar's cannot drift apart on what
                # counts as a marking (they are the only two places one is
                # ever lost).
                dropped = count_review_markings(previous_sidecar)
                if dropped["multi_speaker"]:
                    logger.warning(
                        "backfill-speaker-embeddings: %s had %d cluster(s) marked as "
                        "containing multiple speakers; re-diarization discards those markings.",
                        stem, dropped["multi_speaker"],
                    )
                    lost_multi_speaker_markings.append(
                        {"stem": stem, "clusters": dropped["multi_speaker"]})
                if dropped["review_state"]:
                    logger.warning(
                        "backfill-speaker-embeddings: %s had %d cluster(s) kept generic; "
                        "re-diarization discards those markings.",
                        stem, dropped["review_state"],
                    )
                    lost_review_state_markings.append(
                        {"stem": stem, "clusters": dropped["review_state"]})
                write_speakers_sidecar(output_dir, stem, channels_out)
                processed.append(stem)
            else:
                # A real audio file WAS found and diarization ran against
                # it -- distinct from skipped_no_audio (no file at all).
                # These used to share one list, which read as "no audio
                # found" for a meeting that in fact had audio and simply
                # produced no usable clusters (e.g. every channel fell
                # back to legacy single-speaker labeling, or a real
                # diarization failure) -- actively misleading when
                # diagnosing why a specific meeting has no sidecar.
                skipped_no_clusters.append(stem)
        except Exception as e:
            logger.warning(f"backfill-speaker-embeddings failed for {stem}: {e}")
            errors.append({"stem": stem, "error": str(e)})

    print(json.dumps({
        "success": True,
        "processed": processed,
        "skipped_no_audio": skipped_no_audio,
        "skipped_no_clusters": skipped_no_clusters,
        "skipped_already_processed": skipped_already_processed,
        "lost_multi_speaker_markings": lost_multi_speaker_markings,
        # Same shape and the same reason: a marking is a human statement the
        # re-diarization cannot carry over, and the only one in this file no
        # re-run can reproduce.
        "lost_review_state_markings": lost_review_state_markings,
        "errors": errors,
        "total_meetings": len(all_stems),
    }))


@cli.command(name='backfill-participants')
@click.option(
    '--relabel-transcripts', is_flag=True, default=False,
    help="Also retroactively relabel each meeting's saved transcript for every confirmed "
         "prototype -- safe/idempotent to rerun even where a transcript was already relabeled "
         "at confirm time. Off by default: this only matters for meetings confirmed via the "
         "bare CLI before the review UI existed (the UI always relabels at confirm time already).",
)
def backfill_participants(relabel_transcripts):
    """Recompute and write the Participants section/field for every meeting
    that has at least one confirmed person-profile prototype -- for
    meetings confirmed before this feature existed (see the plan doc's
    Phase 7). Read-only against person_profiles (creates no new
    prototypes/hard-negatives); only writes each meeting's summary file,
    and with --relabel-transcripts, its saved transcript."""
    from src.config import get_config, get_data_dirs
    from src.speaker_suggestions import (
        clusters_from_sidecar_channel,
        confirmed_participant_names,
        merge_same_channel_fragments,
        prototype_channel_matches,
        prototype_run_matches,
        read_speakers_sidecar,
        relabel_transcript_exact,
        relabel_transcript_multi,
    )

    config = get_config()
    profiles = config.get_person_profiles()
    dirs = get_data_dirs()
    output_dir = dirs["output"]
    transcripts_dir = dirs["transcripts"]

    meeting_ids = sorted({
        p.get("meeting_id")
        for person in profiles
        for p in (person.get("prototypes") or [])
        if p.get("meeting_id")
    })

    meetings_updated = []
    transcripts_relabeled = {}
    transcripts_skipped_ambiguous = {}
    for meeting_id in meeting_ids:
        names = confirmed_participant_names(meeting_id, profiles)
        _update_summary_participants(output_dir, meeting_id, names)
        meetings_updated.append({"meeting_id": meeting_id, "participants": names})

        if not relabel_transcripts:
            continue
        sidecar = read_speakers_sidecar(output_dir, meeting_id)
        if sidecar is None:
            continue
        transcript_path = transcripts_dir / f"{meeting_id}_transcript.txt"

        # Collect every (channel, display_name, resolved+merged ids,
        # segments, created_at) claim across ALL channels/people FIRST,
        # then relabel in one pass. Exact matching (when the sidecar has a
        # transcript_lines manifest) needs only the resolved ids per
        # person; the fuzzy fallback (relabel_transcript_multi, for
        # meetings recorded before the manifest existed) additionally
        # needs pooled_segments. Building both unconditionally is cheap
        # and keeps the branch below simple.
        turn_manifest = sidecar.get("transcript_lines")
        # Which run these cluster ids belong to. Relabeling reads a
        # prototype as "this person IS this cluster" and then writes their
        # name into the transcript, so it is scoped like every other reader
        # of a current assignment -- and unlike the participants line
        # above, which is deliberately not (see confirmed_participant_names).
        sidecar_run_id = (sidecar.get("diarization_run") or {}).get("run_id")
        assignments = []
        target_ids_by_name: dict = {}
        for channel_name, channel_data in (sidecar.get("channels") or {}).items():
            raw_clusters = clusters_from_sidecar_channel(meeting_id, channel_data)
            clusters, id_resolution = merge_same_channel_fragments(raw_clusters)
            raw_clusters_by_id = channel_data.get("clusters") or {}
            recording_type = channel_data.get("recording_type")
            for person in profiles:
                for prototype in (person.get("prototypes") or []):
                    if prototype.get("meeting_id") != meeting_id or not prototype_channel_matches(
                        prototype, channel_name, recording_type,
                    ):
                        continue
                    if not prototype_run_matches(prototype, sidecar_run_id):
                        # Confirmed against a run this sidecar no longer
                        # describes. The id survived the re-diarization, but
                        # the voice behind it did not, so writing this name
                        # onto its lines would put one participant's name on
                        # another's words -- the failure this whole slice
                        # exists to stop, and here it lands in the file the
                        # user reads as the record of the meeting.
                        continue
                    sid = prototype.get("diarization_speaker_id")
                    if sid not in id_resolution:
                        continue  # sidecar regenerated since this prototype was confirmed
                    resolved_id = id_resolution[sid]
                    _, context = clusters[resolved_id]
                    fragment_ids = [resolved_id, *context.merged_from]
                    display_name = person["display_name"]
                    target_ids_by_name.setdefault(display_name, set()).update(
                        (channel_name, fid) for fid in fragment_ids
                    )
                    pooled_segments = []
                    for fragment_id in fragment_ids:
                        pooled_segments.extend(raw_clusters_by_id.get(fragment_id, {}).get("segments") or [])
                    assignments.append((
                        channel_name, display_name, pooled_segments,
                        prototype.get("created_at") or 0,
                    ))

        if turn_manifest:
            # Exact recorded provenance -- immune to the fuzzy-matching
            # cross-channel/same-channel mislabeling relabel_transcript_multi's
            # collision detection can only partially guard against (see
            # relabel_transcript_exact's docstring and the plan doc's
            # Phase 8). Order doesn't matter here (unlike the fuzzy path):
            # each manifest entry has exactly one true (channel, sid), so
            # relabeling different people sequentially can't thrash.
            changed_here = 0
            for display_name, target_ids in target_ids_by_name.items():
                changed_here += relabel_transcript_exact(transcript_path, turn_manifest, target_ids, display_name)
            if changed_here:
                transcripts_relabeled[meeting_id] = changed_here
            continue

        # Fuzzy fallback for meetings recorded before the manifest existed.
        # Sorted oldest-first so a later "Change" correction on the SAME
        # channel still wins (see relabel_transcript_multi's docstring).
        assignments.sort(key=lambda a: a[3])
        changed_here, skipped_here = relabel_transcript_multi(
            transcript_path, [(c, n, s) for c, n, s, _ in assignments],
        )
        if changed_here:
            transcripts_relabeled[meeting_id] = changed_here
        if skipped_here:
            transcripts_skipped_ambiguous[meeting_id] = skipped_here

    print(json.dumps({
        "success": True,
        "meetings_updated": meetings_updated,
        "transcripts_relabeled": transcripts_relabeled,
        "transcripts_skipped_ambiguous": transcripts_skipped_ambiguous,
    }))


@cli.command(name='speaker-suggestion-report')
def speaker_suggestion_report():
    """Human-readable accuracy report: runs suggest-speakers over every
    meeting with a {stem}_speakers.json sidecar (from
    backfill-speaker-embeddings or the live pipeline) against the real
    person-profile library, so suggestion quality can be inspected before
    any approval UI exists. Same purpose as this session's AMI three-bucket
    reports, but against real meetings instead of a proxy dataset -- see
    the plan doc's Phase 3."""
    from src.config import get_config, get_data_dirs
    from src.speaker_suggestions import (
        clusters_from_sidecar_channel,
        merge_same_channel_fragments,
        suggest_speakers_for_meeting,
    )

    output_dir = get_data_dirs()["output"]
    config = get_config()
    profiles = config.get_person_profiles()
    if not profiles:
        print("No person profiles stored yet -- nothing to suggest against.")
        print("Create one with: simple_recorder.py create-person-profile <name>")
        return

    sidecar_files = sorted(output_dir.glob("*_speakers.json"))
    if not sidecar_files:
        print("No speakers sidecars found -- run backfill-speaker-embeddings first.")
        return

    total_clusters = 0
    status_counts = {"confirmed": 0, "possible": 0, "none": 0}
    # (meeting, sid, embedding, context) per merged MIC cluster, for the
    # self-match diagnostics section below.
    self_rows = []

    for sidecar_file in sidecar_files:
        stem = sidecar_file.stem.replace("_speakers", "")
        try:
            sidecar = json.loads(sidecar_file.read_text())
        except (json.JSONDecodeError, OSError) as e:
            print(f"{stem}: could not read sidecar ({e})")
            continue

        print(f"=== {stem} ===")
        merged_by_channel = {}
        for channel_name, channel in (sidecar.get("channels") or {}).items():
            raw_clusters = clusters_from_sidecar_channel(stem, channel)
            # Same-recording diarizer fragments of one voice (see the plan
            # doc's Phase 3.6) collapse before scoring/reporting.
            merged_by_channel[channel_name], _ = merge_same_channel_fragments(raw_clusters)
            for sid, (embedding, context) in merged_by_channel[channel_name].items():
                if context.merged_from:
                    print(f"  [{channel_name}] merged: {sid}, {', '.join(context.merged_from)} "
                          "(same-recording fragments of one voice)")
                if channel_name == "mic":
                    self_rows.append((stem, sid, embedding, context))
        results_by_channel = suggest_speakers_for_meeting(merged_by_channel, profiles)
        for channel_name in merged_by_channel:
            results = results_by_channel[channel_name]
            for sid in sorted(results):
                result = results[sid]
                total_clusters += 1
                status_counts[result.status] = status_counts.get(result.status, 0) + 1
                top = result.candidates[0] if result.candidates else None
                top_desc = f"{top.display_name!r} @ {top.distance:.4f}" if top else "no candidates"
                print(f"  [{channel_name}] {sid}: status={result.status} "
                      f"suggested={result.suggested_name!r} top_candidate={top_desc}")

    print()
    print(f"=== {total_clusters} clusters across {len(sidecar_files)} meetings ===")
    for status, count in status_counts.items():
        print(f"  {status}: {count}")

    # --- Self ("You") match diagnostics --------------------------------
    # The self path is separate from person-profile suggestions: it matches
    # mic-channel clusters against the enrolled self voiceprint
    # (src.transcriber._apply_voiceprint_matches) and fails SILENTLY --
    # labels just fall back to the dominant-duration guess, so a user whose
    # own voice never matches sees nothing except "it doesn't say You".
    # Print where every mic cluster actually lands relative to the
    # threshold, split by anchor (long-term centroid vs recent-samples
    # FIFO), so a failing self-match can be diagnosed with numbers instead
    # of guesses: re-enroll, re-tune, or accept.
    from src.transcriber import VOICEPRINT_DISTANCE_THRESHOLD, _voiceprint_distance
    from src.voiceprint import cosine_distance

    print()
    self_vp = next((v for v in config.get_voiceprints() if v.get("is_self")), None)
    if self_vp is None:
        print("=== self-match: NO self voiceprint enrolled ===")
        print('  The "You" label is never voice-matched without one -- enroll with:')
        print("  simple_recorder.py enroll-voiceprint <name> <audio_file> --is-self")
        return
    if not self_rows:
        print("=== self-match: no mic clusters found in any sidecar ===")
        return

    print(f"=== self-match: {len(self_rows)} mic clusters vs self voiceprint "
          f"{self_vp.get('name')!r} (threshold {VOICEPRINT_DISTANCE_THRESHOLD}) ===")
    sweep_thresholds = (VOICEPRINT_DISTANCE_THRESHOLD, 0.45, 0.50)
    sweep_counts = {t: 0 for t in sweep_thresholds}
    for stem, sid, embedding, context in self_rows:
        overall = _voiceprint_distance(embedding, self_vp)
        centroid = self_vp.get("centroid")
        centroid_desc = f"{cosine_distance(embedding, centroid):.4f}" if centroid else "n/a"
        fifo = list(self_vp.get("embeddings") or [])
        fifo_desc = (
            f"{min(cosine_distance(embedding, a) for a in fifo):.4f}" if fifo else "n/a"
        )
        for t in sweep_thresholds:
            if overall < t:
                sweep_counts[t] += 1
        verdict = "MATCH" if overall < VOICEPRINT_DISTANCE_THRESHOLD else "no match"
        print(f"  {stem} [{sid}]: distance={overall:.4f} ({verdict}) "
              f"centroid={centroid_desc} recent-best={fifo_desc} "
              f"duration={context.speech_duration_seconds:.0f}s "
              f"segments={context.segment_count}")
    print("  -- would match: "
          + ", ".join(f"{sweep_counts[t]} under {t:.2f}" for t in sweep_thresholds))
    print("  note: live matching only runs when a mic channel has 2+ clusters, "
          "and only the single closest cluster per meeting gets the label.")


@cli.command(name='repair-speaker-profiles')
@click.option(
    '--apply', 'apply_changes', is_flag=True, default=False,
    help="Write the repairs. Without this flag: dry run -- print the full report, change nothing.",
)
def repair_speaker_profiles(apply_changes):
    """One-time cleanup of stored person-profile evidence, for libraries
    built before the cross-channel confirm fix. Dry run by default; pass
    --apply to write. Three passes:

    A) Drop hard negatives created by the (since fixed) cross-channel id
       collision: mic and system channels number clusters independently, so
       confirm-speaker used to mistake "same meeting, same SPEAKER_N" on the
       OTHER channel for a same-channel confirmation and record negatives
       built from the wrong channel's clusters. Detectable after the fact:
       the negative's recording_type doesn't match the recording_type of the
       positive prototype it was derived from (both known, not "unknown").

    B) Dedupe entries sharing (meeting_id, diarization_speaker_id, channel)
       within one person's prototypes or hard_negatives -- re-confirms used
       to append instead of replace. Keeps the oldest.

    C) Backfill the channel field onto legacy entries from their meeting's
       sidecar (unique cluster-id ownership, disambiguated by recording_type
       when both channels share the id), so the recording_type fallback in
       prototype_channel_matches shrinks to entries whose sidecar is gone.
    """
    from src.config import get_config, get_data_dirs
    from src.speaker_suggestions import prototype_run_matches, read_speakers_sidecar

    config = get_config()
    profiles = config.get_person_profiles()
    output_dir = get_data_dirs()["output"]

    # (person_id, negative?) -> set of prototype_ids to drop / {id: channel}
    drops: dict = {}
    backfills: dict = {}
    per_person: dict = {}
    details = []

    def _stats(person):
        return per_person.setdefault(person["display_name"], {
            "collision_negatives_dropped": 0, "duplicates_removed": 0, "channels_backfilled": 0,
        })

    # Pass A -- collision-created hard negatives.
    for person in profiles:
        for negative in (person.get("hard_negatives") or []):
            n_meeting = negative.get("meeting_id")
            n_sid = negative.get("diarization_speaker_id")
            n_rt = negative.get("recording_type")
            if not negative.get("prototype_id") or not n_meeting or not n_sid or n_rt in (None, "unknown"):
                continue
            # Same run only. "This negative cites a cluster its owner holds
            # on the other channel" is evidence of a collision only if both
            # entries describe the same diarization run; across runs the id
            # was simply handed to a different voice, and reading that as a
            # collision would delete a negative that is exactly right for
            # the run it came from.
            owner_rts = {
                p.get("recording_type")
                for other in profiles if other["person_id"] != person["person_id"]
                for p in (other.get("prototypes") or [])
                if p.get("meeting_id") == n_meeting and p.get("diarization_speaker_id") == n_sid
                and prototype_run_matches(p, negative.get("diarization_run_id"))
            }
            owner_rts.discard(None)
            owner_rts.discard("unknown")
            if owner_rts and n_rt not in owner_rts:
                drops.setdefault((person["person_id"], True), set()).add(negative.get("prototype_id"))
                _stats(person)["collision_negatives_dropped"] += 1
                details.append(
                    f"{person['display_name']}: drop hard-negative from {n_meeting}/{n_sid} "
                    f"({n_rt} vs confirmed {'/'.join(sorted(owner_rts))}) -- cross-channel collision"
                )

    # Pass B -- duplicates within one person's list (oldest kept). The key
    # includes channel (recording_type for legacy entries): the same
    # SPEAKER_N on mic and system are different clusters, not duplicates.
    # It includes the diarization run for the same reason one step further
    # out: since confirmations are run-scoped, one person legitimately holds
    # the same meeting+channel+id twice, once per run. Without the run in
    # the key this pass drops the NEWER of the two -- keeping the superseded
    # entry and deleting the one that describes the meeting as it is now.
    for person in profiles:
        for negative_flag, key_name in ((False, "prototypes"), (True, "hard_negatives")):
            seen = set()
            entries = sorted(
                person.get(key_name) or [], key=lambda e: e.get("created_at") or 0,
            )
            already_dropped = drops.get((person["person_id"], negative_flag), set())
            for entry in entries:
                if not entry.get("prototype_id") or entry.get("prototype_id") in already_dropped:
                    continue
                meeting_id = entry.get("meeting_id")
                sid = entry.get("diarization_speaker_id")
                if not meeting_id or not sid:
                    continue
                dedupe_key = (
                    meeting_id, sid,
                    entry.get("channel") or entry.get("recording_type"),
                    entry.get("diarization_run_id"),
                )
                if dedupe_key in seen:
                    drops.setdefault((person["person_id"], negative_flag), set()).add(entry.get("prototype_id"))
                    _stats(person)["duplicates_removed"] += 1
                    details.append(
                        f"{person['display_name']}: drop duplicate "
                        f"{'hard-negative' if negative_flag else 'prototype'} from {meeting_id}/{sid}"
                    )
                else:
                    seen.add(dedupe_key)

    # Pass C -- backfill channel from the meeting's sidecar.
    sidecar_cache: dict = {}
    for person in profiles:
        for negative_flag, key_name in ((False, "prototypes"), (True, "hard_negatives")):
            already_dropped = drops.get((person["person_id"], negative_flag), set())
            for entry in person.get(key_name) or []:
                if (
                    not entry.get("prototype_id")
                    or entry.get("channel") is not None
                    or entry.get("prototype_id") in already_dropped
                ):
                    continue
                meeting_id = entry.get("meeting_id")
                sid = entry.get("diarization_speaker_id")
                if not meeting_id or not sid:
                    continue
                if meeting_id not in sidecar_cache:
                    sidecar_cache[meeting_id] = read_speakers_sidecar(output_dir, meeting_id)
                sidecar = sidecar_cache[meeting_id]
                if sidecar is None:
                    continue
                if not prototype_run_matches(
                    entry, (sidecar.get("diarization_run") or {}).get("run_id"),
                ):
                    # The sidecar describes a different run, so the cluster
                    # this id resolves to is whatever the diarizer numbered
                    # that way this time. Writing its channel onto the entry
                    # would turn a guess into recorded fact, and every later
                    # prototype_channel_matches would trust it. Left legacy,
                    # it keeps the recording_type proxy, which at least
                    # admits to being one.
                    continue
                owners = [
                    name for name, ch in (sidecar.get("channels") or {}).items()
                    if sid in (ch.get("clusters") or {})
                ]
                if len(owners) > 1:
                    owners = [
                        name for name in owners
                        if (sidecar["channels"][name].get("recording_type")) == entry.get("recording_type")
                    ]
                if len(owners) != 1 or owners[0] not in ("mic", "system"):
                    continue
                backfills.setdefault((person["person_id"], negative_flag), {})[entry["prototype_id"]] = owners[0]
                _stats(person)["channels_backfilled"] += 1

    if apply_changes:
        for (person_id, negative_flag), entry_ids in drops.items():
            config.remove_speaker_evidence_by_ids(person_id, entry_ids, negative=negative_flag)
        for (person_id, negative_flag), channels_by_id in backfills.items():
            config.set_speaker_evidence_channels(person_id, channels_by_id, negative=negative_flag)

    print(json.dumps({
        "success": True,
        "applied": apply_changes,
        "collision_negatives_dropped": sum(s["collision_negatives_dropped"] for s in per_person.values()),
        "duplicates_removed": sum(s["duplicates_removed"] for s in per_person.values()),
        "channels_backfilled": sum(s["channels_backfilled"] for s in per_person.values()),
        "people": per_person,
        "details": details,
    }, indent=2))


@cli.command(name='get-caller-id')
def get_caller_id():
    """Get whether caller recognition (iMCP, macOS) is on."""
    from src.config import get_config
    print(json.dumps({"success": True, "caller_id_enabled": get_config().get_caller_id_enabled()}))


@cli.command(name='set-caller-id')
@click.argument('enabled', type=bool)
def set_caller_id(enabled):
    """Turn caller recognition (iMCP, macOS) on or off (True/False)."""
    from src.config import get_config
    if get_config().set_caller_id_enabled(enabled):
        print(json.dumps({"success": True, "caller_id_enabled": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command()
def get_notifications():
    """Get the current notification preference"""
    from src.config import get_config

    config = get_config()
    enabled = config.get_notifications_enabled()

    result = {
        "notifications_enabled": enabled
    }

    print(json.dumps(result, indent=2))


@cli.command()
@click.argument('enabled', type=bool)
def set_notifications(enabled):
    """Set notification preference (True/False)"""
    from src.config import get_config

    config = get_config()
    success = config.set_notifications_enabled(enabled)

    if success:
        print(f"SUCCESS: Notifications {'enabled' if enabled else 'disabled'}")
        print(json.dumps({"success": True, "notifications_enabled": enabled}))
    else:
        print(f"ERROR: Failed to save notification preference")
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command()
def get_record_hotkey():
    """Get the current global record shortcut preference"""
    from src.config import get_config

    config = get_config()
    enabled = config.get_record_hotkey_enabled()

    result = {
        "record_hotkey_enabled": enabled,
        "record_hotkey_accelerator": config.get_record_hotkey_accelerator(),
    }

    print(json.dumps(result, indent=2))


@cli.command()
@click.argument('enabled', type=bool)
def set_record_hotkey(enabled):
    """Set global record shortcut preference (True/False)"""
    from src.config import get_config

    config = get_config()
    success = config.set_record_hotkey_enabled(enabled)

    if success:
        print(f"SUCCESS: Record shortcut {'enabled' if enabled else 'disabled'}")
        print(json.dumps({"success": True, "record_hotkey_enabled": enabled}))
    else:
        print("ERROR: Failed to save record shortcut preference")
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command()
@click.argument('accelerator')
def set_record_hotkey_accelerator(accelerator):
    """Set the record shortcut (an Electron accelerator); "default" restores the platform default"""
    from src.config import get_config

    value = None if accelerator in ("", "default") else accelerator
    if get_config().set_record_hotkey_accelerator(value):
        print(json.dumps({"success": True, "record_hotkey_accelerator": value}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save record shortcut"}))


@cli.command()
def get_dock_icon():
    """Get the current hide-dock-icon preference"""
    from src.config import get_config

    config = get_config()
    enabled = config.get_hide_dock_icon()

    print(json.dumps({"hide_dock_icon": enabled}))


@cli.command()
def get_org_auto_backup():
    """Get whether org auto-backup is enabled."""
    from src.config import get_config

    config = get_config()
    print(json.dumps({
        "org_auto_backup_enabled": config.get_org_auto_backup_enabled(),
        "org_auto_backup_preference_set": config.has_org_auto_backup_preference(),
    }))


@cli.command()
@click.argument('enabled', type=bool)
def set_org_auto_backup(enabled):
    """Set whether org auto-backup is enabled (True/False)."""
    from src.config import get_config

    config = get_config()
    success = config.set_org_auto_backup_enabled(enabled)
    if success:
        print(json.dumps({"success": True, "org_auto_backup_enabled": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command()
@click.argument('default', type=bool)
def seed_org_auto_backup(default):
    """Seed org auto-backup from the adapter's auto_share_default policy,
    only when the user has no stored preference yet (set-the-default-only)."""
    from src.config import get_config

    config = get_config()
    effective = config.seed_org_auto_backup_default(default)
    print(json.dumps({"success": True, "org_auto_backup_enabled": effective}))


@cli.command()
@click.argument('enabled', type=bool)
def set_dock_icon(enabled):
    """Set hide-dock-icon preference (True/False)"""
    from src.config import get_config

    config = get_config()
    success = config.set_hide_dock_icon(enabled)

    if success:
        print(f"SUCCESS: Hide dock icon {'enabled' if enabled else 'disabled'}")
        print(json.dumps({"success": True, "hide_dock_icon": enabled}))
    else:
        print(f"ERROR: Failed to save hide dock icon preference")
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command()
def get_menu_bar_icon():
    """Get the current show-menu-bar-icon preference"""
    from src.config import get_config

    config = get_config()
    enabled = config.get_show_menu_bar_icon()

    print(json.dumps({"show_menu_bar_icon": enabled}))


@cli.command()
@click.argument('enabled', callback=lambda ctx, param, v: v.lower() == 'true')
def set_menu_bar_icon(enabled):
    """Set show-menu-bar-icon preference (True/False)"""
    from src.config import get_config

    config = get_config()
    success = config.set_show_menu_bar_icon(enabled)

    if success:
        print(f"SUCCESS: Show menu bar icon {'enabled' if enabled else 'disabled'}")
        print(json.dumps({"success": True, "show_menu_bar_icon": enabled}))
    else:
        print(f"ERROR: Failed to save show menu bar icon preference")
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command()
def get_telemetry():
    """Get the current telemetry preference and anonymous ID"""
    from src.config import get_config

    config = get_config()
    enabled = config.get_telemetry_enabled()
    anonymous_id = config.get_anonymous_id()

    result = {
        "telemetry_enabled": enabled,
        "anonymous_id": anonymous_id
    }

    print(json.dumps(result, indent=2))


@cli.command()
@click.argument('enabled', type=bool)
def set_telemetry(enabled):
    """Set telemetry preference (True/False)"""
    from src.config import get_config

    config = get_config()
    success = config.set_telemetry_enabled(enabled)

    if success:
        print(f"SUCCESS: Telemetry {'enabled' if enabled else 'disabled'}")
        print(json.dumps({"success": True, "telemetry_enabled": enabled}))
    else:
        print(f"ERROR: Failed to save telemetry preference")
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command()
def get_privacy_notice_seen():
    """Get whether the one-time privacy notice has been acknowledged."""
    from src.config import get_config

    config = get_config()
    print(json.dumps({"privacy_notice_seen": config.get_privacy_notice_seen()}))


@cli.command()
def set_privacy_notice_seen():
    """Mark the one-time privacy notice as acknowledged."""
    from src.config import get_config

    config = get_config()
    success = config.set_privacy_notice_seen(True)
    if success:
        print(json.dumps({"success": True, "privacy_notice_seen": True}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command()
def get_system_audio():
    """Get the current system audio capture preference"""
    from src.config import get_config

    config = get_config()
    enabled = config.get_system_audio_enabled()

    print(json.dumps({"system_audio_enabled": enabled}))


@cli.command()
@click.argument('enabled', callback=lambda ctx, param, v: v.lower() == 'true')
def set_system_audio(enabled):
    """Set system audio capture preference (True/False)"""
    from src.config import get_config

    config = get_config()
    success = config.set_system_audio_enabled(enabled)

    if success:
        print(f"SUCCESS: System audio capture {'enabled' if enabled else 'disabled'}")
        print(json.dumps({"success": True, "system_audio_enabled": enabled}))
    else:
        print(f"ERROR: Failed to save system audio preference")
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command()
def get_auto_detect_meetings():
    """Get the current auto-detect meetings preference"""
    from src.config import get_config

    config = get_config()
    enabled = config.get_auto_detect_meetings_enabled()

    print(json.dumps({"auto_detect_meetings_enabled": enabled}))


@cli.command()
@click.argument('enabled', callback=lambda ctx, param, v: v.lower() == 'true')
def set_auto_detect_meetings(enabled):
    """Set auto-detect meetings preference (True/False)"""
    from src.config import get_config

    config = get_config()
    success = config.set_auto_detect_meetings_enabled(enabled)

    if success:
        print(json.dumps({"success": True, "auto_detect_meetings_enabled": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command()
def get_auto_record_meetings():
    """Get whether a detected meeting is recorded without asking"""
    from src.config import get_config

    config = get_config()
    enabled = config.get_auto_record_meetings_enabled()

    print(json.dumps({"auto_record_meetings_enabled": enabled}))


@cli.command()
@click.argument('enabled', callback=lambda ctx, param, v: v.lower() == 'true')
def set_auto_record_meetings(enabled):
    """Set whether a detected meeting is recorded without asking (True/False)"""
    from src.config import get_config

    config = get_config()
    success = config.set_auto_record_meetings_enabled(enabled)

    if success:
        print(json.dumps({"success": True, "auto_record_meetings_enabled": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command()
def get_premeeting_notifications():
    """Get the current pre-meeting (calendar) notification preference"""
    from src.config import get_config

    config = get_config()
    enabled = config.get_premeeting_notifications_enabled()

    print(json.dumps({"premeeting_notifications_enabled": enabled}))


@cli.command()
@click.argument('enabled', callback=lambda ctx, param, v: v.lower() == 'true')
def set_premeeting_notifications(enabled):
    """Set pre-meeting (calendar) notification preference (True/False)"""
    from src.config import get_config

    config = get_config()
    success = config.set_premeeting_notifications_enabled(enabled)

    if success:
        print(json.dumps({"success": True, "premeeting_notifications_enabled": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command(name='get-auto-open-meetings')
def get_auto_open_meetings_cmd():
    """Get the auto-open-meetings settings"""
    from src.config import get_config

    print(json.dumps(get_config().get_auto_open_meetings()))


@cli.command(name='set-auto-open-meetings')
@click.option('--mode', default=None, help='off, ask or auto')
@click.option('--lead-minutes', type=int, default=None, help='Minutes before start (0-30)')
@click.option('--providers', default=None, help='Comma-separated meet,zoom,teams; empty = any link')
@click.option('--accepted-only', default=None, help='true or false')
def set_auto_open_meetings_cmd(mode, lead_minutes, providers, accepted_only):
    """Set auto-open-meetings settings; omitted options stay unchanged"""
    from src.config import get_config

    config = get_config()
    try:
        if accepted_only is not None:
            if accepted_only.lower() not in ('true', 'false'):
                raise ValueError("accepted-only must be true or false")
            accepted_only = accepted_only.lower() == 'true'
        if providers is not None:
            providers = [p.strip() for p in providers.split(',') if p.strip()]
        saved = config.set_auto_open_meetings(
            mode=mode, lead_minutes=lead_minutes,
            providers=providers, accepted_only=accepted_only,
        )
        error = None if saved else "Failed to save config"
    except ValueError as e:
        error = str(e)

    if error:
        print(json.dumps({"success": False, "error": error}))
        sys.exit(1)
    print(json.dumps({"success": True, **config.get_auto_open_meetings()}))


@cli.command()
def get_launch_on_login():
    """Get the current launch-on-login preference"""
    from src.config import get_config

    config = get_config()
    enabled = config.get_launch_on_login()

    print(json.dumps({"launch_on_login": enabled}))


@cli.command()
@click.argument('enabled', callback=lambda ctx, param, v: v.lower() == 'true')
def set_launch_on_login(enabled):
    """Set launch-on-login preference (True/False)"""
    from src.config import get_config

    config = get_config()
    success = config.set_launch_on_login(enabled)

    if success:
        print(json.dumps({"success": True, "launch_on_login": enabled}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save config"}))


@cli.command()
def get_language():
    """Get the current language setting"""
    from src.config import get_config

    config = get_config()
    language = config.get_language()
    language_name = config.get_language_name(language)

    print(json.dumps({"language": language, "language_name": language_name}))


@cli.command()
@click.argument('language_code')
def set_language(language_code):
    """Set the language for transcription and summarization"""
    from src.config import get_config

    config = get_config()

    if language_code not in config.SUPPORTED_LANGUAGES:
        print(json.dumps({
            "success": False,
            "error": f"Unsupported language: {language_code}. Supported: {', '.join(config.SUPPORTED_LANGUAGES.keys())}"
        }))
        return

    success = config.set_language(language_code)

    if success:
        print(json.dumps({
            "success": True,
            "language": language_code,
            "language_name": config.get_language_name(language_code)
        }))
    else:
        print(json.dumps({"success": False, "error": "Failed to save language setting"}))


@cli.command(name='get-microphone')
def get_microphone_cmd():
    """Get the selected microphone device (null/null = system default)."""
    from src.config import get_config
    print(json.dumps(get_config().get_microphone_device()))


@cli.command(name='set-microphone')
@click.argument('device_id', default='')
@click.argument('label', default='')
def set_microphone_cmd(device_id, label):
    """Set the microphone device to record from ("default"/empty clears it)."""
    from src.config import get_config
    success = get_config().set_microphone_device(device_id or None, label or None)
    if success:
        result = get_config().get_microphone_device()
        print(json.dumps({"success": True, **result}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save microphone setting"}))


@cli.command(name='get-user-name')
def get_user_name_cmd():
    """Get the user's first name (for in-app greetings)."""
    from src.config import get_config
    print(json.dumps({"user_name": get_config().get_user_name()}))


@cli.command(name='set-user-name')
@click.argument('name', default='')
def set_user_name_cmd(name):
    """Set the user's first name. Empty string clears it."""
    from src.config import get_config
    success = get_config().set_user_name(name)
    if success:
        print(json.dumps({"success": True, "user_name": name.strip()}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save user name"}))


@cli.command()
def get_storage_path():
    """Get the current custom storage path"""
    from src.config import get_config
    config = get_config()
    storage_path = config.get_storage_path()
    print(json.dumps({"storage_path": storage_path}))


@cli.command()
@click.argument('storage_path', default='')
def set_storage_path(storage_path):
    """Set custom storage path (empty to reset to default)"""
    from src.config import get_config
    config = get_config()
    success = config.set_storage_path(storage_path)
    if success:
        print(json.dumps({"success": True, "storage_path": storage_path}))
    else:
        print(json.dumps({"success": False, "error": "Failed to set storage path"}))


@cli.command()
def list_folders():
    """List all folders"""
    from src.folders import get_folders_manager
    mgr = get_folders_manager()
    print(json.dumps({"folders": mgr.list_folders()}))


@cli.command()
@click.argument('name')
@click.option('--color', default='#6366f1')
def create_folder(name, color):
    """Create a new folder"""
    from src.folders import get_folders_manager
    mgr = get_folders_manager()
    folder = mgr.create_folder(name, color)
    if folder:
        print(json.dumps({"success": True, "folder": folder}))
    else:
        print(json.dumps({"success": False, "error": "Failed to create folder"}))


@cli.command()
@click.argument('folder_id')
@click.argument('icon')
def update_folder_icon(folder_id, icon):
    """Update a folder's icon"""
    from src.folders import get_folders_manager
    mgr = get_folders_manager()
    success = mgr.update_icon(folder_id, icon)
    print(json.dumps({"success": success}))


@cli.command()
@click.argument('folder_id')
@click.argument('name')
def rename_folder(folder_id, name):
    """Rename a folder"""
    from src.folders import get_folders_manager
    mgr = get_folders_manager()
    success = mgr.rename_folder(folder_id, name)
    print(json.dumps({"success": success}))


@cli.command()
@click.argument('folder_ids', nargs=-1, required=True)
def reorder_folders(folder_ids):
    """Reorder folders by providing folder IDs in desired order"""
    from src.folders import get_folders_manager
    mgr = get_folders_manager()
    success = mgr.reorder_folders(list(folder_ids))
    print(json.dumps({"success": success}))


@cli.command()
@click.argument('folder_id')
def delete_folder(folder_id):
    """Delete a folder"""
    from src.folders import get_folders_manager
    mgr = get_folders_manager()
    success = mgr.delete_folder(folder_id)
    print(json.dumps({"success": success}))


@cli.command()
@click.argument('summary_file')
@click.argument('folder_id')
def add_meeting_to_folder(summary_file, folder_id):
    """Add a meeting to a folder"""
    from src.folders import get_folders_manager
    mgr = get_folders_manager()
    success = mgr.add_meeting_to_folder(Path(summary_file), folder_id)
    print(json.dumps({"success": success}))


@cli.command()
@click.argument('summary_file')
@click.argument('folder_id')
def remove_meeting_from_folder(summary_file, folder_id):
    """Remove a meeting from a folder"""
    from src.folders import get_folders_manager
    mgr = get_folders_manager()
    success = mgr.remove_meeting_from_folder(Path(summary_file), folder_id)
    print(json.dumps({"success": success}))


@cli.command()
def get_ai_provider():
    """Get all AI provider configuration"""
    from src.config import get_config
    config = get_config()

    result = {
        "ai_provider": config.get_ai_provider(),
        "remote_ollama_url": config.get_remote_ollama_url(),
        "cloud_api_url": config.get_cloud_api_url(),
        "cloud_api_key_set": bool(config.get_cloud_api_key()),
        "cloud_provider": config.get_cloud_provider(),
        "cloud_model": config.get_cloud_model(),
        # The local/remote Ollama summarisation model, so the UI can show the
        # model that's actually answering under ai_provider=local/remote
        # (cloud/adapter use cloud_model / the org's server-side model).
        "model": config.get_model(),
        "bedrock_region": config.get_bedrock_region(),
        "bedrock_inference_profile": config.get_bedrock_inference_profile(),
        "bedrock_supported_models": list(config.SUPPORTED_BEDROCK_MODELS),
    }
    print(json.dumps(result))


@cli.command()
@click.argument('provider')
def set_ai_provider(provider):
    """Set the AI provider (local, remote, or cloud)"""
    from src.config import get_config
    config = get_config()

    if provider not in config.VALID_AI_PROVIDERS:
        print(json.dumps({
            "success": False,
            "error": f"Invalid provider: {provider}. Must be one of: {', '.join(config.VALID_AI_PROVIDERS)}"
        }))
        return

    success = config.set_ai_provider(provider)
    if success:
        print(json.dumps({"success": True, "ai_provider": provider}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save AI provider setting"}))


@cli.command()
@click.argument('url')
def set_remote_ollama_url(url):
    """Set the remote Ollama server URL"""
    from src.config import get_config
    config = get_config()
    success = config.set_remote_ollama_url(url)
    if success:
        print(json.dumps({"success": True, "remote_ollama_url": url}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save remote Ollama URL"}))


@cli.command()
@click.argument('url')
@click.option('--provider', type=click.Choice(['custom', 'litellm']), default=None,
              help='The service the URL was entered for (default: the selected one)')
def set_cloud_api_url(url, provider):
    """Set the cloud API URL (http/https only; empty clears it). For a LiteLLM
    gateway the URL is stored as its OpenAI-compatible /v1 base."""
    from src.config import get_config
    from src.cloud_providers import InsecureGatewayUrl, is_http_url, normalize_gateway_url
    config = get_config()
    provider = provider or config.get_cloud_provider()
    url = (url or "").strip()
    if url:
        if not is_http_url(url):
            print(json.dumps({"success": False, "error": "The URL must start with http:// or https://."}))
            return
        if provider == "litellm":
            try:
                url = normalize_gateway_url(url)
            except ValueError as e:
                code = "insecure_url" if isinstance(e, InsecureGatewayUrl) else "invalid_url"
                print(json.dumps({"success": False, "error": str(e), "error_code": code}))
                return
    success = config.set_cloud_api_url(url, provider)
    if success:
        print(json.dumps({"success": True, "cloud_api_url": url}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save cloud API URL"}))


@cli.command()
@click.argument('provider')
def set_cloud_provider(provider):
    """Set the cloud provider type (openai, anthropic, bedrock, custom, openrouter or litellm)"""
    from src.config import get_config
    config = get_config()

    if provider not in config.VALID_CLOUD_PROVIDERS:
        print(json.dumps({
            "success": False,
            "error": f"Invalid cloud provider: {provider}. Must be one of: {', '.join(config.VALID_CLOUD_PROVIDERS)}"
        }))
        return

    success = config.set_cloud_provider(provider)
    if success:
        print(json.dumps({"success": True, "cloud_provider": provider}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save cloud provider"}))


@cli.command()
@click.argument('model')
@click.option('--provider', type=click.Choice(['litellm', 'openrouter']), default=None,
              help='The service the model was chosen for (default: the selected one)')
def set_cloud_model(model, provider):
    """Set the cloud model name"""
    from src.config import get_config
    config = get_config()
    success = config.set_cloud_model(model, provider)
    if success:
        print(json.dumps({"success": True, "cloud_model": model}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save cloud model"}))


@cli.command()
@click.argument('region')
def set_bedrock_region(region):
    """Set the AWS Bedrock region (e.g. us-east-1)"""
    from src.config import get_config
    config = get_config()
    success = config.set_bedrock_region(region)
    if success:
        print(json.dumps({"success": True, "bedrock_region": region}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save Bedrock region (empty?)"}))


@cli.command()
@click.argument('profile', required=False, default='')
def set_bedrock_inference_profile(profile):
    """Set the AWS Bedrock cross-region inference profile (empty clears)"""
    from src.config import get_config
    config = get_config()
    success = config.set_bedrock_inference_profile(profile)
    if success:
        print(json.dumps({"success": True, "bedrock_inference_profile": profile}))
    else:
        print(json.dumps({"success": False, "error": "Failed to save Bedrock inference profile"}))


@cli.command()
@click.argument('url')
def test_remote_ollama(url):
    """Test connection to a remote Ollama server"""
    try:
        import ollama as ollama_pkg
        client = ollama_pkg.Client(host=url)
        response = client.list()
        models = [getattr(m, 'model', '') for m in getattr(response, 'models', [])]
        print(json.dumps({"success": True, "models": models}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))


# Model families OpenAI's /models endpoint mixes in alongside chat models —
# embeddings, speech, image and moderation. Excluded so the Settings model
# picker only offers models that actually answer chat completions (#198).
# NB: no "search" marker — the *-search-preview models are chat-completion
# models (web-search-grounded). "search" is a substring of "deep-research", but
# those are excluded by their own marker below, so the two don't interfere.
_OPENAI_NON_CHAT_MARKERS = (
    "embedding", "whisper", "tts", "audio", "realtime",
    "moderation", "dall-e", "image", "transcribe", "codex",
)

# Reasoning tiers OpenAI serves ONLY through the Responses API, never
# chat.completions. Steno talks to client.chat.completions.create, so offering
# one of these would 400 at request time — they must be dropped from the picker
# even though they pass the gpt-/o\d gate. ``deep-research`` is a substring match
# (covers o3-deep-research, o4-mini-deep-research and their dated snapshots); the
# ``-pro`` tier (gpt-5-pro, …-pro-YYYY-MM-DD) is matched as a ``-pro`` segment so
# dated snapshots drop too without snagging unrelated names.
_OPENAI_RESPONSES_ONLY_MARKERS = ("deep-research",)
_OPENAI_RESPONSES_ONLY_RE = re.compile(r"-pro(?:-|$)")


def _is_openai_chat_model(model_id: str) -> bool:
    """True for OpenAI chat/reasoning models (``gpt-*``, the ``o<n>`` reasoning
    series, ``chatgpt-*``), excluding the non-chat families above and the
    Responses-only reasoning tiers (``*-pro``, ``*-deep-research``). ``gpt-`` and
    ``o\\d`` are prefix/pattern matches so newer releases (gpt-4.1, o4, …) keep
    showing up without a code change. Applied to the openai provider only —
    custom OpenAI-compatible endpoints use their own naming, so their lists are
    left unfiltered."""
    mid = model_id.lower()
    if not (
        mid.startswith("gpt-")
        or mid.startswith("chatgpt-")
        or re.match(r"o\d", mid)
    ):
        return False
    if any(marker in mid for marker in _OPENAI_NON_CHAT_MARKERS):
        return False
    if any(marker in mid for marker in _OPENAI_RESPONSES_ONLY_MARKERS):
        return False
    if _OPENAI_RESPONSES_ONLY_RE.search(mid):
        return False
    return True


@cli.command()
def test_cloud_api():
    """Test connection to the cloud API"""
    from src.config import get_config
    config = get_config()

    cloud_api_key = config.get_cloud_api_key()
    cloud_provider = config.get_cloud_provider()
    cloud_api_url = config.get_cloud_api_url()

    if cloud_provider == "litellm":
        # The virtual key is optional, so this branch runs before the key
        # check. A real (tiny) completion proves URL + key + model together.
        from src.cloud_providers import check_gateway_completion
        if config.cloud_api_key_withheld():
            print(json.dumps({"success": False, "error": "The service was changed meanwhile. Try again.", "error_code": "unknown"}))
            return
        print(json.dumps(check_gateway_completion(cloud_api_url, cloud_api_key, config.get_cloud_model())))
        return

    if not cloud_api_key:
        print(json.dumps({"success": False, "error": "No API key configured"}))
        return

    try:
        if cloud_provider == "anthropic":
            from anthropic import Anthropic
            client = Anthropic(api_key=cloud_api_key)
            # Lightweight test: list models
            models_page = client.models.list(limit=10)
            model_ids = [m.id for m in models_page.data]
            print(json.dumps({"success": True, "models": model_ids}))
        elif cloud_provider == "bedrock":
            # Bedrock doesn't expose a cheap list endpoint via the bearer-token
            # API surface (ListFoundationModels needs SigV4). The Settings UI
            # uses the curated SUPPORTED_BEDROCK_MODELS list directly, so the
            # only thing left to verify is "does the key + region actually
            # answer Converse?". Send a 1-token ping to the configured model.
            import urllib.request
            import urllib.error
            from src.summarizer import bedrock_converse_url
            region = config.get_bedrock_region()
            profile = config.get_bedrock_inference_profile()
            model_id = config.get_cloud_model()
            target = profile or model_id
            url = bedrock_converse_url(region, target)
            body = json.dumps({
                "messages": [{"role": "user", "content": [{"text": "hi"}]}],
                "inferenceConfig": {"maxTokens": 1},
            }).encode("utf-8")
            headers = {
                "content-type": "application/json",
                "authorization": f"Bearer {cloud_api_key}",
            }
            try:
                req = urllib.request.Request(url, data=body, headers=headers, method="POST")
                with urllib.request.urlopen(req, timeout=15) as resp:
                    resp.read()  # we only care about the status code
                # Surface the curated list as "models" so the UI's existing
                # dropdown wiring lights up after a successful test.
                print(json.dumps({
                    "success": True,
                    "models": list(config.SUPPORTED_BEDROCK_MODELS),
                }))
            except urllib.error.HTTPError as he:
                detail = ""
                try:
                    detail = he.read().decode("utf-8", errors="replace")[:300]
                except Exception:
                    # Best-effort error-detail extraction; must never mask the
                    # HTTPError we're about to report to the user.
                    pass
                print(json.dumps({
                    "success": False,
                    "error": f"Bedrock HTTP {he.code}: {detail or he.reason}",
                }))
        elif cloud_provider == "openrouter":
            print(json.dumps(_test_openrouter_key(cloud_api_key)))
        else:
            from openai import OpenAI
            from src.cloud_providers import openai_client_kwargs
            client = OpenAI(**openai_client_kwargs(cloud_provider, cloud_api_key, cloud_api_url))
            models = client.models.list()
            # Newest first so current chat models lead the Settings dropdown.
            # OpenAI returns ~50+ models in arbitrary order, mixing in
            # embeddings/audio/image/moderation; the old unfiltered [:10] slice
            # crowded those in and pushed newer chat models off the end (#198).
            # Keep only chat/reasoning models for the openai provider; custom
            # OpenAI-compatible endpoints keep every model (unknown naming).
            entries = sorted(
                models.data,
                key=lambda m: getattr(m, "created", 0) or 0,
                reverse=True,
            )
            if cloud_provider == "openai":
                entries = [m for m in entries if _is_openai_chat_model(m.id)]
            model_ids = [m.id for m in entries[:25]]
            print(json.dumps({"success": True, "models": model_ids}))
    except Exception as e:
        from src.cloud_providers import classify_cloud_error
        print(json.dumps({
            "success": False,
            "error": str(e),
            "error_code": classify_cloud_error(str(e)),
        }))


@cli.command()
def list_cloud_models():
    """List the models the configured LiteLLM gateway offers.

    Calls GET <gateway URL>/models on the configured gateway only. A failure
    comes back with an error_code so the UI can fall back to typing a name."""
    from src.config import get_config
    from src.cloud_providers import list_gateway_models
    config = get_config()
    provider = config.get_cloud_provider()
    if provider != "litellm":
        print(json.dumps({
            "success": False,
            "error": f"Model listing is only for a LiteLLM gateway, not {provider}.",
            "error_code": "unknown",
        }))
        return
    if config.cloud_api_key_withheld():
        print(json.dumps({"success": False, "error": "The service was changed meanwhile. Try again.", "error_code": "unknown"}))
        return
    print(json.dumps(list_gateway_models(config.get_cloud_api_url(), config.get_cloud_api_key())))


def _test_openrouter_key(api_key, urlopen=None):
    """Verify an OpenRouter key and pick the models to offer.

    OpenRouter's /models catalogue is public, so listing it proves nothing about
    the key. /key is authenticated: a 401 there is a bad key. The catalogue is
    then used only to drop curated picks OpenRouter no longer serves.
    ``urlopen`` is injectable for tests."""
    import urllib.error
    import urllib.request
    from src.cloud_providers import (
        OPENROUTER_BASE_URL,
        OPENROUTER_HEADERS,
        available_recommended,
        classify_cloud_error,
    )
    open_url = urlopen or urllib.request.urlopen
    headers = {"authorization": f"Bearer {api_key}", **OPENROUTER_HEADERS}
    try:
        req = urllib.request.Request(f"{OPENROUTER_BASE_URL}/key", headers=headers)
        with open_url(req, timeout=15) as resp:
            key_info = json.loads(resp.read().decode("utf-8") or "{}").get("data") or {}
    except urllib.error.HTTPError as he:
        detail = ""
        try:
            detail = he.read().decode("utf-8", errors="replace")[:300]
        except Exception:
            # Best-effort detail; never mask the HTTP status being reported.
            pass
        message = f"OpenRouter HTTP {he.code}: {detail or he.reason}"
        return {"success": False, "error": message, "error_code": classify_cloud_error(message)}
    except Exception as e:
        return {"success": False, "error": str(e), "error_code": classify_cloud_error(str(e))}

    live_ids = []
    try:
        req = urllib.request.Request(f"{OPENROUTER_BASE_URL}/models", headers=headers)
        with open_url(req, timeout=15) as resp:
            catalogue = json.loads(resp.read().decode("utf-8") or "{}")
        live_ids = [m.get("id") for m in catalogue.get("data") or [] if isinstance(m, dict)]
    except Exception:
        # The key already checked out; a catalogue hiccup only means we offer
        # the curated list unfiltered.
        live_ids = []

    result = {"success": True, "models": available_recommended(live_ids)}
    remaining = key_info.get("limit_remaining") if isinstance(key_info, dict) else None
    if isinstance(remaining, (int, float)) and remaining <= 0:
        # The key is valid but has a spending limit already used up. Report it
        # as a warning rather than a failure: free models still answer.
        result["warning"] = "no_credit"
    return result


@cli.command()
def download_whisper_model():
    """Download the Whisper transcription model"""
    print("Downloading Whisper model...")

    try:
        from pywhispercpp.model import Model as WhisperCppModel

        from src.config import get_config
        from src.whisper_models import ensure_model, model_file_path
        model_size = get_config().get_whisper_model()
        # Downloaded from the pinned URL and checked against its SHA-256;
        # passing the name to pywhispercpp would fetch an unverified copy.
        ok, _ = ensure_model(
            model_size, lambda pct, *_: print(f"Downloading {pct}%", flush=True),
        )
        if not ok:
            raise RuntimeError(f"{model_size} is missing or failed verification")
        WhisperCppModel(str(model_file_path(model_size)))
        print("SUCCESS: Whisper model ready")

    except Exception as e:
        print(f"ERROR: Failed to download Whisper model: {e}")
        import sys
        sys.exit(1)


@cli.command()
@click.argument('model_name')
def check_model(model_name):
    """Check if a model is installed in Ollama (uses HTTP API)."""
    from src.config import get_config
    config = get_config()
    provider = config.get_ai_provider()

    if provider == "remote":
        remote_url = config.get_remote_ollama_url()
        if not remote_url:
            print(json.dumps({"installed": False, "model": model_name, "error": "No remote URL configured"}))
            return
        try:
            import ollama as ollama_pkg
            client = ollama_pkg.Client(host=remote_url)
            response = client.list()
            models = getattr(response, 'models', []) or []
            model_names = [getattr(m, 'model', '') for m in models]
            installed = model_name in model_names
            print(json.dumps({"installed": installed, "model": model_name}))
        except Exception as e:
            print(json.dumps({"installed": False, "model": model_name, "error": str(e)}))
    else:
        from src.ollama_manager import start_ollama_server
        start_ollama_server()
        try:
            import ollama
            response = ollama.list()
            models = getattr(response, 'models', []) or []
            model_names = [getattr(m, 'model', '') for m in models]
            installed = model_name in model_names
            print(json.dumps({"installed": installed, "model": model_name}))
        except Exception as e:
            print(json.dumps({"installed": False, "model": model_name, "error": str(e)}))


@cli.command()
@click.argument('model_name')
def pull_model(model_name):
    """Download an Ollama model (uses HTTP API)."""
    from src.ollama_manager import start_ollama_server
    start_ollama_server()
    try:
        import ollama
        # Ollama models are made of several blobs (weights, params, tokenizer,
        # ...), each streamed as its own 0-100% phase with a distinct status
        # string -- without a marker, the percentage appearing to "restart"
        # reads as a second, unrelated download. seen_statuses tracks which
        # weighted (total>0) phases have already started so blob_index only
        # advances on a genuinely new one, not on every repeated tick of the
        # same blob.
        seen_statuses = set()
        blob_index = 0
        for progress in ollama.pull(model_name, stream=True):
            status = getattr(progress, 'status', '') or ''
            total = getattr(progress, 'total', 0) or 0
            completed = getattr(progress, 'completed', 0) or 0
            if total > 0:
                if status not in seen_statuses:
                    seen_statuses.add(status)
                    blob_index += 1
                pct = int(completed / total * 100)
                # Byte counts and the blob/part index are appended in a
                # machine-parseable suffix, on the SAME line as the
                # percentage (not a separate print), so the renderer can
                # compute a live transfer rate and part label without either
                # ever desyncing from the percentage it corresponds to.
                print(f"{status} {pct}% ({completed}/{total}) [Part {blob_index}]", flush=True)
            elif status:
                print(status, flush=True)
        print(json.dumps({"success": True, "model": model_name}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))


@cli.command(name='verify-model')
@click.argument('model_name')
def verify_model(model_name):
    """Smoke-test a just-pulled model with a 1-token chat call (uses HTTP API).

    Used only by the Settings "switch to faster build" flow, to prove an
    MLX/NVFP4 tag actually loads and responds before offering to delete the
    old GGUF build. A generous timeout accounts for MLX cold-load (several
    seconds after a fresh pull, per local benchmarking) -- a slow-but-working
    model must not be reported as a failure.
    """
    from src.ollama_manager import start_ollama_server
    start_ollama_server()
    try:
        import ollama
        client = ollama.Client(timeout=90)
        client.chat(
            model=model_name,
            messages=[{"role": "user", "content": "hi"}],
            options={"num_predict": 1},
        )
        print(json.dumps({"success": True, "error": None}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))


@cli.command(name='delete-model')
@click.argument('model_name')
def delete_model(model_name):
    """Delete a locally-pulled Ollama model (uses HTTP API).

    Called by the Settings "switch to faster build" flow (the old GGUF tag,
    after its NVFP4 sibling has been pulled and verified) and by the general
    "delete this model to free up disk space" action (either the GGUF id or
    its NVFP4 sibling) -- never a tag currently in active use. Restricted to
    supported GGUF ids and their NVFP4 siblings: this is a destructive
    IPC-reachable operation, so it must not delete an arbitrary
    caller-supplied model name.
    """
    from src.config import get_config, Config

    allowed = set(get_config().list_supported_models()) | set(Config._MLX_EQUIVALENTS.values())
    if model_name not in allowed:
        print(json.dumps({"success": False, "error": f"Refusing to delete unsupported model: {model_name}"}))
        return
    try:
        import ollama
        # On a Mac with too little memory for NVFP4, Settings offers the
        # selected model's unused build: never the one the summarizer runs,
        # whatever it asked for (a dialog opened before the selected model
        # was known, say). After "Set up notes later" nothing runs yet.
        # Only a build of the configured model can be the one that runs, so
        # Ollama is asked only for those. If it cannot answer, it cannot
        # delete either: the same error is reported.
        config = get_config()
        configured = config.get_model()
        builds = {configured, Config._MLX_EQUIVALENTS.get(configured), Config._MLX_TO_GGUF.get(configured)}
        if model_name in builds and _protected_low_memory_tag(config) == model_name:
            print(json.dumps({"success": False, "error": f"Refusing to delete the model in use: {model_name}"}))
            return
        ollama.delete(model=model_name)
        print(json.dumps({"success": True, "error": None}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))


def pick_installed_supported_model(installed_names, preferred, supported_order, deprecated=()):
    """Pick the best already-installed supported Ollama model id, or None (#123).

    Args:
        installed_names: model ids the connected Ollama reports via /api/tags.
        preferred: ids to try first, in order — the configured model, then the
            packaged default. Honours "prefer the configured default if present".
        supported_order: the supported registry keys, ascending by capability
            (config.SUPPORTED_MODELS order); the fall-through when no preferred
            id is installed.
        deprecated: supported ids flagged deprecated — chosen only as a last
            resort so a live model always wins over a retired one.

    Returns the id to reuse, or None when nothing supported is installed (the
    caller then pulls the default).
    """
    installed = set(installed_names)
    supported = set(supported_order)
    dep = set(deprecated)
    for cand in preferred:
        if cand and cand in supported and cand in installed:
            return cand
    for cand in supported_order:
        if cand in installed and cand not in dep:
            return cand
    for cand in supported_order:
        if cand in installed and cand in dep:
            return cand
    return None


@cli.command(name='resolve-setup-model')
def resolve_setup_model():
    """Report an already-installed supported model so first-run setup can skip a
    redundant download (#123).

    Prints {"installed": "<model-id>"} when the connected Ollama already has a
    supported model, else {"installed": null}. Never pulls — the caller decides
    whether to download. Uses the HTTP API (ollama package), not the binary.
    """
    from src.config import get_config, Config
    from src.ollama_manager import start_ollama_server
    from src.config import is_apple_silicon, is_low_memory_mac

    result = {"installed": None, "pull_target": Config.DEFAULT_MODEL}
    try:
        start_ollama_server()
        import ollama
        resp = ollama.list()
        installed = {
            getattr(m, 'model', '') or ''
            for m in (getattr(resp, 'models', None) or [])
        }
        installed.discard('')
        config = get_config()
        deprecated = [
            mid for mid, meta in Config.SUPPORTED_MODELS.items()
            if meta.get('deprecated')
        ]
        # Canonicalize any already-installed MLX tag back to its GGUF id so an
        # Apple-Silicon machine that only has e.g. gemma4:e2b-nvfp4 (from a
        # prior manual switch) is still recognised as "has a supported model".
        # Also matches an NVFP4 tag with extra detail Ollama appended after
        # it (the same fuzzy pattern list_models() uses for GGUF ids below,
        # e.g. "deepseek-r1:14b" matching "deepseek-r1:14b-qwen-distill-q4_K_M")
        # -- an exact dict lookup alone would miss that and cause a redundant
        # re-download here even though list_models() already recognises it.
        def _canonicalize_mlx_tag(name):
            if name in Config._MLX_TO_GGUF:
                return Config._MLX_TO_GGUF[name]
            for mlx_tag, gguf_id in Config._MLX_TO_GGUF.items():
                if name.startswith(mlx_tag + '-'):
                    return gguf_id
            return name

        # A Mac with too little memory runs the GGUF build (see
        # is_low_memory_mac): an NVFP4 build there does not count as installed.
        low_memory = is_low_memory_mac()
        canonical_installed = (
            installed if low_memory else {_canonicalize_mlx_tag(name) for name in installed}
        )
        result["installed"] = pick_installed_supported_model(
            installed_names=canonical_installed,
            preferred=[config.get_model(), Config.DEFAULT_MODEL],
            supported_order=list(Config.SUPPORTED_MODELS.keys()),
            deprecated=deprecated,
        )
        result["pull_target"] = (
            Config._MLX_EQUIVALENTS.get(Config.DEFAULT_MODEL, Config.DEFAULT_MODEL)
            if is_apple_silicon() and not low_memory
            else Config.DEFAULT_MODEL
        )
    except Exception as e:
        result["error"] = str(e)
    print(json.dumps(result))


def _http_only_opener():
    """A urllib opener that refuses redirects to anything but http(s)."""
    import urllib.error
    import urllib.parse
    import urllib.request

    class HttpOnlyRedirectHandler(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            if urllib.parse.urlparse(newurl).scheme not in ("http", "https"):
                raise urllib.error.HTTPError(
                    req.full_url, code, "redirect to a non-HTTP URL refused", headers, fp)
            return super().redirect_request(req, fp, code, msg, headers, newurl)

    return urllib.request.build_opener(HttpOnlyRedirectHandler)


@cli.command(name='check-adapter')
@click.argument('url')
def check_adapter_cmd(url: str):
    """Probe an adapter's /health over HTTPS using the bundle's stdlib SSL stack.

    Diagnostic for the customer-side trust-store issue where the
    PyInstaller bundle's compiled-in CA paths don't exist on the host.
    Prints OK on a successful TLS handshake or the underlying SSL/HTTP
    error so support can paste it into a ticket.
    """
    import urllib.error
    import urllib.parse

    try:
        parsed = urllib.parse.urlparse(url)
    except ValueError:
        parsed = None
    if parsed is None or parsed.scheme not in ("http", "https") or not parsed.hostname:
        print(f"FAIL {url}")
        print("Invalid URL: only http and https URLs are supported")
        sys.exit(1)

    url = url.rstrip('/') + '/health'
    try:
        with _http_only_opener().open(url, timeout=10) as resp:
            body = resp.read().decode('utf-8', errors='replace')
        print(f"OK {resp.status} {url}")
        print(body)
    except urllib.error.URLError as e:
        print(f"FAIL {url}")
        print(f"  reason: {e.reason}")
        sys.exit(1)
    except Exception as e:
        print(f"FAIL {url}")
        print(f"  error: {e}")
        sys.exit(1)


@cli.command(name='spike-parakeet')
def spike_parakeet_cmd():
    """Run the Parakeet TDT v3 spike from inside the bundled binary.

    Equivalent to ``python scripts/spike_parakeet.py`` but reachable from the
    PyInstaller bundle — that's the run that matters for proving MLX +
    parakeet-mlx survive the hardened runtime + codesign.
    """
    try:
        # Adjust sys.path so the dev-mode invocation finds scripts/ without
        # the user having to set PYTHONPATH. In a PyInstaller bundle the
        # script lives at sys._MEIPASS/scripts/ (datas=('scripts','scripts')
        # would be required to ship it — but we just inline the spike here
        # so the bundle doesn't need extra data files).
        from scripts.spike_parakeet import main as spike_main
    except ImportError:
        # PyInstaller bundle: the scripts/ tree isn't copied in (datas don't
        # include it). Re-import the spike logic inline by exec'ing the file
        # if it's beside us, otherwise just import the modules directly and
        # run the equivalent loop here.
        import importlib
        try:
            mod = importlib.import_module('scripts.spike_parakeet')
            spike_main = mod.main
        except ImportError:
            click.echo(
                json.dumps({
                    "event": "error",
                    "stage": "import_spike",
                    "message": "scripts/spike_parakeet.py not bundled; "
                               "run the dev-mode invocation instead."
                }),
                err=True,
            )
            sys.exit(2)
    # The spike imports parakeet_mlx directly; the bundle has no librosa.
    from src._mel import install_librosa_shim
    install_librosa_shim()
    sys.exit(spike_main())


if __name__ == '__main__':
    import multiprocessing
    multiprocessing.freeze_support()
    cli()
