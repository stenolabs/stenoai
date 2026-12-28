"""Provider constants and helpers shared by the summariser, chat and the
``test-cloud-api`` CLI command.

OpenRouter is an OpenAI-compatible gateway: one key reaches models from many
vendors. It is reached through the same ``openai`` client as OpenAI and custom
endpoints, pointed at ``OPENROUTER_BASE_URL`` and sending the attribution
headers OpenRouter recommends (``HTTP-Referer`` / ``X-Title``). Those headers
name the app, never the user or the meeting.

LiteLLM is a self-hosted OpenAI-compatible gateway an organisation runs in
front of its model providers. It too goes through the ``openai`` client, at
the gateway's ``/v1`` base, with an optional virtual key (a gateway without
auth takes none). Steno sends nothing to a LiteLLM gateway but the requests
the user makes: the model list and the chat/summary calls themselves.
"""

from __future__ import annotations

import json
import re
import urllib.parse

OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"
OPENROUTER_HEADERS = {
    "HTTP-Referer": "https://stenoai.co",
    "X-Title": "Steno",
}

# A fast, inexpensive model with a long context window, so a long meeting fits
# in one request. Changeable in Settings > AI like every other cloud model.
OPENROUTER_DEFAULT_MODEL = "google/gemini-2.5-flash"

# Curated picks shown first in Settings and offered after a successful key
# test. ``test-cloud-api`` keeps only the ones OpenRouter currently lists, so a
# retired id drops out without a code change; any other OpenRouter id can still
# be typed in by hand.
OPENROUTER_RECOMMENDED_MODELS = (
    OPENROUTER_DEFAULT_MODEL,
    "openai/gpt-4o-mini",
    "anthropic/claude-haiku-4.5",
    "openai/gpt-5-mini",
    "anthropic/claude-sonnet-4.5",
    "google/gemini-2.5-pro",
    "anthropic/claude-opus-4.1",
)


# The bearer sent to a LiteLLM gateway that runs without virtual keys. The
# openai client refuses an empty key, and a gateway with auth off ignores it.
LITELLM_NO_KEY = "no-key"

# What the summariser starts on before a gateway model is picked. LiteLLM
# model names are whatever the gateway admin chose; onboarding and Settings
# replace this with one the gateway actually lists.
LITELLM_DEFAULT_MODEL = "gpt-4o-mini"

# Paths people paste along with the gateway address (copied from a curl
# example). Trimmed so the stored URL is the OpenAI-compatible base.
_OPENAI_ENDPOINT_SUFFIXES = ("/chat/completions", "/completions", "/models")


class InsecureGatewayUrl(ValueError):
    """Plain http to a host outside this machine and private networks."""


def normalize_gateway_url(url: str) -> str:
    """The OpenAI-compatible base for a gateway address.

    Accepts ``https://litellm.example.com``, ``.../v1``, a trailing slash or a
    pasted ``.../v1/chat/completions`` and returns ``https://host[/prefix]/v1``.
    Raises ``ValueError`` for anything that is not a plain http(s) URL: another
    scheme, no host, credentials in the URL (the key has its own field), or a
    query/fragment. Plain http is accepted for this machine and private
    networks only, like the self-hosted transcription server: meeting text and
    the key travel with every request."""
    from src.config import _is_private_http_host

    raw = (url or "").strip()
    if not raw:
        raise ValueError("The gateway URL is not configured. Set it in Settings > AI.")
    try:
        parts = urllib.parse.urlsplit(raw)
        port = parts.port
    except ValueError:
        raise ValueError("The gateway URL is not valid.") from None
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        raise ValueError("The gateway URL must start with http:// or https://.")
    if parts.username is not None or parts.password is not None:
        raise ValueError("Put the virtual key in the key field, not in the URL.")
    if parts.query or parts.fragment or "?" in raw or "#" in raw:
        raise ValueError("The gateway URL cannot have a query string or fragment.")
    scheme = parts.scheme.lower()
    host = parts.hostname
    if scheme == "http" and not _is_private_http_host(host):
        raise InsecureGatewayUrl("Use https:// for a gateway outside this computer and your private network.")
    path = parts.path.rstrip("/")
    for suffix in _OPENAI_ENDPOINT_SUFFIXES:
        if path.endswith(suffix):
            path = path[: -len(suffix)].rstrip("/")
            break
    if not path.endswith("/v1"):
        path = f"{path}/v1"
    # One spelling per address, the one the app's URL parser produces too: the
    # stored key is bound to it.
    netloc = f"[{host}]" if ":" in host else host
    if port is not None and port != (443 if scheme == "https" else 80):
        netloc = f"{netloc}:{port}"
    return urllib.parse.urlunsplit((scheme, netloc, path, "", ""))


