"""src/frontmatter.py: the shared cases (also run by app/frontmatter.test.js)
and round trips through the Python note writers."""

import json
import tempfile
import unittest
from pathlib import Path

from src.frontmatter import join_frontmatter, normalize_newlines, split_frontmatter

FIXTURE = Path(__file__).parent / "fixtures" / "frontmatter-split.json"


class SharedSplitCasesTests(unittest.TestCase):
    def test_shared_cases(self):
        for case in json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]:
            with self.subTest(case=case["name"]):
                split = split_frontmatter(case["content"])
                self.assertEqual(split.frontmatter, case["frontmatter"])
                self.assertEqual(split.body, case["body"])
                self.assertEqual(split.legacy, case["legacy"])

    def test_well_formed_notes_round_trip(self):
        for case in json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]:
            split = split_frontmatter(case["content"])
            if split.frontmatter is None or split.legacy or case["name"] in (
                "fences with trailing whitespace",
                "close at end of file",  # the writer ends the fence line with a newline
            ):
                continue
            with self.subTest(case=case["name"]):
                self.assertEqual(
                    join_frontmatter(split.frontmatter, split.body),
                    normalize_newlines(case["content"]),
                )


NOTE = (
    '---\n'
    'title: "A---B"\n'
    'duration_seconds: 60\n'
    'folders: ["a"]\n'
    '---\n'
    '\n'
    '## Summary\n'
    'First part\n'
    '---\n'
    'Second part\n'
    '\n'
    '## Transcript\n'
    'Hello\n'
    '\n'
    '--- Resumed 10:00 ---\n'
    '\n'
    'Again\n'
)


