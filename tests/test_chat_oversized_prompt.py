"""Chat must not lose its instructions when a note is too dense for num_ctx.

The chat budget assumes 3.5 characters per token. A Chinese or Japanese note
packs about one token into each character, so the prompt can be twice num_ctx,
and Ollama then keeps 4 tokens from the front and the rest from the end: the
instructions and the start of the note are gone. These send real requests to a
small server that counts one token per character and behaves like Ollama 0.31.1
(it rejects an oversized prompt sent with ``truncate: false`` and cuts it
otherwise).
"""

import base64
import io
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import ollama

from src import chat_agent, chat_query
from src import summarizer as summarizer_mod
from src.ai_errors import ContextTooLargeError
from src.summarizer import OllamaSummarizer

NUM_CTX = 8192
TOO_LONG = json.dumps({"error": {
    "code": 400, "type": "exceed_context_size_error",
    "message": "request (9999 tokens) exceeds the available context size (8192 tokens), try increasing it",
}})
INSTRUCTIONS = "You are a helpful assistant."


class FakeOllama(ThreadingHTTPServer):
    def __init__(self, num_ctx=NUM_CTX):
        self.requests = []
        self.read = []  # what the "model" saw of each prompt
        self.cut = 0
        self.num_ctx = num_ctx
        super().__init__(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.serve_forever, daemon=True).start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server_address[1]}"


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(body)
        prompt = "\n".join(str(m.get("content") or "") for m in body["messages"])
        if len(prompt) > self.server.num_ctx:
            if body.get("truncate") is False:
                self._send(400, json.dumps({"error": TOO_LONG}))
                return
            self.server.cut += 1
            keep = self.server.num_ctx - (self.server.num_ctx - 4) // 2
            prompt = prompt[:4] + prompt[-(keep - 4):]
        self.server.read.append(prompt)
        lines = [{"model": "m", "done": False, "message": {"role": "assistant", "content": "Ant"}},
                 {"model": "m", "done": True, "done_reason": "stop", "prompt_eval_count": len(prompt),
                  "message": {"role": "assistant", "content": "wort"}}]
        self._send(200, "".join(json.dumps(line) + "\n" for line in lines))

    def _send(self, status, text):
        data = text.encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def _dense_transcript():
    return "".join(f"[00:{i % 60:02}] 話者1: 第{i:04}項の予算を確認しました。" for i in range(3000))


class _Base(unittest.TestCase):
    def setUp(self):
        self.config = mock.Mock()
        self.config.get_ai_provider.return_value = "remote"
        self.config.get_model.return_value = "m"
        self.config.get_language.return_value = "auto"
        patcher = mock.patch.object(summarizer_mod, "resolve_num_ctx", return_value=NUM_CTX)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _summarizer(self, **server_options):
        server = FakeOllama(**server_options)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        s = OllamaSummarizer.__new__(OllamaSummarizer)
        s.ai_provider = "remote"
        s.cloud_provider = None
        s.model_name = "m"
        s.remote_url = server.url
        s._ollama_options = lambda: {"num_ctx": NUM_CTX}
        return s, server


