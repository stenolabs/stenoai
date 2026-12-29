"""A model that writes the summary's section headings at another level.

Small local models (seen with llama3.2:1b, one run in three) sometimes write
'### Key Topics' or '### Action Items' instead of '## ...'. The parsers only
know '## ', so the whole reply landed in the summary text and Key Points and
Action Items stayed empty, in the streamed result and in the saved note alike.
"""

import tempfile
import unittest
from pathlib import Path

import simple_recorder
from simple_recorder import _summary_from_model

REPLY = (
    "### Summary\nThe team agreed on the launch date.\n\n"
    "### Key Topics\n### Launch date\nMoved to March.\n\n### Budget\nUnchanged.\n\n"
    "### Key Points\n- Launch in March\n\n"
    "#### Action Items\n- [ ] Ana books the venue\n"
)


def _parse(md):
    return simple_recorder.MeetingPipeline._parse_streamed_markdown(md)


class SummaryHeadingLevelTests(unittest.TestCase):
    def test_known_sections_become_level_two_and_topics_stay(self):
        self.assertEqual(
            _summary_from_model([REPLY]),
            "## Summary\nThe team agreed on the launch date.\n\n"
            "## Key Topics\n### Launch date\nMoved to March.\n\n### Budget\nUnchanged.\n\n"
            "## Key Points\n- Launch in March\n\n"
            "## Action Items\n- [ ] Ana books the venue",
        )

    def test_the_streamed_result_has_its_sections(self):
        parsed = _parse(_summary_from_model([REPLY]))
        self.assertEqual(parsed["summary"], "The team agreed on the launch date.")
        self.assertEqual(parsed["key_points"], ["Launch in March"])
        self.assertEqual(parsed["action_items"], ["Ana books the venue"])
        self.assertEqual([a["title"] for a in parsed["discussion_areas"]], ["Launch date", "Budget"])

    def test_the_saved_note_reads_back_the_same(self):
        md = _summary_from_model([REPLY])
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "m_summary.md"
            path.write_text(f"---\ntitle: \"M\"\n---\n\n{md}\n\n## Transcript\n\nhello\n", encoding="utf-8")
            meeting = simple_recorder._parse_meeting_markdown(path)
        self.assertEqual(meeting["key_points"], ["Launch in March"])
        self.assertEqual(meeting["action_items"], ["Ana books the venue"])
        self.assertEqual([a["title"] for a in meeting["discussion_areas"]], ["Launch date", "Budget"])

    def test_a_topic_named_like_a_section_already_seen_stays_a_topic(self):
        md = _summary_from_model(["## Summary\nS\n\n## Key Topics\n### Summary\nWhat was summed up.\n\n## Key Points\n- P"])
        self.assertIn("### Summary\nWhat was summed up.", md)
        self.assertEqual([a["title"] for a in _parse(md)["discussion_areas"]], ["Summary"])

    def test_headings_in_the_reasoning_are_left_alone(self):
        md = _summary_from_model(["<think>\n### Summary\nplan\n</think>\n### Summary\nS\n\n### Key Points\n- P"])
        self.assertEqual(md, "<think>\n### Summary\nplan\n</think>\n## Summary\nS\n\n## Key Points\n- P")

    def test_other_headings_and_a_colon(self):
        md = _summary_from_model(["# Summary:\nS\n\n### Next steps\nx\n\n### Transcript\ny"])
        self.assertEqual(md, "## Summary\nS\n\n### Next steps\nx\n\n### Transcript\ny")


if __name__ == "__main__":
    unittest.main()
