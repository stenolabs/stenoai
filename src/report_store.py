# src/report_store.py
"""Per-meeting report storage independent of the note's on-disk format.

Real meetings are saved as `<stem>_summary.md` (markdown + YAML frontmatter);
older/reprocessed ones may be `<stem>_summary.json`. Generated template reports
and the active-report pointer live in a SIDECAR `<stem>_reports.json`, so the
report feature works on both formats without touching the canonical note file.
"""
import json
import os
from datetime import datetime
from pathlib import Path

from src.note_sections import transcript_line, user_notes_line


def sidecar_path(meeting_path) -> Path:
    p = Path(meeting_path)
    name = p.name
    for suf in ("_summary.md", "_summary.json"):
        if name.endswith(suf):
            return p.with_name(name[: -len(suf)] + "_reports.json")
    # Fallback: strip extension only.
    return p.with_name(p.stem + "_reports.json")


class SidecarUnreadable(Exception):
    """The reports sidecar exists but could not be read or set aside.

    Every caller of load_sidecar goes on to write the sidecar back. Handing it
    an empty one when the file is merely unreadable right now (a lock, a
    permission, a share that dropped) would make that write replace every
    saved report and every "Standard" backup with the one new entry. So the
    load refuses instead, and the caller reports the failure.
    """


def _empty_sidecar() -> dict:
    return {"reports": [], "active_report": None}


