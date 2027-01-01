"""A summary the model cut off at its length limit is not a finished note.

Providers end such a stream normally and only say so in a stop reason, so
half a note used to be saved as if it were complete.
"""

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from src import report_store
from src.config import Config
from src.summarizer import (
    OllamaSummarizer, SummaryBlockedError, SummaryCutOffError, SummaryTruncatedError, bedrock_stream_text,
)

SHORT = "Speaker: hello.\n" * 3


def _summarizer(provider="local", cloud_provider=None):
    with mock.patch.object(OllamaSummarizer, "_ensure_ollama_ready", return_value=True):
        s = OllamaSummarizer(model_name="llama3.2:3b", ai_provider="local", config=Config())
    s.ai_provider = provider
    s.cloud_provider = cloud_provider
    s._ensure_ollama_ready = mock.Mock(return_value=True)
    return s


def _drain(gen):
    """Everything yielded, and the error that ended the stream (or None)."""
    out = []
    try:
        for piece in gen:
            out.append(piece)
    except SummaryTruncatedError as e:
        return out, e
    return out, None


class AnthropicTests(unittest.TestCase):
    def _run(self, stop_reason, **kwargs):
        s = _summarizer("cloud", "anthropic")
        s.anthropic_client = mock.MagicMock()
        self.stream = s.anthropic_client.messages.stream
        ctx = self.stream.return_value.__enter__.return_value
        ctx.text_stream = iter(["## Summary\n", "text"])
        ctx.get_final_message.return_value = SimpleNamespace(stop_reason=stop_reason)
        return _drain(s.summarize_transcript_streaming(SHORT, **kwargs))

    def test_length_limits_fail_summary_and_report(self):
        for reason in ("max_tokens", "model_context_window_exceeded"):
            for kwargs in ({}, {"template_prompt": "Write a status update."}):
                with self.subTest(reason=reason, **kwargs):
                    self.assertIsNotNone(self._run(reason, **kwargs)[1])

    def test_finished_summary_passes_with_the_higher_ceiling(self):
        out, error = self._run("end_turn")
        self.assertEqual((out, error), (["## Summary\n", "text"], None))
        self.assertEqual(self.stream.call_args.kwargs["max_tokens"], 32000)


class OpenAICompatibleTests(unittest.TestCase):
    def _run(self, finish_reason):
        s = _summarizer("cloud", "openai")
        s.cloud_client = mock.Mock()
        s.cloud_client.chat.completions.create.return_value = iter([
            SimpleNamespace(choices=[SimpleNamespace(
                delta=SimpleNamespace(content="text"), finish_reason=None)]),
            SimpleNamespace(choices=[SimpleNamespace(
                delta=SimpleNamespace(content=None), finish_reason=finish_reason)]),
            SimpleNamespace(choices=[]),
        ])
        return _drain(s.summarize_transcript_streaming(SHORT))

    def test_finish_reason(self):
        for reason in ("length", "model_length"):
            with self.subTest(reason=reason):
                self.assertIsNotNone(self._run(reason)[1])
        self.assertEqual(self._run("stop"), (["text"], None))


