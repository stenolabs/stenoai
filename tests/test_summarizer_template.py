import unittest
from unittest import mock
from src.config import Config
from src.summarizer import MAP_OUTPUT_MAX_TOKENS, OllamaSummarizer
from src.templates import MAX_PROMPT_LEN


def _s(model="llama3.2:3b"):
    # Construct under a mocked readiness check: __init__ calls _ensure_ollama_ready()
    # for the local provider, so without this the tests would try to start Ollama at
    # construction time (non-hermetic — fails on any machine without Ollama).
    with mock.patch.object(OllamaSummarizer, "_ensure_ollama_ready", return_value=True):
        return OllamaSummarizer(model_name=model, ai_provider="local", config=Config())


class TemplatePromptTests(unittest.TestCase):
    def test_prompt_embeds_template_instructions_and_transcript(self):
        s = _s()
        p = s._create_template_report_prompt("ALICE: hi BOB: ok",
                                             "Write a status update.", language="en")
        self.assertIn("Write a status update.", p)
        self.assertIn("ALICE: hi BOB: ok", p)

    def test_prompt_adds_language_instruction_when_pinned(self):
        s = _s()
        p = s._create_template_report_prompt("t", "Summarise.", language="de")
        self.assertIn("German", p)

    def test_prompt_no_language_instruction_for_auto(self):
        s = _s()
        p = s._create_template_report_prompt("t", "Summarise.", language="auto")
        self.assertNotIn("CRITICAL: Write", p)

    def test_short_transcript_uses_one_direct_call_with_template_prompt(self):
        s = _s()
        seen = {}

        def fake_chat(**kwargs):
            seen["content"] = kwargs["messages"][0]["content"]
            seen["think"] = kwargs.get("think")
            return iter([{"message": {"content": "## Status\nok\n"}}])

        with mock.patch.object(s, "_ensure_ollama_ready"):
            with mock.patch.object(s.client, "chat", side_effect=fake_chat) as mock_chat:
                out = "".join(s.summarize_transcript_streaming(
                    "Speaker: words.\n" * 20, 0, "en", None, template_prompt="Write a status update."))
        self.assertEqual(mock_chat.call_count, 1)
        self.assertIn("Write a status update.", seen["content"])
        self.assertIs(seen["think"], False)
        self.assertIn("## Status", out)

    def test_streaming_with_template_uses_active_cloud_provider_not_ollama(self):
        # Regression: the free-form template path must honour the active provider.
        # In cloud mode self.client (Ollama) is None, so routing a template report
        # through _stream_direct would crash. It must go through the cloud client.
        s = _s()
        s.ai_provider = "cloud"
        s.cloud_provider = "openai"
        s.client = None  # cloud mode has no Ollama client

        captured = {}

        class _Delta:
            def __init__(self, c):
                self.content = c

        class _Choice:
            def __init__(self, c):
                self.delta = _Delta(c)

        class _Chunk:
            def __init__(self, c):
                self.choices = [_Choice(c)]

        def fake_create(**kwargs):
            captured["content"] = kwargs["messages"][0]["content"]
            captured["stream"] = kwargs.get("stream")
            return iter([_Chunk("## Status\n"), _Chunk("ok\n")])

        s.cloud_client = mock.Mock()
        s.cloud_client.chat.completions.create.side_effect = fake_create

        # Patch _ensure_ollama_ready so the buggy (pre-fix) path fails fast on the
        # None client instead of trying to spin up Ollama in cloud mode.
        with mock.patch.object(s, "_ensure_ollama_ready"):
            out = "".join(s.summarize_transcript_streaming(
                "Speaker: hi.", 0, "en", None, template_prompt="Write a status update."))

        self.assertEqual(s.cloud_client.chat.completions.create.call_count, 1)
        self.assertIn("Write a status update.", captured["content"])
        self.assertTrue(captured["stream"])
        self.assertIn("## Status", out)


