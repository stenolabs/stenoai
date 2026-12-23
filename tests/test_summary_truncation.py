"""A summary the model cut off at its length limit is not a finished note.

Providers end such a stream normally and only say so in a stop reason, so
half a note used to be saved as if it were complete.
"""

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from src.config import Config
from src.summarizer import (
    ANTHROPIC_SUMMARY_MAX_TOKENS,
    OllamaSummarizer,
    SummaryTruncatedError,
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
        self.assertEqual(self.stream.call_args.kwargs["max_tokens"], ANTHROPIC_SUMMARY_MAX_TOKENS)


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
        self.assertIsNotNone(self._run("length")[1])
        self.assertEqual(self._run("stop"), (["text"], None))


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
    def _run(self, error):
        from click.testing import CliRunner
        import simple_recorder
        from simple_recorder import MeetingPipeline

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        audio = root / "sysaudio-1-Weekly.webm"
        audio.write_bytes(b"synthetic audio fixture")
        notes = root / "notes.txt"
        notes.write_text("Typed by hand", encoding="utf-8")

        recorder = MeetingPipeline.__new__(MeetingPipeline)
        recorder.output_dir = root
        recorder.transcripts_dir = root / "transcripts"
        recorder.transcripts_dir.mkdir()

        def stream(*_args, **_kwargs):
            yield "## Summary\n\nHalf a sent"
            raise error

        recorder.summarizer = mock.Mock()
        recorder.summarizer.summarize_transcript_streaming.side_effect = stream

        async def _transcribe(_audio, _name):
            return {"transcript_text": "Ship it on Friday.", "duration_seconds": 60}

        recorder.transcribe_audio = _transcribe
        config = mock.Mock()
        config.get_language.return_value = "en"
        config.get_keep_recordings.return_value = True
        config.get_auto_summarize_enabled.return_value = True
        with (
            mock.patch.dict("os.environ", {"STENOAI_USER_DATA_DIR": tmp.name}),
            mock.patch("simple_recorder.MeetingPipeline", return_value=recorder),
            mock.patch("src.config.get_config", return_value=config),
        ):
            result = CliRunner().invoke(simple_recorder.process_streaming, [
                str(audio), "--name", "Weekly", "--notes", str(notes),
            ])
        return result, root / "sysaudio-1-Weekly_summary.md"

    def test_truncation_keeps_transcript_and_typed_notes_without_a_summary(self):
        result, note = self._run(SummaryTruncatedError())
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertRegex(result.output, r"(?m)^SUMMARY_SKIPPED$")
        self.assertNotRegex(result.output, r"(?m)^STREAM_COMPLETE$")
        text = note.read_text(encoding="utf-8")
        self.assertIn("notes_generated: false", text)
        self.assertIn("Ship it on Friday.", text)
        self.assertIn("Typed by hand", text)
        self.assertNotIn("Half a sent", text)

    def test_other_failures_still_exit_non_zero(self):
        result, note = self._run(RuntimeError("boom"))
        self.assertEqual(result.exit_code, 1, result.output)
        self.assertFalse(note.exists())


if __name__ == "__main__":
    unittest.main()
