import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from scripts.verify_ollama_gpu_bundle import (
    ollama_gpu_family,
    should_prune_ollama_gpu_path,
    verify_ollama_gpu_bundle,
    verify_ollama_gpu_pruned,
)


class OllamaGpuPathTests(unittest.TestCase):
    def test_recognizes_supported_gpu_directories(self):
        self.assertEqual(ollama_gpu_family("lib/ollama/cuda_v12/libggml-cuda.so"), "cuda")
        self.assertEqual(ollama_gpu_family("lib/ollama/rocm/libggml-hip.so"), "rocm")
        self.assertEqual(ollama_gpu_family("lib/ollama/vulkan/libggml-vulkan.so"), "vulkan")

    def test_does_not_treat_cpu_or_similar_names_as_gpu_payloads(self):
        self.assertIsNone(ollama_gpu_family("lib/ollama/libggml-cpu.so"))
        self.assertIsNone(ollama_gpu_family("lib/ollama/vulkanish/library.so"))

    def test_windows_prunes_gpu_payloads_only(self):
        self.assertTrue(
            should_prune_ollama_gpu_path(
                "lib\\ollama\\cuda_v13\\ggml-cuda.dll",
                platform="win32",
            )
        )
        self.assertFalse(
            should_prune_ollama_gpu_path("lib/ollama/ggml-cpu.dll", platform="win32")
        )

    def test_linux_keeps_cuda_13_and_vulkan_but_leaves_out_cuda_12(self):
        for kept in (
            "lib/ollama/cuda_v13/libggml-cuda.so",
            "lib/ollama/vulkan/libggml-vulkan.so",
            "lib/ollama/libggml-base.so",
        ):
            self.assertFalse(should_prune_ollama_gpu_path(kept, platform="linux"), kept)
        cuda_12 = "lib/ollama/cuda_v12/libcublasLt.so.12"
        self.assertTrue(should_prune_ollama_gpu_path(cuda_12, platform="linux"))
        self.assertFalse(should_prune_ollama_gpu_path(cuda_12, platform="darwin"))

    def test_ci_prune_all_drops_gpu_payloads_on_linux_but_never_cpu_libs(self):
        gpu = "lib/ollama/cuda_v13/libggml-cuda.so"
        vulkan = "lib/ollama/vulkan/libggml-vulkan.so"
        cpu = "lib/ollama/libggml-cpu-haswell.so"
        self.assertTrue(should_prune_ollama_gpu_path(gpu, platform="linux", prune_all=True))
        self.assertTrue(should_prune_ollama_gpu_path(vulkan, platform="linux", prune_all=True))
        self.assertFalse(should_prune_ollama_gpu_path(cpu, platform="linux", prune_all=True))
        self.assertFalse(should_prune_ollama_gpu_path("ollama", platform="linux", prune_all=True))
        # The default stays release-safe: without the flag Linux keeps GPU libs.
        self.assertFalse(should_prune_ollama_gpu_path(gpu, platform="linux"))


class OllamaGpuBundleTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        root = Path(self.temp_dir.name)
        self.source = root / "source"
        self.bundle = root / "bundle"
        self.target = self.bundle / "_internal" / "ollama"

        for relative_path in (
            "lib/ollama/cuda_v13/libggml-cuda.so",
            "lib/ollama/vulkan/libggml-vulkan.so",
        ):
            source_path = self.source / relative_path
            target_path = self.target / relative_path
            source_path.parent.mkdir(parents=True, exist_ok=True)
            target_path.parent.mkdir(parents=True, exist_ok=True)
            source_path.write_bytes(b"source payload")
            target_path.write_bytes(b"bundled payload")

        for root_dir in (self.source, self.target):
            (root_dir / "ollama").write_bytes(b"binary")
            (root_dir / "ollama").chmod(0o755)

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_accepts_every_gpu_payload_offered_by_source(self):
        result = verify_ollama_gpu_bundle(self.source, self.bundle)

        self.assertEqual(result["families"], ("cuda", "vulkan"))
        self.assertEqual(result["payload_count"], 2)
        self.assertEqual(result["gpu_logical_bytes"], 30)
        self.assertEqual(result["ollama_logical_bytes"], 36)
        self.assertEqual(result["bundle_logical_bytes"], 36)

    def test_accepts_valid_relative_gpu_symlink(self):
        cuda_dir = self.source / "lib/ollama/cuda_v13"
        source_versioned = cuda_dir / "libggml-cuda.so.0"
        source_versioned.write_bytes(b"source versioned payload")
        (cuda_dir / "libggml-cuda.so.link").symlink_to(source_versioned.name)

        target_cuda_dir = self.target / "lib/ollama/cuda_v13"
        target_versioned = target_cuda_dir / "libggml-cuda.so.0"
        target_versioned.write_bytes(b"bundled versioned payload")
        (target_cuda_dir / "libggml-cuda.so.link").symlink_to(target_versioned.name)

        result = verify_ollama_gpu_bundle(self.source, self.bundle)

        self.assertEqual(result["payload_count"], 4)

    def test_rejects_missing_gpu_payload(self):
        (self.target / "lib/ollama/vulkan/libggml-vulkan.so").unlink()

        with self.assertRaisesRegex(FileNotFoundError, "vulkan/libggml-vulkan.so"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_rejects_empty_gpu_payload(self):
        (self.target / "lib/ollama/cuda_v13/libggml-cuda.so").write_bytes(b"")

        with self.assertRaisesRegex(FileNotFoundError, "empty"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_rejects_broken_gpu_symlink(self):
        target = self.target / "lib/ollama/cuda_v13/libggml-cuda.so"
        target.unlink()
        target.symlink_to("missing.so")

        with self.assertRaisesRegex(FileNotFoundError, "missing or broken"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_rejects_gpu_symlink_that_escapes_ollama_tree(self):
        outside = self.bundle.parent / "outside.so"
        outside.write_bytes(b"outside payload")
        target = self.target / "lib/ollama/cuda_v13/libggml-cuda.so"
        target.unlink()
        target.symlink_to(outside)

        with self.assertRaisesRegex(FileNotFoundError, "outside the Ollama tree"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_rejects_invalid_source_payload(self):
        source = self.source / "lib/ollama/cuda_v13/libggml-cuda.so"
        source.write_bytes(b"")

        with self.assertRaisesRegex(FileNotFoundError, "Downloaded.*invalid.*empty"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_rejects_source_without_required_cuda_payload(self):
        cuda_source = self.source / "lib/ollama/cuda_v13/libggml-cuda.so"
        cuda_source.unlink()

        with self.assertRaisesRegex(FileNotFoundError, "required GPU families: cuda"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_rejects_cuda_directory_without_cuda_backend_library(self):
        cuda_source = self.source / "lib/ollama/cuda_v13/libggml-cuda.so"
        cuda_source.rename(cuda_source.with_name("README"))

        with self.assertRaisesRegex(FileNotFoundError, "required GPU families: cuda"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def _write(self, root: Path, relative_path: str, content: bytes) -> Path:
        path = root / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        return path

    def test_accepts_bundle_without_the_omitted_cuda_12_runner(self):
        self._write(self.source, "lib/ollama/cuda_v12/libggml-cuda.so", b"cuda 12")

        result = verify_ollama_gpu_bundle(self.source, self.bundle)

        self.assertEqual(result["families"], ("cuda", "vulkan"))
        self.assertEqual(result["payload_count"], 2)

    def test_rejects_bundle_that_still_carries_cuda_12(self):
        for root in (self.source, self.target):
            self._write(root, "lib/ollama/cuda_v12/libggml-cuda.so", b"cuda 12")

        with self.assertRaisesRegex(ValueError, "does not ship.*cuda_v12/libggml-cuda.so"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_rejects_download_whose_only_cuda_runner_is_omitted(self):
        self._write(self.source, "lib/ollama/cuda_v12/libggml-cuda.so", b"cuda 12")
        (self.source / "lib/ollama/cuda_v13/libggml-cuda.so").unlink()

        with self.assertRaisesRegex(FileNotFoundError, "leaving out cuda_v12: cuda"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_rejects_download_without_vulkan(self):
        (self.source / "lib/ollama/vulkan/libggml-vulkan.so").unlink()

        with self.assertRaisesRegex(FileNotFoundError, "required GPU families: vulkan"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_rejects_a_large_library_that_is_bundled_twice(self):
        library = b"x" * 1_000_000
        for root in (self.source, self.target):
            self._write(root, "lib/ollama/cuda_v13/libcublasLt.so.13.1", library)
        self._write(self.bundle, "_internal/libcublasLt.so.13", library)

        with self.assertRaisesRegex(
            ValueError,
            "more than once: _internal/libcublasLt.so.13 = "
            "_internal/ollama/lib/ollama/cuda_v13/libcublasLt.so.13.1",
        ):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_accepts_links_small_copies_and_different_files_of_one_size(self):
        for root in (self.source, self.target):
            self._write(root, "lib/ollama/cuda_v13/libcublas.so.13.1", b"x" * 1_000_000)
            (root / "lib/ollama/cuda_v13/libcublas.so.13").symlink_to("libcublas.so.13.1")
        self._write(self.bundle, "_internal/same-size.bin", b"y" * 1_000_000)
        self._write(self.bundle, "_internal/small-a", b"small")
        self._write(self.bundle, "_internal/small-b", b"small")

        verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_rejects_a_gpu_library_outside_the_ollama_tree(self):
        self._write(self.source, "lib/ollama/cuda_v12/libcublasLt.so.12", b"cuda 12")
        self._write(self.bundle, "_internal/libcublasLt.so.12", b"cuda 12")

        with self.assertRaisesRegex(ValueError, "outside the Ollama tree: _internal/libcublasLt.so.12"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_rejects_a_symlink_that_became_a_copy_or_points_elsewhere(self):
        for root in (self.source, self.target):
            self._write(root, "lib/ollama/libggml-base.so.0.1", b"base")
        (self.source / "lib/ollama/libggml-base.so.0").symlink_to("libggml-base.so.0.1")
        link = self.target / "lib/ollama/libggml-base.so.0"

        link.write_bytes(b"base")
        with self.assertRaisesRegex(ValueError, "symlinks differ.*libggml-base.so.0"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

        link.unlink()
        link.symlink_to("cuda_v13/libggml-cuda.so")
        with self.assertRaisesRegex(ValueError, "symlinks differ.*libggml-base.so.0"):
            verify_ollama_gpu_bundle(self.source, self.bundle)

    def test_rejects_a_missing_cpu_runner_or_base_library(self):
        for name in ("libggml-cpu-haswell.so", "libggml-base.so.0.1"):
            for root in (self.source, self.target):
                self._write(root, f"lib/ollama/{name}", b"library")
            library = self.target / "lib/ollama" / name
            library.unlink()
            with self.subTest(name), self.assertRaisesRegex(FileNotFoundError, f"missing or broken: .*{name}"):
                verify_ollama_gpu_bundle(self.source, self.bundle)
            library.write_bytes(b"library")

    def test_rejects_an_ollama_binary_that_is_not_executable(self):
        # Mocked: Windows ignores the POSIX executable bit.
        with (
            mock.patch("scripts.verify_ollama_gpu_bundle.os.access", return_value=False) as access,
            self.assertRaisesRegex(ValueError, "not executable"),
        ):
            verify_ollama_gpu_bundle(self.source, self.bundle)
        access.assert_called_once_with(self.target / "ollama", os.X_OK)

    def test_rejects_an_unchanged_symlink_without_a_valid_target(self):
        self._write(self.bundle, "_internal/libouter.so", b"outside")
        self._write(self.source.parent, "libouter.so", b"outside")
        for link, problem in (
            ("libgone.so", "missing or broken"),
            ("../../../libouter.so", "resolves outside the Ollama tree"),
        ):
            links = [root / "lib/ollama/libggml-base.so.9" for root in (self.source, self.target)]
            for path in links:
                path.symlink_to(Path(link))
            with (
                self.subTest(link),
                self.assertRaisesRegex(FileNotFoundError, rf"libggml-base\.so\.9 \({problem}\)"),
            ):
                verify_ollama_gpu_bundle(self.source, self.bundle)
            for path in links:
                path.unlink()

    def test_rejects_a_gpu_file_that_is_not_in_the_download(self):
        for name in ("cuda_v13/libstale.so", "cuda_v14/libggml-cuda.so", "rocm/libggml-hip.so"):
            path = self.target / "lib/ollama" / name
            self._write(self.target, f"lib/ollama/{name}", b"extra")
            with self.subTest(name), self.assertRaisesRegex(ValueError, f"does not ship: lib/ollama/{name}"):
                verify_ollama_gpu_bundle(self.source, self.bundle)
            path.unlink()


class OllamaGpuPrunedBundleTests(unittest.TestCase):
    """CI lane: the download carries GPU payloads, the bundle must not."""

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        root = Path(self.temp_dir.name)
        self.source = root / "source"
        self.bundle = root / "bundle"
        self.target = self.bundle / "_internal" / "ollama"
        for relative_path in (
            "lib/ollama/cuda_v13/libggml-cuda.so",
            "lib/ollama/vulkan/libggml-vulkan.so",
        ):
            source_path = self.source / relative_path
            source_path.parent.mkdir(parents=True, exist_ok=True)
            source_path.write_bytes(b"source payload")
        (self.source / "lib/ollama/vulkan/libskipped.so").symlink_to("libggml-vulkan.so")
        for relative_path in (
            "ollama",
            "lib/ollama/libggml-base.so",
            "lib/ollama/libggml-cpu-haswell.so",
        ):
            for root_dir in (self.source, self.target):
                path = root_dir / relative_path
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"cpu payload")
            (root_dir / "ollama").chmod(0o755)

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_accepts_bundle_without_gpu_payloads(self):
        result = verify_ollama_gpu_pruned(self.source, self.bundle)

        self.assertEqual(result["pruned_families"], ("cuda", "vulkan"))
        self.assertEqual(result["cpu_runner_count"], 1)

    def test_rejects_bundle_that_still_carries_a_gpu_payload(self):
        leaked = self.target / "lib/ollama/cuda_v13/libggml-cuda.so"
        leaked.parent.mkdir(parents=True)
        leaked.write_bytes(b"leaked")

        with self.assertRaisesRegex(FileNotFoundError, "still carries GPU payloads.*cuda_v13"):
            verify_ollama_gpu_pruned(self.source, self.bundle)

    def test_rejects_bundle_and_download_without_a_cpu_runner(self):
        for root in (self.source, self.target):
            (root / "lib/ollama/libggml-cpu-haswell.so").unlink()

        with self.assertRaisesRegex(FileNotFoundError, "no CPU runner"):
            verify_ollama_gpu_pruned(self.source, self.bundle)

    def test_still_rejects_a_broken_download(self):
        (self.source / "lib/ollama/cuda_v13/libggml-cuda.so").write_bytes(b"")

        with self.assertRaisesRegex(FileNotFoundError, "Downloaded.*invalid.*empty"):
            verify_ollama_gpu_pruned(self.source, self.bundle)

    def test_still_requires_cuda_in_the_download(self):
        (self.source / "lib/ollama/cuda_v13/libggml-cuda.so").unlink()

        with self.assertRaisesRegex(FileNotFoundError, "required GPU families: cuda"):
            verify_ollama_gpu_pruned(self.source, self.bundle)

    def test_rejects_a_large_library_that_is_bundled_twice(self):
        for name in ("libone.so", "libtwo.so"):
            (self.bundle / "_internal" / name).write_bytes(b"x" * 1_000_000)

        with self.assertRaisesRegex(ValueError, "_internal/libone.so = _internal/libtwo.so"):
            verify_ollama_gpu_pruned(self.source, self.bundle)

    def test_rejects_a_gpu_library_outside_the_ollama_tree(self):
        (self.bundle / "_internal" / "libggml-cuda.so").write_bytes(b"stray")

        with self.assertRaisesRegex(ValueError, "outside the Ollama tree: _internal/libggml-cuda.so"):
            verify_ollama_gpu_pruned(self.source, self.bundle)

    def test_rejects_a_missing_base_library_behind_an_unchanged_symlink(self):
        for root in (self.source, self.target):
            (root / "lib/ollama/libggml-base.so.0").symlink_to("libggml-base.so")
        (self.target / "lib/ollama/libggml-base.so").unlink()

        with self.assertRaisesRegex(FileNotFoundError, r"missing or broken: lib/ollama/libggml-base\.so \("):
            verify_ollama_gpu_pruned(self.source, self.bundle)

    def test_rejects_a_symlink_that_became_a_copy(self):
        (self.source / "lib/ollama/libggml-base.so.0").symlink_to("libggml-base.so")
        (self.target / "lib/ollama/libggml-base.so.0").write_bytes(b"cpu payload")

        with self.assertRaisesRegex(ValueError, "symlinks differ.*libggml-base.so.0"):
            verify_ollama_gpu_pruned(self.source, self.bundle)

    def test_rejects_download_whose_only_cuda_runner_is_left_out(self):
        (self.source / "lib/ollama/cuda_v13").rename(self.source / "lib/ollama/cuda_v12")

        with self.assertRaisesRegex(FileNotFoundError, "leaving out cuda_v12: cuda"):
            verify_ollama_gpu_pruned(self.source, self.bundle)


if __name__ == "__main__":
    unittest.main()
