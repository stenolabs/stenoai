"""A section the model writes twice, and topics written without Key Topics.

The streamed result reads every copy of a section, the saved note only the
last; both must read the same. And a reply that leaves out the Key Topics
heading but writes its '### ' topics under Summary loses them in both.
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


def _fields(parsed):
    # The streamed parser joins summary lines with a space, the saved one keeps them.
    fields = {k: parsed[k] for k in ("discussion_areas", "key_points", "action_items")}
    return {"summary": " ".join(parsed["summary"].split()), **fields}


def _both(reply):
    md = _summary_from_model([reply])
    streamed = MeetingPipeline._parse_streamed_markdown(md)
    saved = _saved(md)
    return md, streamed, saved


class RepeatedSectionTests(unittest.TestCase):
    def assertSame(self, reply):
        md, streamed, saved = _both(reply)
        self.assertEqual(_fields(streamed), _fields(saved), md)
        return md, streamed

    def test_key_points_written_twice_are_read_once_and_alike(self):
        _, parsed = self.assertSame("## Summary\nS\n## Key Points\n- Old\n## Action Items\n- A\n## Key Points\n- New")
        self.assertEqual((parsed["key_points"], parsed["action_items"]), (["Old", "New"], ["A"]))

    def test_an_empty_copy_loses_nothing(self):
        _, parsed = self.assertSame("## Summary\nS\n## Action Items\n- Call Ana\n## Action Items\n")
        self.assertEqual(parsed["action_items"], ["Call Ana"])

    def test_a_summary_written_twice(self):
        md, parsed = self.assertSame("## Summary\nFirst.\n## Key Points\n- P\n## Summary\nSecond.")
        self.assertEqual(" ".join(parsed["summary"].split()), "First. Second.")
        self.assertEqual(md.count("## Summary"), 1)

    def test_a_copy_at_level_one_is_no_summary_text(self):
        _, parsed = self.assertSame("# Summary\nS\n# Key Points\n- Old\n# Key Points\n- New")
        self.assertEqual((parsed["summary"], parsed["key_points"]), ("S", ["Old", "New"]))

    def test_key_topics_written_twice(self):
        _, parsed = self.assertSame(
            "## Summary\nS\n## Key Topics\n### Budget\nFixed.\n## Key Points\n- P\n## Key Topics\n### Hiring\nPaused.")
        self.assertEqual([t["title"] for t in parsed["discussion_areas"]], ["Budget", "Hiring"])
        self.assertEqual(parsed["key_points"], ["P"])

    def test_a_topic_named_like_a_section_stays_a_topic(self):
        _, parsed = self.assertSame(
            "## Summary\nS\n## Key Topics\n### Action Items\nWho does what.\n## Key Points\n- P\n## Action Items\n- A")
        self.assertEqual([t["title"] for t in parsed["discussion_areas"]], ["Action Items"])
        self.assertEqual(parsed["action_items"], ["A"])

    def test_a_copy_inside_the_reasoning_stays_there(self):
        md, _, saved = _both("<think>\n## Key Points\n- draft\n</think>\n## Summary\nS\n## Key Points\n- P")
        self.assertIn("<think>\n## Key Points\n- draft\n</think>", md)
        self.assertEqual(saved["key_points"], ["P"])

    def test_a_reply_without_copies_is_unchanged(self):
        reply = ("## Summary\nS\n\n## Key Topics\n### Budget\nFixed.\n\n## Key Points\n- P\n\n"
                 "## Action Items\n- [ ] A")
        self.assertEqual(_summary_from_model([reply]), reply)


    def test_reasoning_inside_a_repeated_section_leaves_it_as_written(self):
        for reply in (
            "## Summary\nS\n## Key Points\n- A\n<think>\ndraft\n</think>\n- B\n## Action Items\n- C\n## Key Points\n- D",
            "## Summary\nFirst.\n## Key Points\n- P\n## Summary\nSecond.\n<think>\ndraft\n</think>\nThird.",
            "## Summary\nFirst.\n<think>\ndraft\n</think>\n## Key Points\n- P\n## Summary\nSecond.",
            "## Summary\nS\n## Key Points\n- A <think>x</think>\n## Key Points\n- B",
        ):
            with self.subTest(reply=reply):
                md = _summary_from_model([reply])
                self.assertEqual(md, reply)

    def test_a_repeated_transcript_leaves_the_reply_as_written(self):
        for reply, kept in (
            ("## Summary\nFirst.\n## Transcript\nhello world\n## Summary\nSecond.\n### Key Points\n- P", "- P"),
            ("## Summary\nS\n## Transcript\nhello world\n## Key Points\n- Old\n### Action Items\n- A\n"
             "## Key Points\n- New", "- A"),
        ):
            with self.subTest(reply=reply):
                md = _summary_from_model([reply])
                self.assertNotIn("hello world", md)
                self.assertIn(kept, md)

    def test_key_topics_repeated_at_level_one_stay_as_written(self):
        md = _summary_from_model(["# Summary\nS\n# Key Topics\n## Budget\nFixed.\n# Key Points\n- P\n"
                                  "# Key Topics\n## Hiring\nPaused."])
        self.assertIn("### Budget", md)
        self.assertEqual(md.splitlines()[-3:], ["# Key Topics", "## Hiring", "Paused."])

    def test_three_copies_and_other_list_markers(self):
        _, parsed = self.assertSame(
            "## Summary\nS\n## Action Items\n* One\n## Key Points\n- P\n## Action Items\n1. Two\n## Action Items\n- Three")
        self.assertEqual(parsed["action_items"], ["One", "Two", "Three"])


class MissingKeyTopicsTests(unittest.TestCase):
    def test_topics_under_summary_become_key_topics(self):
        md, streamed, saved = _both(
            "## Summary\nThe team met.\n### Budget\nFixed at 10k.\n### Hiring\nPaused.\n## Key Points\n- P")
        for parsed in (streamed, saved):
            self.assertEqual(parsed["summary"], "The team met.")
            self.assertEqual(parsed["discussion_areas"], [
                {"title": "Budget", "analysis": "Fixed at 10k."},
                {"title": "Hiring", "analysis": "Paused."},
            ])
            self.assertEqual(parsed["key_points"], ["P"])
        self.assertIn("The team met.\n## Key Topics\n### Budget", md)

    def test_raised_headings_too(self):
        _, streamed, saved = _both("# Summary\nS\n### Budget\nFixed.\n### Hiring\nPaused.\n### Key Points\n- P")
        for parsed in (streamed, saved):
            self.assertEqual([t["title"] for t in parsed["discussion_areas"]], ["Budget", "Hiring"])
            self.assertEqual(parsed["key_points"], ["P"])

    def test_topic_titles_in_another_language(self):
        _, streamed, saved = _both("## Summary\nS\n### Haushalt\nFestgelegt.\n### Personal\nPausiert.\n## Key Points\n- P")
        for parsed in (streamed, saved):
            self.assertEqual(parsed["discussion_areas"], [
                {"title": "Haushalt", "analysis": "Festgelegt."}, {"title": "Personal", "analysis": "Pausiert."}])

    def test_existing_key_topics_are_left_alone(self):
        reply = "## Summary\nS\n### Next steps\nShip it.\n## Key Topics\n### Budget\nFixed."
        self.assertEqual(_summary_from_model([reply]), reply)

    def test_subheadings_of_a_summary_without_later_sections_stay(self):
        reply = "## Summary\nS\n### Next steps\nShip it."
        self.assertEqual(_summary_from_model([reply]), reply)

    def test_summary_subheadings_that_look_like_topics_stay(self):
        for reply in (
            "## Summary\n### Overview\nWe reviewed Q3.\n### Risks\nTight.\n## Key Points\n- Q3 on track",
            "## Summary\nThe team met.\n### Context\nQ2.\n### Plan\nQ3.\n## Discussion\nBudget.\n## Key Points\n- P",
            "## Summary\nS\n### Next steps\nShip it.\n## Action Items\n- Ship it",
            "## Summary\nIntro.\n### Budget\nFixed.\n### Hiring\nPaused.\n## Key Points\n- P\n## Summary\nClosing.",
        ):
            with self.subTest(reply=reply):
                md = _summary_from_model([reply])
                self.assertNotIn("## Key Topics", md)

    def test_a_key_topics_heading_at_another_level_counts(self):
        md = _summary_from_model(["## Summary\nS\n### A\nX\n### B\nY\n## Key Points\n- P\n### Key Topics\n#### Q4\nZ"])
        self.assertEqual([line for line in md.splitlines() if line.endswith("Key Topics")], ["## Key Topics"])

    def test_topics_before_a_repeated_key_points(self):
        md, streamed, saved = _both("## Summary\nS\n### A\nX\n### B\nY\n## Key Points:\n- First\n## Key Points\n- Second")
        for parsed in (streamed, saved):
            self.assertEqual([t["title"] for t in parsed["discussion_areas"]], ["A", "B"])
            self.assertEqual(parsed["key_points"], ["First", "Second"])

    def test_topics_before_action_items(self):
        md = _summary_from_model(["## Summary\nS\n### Budget\nFixed.\n### Hiring\nPaused.\n## Action Items\n- A"])
        self.assertIn("S\n## Key Topics\n### Budget", md)

    def test_headings_outside_summary_are_left_alone(self):
        reply = "## Summary\nS\n## Key Points\n- P\n### Later\nText"
        self.assertEqual(_summary_from_model([reply]), reply)


if __name__ == "__main__":
    unittest.main()
