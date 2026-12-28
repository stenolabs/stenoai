"""The folder writer keeps the closing frontmatter fence on a line of its own.

Adding a folder to a note without frontmatter used to glue the note's text to
the fence (`---# Heading`), a form the meeting-Markdown readers no longer take
as frontmatter, so the note lost its folders and title there. The parser half
of the fix (the legacy fence) lives in tests/fixtures/meeting-markdown.json.
"""

import tempfile
import unittest
from pathlib import Path

from simple_recorder import _parse_meeting_markdown
from src.folders import FoldersManager


class FolderWriterFenceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.manager = FoldersManager(self.dir)

    def test_note_without_frontmatter_gets_a_fence_line_of_its_own(self):
        note = self.dir / "note.md"
        note.write_text("# Heading\n## Summary\nBody\n", encoding="utf-8")
        self.assertTrue(self.manager.add_meeting_to_folder(note, "aaa"))
        self.assertEqual(
            note.read_text(encoding="utf-8"),
            '---\nfolders: ["aaa"]\n---\n# Heading\n## Summary\nBody\n',
        )
        parsed = _parse_meeting_markdown(note)
        self.assertEqual(parsed["folders"], ["aaa"])
        self.assertEqual(parsed["summary"], "Body")

    def test_glued_legacy_note_is_repaired_on_its_next_folder_change(self):
        note = self.dir / "note.md"
        note.write_text('---\ntitle: T\nfolders: ["aaa"]\n---# Heading\nBody\n', encoding="utf-8")
        self.assertTrue(self.manager.remove_meeting_from_folder(note, "zzz"))
        self.assertEqual(
            note.read_text(encoding="utf-8"),
            '---\ntitle: T\nfolders: ["aaa"]\n---\n# Heading\nBody\n',
        )

    def test_note_with_frontmatter_is_written_unchanged_apart_from_folders(self):
        note = self.dir / "note.md"
        note.write_text('---\ntitle: T\n---\n\n## Summary\nBody\n', encoding="utf-8")
        self.assertTrue(self.manager.add_meeting_to_folder(note, "aaa"))
        self.assertEqual(
            note.read_text(encoding="utf-8"),
            '---\ntitle: T\nfolders: ["aaa"]\n---\n\n## Summary\nBody\n',
        )


if __name__ == "__main__":
    unittest.main()