class UnfinishedStreamTests(unittest.TestCase):
    """A stream that just stops, or that the provider blocked, is no summary."""

    def _openai(self, records, done):
        import openai

        class Body:
            def __iter__(self):
                for record in records:
                    yield f"data: {json.dumps(record)}\n\n".encode()
                if done:
                    yield b"data: [DONE]\n\n"

        import http.server
        import threading

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["content-length"]))
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.end_headers()
                for part in Body():
                    self.wfile.write(part)

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        s = _summarizer("cloud", "openai")
        with mock.patch.dict("os.environ", {"NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1"}):
            s.cloud_client = openai.OpenAI(
                api_key="k", base_url=f"http://127.0.0.1:{server.server_port}/v1", max_retries=0)
        return _drain(s.summarize_transcript_streaming(SHORT))

    @staticmethod
    def _chunk(content, finish_reason=None):
        return {"id": "x", "object": "chat.completion.chunk", "created": 1, "model": "m",
                "choices": [{"index": 0, "delta": {"content": content}, "finish_reason": finish_reason}]}

    def test_openai_stream(self):
        text = self._chunk("text")
        self.assertIsInstance(self._openai([text], done=False)[1], SummaryCutOffError)
        self.assertIsInstance(
            self._openai([text, self._chunk("", "content_filter")], done=True)[1], SummaryBlockedError)
        # Either sign of a proper end is enough.
        self.assertEqual(self._openai([text], done=True), (["text"], None))
        self.assertEqual(self._openai([text, self._chunk("", "stop")], done=False), (["text"], None))

    def test_openai_refusal_error_and_filter_record(self):
        text = self._chunk("text")
        refusal = self._chunk(None)
        refusal["choices"][0]["delta"] = {"refusal": "I cannot help with that."}
        self.assertIsInstance(
            self._openai([text, refusal, self._chunk("", "stop")], done=True)[1], SummaryBlockedError)
        self.assertIsInstance(
            self._openai([text, self._chunk("", "error")], done=True)[1], SummaryBlockedError)
        # Azure reports its content filter in a record without a delta.
        record = {"id": "", "object": "", "created": 0, "model": "", "choices": [
            {"index": 0, "finish_reason": None, "content_filter_results": {}}]}
        self.assertEqual(
            self._openai([text, record, self._chunk("", "stop")], done=True), (["text"], None))

    def test_a_decoder_the_sdk_no_longer_uses_fails_nothing(self):
        with mock.patch("src.summarizer._DoneWatchingDecoder.iter_bytes",
                        lambda self, iterator: self._decoder.iter_bytes(iterator)):
            self.assertEqual(self._openai([self._chunk("text")], done=True), (["text"], None))

    def test_anthropic_stream(self):
        run = AnthropicTests()._run
        self.assertIsInstance(run(None)[1], SummaryCutOffError)
        self.assertIsInstance(run("refusal")[1], SummaryBlockedError)

    def test_bedrock_stream(self):
        text = ("contentBlockDelta", {"delta": {"text": "text"}})
        end = lambda reason: ("messageStop", {"stopReason": reason})  # noqa: E731
        run = lambda *events: _drain(bedrock_stream_text(events, fail_on_truncation=True))  # noqa: E731
        self.assertIsInstance(run(text)[1], SummaryCutOffError)
        self.assertIsInstance(run(text, end("guardrail_intervened"))[1], SummaryBlockedError)
        self.assertEqual(run(text, end("end_turn")), (["text"], None))


class OllamaTests(unittest.TestCase):
    def _run(self, done_reason, transcript):
        s = _summarizer()

        def chat(stream, **_kwargs):
            if not stream:
                return {"message": {"content": "- point"}, "done_reason": "length"}
            return iter([
                {"message": {"content": "text"}, "done": False},
                {"message": {"content": ""}, "done": True, "done_reason": done_reason},
            ])

        s.client = mock.Mock()
        s.client.chat.side_effect = chat
        return _drain(s.summarize_transcript_streaming(transcript))

    def test_single_call_and_reduce_step(self):
        for transcript in (SHORT, "Speaker: words.\n" * 4000):
            with self.subTest(chars=len(transcript)):
                self.assertIsNotNone(self._run("length", transcript)[1])
                self.assertEqual(self._run("stop", transcript), (["text"], None))


