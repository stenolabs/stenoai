"""The local Ollama stays on Steno's own server (src/local_ollama.py).

An OLLAMA_HOST from another Ollama install used to send every local request
(and `ollama serve` itself) elsewhere, and a proxy in the environment caught
127.0.0.1 as well. Each case runs in a fresh interpreter, because the ollama
package reads OLLAMA_HOST when it is imported.
"""

import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]

PROBE = r"""
import json, os, sys
sys.path.insert(0, sys.argv[1])
from src import local_ollama  # noqa: F401  (configure() runs on import)
out = {"OLLAMA_HOST": os.environ.get("OLLAMA_HOST"), "HTTP_PROXY": os.environ.get("HTTP_PROXY"),
       "NO_PROXY": os.environ.get("NO_PROXY"), "no_proxy": os.environ.get("no_proxy")}
try:
    import httpx
    import ollama
    out["default_base"] = str(ollama._client._client.base_url)
    out["local_base"] = str(ollama.Client()._client.base_url)
    remote = ollama.Client(host="http://192.0.2.10:11434")
    out["remote_base"] = str(remote._client.base_url)
    client = ollama.Client()._client
    local_transport = client._transport_for_url(httpx.URL("http://127.0.0.1:11434/api/tags"))
    out["local_proxied"] = local_transport is not client._transport
    remote_transport = remote._client._transport_for_url(httpx.URL("http://192.0.2.10:11434/api/tags"))
    out["remote_proxied"] = remote_transport is not remote._client._transport
    corp_transport = remote._client._transport_for_url(httpx.URL("http://ollama.corp.example:11434/api/tags"))
    out["corp_proxied"] = corp_transport is not remote._client._transport
except ImportError:
    out["no_ollama"] = True
print(json.dumps(out))
"""


def probe(env_extra):
    env = {k: v for k, v in os.environ.items()
           if k.upper() not in {"OLLAMA_HOST", "NO_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
                                 "REQUEST_METHOD"}}
    env.update(env_extra)
    done = subprocess.run([sys.executable, "-c", PROBE, str(REPO)], env=env,
                          capture_output=True, text=True, check=True, timeout=60)
    return json.loads(done.stdout.strip().splitlines()[-1])


class LocalOllamaTests(unittest.TestCase):
    def test_a_foreign_ollama_host_does_not_move_the_local_server(self):
        out = probe({"OLLAMA_HOST": "0.0.0.0:9999"})
        self.assertEqual(out["OLLAMA_HOST"], "127.0.0.1:11434")
        if out.get("no_ollama"):
            self.skipTest("ollama package not installed")
        self.assertEqual(out["default_base"], "http://127.0.0.1:11434")
        self.assertEqual(out["local_base"], "http://127.0.0.1:11434")
        self.assertEqual(out["remote_base"], "http://192.0.2.10:11434")

    def test_a_proxy_is_bypassed_for_the_local_server_only(self):
        out = probe({"HTTP_PROXY": "http://proxy.invalid:3128", "NO_PROXY": "corp.example"})
        self.assertEqual(out["NO_PROXY"].split(",")[0], "corp.example")
        for host in ("127.0.0.1", "localhost", "::1"):
            self.assertIn(host, out["NO_PROXY"].split(","))
        if out.get("no_ollama"):
            self.skipTest("ollama package not installed")
        self.assertFalse(out["local_proxied"])
        self.assertTrue(out["remote_proxied"])

    def test_every_proxy_variable_gets_the_local_bypass(self):
        cases = [
            {"HTTPS_PROXY": "http://proxy.invalid:3128"},
            {"ALL_PROXY": "http://proxy.invalid:3128"},
            {"HTTPS_PROXY": "http://proxy.invalid:3128", "ALL_PROXY": "http://proxy.invalid:3128"},
        ]
        for env in cases:
            with self.subTest(env=sorted(env)):
                out = probe(env)
                for host in ("127.0.0.1", "localhost", "::1"):
                    self.assertIn(host, out["NO_PROXY"].split(","))
                if out.get("no_ollama"):
                    continue
                self.assertFalse(out["local_proxied"])
                # The probe asks over http://, which only ALL_PROXY covers.
                self.assertEqual(out["remote_proxied"], "ALL_PROXY" in env)

    def test_no_proxy_star_is_left_alone(self):
        out = probe({"HTTP_PROXY": "http://proxy.invalid:3128", "NO_PROXY": "*"})
        self.assertEqual(out["NO_PROXY"], "*")
        # On Windows no_proxy is the same variable.
        self.assertIn(out["no_proxy"], (None, "*"))

    def test_the_uppercase_list_is_not_hidden_by_a_new_lowercase_one(self):
        # urllib and HTTPX read no_proxy before NO_PROXY: a new no_proxy with
        # only the loopback names would drop corp.example.
        out = probe({"HTTP_PROXY": "http://proxy.invalid:3128", "NO_PROXY": "corp.example"})
        self.assertIn("corp.example", out["NO_PROXY"].split(","))
        if sys.platform != "win32":
            self.assertIsNone(out["no_proxy"])
        if out.get("no_ollama"):
            self.skipTest("ollama package not installed")
        self.assertFalse(out["corp_proxied"])

    @unittest.skipIf(sys.platform == "win32", "one variable on Windows")
    def test_each_spelling_keeps_its_own_list(self):
        out = probe({"HTTP_PROXY": "http://proxy.invalid:3128",
                     "no_proxy": "corp.example", "NO_PROXY": "other.example"})
        self.assertEqual(out["no_proxy"].split(",")[0], "corp.example")
        self.assertEqual(out["NO_PROXY"].split(",")[0], "other.example")
        for host in ("127.0.0.1", "localhost", "::1"):
            self.assertIn(host, out["no_proxy"].split(","))
            self.assertIn(host, out["NO_PROXY"].split(","))

    @unittest.skipIf(sys.platform == "win32", "one variable on Windows")
    def test_an_empty_lowercase_list_gets_the_loopback_names(self):
        # Python drops NO_PROXY when no_proxy is set but empty.
        out = probe({"HTTP_PROXY": "http://proxy.invalid:3128", "no_proxy": ""})
        for host in ("127.0.0.1", "localhost", "::1"):
            self.assertIn(host, out["no_proxy"].split(","))
        if out.get("no_ollama"):
            self.skipTest("ollama package not installed")
        self.assertFalse(out["local_proxied"])

    def test_without_an_environment_proxy_nothing_is_written(self):
        # A NO_PROXY of our own would make urllib skip the system proxy
        # settings on macOS and Windows.
        out = probe({})
        self.assertIsNone(out["NO_PROXY"])
        self.assertIsNone(out["no_proxy"])

    def test_the_cli_configures_it_before_anything_imports_ollama(self):
        source = (REPO / "simple_recorder.py").read_text(encoding="utf-8")
        configure_at = source.index("from src import local_ollama")
        first_import = min(i for i in (source.find("import ollama"), source.find("from src.summarizer"),
                                       source.find("from src.transcriber")) if i >= 0)
        self.assertLess(configure_at, first_import)


if __name__ == "__main__":
    unittest.main()
