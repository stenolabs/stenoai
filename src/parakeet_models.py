"""Parakeet model registry + installer.

Mirrors ``src/whisper_models.py`` so the Settings / Setup IPC handlers
can list both engines through one shape — name, size, description,
``is_installed`` — without branching on engine in the renderer.

The active model id comes from ``src.parakeet`` which dispatches
between the MLX backend (mac) and the ONNX backend (Windows / Linux).
The user-facing name and behaviour are the same on every platform;
only the underlying HuggingFace repo (and thus the on-disk size +
cache layout) differs. Sizes here reflect the int8-quantised ONNX
encoder on Windows and the published MLX snapshot on mac.
"""
from __future__ import annotations

import logging
import os
import ssl
import sys
from pathlib import Path
from typing import Callable, Optional

from src.parakeet import DEFAULT_MODEL_ID  # platform-dispatched

logger = logging.getLogger(__name__)

_LAST_DOWNLOAD_ERROR: str | None = None
_SAW_SSL_CERTIFICATE_WARNING = False


def get_last_download_error() -> str | None:
    """Return the last sanitized download failure, for CLI JSON responses."""
    return _LAST_DOWNLOAD_ERROR


def _configure_tls_for_huggingface() -> None:
    """Apply the explicit CA choice or certifi before Hugging Face opens HTTPS.

    ``simple_recorder.py`` imports ``src.tls_bootstrap`` at CLI startup, but this
    module is also usable directly from tests and future entrypoints. Keep the
    TLS contract local to the code that imports ``huggingface_hub`` so model
    downloads do not depend on every caller remembering the bootstrap order.
    """
    from src import tls_bootstrap

    tls_bootstrap.configure()


def _missing_ca_override_error() -> str | None:
    """A fixed message naming CA variables whose path is missing or the wrong kind.

    tls_bootstrap removes such a variable so unrelated commands keep working,
    which would leave the download trusting certifi instead of the CA the
    operator meant. Refuse and name the variable (never its value, which is a
    local path) so the fix is obvious.
    """
    from src import tls_bootstrap

    _configure_tls_for_huggingface()
    missing = tls_bootstrap.missing_ca_variables()
    if not missing:
        return None
    names = " and ".join(missing)
    verb = "points" if len(missing) == 1 else "point"
    return (
        f"Parakeet model download failed because {names} {verb} at a path that "
        "doesn't exist or is the wrong kind (SSL_CERT_FILE needs a file, "
        "SSL_CERT_DIR a folder). Fix or remove it, then restart Steno."
    )


def _is_ssl_certificate_text(text: str) -> bool:
    return "CERTIFICATE_VERIFY_FAILED" in text or "unable to get local issuer certificate" in text


def _is_ssl_certificate_error(error: BaseException) -> bool:
    """Return True for direct or wrapped certificate verification failures."""
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, ssl.SSLCertVerificationError):
            return True
        if _is_ssl_certificate_text(str(current)):
            return True
        current = current.__cause__ or current.__context__
    return False


def _ssl_certificate_reason(error: BaseException) -> str | None:
    """Return only a fixed reason from OpenSSL's structured verify code.

    Exception text can contain request URLs and local CA paths. Never include
    it in the download error or log, even when a client wraps the SSL error.
    """
    reasons = {
        9: "certificate is not yet valid",
        10: "certificate expired",
        62: "certificate hostname mismatch",
        18: "certificate issuer is not trusted",
        19: "certificate issuer is not trusted",
        20: "certificate issuer is not trusted",
        21: "certificate issuer is not trusted",
        27: "certificate issuer is not trusted",
    }
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, ssl.SSLCertVerificationError):
            return reasons.get(getattr(current, "verify_code", None))
        current = current.__cause__ or current.__context__
    return None


class _SslCertificateWarningFilter(logging.Filter):
    """Remember known Hub TLS warnings without emitting their raw text."""

    def filter(self, record: logging.LogRecord) -> bool:
        global _SAW_SSL_CERTIFICATE_WARNING
        if _is_ssl_certificate_text(record.getMessage()):
            _SAW_SSL_CERTIFICATE_WARNING = True
            return False
        return True


_SSL_WARNING_FILTER = _SslCertificateWarningFilter()


