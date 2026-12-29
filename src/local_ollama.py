"""Keep the local Ollama on Steno's own server at 127.0.0.1:11434.

Local mode talks to the `ollama serve` that Steno starts and probes on
127.0.0.1:11434 (ollama_manager, main.js). The ollama package reads
OLLAMA_HOST for every client built without a host, its module-level
functions (`ollama.list()`, `ollama.pull()`) included, and `ollama serve`
binds to it, so a value left in the environment by another Ollama install
sent local requests elsewhere and moved the server off the address Steno
checks. HTTPX also routes 127.0.0.1 through HTTP(S)_PROXY / ALL_PROXY unless
NO_PROXY names it, and a proxy cannot reach a server on this machine.

configure() runs at CLI startup, before anything imports ollama. It pins
OLLAMA_HOST to the local server and, when a proxy is set in the
environment, adds the loopback names to each NO_PROXY spelling that is set
(no_proxy and NO_PROXY can differ on POSIX, and readers disagree on which
wins: Python takes no_proxy, Go's ollama serve NO_PROXY). A spelling that is
not set stays unset, unless neither is, then NO_PROXY is written. A list
with "*" is left alone. Without an environment proxy nothing is written: a
NO_PROXY of its own would make urllib skip the system proxy settings on
macOS and Windows, and copying those into the environment would drop their
bypass list. A system proxy alone therefore still catches 127.0.0.1 in HTTPX,
as before (known limit). A remote Ollama is unaffected: its client always gets the configured URL as an
explicit host, and a remote host is not added.
"""

from __future__ import annotations

import os
import urllib.request

LOCAL_OLLAMA_HOST = "127.0.0.1:11434"
_LOOPBACK = ("127.0.0.1", "localhost", "::1")


def _with_loopback(value: str) -> str:
    entries = [e.strip() for e in value.split(",") if e.strip()]
    if "*" in entries:
        return value
    missing = [host for host in _LOOPBACK if host not in entries]
    return ",".join(entries + missing) if missing else value


def configure() -> None:
    os.environ["OLLAMA_HOST"] = LOCAL_OLLAMA_HOST
    if not any(urllib.request.getproxies_environment().get(s) for s in ("http", "https", "all")):
        return
    # Each spelling that is set, an empty one included: Python drops
    # NO_PROXY when no_proxy is set but empty. On Windows both names are the
    # same variable.
    present = [name for name in ("no_proxy", "NO_PROXY") if name in os.environ]
    for name in present or ["NO_PROXY"]:
        os.environ[name] = _with_loopback(os.environ.get(name, ""))


configure()
