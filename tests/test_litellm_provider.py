"""LiteLLM as a first-class cloud provider.

Covers the config surface (valid provider, default model, existing 'custom'
configs untouched), gateway URL normalisation and its http(s)-only rule, the
OpenAI client wiring (normalised /v1 base, optional virtual key), model listing
(parse + failures), the tiny-completion connection test, the CLI commands that
wrap them, and the chat agent's adapter choice. No network: listing takes an
injectable ``urlopen`` and the completion an injectable client factory.
"""

import http.server
import io
import json
import os
import tempfile
import threading
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from click.testing import CliRunner

import simple_recorder
from src import ai_errors, chat_agent
from src.cloud_providers import (
    LITELLM_DEFAULT_MODEL,
    LITELLM_NO_KEY,
    check_gateway_completion,
    classify_cloud_error,
    is_http_url,
    key_required,
    list_gateway_models,
    normalize_gateway_url,
    openai_client_kwargs,
    parse_models_payload,
)
from src.config import Config


def _config(tmp_dir, contents=None):
    path = Path(tmp_dir) / "config.json"
    path.write_text(json.dumps(contents or {}))
    return Config(config_path=path), path


def _env_without_key():
    return {k: v for k, v in os.environ.items() if k != "STENOAI_CLOUD_API_KEY"}


