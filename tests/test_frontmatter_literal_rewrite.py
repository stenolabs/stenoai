"""Frontmatter rewrites write the new value literally.

The date and title values go through re.sub as a function, so a backslash in
them is neither read as a group reference nor collapsed, and only the
frontmatter's own line is rewritten.
"""
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from click.testing import CliRunner

import simple_recorder


class PatchSummaryDateTests(unittest.TestCase):
    def test_backslash_in_date_is_written_escaped(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            note.write_text('---\ntitle: "A"\ndate: "old"\n---\nBody\n', encoding="utf-8")
            self.assertTrue(simple_recorder._patch_summary_date(note, "2026\\1"))
            self.assertEqual(
                note.read_text(encoding="utf-8"),
                '---\ntitle: "A"\ndate: "2026\\\\1"\n---\nBody\n',
            )

    def test_line_breaks_in_the_value_cannot_end_the_frontmatter(self):
        from src.frontmatter import split_frontmatter

        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            note.write_text(
                '---\ndate: "old"\nduration_seconds: 5\n---\nBody\n', encoding="utf-8"
            )
            self.assertTrue(simple_recorder._patch_summary_date(note, "2026-01-01\r\n---\nx"))
            parts = split_frontmatter(note.read_text(encoding="utf-8"))
        self.assertEqual(parts.body, "Body\n")
        self.assertEqual(
            parts.frontmatter, 'date: "2026-01-01 --- x"\nduration_seconds: 5'
        )

    def test_date_line_in_the_body_is_not_a_frontmatter_date(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            original = '---\ntitle: "A"\n---\nBody\ndate: keep me\n'
            note.write_text(original, encoding="utf-8")
            self.assertFalse(simple_recorder._patch_summary_date(note, "2026-01-01"))
            self.assertEqual(note.read_text(encoding="utf-8"), original)


class RegenTitleTests(unittest.TestCase):
    def _run(self, note: Path, title: str):
        pipeline = mock.MagicMock()
        pipeline.summarizer.generate_title.return_value = title
        with mock.patch.object(simple_recorder, "MeetingPipeline", return_value=pipeline), \
             mock.patch.object(simple_recorder, "_set_call_context"), \
             mock.patch.object(simple_recorder, "resolve_persisted_output_language", return_value="en"), \
             mock.patch("src.config.get_config"):
            return CliRunner().invoke(simple_recorder.cli, ["regen-title", str(note)])

    def test_title_with_backslash_is_written_escaped(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            note.write_text(
                '---\ntitle: "Old"\n---\n\n## Summary\n\nWe met.\n',
                encoding="utf-8",
            )
            result = self._run(note, "Q3 \\1 plan")
            self.assertEqual(result.exit_code, 0, result.output)
            self.assertIn('title: "Q3 \\\\1 plan"\n', note.read_text(encoding="utf-8"))

    def test_only_the_frontmatter_title_line_is_rewritten(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            note.write_text(
                '---\ntitle: "Old"\n---\n\n## Summary\n\nWe met.\n\n## My notes\n\ntitle: keep me\n',
                encoding="utf-8",
            )
            result = self._run(note, "New")
            self.assertEqual(result.exit_code, 0, result.output)
            text = note.read_text(encoding="utf-8")
            self.assertTrue(text.startswith('---\ntitle: "New"\n---'), text)
            self.assertIn("\ntitle: keep me\n", text)

    def test_spaced_key_in_frontmatter_is_rewritten_and_the_body_kept(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            note.write_text(
                '---\ntitle : "Old"\n---\n\n## Summary\n\ntitle: keep me\n',
                encoding="utf-8",
            )
            result = self._run(note, "New")
            self.assertEqual(result.exit_code, 0, result.output)
            self.assertEqual(
                note.read_text(encoding="utf-8"),
                '---\ntitle : "New"\n---\n\n## Summary\n\ntitle: keep me\n',
            )


    def test_indented_title_key_is_rewritten_like_the_reader_sees_it(self):
        # _parse_meeting_markdown strips keys, so "  title:" is the title.
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            note.write_text(
                '---\n  title: "Old"\n---\n\n## Summary\n\nWe met.\n',
                encoding="utf-8",
            )
            result = self._run(note, "New")
            self.assertEqual(result.exit_code, 0, result.output)
            self.assertEqual(
                note.read_text(encoding="utf-8"),
                '---\n  title: "New"\n---\n\n## Summary\n\nWe met.\n',
            )
            self.assertEqual(
                simple_recorder._parse_meeting_markdown(note)["session_info"]["name"], "New"
            )

    def test_key_padded_with_unicode_space_is_the_one_rewritten(self):
        # The reader keeps the last key after str.strip(), which also strips
        # a no-break space, so that line is the title it shows.
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            note.write_text(
                '---\ntitle: "First"\n\u00a0title: "Last"\n---\n\n## Summary\n\nWe met.\n',
                encoding="utf-8",
            )
            result = self._run(note, "New")
            self.assertEqual(result.exit_code, 0, result.output)
            self.assertEqual(
                simple_recorder._parse_meeting_markdown(note)["session_info"]["name"], "New"
            )
            self.assertIn('title: "First"\n', note.read_text(encoding="utf-8"))

    def test_rewrite_keeps_where_the_frontmatter_ends(self):
        # An indented key line stops a "---" glued to text from closing the
        # frontmatter early. Dropping the indent on rewrite would move the
        # boundary and push the remaining keys into the body.
        from src.frontmatter import split_frontmatter

        original = (
            '---\n  title: "Old"\nfolders: []\n---# snip\nother: value\n---\n'
            '\n## Summary\n\nWe met.\n'
        )
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            note.write_text(original, encoding="utf-8")
            result = self._run(note, "New")
            self.assertEqual(result.exit_code, 0, result.output)
            after = note.read_text(encoding="utf-8")
        self.assertEqual(split_frontmatter(after).body, split_frontmatter(original).body)
        self.assertEqual(after, original.replace('  title: "Old"', '  title: "New"'))

    def test_note_without_a_title_line_fails_and_is_left_alone(self):
        for original in (
            '---\ndate: "2026-01-01"\n---\n\n## Summary\n\nWe met.\n',
            '## Summary\n\nWe met.\n',
        ):
            with self.subTest(original=original), tempfile.TemporaryDirectory() as tmp_dir:
                note = Path(tmp_dir) / "a_summary.md"
                note.write_text(original, encoding="utf-8")
                result = self._run(note, "New")
                self.assertEqual(result.exit_code, 1, result.output)
                self.assertNotIn("TITLE:", result.output)
                self.assertIn("ERROR", result.output)
                self.assertEqual(note.read_text(encoding="utf-8"), original)


if __name__ == "__main__":
    unittest.main()
