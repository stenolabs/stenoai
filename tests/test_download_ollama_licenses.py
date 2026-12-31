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
DOCKERFILE = (
    "ARG GOVERSION=1.24\nARG VULKANVERSION=1.4.300.1\nFROM base\n"
    "        && for lib in \\\n"
    "            /usr/lib64/libgomp.so* \\\n"
    "            /opt/rh/gcc-toolset-11/root/usr/lib64/libgomp.so* \\\n"
)
GPL3 = "GNU GENERAL PUBLIC LICENSE\nVersion 3\n"
RUNTIME = "GCC RUNTIME LIBRARY EXCEPTION\nVersion 3.1\n"
LLVM = "Apache License v2.0 with LLVM Exceptions\n"
RELEASE_YAML = (
    "      - run: |\n"
    '          Invoke-WebRequest -Uri "https://github.com/mstorsjo/llvm-mingw/releases/download/20240619/'
    'llvm-mingw-20240619-ucrt-x86_64.zip" -OutFile x.zip\n'
)
BUILD_LLVM = "#!/bin/sh\n: ${LLVM_VERSION:=llvmorg-18.1.8}\n"
BUILD_MINGW = "#!/bin/sh\n: ${MINGW_W64_VERSION:=" + "7c9cfe6708cafc83c14a2654308b2db62b126eae" + "}\n"
WINPTHREADS = "Copyright (c) 2011 mingw-w64 project\n\nPermission is hereby granted, free of charge\n"
MLX_CMAKE = (
    "  set(METAL_CPP_URL\n      https://developer.apple.com/metal/cpp/files/metal-cpp_26.zip)\n"
    "FetchContent_Declare(\n  json\n  URL https://github.com/nlohmann/json/releases/download/v3.11.3/json.tar.xz)\n"
    "  FetchContent_Declare(\n    fmt\n    GIT_REPOSITORY https://github.com/fmtlib/fmt.git\n    GIT_TAG 12.1.0\n"
)
GOMP = b"\x7fELF\0\0libgomp.so.1.0.0-8.5.0-28.el8_10.alma.1.x86_64.debug\0\0"
APACHE = "                                 Apache License\n...\nEND OF TERMS AND CONDITIONS\n"


def _metal_zip():
    import io
    import zipfile

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("metal-cpp/LICENSE.txt", APACHE)
        z.writestr("metal-cpp/README.md", "readme")
    return buf.getvalue()


def _licence_part():
    source = (REPO / "scripts/download-ollama.sh").read_text()
    return source[source.index(START):source.index(END)]