def is_http_url(url: str) -> bool:
    """True for an http(s) URL with a host (the only kind a base URL may be)."""
    try:
        parts = urllib.parse.urlsplit((url or "").strip())
        _ = parts.port  # raises for a port that is no number
    except ValueError:
        return False
    return parts.scheme.lower() in ("http", "https") and bool(parts.hostname)


def openai_client_kwargs(provider: str, api_key: str, custom_url: str = "") -> dict:
    """Keyword arguments for ``openai.OpenAI`` for an OpenAI-compatible provider
    ('openai', 'custom', 'openrouter' or 'litellm')."""
    kwargs = {"api_key": api_key}
    if provider == "openrouter":
        kwargs["base_url"] = OPENROUTER_BASE_URL
        kwargs["default_headers"] = dict(OPENROUTER_HEADERS)
    elif provider == "litellm":
        kwargs["base_url"] = normalize_gateway_url(custom_url)
        kwargs["api_key"] = api_key or LITELLM_NO_KEY
    elif provider == "custom" and custom_url:
        kwargs["base_url"] = custom_url
    return kwargs


def key_required(provider: str) -> bool:
    """Whether a cloud provider needs an API key at all. A LiteLLM gateway may
    run without virtual keys; every other provider needs one."""
    return provider != "litellm"


def parse_models_payload(payload) -> list:
    """Model ids from an OpenAI-style ``GET /models`` body, in the gateway's
    order, deduplicated. Wildcard routes LiteLLM lists (``anthropic/*``) are
    dropped: they are not a model a request can name."""
    data = payload.get("data") if isinstance(payload, dict) else None
    ids = []
    seen = set()
    for entry in data if isinstance(data, list) else ():
        mid = entry.get("id") if isinstance(entry, dict) else None
        if not isinstance(mid, str):
            continue
        mid = mid.strip()
        if not mid or "*" in mid or mid in seen:
            continue
        seen.add(mid)
        ids.append(mid)
    return ids


def _without_key(message: str, api_key: str) -> str:
    """A gateway's error text, without the key some proxies repeat in it: the
    message ends up in the window and the debug log."""
    return message.replace(api_key, "[key]") if api_key else message


def _open_without_redirect(request, timeout):
    """``urlopen`` that refuses redirects: urllib would send the key along to
    wherever the gateway's answer points."""
    import urllib.request

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    return urllib.request.build_opener(NoRedirect).open(request, timeout=timeout)


