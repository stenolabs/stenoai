"""
Configuration management for StenoAI.

Handles storing and loading user preferences like model selection.
"""

import copy
import errno
import hashlib
import hmac
import ipaddress
import json
import logging
import math
import os
import platform
import re
import shutil
import stat
import sys
import tempfile
import time
import unicodedata
import urllib.parse
import uuid
from pathlib import Path
from typing import Optional, Dict, Any

import filelock

from src.whisper_models import SUPPORTED_WHISPER_MODELS as _WHISPER_REGISTRY
from src import templates as _templates
from src.speaker_schema import validate_display_name, validate_embedding

logger = logging.getLogger(__name__)

# AWS region shape: <code>[-gov]-<name>-<digit(s)>, e.g. us-east-1, eu-west-2,
# us-gov-west-1, cn-northwest-1. Centralised here (not just format-checked at
# one call site) because both this config layer and bedrock_converse_url()
# (src/summarizer.py, which imports this) must agree — a region string
# crafted to redirect the request via `user@host` URL syntax (e.g.
# "x@127.0.0.1:8443/") has to be rejected by both, not just whichever one an
# attacker didn't think to route around. See issue #299.
#
# Match with fullmatch() (never match()+"$" — "$" alone still allows a
# trailing "\n"). Digits are [0-9], not \d — \d is Unicode-aware by default
# and would accept visually-similar non-ASCII digits (e.g. Arabic-Indic "١").
BEDROCK_REGION_RE = re.compile(r"[a-z]{2}(-gov)?-[a-z]+-[0-9]{1,2}")

OPENAI_ASR_DEFAULT_URL = "https://api.openai.com/v1"


def _legacy_openai_asr_snapshot_digest(config: Dict[str, Any]) -> Optional[str]:
    """Digest the exact legacy credential snapshot without exposing its key.

    Electron reads the same two fields once before invoking the cleanup CLI.
    The digest lets the CLI prove that neither the plaintext key nor its
    endpoint value changed in the intervening time, without putting the key in
    argv, stdout, or logs. Keep its versioned UTF-16BE framing aligned with
    ``legacyCredentialSnapshotDigest`` in app/openai-asr-key-store.js.
    """
    raw_legacy_key = config.get("openai_asr_api_key")
    # This is deliberately a raw snapshot, not Python's whitespace
    # normalisation. Electron uses the same raw string for its SHA-256 value;
    # a non-empty but invalid old key still needs CAS-bound deletion, while
    # only Electron's separately validated normalised key can reach
    # safeStorage.
    if not isinstance(raw_legacy_key, str) or raw_legacy_key == "":
        return None
    api_url = config.get("openai_asr_api_url", OPENAI_ASR_DEFAULT_URL)
    if not isinstance(api_url, str):
        api_url = None
    # JavaScript strings are UTF-16 code units and can contain unpaired
    # surrogates. ``surrogatepass`` gives Python the identical code-unit bytes
    # so every non-empty raw JSON string remains eligible for CAS cleanup.
    def append_string(canonical: bytearray, value: str) -> None:
        encoded = value.encode("utf-16-be", "surrogatepass")
        code_units = len(encoded) // 2
        if code_units > 0xFFFFFFFF:
            raise ValueError("Legacy credential snapshot is too large")
        canonical.extend(code_units.to_bytes(4, "big"))
        canonical.extend(encoded)

    canonical = bytearray(b"stenoai:legacy-openai-asr-snapshot:v1\0")
    canonical.append(1)
    append_string(canonical, raw_legacy_key)
    if api_url is None:
        canonical.append(0)
    else:
        canonical.append(1)
        append_string(canonical, api_url)
    return hashlib.sha256(canonical).hexdigest()


def _redact_url_credentials(value: object) -> str:
    """Never echo a user-controlled endpoint into diagnostics."""
    return "[redacted-url]"


