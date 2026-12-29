"""The licence part of scripts/download-ollama.sh (#604, #695), with curl faked."""

import os
import shutil
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
START = "# Ollama's release archives include no licence texts"
END = "# Ollama's darwin tarball is universal"

MIT = "MIT License\n\nCopyright (c) test\n"
VULKAN_LICENSE_MD = "Copyright 2015-2023 The Khronos Group Inc.\n\n- `Apache-2.0`\n- `MIT`\n"
VULKAN_MIT = "MIT License\n\nCopyright (c) 2015-2023 The Khronos Group Inc.\n"
DOCKERFILE = "ARG GOVERSION=1.24\nARG VULKANVERSION=1.4.300.1\nFROM base\n"


def _licence_part():
    source = (REPO / "scripts/download-ollama.sh").read_text()
    return source[source.index(START):source.index(END)]


@unittest.skipUnless(os.name == "posix" and shutil.which("bash"), "needs bash")
class DownloadOllamaLicensesTests(unittest.TestCase):
    def run_part(self, system, served, before=None):
        """Run the part in a temp bin/ with curl serving ``served`` (URL suffix -> text)."""
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        fake = tmp / "fakebin"
        fake.mkdir()
        files = tmp / "served"
        files.mkdir()
        table = []
        for i, (suffix, text) in enumerate(served.items()):
            (files / str(i)).write_text(text)
            table.append(f'  *"{suffix}") src="{files / str(i)}" ;;')
        (fake / "curl").write_text(textwrap.dedent("""\
            #!/bin/bash
            out=""; url=""; fmt=""
            while [ $# -gt 0 ]; do
              case "$1" in
                -o) out="$2"; shift 2 ;;
                -w) fmt="$2"; shift 2 ;;
                --retry|--retry-delay) shift 2 ;;
                -*) shift ;;
                *) url="$1"; shift ;;
              esac
            done
            echo "$url" >> "$CURL_LOG"
            case "$url" in
            """) + "\n".join(table) + textwrap.dedent("""
              *) if [ -n "$fmt" ]; then printf 404; exit 0; fi; exit 22 ;;
            esac
            if [ -n "$fmt" ]; then printf 200; exit 0; fi
            if [ -n "$out" ]; then cp "$src" "$out"; else cat "$src"; fi
            """))
        (fake / "uname").write_text(f"#!/bin/sh\necho {system}\n")
        for f in fake.iterdir():
            f.chmod(0o755)
        script = tmp / "part.sh"
        script.write_text('set -e\nOLLAMA_VERSION="v9.9.9"\n' + _licence_part())
        work = tmp / "bin"
        work.mkdir()
        for text, content in (before or {}).items():
            (work / "licenses" / text).parent.mkdir(parents=True, exist_ok=True)
            (work / "licenses" / text).write_text(content)
        env = {**os.environ, "PATH": f"{fake}{os.pathsep}{os.environ['PATH']}", "CURL_LOG": str(tmp / "curl.log")}
        result = subprocess.run(["bash", str(script)], cwd=work, env=env, capture_output=True, text=True)
        log = (tmp / "curl.log").read_text() if (tmp / "curl.log").exists() else ""
        return result, work / "licenses", log

    def served(self, **extra):
        base = {
            "ollama/v9.9.9/LICENSE": MIT,
            "ollama/v9.9.9/LLAMA_CPP_VERSION": "b1234\n",
            "ollama/v9.9.9/MLX_VERSION": "abc123\n",
            "ollama/v9.9.9/MLX_C_VERSION": "def456\n",
            "llama.cpp/b1234/LICENSE": MIT,
            "llama.cpp/b1234/licenses/LICENSE-jsonhpp": MIT,
            "llama.cpp/b1234/vendor/cpp-httplib/LICENSE": MIT,
            "mlx/abc123/LICENSE": MIT,
            "mlx-c/def456/LICENSE": MIT,
            "ollama/v9.9.9/Dockerfile": DOCKERFILE,
            "Vulkan-Headers/vulkan-sdk-1.4.300.0/LICENSE.md": VULKAN_LICENSE_MD,
            "Vulkan-Headers/vulkan-sdk-1.4.300.0/LICENSES/MIT.txt": VULKAN_MIT,
        }
        base.update(extra)
        return base

    def test_linux_takes_llama_cpp_texts_at_ollamas_pin(self):
        result, lic, log = self.run_part("Linux", self.served())
        self.assertEqual(result.returncode, 0, result.stderr)
        for text in ("ollama/LICENSE", "llama.cpp/LICENSE", "llama.cpp/LICENSE-jsonhpp",
                     "llama.cpp/LICENSE-cpp-httplib"):
            self.assertEqual((lic / text).read_text(), MIT, text)
        self.assertEqual((lic / "llama.cpp/VERSION").read_text().strip(), "b1234")
        self.assertIn("ggml-org/llama.cpp/b1234/LICENSE", log)
        self.assertFalse((lic / "mlx").exists())
        self.assertNotIn("MLX_VERSION", log)

    def test_linux_takes_vulkan_hpp_texts_at_ollamas_vulkan_sdk(self):
        # libggml-vulkan.so builds in Vulkan-Hpp from the SDK headers Ollama's
        # Dockerfile installs. SDK 1.4.300.1 has no tag of its own here, so its
        # headers are those of 1.4.300.0.
        result, lic, log = self.run_part("Linux", self.served())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((lic / "vulkan-hpp/LICENSE.md").read_text(), VULKAN_LICENSE_MD)
        self.assertEqual((lic / "vulkan-hpp/LICENSE-MIT").read_text(), VULKAN_MIT)
        self.assertEqual((lic / "vulkan-hpp/VERSION").read_text().strip(), "vulkan-sdk-1.4.300.0")
        self.assertIn("ollama/ollama/v9.9.9/Dockerfile", log)
        self.assertIn("Vulkan-Headers/vulkan-sdk-1.4.300.0/LICENSES/MIT.txt", log)

    def test_an_sdk_update_with_its_own_headers_tag_uses_it(self):
        own = "Copyright 2015-2025 The Khronos Group Inc.\n\n- `Apache-2.0`\n- `MIT`\n"
        result, lic, log = self.run_part("Linux", self.served(**{
            "Vulkan-Headers/vulkan-sdk-1.4.300.1/LICENSE.md": own,
            "Vulkan-Headers/vulkan-sdk-1.4.300.1/LICENSES/MIT.txt": VULKAN_MIT,
        }))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((lic / "vulkan-hpp/LICENSE.md").read_text(), own)
        self.assertEqual((lic / "vulkan-hpp/VERSION").read_text().strip(), "vulkan-sdk-1.4.300.1")
        self.assertNotIn("vulkan-sdk-1.4.300.0", log)

    def test_macos_has_no_vulkan(self):
        result, lic, log = self.run_part("Darwin", self.served())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((lic / "vulkan-hpp").exists())
        self.assertNotIn("Vulkan-Headers", log)

    def test_a_vulkan_sdk_version_that_is_not_plain_stops(self):
        for line in ("ARG VULKANVERSION=1.4.321.1/../x", "ARG VULKANVERSION=", "ARG OTHER=1"):
            with self.subTest(line=line):
                result, lic, log = self.run_part("Linux", self.served(**{"ollama/v9.9.9/Dockerfile": line + "\n"}))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("VULKANVERSION", result.stderr)
                self.assertFalse((lic / "vulkan-hpp/LICENSE.md").exists())
                self.assertNotIn("Vulkan-Headers", log)

    def test_macos_adds_mlx_and_mlx_c(self):
        result, lic, _ = self.run_part("Darwin", self.served())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((lic / "mlx/LICENSE").read_text(), MIT)
        self.assertEqual((lic / "mlx-c/LICENSE").read_text(), MIT)
        self.assertEqual((lic / "mlx/VERSION").read_text().strip(), "abc123")

    def test_a_pin_that_is_not_a_plain_tag_stops(self):
        result, lic, _ = self.run_part("Linux", self.served(**{"ollama/v9.9.9/LLAMA_CPP_VERSION": "../evil\n"}))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Unexpected LLAMA_CPP_VERSION", result.stderr)
        self.assertFalse((lic / "llama.cpp/LICENSE").exists())

    def test_a_text_that_is_not_the_expected_licence_leaves_nothing(self):
        result, lic, _ = self.run_part("Linux", self.served(**{"llama.cpp/b1234/LICENSE": "404: Not Found"}))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((lic / "llama.cpp/LICENSE").exists())

    def test_a_failed_download_stops(self):
        served = self.served()
        del served["llama.cpp/b1234/vendor/cpp-httplib/LICENSE"]
        result, lic, _ = self.run_part("Linux", served)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((lic / "llama.cpp/LICENSE-cpp-httplib").exists())

    def test_a_failed_pin_download_stops(self):
        served = self.served()
        del served["ollama/v9.9.9/LLAMA_CPP_VERSION"]
        result, lic, log = self.run_part("Linux", served)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Could not read LLAMA_CPP_VERSION", result.stderr)
        self.assertNotIn("ggml-org", log)

    def test_dot_pins_are_refused(self):
        for pin in (".", "..", ".hidden"):
            with self.subTest(pin=pin):
                result, _, _ = self.run_part("Linux", self.served(**{"ollama/v9.9.9/LLAMA_CPP_VERSION": pin}))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Unexpected LLAMA_CPP_VERSION", result.stderr)

    def test_texts_of_an_earlier_run_do_not_survive_a_failed_one(self):
        served = self.served()
        del served["ollama/v9.9.9/LLAMA_CPP_VERSION"]
        old = {"llama.cpp/LICENSE": MIT, "llama.cpp/LICENSE-jsonhpp": MIT, "mlx/LICENSE": MIT,
               "vulkan-hpp/LICENSE.md": VULKAN_LICENSE_MD}
        result, lic, _ = self.run_part("Darwin", served, before=old)
        self.assertNotEqual(result.returncode, 0)
        for text in old:
            self.assertFalse((lic / text).exists(), text)

    def test_mlx_c_version_is_recorded(self):
        result, lic, _ = self.run_part("Darwin", self.served())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((lic / "mlx-c/VERSION").read_text().strip(), "def456")


if __name__ == "__main__":
    unittest.main()