def _create_corrupt_copy(sp: Path):
    """Reserve a new file for the copy: `<name>.corrupt-<YYYYmmddHHMMSS>`, with
    `-1`, `-2`, ... when that one exists. Exclusive, so neither an earlier copy
    nor whatever a link of that name points at is written to; 0600, because it
    holds what the sidecar holds. app/main.js finds the copies by this name
    when the note is deleted."""
    stamp = datetime.now().strftime("%Y%m%d%H%M%S")
    for n in range(100):
        copy = sp.with_name(f"{sp.name}.corrupt-{stamp}" + (f"-{n}" if n else ""))
        try:
            return copy, os.open(copy, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
        except FileExistsError:
            continue
    raise FileExistsError(f"no free name for a copy of {sp.name}")


def _set_corrupt_aside(sp: Path, raw: bytes, why: str) -> None:
    """Keep a copy of the unparseable sidecar before the caller's save
    replaces it: the reports may still be recoverable by hand from it. If the
    copy cannot be written, refuse rather than let the save destroy the only
    one."""
    copy = None
    try:
        copy, fd = _create_corrupt_copy(sp)
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
    except OSError as e:
        if copy is not None:
            try:
                copy.unlink()  # this run's own, incomplete copy
            except OSError:
                pass
        raise SidecarUnreadable(
            f"{sp.name} is not valid ({why}) and could not be backed up: {e}"
        ) from e


def check_sidecar_readable(meeting_path) -> None:
    """Raise SidecarUnreadable when the sidecar is there but cannot be read
    right now. Changes nothing and makes no copy, for a caller that has long
    work to do before it loads the sidecar."""
    _read_sidecar_bytes(sidecar_path(meeting_path))


def _read_sidecar_bytes(sp: Path):
    try:
        return sp.read_bytes()
    except FileNotFoundError:
        return None
    except OSError as e:
        raise SidecarUnreadable(f"{sp.name} could not be read: {e}") from e


def load_sidecar(meeting_path) -> dict:
    """The meeting's reports sidecar, or an empty one when there is none.

    Raises SidecarUnreadable when the file is there but cannot be read. A
    file that reads but does not parse is copied to `<name>.corrupt-<stamp>`
    first and then treated as empty."""
    sp = sidecar_path(meeting_path)
    raw = _read_sidecar_bytes(sp)
    if raw is None:
        return _empty_sidecar()
    try:
        data = json.loads(raw.decode("utf-8"))
    except ValueError as e:  # JSONDecodeError and UnicodeDecodeError
        _set_corrupt_aside(sp, raw, str(e))
        return _empty_sidecar()
    if not isinstance(data, dict):
        _set_corrupt_aside(sp, raw, "root is not an object")
        return _empty_sidecar()
    # Normalize TYPES, not just presence: a hand-edited or partially-written
    # sidecar could carry a non-list `reports` or a non-string
    # `active_report`, which would break iteration/append downstream.
    # setdefault only fills missing keys, so coerce here.
    reports = data.get("reports")
    if reports is not None and not isinstance(reports, list):
        # Whatever was there is about to be dropped; keep the file as it was.
        _set_corrupt_aside(sp, raw, "reports is not a list")
    data["reports"] = reports if isinstance(reports, list) else []
    active = data.get("active_report")
    data["active_report"] = active if isinstance(active, str) else None
    return data


def save_sidecar(meeting_path, sidecar: dict) -> None:
    from src.config import _atomic_write_json
    _atomic_write_json(sidecar_path(meeting_path), sidecar)


def _split_frontmatter(text: str):
    """Return (frontmatter_dict, body). Frontmatter is the first --- ... --- block."""
    fm: dict[str, str | None] = {}
    body = text
    if text.startswith("---"):
        end = text.find("\n---", 3)
        if end != -1:
            block = text[3:end].strip("\n")
            body = text[end + 4:].lstrip("\n")
            for line in block.splitlines():
                if ":" in line:
                    k, _, v = line.partition(":")
                    v = v.strip()
                    # Coerce the serialised-None forms to real None (in ONE
                    # place, for every consumer): the writer emits missing values
                    # as unquoted `null`, and an empty value reads back as "".
                    # Leaving them as the truthy strings "null"/"" would make a
                    # provenance key like detected_language look engine-backed and
                    # wrongly pin an auto/Parakeet note's language (#283). Mirrors
                    # _parse_meeting_markdown's null handling.
                    if v == "null" or v == "":
                        fm[k.strip()] = None
                    else:
                        fm[k.strip()] = v.strip('"')
    return fm, body


def _split_md_sections(body: str):
    """Return (summary_markdown, transcript, notes) from a meeting .md body."""
    lines = body.split("\n")
    notes_at = user_notes_line(lines)
    notes = "\n".join(lines[notes_at + 1:]).strip() or None
    transcript_at = transcript_line(lines)
    if transcript_at == -1:
        return "\n".join(lines[:notes_at]).strip(), "", notes
    transcript = "\n".join(lines[transcript_at + 1:notes_at]).strip()
    return "\n".join(lines[:transcript_at]).strip(), transcript, notes


def read_meeting(meeting_path) -> dict:
    """Format-agnostic view used by report generation."""
    p = Path(meeting_path)
    text = p.read_text(encoding="utf-8")
    if p.suffix == ".json":
        d = json.loads(text)
        from src import reports as _reports
        summary_md = _reports.structured_to_markdown(
            d.get("summary", ""), d.get("discussion_areas", []),
            d.get("key_points", []), d.get("action_items", []),
        )
        si = d.get("session_info", {}) or {}
        ds = si.get("duration_seconds")
        return {
            "transcript": d.get("transcript", "") or d.get("diarised_text", "") or "",
            "notes": d.get("user_notes"),
            "language": si.get("output_language") or si.get("language"),
            # Provenance of the persisted language, for the recovery paths to
            # decide whether it was pin-/engine-backed (trustworthy) or a bare
            # fallback (#283). Markdown front matter never stored these, so they
            # are None there - which is the correct "unprovable" signal.
            "configured_language": si.get("configured_language"),
            "detected_language": si.get("detected_language"),
            "duration_minutes": si.get("duration_minutes") or (int(ds / 60) if ds else None),
            "summary_markdown": summary_md,
        }
    fm, body = _split_frontmatter(text)
    summary_md, transcript, notes = _split_md_sections(body)
    ds = fm.get("duration_seconds")
    return {
        "transcript": transcript,
        "notes": notes,
        "language": fm.get("language"),
        "configured_language": fm.get("configured_language"),
        "detected_language": fm.get("detected_language"),
        "duration_minutes": (int(ds) // 60) if (ds and str(ds).isdigit()) else None,
        "summary_markdown": summary_md,
    }