SUPPORTED_PARAKEET_MODELS: dict[str, dict] = {
    DEFAULT_MODEL_ID: {
        "name": "Parakeet TDT v3",
        "size": "670MB" if sys.platform != "darwin" else "2.5GB",
        "description": (
            "Highest quality. Supports live transcription in English "
            "and 25 European languages — Spanish, French, German, "
            "Italian, Portuguese, Dutch, Russian, Polish, Czech, and "
            "16 others."
        ),
        "speed": "very fast",
        "quality": "excellent",
    },
}

_REQUIRED_SNAPSHOT_FILES: dict[str, tuple[str, ...]] = {
    "mlx-community/parakeet-tdt-0.6b-v3": (
        "config.json",
        "model.safetensors",
    ),
    "istupakov/parakeet-tdt-0.6b-v3-onnx": (
        "config.json",
        "encoder-model.int8.onnx",
        "decoder_joint-model.int8.onnx",
        "vocab.txt",
    ),
}



def _hf_cache_dir_for(model_id: str) -> Path:
    """HuggingFace hub cache directory for a given repo id.

    HF's on-disk layout is ``<hub>/models--<org>--<repo>/``. This must find
    the directory huggingface_hub itself downloads into, so it mirrors the
    hub's resolution in ``huggingface_hub/constants.py`` step for step:

    1. ``HF_HUB_CACHE`` — newest, preferred env var.
    2. ``HUGGINGFACE_HUB_CACHE`` — older alias still honoured by HF.
    3. ``$HF_HOME/hub`` — when only the umbrella home is set.
    4. ``$XDG_CACHE_HOME/huggingface/hub`` — the XDG cache. Flatpak sets
       ``XDG_CACHE_HOME`` to the app's private cache, so skipping this step
       had the download land there while ``is_installed`` and the
       ``refs/main`` repair looked in ``~/.cache``: a complete model that
       never loaded offline.
    5. ``~/.cache/huggingface/hub`` — platform default.

    Like the hub, ``HF_HOME`` and the final hub path get ``~`` and ``$VAR``
    expansion, and a variable that is set counts even when empty (the hub uses
    ``os.getenv(name, default)``, not ``or``).

    Without HF_HUB_CACHE in the precedence chain, anyone using the
    modern env var would see ``is_installed`` falsely report False even
    after a successful download.
    """
    default_home = os.path.join(os.path.expanduser("~"), ".cache")
    hf_home = os.path.expandvars(
        os.path.expanduser(
            os.getenv(
                "HF_HOME",
                os.path.join(os.getenv("XDG_CACHE_HOME", default_home), "huggingface"),
            )
        )
    )
    legacy_hub_cache = os.getenv("HUGGINGFACE_HUB_CACHE", os.path.join(hf_home, "hub"))
    hub_cache = os.path.expandvars(os.path.expanduser(os.getenv("HF_HUB_CACHE", legacy_hub_cache)))
    folder_name = "models--" + model_id.replace("/", "--")
    return Path(hub_cache) / folder_name


def is_installed(model_id: str = DEFAULT_MODEL_ID) -> bool:
    """Return True iff a complete runtime snapshot is present on disk.

    HuggingFace creates the snapshot directory and config symlink before a
    large weight download finishes. Treating any non-empty snapshot as
    installed makes the next backend process force ``HF_HUB_OFFLINE=1``, so it
    can neither resume the partial download nor load the missing weights.
    Require every file the selected runtime opens instead.

    This stays free of ``huggingface_hub`` imports because
    ``maybe_enable_offline`` must set its environment before the hub is first
    imported.
    """
    return bool(_complete_snapshots(model_id))


def _complete_snapshots(model_id: str) -> list[Path]:
    """Snapshot directories holding every runtime file, newest first."""
    required_files = _REQUIRED_SNAPSHOT_FILES.get(model_id)
    if required_files is None:
        return []

    snapshots = _hf_cache_dir_for(model_id) / "snapshots"
    complete = []
    try:
        for snapshot in snapshots.iterdir():
            if not snapshot.is_dir():
                continue
            try:
                if all(
                    (snapshot / name).is_file()
                    and (snapshot / name).stat().st_size > 0
                    for name in required_files
                ):
                    complete.append((snapshot.stat().st_mtime, snapshot))
            except OSError:
                continue
    except OSError:
        return []
    return [snapshot for _, snapshot in sorted(complete, reverse=True)]