# Plain HTTP is accepted only for endpoints on this machine or a private
# network (LAN, VPN, Tailscale's 100.64.0.0/10), where a self-hosted
# Whisper server often has no certificate (#584). Public hosts keep the HTTPS
# requirement: the request carries the recording and an API key. Link-local
# (169.254.0.0/16, fe80::/10) stays excluded, it is where cloud metadata
# services live. app/openai-asr-key-store.js mirrors this list.
_PRIVATE_HTTP_NETWORKS = tuple(
    ipaddress.ip_network(net)
    for net in (
        "127.0.0.0/8",
        "10.0.0.0/8",
        "172.16.0.0/12",
        "192.168.0.0/16",
        "100.64.0.0/10",
        "::1/128",
        "fc00::/7",
    )
)
_PRIVATE_HTTP_SUFFIXES = (".local", ".home.arpa", ".internal", ".lan")
_DNS_LABEL = re.compile(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")


def is_private_http_address(value: str) -> bool:
    """True for an IP address plain HTTP may reach: loopback or a private network.

    Used both for the configured host and, at connect time, for every address
    a host name resolves to (src/transcriber.py), so a name can only ever
    reach these networks. Link-local, IPv4-mapped and scoped addresses fail.
    """
    if "%" in value:
        return False
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        return False
    return any(address in net for net in _PRIVATE_HTTP_NETWORKS)


def _is_numeric_host_form(hostname: str) -> bool:
    """True for anything a resolver reads as an IPv4 number.

    inet_aton-style parsers accept 0x08080808, 127.1, 0177.0.0.1 and
    2130706433 as addresses. Only canonical dotted-quad is allowed, so treat
    every other numeric spelling as ambiguous: a label that is all digits or
    starts with 0x makes the whole host numeric to such a parser.
    """
    return any(
        label.isdigit() or re.fullmatch(r"0x[0-9a-f]*", label)
        for label in hostname.split(".")
    )


def _is_private_http_host(hostname: str) -> bool:
    """True for a host that plain HTTP may be configured for.

    ``hostname`` is urlsplit's lowercase hostname (IPv6 without brackets).
    An IP literal must be canonical (as ``ipaddress`` prints it) and private.
    A name must be ``localhost``, a single label (``gpu-box``) or end in a
    private-use suffix, with valid DNS labels. The form is only the first
    gate: every connection re-checks each address the name resolves to and
    connects to that checked address (see is_private_http_address).
    """
    if hostname == "localhost":
        return True
    try:
        address = ipaddress.ip_address(hostname)
    except ValueError:
        address = None
    if address is not None:
        return str(address) == hostname and is_private_http_address(hostname)
    if _is_numeric_host_form(hostname):
        return False
    labels = hostname.split(".")
    if not all(_DNS_LABEL.match(label) for label in labels):
        return False
    if len(labels) == 1:
        return True
    # Every label is non-empty, so a match always has a name before the suffix.
    return hostname.endswith(_PRIVATE_HTTP_SUFFIXES)


def _is_plausible_a_label(label: str) -> bool:
    """False for an xn-- label that is not real Punycode (xn--a, xn--).

    Python's idna codec encodes such labels unchecked, while WHATWG URL in
    Electron rejects them. The full IDNA2008 rules stay with Electron; this
    only refuses labels that cannot decode to non-ASCII text.
    """
    if not label.startswith("xn--"):
        return True
    try:
        decoded = label[4:].encode("ascii").decode("punycode")
    except UnicodeError:
        return False
    return (
        bool(decoded)
        and any(ord(char) > 0x7F for char in decoded)
        and all(ord(char) >= 0xA0 or char.isalnum() or char == "-" for char in decoded)
    )


def _normalise_openai_asr_api_url(value: object) -> Optional[str]:
    """Return a safe endpoint or None; legacy config must fail closed."""
    if not isinstance(value, str) or not value.strip():
        return None
    # urlsplit() represents a bare trailing '?' or '#' exactly like no query
    # or fragment at all. Electron rejects those delimiters before argv is
    # built, so reject them here as well rather than accepting a divergent
    # direct-CLI configuration path.
    raw_value = value.strip()
    if (
        "?" in raw_value
        or "#" in raw_value
        or "\\" in raw_value
        or not raw_value.isascii()
        or any(ord(char) < 33 or ord(char) > 126 for char in raw_value)
    ):
        return None
    try:
        parsed = urllib.parse.urlsplit(raw_value)
    except ValueError:
        return None
    scheme = parsed.scheme.lower()
    hostname = (parsed.hostname or "").lower()
    if not hostname or parsed.username is not None or parsed.password is not None:
        return None
    # Brackets are only for IPv6 literals; urlsplit would also unwrap an
    # IPvFuture form such as [v1.local], which Electron rejects.
    if "[" in parsed.netloc:
        try:
            ipaddress.IPv6Address(hostname)
        except ValueError:
            return None
    # Electron and _openai_asr_api_origin both need a valid IDNA host.
    try:
        hostname.encode("idna")
    except UnicodeError:
        return None
    if not all(_is_plausible_a_label(label) for label in hostname.split(".")):
        return None
    # Characters WHATWG percent-encodes in a path (newer parsers include '^')
    # would make Electron's copy of the URL differ from this one.
    if any(char in '"<>`{}^' for char in parsed.path):
        return None
    # WHATWG URL resolves dot segments (/a/../v1, %2e) and urllib does not, so
    # reject them rather than let the stored and the requested path differ.
    if any(
        segment.lower().replace("%2e", ".") in (".", "..")
        for segment in parsed.path.split("/")
    ):
        return None
    try:
        port = parsed.port
    except ValueError:
        return None
    if scheme == "http" and _is_private_http_host(hostname):
        pass
    elif scheme != "https":
        return None
    # Base endpoints are non-secret config. Query strings and fragments can be
    # signed credentials and would otherwise land in config.json, argv and
    # logs, so reject every one rather than maintaining a credential-name
    # denylist that providers can outgrow.
    if parsed.query or parsed.fragment:
        return None
    canonical_host = hostname
    if ":" in canonical_host:
        canonical_host = f"[{canonical_host}]"
    default_port = (scheme == "https" and port == 443) or (scheme == "http" and port == 80)
    canonical_netloc = canonical_host if port is None or default_port else f"{canonical_host}:{port}"
    return urllib.parse.urlunsplit((scheme, canonical_netloc, parsed.path.rstrip("/"), "", ""))


def _normalise_openai_asr_model(value: object) -> Optional[str]:
    """Return a bounded argv-safe provider model identifier or None."""
    if not isinstance(value, str):
        return None
    model = value.strip()
    if (
        not model
        or len(model) > 256
        or model.startswith("-")
        or not model.isascii()
        or any(ord(char) < 33 or ord(char) > 126 for char in model)
    ):
        return None
    return model


def _openai_asr_api_origin(value: object) -> Optional[str]:
    """Return the canonical scheme/host/port origin of a safe ASR endpoint.

    This deliberately starts from the normalised endpoint representation so a
    credential cannot become valid for a URL that the normal configuration
    path would reject.  It mirrors WHATWG URL's origin shape used by Electron:
    lowercase scheme/host and no explicit default port.
    """
    normalised = _normalise_openai_asr_api_url(value)
    if normalised is None:
        return None
    try:
        parsed = urllib.parse.urlsplit(normalised)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError:
        return None
    if not hostname:
        return None
    try:
        hostname = hostname.encode("idna").decode("ascii").lower()
    except UnicodeError:
        return None
    host = f"[{hostname}]" if ":" in hostname else hostname
    if port is None or (parsed.scheme == "https" and port == 443) or (
        parsed.scheme == "http" and port == 80
    ):
        return f"{parsed.scheme}://{host}"
    return f"{parsed.scheme}://{host}:{port}"


# On Windows a file mode is only the read-only flag. Copying that onto the temp
# file would leave it undeletable when the replace fails, so POSIX only.
_PRESERVE_FILE_MODE = os.name == 'posix'


# listxattr errors that mean the file cannot carry an ACL at all.
_NO_XATTR_ERRNOS = {errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS}


def _has_access_acl(path: Path) -> bool:
    """Whether the file carries a POSIX access ACL. Checked on Linux only.

    Any other error counts as an ACL, so the rewritten file stays 0600 rather
    than taking group bits that may be an ACL mask."""
    try:
        return 'system.posix_acl_access' in os.listxattr(path, follow_symlinks=False)
    except AttributeError:
        return False
    except OSError as e:
        return e.errno not in _NO_XATTR_ERRNOS


def _copy_mode_from_destination(path: Path, fd: int) -> None:
    """Give the open 0600 temp file the permission bits of the file it replaces.

    Rewriting a note in place then keeps the access the user gave it. Only
    for a regular file (os.replace swaps a symlink for a new file, so the
    link target's mode says nothing about it), only the rwx bits (never
    setuid, setgid or sticky), and only when the temp file has the same owner
    and group: the same bits under another owner or group would grant access
    to other people. With an access ACL the group bits are the ACL mask, so
    copying them would give the owning group the mask's access. In every other
    case, a new file included, it stays 0600.
    Works on the open file so the change is covered by the following fsync.
    """
    try:
        old = os.lstat(path)
        if not stat.S_ISREG(old.st_mode) or _has_access_acl(path):
            return
        new = os.fstat(fd)
        if (old.st_uid, old.st_gid) == (new.st_uid, new.st_gid):
            os.fchmod(fd, stat.S_IMODE(old.st_mode) & 0o777)
    except OSError:
        pass


def _atomic_write(path: Path, render, encoding: str = 'utf-8') -> None:
    """Durably replace `path` with whatever `render(fh)` writes.

    The shared core behind _atomic_write_json and _atomic_write_text: a
    tempfile in the SAME directory (so the rename can't cross a filesystem
    boundary), flush + fsync so the bytes are on the platter before the
    rename, then os.replace — a single filesystem operation on POSIX and
    Windows. A crash, a full disk, or a killed process mid-write therefore
    leaves the previous file intact rather than a half-written one, and a
    concurrent reader sees either the old file or the new one, never a torn
    mix. The temp file is removed on any failure so a failed write leaves
    no debris next to the real file.

    `render` takes the open text handle and writes the payload; anything it
    raises propagates to the caller after cleanup.
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = tempfile.NamedTemporaryFile(
        mode='w',
        dir=str(path.parent),
        prefix=f'.{path.name}.',
        suffix='.tmp',
        delete=False,
        encoding=encoding,
    )
    try:
        render(tmp)
        tmp.flush()
        if _PRESERVE_FILE_MODE:
            _copy_mode_from_destination(path, tmp.fileno())
        os.fsync(tmp.fileno())
        tmp.close()
        # Windows can transiently refuse the replace while another
        # process holds the destination open for read; a couple of
        # short retries cover that without a platform gate.
        for attempt in range(3):
            try:
                os.replace(tmp.name, path)
                return
            except PermissionError:
                if attempt == 2:
                    raise
                time.sleep(0.05)
    except Exception:
        try:
            tmp.close()
        except Exception:
            pass
        try:
            os.unlink(tmp.name)
        except OSError:
            pass
        raise


def _atomic_write_json(path: Path, payload) -> None:
    """Write `payload` as JSON to `path` atomically.

    The shared atomic writer for every JSON file the CLI persists —
    config.json and folders.json here, recorder_state.json and the final
    summary JSON via the re-export in simple_recorder. config.json in
    particular is read by many concurrent CLI subprocesses; a plain
    truncate-and-rewrite lets a reader see a torn file, fall back to
    defaults, and (pre-fix) persist those defaults over the user's real
    settings. See _atomic_write for the durability mechanics.
    """
    _atomic_write(path, lambda fh: json.dump(payload, fh, indent=2))


def _atomic_write_text(path: Path, text: str, encoding: str = 'utf-8') -> None:
    """Write `text` to `path` atomically — the Path.write_text replacement.

    The summary Markdown is the app's primary user artifact and is rewritten
    in place on every reprocess, retranscribe, title regeneration and live
    append. Plain write_text truncates first, so a crash (or a full disk)
    between truncate and write leaves the user with an empty or half-written
    note and no previous version to fall back to. See _atomic_write.

    Note: the .md and its sidecar .json are each written atomically but are
    NOT written as one transaction — a crash between the two can still leave
    them disagreeing. Out of scope here; the individual files stay readable.
    """
    _atomic_write(path, lambda fh: fh.write(text), encoding=encoding)


def get_user_data_dir() -> Path:
    """Per-OS user data directory for stenoai when running as a frozen bundle.

    macOS:   ~/Library/Application Support/stenoai
    Windows: %APPDATA%/stenoai  (Roaming)
    Linux:   $XDG_DATA_HOME/stenoai or ~/.local/share/stenoai
    """
    # E2E isolation: a per-test temp dir set via STENOAI_USER_DATA_DIR wins for
    # the backend child too (the Electron parent propagates it via the inherited
    # env). Symmetric with app/main.js getUserDataDir(). Inert in production.
    override = os.environ.get("STENOAI_USER_DATA_DIR")
    if override:
        return Path(override)
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "stenoai"
    if sys.platform == "win32":
        base = os.environ.get("APPDATA")
        return (Path(base) if base else Path.home() / "AppData" / "Roaming") / "stenoai"
    base = os.environ.get("XDG_DATA_HOME")
    return (Path(base) if base else Path.home() / ".local" / "share") / "stenoai"


def is_bundled() -> bool:
    """True when running from a PyInstaller-frozen bundle.

    The legacy "Steno.app"/"Applications" string check was a mac-only safety
    net; sys.frozen is the canonical PyInstaller marker on every platform, with
    the path check kept as a belt-and-braces for mac-source-in-Applications.
    """
    if getattr(sys, "frozen", False):
        return True
    path = str(Path(__file__))
    return "Steno.app" in path or "StenoAI.app" in path or "Applications" in path


def is_apple_silicon() -> bool:
    """True on macOS running on Apple Silicon (arm64/aarch64).

    The single gate for every Ollama-MLX-tag decision in this module — no
    other function should re-derive this check.
    """
    return sys.platform == "darwin" and platform.machine() in ("arm64", "aarch64")


# Below this much memory a Mac cannot hold the NVFP4 builds of the summary
# models: macOS gives the graphics chip only part of it, and an 8 GB Mac failed
# with "model requires 6.9 GiB but only 4.8 GiB are available". Apple Silicon
# Macs come with 8 GB or 16 GB and more, so 12 sits safely between them. The
# renderer uses the same figure (lib/systemMemory.ts).
LOW_MEMORY_GIB = 12


def total_memory_gib() -> Optional[float]:
    """This computer's memory in GiB, or None when it cannot be read.

    Under e2e (STENOAI_E2E=1), STENOAI_E2E_TOTAL_MEMORY_GB stands in for it, as
    it does for the main process.
    """
    if os.environ.get("STENOAI_E2E") == "1":
        override = os.environ.get("STENOAI_E2E_TOTAL_MEMORY_GB")
        if override:
            try:
                value = float(override)
            except ValueError:
                return None
            return value if math.isfinite(value) and value > 0 else None
    try:
        page_size, pages = os.sysconf("SC_PAGE_SIZE"), os.sysconf("SC_PHYS_PAGES")
    except (AttributeError, ValueError, OSError):
        return None
    # sysconf answers -1 when it cannot tell.
    if page_size <= 0 or pages <= 0:
        return None
    return page_size * pages / 1024 ** 3


def is_low_memory_mac() -> bool:
    """An Apple Silicon Mac with too little memory for the NVFP4 builds.

    On such a Mac a summary model runs from its smaller GGUF build instead.
    Unknown memory counts as enough, which is how it behaved before.
    """
    if not is_apple_silicon():
        return False
    total = total_memory_gib()
    return total is not None and total < LOW_MEMORY_GIB


class _AnyDiarizationRun:
    """The "no run scope at all" default of `remove_speaker_evidence`.

    A sentinel rather than `None`, because `None` is already a meaningful
    scope on this axis: it is what a legacy sidecar with no `diarization_run`
    block reports, and scoping to it must match only equally run-less
    evidence. Sharing one value for "don't filter by run" and "filter by the
    absence of a run" would either make every run-unaware caller start
    filtering or make a legacy-sidecar caller delete run-stamped evidence it
    cannot have produced.
    """

    def __repr__(self) -> str:
        return "ANY_DIARIZATION_RUN"


ANY_DIARIZATION_RUN = _AnyDiarizationRun()


class TranscriptionEngineChangedError(Exception):
    """The active ASR engine did not match the expected selection."""


class Config:
    """Manages application configuration with file persistence."""

    DEFAULT_MODEL = "gemma4:e2b-it-qat"

    # Supported models with metadata. Active models first (roughly ascending by
    # capability/size, default first), deprecated models last — the Settings UI
    # tucks deprecated entries into a collapsed, dimmed section and only surfaces
    # one if it's still the user's current model. Deprecated (rather than removed)
    # so a user already on the model keeps a recognised selection; fully retired
    # models are dropped from this dict.
    SUPPORTED_MODELS = {
        "gemma4:e2b-it-qat": {
            "name": "Gemma 4 E2B (QAT)",
            "size": "4.3GB",
            "params": "2B",
            "description": "Lightest Gemma 4, quantization-aware, real 128K context (default)",
            "speed": "fast",
            "quality": "good"
        },
        "gemma4:e4b-it-qat": {
            "name": "Gemma 4 E4B (QAT)",
            "size": "6.1GB",
            "params": "4B",
            "description": "Quantization-aware E4B — higher quality than E2B at a modest footprint",
            "speed": "medium",
            "quality": "excellent"
        },
        "llama3.2:3b": {
            "name": "Llama 3.2 3B",
            "size": "2GB",
            "params": "3B",
            "description": "Replaced by Gemma 4 E2B",
            "speed": "very fast",
            "quality": "good",
            "deprecated": True
        },
        "qwen3.5:9b": {
            "name": "Qwen 3.5 9B",
            "size": "6.6GB",
            "params": "9B",
            "description": "Excellent at structured output and action items",
            "speed": "medium",
            "quality": "excellent"
        },
        "gemma4:12b-it-qat": {
            "name": "Gemma 4 12B (QAT)",
            "size": "7.2GB",
            "params": "12B",
            "description": "Large 256K context, quantization-aware - best for long meetings",
            "speed": "medium",
            "quality": "excellent"
        },
        "gpt-oss:20b": {
            "name": "GPT-OSS 20B",
            "size": "14GB",
            "params": "20B",
            "description": "OpenAI open-weight model with reasoning capabilities",
            "speed": "medium",
            "quality": "excellent"
        },
    }


    # Single source of truth for the curated Whisper model lineup is
    # src/whisper_models.py — that module owns display names, sizes,
    # descriptions, and the installed-status check the UI cards consume.
    # The list form here is what the validation paths (set_whisper_model,
    # get_whisper_model fallback) compare against. Re-derive on import so
    # adding a model in whisper_models.py automatically widens validation.
    SUPPORTED_WHISPER_MODELS = list(_WHISPER_REGISTRY.keys())

    # Languages shown in the settings dropdown (curated/tested)
    SUPPORTED_LANGUAGES = {
        "auto": "Auto (detect)",
        "en": "English",
        "es": "Spanish",
        "fr": "French",
        "de": "German",
        "it": "Italian",
        "nl": "Dutch",
        "pt": "Portuguese",
        "ru": "Russian",
        "ja": "Japanese",
        "zh-Hans": "Chinese (Simplified)",
        "zh-Hant": "Chinese (Traditional)",
        "ko": "Korean",
        "hi": "Hindi",
        "ar": "Arabic",
        "he": "Hebrew",
    }

    # Full ISO 639-1 language names for auto-detect passthrough.
    # Whisper supports 99 languages; this maps codes to display names
    # so the summarizer prompt gets a proper language name (e.g. "Polish")
    # rather than just a code (e.g. "pl").
    _LANGUAGE_NAMES = {
        "af": "Afrikaans", "am": "Amharic", "ar": "Arabic", "as": "Assamese",
        "az": "Azerbaijani", "ba": "Bashkir", "be": "Belarusian", "bg": "Bulgarian",
        "bn": "Bengali", "bo": "Tibetan", "br": "Breton", "bs": "Bosnian",
        "ca": "Catalan", "cs": "Czech", "cy": "Welsh", "da": "Danish",
        "de": "German", "el": "Greek", "en": "English", "es": "Spanish",
        "et": "Estonian", "eu": "Basque", "fa": "Persian", "fi": "Finnish",
        "fo": "Faroese", "fr": "French", "gl": "Galician", "gu": "Gujarati",
        "ha": "Hausa", "haw": "Hawaiian", "he": "Hebrew", "hi": "Hindi",
        "hr": "Croatian", "ht": "Haitian Creole", "hu": "Hungarian", "hy": "Armenian",
        "id": "Indonesian", "is": "Icelandic", "it": "Italian", "ja": "Japanese",
        "jw": "Javanese", "ka": "Georgian", "kk": "Kazakh", "km": "Khmer",
        "kn": "Kannada", "ko": "Korean", "la": "Latin", "lb": "Luxembourgish",
        "ln": "Lingala", "lo": "Lao", "lt": "Lithuanian", "lv": "Latvian",
        "mg": "Malagasy", "mi": "Maori", "mk": "Macedonian", "ml": "Malayalam",
        "mn": "Mongolian", "mr": "Marathi", "ms": "Malay", "mt": "Maltese",
        "my": "Myanmar", "ne": "Nepali", "nl": "Dutch", "nn": "Nynorsk",
        "no": "Norwegian", "oc": "Occitan", "pa": "Punjabi", "pl": "Polish",
        "ps": "Pashto", "pt": "Portuguese", "ro": "Romanian", "ru": "Russian",
        "sa": "Sanskrit", "sd": "Sindhi", "si": "Sinhala", "sk": "Slovak",
        "sl": "Slovenian", "sn": "Shona", "so": "Somali", "sq": "Albanian",
        "sr": "Serbian", "su": "Sundanese", "sv": "Swedish", "sw": "Swahili",
        "ta": "Tamil", "te": "Telugu", "tg": "Tajik", "th": "Thai",
        "tk": "Turkmen", "tl": "Tagalog", "tr": "Turkish", "tt": "Tatar",
        "uk": "Ukrainian", "ur": "Urdu", "uz": "Uzbek", "vi": "Vietnamese",
        "yi": "Yiddish", "yo": "Yoruba", "zh": "Chinese",
    }

    VALID_TRANSCRIPTION_ENGINES = ("parakeet", "whisper", "openai-asr")
    # Speaker-diarization engines the macOS steno-diarize sidecar accepts
    # (its STENOAI_DIARIZE_ENGINE values). Sortformer (4 speaker slots) is the
    # default; Nemotron 3 (8 slots) is opt-in and needs its own model download.
    VALID_DIARIZATION_ENGINES = ("sortformer", "nemotron3")

    def __init__(self, config_path: Optional[Path] = None):
        """
        Initialize configuration manager.

        Args:
            config_path: Path to config file. If None, uses default location.
        """
        if config_path is None:
            # STENOAI_USER_DATA_DIR forces the data dir even from source (e2e
            # isolation), so the override in get_user_data_dir() is authoritative
            # whether the backend runs frozen or from source.
            if is_bundled() or os.environ.get("STENOAI_USER_DATA_DIR"):
                base_dir = get_user_data_dir()
            else:
                # Source dev: project root
                base_dir = Path(__file__).parent.parent

            base_dir.mkdir(parents=True, exist_ok=True)
            self.config_path = base_dir / "config.json"
        else:
            self.config_path = config_path

        # Captured before _load() because _load() returns defaults silently
        # when the file is missing — by the time migrations run we can't tell
        # "fresh install" from "loaded existing file" by inspecting self._config
        # alone (whisper_model and friends are in the defaults dict).
        self._existed_at_load = self.config_path.exists()
        # Set by _load() when an existing config file could not be parsed.
        # Migrations check it so a corrupt (or torn, mid-write) read never
        # gets its in-memory defaults persisted over the recoverable file.
        self._load_failed = False
        self._config: Dict[str, Any] = self._load()
        # Snapshot of exactly what was read from disk (or the defaults on a
        # fresh/corrupt load). _save() diffs self._config against this to write
        # back ONLY the keys this process actually changed, so a concurrent
        # writer's unrelated keys aren't clobbered (the lost-update fix).
        self._snapshot: Dict[str, Any] = copy.deepcopy(self._config)
        # A confirm-speaker operation updates several related profile entries.
        # Batch their otherwise-independent _save() calls into one atomic
        # config write so a failed final save cannot leave half a reassignment
        # on disk or relabel a transcript without the matching profile.
        self._transaction_backup: Optional[tuple[Dict[str, Any], Dict[str, Any]]] = None
        self._transaction_dirty = False
        self._transaction_lock = None
        self._migrate_cloud_model_map()
        self._migrate_retired_models()
        self._migrate_whisper_model()
        self._migrate_summary_model()
        self._migrate_transcription_engine()
        self._migrate_language_zh()
        self._migrate_privacy_notice_seen()
        self._migrate_identity_matching_privacy_default()
        self._normalize_templates()
        self._seed_sample_template()
        self._normalize_voiceprints()

    def _migrate_language_zh(self) -> None:
        """Migrate the legacy single ``"zh"`` language to Simplified (``zh-Hans``).

        Chinese used to be one selectable entry ("zh"); it's now split into
        ``zh-Hans`` (Simplified) and ``zh-Hant`` (Traditional). whisper.cpp
        emits Simplified for "zh", so an existing "zh" user was effectively on
        Simplified — map them there and leave the Traditional opt-in to the
        Settings dropdown.
        """
        if self._load_failed:
            return  # never persist defaults over a corrupt-but-recoverable file
        if self._config.get("language") == "zh":
            self._config["language"] = "zh-Hans"
            self._save()

    def _migrate_transcription_engine(self) -> None:
        """Decide the active ASR engine on first launch of a version that has
        this field.

        New installs default to Parakeet. Existing users (config.json existed
        before this launch) stay on Whisper so their muscle memory and any
        Asian-language workflows aren't silently swapped under them; the
        Settings → Transcribe tab is how they opt into Parakeet.
        """
        if self._load_failed:
            return  # never persist defaults over a corrupt-but-recoverable file
        if self._config.get("transcription_engine") in self.VALID_TRANSCRIPTION_ENGINES:
            return
        self._config["transcription_engine"] = (
            "whisper" if self._existed_at_load else "parakeet"
        )
        self._save()

    def _migrate_privacy_notice_seen(self) -> None:
        """Seed the one-time privacy notice marker for fresh and existing installs.

        Fresh installs are disclosed during onboarding, so their default marker
        is True. Existing installs whose on-disk config predates the marker get
        False so the upgrade notice appears once. Inspecting the disk directly
        keeps a default-filled in-memory config from masking key absence.
        """
        if self._load_failed:
            return  # never persist defaults over a corrupt-but-recoverable file
        if not self._existed_at_load:
            self._config["privacy_notice_seen"] = True
            return

        on_disk = self._read_disk_for_merge()
        if on_disk is not None and "privacy_notice_seen" in on_disk:
            adopted = on_disk.get("privacy_notice_seen") is True
            self._config["privacy_notice_seen"] = adopted
            self._snapshot["privacy_notice_seen"] = adopted
            return

        self._config["privacy_notice_seen"] = False
        self._persist_privacy_notice_migration()
        # Keep an ordinary later _save() from bypassing the locked CAS. If the
        # persist lost a race, the helper has already adopted the disk value.
        self._snapshot["privacy_notice_seen"] = self._config[
            "privacy_notice_seen"
        ]

    def _persist_privacy_notice_migration(self) -> None:
        """Locked compare-and-set write for the privacy notice marker.

        Re-read config.json while holding the lock. If another process wrote
        the marker first, adopt its value rather than clobbering it. Failures
        leave the existing install's in-memory value False and retry next load.
        """
        lock_path = str(self.config_path) + ".lock"
        try:
            with filelock.FileLock(lock_path, timeout=self._SAVE_LOCK_TIMEOUT):
                base = self._read_disk_for_merge()
                if base is None:
                    return
                if "privacy_notice_seen" in base:
                    adopted = base.get("privacy_notice_seen") is True
                    self._config["privacy_notice_seen"] = adopted
                    self._snapshot["privacy_notice_seen"] = adopted
                    return
                base["privacy_notice_seen"] = False
                _atomic_write_json(self.config_path, base)
                self._snapshot["privacy_notice_seen"] = False
        except filelock.Timeout:
            logger.warning(
                "Timed out acquiring config lock for privacy notice migration; "
                "will retry on next load"
            )
        except Exception as e:
            logger.error(f"Error persisting privacy notice migration: {e}")

    IDENTITY_MATCHING_PRIVACY_DEFAULT_VERSION = 1

    def _migrate_identity_matching_privacy_default(self) -> None:
        """Disable the former implicit opt-in exactly once.

        Older releases stored identity matching as enabled by default, so an
        on-disk True value does not prove that the user chose biometric voice
        profiles. Configurations without the version marker are moved to the
        privacy-safe disabled state. Once marked, later user choices survive.
        """
        if self._load_failed:
            return
        if not self._existed_at_load:
            return

        current_version = self._config.get(
            "identity_matching_privacy_default_version", 0
        )
        if not isinstance(current_version, int):
            current_version = 0
        if current_version >= self.IDENTITY_MATCHING_PRIVACY_DEFAULT_VERSION:
            return

        self._config["identity_matching_enabled"] = False
        self._config[
            "identity_matching_privacy_default_version"
        ] = self.IDENTITY_MATCHING_PRIVACY_DEFAULT_VERSION
        if self._persist_identity_matching_privacy_default_migration():
            self._snapshot["identity_matching_enabled"] = self._config[
                "identity_matching_enabled"
            ]
            self._snapshot[
                "identity_matching_privacy_default_version"
            ] = self._config["identity_matching_privacy_default_version"]

    def _persist_identity_matching_privacy_default_migration(self) -> bool:
        """Persist the one-time privacy default with a locked compare-and-set."""
        lock_path = str(self.config_path) + ".lock"
        try:
            with filelock.FileLock(lock_path, timeout=self._SAVE_LOCK_TIMEOUT):
                base = self._read_disk_for_merge()
                if base is None:
                    return False
                version = base.get("identity_matching_privacy_default_version", 0)
                if not isinstance(version, int):
                    version = 0
                if version >= self.IDENTITY_MATCHING_PRIVACY_DEFAULT_VERSION:
                    adopted = base.get("identity_matching_enabled") is True
                    self._config["identity_matching_enabled"] = adopted
                    self._config["identity_matching_privacy_default_version"] = version
                    return True
                base["identity_matching_enabled"] = False
                base[
                    "identity_matching_privacy_default_version"
                ] = self.IDENTITY_MATCHING_PRIVACY_DEFAULT_VERSION
                _atomic_write_json(self.config_path, base)
                return True
        except filelock.Timeout:
            logger.warning(
                "Timed out acquiring config lock for speaker-identification "
                "privacy migration; will retry on next load"
            )
            return False
        except Exception as e:
            logger.error(
                "Error persisting speaker-identification privacy migration: "
                f"{e}"
            )
            return False

    def _migrate_whisper_model(self) -> None:
        """Map any out-of-current-list whisper model to the supported one.

        The curated lineup is now a single tier (large-v3-turbo), so any
        previously-supported but now-retired tier (tiny/base/small/medium/
        large/large-v3) migrates to it.
        """
        if self._load_failed:
            return  # never persist defaults over a corrupt-but-recoverable file
        current = self._config.get("whisper_model")
        if current is None or current in self.SUPPORTED_WHISPER_MODELS:
            return
        self._config["whisper_model"] = "large-v3-turbo"
        self._save()

    # Summary-model ids we renamed in place — a user pinned to the old tag is
    # moved to the equivalent, better-quantized build so they keep the model
    # they chose (rather than being dropped to the default). The new tag is a
    # different Ollama model, so the next summarisation pulls it on demand.
    _RENAMED_SUMMARY_MODELS = {
        "gemma4:4b": "gemma4:e4b-it-qat",
        "gemma4:12b": "gemma4:12b-it-qat",
    }

    # The three curated Gemma 4 QAT models' NVFP4/MLX-engine equivalents,
    # adopted on Apple Silicon for a large generation-speed win (Ollama's MLX
    # engine is GA there). Deliberately NOT applied to llama3.2:3b/qwen3.5:9b/
    # gpt-oss:20b — Ollama does not ship MLX builds of those.
    _MLX_EQUIVALENTS = {
        "gemma4:e2b-it-qat": "gemma4:e2b-nvfp4",
        "gemma4:e4b-it-qat": "gemma4:e4b-nvfp4",
        "gemma4:12b-it-qat": "gemma4:12b-nvfp4",
    }
    _MLX_TO_GGUF = {mlx_tag: gguf_id for gguf_id, mlx_tag in _MLX_EQUIVALENTS.items()}

    # NVFP4 blobs are a different quantization than their GGUF counterpart in
    # SUPPORTED_MODELS and can be meaningfully larger -- shown instead of the
    # GGUF size whenever the NVFP4 tag is what's actually installed or (on a
    # fresh pull) what "Select" will actually download. Keyed by the NVFP4
    # tag, not the GGUF id, matching how it's looked up in list_models().
    _MLX_SIZES = {
        "gemma4:e2b-nvfp4": "7.5GB",
        "gemma4:e4b-nvfp4": "9.5GB",
        "gemma4:12b-nvfp4": "7.7GB",
    }

    # Curated models we retired — a user pinned to one is migrated to the
    # default on load. Deliberately a specific allow-list, NOT "anything not in
    # SUPPORTED_MODELS": set_model intentionally allows arbitrary user-pulled
    # Ollama models (e.g. llama3.2:1b), and those must NOT be clobbered.
    _RETIRED_SUMMARY_MODELS = {"gemma3:4b", "deepseek-r1:14b"}

    def _migrate_summary_model(self) -> None:
        """Migrate a renamed or retired summary model on load.

        Renamed ids (gemma4:4b -> gemma4:e4b-it-qat, gemma4:12b ->
        gemma4:12b-it-qat) move to the equivalent quantization-aware build, so
        the user keeps their chosen model; the new tag is pulled on demand.
        Retired ids (gemma3:4b, deepseek-r1:14b) reset to the default. Only
        these specific ids migrate — custom/self-pulled models and the
        deprecated-but-kept llama3.2:3b are left alone.
        """
        if self._load_failed:
            return  # never persist defaults over a corrupt-but-recoverable file
        current = self._config.get("model")
        if current in self._RENAMED_SUMMARY_MODELS:
            self._config["model"] = self._RENAMED_SUMMARY_MODELS[current]
            self._save()
        elif current in self._RETIRED_SUMMARY_MODELS:
            self._config["model"] = self.DEFAULT_MODEL
            self._save()

    def _migrate_cloud_model_map(self) -> None:
        """One-shot migration from legacy single 'cloud_model' to per-provider
        'cloud_models' map. Runs at load time (before any setters can change
        the provider) so the legacy value is correctly attributed to whichever
        provider was active when it was last saved."""
        if self._load_failed:
            # _load() returned defaults for a corrupt-but-present file. The
            # defaults carry a legacy 'cloud_model', so without this guard the
            # migration below would _save() and overwrite the recoverable file.
            self._config["cloud_models"] = {}
            return
        if isinstance(self._config.get("cloud_models"), dict):
            return  # Already migrated.
        legacy = self._config.get("cloud_model")
        has_legacy_value = isinstance(legacy, str) and legacy.strip()
        if not has_legacy_value:
            # Nothing to migrate; don't write just to persist an empty map.
            self._config["cloud_models"] = {}
            return
        current_provider = self._config.get("cloud_provider", "openai")
        if current_provider not in self.VALID_CLOUD_PROVIDERS:
            current_provider = "openai"
        self._config["cloud_models"] = {current_provider: legacy.strip()}
        self._save()

    # Models their provider has switched off, mapped to a current successor.
    # Applies to the direct OpenAI and Anthropic APIs: Bedrock, OpenRouter and
    # custom endpoints use other ids and have their own retirement dates. The
    # one Bedrock entry is no retirement but a wrong id: the curated list once
    # offered Sonnet 4.5 as "-v2:0", and Bedrock only serves "-v1:0".
    # Claude Opus moves to 5.5, not 5.6: 5.6 refuses organisations without
    # 30-day data retention. OpenAI shut GPT-5, GPT-5 mini and nano down on
    # 11 December 2026 and shuts GPT-4o, GPT-4o mini, GPT-4.1 and GPT-4.1 mini
    # down on 14 January 2027.
    _RETIRED_MODELS = {
        "anthropic": {
            "claude-sonnet-4-5-20250929": "claude-sonnet-5-6",
            "claude-sonnet-4-5": "claude-sonnet-5-6",
            "claude-opus-4-1-20250805": "claude-opus-5-5",
            "claude-opus-4-1": "claude-opus-5-5",
        },
        "bedrock": {
            "anthropic.claude-sonnet-4-5-20250929-v2:0": "anthropic.claude-sonnet-4-5-20250929-v1:0",
        },
        "openai": {
            "gpt-5": "gpt-6.1-terra",
            "gpt-5-mini": "gpt-6.1-terra",
            "gpt-5-nano": "gpt-6-luna",
            "gpt-4o": "gpt-6-luna",
            "gpt-4o-mini": "gpt-6-luna",
            "gpt-4.1": "gpt-6-luna",
            "gpt-4.1-mini": "gpt-6-luna",
        },
    }
    # OpenAI's dated snapshots (gpt-4o-mini-2024-07-18) retire with their alias.
    _OPENAI_SNAPSHOT_DATE = re.compile(r"-\d{4}-\d{2}-\d{2}$")

    def _migrate_retired_models(self) -> None:
        """Move a saved cloud model that no longer answers to its successor.

        Without this the connection test still passes, because it only checks
        the key, and every request after it fails. Only the listed ids move;
        any other saved model is left alone. Both providers are handled in one
        locked pass so the cloud_model mirror always matches the map.
        """
        if self._load_failed:
            return  # never persist defaults over a corrupt-but-recoverable file
        if not self._retired_successors(self._config):
            return
        on_disk = self._persist_retired_model_migration()
        if on_disk is not None:
            # The file is authoritative: a choice saved since our load wins.
            disk_models = on_disk["cloud_models"]
            models = {p: disk_models.get(p) for p in self._RETIRED_MODELS}
            mirror = on_disk.get("cloud_model")
        else:
            # Not saved (lock busy, file unreadable). Use the successors in
            # this process anyway; the next load tries to save them again.
            current = self._config.get("cloud_models")
            current = current if isinstance(current, dict) else {}
            models = {p: current.get(p) for p in self._RETIRED_MODELS}
            successors = self._retired_successors(self._config)
            models.update(successors)
            mirror = self._config.get("cloud_model")
            active = self.get_cloud_provider()
            if active in successors:
                mirror = successors[active]
        for state in (self._config, self._snapshot):
            # Updating the snapshot too keeps an ordinary later _save() from
            # writing these values without the check made under the lock.
            state_models = state.get("cloud_models")
            if not isinstance(state_models, dict):
                continue
            for provider, model in models.items():
                if model is None:
                    state_models.pop(provider, None)
                else:
                    state_models[provider] = model
            state["cloud_model"] = mirror

    @classmethod
    def _retired_successors(cls, config: Dict[str, Any]) -> Dict[str, str]:
        """Provider -> successor, for each saved model in `config` that retired."""
        models = config.get("cloud_models")
        if not isinstance(models, dict):
            return {}
        successors = {}
        for provider, retired in cls._RETIRED_MODELS.items():
            current = models.get(provider)
            if not isinstance(current, str):
                continue
            current = current.strip()
            if provider == "openai":
                current = cls._OPENAI_SNAPSHOT_DATE.sub("", current)
            if current in retired:
                successors[provider] = retired[current]
        return successors

    def _persist_retired_model_migration(self) -> Optional[Dict[str, Any]]:
        """Locked compare-and-set write. Returns the config now on disk, or
        None when nothing could be read or written."""
        lock_path = str(self.config_path) + ".lock"
        try:
            with filelock.FileLock(lock_path, timeout=self._SAVE_LOCK_TIMEOUT):
                base = self._read_disk_for_merge()
                if base is None or not isinstance(base.get("cloud_models"), dict):
                    return None
                successors = self._retired_successors(base)
                if not successors:
                    return base  # another process changed the models first
                base["cloud_models"].update(successors)
                # set_cloud_model mirrors the active provider's model here. A
                # config without cloud_provider is OpenAI (see get_cloud_provider).
                active = base.get("cloud_provider") or "openai"
                if active not in self.VALID_CLOUD_PROVIDERS:
                    active = "openai"
                if active in successors:
                    base["cloud_model"] = successors[active]
                _atomic_write_json(self.config_path, base)
                return base
        except filelock.Timeout:
            logger.warning(
                "Timed out acquiring config lock for the retired model "
                "migration; will retry on next load"
            )
        except Exception as e:
            logger.error(f"Error persisting retired model migration: {e}")
        return None

    def _load(self) -> Dict[str, Any]:
        """Load configuration from file.

        A parse failure on an existing file is retried once (a torn read
        racing a writer heals in milliseconds). If it still fails, the
        corrupt file is backed up to config.json.corrupt and we run on
        in-memory defaults with self._load_failed set — migrations skip
        writing so the original on disk stays recoverable.
        """
        if not self.config_path.exists():
            logger.info(f"Config file not found, creating default at {self.config_path}")
            return self._get_default_config()

        last_error = None
        for attempt in range(2):
            try:
                with open(self.config_path, 'r', encoding='utf-8') as f:
                    config = json.load(f)
                    if not isinstance(config, dict):
                        # `null` / `[]` parse fine but crash every get/set
                        # later; route them through the corrupt-file path.
                        raise ValueError("config.json root is not an object")
                    logger.info(f"Loaded config from {self.config_path}")
                    return config
            except Exception as e:
                last_error = e
                if attempt == 0:
                    time.sleep(0.2)

        self._load_failed = True
        backup_path = self.config_path.with_name(self.config_path.name + ".corrupt")
        try:
            shutil.copy2(self.config_path, backup_path)
            logger.error(
                f"Error loading config: {last_error}. Using defaults in memory; "
                f"corrupt file backed up to {backup_path}"
            )
        except Exception as backup_error:
            logger.error(
                f"Error loading config: {last_error}. Using defaults in memory; "
                f"backup to {backup_path} also failed: {backup_error}"
            )
        defaults = self._get_default_config()
        # The MCP scope must not widen because the file broke: the stock
        # defaults (every meeting, transcripts included) are for a fresh
        # install, not for a config the user had already narrowed.
        defaults.update(self._salvage_mcp_scope(self.config_path))
        return defaults

    # What the Steno MCP server may read after a corrupt config: nothing,
    # until the user chooses again. The server itself refuses to run on a
    # corrupt config (store.mjs ConfigUnreadableError); this keeps the file
    # the recovery writes just as closed.
    _MCP_SCOPE_FAIL_CLOSED = {"mcp_folder_allowlist": [], "mcp_exclude_transcripts": True}

    @classmethod
    def _salvage_mcp_scope(cls, path: Path) -> Dict[str, Any]:
        """The mcp_* keys to run on after config.json failed to parse.

        A torn or hand-edited file usually still carries the two scope keys
        intact, so each is read back textually from the corrupt bytes (the
        .corrupt backup is a copy of the same bytes) and kept when it parses
        on its own. A key that cannot be read falls closed: an empty
        allowlist and transcripts excluded, never the permissive defaults.
        """
        out: Dict[str, Any] = dict(cls._MCP_SCOPE_FAIL_CLOSED)
        try:
            text = Path(path).read_text(encoding="utf-8", errors="replace")
        except OSError:
            return out
        allow = re.search(r'"mcp_folder_allowlist"\s*:\s*(null|\[[^\]]*\])', text)
        if allow:
            try:
                value = json.loads(allow.group(1))
            except ValueError:
                value = cls._MCP_SCOPE_FAIL_CLOSED["mcp_folder_allowlist"]
            if value is None:
                out["mcp_folder_allowlist"] = None
            elif isinstance(value, list):
                out["mcp_folder_allowlist"] = [f for f in value if isinstance(f, str) and f]
        exclude = re.search(r'"mcp_exclude_transcripts"\s*:\s*(true|false)', text)
        if exclude:
            out["mcp_exclude_transcripts"] = exclude.group(1) == "true"
        return out

    # Seconds to wait for the cross-process config lock before giving up and
    # falling back to an unlocked write. Generous enough to cover a normal
    # save on a busy disk, short enough that a truly stuck lock never blocks
    # the CLI for long.
    _SAVE_LOCK_TIMEOUT = 10

    def _read_disk_for_merge(self) -> Optional[Dict[str, Any]]:
        """Re-read config.json fresh for use as the merge base. Returns the
        parsed dict, or None if the file is missing / unparseable / not a dict
        (in which case the caller writes its own config wholesale). Must be
        called under the file lock so the read reflects any concurrent writer's
        just-completed atomic replace."""
        if not self.config_path.exists():
            return None
        try:
            with open(self.config_path, 'r', encoding='utf-8') as f:
                data = json.load(f)
        except Exception:
            return None
        return data if isinstance(data, dict) else None

    def _read_disk_for_secure_transaction(self) -> tuple[bool, Optional[Dict[str, Any]]]:
        """Read config under an already-held lock without conflating errors with ENOENT.

        Endpoint changes with an origin-bound credential need an authoritative
        answer about legacy plaintext. A missing config is a valid fresh state;
        a malformed or inaccessible one must instead fail the transaction.
        """
        try:
            with open(self.config_path, "r", encoding="utf-8") as file_handle:
                data = json.load(file_handle)
        except FileNotFoundError:
            return True, None
        except Exception:
            return False, None
        return (True, data) if isinstance(data, dict) else (False, None)

    @classmethod
    def _apply_changes(
        cls, base: Dict[str, Any], current: Dict[str, Any], snapshot: Any
    ) -> Dict[str, Any]:
        """Overlay onto `base` (fresh from disk) only the changes between
        `snapshot` (what we loaded) and `current` (our in-memory dict).

        Recurses into dict-valued keys so two processes editing DIFFERENT
        sub-keys of the SAME nested dict (e.g. per-provider `cloud_models`, or
        `template_overrides`) don't clobber each other — we assert only the
        sub-keys THIS process actually touched and keep the concurrent writer's
        sub-keys straight from disk. Scalars and lists are overlaid wholesale
        (a list has no clean per-element three-way merge, so last-writer-wins,
        matching the design's genuine-conflict stance). A key whose type
        changed between dict and non-dict also falls back to a wholesale
        overlay. Nested deletions (config's only deletion path, reset_template
        dropping a `template_overrides` entry) are propagated too.

        Returns a new dict; does not mutate `base`, `current`, or `snapshot`."""
        result = dict(base)
        snap = snapshot if isinstance(snapshot, dict) else {}
        for key, cur_val in current.items():
            if key in snap and snap[key] == cur_val:
                continue  # unchanged by us — keep disk's (possibly newer) value
            base_val = result.get(key)
            if isinstance(cur_val, dict) and isinstance(base_val, dict):
                result[key] = cls._apply_changes(base_val, cur_val, snap.get(key))
            else:
                result[key] = cur_val
        # Propagate keys we removed since load (present in our load snapshot,
        # gone from current). Our removal wins over a concurrent edit, symmetric
        # with how our edits overlay theirs.
        for key in snap:
            if key not in current:
                result.pop(key, None)
        return result

    def _merge_for_save(self) -> Dict[str, Any]:
        """Build the dict to persist: a fresh on-disk read with only the
        changes this process made since load overlaid on top (recursively for
        nested dicts — see _apply_changes).

        Diffing against self._snapshot (what we loaded) rather than writing
        self._config wholesale is what prevents the lost update — a concurrent
        writer's unrelated keys, present in the fresh read but untouched by us,
        survive. Must be called under the file lock."""
        base = self._read_disk_for_merge()
        if base is None:
            # Missing / corrupt / non-dict on disk: write our own config
            # wholesale. Preserves the corrupt-file recovery semantics — a
            # set() after a corrupt load still lays down a valid file.
            return dict(self._config)
        return self._apply_changes(base, self._config, self._snapshot)

    def _save(self) -> bool:
        """Save configuration to disk without clobbering concurrent writers.

        The app spawns a fresh CLI subprocess per operation (no daemon), so two
        near-simultaneous writers each do load-whole-config -> mutate one key ->
        write-whole-file and silently revert each other's unrelated keys
        (classic lost update). _atomic_write_json fixes torn files but not this.

        Fix: under a cross-process file lock (filelock: fcntl on POSIX / msvcrt
        on Windows, auto-released if a holder crashes) re-read config.json fresh
        as the merge base and overlay only the top-level keys this process
        changed. On lock timeout, degrade to a plain unlocked atomic write of
        our own config — a stuck lock must never block saves or raise.
        """
        if self._transaction_backup is not None:
            self._transaction_dirty = True
            return True

        lock_path = str(self.config_path) + ".lock"
        try:
            # filelock is NOT reentrant: _save() must never be called while
            # already holding this lock (no current path does).
            with filelock.FileLock(lock_path, timeout=self._SAVE_LOCK_TIMEOUT):
                merged = self._merge_for_save()
                _atomic_write_json(self.config_path, merged)
                # Adopt the merged result so a second _save() in this process
                # diffs against what we just wrote, not the stale load snapshot.
                self._config = merged
                self._snapshot = copy.deepcopy(merged)
                logger.info(f"Saved config to {self.config_path}")
                return True
        except filelock.Timeout:
            logger.warning(
                f"Timed out acquiring config lock at {lock_path}; "
                f"falling back to an unlocked atomic write"
            )
            try:
                _atomic_write_json(self.config_path, self._config)
                # Keep the snapshot consistent with what we just wrote so a
                # later save on this instance diffs correctly.
                self._snapshot = copy.deepcopy(self._config)
                return True
            except Exception as e:
                logger.error(f"Error saving config: {e}")
                return False
        except Exception as e:
            logger.error(f"Error saving config: {e}")
            return False

    def begin_transaction(self, *, require_readable_disk: bool = False) -> bool:
        """Reload and defer mutations while holding the config file lock."""
        if self._transaction_backup is not None:
            raise RuntimeError("Config transaction already active")
        lock = filelock.FileLock(
            str(self.config_path) + ".lock", timeout=self._SAVE_LOCK_TIMEOUT,
        )
        try:
            lock.acquire()
        except filelock.Timeout:
            logger.error(f"Timed out acquiring config lock at {lock.lock_file}")
            return False
        if require_readable_disk:
            readable, fresh = self._read_disk_for_secure_transaction()
            if not readable:
                lock.release()
                logger.error("Could not read config under lock for secure transaction")
                return False
        else:
            fresh = self._read_disk_for_merge()
        if fresh is not None:
            self._config = fresh
            self._snapshot = copy.deepcopy(fresh)
        self._transaction_backup = (
            copy.deepcopy(self._config),
            copy.deepcopy(self._snapshot),
        )
        self._transaction_dirty = False
        self._transaction_lock = lock
        return True

    def commit_transaction(self) -> bool:
        """Commit a deferred batch, restoring in-memory state on failure."""
        if self._transaction_backup is None:
            raise RuntimeError("No Config transaction active")
        old_config, old_snapshot = self._transaction_backup
        dirty = self._transaction_dirty
        try:
            if dirty:
                _atomic_write_json(self.config_path, self._config)
                self._snapshot = copy.deepcopy(self._config)
            return True
        except Exception as error:
            logger.error(f"Error saving config transaction: {error}")
            self._config = old_config
            self._snapshot = old_snapshot
            return False
        finally:
            self._transaction_backup = None
            self._transaction_dirty = False
            if self._transaction_lock is not None:
                self._transaction_lock.release()
                self._transaction_lock = None

    def rollback_transaction(self) -> None:
        """Discard a deferred batch without touching the on-disk config."""
        if self._transaction_backup is None:
            return
        self._config, self._snapshot = self._transaction_backup
        self._transaction_backup = None
        self._transaction_dirty = False
        if self._transaction_lock is not None:
            self._transaction_lock.release()
            self._transaction_lock = None

    def _get_default_config(self) -> Dict[str, Any]:
        """Get default configuration."""
        return {
            "model": self.DEFAULT_MODEL,
            "notifications_enabled": True,
            # Default ON — the calendar-based pre-meeting heads-up, independent
            # of notifications_enabled (which now only covers note-ready/
            # silence-auto-stop). Requires a connected calendar to fire at all.
            "premeeting_notifications_enabled": True,
            "auto_open_meetings": "off",
            "auto_open_lead_minutes": 1,
            "auto_open_providers": [],
            "auto_open_accepted_only": True,
            # Default ON — mirrors hide_dock_icon's absence from this dict
            # (both use a .get() fallback); listed explicitly here since it's
            # new and the default matters for the "both hidden" warning logic.
            "show_menu_bar_icon": True,
            "telemetry_enabled": True,
            # Fresh installs see the disclosure during onboarding. Existing
            # configs missing this key are migrated to False so the one-time
            # upgrade notice is shown.
            "privacy_notice_seen": True,
            # Default ON on macOS — CoreAudio Process Tap captures system
            # audio alongside the mic on macOS 14.4+. Older macOS auto-falls
            # back to mic-only via main.js's loadSystemAudioEnabled() OS gate.
            # Default OFF on Windows/Linux: the cross-platform loopback path
            # (electron-audio-loopback / Chromium WASAPI) works but is still
            # pending hardware verification, so it ships opt-in/experimental —
            # users enable it explicitly in Settings.
            "system_audio_enabled": sys.platform == "darwin",
            # Default ON — surfaces a "Meeting detected" notification when
            # any non-Steno app starts capturing the mic. Helper is gated
            # to macOS 14+ in main.js; users can flip off in Settings.
            "auto_detect_meetings_enabled": True,
            # Default OFF — opt-in, because it records without asking. When
            # on, a detected meeting starts recording at once instead of
            # posting "Meeting detected"; a passive toast says it started and
            # offers Stop. Only acts while auto_detect_meetings_enabled is on.
            "auto_record_meetings_enabled": False,
            # Default ON — Steno auto-starts (hidden, in the tray/menu bar)
            # when the user logs in. main.js registers/removes the OS login
            # item and suppresses the first window show on a login launch.
            # Users opt out in Settings.
            "launch_on_login": True,
            # Default ON — the global (system-wide) record shortcut is
            # registered at startup so recording can be toggled from anywhere.
            # Users turn it off in Settings when it conflicts with another app.
            "record_hotkey_enabled": True,
            # The record shortcut's Electron accelerator. None = the platform
            # default (Control+Alt+R: ⌃⌥R on macOS, Ctrl+Alt+R elsewhere),
            # so a user who never customised it follows a changed default.
            # Validated in app/record-hotkey.js before it is registered.
            "record_hotkey_accelerator": None,
            # "auto" so _resolve_output_language() picks the transcript's
            # detected language instead of silently defaulting every
            # unconfigured install to English summaries (#281).
            "language": "auto",
            "ai_provider": "local",
            "remote_ollama_url": "",
            "cloud_api_url": "",
            "cloud_provider": "openai",
            "cloud_model": "gpt-6-luna",
            "anonymous_id": str(uuid.uuid4()),
            "storage_path": "",
            "keep_recordings": False,
            "auto_summarize_enabled": False,
            # "Set up notes later" in first-run setup (Macs up to 8 GB): no
            # summary model was chosen, so the local provider must not download
            # one unasked. Cleared when a local model is chosen (set-model).
            "summaries_deferred": False,
            # Obsidian vault sync (#413). Off by default — a note only ever
            # leaves the app's own store when the user opts in and picks a
            # vault folder. One-way (Steno -> vault); see app/obsidian-sync.js.
            "obsidian_sync_enabled": False,
            "obsidian_vault_path": "",
            # Steno MCP server (app/steno-mcp): what AI assistants can read.
            # None = every meeting; a list = only meetings in those folder ids.
            # The server reads these keys straight from config.json on every
            # tool call and enforces them itself.
            "mcp_folder_allowlist": None,
            "mcp_exclude_transcripts": False,
            # Default ON — when the app is idle and nothing is in flight, a
            # downloaded update installs itself and relaunches so the user
            # never has to click "Restart". The "update available/downloaded"
            # notification is unchanged; this only removes the manual click,
            # and main.js keeps autoInstallOnAppQuit as the safe fallback.
            "auto_install_when_idle": True,
            # Linux and Windows, both default OFF: closing the window quits
            # Steno, and no dictionary is downloaded (from Google) unasked.
            "keep_running_enabled": False,
            "spellcheck_enabled": False,
            # Default OFF: cross-recording speaker identification creates and
            # stores biometric voice profiles. The user must enable it before
            # Steno extracts or stores speaker embeddings.
            #
            # This is independent of diarization itself. When it is off,
            # per-meeting speaker embeddings are not extracted, stored, or
            # matched, but "Speaker N" splitting within a meeting is
            # unaffected (it only depends on diarizer segments, not
            # embeddings). See src.transcriber's allow_self_match/
            # clusters_out gating.
            "identity_matching_enabled": False,
            "identity_matching_privacy_default_version":
                self.IDENTITY_MATCHING_PRIVACY_DEFAULT_VERSION,
            "whisper_model": "large-v3-turbo",
            "transcription_engine": "parakeet",
            # macOS speaker diarization engine, see VALID_DIARIZATION_ENGINES.
            # Settings -> Transcribe only persists "nemotron3" after its
            # models are prepared, because meeting processing never downloads.
            "diarization_engine": "sortformer",
            # OpenAI-compatible ASR endpoint settings.
            # api_url: base URL of any OpenAI Speech-to-Text compatible server
            #   (e.g. https://api.openai.com/v1 or Groq).
            # model: model name passed in the multipart form (e.g. whisper-1).
            # The API key is NOT stored here -- it is held encrypted by the
            # Electron main process (safeStorage) and injected into the
            # transcription subprocess env as STENOAI_OAI_API_KEY, exactly like
            # the cloud summariser key. See get_openai_asr_api_key().
            "openai_asr_api_url": OPENAI_ASR_DEFAULT_URL,
            "openai_asr_model": "whisper-1",
            "version": "1.0"
        }

    def get_storage_path(self) -> str:
        """Get the custom storage path. Empty string means use default."""
        return self._config.get("storage_path", "")

    def set_storage_path(self, storage_path: str) -> bool:
        """
        Set custom storage path for recordings/transcripts/output.

        Args:
            storage_path: Absolute path to storage directory, or empty string to reset to default.

        Returns:
            True if saved successfully, False otherwise.
        """
        if storage_path is None:
            storage_path = ""
        storage_path = storage_path.strip()

        if storage_path:
            sp = Path(storage_path)
            if not sp.is_absolute():
                logger.error(f"Storage path must be absolute: {storage_path}")
                return False
            # Create subdirectories at the new location. If this fails
            # (for example due to permissions), keep existing config unchanged.
            try:
                for subdir in ("recordings", "transcripts", "output"):
                    (sp / subdir).mkdir(parents=True, exist_ok=True)
            except Exception as e:
                logger.error(f"Failed to initialize storage path {storage_path}: {e}")
                return False

        self._config["storage_path"] = storage_path
        return self._save()

    def get_model(self) -> str:
        """Get the configured model name."""
        return self._config.get("model", self.DEFAULT_MODEL)

    def set_model(self, model_name: str, end_deferred: bool = False) -> bool:
        """
        Set the model to use for summarization.

        Args:
            model_name: Name of the model (e.g., "llama3.1:8b")
            end_deferred: Also clear "notes set up later", in the same save.

        Returns:
            True if saved successfully, False otherwise
        """
        # Validate model name
        if model_name not in self.SUPPORTED_MODELS:
            logger.warning(f"Model {model_name} not in supported list, but allowing anyway")

        self._config["model"] = model_name
        if end_deferred:
            self._config["summaries_deferred"] = False
        return self._save()

    # --- Report templates ---------------------------------------------------
    def _normalize_templates(self) -> None:
        """Coerce persisted template state into the shapes the CRUD/merge code
        assumes — on EVERY load, not gated behind `templates_seeded`.

        A malformed-but-parseable config (`custom_templates` as a non-list or a
        list with non-dict entries, or `template_overrides` as a non-dict) would
        otherwise survive past first-run seeding and crash later template reads
        (`merge_templates`) and writes (`save_template`/`delete_template`). The
        repair is in-memory; it persists on the next `_save()`.
        """
        if self._load_failed:
            return
        custom_raw = self._config.get("custom_templates", [])
        self._config["custom_templates"] = (
            [t for t in custom_raw if isinstance(t, dict)]
            if isinstance(custom_raw, list)
            else []
        )
        overrides_raw = self._config.get("template_overrides")
        self._config["template_overrides"] = (
            {k: v for k, v in overrides_raw.items() if isinstance(v, dict)}
            if isinstance(overrides_raw, dict)
            else {}
        )

    def _seed_sample_template(self) -> None:
        """Seed the editable 'Shareable summary' sample once, on fresh configs.

        Guarded by `templates_seeded` so deleting the sample doesn't re-add it.
        Assumes `_normalize_templates` has already coerced `custom_templates`
        into a list of dicts.
        """
        if self._load_failed:
            return
        if self._config.get("templates_seeded"):
            return
        custom = self._config.setdefault("custom_templates", [])
        if not any(t.get("id") == _templates.SAMPLE_TEMPLATE["id"] for t in custom):
            custom.append(dict(_templates.SAMPLE_TEMPLATE))
        self._config["templates_seeded"] = True
        self._save()

    def get_templates(self) -> list:
        """Merged template list: built-ins (with overrides) then custom."""
        return _templates.merge_templates(
            overrides=self._config.get("template_overrides", {}) or {},
            custom=self._config.get("custom_templates", []) or [],
        )

    def get_template(self, template_id: str) -> Optional[dict]:
        """Return the template with the given id, or None if not found."""
        return next((t for t in self.get_templates() if t["id"] == template_id), None)

    def get_default_template_id(self) -> str:
        return self._config.get("default_template_id", _templates.STANDARD_TEMPLATE_ID)

    def set_default_template(self, template_id: str) -> bool:
        if template_id not in {t["id"] for t in self.get_templates()}:
            logger.error(f"Unknown template id: {template_id}")
            return False
        self._config["default_template_id"] = template_id
        return self._save()

    def save_template(self, t: dict) -> tuple:
        """Upsert a template. Returns (ok, error, saved_template)."""
        if not isinstance(t, dict):
            return False, "Invalid template payload", {}
        valid_langs = set(self.SUPPORTED_LANGUAGES.keys()) | {"auto"}
        ok, err = _templates.validate_template(t, valid_langs)
        if not ok:
            return False, err, {}

        tid = t.get("id")
        # Built-in id -> store as an override (Standard is locked: no prompt edit).
        if tid in _templates.BUILTIN_TEMPLATES:
            if _templates.BUILTIN_TEMPLATES[tid].get("locked"):
                return False, "This template is locked and cannot be edited", {}
            overrides = self._config.setdefault("template_overrides", {})
            overrides[tid] = {k: t[k] for k in ("name", "icon", "prompt", "language") if k in t}
            if not self._save():
                return False, "Failed to save config", {}
            return True, "", {**_templates.BUILTIN_TEMPLATES[tid], **overrides[tid]}

        custom = self._config.setdefault("custom_templates", [])
        existing = next((c for c in custom if c.get("id") == tid), None)
        if existing is not None:
            existing.update({k: t[k] for k in ("name", "icon", "prompt", "language", "format")
                             if k in t})
            saved = dict(existing)
        else:
            new_id = _templates.new_template_id(
                t["name"], {c.get("id") for c in custom} | set(_templates.BUILTIN_TEMPLATES)
            )
            saved = {
                "id": new_id,
                "name": t["name"],
                "icon": t.get("icon", "doc"),
                "prompt": t["prompt"],
                "language": t.get("language", "auto"),
                "format": t.get("format", "markdown"),
            }
            custom.append(saved)
        if not self._save():
            return False, "Failed to save config", {}
        return True, "", dict(saved)

    def delete_template(self, template_id: str) -> bool:
        custom = self._config.get("custom_templates", [])
        remaining = [c for c in custom if c.get("id") != template_id]
        if len(remaining) == len(custom):
            return False  # not a custom template (or doesn't exist)
        self._config["custom_templates"] = remaining
        if self._config.get("default_template_id") == template_id:
            self._config["default_template_id"] = _templates.STANDARD_TEMPLATE_ID
        return self._save()

    def reset_template(self, template_id: str) -> bool:
        overrides = self._config.get("template_overrides", {})
        if template_id not in overrides:
            return True  # already at shipped default — no-op success
        del overrides[template_id]
        return self._save()

    def _normalize_voiceprints(self) -> None:
        """Coerce persisted voiceprint state into a list of dicts on every
        load, mirroring `_normalize_templates` — a malformed-but-parseable
        config must not crash later voiceprint reads/writes."""
        if self._load_failed:
            return
        raw = self._config.get("voiceprints", [])
        self._config["voiceprints"] = (
            [v for v in raw if isinstance(v, dict) and "id" in v and "name" in v]
            if isinstance(raw, list)
            else []
        )

    def get_voiceprints(self) -> list:
        """All stored voiceprints, each `{id, name, embeddings,
        centroid, centroid_sample_count, updated_at, is_self}`.

        Two matching anchors per voiceprint (ported from
        StoredSpeaker/SpeakerMatcher, github.com/pasrom/meeting-transcriber):
        `centroid` is the long-term running mean, the primary anchor;
        `embeddings` is a small recent-samples FIFO that can rescue a
        borderline centroid match. See src.transcriber._voiceprint_distance.
        """
        return list(self._config.get("voiceprints", []))

    def get_voiceprint(self, name: str) -> Optional[dict]:
        return next(
            (v for v in self.get_voiceprints() if v.get("name") == name), None
        )

    # Minimum speaking time (seconds) for an embedding to be folded into a
    # voiceprint's long-term centroid — short/noisy snippets are still kept
    # in the recent-samples FIFO as a fallback anchor but don't pollute the
    # running average. `duration=None` (manual CLI enrollment — a
    # deliberate action, not an automatic per-meeting confirmation) always
    # qualifies. Ported from SpeakerMatcher.minSpeakingTimeForCentroid.
    VOICEPRINT_MIN_DURATION_FOR_CENTROID = 3.0
    # Recent-samples FIFO cap. Ported from SpeakerMatcher.maxRecentSamples.
    VOICEPRINT_MAX_RECENT_SAMPLES = 3

    def save_voiceprint(
        self, name: str, embedding: list, is_self: bool = False,
        duration: Optional[float] = None,
    ) -> Optional[dict]:
        """Upsert a voiceprint by name.

        `duration` is the speaking time (seconds) `embedding` was extracted
        from. When it clears `VOICEPRINT_MIN_DURATION_FOR_CENTROID` (or is
        omitted entirely), the embedding is folded into the long-term
        running-mean `centroid` via `(centroid * count + embedding) /
        (count + 1)`. Every embedding, regardless of duration, is appended
        to the recent-samples FIFO (capped at `VOICEPRINT_MAX_RECENT_SAMPLES`,
        oldest dropped first). At most one `is_self` entry exists — saving a
        new one demotes any previous self voiceprint to a regular (named)
        one. Ported from StoredSpeaker/SpeakerMatcher.applyConfirmation.
        """
        # Persistence is dimension-agnostic so profiles can be migrated to a
        # future embedder. Current diarizer payloads are still pinned to 256
        # at their ingestion boundary in src.transcriber.
        embedding = validate_embedding(embedding, expected_dimension=None)
        before = copy.deepcopy(self._config)
        voiceprints = self._config.setdefault("voiceprints", [])
        if is_self:
            for v in voiceprints:
                v["is_self"] = False

        qualifies = duration is None or duration >= self.VOICEPRINT_MIN_DURATION_FOR_CENTROID

        existing = next((v for v in voiceprints if v.get("name") == name), None)
        if existing is not None:
            samples = list(existing.get("embeddings") or [])
            samples.append(list(embedding))
            if len(samples) > self.VOICEPRINT_MAX_RECENT_SAMPLES:
                samples = samples[-self.VOICEPRINT_MAX_RECENT_SAMPLES:]

            centroid = existing.get("centroid")
            centroid_count = existing.get("centroid_sample_count", 0) or 0
            if qualifies:
                if centroid and len(centroid) == len(embedding):
                    new_count = centroid_count + 1
                    centroid = [
                        (o * centroid_count + n) / new_count
                        for o, n in zip(centroid, embedding)
                    ]
                    centroid_count = new_count
                else:
                    centroid = list(embedding)
                    centroid_count = 1

            existing["embeddings"] = samples
            existing["centroid"] = centroid
            existing["centroid_sample_count"] = centroid_count
            existing["updated_at"] = time.time()
            existing["is_self"] = is_self
            saved = dict(existing)
        else:
            saved = {
                "id": str(uuid.uuid4()),
                "name": name,
                "embeddings": [list(embedding)],
                "centroid": list(embedding) if qualifies else None,
                "centroid_sample_count": 1 if qualifies else 0,
                "updated_at": time.time(),
                "is_self": is_self,
            }
            voiceprints.append(saved)
        if not self._save():
            self._config = before
            return None
        return dict(saved)

    def delete_voiceprint(self, name: str) -> bool:
        voiceprints = self._config.get("voiceprints", [])
        remaining = [v for v in voiceprints if v.get("name") != name]
        if len(remaining) == len(voiceprints):
            return False  # no such voiceprint
        self._config["voiceprints"] = remaining
        return self._save()

    # PersonProfile/SpeakerPrototype: the named (non-self) speaker-identity
    # store, replacing the named-matching half of the old flat `voiceprints`
    # schema (self-match "You" keeps using `voiceprints`/`save_voiceprint`
    # unchanged — it never had the same-room confusable-pair problem this
    # design targets). Unlike a single running-averaged embedding per person,
    # each confirmation is kept as its own `SpeakerPrototype` — separated by
    # `recording_type` since in-person/shared-mic audio and remote/per-device
    # audio are genuinely different-shaped comparisons (see the plan doc for
    # the AMI Meeting Corpus findings that motivated this) — plus a parallel
    # `hard_negatives` list: when a meeting confirms multiple different real
    # people, each one's profile records the others as confirmed-NOT-this-
    # person evidence, not just an in-pass "already assigned" guard.
    VALID_RECORDING_TYPES = {"in_person", "remote", "imported", "unknown"}
    VALID_PROTOTYPE_SOURCES = {"user_confirmed", "user_corrected", "manual_enrollment"}
    # Channels a prototype's cluster can come from -- mirrors the sidecar's
    # per-channel structure (src.speaker_suggestions.write_speakers_sidecar).
    VALID_PROTOTYPE_CHANNELS = {"mic", "system"}
    MAX_PROTOTYPES_PER_CONTEXT = 24
    MAX_HARD_NEGATIVES_PER_CONTEXT = 48

    def get_person_profiles(self) -> list:
        """All stored person profiles, each `{person_id, display_name,
        created_at, updated_at, prototypes, hard_negatives}`. See
        `add_speaker_prototype` for the `SpeakerPrototype` shape."""
        return self._usable_person_profiles(self._config.get("person_profiles", []))

    def read_person_profiles(self) -> list:
        """`get_person_profiles`, but from the file as it is now, for a long
        run whose loaded config may be out of date. Only reads: a new Config
        would create a missing file and replace an existing .corrupt backup.
        Raises OSError or ValueError when the file cannot be read."""
        for attempt in range(2):
            try:
                data = json.loads(self.config_path.read_text(encoding="utf-8"))
                break
            except FileNotFoundError:
                raise
            except (OSError, ValueError):
                # As in _load: Windows refuses a read while a writer replaces
                # the file, which is over in milliseconds.
                if attempt == 1:
                    raise
                time.sleep(0.2)
        if not isinstance(data, dict):
            raise ValueError("config.json root is not an object")
        return self._usable_person_profiles(data.get("person_profiles", []))

    def _usable_person_profiles(self, raw) -> list:
        profiles = []
        if not isinstance(raw, list):
            return []
        for profile in raw:
            if (
                not isinstance(profile, dict)
                or not isinstance(profile.get("person_id"), str)
                or not profile.get("person_id")
                or not isinstance(profile.get("display_name"), str)
                or not profile.get("display_name").strip()
            ):
                continue
            safe = dict(profile)
            safe["prototypes"] = self._usable_speaker_evidence(
                profile.get("prototypes")
            )
            safe["hard_negatives"] = self._usable_speaker_evidence(
                profile.get("hard_negatives")
            )
            profiles.append(safe)
        return profiles

    @staticmethod
    def _usable_speaker_evidence(value) -> list:
        """Return safe copies without deleting malformed persisted evidence."""
        if not isinstance(value, list):
            return []
        usable = []
        for entry in value:
            if not isinstance(entry, dict):
                continue
            embedding = entry.get("embedding_mean")
            if not isinstance(embedding, list) or not embedding:
                continue
            try:
                numbers = [float(item) for item in embedding]
            except (TypeError, ValueError, OverflowError):
                continue
            if not all(math.isfinite(item) for item in numbers):
                continue
            clean = dict(entry)
            clean["embedding_mean"] = numbers
            usable.append(clean)
        return usable

    def _get_person_profile_mutable(self, person_id: str) -> Optional[dict]:
        return next(
            (
                profile
                for profile in (
                    self._config.get("person_profiles", [])
                    if isinstance(self._config.get("person_profiles", []), list)
                    else []
                )
                if isinstance(profile, dict) and profile.get("person_id") == person_id
            ),
            None,
        )

    def get_person_profile(self, person_id: str) -> Optional[dict]:
        return next(
            (p for p in self.get_person_profiles() if p.get("person_id") == person_id),
            None,
        )

    def _person_name_taken(self, display_name: str, *, exclude_person_id: Optional[str] = None) -> bool:
        """Case/whitespace-insensitive collision check -- without this,
        the "New person" flow (both the plain CLI and confirm-speaker
        --new-person) can silently create a second profile for someone who
        already has one, splitting their evidence across two person_ids."""
        normalized = " ".join(
            unicodedata.normalize("NFKC", display_name).split()
        ).casefold()
        return any(
            p.get("person_id") != exclude_person_id
            and " ".join(
                unicodedata.normalize("NFKC", p.get("display_name") or "").split()
            ).casefold() == normalized
            for p in self.get_person_profiles()
        )

    def create_person_profile(self, display_name: str) -> dict:
        """Create a new, empty person profile (no prototypes yet).

        Raises ValueError if a person with this name (case/whitespace
        insensitive) already exists -- names must stay unique so a
        confirmed cluster always resolves to one real person's evidence.
        """
        display_name = validate_display_name(display_name)
        owned_transaction = self._transaction_backup is None
        if owned_transaction and not self.begin_transaction():
            raise OSError("Could not lock the person profile store.")
        try:
            if self._person_name_taken(display_name):
                raise ValueError(f"A person named {display_name!r} already exists")
            profiles = self._config.setdefault("person_profiles", [])
            if not isinstance(profiles, list):
                raise ValueError("The person profile store is malformed and needs repair.")
            now = time.time()
            profile = {
                "person_id": str(uuid.uuid4()),
                "display_name": display_name,
                "created_at": now,
                "updated_at": now,
                "prototypes": [],
                "hard_negatives": [],
            }
            profiles.append(profile)
            if not self._save():
                raise OSError("Could not save the person profile.")
            if owned_transaction and not self.commit_transaction():
                raise OSError("Could not save the person profile.")
            return dict(profile)
        except Exception:
            if owned_transaction and self._transaction_backup is not None:
                self.rollback_transaction()
            raise

    def rename_person_profile(self, person_id: str, display_name: str) -> bool:
        """Raises ValueError if another person already has this name (same
        uniqueness invariant as create_person_profile)."""
        display_name = validate_display_name(display_name)
        owned_transaction = self._transaction_backup is None
        if owned_transaction and not self.begin_transaction():
            return False
        try:
            profile = self._get_person_profile_mutable(person_id)
            if profile is None:
                if owned_transaction:
                    self.rollback_transaction()
                return False
            if self._person_name_taken(display_name, exclude_person_id=person_id):
                raise ValueError(f"A person named {display_name!r} already exists")
            profile["display_name"] = display_name
            profile["updated_at"] = time.time()
            if not self._save():
                raise OSError("Could not save the person profile.")
            return not owned_transaction or self.commit_transaction()
        except Exception:
            if owned_transaction and self._transaction_backup is not None:
                self.rollback_transaction()
            raise

    def delete_person_profile(self, person_id: str) -> bool:
        """Delete a person profile and, critically, the derived evidence of
        them stored in EVERYONE ELSE's profiles.

        `confirm-speaker` creates mutual hard negatives: confirming person A
        next to person B writes a hard-negative entry into B's profile whose
        embedding is literally A's own voice sample, tagged with the
        meeting/channel/diarization_speaker_id A was confirmed under (see
        that command's "Mutual hard negatives" section). Without this
        cleanup, deleting A leaves that sample sitting in B's profile
        indefinitely -- a deleted person's voice would outlive their own
        profile.

        Walks A's own (about-to-be-deleted) `prototypes` -- each already
        carries the exact meeting/channel/sid tuple A was confirmed under --
        and reuses `remove_speaker_evidence` (the same removal primitive the
        correction path already relies on) to strip any hard-negative entry
        in another profile derived from that specific confirmation.

        Each prototype's OWN `diarization_run_id` is the run scope for its
        cleanup, not the meeting's current one: the negatives it produced
        were written by the same confirm and therefore carry the same run
        id, while a later re-diarization's negatives about the same cluster
        id describe a different voice and belong to whoever is still
        confirmed there.
        """
        owned_transaction = self._transaction_backup is None
        if owned_transaction and not self.begin_transaction():
            return False
        profiles = self._config.get("person_profiles", [])
        if not isinstance(profiles, list):
            if owned_transaction:
                self.rollback_transaction()
            return False
        target = next(
            (
                profile
                for profile in profiles
                if isinstance(profile, dict) and profile.get("person_id") == person_id
            ),
            None,
        )
        if target is None:
            if owned_transaction:
                self.rollback_transaction()
            return False

        for proto in target.get("prototypes") or []:
            meeting_id = proto.get("meeting_id")
            sid = proto.get("diarization_speaker_id")
            if not meeting_id or not sid:
                continue
            for other in profiles:
                if not isinstance(other, dict) or other.get("person_id") == person_id:
                    continue
                self.remove_speaker_evidence(
                    other["person_id"], meeting_id=meeting_id,
                    channel=proto.get("channel"),
                    channel_recording_type=proto.get("recording_type"),
                    sids={sid}, negative=True,
                    diarization_run_id=proto.get("diarization_run_id"),
                )

        remaining = [
            profile
            for profile in profiles
            if not isinstance(profile, dict) or profile.get("person_id") != person_id
        ]
        self._config["person_profiles"] = remaining
        if not self._save():
            if owned_transaction:
                self.rollback_transaction()
            return False
        return not owned_transaction or self.commit_transaction()

    @staticmethod
    def _prototype_quality_score(speech_duration_seconds: float, segment_count: int) -> float:
        """Simple, documented heuristic: rewards clearing the same stability
        bar the suggestion service gates suggestions on (>=20s speaking time,
        >=3 agreeing segments) rather than an arbitrary scale."""
        duration_component = min(1.0, speech_duration_seconds / 20.0)
        segment_component = min(1.0, segment_count / 3.0)
        return round(duration_component * segment_component, 4)

    def add_speaker_prototype(
        self,
        person_id: str,
        embedding: list,
        *,
        recording_type: str,
        meeting_id: str,
        diarization_speaker_id: str,
        speech_duration_seconds: float,
        segment_count: int,
        created_from: str,
        channel: Optional[str] = None,
        negative: bool = False,
        diarization_run_id: Optional[str] = None,
    ) -> Optional[dict]:
        """Append a `SpeakerPrototype` to a person's positive `prototypes`
        (default) or `hard_negatives` (`negative=True`) list. Returns None
        if `person_id` doesn't exist. Unlike `save_voiceprint`, this never
        averages into a running centroid — each confirmation is kept as its
        own context-tagged prototype so a same-room-contaminated in-person
        sample never blends into a clean remote-audio sample for the same
        person (see module comment above `VALID_RECORDING_TYPES`).

        `channel` is which sidecar channel ("mic"/"system") the cluster came
        from. It must be stored, not just known at confirm time: mic and
        system channels number their diarizer clusters independently (a mic
        "SPEAKER_0" and a system "SPEAKER_0" are unrelated), so a
        `(meeting_id, diarization_speaker_id)` pair alone is ambiguous and
        cross-channel id collisions once produced hard negatives derived
        from the wrong channel's clusters. `None` is allowed only for
        legacy/enrollment paths with no channel to record — matchers fall
        back to `recording_type` as a channel proxy for those (see
        src.speaker_suggestions.prototype_channel_matches).

        `diarization_run_id` is the sidecar's `diarization_run.run_id` the
        embedding was confirmed from. Same absent-means-legacy convention as
        `channel`: it must be stored so a later run can tell "this evidence
        is from the diarization output currently on disk" from "the
        clusters have since been re-diarized and this entry's ids may not
        mean what they used to" (src.speaker_suggestions.prototype_run_matches).
        `None` for callers with no run to report, e.g. enrollment."""
        if recording_type not in self.VALID_RECORDING_TYPES:
            raise ValueError(f"Invalid recording_type: {recording_type}")
        if created_from not in self.VALID_PROTOTYPE_SOURCES:
            raise ValueError(f"Invalid created_from: {created_from}")
        if channel is not None and channel not in self.VALID_PROTOTYPE_CHANNELS:
            raise ValueError(f"Invalid channel: {channel}")
        # See save_voiceprint: validate numeric/finite/non-zero here, while
        # the active model's exact dimension is enforced at ingestion.
        embedding = validate_embedding(embedding, expected_dimension=None)

        owned_transaction = self._transaction_backup is None
        if owned_transaction and not self.begin_transaction():
            return None
        profile = self._get_person_profile_mutable(person_id)
        if profile is None:
            if owned_transaction:
                self.rollback_transaction()
            return None

        prototype = {
            "prototype_id": str(uuid.uuid4()),
            "person_id": person_id,
            "embedding_mean": embedding,
            "sample_count": 1,
            "quality_score": self._prototype_quality_score(speech_duration_seconds, segment_count),
            "recording_type": recording_type,
            "meeting_id": meeting_id,
            "diarization_speaker_id": diarization_speaker_id,
            "speech_duration_seconds": speech_duration_seconds,
            "segment_count": segment_count,
            "created_from": created_from,
            "created_at": time.time(),
        }
        if channel is not None:
            prototype["channel"] = channel
        if diarization_run_id is not None:
            prototype["diarization_run_id"] = diarization_run_id
        key = "hard_negatives" if negative else "prototypes"
        profile.setdefault(key, []).append(prototype)
        self._prune_speaker_evidence(
            profile[key],
            self.MAX_HARD_NEGATIVES_PER_CONTEXT if negative else self.MAX_PROTOTYPES_PER_CONTEXT,
            preserve_prototype_id=prototype["prototype_id"],
        )
        profile["updated_at"] = time.time()
        if not self._save():
            if owned_transaction:
                self.rollback_transaction()
            return None
        if owned_transaction and not self.commit_transaction():
            return None
        return dict(prototype)

    @staticmethod
    def _prune_speaker_evidence(
        entries: list, cap: int, *, preserve_prototype_id: Optional[str] = None,
    ) -> None:
        """Bound retained evidence per recording context deterministically."""
        preserved = next(
            (
                entry for entry in entries
                if entry.get("prototype_id") == preserve_prototype_id
            ),
            None,
        )
        grouped = {}
        for entry in entries:
            context = (entry.get("recording_type"), entry.get("channel"))
            grouped.setdefault(context, []).append(entry)
        retained = []
        for context_entries in grouped.values():
            if len(context_entries) <= cap:
                retained.extend(context_entries)
                continue
            by_meeting = {}
            for entry in context_entries:
                by_meeting.setdefault(entry.get("meeting_id"), []).append(entry)

            def rank(entry):
                def finite_number(value) -> float:
                    try:
                        number = float(value or 0.0)
                    except (TypeError, ValueError, OverflowError):
                        return float("-inf")
                    return number if math.isfinite(number) else float("-inf")

                return (
                    finite_number(entry.get("quality_score")),
                    finite_number(entry.get("created_at")),
                    str(entry.get("prototype_id") or ""),
                )

            representatives = [max(values, key=rank) for values in by_meeting.values()]
            representatives.sort(key=rank, reverse=True)
            chosen = representatives[:cap]
            chosen_ids = {id(entry) for entry in chosen}
            remaining = [entry for entry in context_entries if id(entry) not in chosen_ids]
            remaining.sort(key=rank, reverse=True)
            chosen.extend(remaining[: max(0, cap - len(chosen))])
            retained.extend(chosen)
        if preserved is not None and all(
            entry.get("prototype_id") != preserve_prototype_id for entry in retained
        ):
            context = (preserved.get("recording_type"), preserved.get("channel"))
            context_retained = [
                entry for entry in retained
                if (entry.get("recording_type"), entry.get("channel")) == context
            ]
            if context_retained:
                retained.remove(min(context_retained, key=rank))
            retained.append(preserved)
        entries[:] = retained

    def remove_speaker_evidence(
        self,
        person_id: str,
        *,
        meeting_id: str,
        channel: Optional[str],
        channel_recording_type: Optional[str],
        sids: Optional[set] = None,
        negative: bool = False,
        diarization_run_id=ANY_DIARIZATION_RUN,
    ) -> int:
        """Remove a person's positive prototypes (or hard negatives, with
        `negative=True`) belonging to one meeting+channel, optionally
        restricted to specific diarization_speaker_ids. Returns the number
        of entries removed (0 when the person doesn't exist or nothing
        matched; saves only when something was removed).

        This is the mutation half of the correction path: confirming a
        cluster that someone ELSE was previously confirmed as (the review
        UI's "Change" flow re-confirms with a different person) must remove
        the superseded evidence, or the wrong person keeps a prototype of a
        voice that isn't theirs and min-distance matching stays poisoned
        forever. Channel matching uses the same channel-or-recording_type
        fallback rule as everything else
        (src.speaker_suggestions.prototype_channel_matches), so legacy
        entries without a channel field are covered too.

        `diarization_run_id` narrows that correction to evidence from ONE
        diarization run (src.speaker_suggestions.prototype_run_matches).
        Callers working from a sidecar must pass its run id, because
        `(meeting_id, channel, sid)` is not stable across runs: a
        re-diarization numbers its clusters from SPEAKER_0 again with no
        memory of who held that id before, so without this scope confirming
        the new run's first cluster deletes the prototype an earlier run's
        confirmation recorded against a genuinely different voice.
        `ANY_DIARIZATION_RUN` (the default) removes regardless of run. Every
        in-repo caller works from a sidecar and passes a scope today, so the
        default carries no traffic; it exists so that a future caller with no
        sidecar in hand gets today's semantics by not knowing about runs,
        rather than silently filtering. Passing `None` is the distinct "the
        sidecar reports no run" scope, not the absence of one.

        The trade this scope accepts, and it is heavier than one stale
        positive prototype: a confirmation made against a superseded run can
        no longer be corrected by re-confirming the same cluster id, since
        the two are no longer recognised as the same cluster. That freezes
        the hard negatives the wrong confirmation minted as well, and those
        can include one built from a person's OWN voice -- confirm-speaker
        records each confirmed cluster as negative evidence against the other
        people confirmed in that channel, so a confirm that got the owner
        wrong hands somebody their own embedding as a reason to refuse a
        match. Re-confirming used to clear it; now it survives every later
        confirm, and self-suppression does not expire on its own. The escape
        hatch is `repair-speaker-profiles`, which drops entries by
        `prototype_id` via `remove_speaker_evidence_by_ids` and is unaffected
        by run scope. Silently destroying genuine evidence is still the worse
        failure of the two, and it is the one happening today.
        """
        from src.speaker_suggestions import prototype_channel_matches, prototype_run_matches

        profile = self._get_person_profile_mutable(person_id)
        if profile is None:
            return 0
        key = "hard_negatives" if negative else "prototypes"
        entries = profile.get(key) or []
        kept = [
            entry for entry in entries
            if not (
                entry.get("meeting_id") == meeting_id
                and prototype_channel_matches(entry, channel, channel_recording_type)
                and (sids is None or entry.get("diarization_speaker_id") in sids)
                and (
                    diarization_run_id is ANY_DIARIZATION_RUN
                    or prototype_run_matches(entry, diarization_run_id)
                )
            )
        ]
        removed = len(entries) - len(kept)
        if removed:
            profile[key] = kept
            profile["updated_at"] = time.time()
            self._save()
        return removed

    def remove_speaker_evidence_by_ids(
        self, person_id: str, entry_ids: set, *, negative: bool = False,
    ) -> int:
        """Remove specific prototypes/hard-negatives by their
        `prototype_id`. The precision counterpart to
        `remove_speaker_evidence`'s meeting+channel matching -- used by the
        repair CLI, which decides exactly which entries to drop during its
        dry-run analysis and must then remove exactly those. Returns the
        count removed; saves only when something was."""
        profile = self._get_person_profile_mutable(person_id)
        if profile is None or not entry_ids:
            return 0
        key = "hard_negatives" if negative else "prototypes"
        entries = profile.get(key) or []
        kept = [e for e in entries if e.get("prototype_id") not in entry_ids]
        removed = len(entries) - len(kept)
        if removed:
            profile[key] = kept
            profile["updated_at"] = time.time()
            self._save()
        return removed

    def set_speaker_evidence_channels(
        self, person_id: str, channels_by_entry_id: dict, *, negative: bool = False,
    ) -> int:
        """Backfill the `channel` field onto existing prototypes/hard-
        negatives (`{prototype_id: "mic" | "system"}`) -- for entries
        written before `add_speaker_prototype` recorded channels, whose
        channel the repair CLI recovered from their meeting's sidecar.
        Returns how many entries were updated; saves only when any were."""
        profile = self._get_person_profile_mutable(person_id)
        if profile is None or not channels_by_entry_id:
            return 0
        for channel in channels_by_entry_id.values():
            if channel not in self.VALID_PROTOTYPE_CHANNELS:
                raise ValueError(f"Invalid channel: {channel}")
        key = "hard_negatives" if negative else "prototypes"
        updated = 0
        for entry in profile.get(key) or []:
            channel = channels_by_entry_id.get(entry.get("prototype_id"))
            if channel is not None and entry.get("channel") != channel:
                entry["channel"] = channel
                updated += 1
        if updated:
            profile["updated_at"] = time.time()
            self._save()
        return updated

    def get_model_info(self, model_name: str) -> Optional[Dict[str, str]]:
        """
        Get metadata about a specific model.

        Args:
            model_name: Name of the model

        Returns:
            Dictionary with model metadata or None if not found
        """
        return self.SUPPORTED_MODELS.get(model_name)

    def list_supported_models(self) -> Dict[str, Dict[str, str]]:
        """Get all supported models with their metadata."""
        return self.SUPPORTED_MODELS.copy()

    def get_notifications_enabled(self) -> bool:
        """Get whether desktop notifications are enabled."""
        return self._config.get("notifications_enabled", True)

    def set_notifications_enabled(self, enabled: bool) -> bool:
        """
        Set whether desktop notifications are enabled.

        Args:
            enabled: True to enable notifications, False to disable

        Returns:
            True if saved successfully, False otherwise
        """
        self._config["notifications_enabled"] = enabled
        return self._save()

    def get_caller_id_enabled(self) -> bool:
        """Whether phone and FaceTime recordings are matched to the caller
        through iMCP (macOS; see src/call_info.py). Opt-in: only a literal
        ``True`` enables it, matching the Electron-side ``=== true`` read."""
        return self._config.get("caller_id_enabled") is True

    def set_caller_id_enabled(self, enabled: bool) -> bool:
        """Turn caller recognition on or off. Returns True if saved."""
        self._config["caller_id_enabled"] = bool(enabled)
        return self._save()

    def get_record_hotkey_enabled(self) -> bool:
        """Get whether the global record shortcut is registered at startup.

        Absence of the key = ON (back-compat). Only a literal ``False`` disables
        it, matching the Electron-side ``record_hotkey_enabled !== false`` gate,
        so a malformed non-boolean value doesn't diverge between the two reads.
        """
        return self._config.get("record_hotkey_enabled", True) is not False

    def set_record_hotkey_enabled(self, enabled: bool) -> bool:
        """
        Set whether the global record shortcut is enabled.

        Args:
            enabled: True to register the shortcut, False to disable it

        Returns:
            True if saved successfully, False otherwise
        """
        self._config["record_hotkey_enabled"] = enabled
        return self._save()

    MAX_ACCELERATOR_LENGTH = 64

    def get_record_hotkey_accelerator(self) -> Optional[str]:
        """The user's own record shortcut (an Electron accelerator), or None
        for the platform default. Anything that is not a short string reads
        as None, matching app/record-hotkey.js customAcceleratorFromConfig."""
        value = self._config.get("record_hotkey_accelerator")
        if isinstance(value, str) and 0 < len(value) <= self.MAX_ACCELERATOR_LENGTH:
            return value
        return None

    def set_record_hotkey_accelerator(self, accelerator: Optional[str]) -> bool:
        """Save the record shortcut; None (or "") restores the default.
        Returns False for a value that is not a short string, or if the save
        fails. The accelerator grammar is checked by Electron's main process,
        the only caller, before it reaches here."""
        if accelerator == "":
            accelerator = None
        if accelerator is not None and (
            not isinstance(accelerator, str) or len(accelerator) > self.MAX_ACCELERATOR_LENGTH
        ):
            return False
        self._config["record_hotkey_accelerator"] = accelerator
        return self._save()

    def get_premeeting_notifications_enabled(self) -> bool:
        """Get whether the calendar-based pre-meeting heads-up notification
        is enabled. Independent of notifications_enabled (post-meeting)."""
        return self._config.get("premeeting_notifications_enabled", True)

    def set_premeeting_notifications_enabled(self, enabled: bool) -> bool:
        """
        Set whether the calendar-based pre-meeting heads-up notification
        is enabled.

        Args:
            enabled: True to enable the pre-meeting notification, False to disable

        Returns:
            True if saved successfully, False otherwise
        """
        self._config["premeeting_notifications_enabled"] = enabled
        return self._save()

    AUTO_OPEN_MODES = ("off", "ask", "auto")
    AUTO_OPEN_PROVIDERS = ("meet", "zoom", "teams")
    AUTO_OPEN_MAX_LEAD_MINUTES = 30

    @classmethod
    def _valid_auto_open_lead(cls, value) -> bool:
        # bool is an int subclass; True must not read as 1 minute.
        return (
            isinstance(value, int)
            and not isinstance(value, bool)
            and 0 <= value <= cls.AUTO_OPEN_MAX_LEAD_MINUTES
        )

    @classmethod
    def _clean_auto_open_providers(cls, value) -> list:
        # Keep known entries so a hand-edited list never widens past what the
        # user chose; mirrors normalizeAutoOpenSettings in app/meeting-open.js.
        if not isinstance(value, list):
            return []
        return list(dict.fromkeys(p for p in value if isinstance(p, str) and p in cls.AUTO_OPEN_PROVIDERS))

    def get_auto_open_meetings(self) -> dict:
        """Get the auto-open-meetings settings; each key falls back to its
        default independently when the stored value is invalid."""
        defaults = self._get_default_config()
        mode = self._config.get("auto_open_meetings")
        lead = self._config.get("auto_open_lead_minutes")
        providers = self._config.get("auto_open_providers")
        accepted = self._config.get("auto_open_accepted_only")
        return {
            "auto_open_meetings": mode if mode in self.AUTO_OPEN_MODES else defaults["auto_open_meetings"],
            "auto_open_lead_minutes": lead if self._valid_auto_open_lead(lead) else defaults["auto_open_lead_minutes"],
            "auto_open_providers": self._clean_auto_open_providers(providers),
            "auto_open_accepted_only": accepted if isinstance(accepted, bool) else defaults["auto_open_accepted_only"],
        }

    def set_auto_open_meetings(self, mode=None, lead_minutes=None, providers=None, accepted_only=None) -> bool:
        """Set any subset of the auto-open-meetings settings in one save.

        Every provided field is validated first; on any invalid field a
        ValueError is raised and nothing is written.
        """
        if mode is not None and mode not in self.AUTO_OPEN_MODES:
            raise ValueError(f"mode must be one of {', '.join(self.AUTO_OPEN_MODES)}")
        if lead_minutes is not None and not self._valid_auto_open_lead(lead_minutes):
            raise ValueError(f"lead_minutes must be an integer from 0 to {self.AUTO_OPEN_MAX_LEAD_MINUTES}")
        if providers is not None:
            if not isinstance(providers, (list, tuple)):
                raise ValueError("providers must be a list")
            unknown = [p for p in providers if p not in self.AUTO_OPEN_PROVIDERS]
            if unknown:
                raise ValueError(
                    f"unknown provider(s): {', '.join(map(str, unknown))}; "
                    f"expected {', '.join(self.AUTO_OPEN_PROVIDERS)}"
                )
            providers = list(dict.fromkeys(providers))
        if accepted_only is not None and not isinstance(accepted_only, bool):
            raise ValueError("accepted_only must be a boolean")

        if mode is not None:
            self._config["auto_open_meetings"] = mode
        if lead_minutes is not None:
            self._config["auto_open_lead_minutes"] = lead_minutes
        if providers is not None:
            self._config["auto_open_providers"] = providers
        if accepted_only is not None:
            self._config["auto_open_accepted_only"] = accepted_only
        return self._save()

    def get_telemetry_enabled(self) -> bool:
        """Get whether anonymous usage analytics are enabled."""
        return self._config.get("telemetry_enabled", True)

    def set_telemetry_enabled(self, enabled: bool) -> bool:
        """
        Set whether anonymous usage analytics are enabled.

        Args:
            enabled: True to enable telemetry, False to disable

        Returns:
            True if saved successfully, False otherwise
        """
        self._config["telemetry_enabled"] = enabled
        return self._save()

    def get_privacy_notice_seen(self) -> bool:
        """Get whether the one-time privacy notice has been acknowledged."""
        return self._config.get("privacy_notice_seen", True) is True

    def set_privacy_notice_seen(self, seen: bool) -> bool:
        """Set the privacy notice marker and end the migration window."""
        self._config["privacy_notice_seen"] = seen
        return self._save()

    def get_hide_dock_icon(self) -> bool:
        """Get whether the dock icon should be hidden (menu bar only mode)."""
        return self._config.get("hide_dock_icon", False)

    def set_hide_dock_icon(self, enabled: bool) -> bool:
        """
        Set whether the dock icon should be hidden.

        Args:
            enabled: True to hide dock icon (menu bar only), False to show

        Returns:
            True if saved successfully, False otherwise
        """
        self._config["hide_dock_icon"] = enabled
        return self._save()

    def get_show_menu_bar_icon(self) -> bool:
        """Get whether the menu bar / system tray icon should be shown."""
        return self._config.get("show_menu_bar_icon", True)

    def set_show_menu_bar_icon(self, enabled: bool) -> bool:
        """
        Set whether the menu bar / system tray icon should be shown.

        Args:
            enabled: True to show the tray icon, False to hide it

        Returns:
            True if saved successfully, False otherwise
        """
        self._config["show_menu_bar_icon"] = enabled
        return self._save()

    def get_org_auto_backup_enabled(self) -> bool:
        """Get whether new notes should auto-upload to the org adapter (S3)
        once summarization finishes. Only takes effect when the user is signed
        in to the enterprise adapter."""
        return self._config.get("org_auto_backup_enabled", True)

    def set_org_auto_backup_enabled(self, enabled: bool) -> bool:
        self._config["org_auto_backup_enabled"] = enabled
        return self._save()

    def has_org_auto_backup_preference(self) -> bool:
        """Whether a stored auto-backup preference exists yet. Distinguishes
        an unset pref (no key) from an explicit False, so the desktop can skip
        the sign-in `/policy` fetch + seed once a preference exists and only
        pays it in the genuinely-unset sign-in window (see issue #192)."""
        return "org_auto_backup_enabled" in self._config

    def seed_org_auto_backup_default(self, default: bool) -> bool:
        """Seed the auto-backup preference from the enterprise adapter's
        `auto_share_default` policy, but ONLY if the user has no stored
        preference yet. This is the "set the default only" contract: the
        org decides the initial on/off state for a brand-new user, after
        which any explicit toggle by the user wins and is never clobbered
        by a later sign-in. Returns the effective value."""
        if "org_auto_backup_enabled" not in self._config:
            self._config["org_auto_backup_enabled"] = bool(default)
            self._save()
        return self._config["org_auto_backup_enabled"]


    def get_keep_recordings(self) -> bool:
        """Get whether audio recordings should be kept after processing."""
        return self._config.get("keep_recordings", False)

    def set_keep_recordings(self, enabled: bool) -> bool:
        """Set whether audio recordings should be kept after processing."""
        self._config["keep_recordings"] = enabled
        return self._save()

    def get_auto_install_when_idle(self) -> bool:
        """Get whether a downloaded update auto-installs (and relaunches) when
        the app is idle and nothing is in flight. Default on — removes the
        manual "Restart" click; the download/notification behaviour and the
        autoInstallOnAppQuit fallback are unaffected."""
        return self._config.get("auto_install_when_idle", True)

    def set_auto_install_when_idle(self, enabled: bool) -> bool:
        """Set whether idle auto-install is enabled."""
        self._config["auto_install_when_idle"] = enabled
        return self._save()

    def set_keep_running_enabled(self, enabled: bool) -> bool:
        """Set whether Steno keeps running when its window is closed (Linux and
        Windows). Read by the app's main process (app/config-flags.js)."""
        self._config["keep_running_enabled"] = enabled
        return self._save()

    def set_spellcheck_enabled(self, enabled: bool) -> bool:
        """Set whether spelling is checked while typing (Linux and Windows).
        Read by the app's main process (app/config-flags.js)."""
        self._config["spellcheck_enabled"] = enabled
        return self._save()

    def get_identity_matching_enabled(self) -> bool:
        """Get whether cross-recording speaker identification is enabled.
        Default off. Independent of diarization itself -- see the module
        comment above the default-config `identity_matching_enabled` entry
        for what turning this off actually stops."""
        return self._config.get("identity_matching_enabled") is True

    def set_identity_matching_enabled(self, enabled: bool) -> bool:
        """Set whether cross-recording speaker identification is enabled."""
        self._config["identity_matching_enabled"] = enabled
        return self._save()

    def get_auto_summarize_enabled(self) -> bool:
        """Get whether notes (summary/title/template report) are generated
        automatically after transcription. Default OFF — recordings stop at a
        transcript-only note and the user generates notes on demand (the
        meeting-end "Summarise" prompt, or the in-note "Generate notes" CTA).
        Only the fallback default changed; users who previously set this keep
        their stored value."""
        return self._config.get("auto_summarize_enabled", False)

    def set_auto_summarize_enabled(self, enabled: bool) -> bool:
        """Set whether notes are generated automatically after transcription."""
        self._config["auto_summarize_enabled"] = enabled
        return self._save()

    def get_summaries_deferred(self) -> bool:
        """Whether notes were left to be set up later (first-run setup on a Mac
        with little memory). Only a JSON true counts."""
        return self._config.get("summaries_deferred") is True

    def set_summaries_deferred(self, deferred: bool) -> bool:
        """Set or clear "notes set up later"."""
        self._config["summaries_deferred"] = deferred is True
        return self._save()

    def get_obsidian_sync_enabled(self) -> bool:
        """Whether notes are mirrored to an Obsidian vault folder (#413).
        Default off — the mirror only runs when the user opts in AND has set
        obsidian_vault_path. One-way, local; see app/obsidian-sync.js."""
        return self._config.get("obsidian_sync_enabled", False)

    def set_obsidian_sync_enabled(self, enabled: bool) -> bool:
        """Enable/disable the Obsidian vault mirror."""
        self._config["obsidian_sync_enabled"] = enabled
        return self._save()

    def get_obsidian_vault_path(self) -> str:
        """Absolute path to the vault folder notes are mirrored into. Empty =
        not configured (mirror stays inert even if the toggle is on)."""
        return self._config.get("obsidian_vault_path", "")

    def set_obsidian_vault_path(self, vault_path: str) -> bool:
        """Set the Obsidian vault folder. Must be an absolute path (or empty to
        clear). Mirrors set_storage_path's validation; the directory is created
        if missing so the first sync has somewhere to write."""
        if vault_path is None:
            vault_path = ""
        vault_path = vault_path.strip()

        if vault_path:
            vp = Path(vault_path)
            if not vp.is_absolute():
                logger.error(f"Obsidian vault path must be absolute: {vault_path}")
                return False
            # Ensure the target exists; on failure keep existing config unchanged.
            try:
                vp.mkdir(parents=True, exist_ok=True)
            except Exception as e:
                logger.error(f"Failed to initialize Obsidian vault path {vault_path}: {e}")
                return False

        self._config["obsidian_vault_path"] = vault_path
        return self._save()

    MCP_FOLDER_ALLOWLIST_MAX = 500
    MCP_FOLDER_ID_MAX_LEN = 128

    def get_mcp_folder_allowlist(self) -> Optional[list]:
        """Folder ids the Steno MCP server may read, or None for all meetings.

        Mirrors app/steno-mcp/store.mjs readScope(): a value that is set but
        not a list reads as an empty allowlist (nothing visible), so a
        hand-edited config can only narrow access, never widen it."""
        raw = self._config.get("mcp_folder_allowlist")
        if raw is None:
            return None
        if not isinstance(raw, list):
            return []
        return [f for f in raw if isinstance(f, str) and f]

    def set_mcp_folder_allowlist(self, folder_ids: Optional[list]) -> bool:
        """Set the MCP folder allowlist. None = all meetings. Ids must be
        non-empty strings; duplicates are dropped, order kept."""
        if folder_ids is not None:
            if not isinstance(folder_ids, list) or len(folder_ids) > self.MCP_FOLDER_ALLOWLIST_MAX:
                return False
            cleaned = []
            for fid in folder_ids:
                if (
                    not isinstance(fid, str)
                    or not fid
                    or len(fid) > self.MCP_FOLDER_ID_MAX_LEN
                ):
                    return False
                if fid not in cleaned:
                    cleaned.append(fid)
            folder_ids = cleaned
        self._config["mcp_folder_allowlist"] = folder_ids
        return self._save()

    def get_mcp_exclude_transcripts(self) -> bool:
        """When true the MCP server serves notes only: get_transcript is
        refused and search skips transcript text. Only a literal true counts."""
        return self._config.get("mcp_exclude_transcripts") is True

    def set_mcp_exclude_transcripts(self, exclude: bool) -> bool:
        self._config["mcp_exclude_transcripts"] = bool(exclude)
        return self._save()

    def get_silence_auto_stop_enabled(self) -> bool:
        """Get whether recordings auto-stop after a stretch of silence on
        both the mic and system-audio streams. Default on — the primary
        use case is "I forgot to stop a meeting" where doing nothing
        leaves a multi-hour zombie recording."""
        return self._config.get("silence_auto_stop_enabled", True)

    def set_silence_auto_stop_enabled(self, enabled: bool) -> bool:
        self._config["silence_auto_stop_enabled"] = enabled
        return self._save()

    SUPPORTED_SILENCE_AUTO_STOP_MINUTES = (2, 5, 10, 15, 30)

    def get_silence_auto_stop_minutes(self) -> int:
        """Minutes of bilateral silence before auto-stop fires. Default 5: long
        enough that normal in-meeting pauses (shared reading, breaks, muted
        stretches) don't split a meeting into two notes, short enough to still
        reclaim a forgotten recording. Constrained to the supported set so the
        Settings dropdown stays in sync with persisted values."""
        value = self._config.get("silence_auto_stop_minutes", 5)
        if value in self.SUPPORTED_SILENCE_AUTO_STOP_MINUTES:
            return value
        logger.warning(
            f"Invalid silence_auto_stop_minutes in config: {value}; falling back to 5"
        )
        return 5

    def set_silence_auto_stop_minutes(self, minutes: int) -> bool:
        if minutes not in self.SUPPORTED_SILENCE_AUTO_STOP_MINUTES:
            return False
        self._config["silence_auto_stop_minutes"] = minutes
        return self._save()


    @property
    def load_failed(self) -> bool:
        """Whether reads use in-memory defaults after a config read error."""
        return self._load_failed

    def get_transcription_engine(self) -> str:
        """Return the active ASR engine.

        One of VALID_TRANSCRIPTION_ENGINES: 'parakeet' or 'whisper' (both
        on-device) or 'openai-asr' (an OpenAI-compatible cloud endpoint).
        Falls back to 'parakeet' for unknown values. The renderer's
        Settings → Transcribe tab writes this; the live VAD pipeline reads
        it to pick which transcribe_samples() implementation to import.
        """
        value = self._config.get("transcription_engine", "parakeet")
        return value if value in self.VALID_TRANSCRIPTION_ENGINES else "parakeet"

    def set_transcription_engine(
        self,
        engine: str,
        *,
        whisper_model: Optional[str] = None,
        expected_engine: Optional[str] = None,
    ) -> bool:
        """Persist the ASR selection, raising if it no longer matches an expected engine."""
        if self._load_failed:
            return False
        if engine not in self.VALID_TRANSCRIPTION_ENGINES:
            logger.error(
                f"Invalid transcription engine: {engine}. "
                f"Must be one of {self.VALID_TRANSCRIPTION_ENGINES}"
            )
            return False
        if expected_engine is not None and expected_engine not in self.VALID_TRANSCRIPTION_ENGINES:
            logger.error("Invalid expected transcription engine")
            return False
        if whisper_model is None and expected_engine is None:
            self._config["transcription_engine"] = engine
            return self._save()

        if whisper_model is not None and (
            engine != "whisper" or whisper_model not in self.SUPPORTED_WHISPER_MODELS
        ):
            logger.error("Invalid model for Whisper engine selection")
            return False

        # Compare against the locked read so a stale instance cannot replace
        # a newer engine or skip a needed model write.
        owned_transaction = self._transaction_backup is None
        if owned_transaction and not self.begin_transaction(require_readable_disk=True):
            return False
        try:
            if expected_engine is not None and self.get_transcription_engine() != expected_engine:
                raise TranscriptionEngineChangedError("Transcription engine changed before saving")
            selection = {"transcription_engine": engine}
            if whisper_model is not None:
                selection["whisper_model"] = whisper_model
            if any(self._config.get(key) != value for key, value in selection.items()):
                self._config.update(selection)
                if not self._save():
                    return False
            return not owned_transaction or self.commit_transaction()
        finally:
            if owned_transaction:
                self.rollback_transaction()

    def get_diarization_engine(self) -> str:
        """Return the macOS speaker-diarization engine.

        One of VALID_DIARIZATION_ENGINES. Falls back to 'sortformer' for
        missing or unknown values so a hand-edited config can never select a
        backend the sidecar rejects (it fails loudly on unknown engines).
        """
        value = self._config.get("diarization_engine", "sortformer")
        return value if value in self.VALID_DIARIZATION_ENGINES else "sortformer"

    def set_diarization_engine(self, engine: str) -> bool:
        """Persist the speaker-diarization engine. Validates against
        VALID_DIARIZATION_ENGINES."""
        if engine not in self.VALID_DIARIZATION_ENGINES:
            logger.error(
                f"Invalid diarization engine: {engine}. "
                f"Must be one of {self.VALID_DIARIZATION_ENGINES}"
            )
            return False
        self._config["diarization_engine"] = engine
        return self._save()

    def get_whisper_model(self) -> str:
        """Get the configured Whisper model size."""
        model = self._config.get("whisper_model", "large-v3-turbo")
        if model not in self.SUPPORTED_WHISPER_MODELS:
            logger.warning(f"Invalid Whisper model in config: {model}; falling back to large-v3-turbo")
            return "large-v3-turbo"
        return model

    def set_whisper_model(self, model_size: str) -> bool:
        """Set the Whisper model size."""
        if self._load_failed:
            return False
        if model_size not in self.SUPPORTED_WHISPER_MODELS:
            logger.error(f"Unsupported Whisper model: {model_size}")
            return False
        self._config["whisper_model"] = model_size
        return self._save()

    def get_language_models_enabled(self) -> bool:
        """Get whether an installed language-specific Whisper model (see
        ``LANGUAGE_WHISPER_MODELS``) replaces the main model for recordings in
        its language. Default on: such a model is only ever present because
        the user downloaded it, so turning this off is the opt-out."""
        return self._config.get("language_models_enabled", True)

    def set_language_models_enabled(self, enabled: bool) -> bool:
        """Set whether installed language-specific Whisper models are used."""
        self._config["language_models_enabled"] = enabled
        return self._save()

    # ------------------------------------------------------------------
    # OpenAI-compatible ASR endpoint settings
    #
    # Only the NON-SECRET fields (url, model) live in config.json. The API
    # key is a credential and is NEVER persisted here: it is held encrypted
    # by the Electron main process (safeStorage) and injected into the
    # transcription subprocess env as STENOAI_OAI_API_KEY, exactly like the
    # cloud summariser key (get_cloud_api_key). This is deliberate -- a
    # plaintext key in config.json would leak into backups, diagnostics, and
    # sync.
    # ------------------------------------------------------------------

    def get_openai_asr_api_url(self) -> str:
        """Base URL of the OpenAI-compatible STT endpoint.

        Defaults to the official OpenAI endpoint. Users can override with
        any OpenAI-compatible server, including HTTPS providers and a local
        loopback development server.
        The transcriber appends ``/audio/transcriptions`` to this URL.
        """
        if "openai_asr_api_url" not in self._config:
            return OPENAI_ASR_DEFAULT_URL
        configured = self._config.get("openai_asr_api_url")
        safe_url = _normalise_openai_asr_api_url(configured)
        if safe_url is None and configured != "":
            logger.warning("Ignoring unsafe legacy openai_asr_api_url: %s", _redact_url_credentials(configured))
        return safe_url or ""

    def set_openai_asr_api_url(self, url: str, *, restore_disabled: bool = False) -> bool:
        """Set the base URL for the OpenAI-compatible STT endpoint.

        Rejects blank URLs, credentials, queries, fragments, and plaintext
        remote endpoints. HTTP is allowed only for loopback development
        servers; all other hosts must use HTTPS. Guarded rollback may restore
        the empty sentinel for a previously unusable URL.
        """
        if url == "" and restore_disabled:
            self._config["openai_asr_api_url"] = ""
            return self._save()
        if not url or not url.strip():
            logger.error("openai_asr_api_url must not be empty")
            return False
        clean_url = _normalise_openai_asr_api_url(url)
        if clean_url is None:
            logger.error(
                "openai_asr_api_url URL must be HTTPS (or HTTP to a private network) without "
                "credentials, queries, or fragments: %s",
                _redact_url_credentials(url),
            )
            return False
        self._config["openai_asr_api_url"] = clean_url
        return self._save()

    def has_legacy_openai_asr_api_key(self) -> bool:
        """Whether the locked in-memory config still carries plaintext ASR key text.

        Call this only while a transaction is active for a settings mutation.
        A non-empty raw string is enough to block an endpoint change even when
        it is malformed: only migration may delete that value, and it does so
        with a separate digest-bound compare-and-delete operation.
        """
        legacy_key = self._config.get("openai_asr_api_key")
        return isinstance(legacy_key, str) and legacy_key != ""

    def get_openai_asr_api_key(self) -> str:
        """Bearer token for the OpenAI-compatible STT endpoint.

        Read from the env var set by Electron via safeStorage (mirrors
        get_cloud_api_key). NEVER stored in config.json. Empty string when
        unset.
        """
        import os
        return os.environ.get("STENOAI_OAI_API_KEY", "")

    def remove_legacy_openai_asr_api_key(
        self, expected_snapshot_digest: Optional[str] = None,
    ) -> bool:
        """Remove a plaintext legacy ASR key, optionally via locked CAS.

        The migration CLI always supplies a SHA-256 digest of Electron's
        single-read legacy snapshot.  Re-reading under the config lock avoids
        deleting a replacement entered after Electron read the old plaintext.
        Direct in-process callers retain the historical no-digest behaviour.
        """
        if expected_snapshot_digest is None:
            if "openai_asr_api_key" not in self._config:
                return True
            legacy_key = self._config.pop("openai_asr_api_key")
            if self._save():
                return True
            self._config["openai_asr_api_key"] = legacy_key
            return False

        if not re.fullmatch(r"[0-9a-f]{64}", expected_snapshot_digest):
            return False

        lock_path = str(self.config_path) + ".lock"
        try:
            with filelock.FileLock(lock_path, timeout=self._SAVE_LOCK_TIMEOUT):
                current = self._read_disk_for_merge()
                if current is None:
                    return False
                current_digest = _legacy_openai_asr_snapshot_digest(current)
                if current_digest is None:
                    # Another writer already removed the key. Nothing remains
                    # to delete, and crucially no replacement was discarded.
                    return "openai_asr_api_key" not in current
                if not hmac.compare_digest(current_digest, expected_snapshot_digest):
                    return False
                current.pop("openai_asr_api_key")
                _atomic_write_json(self.config_path, current)
                self._config = current
                self._snapshot = copy.deepcopy(current)
                logger.info("Removed migrated legacy OpenAI ASR credential")
                return True
        except (filelock.Timeout, OSError, ValueError):
            return False

    def get_openai_asr_model(self) -> str:
        """Model name passed to the OpenAI-compatible STT endpoint.

        Defaults to ``whisper-1`` (the standard OpenAI Whisper model).
        Groq uses ``whisper-large-v3``; other providers vary.
        """
        return _normalise_openai_asr_model(
            self._config.get("openai_asr_model", "whisper-1")
        ) or "whisper-1"

    def set_openai_asr_model(self, model: str) -> bool:
        """Set the model name for the OpenAI-compatible STT endpoint."""
        clean_model = _normalise_openai_asr_model(model)
        if clean_model is None:
            logger.error("openai_asr_model has an invalid format")
            return False
        self._config["openai_asr_model"] = clean_model
        return self._save()

    def get_system_audio_enabled(self) -> bool:
        """Get whether system audio capture is enabled."""
        return self._config.get("system_audio_enabled", True)

    def set_system_audio_enabled(self, enabled: bool) -> bool:
        """
        Set whether system audio capture is enabled.

        Args:
            enabled: True to enable system audio capture, False to disable

        Returns:
            True if saved successfully, False otherwise
        """
        self._config["system_audio_enabled"] = enabled
        return self._save()

    def get_auto_detect_meetings_enabled(self) -> bool:
        """Get whether auto-detect meetings is enabled."""
        return self._config.get("auto_detect_meetings_enabled", True)

    def set_auto_detect_meetings_enabled(self, enabled: bool) -> bool:
        """Set whether auto-detect meetings is enabled."""
        self._config["auto_detect_meetings_enabled"] = enabled
        return self._save()

    def get_auto_record_meetings_enabled(self) -> bool:
        """Get whether a detected meeting is recorded without asking."""
        return self._config.get("auto_record_meetings_enabled", False) is True

    def set_auto_record_meetings_enabled(self, enabled: bool) -> bool:
        """Set whether a detected meeting is recorded without asking."""
        self._config["auto_record_meetings_enabled"] = bool(enabled)
        return self._save()

    def get_launch_on_login(self) -> bool:
        """Get whether Steno launches automatically on login."""
        # Fall back to True so existing installs whose config predates this
        # key default ON (the feature ships enabled-for-everyone; users opt out
        # in Settings). main.js re-applies the OS login item on every startup.
        return self._config.get("launch_on_login", True)

    def set_launch_on_login(self, enabled: bool) -> bool:
        """Set whether Steno launches automatically on login."""
        self._config["launch_on_login"] = enabled
        return self._save()

    def get_language(self) -> str:
        """Get the configured language code for transcription and summarization."""
        # Fall back to "auto" (not "en") so legacy configs saved before the
        # "language" field existed, or ones missing just that key, agree with
        # the "auto" default in _get_default_config() and auto-detect the
        # transcript's language instead of silently defaulting to English (#281).
        return self._config.get("language", "auto")

    def get_whisper_language(self) -> str:
        """Map the UI language code to the code the ASR engine understands.

        whisper.cpp (and Parakeet's language hint) only know ``"zh"`` for
        Chinese — the Simplified/Traditional distinction is a post-transcription
        conversion, not an ASR mode — so both ``zh-Hans`` and ``zh-Hant`` fold
        to ``zh`` here. Every other code passes through unchanged.
        """
        code = self.get_language()
        if code in ("zh-Hans", "zh-Hant"):
            return "zh"
        return code

    def get_chinese_variant(self) -> Optional[str]:
        """Return the target Chinese script for output conversion.

        ``"traditional"`` for ``zh-Hant``, ``"simplified"`` for ``zh-Hans``,
        and ``None`` for any non-Chinese language (no conversion needed).
        Consumed by ``src.chinese.apply_variant``.
        """
        code = self.get_language()
        if code == "zh-Hant":
            return "traditional"
        if code == "zh-Hans":
            return "simplified"
        return None

    def set_language(self, language_code: str) -> bool:
        """
        Set the language for transcription and summarization.

        Args:
            language_code: Language code (e.g., "en", "de", "auto")

        Returns:
            True if saved successfully, False otherwise
        """
        # Legacy "zh" (pre Simplified/Traditional split) is still accepted and
        # normalised to Simplified, matching the on-load migration.
        if language_code == "zh":
            language_code = "zh-Hans"

        if language_code not in self.SUPPORTED_LANGUAGES:
            logger.error(f"Unsupported language code: {language_code}")
            return False

        self._config["language"] = language_code
        return self._save()

    def get_language_name(self, language_code: Optional[str] = None) -> str:
        """Get the display name for a language code."""
        if language_code is None:
            language_code = self.get_language()
        return (
            self.SUPPORTED_LANGUAGES.get(language_code)
            or self._LANGUAGE_NAMES.get(language_code)
            or (language_code.upper() if language_code else "Unknown")
        )

    def get_microphone_device(self) -> Dict[str, Optional[str]]:
        """Get the selected microphone device (None/None = system default)."""
        return {
            "device_id": self._config.get("microphone_device_id"),
            "label": self._config.get("microphone_device_label"),
        }

    def set_microphone_device(
        self, device_id: Optional[str], label: Optional[str]
    ) -> bool:
        """
        Set the microphone device to record from.

        Args:
            device_id: browser MediaDeviceInfo.deviceId, or None/"default" to
                clear back to the OS system default input device
            label: human-readable device label, stored so Settings can display
                the selection even before enumerateDevices() re-resolves it

        Returns:
            True if saved successfully, False otherwise
        """
        if not device_id or device_id == "default":
            self._config["microphone_device_id"] = None
            self._config["microphone_device_label"] = None
        else:
            self._config["microphone_device_id"] = device_id
            self._config["microphone_device_label"] = label or None
        return self._save()

    # --- AI provider settings ---

    VALID_AI_PROVIDERS = ("local", "remote", "cloud", "adapter")
    # 'litellm' and 'custom' share one OpenAI-compatible code path; 'litellm' is
    # the named, guided choice for an organisation's LiteLLM gateway. Each keeps
    # an address of its own (litellm_api_url, cloud_api_url), so choosing one
    # never sends a meeting to the address entered for the other. An existing
    # 'custom' config is never rewritten to 'litellm'.
    VALID_CLOUD_PROVIDERS = ("openai", "anthropic", "bedrock", "custom", "openrouter", "litellm")

    # AWS Bedrock has ~30 regions; we surface the common ones in the UI but
    # accept any value as set_bedrock_region trusts the caller. Defaulting to
    # us-east-1 because that's where new Bedrock features land first and the
    # widest model selection lives.
    DEFAULT_BEDROCK_REGION = "us-east-1"

    # Claude on Bedrock — curated dropdown for the Settings UI. Bedrock model
    # IDs are versioned (`:0`, `:1`, …) and prefixed with the model provider
    # (`anthropic.`); cross-region inference profiles override these at call
    # time when set. Keep this list small and current; users who want a model
    # not on the list can paste it into the "Custom…" entry.
    SUPPORTED_BEDROCK_MODELS = (
        "anthropic.claude-sonnet-4-5-20250929-v1:0",
        "anthropic.claude-haiku-4-5-20251001-v1:0",
        "anthropic.claude-opus-4-1-20250805-v1:0",
        "anthropic.claude-3-5-sonnet-20241022-v2:0",
        "anthropic.claude-3-5-haiku-20241022-v1:0",
    )

    def get_ai_provider(self) -> str:
        """Get the configured AI provider ('local', 'remote', 'cloud', or
        'adapter'). 'adapter' routes AI requests through a signed-in org's
        adapter so the desktop never sees the provider key — see
        get_adapter_url / get_adapter_token below for how the desktop's
        Electron main passes the session into the Python subprocess."""
        value = self._config.get("ai_provider", "local")
        return value if value in self.VALID_AI_PROVIDERS else "local"

    def set_ai_provider(self, provider: str) -> bool:
        """Set the AI provider mode."""
        if provider not in self.VALID_AI_PROVIDERS:
            logger.error(f"Invalid AI provider: {provider}. Must be one of {self.VALID_AI_PROVIDERS}")
            return False
        self._config["ai_provider"] = provider
        return self._save()

    def get_remote_ollama_url(self) -> str:
        """Get the remote Ollama server URL."""
        return self._config.get("remote_ollama_url", "")

    def set_remote_ollama_url(self, url: str) -> bool:
        """Set the remote Ollama server URL."""
        self._config["remote_ollama_url"] = url.strip()
        return self._save()

    def get_cloud_api_url(self) -> str:
        """The address entered for the selected provider ('custom' or 'litellm')."""
        value = self._config.get(self._cloud_api_url_key(self.get_cloud_provider()), "")
        return value if isinstance(value, str) else ""

    @staticmethod
    def _cloud_api_url_key(provider: str) -> str:
        return "litellm_api_url" if provider == "litellm" else "cloud_api_url"

    def set_cloud_api_url(self, url: str, provider: Optional[str] = None) -> bool:
        """Set the address of ``provider`` (default: the selected one)."""
        self._config[self._cloud_api_url_key(provider or self.get_cloud_provider())] = url.strip()
        return self._save()

    def get_cloud_api_key(self) -> str:
        """Get the cloud API key from env var (set by Electron via safeStorage).

        Electron keeps one key per service and names the service this one
        belongs to. The provider and the custom address are read from
        config.json here, later than Electron read them, so a key whose
        service is no longer the configured one is not used: it must never
        reach a party it was not entered for. Without that name (a key set by
        hand for the CLI) the key is used as it is.
        """
        import os
        key = os.environ.get("STENOAI_CLOUD_API_KEY", "")
        if not key or not self.cloud_api_key_withheld():
            return key
        logger.error("Cloud API key belongs to another service or address than the configured one; not using it")
        return ""

    def cloud_api_key_withheld(self) -> bool:
        """True when Electron started this job for another service or address
        than the one configured by now, whether that service had a key or not.
        The request was meant for that other service, so it must not go ahead
        without a key either (a LiteLLM gateway may take requests without one)."""
        import os
        bound_provider = os.environ.get("STENOAI_CLOUD_API_KEY_PROVIDER")
        if bound_provider is None:
            return False
        provider = self.get_cloud_provider()
        if bound_provider != provider:
            return True
        return (provider in ("custom", "litellm")
                and os.environ.get("STENOAI_CLOUD_API_KEY_URL", "") != self.get_cloud_api_url())

    def get_adapter_url(self) -> str:
        """Get the org adapter base URL (set by Electron when a session is
        active). The summariser uses this when ai_provider == 'adapter' to
        route AI requests through the customer's adapter instead of touching
        a provider key directly."""
        import os
        return os.environ.get("STENOAI_ADAPTER_URL", "").rstrip("/")

    def get_adapter_token(self) -> str:
        """Get the org adapter JWT (set by Electron from the persisted session)."""
        import os
        return os.environ.get("STENOAI_ADAPTER_TOKEN", "")

    # Per-provider sensible defaults. Used when the user switches provider for
    # the first time and we have no remembered model for that provider yet.
    CLOUD_MODEL_DEFAULTS = {
        "openai": "gpt-6-luna",
        "anthropic": "claude-haiku-4-5-20251001",
        "bedrock": "anthropic.claude-haiku-4-5-20251001-v1:0",
        "custom": "gpt-4o-mini",
        # Kept in step with src.cloud_providers.OPENROUTER_DEFAULT_MODEL
        # (asserted by tests/test_openrouter_provider.py).
        "openrouter": "google/gemini-2.5-flash",
        # Kept in step with src.cloud_providers.LITELLM_DEFAULT_MODEL. Gateway
        # model names are the admin's; setup replaces this with a listed one.
        "litellm": "gpt-4o-mini",
    }

    def get_cloud_provider(self) -> str:
        """Get the cloud provider type. One of VALID_CLOUD_PROVIDERS; falls
        back to 'openai' for unknown values (e.g. config from a future
        version with a provider this build doesn't know about)."""
        value = self._config.get("cloud_provider", "openai")
        return value if value in self.VALID_CLOUD_PROVIDERS else "openai"

    # --- Bedrock-specific knobs ---
    # Stored as plain config (not env-var-secret like the API key) because
    # region + inference profile are not credentials. The API key still
    # flows through STENOAI_CLOUD_API_KEY exactly like the other providers.

    def get_bedrock_region(self) -> str:
        """AWS region used as the Bedrock endpoint host. Defaults to us-east-1
        when unset. Cross-region inference profiles override which regions
        actually serve traffic but the request still has to land somewhere."""
        value = self._config.get("bedrock_region")
        if not isinstance(value, str) or not value.strip():
            return self.DEFAULT_BEDROCK_REGION
        return value.strip()

    def set_bedrock_region(self, region: str) -> bool:
        """Persist the AWS region. A legitimate typo (e.g. "us-eest-1")
        still surfaces as a clear 404 / DNS error at request time rather
        than silently here — but the value must at least be shaped like a
        real AWS region code, so a string crafted to redirect the request
        to a different host (`user@host` URL syntax) can't be saved."""
        cleaned = (region or "").strip()
        if not cleaned:
            logger.error("Bedrock region cannot be empty")
            return False
        if not BEDROCK_REGION_RE.fullmatch(cleaned):
            logger.error(f"Rejected malformed Bedrock region: {cleaned!r}")
            return False
        self._config["bedrock_region"] = cleaned
        return self._save()

    def get_bedrock_inference_profile(self) -> str:
        """Optional cross-region inference profile ID, e.g.
        'us.anthropic.claude-haiku-4-5-20251001-v1:0'. When set this is used
        as the modelId in the Converse URL path so Bedrock routes the
        request across the profile's regions instead of pinning to one.
        Empty means 'use the bare model id'.

        Stripped on read so a whitespace-only stored value (e.g. from a
        hand-edited config.json) doesn't survive the `target = profile or
        model_id` check in _bedrock_chat and produce a URL with `%20`s in
        place of the model id."""
        value = self._config.get("bedrock_inference_profile", "")
        if not isinstance(value, str):
            return ""
        return value.strip()

    def set_bedrock_inference_profile(self, profile: str) -> bool:
        """Persist the inference profile. Empty string clears it — equivalent
        to 'use the bare model id'."""
        self._config["bedrock_inference_profile"] = (profile or "").strip()
        return self._save()

    def set_cloud_provider(self, provider: str) -> bool:
        """Set the cloud provider type."""
        if provider not in self.VALID_CLOUD_PROVIDERS:
            logger.error(f"Invalid cloud provider: {provider}. Must be one of {self.VALID_CLOUD_PROVIDERS}")
            return False
        self._config["cloud_provider"] = provider
        return self._save()

    def _get_cloud_models_map(self) -> dict:
        """Per-provider model store. Migration is handled in __init__ so this
        just returns the dict (or empty)."""
        models = self._config.get("cloud_models")
        if not isinstance(models, dict):
            models = {}
            self._config["cloud_models"] = models
        return models

    def get_cloud_model(self) -> str:
        """Get the cloud model for the currently selected provider. Each
        provider has its own remembered model so switching providers doesn't
        carry an incompatible model name across (e.g. a Claude model into
        OpenAI). Falls back to the per-provider default on first use."""
        provider = self.get_cloud_provider()
        models = self._get_cloud_models_map()
        if provider in models and isinstance(models[provider], str) and models[provider].strip():
            return models[provider]
        return self.CLOUD_MODEL_DEFAULTS.get(provider, "gpt-4o-mini")

    def set_cloud_model(self, model: str, provider: Optional[str] = None) -> bool:
        """Set the cloud model of ``provider`` (default: the selected one)."""
        selected = self.get_cloud_provider()
        provider = provider or selected
        models = self._get_cloud_models_map()
        models[provider] = model.strip()
        self._config["cloud_models"] = models
        # Mirror to legacy 'cloud_model' so any code still reading the flat
        # field sees the active provider's choice. Safe to remove once no
        # consumers reference it.
        if provider == selected:
            self._config["cloud_model"] = model.strip()
        return self._save()

    def get_user_name(self) -> str:
        """Get the user's first name (for greetings). Empty string when unset."""
        value = self._config.get("user_name")
        if not isinstance(value, str):
            return ""
        return value.strip()

    def set_user_name(self, name: str) -> bool:
        """Persist the user's first name. Trims whitespace; an empty name
        clears the field."""
        cleaned = (name or "").strip()
        # Cap to a sane length so a paste of someone's whole bio doesn't end
        # up in the greeting.
        if len(cleaned) > 60:
            cleaned = cleaned[:60]
        self._config["user_name"] = cleaned
        return self._save()

    def get_anonymous_id(self) -> str:
        """Get the anonymous telemetry ID, generating one if missing."""
        anon_id = self._config.get("anonymous_id")
        if not anon_id:
            anon_id = str(uuid.uuid4())
            self._config["anonymous_id"] = anon_id
            self._save()
        return anon_id

    def get(self, key: str, default: Any = None) -> Any:
        """Get a configuration value."""
        return self._config.get(key, default)

    def set(self, key: str, value: Any) -> bool:
        """Set a configuration value and save."""
        self._config[key] = value
        return self._save()


# Global config instance
_config_instance: Optional[Config] = None


def get_config() -> Config:
    """Get the global config instance (singleton pattern)."""
    global _config_instance
    if _config_instance is None:
        _config_instance = Config()
    return _config_instance


def storage_location_reachable(base: Path) -> bool:
    """Whether a chosen storage folder is there to write into.

    Choosing a folder creates recordings/, transcripts/ and output/ in it
    (set_storage_path). A folder that is missing, or that has none of the
    three, is a drive or share that is not there right now, or the empty
    mount point it leaves behind. Creating the folders then would put the
    notes on another disk, where they vanish from Steno once the drive is
    back. Mirrored by storageLocationReachable() in app/main.js.
    """
    try:
        if not base.is_dir():
            return False
        return any((base / sub).is_dir() for sub in ("recordings", "transcripts", "output"))
    except OSError:
        return False


class StorageLocationUnavailable(OSError):
    """The chosen storage folder is not there (a drive or share not mounted)."""

    def __init__(self, path: Path):
        self.path = path
        super().__init__(f"Storage location not reachable: {path}")


def get_data_dirs() -> Dict[str, Path]:
    """
    Centralised path resolution for recordings, transcripts, and output.

    Returns dict with keys: recordings, transcripts, output.
    Uses custom storage_path from config if set, otherwise falls back to
    the per-OS user data dir (see get_user_data_dir) when bundled, or the
    repo root when running from source.
    """
    config = get_config()
    custom = config.get_storage_path()

    if os.environ.get("STENOAI_USER_DATA_DIR"):
        # Keystone: the e2e isolation dir is the hardest override — it must beat
        # a user's custom storage_path too, so a test can never escape the temp
        # dir to a real configured recordings/transcripts location.
        base = get_user_data_dir()
    elif custom:
        base = Path(custom)
    elif is_bundled():
        base = get_user_data_dir()
    else:
        base = Path(__file__).parent.parent  # project root in dev (source)

    dirs = {
        "recordings": base / "recordings",
        "transcripts": base / "transcripts",
        "output": base / "output",
    }

    if custom and not os.environ.get("STENOAI_USER_DATA_DIR") and not storage_location_reachable(base):
        raise StorageLocationUnavailable(base)

    for d in dirs.values():
        d.mkdir(parents=True, exist_ok=True)

    return dirs


def resolve_runtime_tag(model_id: str) -> str:
    """Map a canonical GGUF model id to its NVFP4/MLX-engine tag on Apple
    Silicon; a no-op everywhere else (including for models with no MLX
    equivalent, e.g. llama3.2:3b).

    This is the ONLY place a GGUF id is ever translated to an NVFP4 tag.
    config.json, SUPPORTED_MODELS, and every migration/validation path keep
    using the canonical GGUF id — callers must call this at the point a
    literal Ollama model string is about to be sent, not before.
    """
    if not is_apple_silicon():
        return model_id
    return Config._MLX_EQUIVALENTS.get(model_id, model_id)
