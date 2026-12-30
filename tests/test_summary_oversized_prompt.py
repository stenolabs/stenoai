"""Ollama must not cut the front off a prompt unnoticed.

The transcript's length in tokens is only estimated. Text that is denser than
assumed (Chinese, Japanese, Hindi) can exceed num_ctx, and Ollama then drops the
first half of the prompt and summarises the rest, unless the request says
`truncate: false`. These send real requests to a small server that behaves like
Ollama 0.31.1 (measured against the real one).
"""

import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import ollama

from src import summarizer as summarizer_mod
from src.summarizer import OllamaSummarizer

NUM_CTX = 8192
# llama-server's wording, passed on by Ollama 0.31.1.
TOO_LONG = json.dumps({"error": {
    "code": 400, "type": "exceed_context_size_error",
    "message": "request (9999 tokens) exceeds the available context size (8192 tokens), try increasing it",
}})


class FakeOllama(ThreadingHTTPServer):
    """One token per character: far denser than the summariser assumes."""

    def __init__(self, knows_truncate=True, answer=lambda prompt: "- extract"):
        self.requests = []
        self.read = []  # the part of each prompt the "model" saw
        self.cut = 0
        self.knows_truncate = knows_truncate
        self.answer = answer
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
        prompt = body["messages"][0]["content"]
        status, reply = 200, None
        if len(prompt) > NUM_CTX:
            if self.server.knows_truncate and body.get("truncate") is False:
                status, reply = 400, {"error": TOO_LONG}
            else:
                self.server.cut += 1
                prompt = prompt[-(NUM_CTX // 2):]
        if reply is None:
            self.server.read.append(prompt)
            reply = {"model": "m", "done": True, "done_reason": "stop",
                     "prompt_eval_count": len(prompt),
                     "message": {"role": "assistant", "content": self.server.answer(prompt)}}
        data = (json.dumps(reply) + "\n").encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class OversizedPromptTests(unittest.TestCase):
    def _summarizer(self, **server_options):
        server = FakeOllama(**server_options)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        s = OllamaSummarizer.__new__(OllamaSummarizer)
        s.ai_provider = "remote"
        s.cloud_provider = None
        s.model_name = "m"
        s.client = ollama.Client(host=server.url)
        patcher = mock.patch.object(summarizer_mod, "resolve_num_ctx", return_value=NUM_CTX)
        patcher.start()
        self.addCleanup(patcher.stop)
        return s, server

    def _assert_everything_read(self, server, lines):
        read = "\n".join(server.read)
        missing = [line for line in lines if line not in read]
        self.assertEqual(missing, [])

    def test_single_call_that_would_be_cut_is_worked_through_in_parts(self):
        s, server = self._summarizer()
        lines = [f"[You] 第{i:04}项预算已经讨论过了。" for i in range(500)]
        self.assertFalse(s._needs_chunking("\n".join(lines)))
        self.assertTrue("".join(s.summarize_transcript_streaming("\n".join(lines))))
        self._assert_everything_read(server, lines)

    def test_no_chunk_of_a_long_transcript_is_cut(self):
        # The second server ignores `truncate`, as one older than the field does.
        for knows_truncate in (True, False):
            with self.subTest(knows_truncate=knows_truncate):
                s, server = self._summarizer(knows_truncate=knows_truncate)
                lines = [f"[You] 第{i:04}项预算已经讨论过了。" for i in range(2000)]
                self.assertTrue("".join(s.summarize_transcript_streaming("\n".join(lines))))
                self._assert_everything_read(server, lines)

    def test_extracts_too_long_for_the_final_call_are_condensed(self):
        def answer(prompt):
            return "事" * 600 if "TRANSCRIPT SEGMENT:\n[You]" in prompt else "- short"
        s, server = self._summarizer(answer=answer)
        lines = [f"[You] 第{i:04}项预算已经讨论过了。" for i in range(6000)]
        self.assertEqual("".join(s.summarize_transcript_streaming("\n".join(lines))), "- short")
        self.assertEqual(server.cut, 0)

    def test_long_dense_notes_do_not_fail_the_final_call(self):
        s, server = self._summarizer()
        lines = [f"[You] 第{i:04}项预算已经讨论过了。" for i in range(2000)]
        notes = [f"第{i:04}条笔记很重要。" for i in range(700)]
        steps = []
        self.assertTrue("".join(s.summarize_transcript_streaming(
            "\n".join(lines), notes="\n".join(notes),
            progress_callback=lambda step, total: steps.append((step, total, len(server.read))))))
        self._assert_everything_read(server, lines + notes)
        # Announced before the model starts on the notes.
        first_notes = next(i for i, prompt in enumerate(server.read) if "笔记" in prompt)
        self.assertIn(1, [step for step, _total, read in steps if read == first_notes])
        self.assertEqual(server.cut, 0)

    def test_a_context_error_after_the_first_words_is_not_retried(self):
        s, _server = self._summarizer()

        def broken(*_args):
            yield "Half a summ"
            raise ollama.ResponseError(TOO_LONG, 400)

        received = []
        with mock.patch.object(s, "_reduce_streaming", side_effect=broken) as reduce:
            with self.assertRaises(ollama.ResponseError):
                for text in s._map_reduce_streaming("[You] hello"):
                    received.append(text)
        self.assertEqual(received, ["Half a summ"])
        self.assertEqual(reduce.call_count, 1)

    def test_template_report_is_worked_through_in_parts(self):
        s, server = self._summarizer()
        lines = [f"[You] 第{i:04}项预算已经讨论过了。" for i in range(500)]
        self.assertTrue("".join(s.summarize_transcript_streaming(
            "\n".join(lines), template_prompt="List the budget items.")))
        self._assert_everything_read(server, lines)

    def test_other_calls_on_the_same_client_keep_ollamas_default(self):
        s, server = self._summarizer()
        list(s._stream_direct("hello"))
        s.client.chat(model="m", messages=[{"role": "user", "content": "hello"}])
        self.assertIs(server.requests[0]["truncate"], False)
        self.assertNotIn("truncate", server.requests[1])
        self.assertIs(server.requests[0]["think"], False)


if __name__ == "__main__":
    unittest.main()