def _write_main_ref(model_id: str, revision: str) -> None:
    """Point the cache's ``refs/main`` at ``revision``.

    The app loads models by repo id, which resolves ``main``. Offline, the hub
    can only do that through ``refs/main``, and it writes that file only when a
    download asks for ``main`` by name. A download pinned to a commit hash
    leaves no ref, so the model sits complete on disk and still can't load.
    """
    ref = _hf_cache_dir_for(model_id) / "refs" / "main"
    try:
        if ref.is_file() and ref.read_text().strip() == revision:
            return
        ref.parent.mkdir(parents=True, exist_ok=True)
        tmp = ref.with_name(f".main.{os.getpid()}.tmp")
        tmp.write_text(revision)
        os.replace(tmp, ref)
    except OSError as e:
        logger.warning("Could not record refs/main for %s: %s", model_id, e)


def _repair_main_ref(model_id: str) -> None:
    """Make ``refs/main`` point at a complete snapshot before going offline.

    A pinned download from before _download_snapshot wrote the ref is complete
    but unloadable, and is_installed() means it is never downloaded again; this
    lets it load as it is. A ref to a partial or deleted snapshot (an
    interrupted download of a newer revision, say) would fail the same way
    while an older complete one sits beside it, so that is moved too. A ref
    that already points at a complete snapshot is left alone.
    """
    complete = _complete_snapshots(model_id)
    if not complete:
        return
    ref = _hf_cache_dir_for(model_id) / "refs" / "main"
    try:
        if ref.is_file() and ref.read_text().strip() in {snapshot.name for snapshot in complete}:
            return
    except (OSError, UnicodeError):
        pass
    _write_main_ref(model_id, complete[0].name)


def maybe_enable_offline(model_id: str = DEFAULT_MODEL_ID) -> bool:
    """Force fully-offline HuggingFace resolution when the model is already
    on disk, so loading a cached model makes ZERO network calls (and can't
    hang on a flaky network). Returns whether offline mode was enabled.

    ``huggingface_hub`` reads ``HF_HUB_OFFLINE`` once, at import time, so this
    must run BEFORE the hub is first imported. The backends call it at the top
    of ``_load_model``, immediately before importing parakeet-mlx / onnx-asr,
    which is the latest-safe and only symmetric point.

    Gated on ``is_installed`` so a first-ever or interrupted download is left
    online and can finish. Once every runtime-required file is present, loading
    switches to fully offline resolution.

    ``setdefault`` so an operator who explicitly exported ``HF_HUB_OFFLINE=0``
    for debugging isn't overridden.
    """
    if not is_installed(model_id):
        return False
    _repair_main_ref(model_id)
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    return True


def disable_implicit_hf_token() -> None:
    """Never send an implicit HuggingFace token when pulling our bundled models.

    Parakeet's weights live in PUBLIC HF repos, so they download fine
    anonymously. But ``huggingface_hub`` auto-attaches an *implicit* token to
    every request — from ``HF_TOKEN`` / ``HUGGING_FACE_HUB_TOKEN`` in the
    environment or a cached ``~/.cache/huggingface/token``. The desktop app is
    spawned by Electron and inherits the user's shell environment, so a stray,
    expired, or wrong-account token turns an anonymous public download into an
    ``HTTP 401 Unauthorized`` (a HEAD on config.json 401s, then parakeet-mlx
    masks the real cause with a bogus local-path ``FileNotFoundError``).

    ``HF_HUB_DISABLE_IMPLICIT_TOKEN=1`` tells the hub to send NO token unless
    one is passed explicitly — which we never do for these public pulls — so
    they're always anonymous and can't be broken by the user's environment. We
    only decline to *send* the token; we never read, mutate, or delete it.

    Like ``HF_HUB_OFFLINE``, the hub snapshots this constant at import time, so
    this MUST run before ``huggingface_hub`` is first imported (transitively via
    parakeet-mlx / onnx-asr). Callers invoke it at the top of ``_load_model``,
    right beside ``maybe_enable_offline``. ``setdefault`` so an operator who
    deliberately exported ``HF_HUB_DISABLE_IMPLICIT_TOKEN=0`` (to reach a
    private mirror, say) isn't overridden.
    """
    os.environ.setdefault("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")


