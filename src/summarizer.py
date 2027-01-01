try:
    import ollama
    OLLAMA_AVAILABLE = True
except ImportError:
    ollama = None
    OLLAMA_AVAILABLE = False
import copy
import json
import logging
import re
import time
from functools import partial
from typing import Optional, Dict, Any, List
from .models import MeetingTranscript, ActionItem, Decision
from .config import Config, resolve_runtime_tag, BEDROCK_REGION_RE
from . import ollama_manager
from .cloud_providers import error_text
from .ai_errors import ModelNotAvailableError, OllamaNotRunningError

logger = logging.getLogger(__name__)

# The diarised transcript carries a leading per-turn `[MM:SS]`/`[H:MM:SS]`
# timestamp for display (see transcriber._format_timestamp). Those markers are
# a UI/export concern only — strip them before the transcript reaches the LLM
# so summarisation input (token cost + output) is unchanged by the timestamp
# feature. The `[You]`/`[Others]` speaker labels are deliberately kept (the
# prompt relies on them). Anchored to line start so a bracketed time inside
# body text isn't touched.
_LEADING_TIMESTAMP_RE = re.compile(r'(?m)^\[\d{1,3}:\d{2}(?::\d{2})?\]\s*')

# Reasoning-model wrapper blocks (<think>…</think> and variants). Reasoning
# models can emit these even when asked for a bare title; stripped before the
# title is parsed out of the response.
_RE_THINK_BLOCK = re.compile(r'(?is)<(think|thought|thinking|reasoning)>.*?</\1>')


def _strip_leading_timestamps(transcript: str) -> str:
    if not transcript:
        return transcript
    return _LEADING_TIMESTAMP_RE.sub('', transcript)


def _openai_content_text(content) -> str:
    """Answer text from an OpenAI-compatible ``message.content`` / ``delta.content``.

    Most providers send a string, but some (Mistral's reasoning-capable models)
    send a list of typed chunks: ``{"type": "thinking", ...}`` holding the
    reasoning and ``{"type": "text", "text": ...}`` holding the answer. Only the
    text chunks belong in a summary, so thinking chunks are dropped.
    """
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    parts = []
    for part in content:
        if isinstance(part, str):
            parts.append(part)
            continue
        if not isinstance(part, dict):
            part = part.model_dump() if hasattr(part, "model_dump") else vars(part)
        if part.get("type", "text") == "text" and isinstance(part.get("text"), str):
            parts.append(part["text"])
    return "".join(parts)


def bedrock_converse_url(region: str, target_id: str, stream: bool = False) -> str:
    """Build the Bedrock Converse REST URL for a region + model/profile id.

    ``stream=True`` targets the ``converse-stream`` operation (same auth,
    same request body, binary event-stream response — see
    ``bedrock_converse_stream_events``).

    Centralised so the live summarisation path (``_bedrock_chat``) and the
    Settings → Test connection path (``simple_recorder.test_cloud_api``)
    can't drift on the URL-encoding rules — the original release shipped
    with one site only and we got bitten by it.

    URL-encoding subtlety: the identifier MUST be fully percent-encoded
    (``safe=""``), including ``:`` → ``%3A`` and ``/`` → ``%2F``, because
    application inference profile ARNs (the standard shape in governed
    AWS environments) contain both a colon-delimited ARN prefix and a
    path-style segment:

        arn:aws:bedrock:eu-west-2:…:application-inference-profile/abc123
                                                                 ^

    Left literal, the slash makes Bedrock's REST router treat the ARN as
    a longer path and return HTTP 200 with an ``UnknownOperationException``
    body instead of routing to the Converse operation. Fully encoding the
    id routes ARNs to Converse correctly; system-profile and bare-model
    ids (which contain a ``:0`` version suffix) encode to ``%3A0`` and
    route fine too.

    ``region`` must be shaped like a real AWS region code — rejected here
    too (not just in Config.set_bedrock_region()) because this function is
    the actual network-request sink and must not trust its caller. Without
    this, a region string like "x@127.0.0.1:8443/" would use `user@host`
    URL syntax to silently redirect the request (with the real Bedrock
    bearer credential attached) to a different host. See issue #299.
    """
    if not BEDROCK_REGION_RE.fullmatch(region):
        raise ValueError(f"Invalid Bedrock region: {region!r}")
    import urllib.parse
    encoded = urllib.parse.quote(target_id, safe="")
    operation = "converse-stream" if stream else "converse"
    return f"https://bedrock-runtime.{region}.amazonaws.com/model/{encoded}/{operation}"


# HTTP statuses on ``converse-stream`` that mean "this request cannot stream
# here" rather than "this request is wrong": a model or inference profile
# without streaming support (400 ValidationException), a key granted
# bedrock:InvokeModel but not bedrock:InvokeModelWithResponseStream (403),
# an endpoint/profile that does not route the streaming operation (404/405).
# For these the caller re-sends through plain ``converse``; if that fails
# too, its own error handling reports the real problem. 401 (bad key) and
# 429 (throttled) are deliberately excluded: a second request would only
# repeat the failure.
BEDROCK_STREAM_FALLBACK_STATUSES = frozenset({400, 403, 404, 405})


class BedrockStreamingUnsupported(Exception):
    """``converse-stream`` was refused with a status in
    ``BEDROCK_STREAM_FALLBACK_STATUSES``; retry via ``converse``."""

    def __init__(self, status: int, error_type: str = ""):
        self.status = status
        self.error_type = error_type
        super().__init__(f"Bedrock converse-stream unavailable (HTTP {status})")


def bedrock_http_error_message(code: int, region: str, target_id: str) -> str:
    """A user-facing message for a Bedrock HTTP failure. Never includes the
    response body: Bedrock error bodies can quote the request."""
    if code in (401, 403):
        return (
            f"Bedrock rejected the API key ({code}). "
            f"Verify the key has bedrock:InvokeModel access in {region}."
        )
    if code == 404:
        return (
            f"Bedrock could not find model '{target_id}' in {region}. "
            f"Check the model id and region, or set a cross-region inference profile."
        )
    if code == 429:
        return "Bedrock is throttling requests (429). Try again in a moment."
    return f"Bedrock HTTP {code}"


def bedrock_converse_stream_events(
    region: str,
    target_id: str,
    api_key: str,
    body: dict,
    timeout_seconds: int,
):
    """POST ``body`` to Bedrock ``converse-stream`` and yield
    ``(event_type, payload)`` pairs as the event stream arrives.

    ``timeout_seconds`` bounds each socket wait (connect and every read), so
    a stalled stream fails instead of hanging. The HTTP request is issued on
    the first ``next()``; a refusal in ``BEDROCK_STREAM_FALLBACK_STATUSES``
    raises ``BedrockStreamingUnsupported`` before any event is yielded so the
    caller can fall back to ``converse`` without duplicating output. Other
    HTTP failures raise ``RuntimeError`` chained to the ``HTTPError`` (so
    ``src.ai_errors`` classifies by status) with no response body in the
    message. Mid-stream ``exception`` frames surface as
    ``src.aws_eventstream.EventStreamError``.
    """
    import urllib.error
    import urllib.request
    import json as _json

    from .aws_eventstream import iter_events

    url = bedrock_converse_url(region, target_id, stream=True)
    headers = {
        "content-type": "application/json",
        "accept": "application/vnd.amazon.eventstream",
        "authorization": f"Bearer {api_key}",
    }
    req = urllib.request.Request(
        url, data=_json.dumps(body).encode("utf-8"), headers=headers, method="POST"
    )
    try:
        resp = urllib.request.urlopen(req, timeout=timeout_seconds)
    except urllib.error.HTTPError as e:
        # x-amzn-ErrorType is a machine-readable class name, not body text.
        error_type = ""
        try:
            error_type = (e.headers.get("x-amzn-ErrorType") or "").split(":")[0]
        except Exception:
            pass
        if e.code in BEDROCK_STREAM_FALLBACK_STATUSES:
            raise BedrockStreamingUnsupported(e.code, error_type) from e
        logger.error(f"Bedrock converse-stream failed: HTTP {e.code} {error_type}")
        raise RuntimeError(bedrock_http_error_message(e.code, region, target_id)) from e
    with resp:
        yield from iter_events(resp)


# Output ceiling for Anthropic summaries and reports. They are streamed, so a
# high ceiling costs nothing by itself. Newer Claude models always think, and
# thinking counts toward the limit, so 8192 could cut off a long note. Every
# model the Anthropic API still serves accepts this.
ANTHROPIC_SUMMARY_MAX_TOKENS = 32000

# What each provider reports when it stopped at a length limit instead of
# finishing: Anthropic and Bedrock stop reasons, the finish_reason of OpenAI
# and Mistral ("model_length" is Mistral's context limit), and Ollama's
# done_reason.
_LENGTH_STOP_REASONS = frozenset(
    {"max_tokens", "model_context_window_exceeded", "length", "model_length"}
)
# And when it ended the answer itself: over its content (OpenAI and Azure,
# Anthropic, Bedrock), or because the model behind a gateway failed (OpenRouter
# sends "error").
_BLOCKED_STOP_REASONS = frozenset(
    {"content_filter", "refusal", "content_filtered", "guardrail_intervened", "error"}
)


class SummaryTruncatedError(RuntimeError):
    """The model stopped at a length limit, so the text ends mid-way."""

    def __init__(self):
        super().__init__(
            "The model reached its output length limit before the text was finished"
        )


class SummaryCutOffError(SummaryTruncatedError):
    """The stream ended before the provider said it was done (a dropped
    connection, a restarted adapter). The text ends mid-way just like at a
    length limit, so it takes the same path: the transcript is kept and the
    half summary is not saved as a finished one."""

    def __init__(self, source: str):
        RuntimeError.__init__(self, f"{source} stream ended before it was done")


class SummaryBlockedError(SummaryTruncatedError):
    """The provider ended the answer itself (a content filter, a refusal, an error). What
    arrived is not a finished text, so it takes the same path as well."""

    def __init__(self, reason: str):
        RuntimeError.__init__(self, f"The provider stopped the answer before it was finished ({reason})")


def _raise_if_truncated(stop_reason) -> None:
    if stop_reason in _LENGTH_STOP_REASONS:
        raise SummaryTruncatedError()
    if stop_reason in _BLOCKED_STOP_REASONS:
        raise SummaryBlockedError(stop_reason)


class _DoneWatchingDecoder:
    """Passes an OpenAI stream's events on and notes whether ``[DONE]`` came."""

    def __init__(self, decoder):
        self._decoder = decoder
        self.watching = False
        self.done = False

    def __getattr__(self, name):
        return getattr(self._decoder, name)

    def iter_bytes(self, iterator):
        self.watching = True
        for event in self._decoder.iter_bytes(iterator):
            if (getattr(event, "data", None) or "").startswith("[DONE]"):
                self.done = True
            yield event


def _watch_for_done(response) -> Optional[_DoneWatchingDecoder]:
    """Watch an ``openai`` stream for its ``[DONE]`` record, which the SDK
    swallows. None when the response has no SSE decoder to watch, and
    ``watching`` stays False when the SDK reads it another way, so that an SDK
    change turns the check off instead of failing summaries."""
    decoder = getattr(response, "_decoder", None)
    if not callable(getattr(decoder, "iter_bytes", None)):
        return None
    watcher = _DoneWatchingDecoder(decoder)
    try:
        response._decoder = watcher
    except AttributeError:
        return None
    return watcher


def bedrock_stream_text(events, fail_on_truncation: bool = False):
    """Reduce ``converse-stream`` events to the assistant's text deltas.

    ``fail_on_truncation`` raises ``SummaryTruncatedError`` when the stream
    ends at a length limit, is blocked, or ends after some text without its
    ``messageStop`` event.
    """
    got_text = stopped = False
    for kind, payload in events:
        if kind == "messageStop":
            stopped = True
            if fail_on_truncation and isinstance(payload, dict):
                _raise_if_truncated(payload.get("stopReason"))
        if kind != "contentBlockDelta" or not isinstance(payload, dict):
            continue
        delta = payload.get("delta")
        if isinstance(delta, dict):
            text = delta.get("text")
            if text:
                got_text = True
                yield text
    if fail_on_truncation and got_text and not stopped:
        raise SummaryCutOffError("Bedrock")


# Ollama applies a small default context window (num_ctx ~4K) regardless of the
# model's real capability, silently truncating long meeting transcripts before
# the model ever sees them. We request a larger window per Ollama call, sized per
# model where the window is known, clamped to a floor and ceiling:
#   - floor keeps short-context models usable,
#   - ceiling bounds the KV-cache memory a request can allocate on edge-class
#     machines (gemma4:e2b advertises a real 128K window, but a meeting fits well
#     under our ceiling, so we don't ask Ollama to allocate the whole 128K).
# NB: keep the SAME num_ctx across every call to a given model in one run —
# Ollama reloads the model when num_ctx changes, so a mismatched title/summary
# request would force an expensive reload.
OLLAMA_NUM_CTX_FLOOR = 8192
OLLAMA_NUM_CTX_DEFAULT = 32768
OLLAMA_NUM_CTX_CEILING = 131072
_OLLAMA_MODEL_NUM_CTX = {
    "gemma4:e2b-it-qat": 32768,
    # gemma4:e4b-it-qat (E4B) advertises a large window like its siblings; capped
    # to 32K — a meeting fits and the full window would be a large KV-cache alloc.
    "gemma4:e4b-it-qat": 32768,
    # gemma4:12b-it-qat advertises 256K; capped well under that — a meeting fits
    # in 32K and the full window would be a large KV-cache allocation.
    "gemma4:12b-it-qat": 32768,
    # llama3.2:3b's quantized build effectively caps ~8K despite the headline 128K
    "llama3.2:3b": 8192,
    "qwen3.5:9b": 32768,
    "gpt-oss:20b": 32768,
}

