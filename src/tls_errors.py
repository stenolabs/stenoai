"""Recognise TLS certificate failures and describe them without leaking detail.

Shared by every backend download and request that can hit a TLS-inspecting
proxy (#549, #601): the Parakeet and Whisper model downloads and cloud
transcription. Exception text can carry request URLs, proxy names and local CA
paths, so callers only ever surface the fixed strings built here.
"""

from __future__ import annotations

import ssl

# Where the operator fixes it. Shown in logs; the docs page explains each one.
CA_OVERRIDE_HINT = (
    "If HTTPS inspection is used, configure an explicit CA override in Steno's "
    "start environment: SSL_CERT_FILE, SSL_CERT_DIR, or REQUESTS_CA_BUNDLE."
)

_VERIFY_REASONS = {
    9: "certificate is not yet valid",
    10: "certificate expired",
    62: "certificate hostname mismatch",
    18: "certificate issuer is not trusted",
    19: "certificate issuer is not trusted",
    20: "certificate issuer is not trusted",
    21: "certificate issuer is not trusted",
    27: "certificate issuer is not trusted",
}


def is_certificate_text(text: str) -> bool:
    return "CERTIFICATE_VERIFY_FAILED" in text or "unable to get local issuer certificate" in text


def _chain(error: BaseException, seen: set[int] | None = None):
    if seen is None:
        seen = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        yield current
        # urllib wraps the SSL error in URLError.reason, urllib3 in
        # MaxRetryError.reason, and requests passes it as an argument rather
        # than chaining it, so follow those too.
        nested = [getattr(current, "reason", None), *getattr(current, "args", ())]
        for inner in nested:
            if isinstance(inner, BaseException) and id(inner) not in seen:
                yield from _chain(inner, seen)
        current = current.__cause__ or current.__context__


def is_certificate_error(error: BaseException) -> bool:
    """True for direct or wrapped certificate verification failures."""
    for current in _chain(error):
        if isinstance(current, ssl.SSLCertVerificationError):
            return True
        if is_certificate_text(str(current)):
            return True
    return False


def certificate_reason(error: BaseException) -> str | None:
    """A fixed reason from OpenSSL's structured verify code, never its text."""
    for current in _chain(error):
        if isinstance(current, ssl.SSLCertVerificationError):
            code = getattr(current, "verify_code", None)
            return _VERIFY_REASONS.get(code) if isinstance(code, int) else None
    return None


def describe_certificate_failure(error: BaseException, contacting: str) -> str:
    """'TLS certificate verification failed while contacting X (reason)'."""
    message = f"TLS certificate verification failed while contacting {contacting}"
    reason = certificate_reason(error)
    return f"{message} ({reason})" if reason else message