def list_gateway_models(base_url: str, api_key: str, urlopen=None) -> dict:
    """``GET <base>/models`` on an OpenAI-compatible gateway.

    The request goes to the gateway and nowhere else, carrying only the
    virtual key (when there is one). Returns ``{"success": True, "models":
    [...]}`` (possibly empty) or ``{"success": False, "error", "error_code"}``.
    ``urlopen`` is injectable for tests."""
    import urllib.error
    import urllib.request

    open_url = urlopen or _open_without_redirect
    try:
        base = normalize_gateway_url(base_url)
    except ValueError as e:
        return {"success": False, "error": str(e), "error_code": "invalid_url"}
    headers = {"accept": "application/json"}
    if api_key:
        headers["authorization"] = f"Bearer {api_key}"
    try:
        req = urllib.request.Request(f"{base}/models", headers=headers)
        with open_url(req, timeout=15) as resp:
            body = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as he:
        detail = ""
        try:
            detail = he.read().decode("utf-8", errors="replace")[:300]
        except Exception:
            # Best-effort detail; never mask the HTTP status being reported.
            pass
        message = _without_key(f"Gateway HTTP {he.code}: {detail or he.reason}", api_key)
        return {"success": False, "error": message, "error_code": classify_cloud_error(message)}
    except Exception as e:
        message = _without_key(str(e), api_key)
        return {"success": False, "error": message, "error_code": classify_cloud_error(message)}
    try:
        payload = json.loads(body or "{}")
    except ValueError:
        return {
            "success": False,
            "error": "The gateway's model list was not JSON. Check the URL points at LiteLLM.",
            "error_code": "unknown",
        }
    return {"success": True, "models": parse_models_payload(payload)}


def check_gateway_completion(base_url: str, api_key: str, model: str, client_factory=None) -> dict:
    """Send the smallest possible chat completion through the same OpenAI
    client the summariser and chat use. ``client_factory`` is injectable for
    tests (defaults to ``openai.OpenAI``)."""
    model = (model or "").strip()
    if not model:
        return {"success": False, "error": "Choose a model first.", "error_code": "unknown"}
    try:
        if client_factory is None:
            from openai import OpenAI as client_factory
        # One attempt with an end: the person is waiting next to the button.
        client = client_factory(**openai_client_kwargs("litellm", api_key, base_url), timeout=60.0, max_retries=0)
        # No token limit: reasoning models refuse max_tokens, or spend a small
        # one before they answer.
        response = client.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": "Reply with OK."}],
        )
        if not getattr(response, "choices", None):
            return {
                "success": False,
                "error": "The address answered, but not like a LiteLLM gateway. Check the URL.",
                "error_code": "unknown",
            }
    except Exception as e:
        message = _without_key(str(e), api_key)
        return {"success": False, "error": message, "error_code": classify_cloud_error(message)}
    return {"success": True, "model": model}


def available_recommended(live_ids) -> list:
    """The curated OpenRouter models that the live catalogue still lists, in
    curated order. Falls back to the whole curated list when the catalogue is
    unavailable or shares nothing with it (better a typed-in fix later than an
    empty picker now)."""
    live = set(live_ids or ())
    kept = [m for m in OPENROUTER_RECOMMENDED_MODELS if m in live]
    return kept or list(OPENROUTER_RECOMMENDED_MODELS)


_INVALID_KEY = re.compile(
    r"\b401\b|\b403\b|invalid[_ ]api[_ ]key|incorrect api key|authentication|"
    r"unauthori[sz]ed|no auth credentials|invalid x-api-key|user not found",
    re.IGNORECASE,
)
_NO_CREDIT = re.compile(
    r"\b402\b|insufficient[_ ]quota|insufficient credits|credit balance|billing|"
    r"exceeded your current quota|payment required|budget[_ ]exceeded|budget has been exceeded",
    re.IGNORECASE,
)
_NETWORK = re.compile(
    r"connection error|connecterror|timed out|timeout|name or service not known|"
    r"nodename nor servname|getaddrinfo|network is unreachable|temporary failure in name resolution|"
    r"failed to establish|connection refused|urlopen error",
    re.IGNORECASE,
)


def classify_cloud_error(message: str) -> str:
    """Map a provider error message to a stable code the UI can explain:
    'no_credit', 'invalid_key', 'network' or 'unknown'. Credit is checked
    first: some providers phrase an empty balance as a 4xx auth-ish error."""
    text = message or ""
    if _NO_CREDIT.search(text):
        return "no_credit"
    if _INVALID_KEY.search(text):
        return "invalid_key"
    if _NETWORK.search(text):
        return "network"
    return "unknown"