def download(
    model_id: str = DEFAULT_MODEL_ID,
    progress_callback: Optional[Callable[[dict], None]] = None,
) -> bool:
    """Fetch runtime files into the existing HF cache, then initialise the model.

    Progress reports completed files and, where the installed hub API supports
    it, bytes for the current file. When the Hub's metadata gives exact file
    sizes it also reports ``downloaded_bytes`` / ``total_bytes`` -- a measured
    percentage, never an estimate or ETA.
    """
    global _LAST_DOWNLOAD_ERROR, _SAW_SSL_CERTIFICATE_WARNING
    _LAST_DOWNLOAD_ERROR = None
    _SAW_SSL_CERTIFICATE_WARNING = False

    if model_id not in SUPPORTED_PARAKEET_MODELS:
        _LAST_DOWNLOAD_ERROR = f"Unknown model: {model_id}"
        logger.error("Unknown Parakeet model: %s", model_id)
        return False

    try:
        emit = progress_callback or (lambda event: None)
        emit({"stage": "preparing"})
        if not is_installed(model_id):
            ca_error = _missing_ca_override_error()
            if ca_error:
                _LAST_DOWNLOAD_ERROR = ca_error
                logger.error("Parakeet model download for %s refused: %s", model_id, ca_error)
                return False
            # Logger filters do not see propagated child records. Attach at
            # the known warning emitters so the raw certificate text is not
            # emitted while the final error remains a fixed, safe message.
            hub_loggers = (
                logging.getLogger("huggingface_hub"),
                logging.getLogger("huggingface_hub.utils._http"),
                logging.getLogger("huggingface_hub.file_download"),
            )
            for hub_logger in hub_loggers:
                hub_logger.addFilter(_SSL_WARNING_FILTER)
            try:
                _download_snapshot(model_id, emit)
            finally:
                for hub_logger in hub_loggers:
                    hub_logger.removeFilter(_SSL_WARNING_FILTER)
        emit({"stage": "loading"})
        from src.parakeet import ensure_loaded
        # The hub was imported during download. Setting HF_HUB_OFFLINE in
        # the loader's environment is now too late for its import-time flag.
        # This CLI operation must load the completed cache, not resolve main
        # online again while the UI says the download has finished.
        _configure_tls_for_huggingface()
        from huggingface_hub import constants
        from huggingface_hub.utils import _http
        reset_sessions = getattr(_http, "reset_sessions", lambda: None)
        was_offline = constants.HF_HUB_OFFLINE
        constants.HF_HUB_OFFLINE = True
        try:
            # requests-based hub releases cache the adapter at session creation.
            reset_sessions()
            ensure_loaded(model_id)
        finally:
            constants.HF_HUB_OFFLINE = was_offline
            reset_sessions()
        emit({"stage": "complete"})
        return True
    except Exception as e:
        # parakeet-mlx / onnx-asr fall back to treating the repo id as a local
        # path when the HuggingFace fetch fails, so the exception that reaches
        # here is often a misleading ``FileNotFoundError: '<repo_id>/config.json'``
        # that masks the real cause (an HTTP 401/403/network error logged
        # upstream by huggingface_hub). Detect that shape and point at the
        # likely culprits instead of parroting the bogus local path.
        masks_http_failure = isinstance(e, FileNotFoundError) and model_id in str(e)
        if _is_ssl_certificate_error(e) or _SAW_SSL_CERTIFICATE_WARNING:
            reason = _ssl_certificate_reason(e)
            _LAST_DOWNLOAD_ERROR = "TLS certificate verification failed while contacting Hugging Face"
            if reason:
                _LAST_DOWNLOAD_ERROR += f" ({reason})"
            logger.error(
                "Parakeet model download failed for %s: TLS certificate "
                "verification failed while contacting Hugging Face%s. Check "
                "certificate validity and hostname. If HTTPS inspection is "
                "used, configure an explicit CA override in Steno's start "
                "environment: SSL_CERT_FILE, SSL_CERT_DIR, or "
                "REQUESTS_CA_BUNDLE.",
                model_id, f" ({reason})" if reason else "",
            )
        elif masks_http_failure:
            _LAST_DOWNLOAD_ERROR = "Hugging Face fetch did not complete"
            logger.error(
                "Parakeet model download failed for %s: the HuggingFace fetch "
                "did not complete (see the HTTP log line above). Common causes: "
                "no network, or a stale/invalid HF_TOKEN in the environment "
                "(public models download anonymously — a bad token forces a 401). "
                "Underlying error: %s",
                model_id, e,
            )
        else:
            _LAST_DOWNLOAD_ERROR = "Download failed"
            logger.error("Parakeet model download/load failed: %s", e)
        return False