class ChatQueryOversizedTests(_Base):
    def _run(self, s, request):
        raw = io.BytesIO(json.dumps(request).encode())
        output = io.StringIO()
        with mock.patch("sys.stdin", mock.Mock(buffer=raw)), mock.patch("sys.stdout", output), \
                mock.patch("src.config.get_config", return_value=self.config), \
                mock.patch("src.summarizer.OllamaSummarizer", return_value=s):
            try:
                chat_query.run_chat_query(mock.Mock(), mock.Mock())
            except SystemExit:
                pass
        return output.getvalue().splitlines()

    def test_a_dense_note_is_shortened_instead_of_losing_the_instructions(self):
        s, server = self._summarizer()
        lines = self._run(s, {"scope": "live", "question": "決定事項は?", "transcript": _dense_transcript()})
        self.assertEqual(lines[-1], "CHAT_STREAM_COMPLETE")
        answer = "".join(base64.b64decode(line.split(":", 1)[1]).decode()
                         for line in lines if line.startswith("CHAT_CHUNK:"))
        self.assertEqual(answer, "Antwort")
        self.assertEqual(server.cut, 0)
        # Too long in full and at half the context room; a quarter fits.
        self.assertEqual(len(server.requests), len(chat_query.FIT_SCALES))
        self.assertTrue(all(r.get("truncate") is False for r in server.requests))
        self.assertEqual(len(server.read), 1)
        self.assertIn(INSTRUCTIONS, server.read[0])
        self.assertIn("決定事項は?", server.read[0])
        # The most recent speech is what stays.
        self.assertIn("第2999項", server.read[0])
        steps = [line for line in lines if line.startswith("CHAT_STEP:")]
        self.assertEqual(len(steps), len(chat_query.FIT_SCALES))

    def test_a_prompt_that_fits_is_sent_once_and_unchanged(self):
        s, server = self._summarizer()
        transcript = "We agreed to ship on Tuesday. " * 100
        lines = self._run(s, {"scope": "live", "question": "When?", "transcript": transcript})
        self.assertEqual(lines[-1], "CHAT_STREAM_COMPLETE")
        self.assertEqual(len(server.requests), 1)
        self.assertIn(transcript.strip(), server.read[0])

    def test_a_rejection_after_the_first_words_is_not_retried(self):
        model = mock.Mock()

        def stream(_prompt, **_options):
            yield "Half an ans"
            raise ollama.ResponseError(TOO_LONG, 400)

        model.stream_chat_prompt.side_effect = stream
        lines = self._run(model, {"scope": "live", "question": "Q", "transcript": _dense_transcript()})
        self.assertEqual(model.stream_chat_prompt.call_count, 1)
        self.assertTrue(lines[-1].startswith("CHAT_STREAM_ERROR:"))
        self.assertTrue(any(line.startswith("CHAT_CHUNK:") for line in lines))

    def test_a_cloud_provider_keeps_its_single_request(self):
        self.config.get_ai_provider.return_value = "cloud"
        model = mock.Mock()
        model.stream_chat_prompt.side_effect = ollama.ResponseError(TOO_LONG, 400)
        lines = self._run(model, {"scope": "live", "question": "Q", "transcript": _dense_transcript()})
        self.assertEqual(model.stream_chat_prompt.call_count, 1)
        self.assertTrue(lines[-1].startswith("CHAT_STREAM_ERROR:"))

    def test_a_prompt_too_long_at_every_size_reports_context_too_long(self):
        s, server = self._summarizer(num_ctx=100)
        lines = self._run(s, {"scope": "live", "question": "Q", "transcript": _dense_transcript()})
        self.assertEqual(lines[-1], "CHAT_STREAM_ERROR:context-too-long")
        self.assertEqual(len(server.requests), len(chat_query.FIT_SCALES))
        self.assertEqual(server.cut, 0)
        self.assertFalse(any(line.startswith("CHAT_CHUNK:") for line in lines))


class LegacyQueryTests(_Base):
    def test_the_older_query_commands_keep_their_request(self):
        # query-streaming and chat-global-streaming have no smaller retry, so
        # they do not ask Ollama to reject an oversized prompt.
        s, server = self._summarizer()
        self.assertEqual("".join(s.query_transcript_streaming("We ship Tuesday.", "When?")), "Antwort")
        self.assertEqual(len(server.requests), 1)
        self.assertNotIn("truncate", server.requests[0])


class ChatAgentOversizedTests(_Base):
    def _run(self, s, turns=()):
        raw = io.BytesIO(json.dumps({"scope": "live", "question": "決定事項は?",
                                     "transcript": _dense_transcript(), "tools": [], "turns": list(turns)}).encode())
        output = io.StringIO()
        with mock.patch("sys.stdin", mock.Mock(buffer=raw)), mock.patch("sys.stdout", output), \
                mock.patch("src.config.get_config", return_value=self.config):
            try:
                chat_agent.run_chat_agent_step(mock.Mock(), mock.Mock(), make_summarizer=lambda: s)
            except SystemExit:
                pass
        return output.getvalue().splitlines()

    def test_a_dense_note_is_shortened_instead_of_losing_the_instructions(self):
        s, server = self._summarizer()
        result = [line for line in self._run(s) if line.startswith("CHAT_AGENT:")]
        self.assertEqual(json.loads(base64.b64decode(result[0].split(":", 1)[1]))["text"], "Antwort")
        self.assertEqual(server.cut, 0)
        self.assertGreater(len(server.requests), 1)
        self.assertEqual(len(server.read), 1)
        self.assertIn(INSTRUCTIONS, server.read[0])

    def test_a_prompt_too_long_at_every_size_reports_context_too_long(self):
        s, server = self._summarizer(num_ctx=100)
        lines = self._run(s)
        self.assertEqual(lines[-1], "CHAT_AGENT_ERROR:context-too-long")
        # One request per size: a context rejection is not retried without `think`.
        self.assertEqual(len(server.requests), len(chat_query.FIT_SCALES))
        self.assertEqual(server.cut, 0)

    def test_a_later_step_sends_no_context_step_on_a_retry(self):
        s, server = self._summarizer()
        turns = [{"type": "assistant", "text": "", "tool_calls": []}]
        lines = self._run(s, turns)
        self.assertFalse(any(line.startswith("CHAT_STEP:") for line in lines))
        self.assertTrue(any(line.startswith("CHAT_AGENT:") for line in lines))
        self.assertGreater(len(server.requests), 1)
        self.assertTrue(all(r.get("think") is False for r in server.requests))
        self.assertEqual(server.cut, 0)


