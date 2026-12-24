import unittest
from functools import partial
from unittest import mock
from src.config import Config
from src.summarizer import OllamaSummarizer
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

    def _extract_prompt(self, s):
        return partial(s._create_report_map_prompt, template_prompt=self.TEMPLATE)

    def _run(self, s, transcript, template=TEMPLATE, language="en", notes=None, dense=False,
             density=2, cuts=False):
        """Drive the real path against an Ollama that enforces num_ctx.

        It counts ``density`` characters per token and rejects an oversized
        prompt or, with ``cuts``, shortens it silently like most models do:
        such a call succeeds, so only the number of calls gives it away.
        ``dense`` makes every extract use its whole output cap. The final call
        must leave room for the report.
        """
        calls = []
        self.probes = 0

        def fake_chat(**kwargs):
            prompt = kwargs["messages"][0]["content"]
            options = kwargs["options"]
            output = options.get("num_predict", options["num_ctx"] // 5)
            tokens = int(len(prompt) / density)
            if output == 1:
                self.probes += 1
                if tokens >= options["num_ctx"]:
                    if not cuts:
                        raise Exception("the prompt is longer than the context length (status code: 400)")
                    tokens = options["num_ctx"] // 2 + 3
                return {"message": {"content": "x"}, "prompt_eval_count": tokens}
            if tokens + output > options["num_ctx"] and not cuts:
                raise Exception("the prompt is longer than the context length (status code: 400)")
            calls.append(kwargs)
            if kwargs["stream"]:
                return iter([{"message": {"content": "## Risks\nnone\n"}}])
            return {"message": {"content": "e" * (output * 2) if dense else "- an extract"}}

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
        self.assertTrue(all(self.TEMPLATE in m and "bullet points in German" in m for m in maps))
        joined = "\n".join(maps)
        self.assertEqual([ln for ln in lines if ln not in joined], [])

        self.assertEqual(len(reduces), 1)
        self.assertIn(self.TEMPLATE, reduces[0])
        self.assertIn("ask about budget", reduces[0])
        self.assertIn("German", reduces[0])
        self.assertEqual(reduces[0].count("- an extract"), len(maps))
        self.assertNotIn("PART 1", reduces[0])  # numbered parts leak into the report
        # The summary's fixed sections must not override the template's shape.
        self.assertNotIn("## Key Topics", reduces[0])
        self.assertEqual(progress, [(i + 1, len(maps)) for i in range(len(maps))] + [(len(maps) + 1, len(maps))])
        self.assertTrue(all(c["think"] is False for c in calls))

    def test_every_size_fits_with_room_for_the_report(self):
        long_template = "T" * MAX_PROMPT_LEN
        for model in ("llama3.2:3b", "gemma4:e2b-it-qat"):  # 8K and 32K context
            for transcript_len in (300, 60_000, 200_000, 600_000):
                for template in (self.TEMPLATE, long_template):
                    for notes_len in (0, 1_900, 10_000, 61_000):
                        with self.subTest(model=model, transcript=transcript_len,
                                          template=len(template), notes=notes_len):
                            s = _s(model)
                            line = "Speaker: some words.\n"
                            out, calls, progress = self._run(
                                s, line * (transcript_len // len(line)), template=template,
                                language="de", notes="n" * notes_len or None, dense=True)
                            self.assertEqual(out, "## Risks\nnone\n")
                            self.assertIn(template, calls[-1]["messages"][0]["content"])
                            if progress:
                                self.assertGreater(*progress[-1])  # ends on "merging"

    def test_a_meeting_that_fits_is_not_split(self):
        line = "Speaker: some words.\n"
        for cuts in (False, True):
            for chars, density, parts in (
                (40_000, 4.3, False),   # clearly fits, nothing to measure
                (50_000, 4.3, False),
                (50_000, 1.5, True),    # denser than any text seen so far
                (105_000, 4.3, False),  # fits, though the cautious estimate says no
                (120_000, 4.3, True),   # fits, but leaves too little for the report
                (105_000, 2.5, True),   # same length in a denser language
                (400_000, 4.3, True),
            ):
                with self.subTest(cuts=cuts, chars=chars, density=density):
                    _, calls, _ = self._run(_s("gemma4:e2b-it-qat"), line * (chars // len(line)),
                                            density=density, cuts=cuts)
                    self.assertEqual(len(calls) > 1, parts)
                    self.assertEqual(self.probes > 0, 45_000 < chars < 130_000)

    def test_an_implausible_token_count_is_not_trusted(self):
        s = _s("gemma4:e2b-it-qat")
        for count in (None, 0, 40):  # not reported, or without the cached tokens
            with mock.patch.object(s, "_ensure_ollama_ready"), \
                    mock.patch.object(s, "_chat_no_think", return_value={"prompt_eval_count": count}):
                self.assertFalse(s._report_fits_one_call("x" * 100_000))

    def test_long_notes_are_read_in_full(self):
        s = _s()
        notes = [f"note {i} about pricing" for i in range(1500)]
        _, calls, _ = self._run(s, "Speaker: hi.", notes="\n".join(notes))
        maps = "\n".join(c["messages"][0]["content"] for c in calls if not c["stream"])
        self.assertEqual([n for n in notes if n not in maps], [])
        self.assertIn("USER NOTES", maps)
        self.assertIn("Speaker: hi.", maps)

    def test_halved_part_stays_within_its_output_cap(self):
        s = _s()
        caps = []

        def fake_chat(**kwargs):
            if len(kwargs["messages"][0]["content"]) > 6000:
                raise Exception("the prompt is longer than the context length (status code: 400)")
            caps.append(kwargs["options"]["num_predict"])
            return {"message": {"content": "x"}}

        with mock.patch.object(s, "_ensure_ollama_ready"), \
                mock.patch.object(s.client, "chat", side_effect=fake_chat):
            s._summarize_chunk("word\n" * 1600, 1, 1, report_prompt=self._extract_prompt(s), max_tokens=1000)
        self.assertEqual(caps, [500, 500])

    def test_single_call_overflow_falls_back_to_parts(self):
        s = _s()

        def overflowing(_prompt):
            raise Exception("the prompt is longer than the context length (status code: 400)")
            yield  # pragma: no cover - makes this a generator

        with mock.patch.object(s, "_stream_completion", side_effect=overflowing):
            out, calls, _ = self._run(s, "Speaker: dense words.\n" * 100)
        self.assertEqual(out, "## Risks\nnone\n")
        self.assertEqual([c["stream"] for c in calls], [False, True])  # extract, then merge
        self.assertIn("dense words", calls[0]["messages"][0]["content"])
        self.assertIn(self.TEMPLATE, calls[1]["messages"][0]["content"])

    def test_split_never_cuts_or_joins_a_number(self):
        for sep in ("\n", " ", "\t", "\r\n"):
            text = sep.join(str(n) for n in range(10_000, 14_000))
            parts = OllamaSummarizer._split_report_material(text, 1000)
            self.assertGreater(len(parts), 1)
            self.assertTrue(all(len(p) <= 1000 for p in parts))
            # In order and complete, apart from the overlap at the start of a part.
            seen = []
            for p in parts:
                numbers = p.split()
                seen += [n for n in numbers if not seen or n > seen[-1]]
                self.assertEqual(numbers, sorted(numbers))
                self.assertLessEqual(set(numbers), set(text.split()))  # no fragments
            self.assertEqual(seen, text.split())
        unbroken = "x" * 5000
        self.assertGreaterEqual(sum(map(len, OllamaSummarizer._split_report_material(unbroken, 1000))), 5000)

    def test_an_extract_read_only_in_part_is_halved(self):
        for excess in (2, 129):  # num_keep 4 (default) and 256 plus a BOS token
            s = _s("gemma4:e2b-it-qat")
            read = []

            def fake_chat(**kwargs):
                prompt = kwargs["messages"][0]["content"]
                tokens = int(len(prompt) / 1.6)
                if tokens >= 32_768:  # cut silently, the call still succeeds
                    return {"message": {"content": "- cut"}, "prompt_eval_count": 16_384 + excess}
                read.append(prompt.split("\nMATERIAL:\n")[1].split("\n\nEND OF MATERIAL")[0])
                return {"message": {"content": "- read"}, "prompt_eval_count": tokens}

            numbers = [str(n) for n in range(10_000, 19_501)]  # only tabs between them
            with self.subTest(excess=excess), \
                    mock.patch.object(s, "_ensure_ollama_ready"), \
                    mock.patch.object(s.client, "chat", side_effect=fake_chat):
                out = s._summarize_chunk("\t".join(numbers), 1, 1,
                                         report_prompt=self._extract_prompt(s), max_tokens=1000)
                self.assertEqual(out, "- read\n\n- read")
                self.assertEqual("".join(read).split(), numbers)
                self.assertTrue(all(set(part.split()) <= set(numbers) for part in read))

    def test_extracts_keep_the_language_of_the_material_unless_one_is_set(self):
        extract = self._extract_prompt(_s())
        for language in ("auto", "en"):  # "en" also stands for a language nobody recognised
            self.assertIn("in the language of the material", extract("Hallo.", 1, 2, 500, language=language))
        pinned = extract("Hallo.", 1, 2, 500, language="de")
        self.assertIn("in German", pinned)
        self.assertNotIn("in the language of the material", pinned)

    def test_a_blank_half_is_skipped(self):
        s = _s()
        replies = [{"message": {"content": "- cut"}, "prompt_eval_count": 4098},
                   {"message": {"content": "- read"}, "prompt_eval_count": 900}]
        with mock.patch.object(s, "_ensure_ollama_ready"), \
                mock.patch.object(s.client, "chat", side_effect=replies):
            out = s._summarize_chunk("Speaker: start." + " " * 9000, 1, 1,
                                     report_prompt=self._extract_prompt(s), max_tokens=1000)
        self.assertEqual(out, "- read")

    def test_halving_does_not_split_off_only_the_heading(self):
        s = _s()
        sent = []

        def fake_chat(**kwargs):
            material = kwargs["messages"][0]["content"].split("\nMATERIAL:\n")[1].split("\n\nEND OF MATERIAL")[0]
            if len(material) > 3000:
                raise Exception("the prompt is longer than the context length (status code: 400)")
            sent.append(material)
            return {"message": {"content": "x"}}

        with mock.patch.object(s, "_ensure_ollama_ready"), \
                mock.patch.object(s.client, "chat", side_effect=fake_chat):
            s._summarize_chunk("USER NOTES:\n" + "word " * 1000, 1, 1,
                               report_prompt=self._extract_prompt(s), max_tokens=1000)
        self.assertEqual(len(sent), 2)
        self.assertGreater(min(map(len, sent)), 1000)

    def test_merge_overflow_condenses_and_retries(self):
        s = _s()
        merges = []

        def merge(prompt):
            merges.append(prompt)
            if len(merges) == 1:
                raise Exception("the prompt is longer than the context length (status code: 400)")
            yield "report"

        caps = []

        def extract(*_args, max_tokens, **_kwargs):
            caps.append(max_tokens)
            return "- extract"

        with mock.patch.object(s, "_stream_direct", side_effect=merge), \
                mock.patch.object(s, "_summarize_chunk", side_effect=extract):
            # One short part: its extract is held by the cap, not by the room.
            out = "".join(s._report_in_parts("Speaker: hi.", self.TEMPLATE))
        self.assertEqual(out, "report")
        self.assertEqual(len(merges), 2)
        self.assertEqual(caps, [1024, (1024 + 10) // 2 - 10])

    def test_blank_material_is_skipped(self):
        s = _s()
        blank = " " * 40_000
        for transcript, notes in (("Speaker: start." + blank + "Speaker: end.", None),
                                  (blank, "note\n" * 2000)):
            _, calls, _ = self._run(s, transcript, notes=notes)
            material = [c["messages"][0]["content"].split("\nMATERIAL:\n")[1].split("\n\nEND OF MATERIAL")[0] for c in calls if not c["stream"]]
            self.assertTrue(material and all(m.strip() for m in material))
        self.assertIn("note", material[0])

    def test_blank_notes_do_not_force_parts(self):
        _, calls, _ = self._run(_s(), "Speaker: hi.", notes="\n" * 40_000)
        self.assertEqual([c["stream"] for c in calls], [True])

    def test_no_calls_when_the_instructions_leave_no_room(self):
        s = _s()
        s.meeting_context = "c" * 8000
        with mock.patch.object(s, "_summarize_chunk") as extract:
            with self.assertRaisesRegex(ValueError, "too long"):
                list(s._report_in_parts("Speaker: hi.", "T" * MAX_PROMPT_LEN))
        extract.assert_not_called()


if __name__ == "__main__":
    unittest.main()