def _download_snapshot(model_id: str, emit: Callable[[dict], None]) -> None:
    """Use HF's cache/resume/locking APIs, never a second model cache.

    Older hub releases lack per-file tqdm injection: they still report actual
    completed files. Newer releases expose byte callbacks for HTTP and Xet.
    """
    global _SAW_SSL_CERTIFICATE_WARNING
    import inspect
    from tqdm.auto import tqdm

    _configure_tls_for_huggingface()
    disable_implicit_hf_token()
    from huggingface_hub import hf_hub_download

    files = _REQUIRED_SNAPSHOT_FILES[model_id]
    supports_progress = "tqdm_class" in inspect.signature(hf_hub_download).parameters
    # Pin the snapshot up front when the Hub says which one is current, so the
    # sizes and the downloads describe the same files. Otherwise the first
    # download resolves it, as before.
    revision, sizes = _snapshot_file_sizes(model_id, files)
    pinned = revision is not None
    done_bytes = 0
    for index, filename in enumerate(files):
        base = {"stage": "downloading", "completed_files": index, "total_files": len(files)}
        if sizes:
            base.update(total_bytes=sum(sizes.values()), downloaded_bytes=done_bytes)
        emit(base)

        class DownloadProgress(tqdm):
            def __init__(self, *args, **kwargs):
                # Electron pipes stdout/stderr. Older hub versions otherwise
                # disable tqdm (and its callbacks) when no terminal is attached.
                kwargs.pop("name", None)
                kwargs["disable"] = False
                super().__init__(*args, **kwargs)

            def display(self, *args, **kwargs):
                # n includes resumed bytes; this is file progress, not network
                # throughput. Avoid deriving speed or ETA from cached bytes.
                if self.unit == "B":
                    event = {**base, "file_bytes": self.n}
                    if sizes:
                        event["downloaded_bytes"] = done_bytes + min(self.n, sizes[filename])
                    emit(event)

        kwargs = {"tqdm_class": DownloadProgress} if supports_progress else {}
        cached = hf_hub_download(model_id, filename, revision=revision, token=False, **kwargs)
        # The first file resolves main and writes its cache ref. Pin subsequent
        # files to that same snapshot so an upstream update cannot mix weights.
        if revision is None:
            revision = Path(cached).parent.name
        # The Hub retries internally. A certificate warning followed by a
        # completed file was transient, so a later unrelated failure (a full
        # disk, say) must not be reported as a certificate problem.
        _SAW_SSL_CERTIFICATE_WARNING = False
        finished = {**base, "completed_files": index + 1}
        if sizes:
            done_bytes += sizes[filename]
            finished["downloaded_bytes"] = done_bytes
        emit(finished)
    if pinned:
        # Pinned downloads never write refs/main (see _write_main_ref). The
        # metadata's revision is what main pointed to, so record it.
        _write_main_ref(model_id, revision)


def _snapshot_file_sizes(
    model_id: str, files: tuple[str, ...]
) -> tuple[Optional[str], Optional[dict[str, int]]]:
    """The current snapshot revision and the exact byte size of each file in
    it, from the Hub's metadata, so progress can be a real percentage of the
    total rather than an estimate. ``(None, None)`` when the metadata calls are
    unavailable or fail -- progress then reports files and current-file bytes
    only, as before."""
    try:
        from huggingface_hub import HfApi
        api = HfApi()
        revision = api.model_info(model_id, token=False).sha
        infos = api.get_paths_info(model_id, list(files), revision=revision, token=False)
        sizes = {info.path: int(info.size) for info in infos}
    except Exception as e:  # metadata is a nicety; never fail the download for it
        logger.info("Parakeet download size lookup unavailable: %s", e)
        return None, None
    if not revision or set(sizes) != set(files) or any(size <= 0 for size in sizes.values()):
        return None, None
    return revision, sizes