class FitToContextTests(unittest.TestCase):
    def test_only_a_context_rejection_before_any_text_is_retried(self):
        too_long = ollama.ResponseError(TOO_LONG, 400)
        for error, started, retried in ((too_long, False, True), (too_long, True, False),
                                        (RuntimeError("model missing"), False, False)):
            with self.subTest(error=type(error).__name__, started=started):
                scales = []

                def call(scale, error=error):
                    if not scales[1:]:
                        raise error
                    return "ok"

                build = scales.append
                if retried:
                    self.assertEqual(chat_query.fit_to_context(lambda s: build(s) or {"context": "x" * int(100 * s)}, call), "ok")
                    self.assertEqual(scales, list(chat_query.FIT_SCALES[:2]))
                else:
                    with self.assertRaises(type(error)):
                        chat_query.fit_to_context(lambda s: build(s) or {"context": "x" * int(100 * s)}, call, started=lambda: started)
                    self.assertEqual(scales, [1.0])

    def test_no_retry_when_a_smaller_scale_does_not_shorten_the_prompt(self):
        calls = []

        def call(parts):
            calls.append(parts)
            raise ollama.ResponseError(TOO_LONG, 400)

        with self.assertRaises(ContextTooLargeError):
            chat_query.fit_to_context(lambda _s: {"context": "same", "history": ""}, call)
        self.assertEqual(len(calls), 1)

    def test_scales_shrink_the_context_room_not_the_fixed_overhead(self):
        config = mock.Mock()
        config.get_ai_provider.return_value = "local"
        config.get_model.return_value = "m"
        config.get_language.return_value = "auto"
        data = {"scope": "live", "question": "Q" * 3000, "transcript": "x" * 100_000}
        with mock.patch.object(summarizer_mod, "resolve_num_ctx", return_value=8192):
            sizes = [len(chat_query.build_prompt_parts(data, config, mock.Mock(), mock.Mock(),
                                                       budget_scale=scale)["context"])
                     for scale in chat_query.FIT_SCALES]
        self.assertGreater(sizes[-1], 0)
        self.assertAlmostEqual(sizes[1] / sizes[0], 0.5, delta=0.01)
        self.assertAlmostEqual(sizes[2] / sizes[0], 0.25, delta=0.01)

    def test_a_scale_that_changes_nothing_is_skipped_not_the_end(self):
        sizes = {1.0: 100, 0.5: 100, 0.25: 50}
        calls = []

        def call(parts):
            calls.append(len(parts["context"]))
            if len(parts["context"]) > 50:
                raise ollama.ResponseError(TOO_LONG, 400)
            return "ok"

        self.assertEqual(chat_query.fit_to_context(lambda s: {"context": "x" * sizes[s]}, call), "ok")
        self.assertEqual(calls, [100, 50])

    def test_a_single_scale_keeps_the_original_error(self):
        def call(_parts):
            raise ollama.ResponseError(TOO_LONG, 400)

        with self.assertRaises(ollama.ResponseError):
            chat_query.fit_to_context(lambda s: {"context": "x"}, call, scales=(1.0,))

    def test_the_last_rejection_is_context_too_long(self):
        def call(_parts):
            raise ollama.ResponseError(TOO_LONG, 400)

        with self.assertRaises(ContextTooLargeError):
            chat_query.fit_to_context(lambda s: {"context": "x" * int(100 * s)}, call)


if __name__ == "__main__":
    unittest.main()