@unittest.skipUnless(os.name == "posix" and shutil.which("bash"), "needs bash")
class DownloadOllamaLicensesTests(unittest.TestCase):
    def run_part(self, system, served, before=None, gomp=GOMP, hide=()):
        """Run the part in a temp bin/ with curl serving ``served`` (URL suffix -> text)."""
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        fake = tmp / "fakebin"
        fake.mkdir()
        files = tmp / "served"
        files.mkdir()
        table = []
        for i, (suffix, text) in enumerate(served.items()):
            if isinstance(text, bytes):
                (files / str(i)).write_bytes(text)
            else:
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
        if gomp is not None:
            for name, data in (gomp if isinstance(gomp, dict) else {"lib/ollama/libgomp.so.1.0.0": gomp}).items():
                (work / name).parent.mkdir(parents=True, exist_ok=True)
                (work / name).write_bytes(data)
        for text, content in (before or {}).items():
            (work / "licenses" / text).parent.mkdir(parents=True, exist_ok=True)
            (work / "licenses" / text).write_text(content)
        path = os.environ["PATH"]
        if hide:
            # The PATH of this machine, with each folder that holds a tool in
            # ``hide`` replaced by a folder of links to its other tools, in the
            # same place. Other folders stay as they are: on macOS a PATH folder
            # can hold entries a user may not read, and a wrapper elsewhere in
            # it may run a tool by name.
            kept = []
            for n, d in enumerate(filter(None, path.split(os.pathsep))):
                if not any(os.path.isfile(os.path.join(d, name)) for name in hide):
                    kept.append(d)
                    continue
                sysbin = tmp / f"sysbin{n}"
                sysbin.mkdir()
                kept.append(str(sysbin))
                try:
                    names = sorted(os.listdir(d))
                except OSError:
                    continue
                for name in names:
                    tool = os.path.join(d, name)
                    link = sysbin / name
                    # os.path.isfile and os.access return False where Path.is_file
                    # would raise on an entry this user may not read.
                    if name in hide or link.is_symlink() or not os.path.isfile(tool) or not os.access(tool, os.X_OK):
                        continue
                    link.symlink_to(os.path.realpath(tool))
            path = os.pathsep.join(kept)
        env = {**os.environ, "PATH": f"{fake}{os.pathsep}{path}", "CURL_LOG": str(tmp / "curl.log")}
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
            "gcc/releases/gcc-8.5.0/COPYING3": GPL3,
            "gcc/releases/gcc-8.5.0/COPYING.RUNTIME": RUNTIME,
            "ollama/v9.9.9/.github/workflows/release.yaml": RELEASE_YAML,
            "llvm-mingw/20240619/build-llvm.sh": BUILD_LLVM,
            "llvm-mingw/20240619/build-mingw-w64.sh": BUILD_MINGW,
            "llvm-project/llvmorg-18.1.8/libcxx/LICENSE.TXT": LLVM,
            "llvm-project/llvmorg-18.1.8/libunwind/LICENSE.TXT": LLVM,
            "llvm-project/llvmorg-18.1.8/openmp/LICENSE.TXT": LLVM,
            "llvm-project/llvmorg-18.1.8/libcxxabi/LICENSE.TXT": LLVM,
            "llvm-project/llvmorg-18.1.8/compiler-rt/LICENSE.TXT": LLVM,
            "COPYING.MinGW-w64-runtime/COPYING.MinGW-w64-runtime.txt": "MinGW-w64 runtime licensing\n",
            "mlx/abc123/ACKNOWLEDGMENTS.md": "# Third-Party Software\n\n## PocketFFT\n",
            "mingw-w64/7c9cfe6708cafc83c14a2654308b2db62b126eae/mingw-w64-libraries/winpthreads/COPYING": WINPTHREADS,
            "mlx/abc123/CMakeLists.txt": MLX_CMAKE,
            "fmtlib/fmt/12.1.0/LICENSE": "Permission is hereby granted, free of charge\n",
            "nlohmann/json/v3.11.3/LICENSE.MIT": MIT,
            "metal/cpp/files/metal-cpp_26.zip": _metal_zip(),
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

    def test_linux_takes_gcc_texts_for_the_libgomp_in_the_archive(self):
        result, lic, log = self.run_part("Linux", self.served())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((lic / "gcc/COPYING3").read_text(), GPL3)
        self.assertEqual((lic / "gcc/COPYING.RUNTIME").read_text(), RUNTIME)
        self.assertEqual((lic / "gcc/VERSION").read_text().strip(),
                         "gcc-8.5.0-28.el8_10.alma.1 (source RPM gcc-8.5.0-28.el8_10.alma.1.src.rpm)")
        self.assertIn("gcc/releases/gcc-8.5.0/COPYING3", log)
        self.assertNotIn("llvm", log)
        two = {"lib/ollama/libgomp.so.1.0.0": GOMP, "lib/ollama/vulkan/libgomp.so.1": GOMP}
        result, lic, _ = self.run_part("Linux", self.served(), gomp=two)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_libgomp_without_one_package_name_stops(self):
        other = b"libgomp.so.1.0.0-8.5.0-31.el8_10.alma.1.x86_64.debug"
        for gomp in (None, b"\x7fELF stripped", GOMP + other,
                     {"lib/ollama/libgomp.so.1.0.0": GOMP, "lib/ollama/vulkan/libgomp.so.1": other},
                     {"lib/ollama/libgomp.so.1.0.0": GOMP, "lib/ollama/vulkan/libgomp.so.1": b"stripped"}):
            with self.subTest(gomp=gomp):
                result, lic, _ = self.run_part("Linux", self.served(), gomp=gomp)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("libgomp", result.stderr)
                self.assertFalse((lic / "gcc/VERSION").exists())

    def test_windows_takes_llvm_mingw_runtime_texts(self):
        result, lic, log = self.run_part("MINGW64_NT-10.0", self.served())
        self.assertEqual(result.returncode, 0, result.stderr)
        for part in ("libcxx", "libcxxabi", "libunwind", "openmp", "compiler-rt"):
            self.assertEqual((lic / f"llvm/{part}-LICENSE.TXT").read_text(), LLVM)
        self.assertEqual((lic / "llvm/VERSION").read_text().strip(), "llvmorg-18.1.8")
        self.assertEqual((lic / "llvm-mingw/COPYING.winpthreads").read_text(), WINPTHREADS)
        self.assertEqual((lic / "llvm-mingw/COPYING.MinGW-w64-runtime.txt").read_text(), "MinGW-w64 runtime licensing\n")
        self.assertIn("20240619", (lic / "llvm-mingw/VERSION").read_text())
        self.assertFalse((lic / "gcc").exists())
        self.assertNotIn("metal", log)

    def test_macos_takes_what_mlx_builds_in(self):
        result, lic, log = self.run_part("Darwin", self.served())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((lic / "metal-cpp/LICENSE.txt").read_text(), APACHE)
        self.assertEqual((lic / "metal-cpp/VERSION").read_text().strip(), "metal-cpp_26.zip")
        self.assertEqual((lic / "fmt/VERSION").read_text().strip(), "12.1.0")
        self.assertEqual((lic / "nlohmann-json/LICENSE.MIT").read_text(), MIT)
        self.assertEqual((lic / "mlx/ACKNOWLEDGMENTS.md").read_text(), "# Third-Party Software\n\n## PocketFFT\n")
        self.assertIn("fmtlib/fmt/12.1.0/LICENSE", log)
        self.assertFalse((lic / "gcc").exists())

    def test_build_pins_that_are_not_plain_stop(self):
        for system, key, text in (
            ("MINGW64_NT-10.0", "llvm-mingw/20240619/build-llvm.sh", ": ${LLVM_VERSION:=main}\n"),
            ("Darwin", "mlx/abc123/CMakeLists.txt", MLX_CMAKE.replace("GIT_TAG 12.1.0", "GIT_TAG ../x")),
            ("Darwin", "mlx/abc123/CMakeLists.txt", MLX_CMAKE.replace("GIT_TAG 12.1.0", "GIT_TAG 12.1.0-rc1")),
            ("Darwin", "mlx/abc123/CMakeLists.txt", MLX_CMAKE.replace("metal-cpp_26.zip", "metal-cpp_26.zip/x")),
            ("Darwin", "mlx/abc123/CMakeLists.txt", MLX_CMAKE.replace("download/v3.11.3/", "download/v3.1 1.3/")),
        ):
            with self.subTest(system=system):
                result, _, _ = self.run_part(system, self.served(**{key: text}))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Unexpected value", result.stderr)

    def test_metal_cpp_licence_is_read_without_unzip(self):
        result, lic, _ = self.run_part("Darwin", self.served(), hide=("unzip",))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((lic / "metal-cpp/LICENSE.txt").read_text(), APACHE)

    def test_a_metal_cpp_zip_without_its_licence_stops(self):
        import io
        import zipfile

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("metal-cpp/README.md", "readme")
        result, lic, _ = self.run_part("Darwin", self.served(**{"metal/cpp/files/metal-cpp_26.zip": buf.getvalue()}))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((lic / "metal-cpp/LICENSE.txt").exists())

    def test_quoted_cmake_values_are_read(self):
        quoted = MLX_CMAKE.replace("GIT_TAG 12.1.0", 'GIT_TAG "12.1.0"').replace(
            "https://developer.apple.com/metal/cpp/files/metal-cpp_26.zip)",
            '"https://developer.apple.com/metal/cpp/files/metal-cpp_26.zip")')
        result, lic, _ = self.run_part("Darwin", self.served(**{"mlx/abc123/CMakeLists.txt": quoted}))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((lic / "fmt/VERSION").read_text().strip(), "12.1.0")
        self.assertEqual((lic / "metal-cpp/VERSION").read_text().strip(), "metal-cpp_26.zip")

    def test_a_truncated_metal_cpp_licence_stops(self):
        import io
        import zipfile

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("metal-cpp/LICENSE.txt", "                                 Apache License\n(cut)")
        result, lic, _ = self.run_part("Darwin", self.served(**{"metal/cpp/files/metal-cpp_26.zip": buf.getvalue()}))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((lic / "metal-cpp/LICENSE.txt").exists())

    def test_every_text_the_bundle_guard_requires_is_written(self):
        from scripts.license_bundle_guard import REQUIRED_LICENSES

        for system, platform, binary in (("Linux", "linux", "ollama"), ("MINGW64_NT-10.0", "win32", "ollama.exe"),
                                         ("Darwin", "darwin", "ollama")):
            with self.subTest(platform=platform):
                result, lic, _ = self.run_part(system, self.served())
                self.assertEqual(result.returncode, 0, result.stderr)
                for text in REQUIRED_LICENSES[platform][binary]:
                    self.assertTrue((lic / text).is_file() and (lic / text).stat().st_size, text)

    def test_mlx_c_version_is_recorded(self):
        result, lic, _ = self.run_part("Darwin", self.served())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((lic / "mlx-c/VERSION").read_text().strip(), "def456")


if __name__ == "__main__":
    unittest.main()