# Map-reduce summarization constants
MAP_PROMPT_OVERHEAD_TOKENS = 300  # reserve for map prompt scaffolding
MAP_OUTPUT_MAX_TOKENS = 600       # hard cap on each map call's output
CHARS_PER_TOKEN = 4               # English baseline; used for the reduce-fits size check
                                  # (_map_reduce_streaming / _hierarchical_reduce). The
                                  # needs_chunking gate uses the conservative floor below.
_CHUNK_SAFETY_CHARS_PER_TOKEN = 2 # used for chunk budget: worst-case German/BPE (2.0 c/t floor)
_OVERLAP_RATIO = 0.05             # last 5% of previous chunk prepended to next
# Template reports over a long transcript (_report_in_parts).
_REPORT_PART_MIN_TOKENS = 200     # smallest useful extract; below it, merge in rounds instead
_REPORT_MAX_CONDENSE_ROUNDS = 5
# No language measured so far packs more characters into a token than this, so a
# prompt over the limit even at this density need not be measured.
_MAX_CHARS_PER_TOKEN = 5
# The densest transcript seen so far; a prompt that fits even at this density
# need not be measured either.
_MIN_CHARS_PER_TOKEN = 1.6
# Smallest map chunk we will still halve after a context overflow. Below this the
# overflow is not about transcript length, so re-raise instead of recursing.
_MIN_SPLIT_CHUNK_CHARS = 2000
# Heads the user's own notes where they are extracted like a part of the transcript.
_NOTES_LABEL = "USER NOTES (typed during the meeting):\n"


def _last_whitespace(text: str, start: int, end: int) -> int:
    """Index of the last whitespace character in ``text[start:end]``, or -1."""
    return max((start + m.start() for m in re.finditer(r"\s", text[start:end])), default=-1)


def _is_context_overflow(exc: Exception) -> bool:
    """True if Ollama rejected the prompt for exceeding num_ctx.

    The chars/token estimate is only an estimate: qwen3.5 measured 1.6 c/t on a
    real diarised transcript (timestamps, speaker tags, repeated lines), under the
    2.0 floor above. Ollama then returns 400 "the prompt is longer than the
    context length ..." (older builds: "input length exceeds the context
    length"). llama-server, which does the counting for models without a
    renderer in Ollama and for every request sent with ``truncate: false``,
    says "request (N tokens) exceeds the available context size" instead.
    """
    message = str(exc).lower()
    return "context length" in message or "context size" in message


# The class itself, so a test that replaces ollama.Client does not change it.
_OllamaClient = ollama.Client if OLLAMA_AVAILABLE else None


def _chat_untruncated(client, **kwargs):
    """``client.chat`` that asks Ollama to reject an oversized prompt.

    By default Ollama cuts the front half off a prompt that exceeds num_ctx
    and answers as if nothing had happened. Its API has ``truncate: false``
    for that, but ollama-python's ``chat`` does not offer it, so it is added to
    the request here. Servers that do not know the field ignore it.
    """
    send = getattr(client, "_request", None)
    if _OllamaClient is None or not isinstance(client, _OllamaClient) or send is None:
        return client.chat(**kwargs)

    def send_untruncated(cls, *args, **request):
        return send(cls, *args, **{**request, "json": {**request["json"], "truncate": False}})

    # A copy, so other calls on the same client keep Ollama's default.
    untruncated = copy.copy(client)
    untruncated._request = send_untruncated
    return untruncated.chat(**kwargs)


def resolve_num_ctx(model_name: str) -> int:
    """Context window (num_ctx) to request from Ollama for ``model_name``.

    Sized per known model, clamped to ``[FLOOR, CEILING]``; unknown models fall
    back to the conservative default. Pure function — unit-testable without a
    running model or Ollama.

    ``model_name`` may be an NVFP4 tag (the resolved runtime model on Apple
    Silicon) rather than the canonical GGUF id the lookup table is keyed by —
    canonicalize back to the GGUF id first so both runtime variants share the
    same window.
    """
    model_name = Config._MLX_TO_GGUF.get(model_name, model_name)
    base = _OLLAMA_MODEL_NUM_CTX.get(model_name, OLLAMA_NUM_CTX_DEFAULT)
    return max(OLLAMA_NUM_CTX_FLOOR, min(base, OLLAMA_NUM_CTX_CEILING))


def _low_memory_runtime_tag(model_name: str, installed: List[str]) -> str:
    """On a Mac with too little memory for NVFP4, the GGUF build to run.

    ``model_name`` is the runtime tag (resolve_runtime_tag). Its GGUF build
    runs where the NVFP4 one does not fit, so that is used when it is
    installed or neither is. A Mac that has only the NVFP4 build keeps it:
    switching would download about 4 GB unasked; its summaries fail with the
    memory message instead, which points to Settings > AI. Everything else,
    Macs with more memory included, is left as it is.
    """
    from .config import is_low_memory_mac
    gguf = Config._MLX_TO_GGUF.get(model_name)
    if gguf is None or not is_low_memory_mac():
        return model_name

    # Exactly as _ensure_model_available matches, so a tag counted here as
    # installed is not then downloaded again.
    def present(tag):
        return tag in installed

    if present(model_name) and not present(gguf):
        return model_name
    return gguf