class NewRecordingTests(unittest.TestCase):
    def _run(self, error, placeholder=None, keep_recordings=True, keep_existing_note=False,
             report=None, edited=None, no_summarizer=False):
        from click.testing import CliRunner
        import simple_recorder
        from simple_recorder import MeetingPipeline

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        audio = root / "sysaudio-1-Weekly.webm"
        audio.write_bytes(b"synthetic audio fixture")
        note = root / "sysaudio-1-Weekly_summary.md"
        if placeholder:
            note.write_text(placeholder, encoding="utf-8")
        notes = root / "notes.txt"
        notes.write_text("Typed by hand", encoding="utf-8")

        recorder = MeetingPipeline.__new__(MeetingPipeline)
        recorder.output_dir = root
        recorder.transcripts_dir = root / "transcripts"
        recorder.transcripts_dir.mkdir()

        def stream(*_args, template_prompt=None, **_kwargs):
            if template_prompt:
                if isinstance(report, Exception):
                    yield "## Status\n\nHalf a rep"
                    raise report
                yield report
                return
            yield "## Summary\n\nHalf a sent"
            if edited:
                # What the user changes on the note while the summary streams.
                note.write_text(edited, encoding="utf-8")
            raise error

        recorder.summarizer = mock.Mock(model_name="synthetic-model")
        recorder.summarizer.summarize_transcript_streaming.side_effect = stream

        async def _transcribe(_audio, _name):
            return {"transcript_text": "Ship it on Friday.", "duration_seconds": 60}

        recorder.transcribe_audio = _transcribe
        if no_summarizer:
            recorder.summarizer = None
        config = mock.Mock()
        config.get_language.return_value = "en"
        config.get_keep_recordings.return_value = keep_recordings
        config.get_auto_summarize_enabled.return_value = True
        config.get_default_template_id.return_value = "status" if report else "standard"
        config.get_template.return_value = {
            "name": "Status", "prompt": "Write a status update.", "language": "auto"}
        with (
            mock.patch.dict("os.environ", {"STENOAI_USER_DATA_DIR": tmp.name}),
            mock.patch("simple_recorder.MeetingPipeline", return_value=recorder),
            mock.patch("src.config.get_config", return_value=config),
            mock.patch("simple_recorder.OllamaSummarizer", side_effect=error),
        ):
            if keep_existing_note:
                # As full-reprocess calls it; not a CLI option.
                with self.assertRaises((SystemExit, RuntimeError)) as ctx:
                    simple_recorder.process_streaming.callback(
                        str(audio), "Weekly", None, None, None, keep_existing_note=True)
                result = ctx.exception
            else:
                result = CliRunner().invoke(simple_recorder.process_streaming, [
                    str(audio), "--name", "Weekly", "--notes", str(notes),
                ])
        self.audio = audio
        return result, note

    def test_truncation_keeps_transcript_and_typed_notes_without_a_summary(self):
        result, note = self._run(SummaryTruncatedError())
        self.assertEqual(result.exit_code, 0, result.output)
        # The app takes the half summary off the screen on this line, so it has
        # to come before the note and any template report.
        self.assertRegex(result.output, r"(?ms)^SUMMARY_DISCARDED$.*^SUMMARY_SKIPPED$")
        self.assertNotRegex(result.output, r"(?m)^STREAM_COMPLETE$")
        text = note.read_text(encoding="utf-8")
        self.assertIn("notes_generated: false", text)
        self.assertIn("Ship it on Friday.", text)
        self.assertIn("Typed by hand", text)
        self.assertNotIn("Half a sent", text)

    def test_truncation_keeps_the_space_chosen_while_processing(self):
        placeholder = (
            '---\ntitle: "Weekly"\nprocessing: true\nfolders: ["space-1"]\n---\n\n'
            "## Transcript\n\nlive text\n"
        )
        result, note = self._run(SummaryTruncatedError(), placeholder=placeholder)
        self.assertEqual(result.exit_code, 0, result.output)
        text = note.read_text(encoding="utf-8")
        self.assertRegex(text, r"(?m)^folders:.*space-1")
        self.assertIn("Ship it on Friday.", text)

    def test_truncation_keeps_a_rename_and_my_notes_made_while_summarising(self):
        placeholder = '---\ntitle: "Weekly"\nprocessing: true\n---\n\n## Transcript\n\nlive text\n'
        edited = placeholder.replace('"Weekly"', '"Launch plan"') + "\n## User Notes\n\nTyped later\n"
        result, note = self._run(SummaryTruncatedError(), placeholder=placeholder, edited=edited)
        self.assertEqual(result.exit_code, 0, result.output)
        text = note.read_text(encoding="utf-8")
        self.assertIn("Ship it on Friday.", text)
        self.assertIn('title: "Launch plan"', text)
        self.assertIn("## User Notes\n\nTyped later", text)
        self.assertNotIn("Typed by hand", text)

    def test_a_truncated_template_report_is_not_saved(self):
        result, note = self._run(SummaryTruncatedError(), report=SummaryTruncatedError())
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertIn("Ship it on Friday.", note.read_text(encoding="utf-8"))
        self.assertEqual(report_store.load_sidecar(note)["reports"], [])

    def test_truncation_still_makes_the_default_template_report(self):
        result, note = self._run(SummaryTruncatedError(), report="## Status\n\nOn track.")
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertIn("notes_generated: false", note.read_text(encoding="utf-8"))
        sidecar = report_store.load_sidecar(note)
        self.assertEqual([r["content"] for r in sidecar["reports"]], ["## Status\n\nOn track."])

    def test_audio_follows_the_keep_recordings_setting(self):
        for keep in (True, False):
            with self.subTest(keep=keep):
                result, note = self._run(SummaryTruncatedError(), keep_recordings=keep)
                self.assertEqual(result.exit_code, 0, result.output)
                self.assertTrue(note.exists())
                self.assertEqual(self.audio.exists(), keep)

    def test_retranscribing_leaves_the_existing_note_alone(self):
        original = '---\ntitle: "Weekly"\n---\n\n## Summary\n\nOriginal.\n'
        result, note = self._run(
            SummaryTruncatedError(), placeholder=original,
            keep_recordings=False, keep_existing_note=True)
        self.assertEqual(result.code, 1)
        self.assertEqual(note.read_text(encoding="utf-8"), original)
        self.assertTrue(self.audio.exists())

    def test_a_failed_summary_keeps_the_transcript_and_the_recording(self):
        for no_summarizer in (False, True):
            with self.subTest(no_summarizer=no_summarizer):
                result, note = self._run(
                    RuntimeError("model not\nfound"), keep_recordings=False, no_summarizer=no_summarizer)
                self.assertEqual(result.exit_code, 0, result.output)
                # The cause for the app, the half summary off the screen, then the note.
                self.assertRegex(
                    result.output,
                    r"(?ms)^STREAM_ERROR:model not found$.*^SUMMARY_DISCARDED$.*^SUMMARY_SKIPPED$.*^SAVED:")
                self.assertNotRegex(result.output, r"(?m)^STREAM_COMPLETE$")
                text = note.read_text(encoding="utf-8")
                self.assertIn("notes_generated: false", text)
                self.assertIn("Ship it on Friday.", text)
                self.assertIn("Typed by hand", text)
                self.assertNotIn("Half a sent", text)
                self.assertTrue(self.audio.exists())

    def test_an_error_without_text_is_named_by_its_type(self):
        result, _note = self._run(TimeoutError())
        self.assertRegex(result.output, r"(?m)^STREAM_ERROR:TimeoutError$")

    def test_a_failed_summary_replaces_the_live_text_of_the_instant_note(self):
        placeholder = '---\ntitle: "Launch plan"\nprocessing: true\n---\n\n## Transcript\n\nlive text\n'
        result, note = self._run(RuntimeError("boom"), placeholder=placeholder)
        self.assertEqual(result.exit_code, 0, result.output)
        text = note.read_text(encoding="utf-8")
        self.assertIn("Ship it on Friday.", text)
        self.assertNotIn("live text", text)
        self.assertNotIn("processing:", text)
        self.assertIn('title: "Launch plan"', text)

    def test_a_failed_summary_while_retranscribing_still_fails_the_run(self):
        original = '---\ntitle: "Weekly"\n---\n\n## Summary\n\nOriginal.\n'
        result, note = self._run(RuntimeError("boom"), placeholder=original, keep_existing_note=True)
        self.assertEqual(result.code, 1)
        self.assertEqual(note.read_text(encoding="utf-8"), original)

        result, note = self._run(
            RuntimeError("no key"), placeholder=original, keep_existing_note=True, no_summarizer=True)
        self.assertEqual(str(result), "no key")
        self.assertEqual(note.read_text(encoding="utf-8"), original)


if __name__ == "__main__":
    unittest.main()
