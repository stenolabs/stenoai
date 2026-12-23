import tempfile
import unittest
from pathlib import Path

from scripts.license_bundle_guard import REQUIRED_LICENSES, require_licenses


class LicenseBundleGuardTests(unittest.TestCase):
    def _bin(self, platform):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        bin_dir = Path(tmp.name)
        for binary, texts in REQUIRED_LICENSES[platform].items():
            (bin_dir / binary).write_bytes(b"binary")
            for text in texts:
                path = bin_dir / "licenses" / text
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("licence", encoding="utf-8")
        return bin_dir

    def test_each_missing_or_empty_text_stops_the_build(self):
        for platform, binaries in REQUIRED_LICENSES.items():
            for text in (text for texts in binaries.values() for text in texts):
                with self.subTest(platform=platform, text=text):
                    bin_dir = self._bin(platform)
                    require_licenses(bin_dir, platform=platform)

                    path = bin_dir / "licenses" / text
                    path.write_bytes(b"")
                    with self.assertRaisesRegex(SystemExit, text):
                        require_licenses(bin_dir, platform=platform)

                    path.unlink()
                    with self.assertRaisesRegex(SystemExit, "download-ollama.sh"):
                        require_licenses(bin_dir, platform=platform)

    def test_a_binary_that_is_not_there_needs_no_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            for platform in REQUIRED_LICENSES:
                require_licenses(Path(tmp), platform=platform)


if __name__ == "__main__":
    unittest.main()
