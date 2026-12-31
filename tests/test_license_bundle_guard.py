import re
import tempfile
import unittest
from pathlib import Path

from scripts.license_bundle_guard import (
    PORTED_CODE_LICENSES,
    REPO_LICENSES,
    REQUIRED_LICENSES,
    ported_code_license_datas,
    reject_gpl_libraries,
    require_licenses,
    require_repo_licenses,
)


class LicenseBundleGuardTests(unittest.TestCase):
    def _bin(self, platform):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        bin_dir = Path(tmp.name)
        for binary, texts in REQUIRED_LICENSES[platform].items():
            (bin_dir / binary).write_bytes(b"binary")
            for text in texts:
                path = bin_dir / "licenses" / text
                if text.endswith("/"):
                    path = path / "Some-Library.txt"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("licence", encoding="utf-8")
        return bin_dir

    def test_each_missing_or_empty_text_stops_the_build(self):
        for platform, binaries in REQUIRED_LICENSES.items():
            for binary, text in ((b, t) for b, texts in binaries.items() for t in texts):
                with self.subTest(platform=platform, text=text):
                    bin_dir = self._bin(platform)
                    require_licenses(bin_dir, platform=platform)

                    path = bin_dir / "licenses" / text
                    if text.endswith("/"):
                        path = path / "Some-Library.txt"
                    path.write_bytes(b"")
                    with self.assertRaisesRegex(SystemExit, text):
                        require_licenses(bin_dir, platform=platform)

                    path.unlink()
                    script = "build-diarize-sidecar.sh" if binary == "steno-diarize" else "download-ollama.sh"
                    with self.assertRaisesRegex(SystemExit, script):
                        require_licenses(bin_dir, platform=platform)

    def test_a_binary_that_is_not_there_needs_no_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            for platform in REQUIRED_LICENSES:
                require_licenses(Path(tmp), platform=platform)

    def test_the_native_libraries_need_their_texts(self):
        for platform in ("darwin", "linux", "win32"):
            ollama = next(t for b, t in REQUIRED_LICENSES[platform].items() if b.startswith("ollama"))
            self.assertIn("llama.cpp/LICENSE", ollama)
        self.assertIn("mlx/LICENSE", REQUIRED_LICENSES["darwin"]["ollama"])
        self.assertIn("mlx-c/LICENSE", REQUIRED_LICENSES["darwin"]["ollama"])
        # Vulkan-Hpp is compiled into libggml-vulkan.so, which only Linux ships.
        self.assertIn("vulkan-hpp/LICENSE.md", REQUIRED_LICENSES["linux"]["ollama"])
        self.assertIn("vulkan-hpp/LICENSE-MIT", REQUIRED_LICENSES["linux"]["ollama"])
        for platform, binary in (("win32", "ollama.exe"), ("darwin", "ollama")):
            for text in ("vulkan-hpp/LICENSE.md", "vulkan-hpp/LICENSE-MIT"):
                self.assertNotIn(text, REQUIRED_LICENSES[platform][binary])
        # Compiler runtimes and built-in libraries of the Ollama archive (#695).
        self.assertIn("gcc/COPYING3", REQUIRED_LICENSES["linux"]["ollama"])
        self.assertIn("gcc/COPYING.RUNTIME", REQUIRED_LICENSES["linux"]["ollama"])
        for text in ("llvm/libcxx-LICENSE.TXT", "llvm/libcxxabi-LICENSE.TXT", "llvm/libunwind-LICENSE.TXT",
                     "llvm/openmp-LICENSE.TXT", "llvm/compiler-rt-LICENSE.TXT",
                     "llvm-mingw/COPYING.winpthreads", "llvm-mingw/COPYING.MinGW-w64-runtime.txt"):
            self.assertIn(text, REQUIRED_LICENSES["win32"]["ollama.exe"])
        for text in ("metal-cpp/LICENSE.txt", "fmt/LICENSE", "nlohmann-json/LICENSE.MIT", "mlx/ACKNOWLEDGMENTS.md"):
            self.assertIn(text, REQUIRED_LICENSES["darwin"]["ollama"])
        self.assertEqual(
            REQUIRED_LICENSES["darwin"]["steno-diarize"],
            ("fluidaudio/LICENSE", "fluidaudio/ThirdPartyLicenses/"),
        )

    def test_a_directory_of_texts_needs_a_text_in_it(self):
        bin_dir = self._bin("darwin")
        third_party = bin_dir / "licenses/fluidaudio/ThirdPartyLicenses"
        (third_party / "Some-Library.txt").unlink()
        (third_party / "sub").mkdir()
        with self.assertRaisesRegex(SystemExit, "ThirdPartyLicenses"):
            require_licenses(bin_dir, platform="darwin")
        (third_party / ".DS_Store").write_bytes(b"finder")
        with self.assertRaisesRegex(SystemExit, "ThirdPartyLicenses"):
            require_licenses(bin_dir, platform="darwin")
        (third_party / "sub/Other.txt").write_text("licence", encoding="utf-8")
        require_licenses(bin_dir, platform="darwin")

    def test_a_missing_directory_or_a_file_in_its_place_stops_the_build(self):
        bin_dir = self._bin("darwin")
        third_party = bin_dir / "licenses/fluidaudio/ThirdPartyLicenses"
        (third_party / "Some-Library.txt").unlink()
        third_party.rmdir()
        with self.assertRaisesRegex(SystemExit, "build-diarize-sidecar.sh"):
            require_licenses(bin_dir, platform="darwin")
        third_party.write_text("licence", encoding="utf-8")
        with self.assertRaisesRegex(SystemExit, "ThirdPartyLicenses"):
            require_licenses(bin_dir, platform="darwin")

    def test_the_silero_licence_sits_beside_the_weights(self):
        text = (Path(__file__).resolve().parents[1] / "src/data/silero_vad.LICENSE").read_text()
        self.assertTrue(text.startswith("MIT License"))
        self.assertIn("Silero Team", text)

    def test_a_gpl_library_stops_the_build(self):
        for name in (
            "libreadline.so.8", "libhistory.so.8.2", "libgdbm.so.6", "libgdbm_compat.so.4",
            "libdb-5.3.so", "some.libs/libreadline.so", "usr/lib/libindicator3.so.7", "libappindicator3.so.1",
            "libayatana-indicator3.so.7", "libdb_cxx-5.3.so", "some.libs/libreadline-1234abcd.so.8.2",
            "libreadline-040039e1-0352e75f.so.8", "libdb-5.3-1234abcd.so",
        ):
            with self.subTest(name=name), self.assertRaisesRegex(SystemExit, name):
                reject_gpl_libraries(["libz.so.1", name])

    def test_other_libraries_pass(self):
        reject_gpl_libraries([
            "libpython3.11.so.1.0", "libtinfo.so.6", "libdbus-1.so.3", "libgomp-cb35b7ff.so.1.0.0",
            "python3.11/lib-dynload/_sqlite3.cpython-311-x86_64-linux-gnu.so", "ollama/lib/ollama/libggml-base.so",
        ])


