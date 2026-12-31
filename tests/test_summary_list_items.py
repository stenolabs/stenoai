"""Key Points and Action Items written as '* ', '+ ' or numbered lists.

Small local models (llama3.2:1b) often write '* item' or '1. item'. The
parsers here and in app/meeting-markdown.js only read '- ' items, so Key Points
and Action Items came out empty, in the streamed result and in the saved note.
The note now keeps such items as '- ' items.
"""

import tempfile
import unittest
from pathlib import Path

import simple_recorder
from simple_recorder import MeetingPipeline, _summary_from_model


def _saved(md):
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "m_summary.md"
        path.write_text(f'---\ntitle: "M"\n---\n\n{md}\n\n## Transcript\n\nhello\n', encoding="utf-8")
        return simple_recorder._parse_meeting_markdown(path)


class SummaryListItemTests(unittest.TestCase):
    def test_other_list_markers_are_read(self):
        for points, actions in (
            ("* Launch in March\n* Budget is fixed", "* Ana books the venue\n* Bo writes the brief"),
            ("1. Launch in March\n2. Budget is fixed", "1) Ana books the venue\n2) Bo writes the brief"),
            ("+ Launch in March\n+ Budget is fixed", "  * Ana books the venue\n  * Bo writes the brief"),
            ("• Launch in March\n• Budget is fixed", "- [ ] Ana books the venue\n* [x] Bo writes the brief"),
        ):
            with self.subTest(points=points):
                md = _summary_from_model([f"## Summary\nS\n\n## Key Points\n{points}\n\n## Action Items\n{actions}"])
                for parsed in (MeetingPipeline._parse_streamed_markdown(md), _saved(md)):
                    self.assertEqual(parsed["key_points"], ["Launch in March", "Budget is fixed"])
                    self.assertEqual(parsed["action_items"], ["Ana books the venue", "Bo writes the brief"])

    def test_the_saved_note_has_plain_items(self):
        md = _summary_from_model(["## Summary\nS\n## Key Points\n* One\n1. Two\n## Action Items\n2) Three"])
        self.assertEqual(md, "## Summary\nS\n## Key Points\n- One\n- Two\n## Action Items\n- Three")

    def test_other_sections_keep_their_lists(self):
        reply = "## Summary\n* not touched\n1. not touched\n## Key Topics\n### Plan\n* step\n## Key Points\n- P"
        self.assertEqual(_summary_from_model([reply]), reply)

    def test_bold_text_and_numbers_in_a_sentence_stay(self):
        reply = "## Summary\nS\n## Key Points\n**Budget** stays.\n2026 was busy.\n- P"
        self.assertEqual(_summary_from_model([reply]), reply)

    def test_headings_in_the_reasoning_do_not_change_the_section(self):
        md = _summary_from_model(["## Summary\nS\n## Key Points\n<think>\n## Summary\n</think>\n* Launch\n"
                                  "## Action Items\n<think>\n## Key Topics\n</think>\n1. Ana books"])
        self.assertIn("- Launch", md)
        self.assertIn("- Ana books", md)
        md = _summary_from_model(["## Summary\n<think>\n## Key Points\n</think>\n* detail\n## Key Points\n- P"])
        self.assertIn("* detail", md)

    def test_a_rule_is_not_an_item(self):
        reply = "## Summary\nS\n## Key Points\n* P\n* * *\n## Action Items\n- A"
        self.assertEqual(_summary_from_model([reply]), reply.replace("* P", "- P"))
        # '+' makes no rule in Markdown: '+ ++' is an item.
        self.assertIn("- ++", _summary_from_model(["## Summary\nS\n## Key Points\n+ ++"]))

    def test_an_item_with_inline_reasoning_is_left_alone(self):
        reply = "## Summary\nS\n## Key Points\n* <think>draft</think> Launch\n- P"
        self.assertEqual(_summary_from_model([reply]), reply)

    def test_items_in_the_reasoning_are_left_alone(self):
        reply = "## Summary\nS\n## Key Points\n<think>\n* draft\n</think>\n- P"
        self.assertEqual(_summary_from_model([reply]), reply)


if __name__ == "__main__":
    unittest.main()
