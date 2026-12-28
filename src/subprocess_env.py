"""Environment for helper processes the backend starts.

Electron injects these credentials into one backend job: the cloud ASR key
and endpoint, the cloud summariser key and the org adapter JWT. No helper the
backend starts (ffmpeg, ps, PowerShell, ollama serve) needs any of them, and
ollama serve may outlive the job.
"""
import os
from typing import Optional

BACKEND_CREDENTIAL_ENV_NAMES = frozenset({
    "STENOAI_OAI_API_KEY",
    "STENOAI_OAI_API_ORIGIN",
    "STENOAI_OAI_API_URL",
    "STENOAI_CLOUD_API_KEY",
    "STENOAI_CLOUD_API_KEY_PROVIDER",
    "STENOAI_CLOUD_API_KEY_URL",
    "STENOAI_ADAPTER_TOKEN",
})


def credential_free_env(extra_env: Optional[dict[str, str]] = None) -> dict[str, str]:
    """os.environ plus extra_env, without the backend's credentials.

    Names compare case-insensitively, as Windows treats them.
    """
    combined = {**os.environ, **(extra_env or {})}
    return {
        name: value
        for name, value in combined.items()
        if name.upper() not in BACKEND_CREDENTIAL_ENV_NAMES
    }
