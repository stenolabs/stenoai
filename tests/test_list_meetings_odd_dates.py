"""A note whose date was edited by hand into something that is not a date.

The list sorts by the date. A frontmatter `date: null`, a bare number or a
JSON note with `"processed_at": null` gave a sort key that is no string, the
sort raised, and list-meetings printed nothing: the whole library looked
empty because of one note.
"""

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from click.testing import CliRunner

import simple_recorder
from src.config import Config


def _run(tmp):
    cfg = Config(config_path=Path(tmp) / "config.json")
    with mock.patch("src.config.get_config", return_value=cfg), \
         mock.patch.dict("os.environ", {"STENOAI_USER_DATA_DIR": tmp}):
        result = CliRunner().invoke(simple_recorder.list_meetings, [])
    lines = [ln for ln in result.output.splitlines() if ln.strip().startswith("[")]
    return json.loads(lines[-1]) if lines else None


def _md(tmp, stem, title, date_line):
    out = Path(tmp) / "output"
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{stem}_summary.md").write_text(
        f'---\ntitle: "{title}"\n{date_line}\n---\n\n## Summary\n\nbody\n', encoding="utf-8")


class ListMeetingsOddDatesTests(unittest.TestCase):
    def test_one_odd_date_does_not_empty_the_list(self):
        for date_line in ("date: null", "date: 2026", "date: true", "date: [1]"):
            with self.subTest(date_line=date_line), tempfile.TemporaryDirectory() as tmp:
                _md(tmp, "newer", "Newer", 'date: "2026-08-02T10:00:00"')
                _md(tmp, "older", "Older", 'date: "2026-07-01T10:00:00"')
                _md(tmp, "odd", "Odd", date_line)
                listed = _run(tmp) or []
                names = [m["session_info"]["name"] for m in listed]
                # Dated notes keep their order; the odd one comes last, undated:
                # new Date(2026) in the app would read as a day in 1970.
                self.assertEqual(names, ["Newer", "Older", "Odd"])
                self.assertEqual(listed[2]["session_info"]["processed_at"], "")

    def test_a_json_note_with_a_null_date(self):
        with tempfile.TemporaryDirectory() as tmp:
            _md(tmp, "dated", "Dated", 'date: "2026-08-02T10:00:00"')
            out = Path(tmp) / "output"
            (out / "nulled_summary.json").write_text(json.dumps(
                {"session_info": {"name": "Nulled", "processed_at": None}, "summary": "s"}), encoding="utf-8")
            listed = _run(tmp) or []
            self.assertEqual([m["session_info"]["name"] for m in listed], ["Dated", "Nulled"])
            self.assertEqual(listed[1]["session_info"]["processed_at"], "")

    def test_a_json_note_with_a_number_for_a_date(self):
        with tempfile.TemporaryDirectory() as tmp:
            _md(tmp, "dated", "Dated", 'date: "2026-08-02T10:00:00"')
            (Path(tmp) / "output" / "num_summary.json").write_text(json.dumps(
                {"session_info": {"name": "Num", "processed_at": 2026}, "summary": "s"}), encoding="utf-8")
            listed = _run(tmp) or []
            self.assertEqual([m["session_info"]["name"] for m in listed], ["Dated", "Num"])
            self.assertEqual(listed[1]["session_info"]["processed_at"], "")


if __name__ == "__main__":
    unittest.main()