class PortedCodeLicenseTests(unittest.TestCase):
    """Licences of code taken over from other projects (#695)."""

    def test_repository_has_every_text(self):
        repo = Path(__file__).resolve().parent.parent
        datas = ported_code_license_datas(repo)
        self.assertEqual(sorted(dest for _src, dest in datas), sorted(
            str(Path("licenses", rel).parent) for rel in PORTED_CODE_LICENSES
        ))

    def test_missing_or_empty_text_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for rel in PORTED_CODE_LICENSES:
                (root / "licenses" / rel).parent.mkdir(parents=True, exist_ok=True)
                (root / "licenses" / rel).write_text("text")
            self.assertEqual(len(ported_code_license_datas(root)), len(PORTED_CODE_LICENSES))
            for rel in PORTED_CODE_LICENSES:
                path = root / "licenses" / rel
                path.write_text("")
                with self.assertRaises(SystemExit) as ctx:
                    ported_code_license_datas(root)
                self.assertIn(rel, str(ctx.exception))
                path.unlink()
                with self.assertRaises(SystemExit):
                    ported_code_license_datas(root)
                path.write_text("text")

    def test_notices_name_every_text(self):
        repo = Path(__file__).resolve().parent.parent
        notices = (repo / "THIRD_PARTY_NOTICES.md").read_text(encoding="utf-8")
        for rel in PORTED_CODE_LICENSES:
            self.assertIn(f"`licenses/{rel}`", notices)

    def test_spec_bundles_them(self):
        repo = Path(__file__).resolve().parent.parent
        lines = (repo / "stenoai.spec").read_text(encoding="utf-8").splitlines()
        self.assertIn("datas += ported_code_license_datas(Path(SPECPATH))", [line.strip() for line in lines])


class RepoLicenseGuardTests(unittest.TestCase):
    def test_the_inventory_names_the_npm_licences(self):
        # The tests below run once per entry, so an emptied inventory would pass them.
        self.assertIn("licenses/THIRD_PARTY_JS.txt", REPO_LICENSES)
        self.assertIn("licenses:js", REPO_LICENSES["licenses/THIRD_PARTY_JS.txt"])

    def test_the_checked_in_texts_exist(self):
        require_repo_licenses(Path(__file__).resolve().parent.parent)

    def test_each_missing_or_empty_text_stops_the_build(self):
        for text, command in REPO_LICENSES.items():
            with self.subTest(text=text):
                tmp = tempfile.TemporaryDirectory()
                self.addCleanup(tmp.cleanup)
                root = Path(tmp.name)
                for other in REPO_LICENSES:
                    (root / other).parent.mkdir(parents=True, exist_ok=True)
                    (root / other).write_text("licence", encoding="utf-8")
                require_repo_licenses(root)

                (root / text).write_bytes(b"")
                with self.assertRaisesRegex(SystemExit, re.escape(text)):
                    require_repo_licenses(root)
                (root / text).unlink()
                with self.assertRaisesRegex(SystemExit, re.escape(command)):
                    require_repo_licenses(root)


if __name__ == "__main__":
    unittest.main()