class OllamaSummarizer:
    # What the recorder knows about this meeting beyond its transcript,
    # prefixed to every summary, report and title prompt. Today: who a phone
    # or FaceTime call was with (src.call_info.meeting_context). A class
    # default, so an instance made without __init__ has it too.
    meeting_context = ""

    def __init__(self, model_name: Optional[str] = None, ai_provider: Optional[str] = None, config: Optional['Config'] = None):
        """
        Initialize the summarizer with automatic service management.
        Supports local Ollama, remote Ollama, and cloud API providers.

        Args:
            model_name: Name of the model to use. If None, loads from config.
            ai_provider: AI provider type (local, remote, cloud, adapter). If None, loads from config.
            config: Config object. If None, loads from get_config().
        """
        from .config import get_config
        if config is None:
            config = get_config()

        self.ai_provider = ai_provider or config.get_ai_provider()
        self.client = None
        self.cloud_client = None
        self.anthropic_client = None
        self.cloud_provider = None
        self.remote_url = config.get_remote_ollama_url()
        # Bedrock-specific state. Lazily populated only when cloud_provider == 'bedrock'.
        self.bedrock_api_key: Optional[str] = None
        self.bedrock_region: str = ""
        self.bedrock_inference_profile: str = ""

        if self.ai_provider == "adapter":
            # Adapter mode: route every AI request through the customer's
            # org adapter, which holds the Anthropic key server-side. The
            # desktop never sees the provider key. URL + JWT come from
            # env vars set by Electron when a session is active.
            self.adapter_url = config.get_adapter_url()
            self.adapter_token = config.get_adapter_token()
            # Model name is informational — the adapter is configured with
            # its own DEFAULT_MODEL and we omit `model` from the request
            # body so the customer's org-wide choice wins. Keep a label
            # for logs.
            self.model_name = model_name or "adapter (org)"
            if not self.adapter_url or not self.adapter_token:
                raise ValueError(
                    "Organisation adapter is not configured. Sign in to your "
                    "organisation in Settings > Organisation, then re-try."
                )
            logger.info(f"Adapter provider initialized: url={self.adapter_url}")

        elif self.ai_provider == "cloud":
            # Cloud mode: use OpenAI-compatible or Anthropic API
            cloud_api_key = config.get_cloud_api_key()
            self.cloud_provider = config.get_cloud_provider()
            cloud_api_url = config.get_cloud_api_url()
            self.model_name = model_name or config.get_cloud_model()

            from .cloud_providers import key_required
            if not cloud_api_key and config.cloud_api_key_withheld():
                raise ValueError("The cloud service was changed while this request was waiting. Try again.")
            if not cloud_api_key and key_required(self.cloud_provider):
                raise ValueError("Cloud API key is not configured. Set it in Settings > AI.")

            if self.cloud_provider == "anthropic":
                try:
                    from anthropic import Anthropic
                except ImportError:
                    raise ImportError("anthropic package is required for Anthropic cloud mode. pip install anthropic")
                self.anthropic_client = Anthropic(api_key=cloud_api_key)
                logger.info(f"Anthropic provider initialized: model={self.model_name}")
            elif self.cloud_provider == "bedrock":
                # No SDK — we call Bedrock Converse directly over HTTPS with
                # the bearer-token API key. Avoids boto3 (~10 MB) and the
                # SigV4 signing machinery; the only thing we lose is the
                # SDK's built-in retry / endpoint discovery, both of which
                # we already handle in _bedrock_chat.
                self.bedrock_api_key = cloud_api_key
                self.bedrock_region = config.get_bedrock_region()
                self.bedrock_inference_profile = config.get_bedrock_inference_profile()
                logger.info(
                    "Bedrock provider initialized: model=%s region=%s profile=%s",
                    self.model_name,
                    self.bedrock_region,
                    self.bedrock_inference_profile or "(none)",
                )
            else:
                try:
                    from openai import OpenAI
                except ImportError:
                    raise ImportError("openai package is required for cloud mode. pip install openai")
                # openai, custom (user base URL), openrouter (OpenRouter's
                # OpenAI-compatible gateway + its attribution headers) and
                # litellm (an organisation's gateway; the virtual key is optional).
                from .cloud_providers import openai_client_kwargs
                self.cloud_client = OpenAI(
                    **openai_client_kwargs(self.cloud_provider, cloud_api_key, cloud_api_url)
                )
                logger.info(
                    f"Cloud provider initialized: provider={self.cloud_provider} model={self.model_name}"
                )

        elif self.ai_provider == "remote":
            # Remote mode: connect to user's Ollama on LAN
            if not OLLAMA_AVAILABLE:
                raise ImportError("Ollama is not installed. Please install ollama-python.")

            if model_name is None:
                model_name = config.get_model()
                logger.info(f"Using configured model: {model_name}")
            self.model_name = model_name

            if not self.remote_url:
                raise ValueError("Remote Ollama URL is not configured. Set it in Settings > AI.")

            self.client = ollama.Client(host=self.remote_url)
            logger.info(f"Remote Ollama initialized: host={self.remote_url}, model={self.model_name}")

        else:
            # Local mode: existing behavior
            if not OLLAMA_AVAILABLE:
                raise ImportError("Ollama is not installed. Please install ollama-python.")

            if model_name is None:
                try:
                    model_name = config.get_model()
                    logger.info(f"Using configured model: {model_name}")
                except Exception as e:
                    logger.warning(f"Failed to load model from config: {e}, using default")
                    model_name = config.DEFAULT_MODEL

            self.model_name = resolve_runtime_tag(model_name)
            if config.get_summaries_deferred() is True:
                # "Set up notes later": no model was chosen, so nothing may be
                # downloaded unasked. The message reads as not configured.
                raise ModelNotAvailableError(
                    "The summary model is not configured. Choose a model or a "
                    "provider in Settings > AI."
                )
            self._ensure_ollama_ready()
            self.client = ollama.Client()
    
    def _is_ollama_running(self) -> bool:
        """Check if Ollama service is running."""
        return ollama_manager.is_ollama_running()
    
    def _find_ollama_path(self) -> Optional[str]:
        """Find the Ollama executable path (bundled or system)."""
        ollama_path = ollama_manager.get_ollama_binary()
        if ollama_path:
            return str(ollama_path)
        logger.error("Ollama executable not found")
        return None
    
    def _start_ollama_service(self) -> bool:
        """Start the Ollama service if not running."""
        logger.info("Starting Ollama service...")
        return ollama_manager.start_ollama_server(wait=True, timeout=30)

    def _ollama_options(self) -> Dict[str, Any]:
        """Per-request options for local/remote Ollama ``chat`` calls.

        Sets an explicit ``num_ctx`` so the model uses a real context window
        instead of Ollama's small default (which would truncate long meetings).
        Applied to every local/remote call for the active model so num_ctx stays
        consistent and Ollama doesn't reload the model between calls.
        """
        return {"num_ctx": resolve_num_ctx(self.model_name)}

    def _chunk_budget_chars(self) -> int:
        """Total chars per chunk: content + overlap prefix, sized for the model."""
        num_ctx = resolve_num_ctx(self.model_name)
        content_tokens = num_ctx - MAP_PROMPT_OVERHEAD_TOKENS - MAP_OUTPUT_MAX_TOKENS
        return int(content_tokens * _CHUNK_SAFETY_CHARS_PER_TOKEN)

    def _split_into_chunks(self, transcript: str) -> list[str]:
        """Split transcript into overlapping chunks that each fit within the model context."""
        budget = self._chunk_budget_chars()
        overlap_chars = int(budget * _OVERLAP_RATIO)
        content_budget = budget - overlap_chars

        raw_chunks: list[str] = []
        pos = 0
        while pos < len(transcript):
            end = pos + content_budget
            if end >= len(transcript):
                raw_chunks.append(transcript[pos:])
                break
            # Scan backward in the last 20% of the chunk for a clean \n break.
            # Searching from pos would pick up an early header newline when the
            # transcript body is one long line, producing a tiny first chunk.
            scan_start = max(pos, end - content_budget // 5)
            split_pos = transcript.rfind('\n', scan_start, end + 1)
            if split_pos < scan_start:
                # No newline in scan window; hard cut at `end`. Advance to `end`
                # exactly — the +1 below is only correct when we split ON a
                # newline (to skip the \n itself); a hard cut has no separator
                # char to skip, so +1 would drop a real character.
                raw_chunks.append(transcript[pos:end])
                pos = end
            else:
                raw_chunks.append(transcript[pos:split_pos])
                pos = split_pos + 1  # skip the \n itself

        result: list[str] = []
        for i, raw in enumerate(raw_chunks):
            if i == 0:
                result.append(raw)
            else:
                prev = raw_chunks[i - 1]
                overlap = prev[-overlap_chars:] if len(prev) >= overlap_chars else prev
                result.append(overlap + raw)
        return result

    def _create_map_prompt(self, chunk: str, chunk_num: int, total_chunks: int) -> str:
        """Compact extraction prompt for one transcript chunk (map step)."""
        return (
            f"This is part {chunk_num} of {total_chunks} of a meeting transcript.\n"
            "Extract only what is explicitly stated. Be concise.\n\n"
            "KEY POINTS\n- ...\n\n"
            "DECISIONS\n- ...\n\n"
            "ACTION ITEMS\n- [owner] action (deadline if mentioned)\n\n"
            "OPEN QUESTIONS\n- ...\n\n"
            f"TRANSCRIPT SEGMENT:\n{chunk}"
        )

    def _chat_no_think(self, client, *, reject_oversized: bool = False, **kwargs):
        """Non-streaming ``client.chat`` with ``think=False``, retrying once
        WITHOUT ``think`` if the call fails.

        The ``ollama>=0.5.0`` pin only governs the bundled client; in remote mode
        the request hits the user's own Ollama server, which may be older and
        reject the ``think`` parameter. On any first-attempt failure we retry
        without it, then re-raise the ORIGINAL error if the retry also fails so a
        genuine failure (OOM, model missing) isn't masked as a ``think`` problem.

        ``reject_oversized``: fail rather than let Ollama cut the prompt, see
        :func:`_chat_untruncated`.
        """
        chat = partial(_chat_untruncated, client) if reject_oversized else client.chat
        try:
            return chat(stream=False, think=False, **kwargs)
        except Exception as original:
            try:
                return chat(stream=False, **kwargs)
            except Exception:
                raise original

    def _chat_stream_no_think(self, client, *, reject_oversized: bool = False, **kwargs):
        """Streaming counterpart of :meth:`_chat_no_think`.

        A streaming ``chat`` issues its request lazily on first iteration, so a
        ``think``-reject surfaces on the first token rather than on the call. We
        guard the first token and, if it fails, restart the stream without
        ``think`` — done before yielding anything, so no token is duplicated.
        """
        chat = partial(_chat_untruncated, client) if reject_oversized else client.chat
        try:
            stream = iter(chat(stream=True, think=False, **kwargs))
            first = next(stream)
        except StopIteration:
            return
        except Exception as original:
            # A prompt too long for num_ctx is no `think` problem; the same
            # request again would only be rejected again.
            if reject_oversized and _is_context_overflow(original):
                raise
            # Retry without `think`. Guard the retry's first token too — it is
            # also issued lazily, so a failure there must re-raise the ORIGINAL
            # error (not the retry's) to honour the fallback contract. Once the
            # retry has yielded a token, later errors propagate as-is.
            try:
                stream = iter(chat(stream=True, **kwargs))
                first = next(stream)
            except StopIteration:
                return
            except Exception:
                raise original
            yield first
            yield from stream
            return
        yield first
        yield from stream

    def _summarize_chunk(self, chunk: str, chunk_num: int, total_chunks: int, _retry: bool = True,
                         report_prompt=None, max_tokens: int = MAP_OUTPUT_MAX_TOKENS) -> str:
        """Non-streaming Ollama call for one map chunk. Returns stripped text or raises.

        ``report_prompt(chunk, chunk_num, total_chunks, max_tokens)`` builds the
        prompt for a template report; there, ``max_tokens`` bounds the whole
        result, also when the chunk is halved.
        """
        import time
        if report_prompt:
            prompt = report_prompt(chunk, chunk_num, total_chunks, max_tokens)
        else:
            prompt = self._create_map_prompt(chunk, chunk_num, total_chunks)
        if self.ai_provider != "remote":
            self._ensure_ollama_ready()
        options = {**self._ollama_options(), "num_predict": max_tokens}
        # think=False: thinking-capable models (gemma4:e2b-it-qat, gemma4:12b-it-qat,
        # gpt-oss) emit chain-of-thought into a separate `message.thinking`
        # channel that still counts against num_predict. With output capped at
        # MAP_OUTPUT_MAX_TOKENS, reasoning can consume the entire budget and
        # leave `message.content` empty -> empty-result retry -> ValueError ->
        # STREAM_ERROR. Extraction needs no reasoning, so disable it and give
        # the whole budget to the answer. No-op on non-thinking models.
        # Routed through _chat_no_think so a remote server that rejects `think`
        # falls back gracefully.
        try:
            response = self._chat_no_think(
                self.client,
                model=self.model_name,
                messages=[{"role": "user", "content": prompt}],
                options=options,
                reject_oversized=True,
            )
            # Only a server that does not know `truncate` still cuts.
            too_long = len(chunk) >= _MIN_SPLIT_CHUNK_CHARS and self._prompt_was_cut(response)
        except Exception as e:
            if not _is_context_overflow(e) or len(chunk) < _MIN_SPLIT_CHUNK_CHARS:
                raise
            too_long = True
        if too_long:
            # The chunk was denser in tokens than the budget assumed. Halve it at
            # a line break and extract each half; the reduce step merges them.
            # A report's part may be one long line under a heading: there, only a
            # break near the middle counts, else the heading alone would be a half.
            lowest = len(chunk) // 4 if report_prompt else 0
            mid = chunk.rfind("\n", lowest, len(chunk) // 2 + 1)
            if mid <= 0 and report_prompt:
                mid = _last_whitespace(chunk, lowest, len(chunk) // 2 + 1)
            if mid <= 0:
                mid = len(chunk) // 2
            logger.warning(
                f"Chunk {chunk_num}/{total_chunks} ({len(chunk)} chars) exceeded the "
                "model context; splitting it in half and retrying"
            )
            half_tokens = max_tokens // 2 if report_prompt else max_tokens
            return "\n\n".join(
                self._summarize_chunk(half, chunk_num, total_chunks,
                                      report_prompt=report_prompt, max_tokens=half_tokens)
                for half in (chunk[:mid], chunk[mid:])
                if half.strip() or not report_prompt  # blank: nothing to extract
            )
        result = (response.get("message", {}).get("content") or "").strip()
        if report_prompt and response.get("done_reason") == "length":
            logger.warning(f"Extract {chunk_num}/{total_chunks} was cut at its {max_tokens}-token cap")
        if not result:
            if _retry:
                logger.warning(
                    f"Chunk {chunk_num}/{total_chunks} returned empty result, retrying once…"
                )
                time.sleep(2)
                return self._summarize_chunk(chunk, chunk_num, total_chunks, _retry=False,
                                             report_prompt=report_prompt, max_tokens=max_tokens)
            raise ValueError(
                f"Chunk {chunk_num}/{total_chunks} returned an empty result after retry — "
                "Ollama may have run out of context or memory."
            )
        return result

    def _create_reduce_prompt(self, map_results: list[str], language: str = "en", notes: str = None) -> str:
        """Reduce prompt: merge N map-extracted summaries into a single coherent note."""
        n = len(map_results)

        if language and language not in ("en", "auto"):
            from .config import get_config
            language_name = get_config().get_language_name(language)
            if language_name != "Unknown":
                language_instruction = (
                    f"\n\nCRITICAL: Write all content (summary text, topic titles, "
                    f"topic analysis, key points, action items) in {language_name}. "
                    f"However, keep the markdown section headers exactly as shown in "
                    f"English: '## Summary', '## Key Topics', '## Key Points', "
                    f"'## Action Items'. Do not translate these four headers."
                )
            else:
                language_instruction = ""
        else:
            language_instruction = ""

        notes_context = ""
        if notes and notes.strip():
            notes_context = f"USER NOTES (written during the meeting):\n{notes.strip()}\n\n"

        combined = "\n\n".join(
            f"CHUNK {i + 1} OF {n}\n{result}"
            for i, result in enumerate(map_results)
        )

        return (
            f"{self.meeting_context}{notes_context}"
            f"The following are structured extracts from {n} segments of a long meeting.\n"
            "Merge and deduplicate into a single coherent summary. "
            "Do not refer to \"the extracts\" or \"the segments\" — "
            "write as if summarising the original meeting directly.\n"
            "Output ONLY the markdown below with no preamble. Start directly with ## Summary.\n\n"
            "## Summary\n"
            "A 1-3 sentence overview of the main topics and outcomes, written directly. "
            "Do not open with phrases like \"The meeting discussed\" or \"This meeting\".\n\n"
            "## Key Topics\n"
            "### [Topic title]\n"
            "Brief analysis of what was discussed about this topic.\n\n"
            "(Repeat for each major topic)\n\n"
            "## Key Points\n"
            "- [Key point 1]\n"
            "- [Key point 2]\n\n"
            "## Action Items\n"
            "- [Action item 1]\n"
            "- [Action item 2]\n\n"
            "Only include information explicitly discussed. Do not infer or assume. "
            f"If there are no action items, leave that section empty with no bullets.{language_instruction}\n\n"
            f"EXTRACTS:\n{combined}"
        )

    def _report_template_excerpt(self, template_prompt: str) -> str:
        """Template instructions as shown to the extraction step.

        Bounded so a very long custom template cannot crowd the transcript out of
        a small context window; the final call always gets the full text.
        """
        return template_prompt.strip()[:resolve_num_ctx(self.model_name) // 4]

    def _create_report_map_prompt(self, chunk: str, chunk_num: int, total_chunks: int, max_tokens: int,
                                  template_prompt: str, language: str = "en") -> str:
        """Extraction prompt for one part of a template report.

        The template decides what matters, so the extract follows it instead of
        the fixed summary categories, which would drop e.g. objections or pricing.
        The task is repeated after the material: with only the template's
        instructions in front, a small model writes a finished report about its
        part, in English, and drops most of the facts.
        """
        # The final call sees only the extracts, so they must keep the language. An
        # unrecognised one arrives here as "en", which adds no instruction either.
        language_instruction = (
            self._report_language_instruction(language, "bullet points")
            or "\n\nWrite the bullet points in the language of the material."
        )
        return (
            f"This is part {chunk_num} of {total_chunks} of the material from one meeting: its "
            "transcript, notes the user typed during it, or extracts already made from them. "
            "In a transcript, [You] is the recorder and [Others] are remote participants.\n"
            "Your task is to extract facts from this part. A report will be written from the extracts "
            "of all parts later.\n\n"
            "WHAT THE LATER REPORT IS ABOUT (use this only to judge what matters; do not follow its "
            f"headings or format):\n{self._report_template_excerpt(template_prompt)}\n\n"
            f"MATERIAL:\n{chunk}\n\n"
            "END OF MATERIAL\n"
            # Hard facts first and few topics: with one bullet per fact for everything,
            # a small model notes every sentence and the final call loses what matters.
            "Now write two plain \"- \" bullet lists from the material above, without headings, "
            "introduction or summary. First every hard fact, one per bullet: every decision with its "
            "reason, every figure, amount and date exactly as stated, every name with its task, every "
            "risk and every open question. Then the topics discussed, at most 12 bullets, one or two "
            "sentences each with the reasoning given. Leave out small talk. Only what is explicitly "
            "stated. "
            # Asked for as well as enforced with num_predict, which would cut mid-list.
            f"Use at most {max_tokens // 2} words."
            f"{language_instruction}"
        )

    def _create_report_merge_prompt(self, extracts: list[str], template_prompt: str,
                                    language: str = "en", notes: str = None) -> str:
        """Final prompt of a template report made in parts."""
        # A plain separator: with numbered parts, the numbers show up in the report.
        combined = "\n\n---\n\n".join(extracts)
        return (
            f"{self.meeting_context}{self._notes_context(notes)}{template_prompt.strip()}\n\n"
            "Base the report only on what was explicitly discussed; do not infer. "
            "Output the report as markdown with no preamble.\n\n"
            f"FACTS FROM THE MEETING, in order:\n{combined}\n\n"
            "END OF FACTS\n"
            "Now write the one report over the whole meeting, following the instructions at the top. "
            "Neighbouring parts of the meeting overlap: state a fact that is listed twice only once. "
            "Use each heading only once and put everything that belongs under it there. Keep names, "
            "figures and dates exactly as stated. Do not mention these facts, lists or parts."
            f"{self._report_language_instruction(language)}"
        )

    def _prompt_was_cut(self, response) -> bool:
        """True if Ollama read only a part of the prompt, judging by its length.

        Unless asked not to (see _chat_untruncated), Ollama silently cuts an
        oversized prompt for most models to num_ctx / 2 + num_keep / 2 tokens and
        reports that length; a server too old for the request still does. The
        margin covers a num_keep of up to 256 (default 4); a prompt that has this
        length by chance is only split needlessly.
        """
        excess = (response.get("prompt_eval_count") or 0) - resolve_num_ctx(self.model_name) // 2
        return -2 <= excess <= 129  # 129: num_keep 256 plus a BOS token

    def _report_fits_one_call(self, prompt: str) -> bool:
        """True if the active provider can take the report prompt in one call.

        The summary's estimate is deliberately cautious (2 characters per token)
        and would split a German or English meeting at half of what fits. A
        report loses detail and time when it is split, so unless even the densest
        text would fit or the loosest would not, Ollama counts the prompt itself. The report
        call that follows starts with the same prompt, which Ollama may have cached.
        """
        if self.ai_provider not in ("local", "remote"):
            return True
        num_ctx = resolve_num_ctx(self.model_name)
        limit = num_ctx * 0.8  # the rest is for the report itself
        if len(prompt) / _MIN_CHARS_PER_TOKEN <= limit:
            return True
        if len(prompt) / _MAX_CHARS_PER_TOKEN > limit:
            return False
        if self.ai_provider != "remote":
            self._ensure_ollama_ready()
        try:
            response = self._chat_no_think(
                self.client,
                model=self.model_name,
                messages=[{"role": "user", "content": prompt}],
                options={**self._ollama_options(), "num_predict": 1},
                reject_oversized=True,
            )
        except Exception as e:
            if _is_context_overflow(e):
                return False
            raise
        count = response.get("prompt_eval_count") or 0
        # A server that leaves cached tokens out of the count reports far too few.
        plausible = count >= len(prompt) / (2 * _MAX_CHARS_PER_TOKEN)
        return plausible and not self._prompt_was_cut(response) and count <= limit

    @staticmethod
    def _split_report_material(text: str, budget: int) -> list[str]:
        """Split into overlapping parts of at most ``budget`` characters.

        Every part is a contiguous piece of ``text`` that starts and ends at
        whitespace where there is any, so no number or name is cut or joined.
        Blank parts are left out: a model has nothing to say about them, and an
        empty answer counts as a failure.
        """
        overlap = int(budget * _OVERLAP_RATIO)
        size = budget - overlap
        parts = []
        start = pos = 0  # start includes the overlap with the previous part
        while len(text) - pos > size:
            end = pos + size
            floor = end - size // 5
            cut = text.rfind("\n", floor, end)
            if cut < 0:  # any other whitespace, e.g. the tabs of a pasted table
                cut = _last_whitespace(text, floor, end)
            cut = cut + 1 if cut >= 0 else end
            parts.append(text[start:cut])
            boundary = re.search(r"\s", text[cut - overlap:cut])
            start = cut - overlap + (boundary.end() if boundary else 0)
            pos = cut
        parts.append(text[start:])
        return [part for part in parts if part.strip()]

    def _report_in_parts(self, transcript: str, template_prompt: str, language: str = "en",
                         notes: str = None, progress_callback=None):
        """Template report over a transcript too long for one local/remote Ollama call.

        Extracts what the template needs from each part, then writes the report
        from the extracts. Each extract is capped so that all of them fit the
        final call: the template leads that prompt, and Ollama cuts an oversized
        prompt at the start for most models (or rejects it for the others).
        """
        num_ctx = resolve_num_ctx(self.model_name)
        reserve = num_ctx // 5  # the report itself; matches _report_fits_one_call

        def tokens(chars: int) -> int:
            return -(-chars // _CHUNK_SAFETY_CHARS_PER_TOKEN)

        # Long notes would eat the final call's budget, so they are extracted too.
        parts_of_notes = notes if len((notes or "").strip()) > num_ctx // 4 else None
        if parts_of_notes:
            notes = None

        # What the final call has left for the extracts.
        room = num_ctx - reserve - tokens(len(self._create_report_merge_prompt([], template_prompt, language, notes)))

        # An extract may use far more than the summary's cap: what it drops is gone,
        # and a template like "Detailed" asks for a lot.
        extract_cap = max(MAP_OUTPUT_MAX_TOKENS, num_ctx // 8)
        notes_label = _NOTES_LABEL
        report_prompt = partial(self._create_report_map_prompt, template_prompt=template_prompt, language=language)
        scaffold = len(report_prompt("", 1000, 1000, extract_cap))
        budget = (num_ctx - extract_cap) * _CHUNK_SAFETY_CHARS_PER_TOKEN - scaffold - len(notes_label)

        parts = self._split_report_material(transcript, budget)
        if parts_of_notes:
            parts = [notes_label + part for part in self._split_report_material(parts_of_notes, budget)] + parts

        if not parts:
            raise ValueError("There is no transcript to report on")

        for _ in range(_REPORT_MAX_CONDENSE_ROUNDS):
            if room < _REPORT_PART_MIN_TOKENS + 10:
                break  # not even one extract would fit next to the instructions
            n = len(parts)
            # Tokens per extract if all n share the room (10 for each separator).
            share = room // n - 10
            fits = share >= _REPORT_PART_MIN_TOKENS
            # Too many parts for one merge: extract at the normal cap, then go again.
            max_tokens = min(extract_cap, share) if fits else MAP_OUTPUT_MAX_TOKENS
            extracts = []
            for i, part in enumerate(parts):
                if progress_callback:
                    progress_callback(i + 1, n)
                extracts.append(self._summarize_chunk(
                    part, i + 1, n, report_prompt=report_prompt, max_tokens=max_tokens))

            if fits:
                if progress_callback:
                    progress_callback(n + 1, n)  # step > total: now merging
                stream = iter(self._stream_direct(
                    self._create_report_merge_prompt(extracts, template_prompt, language, notes)))
                try:
                    first = next(stream)
                except StopIteration:
                    return
                except Exception as e:
                    if not _is_context_overflow(e):
                        raise
                    # The instructions or notes are denser than assumed.
                    logger.warning("Extracts exceeded the model context; condensing them further")
                    # Halve what was used, which can be less than the room.
                    room = min(room, n * (max_tokens + 10)) // 2
                else:
                    yield first
                    yield from stream
                    return
            parts = self._split_report_material("\n\n".join(extracts), budget)

        raise ValueError(
            "Meeting is too long to summarize even after chunking — "
            "try a model with a larger context window."
        )

    def _needs_chunking(self, transcript: str, notes: str = None) -> bool:
        """True iff transcript is too long for a single Ollama call on the configured model.

        Uses the same conservative chars/token floor as the chunk budget
        (_CHUNK_SAFETY_CHARS_PER_TOKEN, worst-case German/BPE density) rather than
        the optimistic English baseline: an optimistic gate would let a token-dense
        transcript take the single-call path and silently overflow num_ctx (the
        truncated-formatting / empty-summary failure this whole path exists to avoid).
        """
        if self.ai_provider not in ("local", "remote"):
            return False
        num_ctx = resolve_num_ctx(self.model_name)
        estimated_tokens = (len(transcript) + len(notes or "")) / _CHUNK_SAFETY_CHARS_PER_TOKEN
        return estimated_tokens > num_ctx * 0.8

    def _hierarchical_reduce(self, map_results: list[str], depth: int, progress_callback=None, notes: str = None) -> list[str]:
        """Re-chunk map results that are too large for a single reduce call (max depth 2).

        ``notes`` go into the reduce prompt unchunked, so they count against its budget.
        """
        if depth > 2:
            raise ValueError(
                "Meeting is too long to summarize even after chunking — "
                "try a model with a larger context window."
            )
        combined_text = "\n\n".join(map_results)
        chunks = self._split_into_chunks(combined_text)
        n = len(chunks)
        # Emit progress for each intermediate-reduce chunk: this round is another
        # batch of map-style calls, so without ticks the UI sits on "reducing"
        # for the whole pass and can look hung on a slow CPU-only host (the calls
        # can be minutes each). A moving counter shows the work is progressing.
        new_results = []
        for i, chunk in enumerate(chunks):
            if progress_callback:
                progress_callback(i + 1, n)
            new_results.append(self._summarize_chunk(chunk, i + 1, n))
        num_ctx = resolve_num_ctx(self.model_name)
        combined_tokens = (len("\n\n".join(new_results)) + len(notes or "")) / CHARS_PER_TOKEN
        if combined_tokens > num_ctx * 0.7:
            return self._hierarchical_reduce(new_results, depth + 1, progress_callback, notes)
        return new_results

    def _single_call_or_parts(self, prompt: str, in_parts):
        """Stream one summary or report call; if Ollama rejects it as over-context,
        stream ``in_parts()`` instead.

        _needs_chunking is an estimate, so a token-dense transcript just under it
        can still overflow. Ollama rejects before the first token, so nothing has
        been yielded yet and switching paths cannot duplicate output.
        """
        stream = iter(self._stream_completion(prompt))
        try:
            first = next(stream)
        except StopIteration:
            return
        except Exception as e:
            if self.ai_provider not in ("local", "remote") or not _is_context_overflow(e):
                raise
            logger.warning("Transcript exceeded the model context in one call; working through it in parts")
            yield from in_parts()
            return
        yield first
        yield from stream

    def _map_reduce_streaming(
        self,
        transcript: str,
        language: str = "en",
        notes: str = None,
        progress_callback=None,
    ):
        """Map-reduce generator: chunks → parallel map → streaming reduce."""
        chunks = self._split_into_chunks(transcript)
        n = len(chunks)
        map_results = []

        for i, chunk in enumerate(chunks):
            if progress_callback:
                progress_callback(i + 1, n)
            map_results.append(self._summarize_chunk(chunk, i + 1, n))

        # Signal: now entering the reduce step (step > total is unambiguous)
        if progress_callback:
            progress_callback(n + 1, n)

        # Check if combined map output fits in a single reduce call
        num_ctx = resolve_num_ctx(self.model_name)
        # Notes are added to the reduce prompt unchunked, so they share its budget.
        combined_tokens = (len("\n\n".join(map_results)) + len(notes or "")) / CHARS_PER_TOKEN
        if combined_tokens > num_ctx * 0.7:
            map_results = self._hierarchical_reduce(map_results, depth=1, progress_callback=progress_callback, notes=notes)

        stream = self._reduce_streaming(map_results, language, notes)
        try:
            first = next(stream)
        except Exception as e:
            # Only a rejection before the first token: starting again after
            # text went out would repeat it.
            if not _is_context_overflow(e):
                raise
            logger.warning("Extracts exceeded the model context; condensing them further")
            if len((notes or "").strip()) > num_ctx // 4:
                # Long notes may be what does not fit: extract them too, as
                # _report_in_parts does.
                parts = self._split_into_chunks(f"{_NOTES_LABEL}{notes}")
                for i, part in enumerate(parts):
                    if progress_callback:
                        progress_callback(i + 1, len(parts))
                    map_results = map_results + [self._summarize_chunk(part, i + 1, len(parts))]
                notes = None
            map_results = self._hierarchical_reduce(map_results, depth=1, progress_callback=progress_callback, notes=notes)
            yield from self._reduce_streaming(map_results, language, notes)
        else:
            yield first
            yield from stream

    def _reduce_streaming(self, map_results: list[str], language: str = "en", notes: str = None):
        """Stream the summary written from the extracts of all chunks."""
        reduce_prompt = self._create_reduce_prompt(map_results, language, notes)
        if self.ai_provider != "remote":
            self._ensure_ollama_ready()
        # No try/except here: a reduce failure must propagate to the outer
        # handler in simple_recorder.reprocess (`except Exception as e:
        # _stream_error = e`) so it emits STREAM_ERROR + sys.exit(1). Swallowing
        # it would yield nothing → caller joins [] into "" → empty summary saved.
        # think=False for the same reason as the map step: the reduce prompt
        # demands direct markdown output, not reasoning, and thinking tokens
        # would only delay (and on a thinking model can risk) the first content
        # token. See _summarize_chunk for the full rationale. Routed through
        # _chat_stream_no_think for the remote-server `think` fallback.
        response = self._chat_stream_no_think(
            self.client,
            model=self.model_name,
            messages=[{"role": "user", "content": reduce_prompt}],
            options=self._ollama_options(),
            reject_oversized=True,
        )
        streamed_chunks = []
        for chunk in response:
            content = chunk.get("message", {}).get("content", "")
            if content:
                streamed_chunks.append(content)
                yield content
            _raise_if_truncated(chunk.get("done_reason"))
        # The model can complete without raising yet return nothing. Guard
        # against silently saving an empty summary by routing through
        # STREAM_ERROR instead.
        if not ''.join(streamed_chunks).strip():
            raise ValueError("Reduce step returned empty result")

    def _repair_json(self, json_text: str) -> Optional[str]:
        """
        Attempt to repair common JSON formatting issues.
        
        Args:
            json_text: The malformed JSON string
            
        Returns:
            Repaired JSON string or None if repair fails
        """
        try:
            logger.info("Attempting JSON repair...")
            repaired = json_text
            
            # Common repair patterns
            repairs = [
                # Fix unquoted strings in arrays (the original issue)
                (r'(\[|\,)\s*([^"\[\]{},:]+?)\s*(\]|\,)', r'\1 "\2" \3'),
                # Fix trailing commas
                (r',\s*}', '}'),
                (r',\s*]', ']'),
                # Fix missing quotes around object keys
                (r'(\{|\,)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*:', r'\1 "\2":'),
                # Fix single quotes to double quotes
                (r"'([^']*)'", r'"\1"'),
            ]
            
            for pattern, replacement in repairs:
                import re
                old_repaired = repaired
                repaired = re.sub(pattern, replacement, repaired)
                if old_repaired != repaired:
                    logger.info(f"Applied repair: {pattern}")
            
            # Test if repaired JSON is valid
            json.loads(repaired)
            logger.info("JSON repair successful")
            return repaired
            
        except Exception as e:
            logger.error(f"JSON repair failed: {e}")
            return None
    
    def _create_enhanced_fallback(self, malformed_response: str, transcript: str, duration_minutes: int) -> MeetingTranscript:
        """
        Create an enhanced fallback summary by extracting whatever data we can.
        
        Args:
            malformed_response: The malformed JSON response from Ollama
            transcript: Original transcript
            duration_minutes: Meeting duration
            
        Returns:
            MeetingTranscript with extracted data
        """
        logger.info("Creating enhanced fallback summary...")
        
        # Try to extract useful information from malformed response
        overview = "Meeting transcript was processed but JSON parsing failed."
        participants = []
        key_points = []
        
        try:
            # Extract overview if present
            if '"overview"' in malformed_response:
                import re
                overview_match = re.search(r'"overview":\s*"([^"]*)"', malformed_response)
                if overview_match:
                    overview = overview_match.group(1)
                    logger.info("Extracted overview from malformed response")
            
            # Extract participants if present
            if '"participants"' in malformed_response:
                # Try to find participant names between quotes
                import re
                participants_section = re.search(r'"participants":\s*\[(.*?)\]', malformed_response, re.DOTALL)
                if participants_section:
                    # Extract quoted strings
                    quoted_names = re.findall(r'"([^"]+)"', participants_section.group(1))
                    participants = quoted_names
                    logger.info(f"Extracted {len(participants)} participants from malformed response")
            
            # Extract key points if present
            if '"key_points"' in malformed_response:
                import re
                key_points_section = re.search(r'"key_points":\s*\[(.*?)\]', malformed_response, re.DOTALL)
                if key_points_section:
                    # Extract quoted strings
                    quoted_points = re.findall(r'"([^"]+)"', key_points_section.group(1))
                    key_points = quoted_points
                    logger.info(f"Extracted {len(key_points)} key points from malformed response")
            
        except Exception as e:
            logger.warning(f"Failed to extract data from malformed response: {e}")
        
        # Create fallback summary with extracted data
        fallback_summary = MeetingTranscript(
            duration=f"{duration_minutes} minutes",
            overview=overview,
            participants=participants,
            next_steps=[],  # Create empty action items since parsing failed
            key_points=[],  # Create empty key points since parsing failed  
            transcript=transcript
        )
        
        # Add key points
        for point in key_points:
            from .models import Decision
            fallback_summary.key_points.append(Decision(
                decision=point,
                assignee='',
                context='Extracted from partially parsed response'
            ))
        
        logger.info("Created enhanced fallback summary with extracted data")
        return fallback_summary
    
    def _ensure_model_available(self) -> bool:
        """Ensure the required model is downloaded and available (uses HTTP API)."""
        try:
            # Use the ollama Python client (HTTP API) instead of the binary
            # This avoids SIP/DYLD issues on macOS when running from a packaged app
            response = ollama.list()
            models = getattr(response, 'models', []) or []
            model_names = [getattr(m, 'model', '') for m in models]
            self.model_name = _low_memory_runtime_tag(self.model_name, model_names)

            if self.model_name in model_names:
                logger.info(f"Model {self.model_name} is already available")
                return True

            # Model not found, try to pull it
            logger.info(f"Downloading model {self.model_name}...")
            try:
                ollama.pull(self.model_name)
                logger.info(f"Successfully downloaded model {self.model_name}")
                return True
            except Exception as e:
                logger.error(f"Failed to download model {self.model_name}: {e}")

            # Try fallback models: a preferred order (default, then small/fast)
            # followed by every other active supported model, so an
            # installed-but-omitted model can still rescue summarisation rather
            # than forcing a (possibly offline) pull. Derived from the registry
            # so it can't drift out of sync with SUPPORTED_MODELS.
            from .config import Config
            preferred = ["gemma4:e2b-it-qat", "llama3.2:3b", "qwen3.5:9b", "gemma4:e4b-it-qat", "gemma4:12b-it-qat"]
            active = [
                mid for mid, info in Config.SUPPORTED_MODELS.items()
                if not info.get("deprecated")
            ]
            fallback_models = preferred + [m for m in active if m not in preferred]
            for fallback in fallback_models:
                if fallback in model_names:
                    logger.info(f"Using already-installed fallback model: {fallback}")
                    self.model_name = fallback
                    return True

            for fallback in fallback_models:
                logger.info(f"Trying fallback model: {fallback}")
                try:
                    ollama.pull(fallback)
                    logger.info(f"Successfully downloaded fallback model {fallback}")
                    self.model_name = fallback
                    return True
                except Exception:
                    continue

            return False

        except Exception as e:
            logger.error(f"Error ensuring model availability: {e}")
            return False
    
    def _ensure_ollama_ready(self) -> bool:
        """Ensure Ollama service is running and model is available."""
        logger.info("Checking Ollama service...")
        
        # Step 1: Check if Ollama is running
        if not self._is_ollama_running():
            if not self._start_ollama_service():
                raise OllamaNotRunningError("Failed to start Ollama service")
        else:
            logger.info("Ollama service is already running")
        
        # Step 2: Ensure model is available
        if not self._ensure_model_available():
            raise ModelNotAvailableError(f"Failed to ensure model {self.model_name} is available")
        
        logger.info(f"Ollama ready with model {self.model_name}")
        return True
        
    def _cloud_chat(self, prompt: str, timeout_seconds: int = 300) -> str:
        """
        Send a chat request via the configured cloud API (OpenAI or Anthropic).

        Args:
            prompt: The user prompt to send
            timeout_seconds: Request timeout in seconds

        Returns:
            The assistant's response text
        """
        if self.cloud_provider == "anthropic":
            return self._anthropic_chat(prompt, timeout_seconds)
        if self.cloud_provider == "bedrock":
            return self._bedrock_chat(prompt, timeout_seconds)
        return self._openai_chat(prompt, timeout_seconds)

    def _openai_chat(self, prompt: str, timeout_seconds: int = 300) -> str:
        """Send a chat request via the OpenAI-compatible cloud API."""
        max_retries = 3
        for attempt in range(max_retries):
            try:
                if attempt > 0:
                    logger.info(f"Cloud API retry attempt {attempt + 1}/{max_retries}")
                    time.sleep(5)

                response = self.cloud_client.chat.completions.create(
                    model=self.model_name,
                    messages=[{"role": "user", "content": prompt}],
                    timeout=timeout_seconds,
                )
                return _openai_content_text(response.choices[0].message.content).strip()

            except Exception as e:
                logger.error(f"Cloud API attempt {attempt + 1} failed: {error_text(e)}")
                if attempt == max_retries - 1:
                    raise
        raise RuntimeError("OpenAI chat failed after all retries")

    def _adapter_chat(self, prompt: str, timeout_seconds: int = 7200) -> str:
        """One-shot AI request via the org adapter's /ai/chat endpoint.

        The adapter wraps Anthropic so the request/response shape mirrors
        the Anthropic Messages API: send {messages, system?, model?,
        max_tokens?}, receive {reply, model, input_tokens, output_tokens}.
        Same 3-retry pattern as _anthropic_chat — auth failures (401)
        won't recover so we surface them immediately.
        """
        import urllib.request
        import urllib.error
        import json as _json

        url = f"{self.adapter_url}/ai/chat"
        # max_tokens is capped at 4096 on the adapter side. Long summaries
        # may need that bumped on stenoai-enterprise; until then we max it.
        payload = _json.dumps({
            "messages": [{"role": "user", "content": prompt}],
            "max_tokens": 8192,
        }).encode("utf-8")
        headers = {
            "content-type": "application/json",
            "authorization": f"Bearer {self.adapter_token}",
        }

        max_retries = 3
        for attempt in range(max_retries):
            try:
                if attempt > 0:
                    logger.info(f"Adapter API retry attempt {attempt + 1}/{max_retries}")
                    time.sleep(5)
                req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
                with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
                    body = _json.loads(resp.read().decode("utf-8"))
                return (body.get("reply") or "").strip()
            except urllib.error.HTTPError as e:
                # 401/403 won't fix themselves — abort retry loop early so
                # the user sees the auth error rather than waiting through
                # three pointless backoffs.
                if e.code in (401, 403):
                    raise RuntimeError(
                        f"Org adapter rejected the request ({e.code}). "
                        "Your session may have expired — re-sign in to your "
                        "organisation in Settings."
                    )
                logger.error(f"Adapter API attempt {attempt + 1} failed: HTTP {e.code}")
                if attempt == max_retries - 1:
                    raise
            except Exception as e:
                logger.error(f"Adapter API attempt {attempt + 1} failed: {e}")
                if attempt == max_retries - 1:
                    raise
        raise RuntimeError("Adapter chat failed after all retries")

    def _adapter_stream(self, prompt: str, timeout_seconds: int = 600):
        """Streaming AI request via the adapter's /ai/chat/stream endpoint.

        The adapter emits NDJSON — one JSON object per line:
            {"type": "chunk", "text": "..."}
            ...
            {"type": "done",  "model": "...", "input_tokens": N, "output_tokens": M}
            or {"type": "error", "error": "..."} on failure.
        Yields the text portion of each chunk record. On any failure (an
        error record, an HTTP error, or a transport error) it logs and then
        RAISES so the consumer surfaces the real error via STREAM_ERROR —
        matching the streaming-error contract of the cloud and ollama paths.
        A stream that ends without its done record was cut off and raises
        too, so half a note is not saved as a finished one.
        """
        import urllib.request
        import urllib.error
        import json as _json

        url = f"{self.adapter_url}/ai/chat/stream"
        payload = _json.dumps({
            "messages": [{"role": "user", "content": prompt}],
            "max_tokens": 8192,
        }).encode("utf-8")
        headers = {
            "content-type": "application/json",
            "authorization": f"Bearer {self.adapter_token}",
        }

        try:
            req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
                for raw_line in self._adapter_lines(resp):
                    line = raw_line.decode("utf-8", errors="replace").strip()
                    if not line:
                        continue
                    try:
                        record = _json.loads(line)
                    except _json.JSONDecodeError:
                        logger.warning(f"Adapter stream: malformed NDJSON line dropped ({len(line)} chars)")
                        continue
                    kind = record.get("type")
                    if kind == "chunk":
                        text = record.get("text") or ""
                        if text:
                            yield text
                    elif kind == "error":
                        logger.error(f"Adapter stream error: {record.get('error')}")
                        raise RuntimeError(f"Adapter stream error: {record.get('error')}")
                    elif kind == "done":
                        return
            raise SummaryCutOffError("Adapter")
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                logger.error("Adapter stream rejected: session expired or unauthorized")
            else:
                logger.error(f"Adapter streaming failed: HTTP {e.code}")
            raise
        except Exception as e:
            logger.error(f"Adapter streaming failed: {e}")
            raise

    @staticmethod
    def _adapter_lines(resp):
        """The lines of an adapter stream. A connection that breaks while they
        come in (reset, timeout, a short read) cut the text off just like a
        stream that ends without its done record."""
        import http.client

        try:
            yield from resp
        except (OSError, http.client.HTTPException) as e:
            raise SummaryCutOffError("Adapter") from e

    def _anthropic_chat(self, prompt: str, timeout_seconds: int = 300) -> str:
        """Send a chat request via the Anthropic Messages API."""
        max_retries = 3
        for attempt in range(max_retries):
            try:
                if attempt > 0:
                    logger.info(f"Anthropic API retry attempt {attempt + 1}/{max_retries}")
                    time.sleep(5)

                response = self.anthropic_client.messages.create(
                    model=self.model_name,
                    max_tokens=8192,
                    messages=[{"role": "user", "content": prompt}],
                    timeout=timeout_seconds,
                )
                # Newer Claude models think by default, so a thinking block can
                # come before the text. Read the text blocks only.
                if not response.content:
                    raise RuntimeError("Anthropic returned empty response")
                text = "".join(b.text for b in response.content if b.type == "text").strip()
                if not text:
                    raise RuntimeError("Anthropic returned no text")
                return text

            except Exception as e:
                logger.error(f"Anthropic API attempt {attempt + 1} failed: {e}")
                if attempt == max_retries - 1:
                    raise
        raise RuntimeError("Anthropic chat failed after all retries")

    def _bedrock_chat(self, prompt: str, timeout_seconds: int = 300,
                      fail_on_truncation: bool = False) -> str:
        """Send a chat request via the AWS Bedrock Converse API.

        Uses the Bedrock long-term API key (bearer token) directly — no
        boto3, no SigV4 signing. Posts to
        ``bedrock-runtime.{region}.amazonaws.com/model/{modelId}/converse``
        with ``Authorization: Bearer <key>``. When an inference profile ID
        is configured it replaces ``modelId`` in the URL so Bedrock can
        route the request across regions.

        Retry policy mirrors _anthropic_chat: 3 attempts with a 5 s gap,
        and we short-circuit on auth failures (401/403) because retrying
        a wrong key is pointless and slow.
        """
        import urllib.request
        import urllib.error
        import json as _json

        if not self.bedrock_api_key:
            raise RuntimeError("Bedrock API key is not configured.")
        if not self.bedrock_region:
            raise RuntimeError("Bedrock region is not configured.")

        # Inference profile wins when set — same wire shape, different URL
        # path. URL construction (including the safe-set quirks needed for
        # application inference profile ARNs) lives in bedrock_converse_url
        # at module level so this site and simple_recorder.test_cloud_api
        # can't drift.
        target_id = self.bedrock_inference_profile or self.model_name
        url = bedrock_converse_url(self.bedrock_region, target_id)
        body = _json.dumps(self._bedrock_request_body(prompt)).encode("utf-8")
        headers = {
            "content-type": "application/json",
            "authorization": f"Bearer {self.bedrock_api_key}",
        }

        max_retries = 3
        for attempt in range(max_retries):
            try:
                if attempt > 0:
                    logger.info(f"Bedrock API retry attempt {attempt + 1}/{max_retries}")
                    time.sleep(5)
                req = urllib.request.Request(url, data=body, headers=headers, method="POST")
                with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
                    payload = _json.loads(resp.read().decode("utf-8"))
                if fail_on_truncation:
                    _raise_if_truncated(payload.get("stopReason"))
                # Converse response shape:
                #   { "output": { "message": { "content": [ { "text": "..." } ] } }, ... }
                # The content array can hold multiple blocks (e.g. tool_use,
                # reasoning), but for plain prompts the first text block is
                # the answer. Concatenate all text blocks defensively in
                # case future models return multiple.
                msg = (payload.get("output") or {}).get("message") or {}
                content_blocks = msg.get("content") or []
                texts = [
                    (block.get("text") or "")
                    for block in content_blocks
                    if isinstance(block, dict) and block.get("text")
                ]
                joined = "".join(texts).strip()
                if not joined:
                    raise RuntimeError("Bedrock returned empty response")
                return joined
            except SummaryTruncatedError:
                # The same request would stop at the same limit again.
                raise
            except urllib.error.HTTPError as e:
                # 401/403 = bad credentials, 404 = wrong region or model id.
                # None of these recover with retries — abort early so the
                # user sees the actual error rather than 15 s of silence.
                err_body = ""
                try:
                    err_body = e.read().decode("utf-8", errors="replace")[:500]
                except Exception:
                    pass
                if e.code in (401, 403):
                    raise RuntimeError(
                        f"Bedrock rejected the API key ({e.code}). "
                        f"Verify the key has bedrock:InvokeModel access in {self.bedrock_region}."
                    )
                if e.code == 404:
                    raise RuntimeError(
                        f"Bedrock could not find model '{target_id}' in {self.bedrock_region}. "
                        f"Check the model id and region, or set a cross-region inference profile. "
                        f"Detail: {err_body}"
                    )
                logger.error(f"Bedrock API attempt {attempt + 1} failed: HTTP {e.code} {err_body}")
                if attempt == max_retries - 1:
                    raise RuntimeError(f"Bedrock HTTP {e.code}: {err_body}")
            except Exception as e:
                logger.error(f"Bedrock API attempt {attempt + 1} failed: {e}")
                if attempt == max_retries - 1:
                    raise
        raise RuntimeError("Bedrock chat failed after all retries")

    def _bedrock_request_body(self, prompt: str, max_tokens: int = 8192) -> dict:
        return {
            "messages": [{"role": "user", "content": [{"text": prompt}]}],
            # Lower than ANTHROPIC_SUMMARY_MAX_TOKENS: Bedrock still offers
            # older models with a smaller output limit.
            "inferenceConfig": {"maxTokens": max_tokens},
        }

    def _bedrock_stream(self, prompt: str, timeout_seconds: int = 300,
                        fail_on_truncation: bool = False):
        """Stream a chat response via Bedrock ``converse-stream``, yielding
        text pieces as they arrive.

        Same auth and body as ``_bedrock_chat``; the response is an AWS
        event stream decoded by ``src.aws_eventstream``. When the streaming
        operation is refused for this model/profile/key (see
        ``BEDROCK_STREAM_FALLBACK_STATUSES``) the request is re-sent through
        the non-streaming ``converse`` path and the whole answer is yielded
        at once, so Bedrock keeps working even where streaming does not.
        """
        if not self.bedrock_api_key:
            raise RuntimeError("Bedrock API key is not configured.")
        if not self.bedrock_region:
            raise RuntimeError("Bedrock region is not configured.")
        target_id = self.bedrock_inference_profile or self.model_name
        body = self._bedrock_request_body(prompt)
        got_text = False
        try:
            events = bedrock_converse_stream_events(
                self.bedrock_region, target_id, self.bedrock_api_key, body, timeout_seconds
            )
            for text in bedrock_stream_text(events, fail_on_truncation):
                got_text = True
                yield text
        except BedrockStreamingUnsupported as e:
            logger.info(
                "Bedrock converse-stream unavailable (HTTP %s %s); using converse",
                e.status, e.error_type or "-",
            )
            text = self._bedrock_chat(prompt, timeout_seconds=timeout_seconds,
                                      fail_on_truncation=fail_on_truncation)
            if text:
                yield text
            return
        if not got_text:
            raise RuntimeError("Bedrock returned empty response")

    def _create_permissive_prompt(self, transcript: str, language: str = "en", notes: str = None) -> str:
        """
        Create an enhanced prompt with discussion_areas and improved extraction.
        Uses more examples in schema to permit more detailed summaries.
        """
        # Build language instruction
        if language and language not in ("en", "auto"):
            from .config import get_config
            language_name = get_config().get_language_name(language)
            if language_name != "Unknown":
                language_instruction = f"\n\nCRITICAL: Respond in {language_name}. All text values in the JSON below MUST be written in {language_name}."
            else:
                language_instruction = ""
        else:
            language_instruction = ""

        # Add speaker label context when diarised transcript is provided
        diarisation_note = ""
        if "[You]" in transcript and "[Others]" in transcript:
            diarisation_note = """NOTE: This transcript has speaker labels. [You] is the person who recorded
the meeting. [Others] are remote participants heard through system audio.
Attribute statements to speakers in your summary where relevant.

"""

        # Add user notes context if provided
        notes_context = ""
        if notes and notes.strip():
            notes_context = f"""USER NOTES (written by the meeting participant during the recording):
{notes.strip()}

Use these notes as additional context to improve your summary. They may contain
names, jargon, or context that helps interpret the transcript more accurately.

"""

        return f"""{self.meeting_context}{diarisation_note}{notes_context}You are a helpful meeting assistant. Summarise this meeting transcript into discussion areas, key points and any next steps mentioned. Only base your summary on what was explicitly discussed in the transcript.

IMPORTANT: Do not infer or assume information that wasn't directly mentioned.

Include a brief overview so someone can quickly understand what happened in the meeting, what areas/topics were discussed, what were the key points, and what are the next steps if any were mentioned. Write the overview directly as a summary of the subject matter — do not refer to "the transcript" or open with phrases like "The transcript discusses".

CRITICAL JSON FORMATTING RULES:
1. ALL strings must be enclosed in double quotes "like this"
2. Use null (not "null") for empty values
3. NO trailing commas anywhere
4. NO comments or extra text outside the JSON
5. ALL array elements must be properly quoted strings
6. If no discussion areas, key points, or next steps are mentioned, return an empty array [] for that field.

IMPORTANT - VARIABLE NUMBER OF ITEMS:
- Discussion areas: Include as many as needed to organize the topics (1-2 for short meetings, 4-5 for complex discussions)
- Key points: Extract as many as were actually discussed (2-3 for short meetings, 6-8 for detailed discussions)
- Next steps: Include only action items that were clearly mentioned (could be 1, could be 6+)
- The examples below are illustrative - do not feel obligated to match the exact number shown

CORRECT FORMAT EXAMPLE:
{{
  "key_points": ["Budget discussion", "Timeline review"]
}}

INCORRECT FORMAT (DO NOT DO THIS):
{{
  "key_points": ["Budget", timeline,]
}}

TRANSCRIPT:
{transcript}
{language_instruction}
Return ONLY the response in this exact JSON format:
{{
  "overview": "Brief overview of what happened in the meeting",
  "discussion_areas": [
    {{
      "title": "First main topic discussed",
      "analysis": "Short paragraph about what was discussed in this topic"
    }},
    {{
      "title": "Second main topic discussed",
      "analysis": "Short paragraph about what was discussed in this topic"
    }},
    {{
      "title": "Third main topic discussed",
      "analysis": "Short paragraph about what was discussed in this topic"
    }}
  ],
  "key_points": [
    "First important point or topic discussed",
    "Second key point from the meeting",
    "Third key point from the meeting",
    "Fourth key point from the meeting",
    "Fifth key point from the meeting"
  ],
  "next_steps": [
    {{
      "description": "First next step or action item as explicitly mentioned",
      "assignee": "Person responsible or null if unclear",
      "deadline": "Deadline mentioned or null"
    }},
    {{
      "description": "Second next step or action item",
      "assignee": "Person responsible or null if unclear",
      "deadline": "Deadline mentioned or null"
    }},
    {{
      "description": "Third next step or action item",
      "assignee": "Person responsible or null if unclear",
      "deadline": "Deadline mentioned or null"
    }},
    {{
      "description": "Fourth next step or action item",
      "assignee": "Person responsible or null if unclear",
      "deadline": "Deadline mentioned or null"
    }}
  ]
}}"""

    def summarize_transcript(self, transcript: str, duration_minutes: int, language: str = "en", notes: str = None) -> Optional[MeetingTranscript]:
        """
        Summarize a meeting transcript using Ollama.

        Args:
            transcript: The meeting transcript text
            duration_minutes: Duration of the meeting in minutes
            language: Language code for the summary output

        Returns:
            MeetingTranscript object or None if summarization failed
        """
        transcript = _strip_leading_timestamps(transcript)
        try:
            # Handle empty or None transcripts
            if not transcript or transcript.strip() == "" or transcript.lower().strip() == "none":
                logger.warning("Empty or None transcript provided, returning placeholder summary")
                return MeetingTranscript(
                    overview="No transcript was generated for this recording. This may be due to poor audio quality, silence throughout the recording, or technical issues with the speech recognition system.",
                    participants=[],
                    action_items=[],
                    decisions=[],
                    duration_minutes=duration_minutes
                )
            
            prompt = self._create_permissive_prompt(transcript, language, notes=notes)
            logger.info(f"Sending transcript to {self.ai_provider} model: {self.model_name}")
            logger.info(f"Transcript length: {len(transcript)} characters")

            # Calculate dynamic timeout based on transcript length
            # Base 30 min + 10 min per 10k chars, capped at 2 hours
            base_timeout = 1800  # 30 minutes
            extra_timeout = (len(transcript) // 10000) * 600  # 10 min per 10k chars
            timeout_seconds = min(base_timeout + extra_timeout, 7200)  # Cap at 2 hours
            logger.info(f"Using timeout: {timeout_seconds} seconds ({timeout_seconds // 60} minutes)")

            if self.ai_provider == "adapter":
                response_text = self._adapter_chat(prompt, timeout_seconds)
            elif self.ai_provider == "cloud":
                response_text = self._cloud_chat(prompt, timeout_seconds)
            else:
                # Retry logic for Ollama API calls (local or remote)
                max_retries = 3
                ollama_response = None
                for attempt in range(max_retries):
                    try:
                        if attempt > 0:
                            logger.info(f"Retry attempt {attempt + 1}/{max_retries}")
                            if self.ai_provider == "remote":
                                self.client = ollama.Client(host=self.remote_url)
                            else:
                                self._ensure_ollama_ready()
                                self.client = ollama.Client()

                        # think=False: this JSON-summary path wants direct
                        # structured output, not reasoning. See _summarize_chunk.
                        # Via _chat_no_think for the remote-server `think` fallback.
                        ollama_response = self._chat_no_think(
                            self.client,
                            model=self.model_name,
                            messages=[
                                {
                                    'role': 'user',
                                    'content': prompt
                                }
                            ],
                            options=self._ollama_options(),
                        )
                        break  # Success, exit retry loop

                    except Exception as e:
                        logger.error(f"Ollama API attempt {attempt + 1} failed: {e}")
                        if attempt == max_retries - 1:
                            raise
                        else:
                            logger.info("Waiting 5 seconds before retry...")
                            time.sleep(5)

                response_text = ollama_response['message']['content'].strip()

            logger.info(f"Received response from {self.ai_provider}")
            logger.info(f"Response length: {len(response_text)} characters")
            # No content preview: the response is meeting-derived and must not
            # reach the shareable debug log. The length above is the signal.

            # Try to parse JSON response with repair functionality
            try:
                # Remove any markdown formatting
                if response_text.startswith('```json'):
                    response_text = response_text.replace('```json', '').replace('```', '').strip()
                elif response_text.startswith('```'):
                    response_text = response_text.replace('```', '').strip()
                
                # Handle preamble text like "Here is the extracted information in JSON format:"
                if '{' in response_text and '}' in response_text:
                    # Find the first { and last } to extract just the JSON
                    json_start = response_text.find('{')
                    json_end = response_text.rfind('}') + 1
                    response_text = response_text[json_start:json_end].strip()
                
                # First attempt - try parsing as-is
                structured_data = json.loads(response_text)
                logger.info("Successfully parsed JSON response")
                
            except json.JSONDecodeError as e:
                logger.error(f"Ollama returned invalid JSON: {e}")
                logger.error(f"JSON parse error at position: {e.pos}")
                # Log the size, not the body: the response is meeting content.
                logger.error(f"Ollama response unparseable ({len(response_text)} chars)")
                logger.info("Attempting simple JSON repair for unquoted strings...")
                
                # Simple fix for unquoted strings in arrays (the actual issue we encountered)
                import re
                repaired_json = re.sub(r'(\[|\,)\s*([^"\[\]{},:]+?)\s*(\]|\,)', r'\1 "\2" \3', response_text)
                
                try:
                    structured_data = json.loads(repaired_json)
                    logger.info("Successfully parsed repaired JSON response")
                except json.JSONDecodeError:
                    logger.error("JSON repair failed, creating fallback summary")
                    
                    # Create simple fallback summary with original user-friendly message
                    fallback_summary = MeetingTranscript(
                        duration=f"{duration_minutes} minutes",
                        overview="Meeting transcript recorded but detailed analysis failed. Content appears to be in a non-English language or format not fully supported.",
                        participants=[],
                        next_steps=[],
                        key_points=[],
                        transcript=transcript
                    )
                    logger.info("Created fallback summary")
                    return fallback_summary
            
            # Create MeetingTranscript object
            try:
                # Parse next steps (formerly key_actions)
                actions = []
                for action_data in structured_data.get('next_steps', []):
                    actions.append(ActionItem(
                        description=action_data.get('description', ''),
                        assignee=action_data.get('assignee', '') or '',
                        deadline=action_data.get('deadline')
                    ))
                
                # Parse key points as decisions (keeping the same data structure for compatibility)
                decisions = []
                for point in structured_data.get('key_points', []):
                    if isinstance(point, str):
                        # Simple string format
                        decisions.append(Decision(
                            decision=point,
                            assignee='',
                            context=''
                        ))
                    elif isinstance(point, dict):
                        # Object format (fallback for complex key points)
                        decisions.append(Decision(
                            decision=point.get('point', ''),
                            assignee='',
                            context=point.get('context', '')
                        ))

                # Parse discussion areas (new field from permissive prompt)
                from .models import DiscussionArea
                discussion_areas = []
                for area_data in structured_data.get('discussion_areas', []):
                    if isinstance(area_data, dict):
                        discussion_areas.append(DiscussionArea(
                            title=area_data.get('title', ''),
                            analysis=area_data.get('analysis', '')
                        ))

                meeting_summary = MeetingTranscript(
                    duration=f"{duration_minutes} minutes",
                    overview=structured_data.get('overview', ''),
                    participants=structured_data.get('participants', []),
                    discussion_areas=discussion_areas,
                    next_steps=actions,
                    key_points=decisions,
                    transcript=transcript
                )
                
                logger.info("Successfully created MeetingTranscript object")
                return meeting_summary
                
            except Exception as e:
                logger.error(f"Error creating MeetingTranscript object: {e}")
                return None
                
        except Exception as e:
            logger.error(f"Ollama API call failed: {e}")
            logger.error(f"Model used: {self.model_name}")
            logger.error(f"Transcript length: {len(transcript)} characters")
            logger.error(f"Error type: {type(e).__name__}")
            if hasattr(e, 'response'):
                # Log only the status, never the response object: its str/repr
                # can embed the response body (model content) or headers.
                status = getattr(e.response, 'status_code', None)
                logger.error(
                    f"HTTP response status: {status}" if status is not None
                    else f"HTTP response: <{type(e.response).__name__}>"
                )
            return None
    
    def _create_markdown_prompt(self, transcript: str, language: str = "en", notes: str = None) -> str:
        """Create a prompt that asks the LLM to output markdown directly."""
        # Language instruction. The four ## section headers must stay in English
        # because simple_recorder._parse_streamed_markdown matches on them
        # literally; the body content is what gets translated.
        if language and language not in ("en", "auto"):
            from .config import get_config
            language_name = get_config().get_language_name(language)
            if language_name != "Unknown":
                language_instruction = (
                    f"\n\nCRITICAL: Write all content (summary text, topic titles, "
                    f"topic analysis, key points, action items) in {language_name}. "
                    f"However, keep the markdown section headers exactly as shown in "
                    f"English: '## Summary', '## Key Topics', '## Key Points', "
                    f"'## Action Items'. Do not translate these four headers."
                )
            else:
                language_instruction = ""
        else:
            language_instruction = ""

        # Diarisation context
        diarisation_note = ""
        if "[You]" in transcript and "[Others]" in transcript:
            diarisation_note = "NOTE: [You] is the recorder, [Others] are remote participants.\n\n"

        # User notes context
        notes_context = ""
        if notes and notes.strip():
            notes_context = f"USER NOTES (written during the meeting):\n{notes.strip()}\n\n"

        return f"""{self.meeting_context}{diarisation_note}{notes_context}Summarise this meeting transcript as markdown. Output ONLY the markdown below with no preamble, commentary, or explanation. Start directly with ## Summary.

## Summary
A 1-3 sentence overview of the main topics and outcomes, written directly. Do not refer to "the transcript", "the meeting", or "the recording", and do not open with phrases like "The transcript discusses" or "In this meeting".

## Key Topics
### [Topic title]
Brief analysis of what was discussed about this topic.

(Repeat for each major topic)

## Key Points
- [Key point 1]
- [Key point 2]

## Action Items
- [Action item 1]
- [Action item 2]

Only include information explicitly discussed. Do not infer or assume. If there are no action items, leave that section empty with no bullets.{language_instruction}

TRANSCRIPT:
{transcript}"""

    @staticmethod
    def _notes_context(notes: Optional[str]) -> str:
        if notes and notes.strip():
            return f"USER NOTES (written during the meeting):\n{notes.strip()}\n\n"
        return ""

    @staticmethod
    def _report_language_instruction(language: str, what: str = "report") -> str:
        if language and language not in ("en", "auto"):
            from .config import get_config
            language_name = get_config().get_language_name(language)
            if language_name != "Unknown":
                return f"\n\nCRITICAL: Write the {what} in {language_name}."
        return ""

    def _create_template_report_prompt(self, transcript: str, template_prompt: str,
                                       language: str = "en", notes: str = None) -> str:
        """Free-form report prompt: the user's template instructions over the
        transcript. Unlike _create_markdown_prompt there is NO fixed section
        schema — the template decides the shape. Output is raw markdown."""
        diarisation_note = ""
        if "[You]" in transcript and "[Others]" in transcript:
            diarisation_note = "NOTE: [You] is the recorder, [Others] are remote participants.\n\n"
        return (
            f"{self.meeting_context}{diarisation_note}{self._notes_context(notes)}{template_prompt.strip()}\n\n"
            "Base the report only on what was explicitly discussed; do not infer. "
            "Output the report as markdown with no preamble."
            f"{self._report_language_instruction(language)}\n\nTRANSCRIPT:\n{transcript}"
        )

    def _stream_direct(self, prompt: str):
        """Stream a single non-chunked completion for ``prompt`` via local/remote
        Ollama, yielding content chunks. ``think=False`` so a thinking-capable
        model emits answer text directly instead of spending tokens reasoning
        into a separate channel before the first content token (see
        _summarize_chunk for the full rationale).

        Cloud/adapter providers keep their own inline streaming in
        ``summarize_transcript_streaming`` and never reach here — this is the
        minimal extraction of just the local/remote Ollama path, shared by the
        markdown and free-form template routes.
        """
        if self.ai_provider != "remote":
            self._ensure_ollama_ready()
        # Via _chat_stream_no_think so a remote server that rejects `think`
        # falls back gracefully (the ollama>=0.5.0 pin governs only the bundled
        # client). Shared by the markdown and free-form template routes.
        response = self._chat_stream_no_think(
            self.client,
            model=self.model_name,
            messages=[{'role': 'user', 'content': prompt}],
            options=self._ollama_options(),
            reject_oversized=True,
        )
        for chunk in response:
            content = chunk.get('message', {}).get('content', '')
            if content:
                yield content
            _raise_if_truncated(chunk.get('done_reason'))

    def _stream_completion(self, prompt: str):
        """Stream a single completion for ``prompt`` through whichever provider is
        active: adapter, cloud (anthropic / bedrock / openai-compatible), or local/
        remote Ollama. Shared by the free-form template path and the markdown
        summary path so a provider only has to be wired up in one place.

        Raises ``SummaryTruncatedError`` when the provider reports that it
        stopped at a length limit or over the content: half a note must not be
        saved as a finished one. A cloud or adapter stream that ends without
        saying it is done raises ``SummaryCutOffError``.
        """
        logger.info(f"Starting streaming summary with {self.ai_provider} model: {self.model_name}")

        if self.ai_provider == "adapter":
            # Summarisation can legitimately take a long time for a long
            # meeting; match the dynamic-timeout ceiling summarize_transcript
            # already uses (2h).
            yield from self._adapter_stream(prompt, timeout_seconds=7200)
            return

        if self.ai_provider == "cloud":
            if self.cloud_provider == "anthropic":
                try:
                    with self.anthropic_client.messages.stream(
                        model=self.model_name,
                        max_tokens=ANTHROPIC_SUMMARY_MAX_TOKENS,
                        messages=[{"role": "user", "content": prompt}],
                    ) as stream:
                        for text in stream.text_stream:
                            yield text
                        stop_reason = stream.get_final_message().stop_reason
                        _raise_if_truncated(stop_reason)
                        if stop_reason is None:
                            raise SummaryCutOffError("Anthropic")
                except Exception as e:
                    logger.error(f"Anthropic streaming failed: {e}")
                    raise
            elif self.cloud_provider == "bedrock":
                try:
                    yield from self._bedrock_stream(
                        prompt, timeout_seconds=7200, fail_on_truncation=True
                    )
                except Exception as e:
                    logger.error(f"Bedrock streaming failed: {e}")
                    raise
            else:
                try:
                    response = self.cloud_client.chat.completions.create(
                        model=self.model_name,
                        messages=[{"role": "user", "content": prompt}],
                        stream=True,
                    )
                    # Not every compatible server sends a finish_reason, but
                    # then it still ends with [DONE]. With neither, the
                    # connection was cut.
                    done_record = _watch_for_done(response)
                    finished = got_text = False
                    for chunk in response:
                        if not chunk.choices:
                            continue
                        # Azure sends filter records without a delta.
                        delta = getattr(chunk.choices[0], "delta", None)
                        if getattr(delta, "refusal", None):
                            raise SummaryBlockedError("refusal")
                        content = _openai_content_text(getattr(delta, "content", None))
                        if content:
                            got_text = True
                            yield content
                        finish_reason = getattr(chunk.choices[0], "finish_reason", None)
                        _raise_if_truncated(finish_reason)
                        finished = finished or bool(finish_reason)
                    if (
                        got_text and not finished and done_record is not None
                        and done_record.watching and not done_record.done
                    ):
                        raise SummaryCutOffError("Cloud")
                except Exception as e:
                    logger.error(f"OpenAI streaming failed: {error_text(e)}")
                    raise
            return

        # Ollama (local or remote) — shared with the free-form template path.
        try:
            yield from self._stream_direct(prompt)
        except Exception as e:
            logger.error(f"Ollama streaming failed: {e}")
            raise

    def summarize_transcript_streaming(self, transcript: str, duration_minutes: int = 0, language: str = "en", notes: str = None, progress_callback=None, template_prompt: Optional[str] = None):
        """Generator that yields markdown chunks from the LLM.

        Args:
            transcript: Meeting transcript text
            duration_minutes: Duration of the meeting
            language: Language code for output
            notes: Optional user notes for context
            progress_callback: Optional callable(step, total) for progress reporting
            template_prompt: Optional free-form report instructions. When set,
                the output follows them instead of the fixed summary sections. A
                transcript too long for one local/remote Ollama call is worked
                through in parts, as for the summary.

        Yields:
            str: Text chunks as they arrive from the LLM
        """
        transcript = _strip_leading_timestamps(transcript)
        if template_prompt:
            notes = (notes or "").strip() or None  # blank notes must not count as length
            prompt = self._create_template_report_prompt(transcript, template_prompt, language, notes)
            too_long = not self._report_fits_one_call(prompt)
            in_parts = partial(
                self._report_in_parts, transcript, template_prompt, language, notes, progress_callback)
            empty_message = "Model returned an empty report"
        else:
            prompt = self._create_markdown_prompt(transcript, language, notes)
            too_long = self._needs_chunking(transcript, notes)
            in_parts = partial(
                self._map_reduce_streaming, transcript, language, notes, progress_callback)
            empty_message = "Model returned an empty summary"
        # The single call goes through the ACTIVE provider, not straight to Ollama,
        # which has no client in cloud/adapter mode.
        inner = in_parts() if too_long else self._single_call_or_parts(prompt, in_parts)

        # Defense in depth mirroring _map_reduce_streaming's empty-reduce guard: a
        # provider can complete the stream without raising yet yield nothing (or
        # only whitespace). Route that through STREAM_ERROR instead of silently
        # saving an empty summary/report. (_map_reduce_streaming already raises on
        # an empty reduce, so wrapping it here is harmless.)
        saw_content = False
        for chunk in inner:
            if chunk and chunk.strip():
                saw_content = True
            yield chunk
        if not saw_content:
            raise ValueError(empty_message)

    def test_connection(self) -> bool:
        """
        Test connection to Ollama.
        
        Returns:
            True if connection is successful
        """
        try:
            models = self.client.list()
            available_models = [model.model for model in models.models]
            
            if self.model_name not in available_models:
                logger.warning(f"Model {self.model_name} not found. Available models: {available_models}")
                if available_models:
                    self.model_name = available_models[0]
                    logger.info(f"Using available model: {self.model_name}")
                else:
                    logger.error("No models available in Ollama")
                    return False
            
            # Test with a simple prompt
            test_response = self.client.chat(
                model=self.model_name,
                messages=[{'role': 'user', 'content': 'Hello'}],
                options=self._ollama_options(),
            )
            
            logger.info("Ollama connection test successful")
            logger.debug(f"Test response: {test_response.get('message', {}).get('content', '')[:50]}...")
            return True
            
        except Exception as e:
            logger.error(f"Ollama connection test failed: {e}")
            return False
    
    def set_model(self, model_name: str) -> bool:
        """
        Change the Ollama model.
        
        Args:
            model_name: Name of the new model
            
        Returns:
            True if model is available and set successfully
        """
        try:
            models = self.client.list()
            available_models = [model.model for model in models.models]
            
            if model_name in available_models:
                self.model_name = model_name
                logger.info(f"Model changed to: {model_name}")
                return True
            else:
                logger.error(f"Model {model_name} not available. Available models: {available_models}")
                return False
                
        except Exception as e:
            logger.error(f"Error setting model: {e}")
            return False

    def generate_title(self, summary: str, transcript: str, language: str = "en") -> Optional[str]:
        """
        Generate a short, descriptive meeting title from the summary and transcript.

        Args:
            summary: The meeting overview/summary text
            transcript: The raw transcript text (used as fallback context)
            language: Language code for the title

        Returns:
            A short title string, or None if generation failed
        """
        try:
            # Use summary if available, otherwise fall back to first part of
            # transcript. Bound the length either way: an unbounded summary from
            # a long meeting can overflow a small-context model's num_ctx and
            # push the trailing "TITLE:" instruction out of the window, so the
            # model never sees the actual task and returns nothing usable.
            context = (summary if summary else _strip_leading_timestamps(transcript))[:4000]
            if not context or context.strip() == "":
                return None

            # Build language instruction
            if language and language not in ("en", "auto"):
                from .config import get_config
                language_name = get_config().get_language_name(language)
                if language_name != "Unknown":
                    lang_instruction = f" The title MUST be in {language_name}."
                else:
                    lang_instruction = ""
            else:
                lang_instruction = ""

            prompt = f"""{self.meeting_context}Generate a short, descriptive title for this meeting based on the summary below.

RULES:
1. Maximum 6 words
2. No quotes, no punctuation, no prefixes like "Meeting:" or "Title:"
3. Just the title text, nothing else
4. Capture the main topic or purpose of the meeting{lang_instruction}

SUMMARY:
{context}

TITLE:"""

            logger.info("Generating meeting title from summary")

            if self.ai_provider == "adapter":
                response_text = self._adapter_chat(prompt, 30)
            elif self.ai_provider == "cloud":
                response_text = self._cloud_chat(prompt, 30)
            else:
                # HTTP-level timeout must account for model cold-start (~10s Metal init)
                title_client = ollama.Client(
                    host=self.remote_url if self.ai_provider == "remote" else None,
                    timeout=90
                )
                # think=False: a 6-word title needs no reasoning; thinking would
                # only burn tokens/latency before the title. See _summarize_chunk.
                # Via _chat_no_think for the remote-server `think` fallback.
                ollama_response = self._chat_no_think(
                    title_client,
                    model=self.model_name,
                    messages=[{'role': 'user', 'content': prompt}],
                    options=self._ollama_options(),
                )
                response_text = ollama_response['message']['content'].strip()

            # Clean up the response. Reasoning models (e.g. deepseek-r1) can
            # ignore the "just the title" instruction and wrap the answer in a
            # <think> block, a "TITLE:" label on its own line, or markdown
            # emphasis (**bold**, `code`, # heading) — none of which should end
            # up in the saved title.
            title = _RE_THINK_BLOCK.sub("", response_text).strip()
            # Reasoning tends to precede the title, and a "TITLE:\n<title>"
            # shape puts the answer on the last line — so when multi-line, keep
            # the last non-empty line.
            lines = [ln.strip() for ln in title.splitlines() if ln.strip()]
            if len(lines) > 1:
                title = lines[-1]
            elif lines:
                title = lines[0]
            # Strip markdown emphasis / code / heading markers BEFORE and AFTER
            # prefix removal — a wrapped "**Title: Foo**" must lose the markers
            # first so the "Title:" prefix is detectable, and "Title: **Foo**"
            # must lose them after the prefix is gone.
            def _strip_md(s: str) -> str:
                return s.strip().strip('"').strip("'").strip(" *_`#").strip()

            title = _strip_md(title)
            # Remove common prefixes the model might add
            for prefix in ["Title:", "Meeting:", "Meeting Title:", "title:", "meeting:"]:
                if title.lower().startswith(prefix.lower()):
                    title = _strip_md(title[len(prefix):])
                    break

            # Enforce max length (6 words, ~60 chars)
            words = title.split()
            if len(words) > 6:
                title = " ".join(words[:6])

            # Only return if we got something meaningful
            if title and len(title) > 2:
                logger.info(f"Generated meeting title ({len(title)} chars)")
                return title

            # Empty/degenerate title. Log the response LENGTH (not content) so
            # this otherwise-silent failure mode is visible in diagnostics
            # without leaking meeting text.
            logger.warning(
                "Title generation produced no usable title (provider=%s, model=%s, "
                "response chars=%d)",
                self.ai_provider, self.model_name, len(response_text),
            )
            return None

        except Exception:
            logger.exception(
                "Failed to generate meeting title (provider=%s, model=%s)",
                self.ai_provider, self.model_name,
            )
            return None

    def complete_json(self, prompt: str, timeout_seconds: int = 120) -> str:
        """One-shot completion through the configured provider, asking for JSON.

        Used by suggested actions (src/action_suggest.py). Same provider
        dispatch as generate_title: org adapter, cloud, or Ollama (local or
        remote) with thinking off and Ollama's JSON mode. Returns the raw reply
        text; parsing and validation are the caller's job.
        """
        if self.ai_provider == "adapter":
            return self._adapter_chat(prompt, timeout_seconds)
        if self.ai_provider == "cloud":
            return self._cloud_chat(prompt, timeout_seconds)
        client = ollama.Client(
            host=self.remote_url if self.ai_provider == "remote" else None,
            timeout=max(timeout_seconds, 90),
        )
        response = self._chat_no_think(
            client,
            model=self.model_name,
            messages=[{'role': 'user', 'content': prompt}],
            # Low temperature: tool names and arguments must be copied, not paraphrased.
            options={**self._ollama_options(), 'temperature': 0.1},
            format='json',
        )
        return response['message']['content'].strip()

    def _build_query_prompt(self, transcript: str, question: str, language: str = "en") -> str:
        from .chat_charts import CHART_INSTRUCTIONS
        if language and language not in ("en", "auto"):
            from .config import get_config
            language_name = get_config().get_language_name(language)
            query_lang_instruction = f"\nRespond in {language_name}." if language_name != "Unknown" else ""
        else:
            query_lang_instruction = ""
        return f"""Answer the following question based on the meeting content below (summary, participants, key topics, key points, action items, and transcript).
Be concise and direct. If the answer requires inference from what was discussed, that's fine.
Only say you don't know if the topic truly wasn't discussed at all.{query_lang_instruction}

{CHART_INSTRUCTIONS}

QUESTION: {question}

{transcript}

ANSWER:"""

    def query_transcript_streaming_strict(
        self,
        transcript: str,
        question: str,
        language: str = "en",
    ):
        """Yield query chunks while propagating provider and protocol errors."""
        if not transcript or transcript.strip() == "":
            raise ValueError("No transcript available to query.")
        if not question or question.strip() == "":
            raise ValueError("Please provide a question.")

        prompt = self._build_query_prompt(transcript, question, language)

        yield from self.stream_chat_prompt(prompt)

    def stream_chat_prompt(self, prompt: str, reject_oversized: bool = False):
        """Stream an already-budgeted chat prompt; propagate provider failures.

        ``reject_oversized``: a local or remote Ollama model rejects a prompt too
        long for num_ctx instead of cutting its front off, so the caller can
        retry with less context (src.chat_query.fit_to_context).
        """
        if self.ai_provider == "adapter":
            # Interactive query — user is waiting at the AskBar. Fail fast on
            # a stalled connection rather than using the summary-grade ceiling.
            yield from self._adapter_stream(prompt, timeout_seconds=300)
            return

        if self.ai_provider == "cloud":
            if self.cloud_provider == "anthropic":
                with self.anthropic_client.messages.stream(
                    model=self.model_name,
                    max_tokens=8192,  # thinking counts toward this
                    messages=[{"role": "user", "content": prompt}],
                ) as stream:
                    yield from stream.text_stream
            elif self.cloud_provider == "bedrock":
                yield from self._bedrock_stream(prompt, timeout_seconds=300)
            else:
                response = self.cloud_client.chat.completions.create(
                    model=self.model_name,
                    messages=[{"role": "user", "content": prompt}],
                    stream=True,
                )
                for chunk in response:
                    # Some providers emit usage-only chunks with no choices.
                    if not chunk.choices:
                        continue
                    content = _openai_content_text(chunk.choices[0].delta.content)
                    if content:
                        yield content
            return

        if self.ai_provider == "remote":
            self.client = ollama.Client(host=self.remote_url)
        else:
            self._ensure_ollama_ready()
            self.client = ollama.Client()
        chat = partial(_chat_untruncated, self.client) if reject_oversized else self.client.chat
        stream = chat(
            model=self.model_name,
            messages=[{"role": "user", "content": prompt}],
            stream=True,
            options=self._ollama_options(),
        )
        for chunk in stream:
            content = chunk["message"]["content"]
            if content:
                yield content

    def query_transcript_streaming(
        self,
        transcript: str,
        question: str,
        language: str = "en",
    ):
        """Yield query chunks and preserve the legacy inline error response."""
        if not transcript or transcript.strip() == "":
            yield "No transcript available to query."
            return
        if not question or question.strip() == "":
            yield "Please provide a question."
            return

        try:
            yield from self.query_transcript_streaming_strict(
                transcript,
                question,
                language=language,
            )
        except Exception as e:
            logger.error(f"Streaming query failed: {e}")
            yield f"\n[Error: {error_text(e)}]"

    def query_transcript(self, transcript: str, question: str, language: str = "en") -> Optional[str]:
        """
        Query a transcript with a question using Ollama.

        Args:
            transcript: The meeting transcript text
            question: The question to ask about the transcript
            language: Language code for the response

        Returns:
            Answer string or None if query failed
        """
        try:
            if not transcript or transcript.strip() == "":
                return "No transcript available to query."

            if not question or question.strip() == "":
                return "Please provide a question."

            prompt = self._build_query_prompt(transcript, question, language)

            logger.info(f"Querying transcript with question ({len(question)} chars)")

            if self.ai_provider == "adapter":
                response_text = self._adapter_chat(prompt, 120)
            elif self.ai_provider == "cloud":
                response_text = self._cloud_chat(prompt, 120)
            else:
                # Retry logic for Ollama API calls (local or remote)
                max_retries = 2
                for attempt in range(max_retries):
                    try:
                        if attempt > 0:
                            logger.info(f"Retry attempt {attempt + 1}/{max_retries}")
                            if self.ai_provider == "remote":
                                self.client = ollama.Client(host=self.remote_url)
                            else:
                                self._ensure_ollama_ready()
                                self.client = ollama.Client()

                        ollama_response = self.client.chat(
                            model=self.model_name,
                            messages=[
                                {
                                    'role': 'user',
                                    'content': prompt
                                }
                            ],
                            options=self._ollama_options(),
                        )
                        break

                    except Exception as e:
                        logger.error(f"Ollama API attempt {attempt + 1} failed: {e}")
                        if attempt == max_retries - 1:
                            raise
                        else:
                            logger.info("Waiting 2 seconds before retry...")
                            time.sleep(2)

                response_text = ollama_response['message']['content'].strip()
            logger.info(f"Query response received: {len(response_text)} characters")

            return response_text

        except Exception as e:
            logger.error(f"Query transcript failed: {e}")
            return None