class LongTemplateReportTests(unittest.TestCase):
    """A template report over a transcript that does not fit one local call used
    to be sent whole: Ollama rejected it (or cut the instructions off) and the
    report never appeared next to the note."""

    TEMPLATE = "Write a status update with a Risks section."

    def _run(self, s, transcript, template=TEMPLATE, language="en", notes=None, map_reply="- an extract"):
        """Drive the real path against an Ollama that enforces num_ctx at 2 chars/token."""
        calls = []

        def fake_chat(**kwargs):
            prompt = kwargs["messages"][0]["content"]
            options = kwargs["options"]
            tokens = len(prompt) / 2 + options.get("num_predict", 0)
            if tokens > options["num_ctx"]:
                raise Exception("the prompt is longer than the context length (status code: 400)")
            calls.append(kwargs)
            if kwargs["stream"]:
                return iter([{"message": {"content": "## Risks\nnone\n"}}])
            return {"message": {"content": map_reply}}

        progress = []
        with mock.patch.object(s, "_ensure_ollama_ready"), \
                mock.patch.object(s.client, "chat", side_effect=fake_chat):
            out = "".join(s.summarize_transcript_streaming(
                transcript, 0, language, notes,
                progress_callback=lambda step, total: progress.append((step, total)),
                template_prompt=template))
        return out, calls, progress

    def test_every_part_is_read_and_merged_by_the_template(self):
        s = _s()
        lines = [f"Speaker: line {i} of the meeting." for i in range(1500)]
        out, calls, progress = self._run(s, "\n".join(lines), language="de", notes="ask about budget")

        maps = [c["messages"][0]["content"] for c in calls if not c["stream"]]
        reduces = [c["messages"][0]["content"] for c in calls if c["stream"]]
        self.assertEqual(out, "## Risks\nnone\n")
        self.assertGreater(len(maps), 1)
        self.assertTrue(all(self.TEMPLATE in m for m in maps))
        joined = "\n".join(maps)
        self.assertEqual([ln for ln in lines if ln not in joined], [])

        self.assertEqual(len(reduces), 1)
        self.assertIn(self.TEMPLATE, reduces[0])
        self.assertIn("ask about budget", reduces[0])
        self.assertIn("German", reduces[0])
        self.assertEqual(reduces[0].count("- an extract"), len(maps))
        # The summary's fixed sections must not override the template's shape.
        self.assertNotIn("## Key Topics", reduces[0])
        self.assertEqual(progress, [(i + 1, len(maps)) for i in range(len(maps))] + [(len(maps) + 1, len(maps))])
        self.assertTrue(all(c["think"] is False for c in calls))

    def test_longest_allowed_template_still_fits_the_smallest_context(self):
        s = _s()
        template = "T" * MAX_PROMPT_LEN
        # Extracts that use their whole output cap force the extra merge round.
        reply = "e" * (s._map_output_max_tokens(template) * 3)
        out, calls, _ = self._run(s, "Speaker: words.\n" * 6000, template=template, map_reply=reply)
        self.assertIn("## Risks", out)
        self.assertIn(template, calls[-1]["messages"][0]["content"])

    def test_report_extracts_get_more_room_than_summary_extracts(self):
        s = _s("gemma4:e2b-it-qat")
        self.assertEqual(s._map_output_max_tokens(), MAP_OUTPUT_MAX_TOKENS)
        self.assertGreater(s._map_output_max_tokens(self.TEMPLATE), MAP_OUTPUT_MAX_TOKENS)

    def test_single_call_overflow_falls_back_to_parts(self):
        s = _s()

        def overflowing(_prompt):
            raise Exception("the prompt is longer than the context length (status code: 400)")
            yield  # pragma: no cover - makes this a generator

        with mock.patch.object(s, "_stream_completion", side_effect=overflowing):
            out, calls, _ = self._run(s, "Speaker: dense words.\n" * 100)
        self.assertEqual(out, "## Risks\nnone\n")
        self.assertIn(self.TEMPLATE, calls[-1]["messages"][0]["content"])


if __name__ == "__main__":
    unittest.main()
