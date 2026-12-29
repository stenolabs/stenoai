"""Unit coverage for _normalize_markdown_for_parsing.

Some local models emit a reasoning block whose closing tag runs straight into
the first real header on the same line (e.g. `</thought>## Summary`). Without a
newline between the tag and the `#`, the section parser never recognises the
header and the whole summary collapses into one blob. The normaliser inserts
that missing newline before parsing.
"""

import unittest
from unittest import mock

import simple_recorder
from simple_recorder import _normalize_markdown_for_parsing, _summary_from_model


class NormalizeMarkdownForParsingTests(unittest.TestCase):
    def test_header_adjacent_to_closing_tag_gets_its_own_line(self):
        normalized = _normalize_markdown_for_parsing("</thought>## Summary\ntext")
        self.assertEqual(normalized, "</thought>\n## Summary\ntext")
        # The header now starts a line of its own.
        self.assertIn("\n## Summary", normalized)

    def test_text_without_tag_adjacent_header_is_unchanged(self):
        original = "## Summary\n\nSome discussion text with no reasoning tags."
        self.assertEqual(_normalize_markdown_for_parsing(original), original)

    def test_unrelated_html_like_tag_before_header_is_unchanged(self):
        # Only </think>/</thought> are reasoning-block closers. Any other
        # HTML-like tag the model happens to emit right before a header
        # (e.g. </span>, </div>) must NOT get a spurious section break.
        original = "</span>## Summary\ntext"
        self.assertEqual(_normalize_markdown_for_parsing(original), original)


class SummaryFromModelTests(unittest.TestCase):
    def test_sections_steno_writes_itself_are_left_out(self):
        streamed = ["## Summary\nBody\n\n## Tran", "script\nmade up\n- x\n\n## Key Points\n- One\n\n##  user notes: \nmine"]
        self.assertEqual(_summary_from_model(streamed), "## Summary\nBody\n\n## Key Points\n- One")

    def test_indented_start_and_other_line_ends(self):
        for text in ("  ## User Notes\nx\n## Summary\nBody", "## Transcript\rx\r## Summary\rBody"):
            self.assertEqual(_summary_from_model([text]), "## Summary\nBody")
        self.assertEqual(
            _summary_from_model(["## Key Points\n- a\n  ## Transcript\nx\n  ## Summary\nBody"]),
            # The section heading comes out without its indent, which the
            # saved-note parser would not read.
            "## Key Points\n- a\n## Summary\nBody",
        )

    def test_the_end_of_the_reasoning_stays(self):
        self.assertEqual(
            _summary_from_model(["<think>\n## Transcript\nx\n</think>## Summary\nBody"]),
            "<think>\n</think>\n## Summary\nBody",
        )

    def test_the_end_of_nested_reasoning_stays(self):
        self.assertEqual(
            _summary_from_model(["<think>\n<thought>\na\n</thought>\n## Transcript\nx\n</think>\n## Summary\nBody"]),
            "<think>\n<thought>\na\n</thought>\n</think>\n## Summary\nBody",
        )

    def test_a_short_summary_is_not_empty(self):
        for kept in (
            "## Summary\n#123 is done.",
            "## Key Topics\n### Only a topic",
            "## Summary\nThe <think> tag was discussed.",
            "<think>\nhm\n</thought>\n## Summary\nBody",
            "<think>\nnever closed\n## Summary\nBody",
            "No heading at all.",
        ):
            with self.subTest(kept=kept):
                self.assertEqual(_summary_from_model([kept]), kept)
                if "##" in kept:
                    self.assertEqual(_summary_from_model([kept + "\n\n## Transcript\nx"]), kept)

    def test_a_reasoning_tag_in_the_repeated_transcript_is_left_out_too(self):
        self.assertEqual(
            _summary_from_model(["## Summary\nBody\n\n## Transcript\nsay </think> now\nx"]), "## Summary\nBody")

    def test_nothing_else_is_an_empty_reply(self):
        for text in (
            "## Transcript\nx",
            "## Summary\n\n## Transcript\nx",
            "<think>x</think>\n## Summary",
            "<think>\nhm\n</think>\n## User Notes\nx",
            "<think>\n## Transcript\nx\n</think>",
            "hm\n</think>\n## Transcript\nx",
        ):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, "empty summary"):
                _summary_from_model([text])

    def test_a_new_recording_reports_the_empty_reply(self):
        summarizer = mock.MagicMock()
        summarizer.summarize_transcript_streaming.return_value = iter(["## Transcript\nx"])
        streamed_md, error = simple_recorder._stream_summary_markdown(summarizer, "hi", 1, "en", None)
        self.assertIsNone(streamed_md)
        self.assertIsInstance(error, ValueError)

    def test_other_headings_and_text_stay(self):
        text = "## Summary\nSee ## Transcript\n\n## Transcript review\nx\n\n### Transcript\ny"
        self.assertEqual(_summary_from_model([text]), text)


if __name__ == "__main__":
    unittest.main()