class WriterRoundTripTests(unittest.TestCase):
    """Write, read, rewrite: '---' in values and in the body must survive."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.note = self.dir / "Note_summary.md"
        self.note.write_text(NOTE, encoding="utf-8")

    def _parsed(self):
        from simple_recorder import _parse_meeting_markdown

        return _parse_meeting_markdown(self.note)

    def test_folder_writer_keeps_values_and_body(self):
        from src.folders import FoldersManager

        manager = FoldersManager(self.dir)
        self.assertTrue(manager.add_meeting_to_folder(self.note, "b"))
        self.assertTrue(manager.remove_meeting_from_folder(self.note, "b"))
        self.assertEqual(self.note.read_text(encoding="utf-8"), NOTE)
        parsed = self._parsed()
        self.assertEqual(parsed["session_info"]["name"], "A---B")
        self.assertEqual(parsed["folders"], ["a"])
        self.assertEqual(parsed["summary"], "First part\n---\nSecond part")

    def test_continue_recording_writer_keeps_values_and_body(self):
        import simple_recorder

        simple_recorder._append_segment_to_note(self.note, "More words", 30, "rec2")
        text = self.note.read_text(encoding="utf-8")
        parsed = self._parsed()
        self.assertEqual(parsed["session_info"]["name"], "A---B")
        self.assertEqual(parsed["session_info"]["duration_seconds"], 90)
        self.assertEqual(parsed["folders"], ["a"])
        self.assertEqual(parsed["summary"], "First part\n---\nSecond part")
        self.assertIn("--- Resumed 10:00 ---\n\nAgain\n", text)
        self.assertTrue(text.rstrip("\n").endswith("More words"))


class WriterEdgeCaseTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.note = self.dir / "Note_summary.md"

    def test_folder_writer_replaces_a_spaced_folders_key(self):
        from src.folders import FoldersManager

        self.note.write_text('---\nfolders : ["a"]\n---# Heading\nBody\n', encoding="utf-8")
        self.assertTrue(FoldersManager(self.dir).add_meeting_to_folder(self.note, "b"))
        text = self.note.read_text(encoding="utf-8")
        self.assertEqual(text.count("folders"), 1)
        self.assertTrue(text.endswith("---\n# Heading\nBody\n"))
        self.assertEqual(sorted(json.loads(text.split("folders: ", 1)[1].split("\n", 1)[0])), ["a", "b"])

    def test_folder_writer_replaces_an_empty_folders_key(self):
        from src.folders import FoldersManager

        self.note.write_text('---\ntitle: T\nfolders:\n---\nBody\n', encoding="utf-8")
        self.assertTrue(FoldersManager(self.dir).add_meeting_to_folder(self.note, "b"))
        text = self.note.read_text(encoding="utf-8")
        self.assertEqual(text, '---\ntitle: T\nfolders: ["b"]\n---\nBody\n')

    def test_folder_writer_updates_the_key_the_readers_see(self):
        from src.folders import FoldersManager
        from simple_recorder import _parse_meeting_markdown

        # An older writer left an empty key above the list it appended.
        self.note.write_text('---\ntitle: T\nfolders:\nfolders: ["a"]\n---\nBody\n', encoding="utf-8")
        self.assertTrue(FoldersManager(self.dir).add_meeting_to_folder(self.note, "b"))
        text = self.note.read_text(encoding="utf-8")
        self.assertTrue(text.startswith("---\ntitle: T\nfolders:\nfolders: "))
        self.assertEqual(sorted(_parse_meeting_markdown(self.note)["folders"]), ["a", "b"])

    def test_folder_writer_handles_non_ascii_folder_ids(self):
        from src.folders import FoldersManager

        self.note.write_text('---\ntitle: T\nfolders: ["a"]\n---\nBody\n', encoding="utf-8")
        self.assertTrue(FoldersManager(self.dir).add_meeting_to_folder(self.note, "café"))
        from simple_recorder import _parse_meeting_markdown

        self.assertEqual(sorted(_parse_meeting_markdown(self.note)["folders"]), ["a", "café"])

    def test_continue_recording_refuses_a_never_closed_frontmatter(self):
        import simple_recorder

        original = "---\ntitle: T\n## Transcript\nHello\n"
        self.note.write_text(original, encoding="utf-8")
        with self.assertRaises(ValueError):
            simple_recorder._append_segment_to_note(self.note, "More", 30, "rec2")
        self.assertEqual(self.note.read_text(encoding="utf-8"), original)

    def test_continue_recording_updates_spaced_keys_in_place(self):
        import simple_recorder

        self.note.write_text(
            '---\ntitle: T\nduration_seconds : 60\nnotes_stale : false\n'
            'continued_recordings : ["rec1"]\n---\n## Transcript\nHello\n',
            encoding="utf-8",
        )
        simple_recorder._append_segment_to_note(self.note, "More", 30, "rec2")
        fm = split_frontmatter(self.note.read_text(encoding="utf-8")).frontmatter
        self.assertEqual(fm.count("notes_stale"), 1)
        self.assertEqual(fm.count("continued_recordings"), 1)
        self.assertIn('continued_recordings: ["rec1", "rec2"]', fm)
        self.assertIn("duration_seconds: 90", fm)

    def test_continue_recording_keeps_the_last_continued_recordings_key(self):
        import simple_recorder

        self.note.write_text(
            '---\ntitle: T\ncontinued_recordings : []\nnotes_stale: true\n'
            'continued_recordings: ["rec1"]\n---\n## Transcript\nHello\n',
            encoding="utf-8",
        )
        simple_recorder._append_segment_to_note(self.note, "More", 30, "rec2")
        fm = split_frontmatter(self.note.read_text(encoding="utf-8")).frontmatter
        self.assertEqual(fm.count("continued_recordings"), 1)
        self.assertIn('continued_recordings: ["rec1", "rec2"]', fm)

    def test_continue_recording_extends_the_last_duration_key(self):
        import simple_recorder
        from simple_recorder import _parse_meeting_markdown

        self.note.write_text(
            '---\ntitle: T\nduration_seconds : 10\nduration_seconds: 60\n---\n## Transcript\nHello\n',
            encoding="utf-8",
        )
        simple_recorder._append_segment_to_note(self.note, "More", 30, "rec2")
        self.assertEqual(_parse_meeting_markdown(self.note)["session_info"]["duration_seconds"], 90)

    def test_continue_recording_without_a_stem_keeps_the_recordings(self):
        import simple_recorder

        self.note.write_text(
            '---\ntitle: T\ncontinued_recordings : ["rec1"]\n---\n## Transcript\nHello\n',
            encoding="utf-8",
        )
        simple_recorder._append_segment_to_note(self.note, "More", 30)
        fm = split_frontmatter(self.note.read_text(encoding="utf-8")).frontmatter
        self.assertIn('continued_recordings: ["rec1"]', fm)

    def test_deeply_nested_folders_value_is_not_an_error(self):
        line = "folders: " + "[" * 100000 + "]" * 100000
        self.assertIsNone(split_frontmatter("---\n" + line + "\n---x").frontmatter)


if __name__ == "__main__":
    unittest.main()