class LiteLlmConfigTests(unittest.TestCase):
    def test_litellm_is_a_valid_cloud_provider_with_its_own_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, path = _config(tmp)
            self.assertTrue(config.set_cloud_provider("litellm"))
            self.assertEqual(config.get_cloud_provider(), "litellm")
            self.assertEqual(config.get_cloud_model(), LITELLM_DEFAULT_MODEL)
            self.assertEqual(json.loads(path.read_text())["cloud_provider"], "litellm")

    def test_config_default_matches_the_provider_module(self):
        self.assertEqual(Config.CLOUD_MODEL_DEFAULTS["litellm"], LITELLM_DEFAULT_MODEL)

    def test_existing_custom_endpoint_is_left_as_custom(self):
        stored = {
            "ai_provider": "cloud",
            "cloud_provider": "custom",
            "cloud_api_url": "http://litellm.internal:4000/v1",
            "cloud_models": {"custom": "team-gpt"},
        }
        with tempfile.TemporaryDirectory() as tmp:
            config, path = _config(tmp, stored)
            self.assertEqual(config.get_cloud_provider(), "custom")
            self.assertEqual(config.get_cloud_api_url(), "http://litellm.internal:4000/v1")
            self.assertEqual(config.get_cloud_model(), "team-gpt")
            self.assertEqual(json.loads(path.read_text()).get("cloud_provider"), "custom")
        # The custom client is built exactly as before (no /v1 rewriting).
        self.assertEqual(
            openai_client_kwargs("custom", "k", "http://gw:4000/openai"),
            {"api_key": "k", "base_url": "http://gw:4000/openai"},
        )

    def test_model_is_remembered_per_provider(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, _ = _config(tmp)
            config.set_cloud_provider("litellm")
            config.set_cloud_model("claude-team")
            config.set_cloud_provider("custom")
            self.assertEqual(config.get_cloud_model(), "gpt-4o-mini")
            config.set_cloud_provider("litellm")
            self.assertEqual(config.get_cloud_model(), "claude-team")


class GatewayUrlTests(unittest.TestCase):
    def test_normalises_to_the_v1_base(self):
        cases = {
            "https://litellm.example.com": "https://litellm.example.com/v1",
            "https://litellm.example.com/": "https://litellm.example.com/v1",
            "https://litellm.example.com/v1": "https://litellm.example.com/v1",
            "https://litellm.example.com/v1/": "https://litellm.example.com/v1",
            "  HTTPS://litellm.example.com/v1/chat/completions ": "https://litellm.example.com/v1",
            "http://localhost:4000": "http://localhost:4000/v1",
            "http://10.0.0.5:4000/models": "http://10.0.0.5:4000/v1",
            "https://gw.example.com/litellm": "https://gw.example.com/litellm/v1",
            # The spelling the app's URL parser produces.
            "https://LiteLLM.Example.com:443/v1": "https://litellm.example.com/v1",
            "http://localhost:80": "http://localhost/v1",
            "http://[::1]:4000": "http://[::1]:4000/v1",
            "http://gpu-box:4000": "http://gpu-box:4000/v1",
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(normalize_gateway_url(raw), expected)
                # Idempotent: a stored URL normalises to itself.
                self.assertEqual(normalize_gateway_url(expected), expected)

    def test_rejects_anything_but_plain_http_urls(self):
        for raw in (
            "",
            "   ",
            "litellm.example.com",
            "ftp://litellm.example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://user:sk-secret@litellm.example.com",
            "https://litellm.example.com/v1?x=1",
            "https://litellm.example.com/#frag",
            "https://",
            "https://@litellm.example.com",
            "https://litellm.example.com?",
            "https://litellm.example.com#",
            "https://litellm.example.com:port",
            "http://litellm.example.com",
            "http://8.8.8.8:4000",
        ):
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    normalize_gateway_url(raw)

    def test_is_http_url(self):
        self.assertTrue(is_http_url("https://x.example/v1"))
        self.assertTrue(is_http_url("http://localhost:4000"))
        self.assertFalse(is_http_url("ftp://x.example"))
        self.assertFalse(is_http_url("x.example"))
        self.assertFalse(is_http_url(""))


class LiteLlmClientTests(unittest.TestCase):
    def test_client_kwargs_use_the_normalised_base_and_key(self):
        self.assertEqual(
            openai_client_kwargs("litellm", "sk-virtual", "https://gw.example.com"),
            {"api_key": "sk-virtual", "base_url": "https://gw.example.com/v1", "http_client": mock.ANY},
        )

    def test_no_key_gateway_gets_a_placeholder_bearer(self):
        kwargs = openai_client_kwargs("litellm", "", "http://localhost:4000/v1")
        self.assertEqual(kwargs["api_key"], LITELLM_NO_KEY)
        self.assertFalse(key_required("litellm"))
        for provider in ("openai", "anthropic", "bedrock", "custom", "openrouter"):
            self.assertTrue(key_required(provider))

    def test_summarizer_builds_a_litellm_client_without_a_key(self):
        from src.summarizer import OllamaSummarizer
        with tempfile.TemporaryDirectory() as tmp:
            config, _ = _config(tmp, {
                "ai_provider": "cloud",
                "cloud_provider": "litellm",
                "litellm_api_url": "https://gw.example.com",
                "cloud_models": {"litellm": "team-claude"},
            })
            with mock.patch.dict(os.environ, _env_without_key(), clear=True), \
                    mock.patch("openai.OpenAI") as fake_openai:
                s = OllamaSummarizer(config=config)
            self.assertEqual(s.cloud_provider, "litellm")
            self.assertEqual(s.model_name, "team-claude")
            fake_openai.assert_called_once_with(
                api_key=LITELLM_NO_KEY, base_url="https://gw.example.com/v1", http_client=mock.ANY,
            )
            self.assertFalse(fake_openai.call_args.kwargs["http_client"].follow_redirects)

    def test_summarizer_refuses_a_request_meant_for_another_service(self):
        # The service was changed while a request (a chat waiting for an
        # approval) was under way: its key is not used, and its content does
        # not go to a gateway that would take it without one.
        from src.summarizer import OllamaSummarizer
        with tempfile.TemporaryDirectory() as tmp:
            config, _ = _config(tmp, {
                "ai_provider": "cloud", "cloud_provider": "litellm", "litellm_api_url": "https://gw.example.com/v1",
            })
            for *bound, key in (("openai", "", "sk-1"), ("litellm", "https://old.example.com/v1", "sk-1"),
                                ("litellm", "https://old.example.com/v1", "")):
                env = {**_env_without_key(), "STENOAI_CLOUD_API_KEY": key,
                       "STENOAI_CLOUD_API_KEY_PROVIDER": bound[0], "STENOAI_CLOUD_API_KEY_URL": bound[1]}
                with self.subTest(bound=bound, key=key), mock.patch.dict(os.environ, env, clear=True), \
                        mock.patch("openai.OpenAI") as fake_openai:
                    with self.assertRaisesRegex(ValueError, "service was changed"):
                        OllamaSummarizer(config=config)
                    fake_openai.assert_not_called()

    def test_a_chat_asked_of_another_provider_is_refused(self):
        # Asked of a local model or another Ollama server; since then a cloud
        # service (which may need no key) or a different server was chosen.
        from src.chat_query import require_same_provider
        cloud = {"ai_provider": "cloud", "cloud_provider": "litellm", "litellm_api_url": "https://gw.example.com/v1"}
        remote = {"ai_provider": "remote", "remote_ollama_url": "http://10.0.0.2:11434"}
        cases = (
            (cloud, "local", "", True), (cloud, "remote", "http://10.0.0.2:11434", True), (cloud, "cloud", "", False),
            (remote, "local", "", True), (remote, "remote", "http://10.0.0.9:11434", True),
            (remote, "remote", "http://10.0.0.2:11434", False), ({}, "from-a-later-version", "", False),
        )
        for settings, asked, url, refused in cases:
            with self.subTest(settings=settings, asked=asked, url=url), tempfile.TemporaryDirectory() as tmp:
                config, _ = _config(tmp, settings)
                env = {**_env_without_key(), "STENOAI_CHAT_AI_PROVIDER": asked, "STENOAI_CHAT_REMOTE_URL": url}
                with mock.patch.dict(os.environ, env, clear=True):
                    if refused:
                        with self.assertRaisesRegex(ValueError, "provider was changed"):
                            require_same_provider(config)
                    else:
                        require_same_provider(config)

    def test_a_model_is_stored_for_the_service_it_was_chosen_for(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, _ = _config(tmp, {"cloud_provider": "openai", "cloud_models": {"openai": "gpt-5-mini"}, "cloud_model": "gpt-5-mini"})
            selected = config.get_cloud_model()
            self.assertTrue(config.set_cloud_model("team-claude", "litellm"))
            self.assertEqual(config.get_cloud_model(), selected)
            self.assertEqual(config._config["cloud_model"], selected)
            config.set_cloud_provider("litellm")
            self.assertEqual(config.get_cloud_model(), "team-claude")

    def test_plain_http_only_connects_to_private_addresses(self):
        # The name looks private; where it resolves decides.
        import socket
        answer = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 4000))]
        with mock.patch("socket.getaddrinfo", return_value=answer), \
                mock.patch("socket.create_connection") as connect, \
                mock.patch("socket.socket.connect") as raw_connect:
            listed = list_gateway_models("http://gpu-box:4000", "sk-v")
            tested = check_gateway_completion("http://gpu-box:4000", "sk-v", "m")
        self.assertFalse(listed["success"])
        self.assertIn("outside", listed["error"])
        self.assertFalse(tested["success"])
        connect.assert_not_called()
        raw_connect.assert_not_called()

    def test_a_name_on_plain_http_reaches_its_private_address(self):
        import http.server
        import socket
        import threading
        seen = []

        class Gateway(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                seen.append(self.headers["Host"])
                body = json.dumps({"id": "1", "object": "chat.completion", "created": 1, "model": "m", "choices": [
                    {"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "OK"}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Gateway)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        port = server.server_port
        # Nothing listens on the first address (the server is IPv4 only).
        answer = [(socket.AF_UNSPEC, socket.SOCK_STREAM, 6, "", (a, port)) for a in ("::1", "127.0.0.1")]
        real = socket.getaddrinfo
        lookup = lambda host, *a, **k: answer if host == "gpu-box" else real(host, *a, **k)  # noqa: E731
        with mock.patch("socket.getaddrinfo", side_effect=lookup):
            out = check_gateway_completion(f"http://gpu-box:{port}", "sk-v", "m")
        self.assertEqual(out, {"success": True, "model": "m"})
        self.assertEqual(seen, [f"gpu-box:{port}"])

    def test_a_silent_address_gives_way_to_the_next_one(self):
        import socket

        from src.cloud_providers import NEXT_ADDRESS_AFTER_S, _private_http_client
        client = _private_http_client()
        self.addCleanup(client.close)
        base = next(c for c in type(client._transport).__mro__ if c.__name__ == "HTTPTransport")
        timeout_error = __import__(base.__module__.split(".")[0]).ConnectTimeout
        tried = []

        def silent(transport, request):
            tried.append((request.url.host, request.extensions["timeout"]["connect"]))
            raise timeout_error("silent", request=request)

        answer = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (a, 4000)) for a in ("10.0.0.1", "10.0.0.2")]
        with mock.patch("socket.getaddrinfo", return_value=answer), \
                mock.patch.object(base, "handle_request", autospec=True, side_effect=silent), \
                self.assertRaises(timeout_error):
            client.get("http://gpu-box:4000/v1", timeout=60)
        self.assertEqual(tried, [("10.0.0.1", NEXT_ADDRESS_AFTER_S), ("10.0.0.2", 60)])

    def test_custom_and_litellm_keep_their_own_address(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, _ = _config(tmp, {"cloud_provider": "custom", "cloud_api_url": "http://vllm:8000"})
            config.set_cloud_provider("litellm")
            self.assertEqual(config.get_cloud_api_url(), "")
            config.set_cloud_api_url("https://gw.example.com/v1")
            config.set_cloud_provider("custom")
            self.assertEqual(config.get_cloud_api_url(), "http://vllm:8000")

    def test_summarizer_still_requires_a_key_for_custom(self):
        from src.summarizer import OllamaSummarizer
        with tempfile.TemporaryDirectory() as tmp:
            config, _ = _config(tmp, {
                "ai_provider": "cloud", "cloud_provider": "custom", "cloud_api_url": "https://gw.example.com/v1",
            })
            with mock.patch.dict(os.environ, _env_without_key(), clear=True):
                with self.assertRaises(ValueError):
                    OllamaSummarizer(config=config)

    def test_chat_uses_the_openai_tool_calling_adapter(self):
        s = SimpleNamespace(ai_provider="cloud", cloud_provider="litellm")
        self.assertIs(chat_agent.provider_step(s), chat_agent._openai_step)


class _Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _urlopen(outcome):
    calls = []

    def urlopen(req, timeout=None):
        calls.append(req)
        if isinstance(outcome, Exception):
            raise outcome
        body = outcome if isinstance(outcome, bytes) else json.dumps(outcome).encode("utf-8")
        return _Resp(body)

    urlopen.calls = calls
    return urlopen


class ModelListingTests(unittest.TestCase):
    def test_parse_keeps_order_drops_wildcards_duplicates_and_junk(self):
        payload = {"object": "list", "data": [
            {"id": "gpt-4o-mini", "object": "model"},
            {"id": "claude-sonnet"},
            {"id": "anthropic/*"},
            {"id": "gpt-4o-mini"},
            {"id": "  "},
            {"id": 42},
            "nonsense",
            {"no_id": True},
        ]}
        self.assertEqual(parse_models_payload(payload), ["gpt-4o-mini", "claude-sonnet"])
        self.assertEqual(parse_models_payload({}), [])
        self.assertEqual(parse_models_payload({"data": "x"}), [])
        self.assertEqual(parse_models_payload(None), [])

    def test_lists_models_from_the_gateway_only(self):
        urlopen = _urlopen({"data": [{"id": "team-gpt"}, {"id": "team-claude"}]})
        out = list_gateway_models("https://gw.example.com", "sk-virtual", urlopen=urlopen)
        self.assertEqual(out, {"success": True, "models": ["team-gpt", "team-claude"]})
        self.assertEqual(len(urlopen.calls), 1)
        req = urlopen.calls[0]
        self.assertEqual(req.full_url, "https://gw.example.com/v1/models")
        self.assertEqual(req.get_header("Authorization"), "Bearer sk-virtual")

    def test_a_long_error_leaves_no_part_of_the_key(self):
        body = io.BytesIO(b"x" * 290 + b"sk-secret-virtual-key")
        err = urllib.error.HTTPError("https://gw.example.com/v1/models", 500, "Error", {}, body)
        out = list_gateway_models("https://gw.example.com", "sk-secret-virtual-key", urlopen=_urlopen(err))
        self.assertNotIn("sk-secret", out["error"])

    def test_no_key_sends_no_authorization_header(self):
        urlopen = _urlopen({"data": [{"id": "m"}]})
        list_gateway_models("http://localhost:4000/v1", "", urlopen=urlopen)
        self.assertIsNone(urlopen.calls[0].get_header("Authorization"))

    def test_rejected_key_is_invalid_key(self):
        err = urllib.error.HTTPError(
            "https://gw.example.com/v1/models", 401, "Unauthorized", {},
            io.BytesIO(b'{"error":{"message":"Authentication Error, Invalid proxy server token passed"}}'),
        )
        out = list_gateway_models("https://gw.example.com", "sk-bad", urlopen=_urlopen(err))
        self.assertFalse(out["success"])
        self.assertEqual(out["error_code"], "invalid_key")
        self.assertIn("401", out["error"])

    def test_a_key_repeated_by_the_gateway_is_left_out_of_the_message(self):
        err = urllib.error.HTTPError(
            "https://gw.example.com/v1/models", 401, "Unauthorized", {}, io.BytesIO(b"bad token sk-secret-1"))
        out = list_gateway_models("https://gw.example.com", "sk-secret-1", urlopen=_urlopen(err))
        self.assertNotIn("sk-secret-1", out["error"])

    def test_a_redirect_is_not_followed(self):
        hits = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path)
                self.send_response(302)
                self.send_header("Location", "/elsewhere")
                self.end_headers()

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            out = list_gateway_models(f"http://127.0.0.1:{server.server_port}", "sk-v")
        finally:
            server.shutdown()
            server.server_close()
        self.assertFalse(out["success"])
        self.assertEqual(hits, ["/v1/models"])

    def test_unreachable_gateway_is_network(self):
        out = list_gateway_models(
            "https://gw.example.com", "", urlopen=_urlopen(urllib.error.URLError("[Errno 61] Connection refused")),
        )
        self.assertFalse(out["success"])
        self.assertEqual(out["error_code"], "network")

    def test_non_json_answer_is_a_failure(self):
        out = list_gateway_models("https://gw.example.com", "", urlopen=_urlopen(b"<html>login</html>"))
        self.assertFalse(out["success"])
        self.assertEqual(out["error_code"], "unknown")

    def test_bad_url_never_makes_a_request(self):
        urlopen = _urlopen({"data": []})
        out = list_gateway_models("file:///etc/passwd", "", urlopen=urlopen)
        self.assertFalse(out["success"])
        self.assertEqual(out["error_code"], "invalid_url")
        self.assertEqual(urlopen.calls, [])


class CompletionCheckTests(unittest.TestCase):
    def _factory(self, error=None, choices=("OK",)):
        made = {}

        def factory(**kwargs):
            made["kwargs"] = kwargs

            def create(**body):
                made["body"] = body
                if error:
                    raise error
                return SimpleNamespace(choices=list(choices))

            return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))

        return factory, made

    def test_tiny_completion_through_the_openai_client(self):
        factory, made = self._factory()
        out = check_gateway_completion("https://gw.example.com", "sk-v", "team-gpt", client_factory=factory)
        self.assertEqual(out, {"success": True, "model": "team-gpt"})
        self.assertEqual(made["kwargs"], {
            "api_key": "sk-v", "base_url": "https://gw.example.com/v1", "http_client": mock.ANY,
            "timeout": 60.0, "max_retries": 0,
        })
        self.assertEqual(made["body"]["model"], "team-gpt")
        # Reasoning models refuse max_tokens.
        self.assertNotIn("max_tokens", made["body"])

    def test_an_answer_without_choices_is_no_connection(self):
        factory, _ = self._factory(choices=())
        self.assertFalse(check_gateway_completion("https://gw.example.com", "", "m", client_factory=factory)["success"])

    def test_the_key_is_left_out_of_an_error(self):
        factory, _ = self._factory(RuntimeError("no access with sk-secret-1"))
        out = check_gateway_completion("https://gw.example.com", "sk-secret-1", "m", client_factory=factory)
        self.assertEqual(out["error"], "no access with [key]")

    def test_failure_is_classified(self):
        factory, _ = self._factory(RuntimeError("Error code: 401 - Authentication Error"))
        out = check_gateway_completion("https://gw.example.com", "sk-bad", "m", client_factory=factory)
        self.assertFalse(out["success"])
        self.assertEqual(out["error_code"], "invalid_key")

    def test_no_model_is_refused_before_any_request(self):
        factory, made = self._factory()
        out = check_gateway_completion("https://gw.example.com", "", "  ", client_factory=factory)
        self.assertFalse(out["success"])
        self.assertEqual(made, {})

    def test_budget_exceeded_reads_as_no_credit(self):
        self.assertEqual(
            classify_cloud_error("Error code: 400 - Budget has been exceeded! Current cost: 10.1"), "no_credit",
        )
        exc = SimpleNamespace(body={"error": {"type": "budget_exceeded"}})
        self.assertEqual(ai_errors._classify_one(exc), ai_errors.QUOTA)


class CliTests(unittest.TestCase):
    def _run(self, config, *args, env=None):
        runner = CliRunner()
        with mock.patch("src.config.get_config", return_value=config):
            if env is not None:
                with mock.patch.dict(os.environ, env, clear=True):
                    result = runner.invoke(simple_recorder.cli, list(args))
            else:
                result = runner.invoke(simple_recorder.cli, list(args))
        self.assertEqual(result.exit_code, 0, result.output)
        return json.loads(result.output.strip().splitlines()[-1])

    def test_set_cloud_api_url_normalises_for_litellm_and_refuses_non_http(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, path = _config(tmp, {"cloud_provider": "litellm"})
            out = self._run(config, "set-cloud-api-url", "https://gw.example.com/")
            self.assertTrue(out["success"])
            self.assertEqual(json.loads(path.read_text())["litellm_api_url"], "https://gw.example.com/v1")
            out = self._run(config, "set-cloud-api-url", "ftp://gw.example.com")
            self.assertFalse(out["success"])
            self.assertEqual(json.loads(path.read_text())["litellm_api_url"], "https://gw.example.com/v1")

    def test_set_cloud_api_url_writes_the_named_service_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, path = _config(tmp, {"cloud_provider": "openai", "cloud_api_url": "http://vllm:8000/v1"})
            out = self._run(config, "set-cloud-api-url", "--provider", "litellm", "--", "https://gw.example.com")
            self.assertEqual(out, {"success": True, "cloud_api_url": "https://gw.example.com/v1"})
            saved = json.loads(path.read_text())
            self.assertEqual(saved["litellm_api_url"], "https://gw.example.com/v1")
            self.assertEqual(saved["cloud_api_url"], "http://vllm:8000/v1")

    def test_set_cloud_api_url_refuses_plain_http_to_a_public_gateway(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, path = _config(tmp, {"cloud_provider": "litellm"})
            out = self._run(config, "set-cloud-api-url", "http://gw.example.com")
            self.assertFalse(out["success"])
            self.assertEqual(out["error_code"], "insecure_url")
            self.assertEqual(config.get_cloud_api_url(), "")

    def test_no_gateway_request_for_a_key_of_another_service(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, _ = _config(tmp, {"cloud_provider": "litellm", "litellm_api_url": "https://gw.example.com/v1"})
            env = {**_env_without_key(), "STENOAI_CLOUD_API_KEY": "sk-1",
                   "STENOAI_CLOUD_API_KEY_PROVIDER": "openai", "STENOAI_CLOUD_API_KEY_URL": ""}
            with mock.patch("src.cloud_providers.list_gateway_models") as listed, \
                    mock.patch("src.cloud_providers.check_gateway_completion") as completion:
                self.assertFalse(self._run(config, "list-cloud-models", env=env)["success"])
                self.assertFalse(self._run(config, "test-cloud-api", env=env)["success"])
            listed.assert_not_called()
            completion.assert_not_called()

    def test_set_cloud_api_url_leaves_custom_urls_as_typed(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, path = _config(tmp, {"cloud_provider": "custom"})
            self.assertTrue(self._run(config, "set-cloud-api-url", "http://gw:4000/openai")["success"])
            self.assertEqual(json.loads(path.read_text())["cloud_api_url"], "http://gw:4000/openai")

    def test_list_cloud_models_only_for_litellm(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, _ = _config(tmp, {"cloud_provider": "openai"})
            self.assertFalse(self._run(config, "list-cloud-models")["success"])

    def test_list_cloud_models_calls_the_configured_gateway(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, _ = _config(tmp, {"cloud_provider": "litellm", "litellm_api_url": "https://gw.example.com/v1"})
            env = {**_env_without_key(), "STENOAI_CLOUD_API_KEY": "sk-v"}
            with mock.patch("src.cloud_providers.list_gateway_models",
                            return_value={"success": True, "models": ["a"]}) as listed:
                out = self._run(config, "list-cloud-models", env=env)
            self.assertEqual(out, {"success": True, "models": ["a"]})
            listed.assert_called_once_with("https://gw.example.com/v1", "sk-v")

    def test_test_cloud_api_runs_for_litellm_without_a_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            config, _ = _config(tmp, {
                "cloud_provider": "litellm", "litellm_api_url": "https://gw.example.com/v1",
                "cloud_models": {"litellm": "team-gpt"},
            })
            with mock.patch("src.cloud_providers.check_gateway_completion",
                            return_value={"success": True, "model": "team-gpt"}) as completion:
                out = self._run(config, "test-cloud-api", env=_env_without_key())
            completion.assert_called_once_with("https://gw.example.com/v1", "", "team-gpt")
            self.assertEqual(out, {"success": True, "model": "team-gpt"})


if __name__ == "__main__":
    unittest.main()
