"""Two kinds of model replies the note and the streamed result read badly.

A Transcript or User Notes section the model repeated, followed by a section
heading at level one, and topics written as a plain list directly under Key
Topics.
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


def _both(md):
    return MeetingPipeline._parse_streamed_markdown(md), _saved(md)


class RepeatedNotesTests(unittest.TestCase):
    def test_a_repeated_transcript_ends_at_a_section_heading_of_level_one(self):
        reply = "## Summary\nS\n## Transcript\nAna: hello\n# Key Points\n- P\n# Action Items\n- A"
        md = _summary_from_model([reply])
        self.assertNotIn("Ana: hello", md)
        for parsed in _both(md):
            self.assertEqual((parsed["key_points"], parsed["action_items"]), (["P"], ["A"]))

    def test_another_heading_inside_repeated_user_notes_stays_in_them(self):
        reply = "## Summary\nS\n## Key Points\n- P\n## User Notes\n# Agenda\n* Ask about budget"
        md = _summary_from_model([reply])
        self.assertNotIn("budget", md)
        for parsed in _both(md):
            self.assertEqual(parsed["key_points"], ["P"])

    def test_topics_at_level_two_under_key_topics_at_level_one_are_text(self):
        reply = "# Key Topics\n## Launch Date\n## Payment Review"
        md = _summary_from_model([reply])
        self.assertEqual(md, "## Key Topics\n### Launch Date\n### Payment Review")


class TopicListTests(unittest.TestCase):
    def test_topics_written_as_a_list_are_read(self):
        reply = ("## Summary\nS\n## Key Topics\n- Launch date\n  Friday if QA signs off.\n* Payment review\n"
                 "## Key Points\n- P\n## Action Items\n- A")
        md = _summary_from_model([reply])
        for parsed in _both(md):
            self.assertEqual(parsed["discussion_areas"], [
                {"title": "Launch date", "analysis": "Friday if QA signs off."},
                {"title": "Payment review", "analysis": ""},
            ])

    def test_the_topic_list_ends_at_a_heading_of_level_one(self):
        reply = "# Summary\nS\n# Key Topics\n- Budget\n# Decisions\n- Freeze hiring\n# Key Points\n- P"
        for parsed in _both(_summary_from_model([reply])):
            self.assertEqual([a["title"] for a in parsed["discussion_areas"]], ["Budget"])

    def test_a_list_under_a_topic_heading_stays_its_text(self):
        reply = "## Summary\nS\n## Key Topics\n### Launch\n- Friday\n- QA first\n## Key Points\n- P"
        md = _summary_from_model([reply])
        self.assertIn("### Launch\n- Friday\n- QA first", md)


if __name__ == "__main__":
    unittest.main()
