import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from src.ollama_manager import get_ollama_env


class GetOllamaEnvMLXMetalPathTests(unittest.TestCase):
    def test_does_not_forward_openai_asr_credential_to_ollama(self):
        with patch.dict(
            os.environ,
            {
                "stenoai_oai_api_key": "private-asr-test-key",
                "StenoAi_Oai_Api_Origin": "https://private-asr.example",
                "STENOAI_OAI_API_URL": "https://private-asr.example/v1",
            },
            clear=False,
        ), patch(
            "src.ollama_manager.get_bundled_ollama_dir", return_value=None
        ):
            env = get_ollama_env()

        names = {name.upper() for name in env}
        self.assertNotIn("STENOAI_OAI_API_KEY", names)
        self.assertNotIn("STENOAI_OAI_API_ORIGIN", names)
        self.assertNotIn("STENOAI_OAI_API_URL", names)

    def test_does_not_set_stale_flat_mlx_metal_path_on_macos(self):
        # The bundled Ollama (v0.31.1+) ships its Metal library under
        # versioned subdirectories (mlx_metal_v3/, mlx_metal_v4/), not a
        # flat <bundle>/mlx.metallib file. Pointing MLX_METAL_PATH at the
        # old flat path (which no longer exists) is stale/wrong - Ollama's
        # own internal Metal-family detection must be left to find the
        # right variant itself, matching how a standalone (non-bundled)
        # Ollama install behaves with no override at all.
        with tempfile.TemporaryDirectory() as tmp_dir:
            bundled_dir = Path(tmp_dir)
            with patch("src.ollama_manager.get_bundled_ollama_dir", return_value=bundled_dir), \
                 patch("src.ollama_manager.sys.platform", "darwin"):
                env = get_ollama_env()

        self.assertNotIn("MLX_METAL_PATH", env)

    def test_still_sets_dyld_library_path_on_macos(self):
        # The fix must only remove the stale MLX_METAL_PATH override -
        # DYLD_LIBRARY_PATH (for the bundled dylibs generally) must still
        # be set exactly as before.
        with tempfile.TemporaryDirectory() as tmp_dir:
            bundled_dir = Path(tmp_dir)
            with patch("src.ollama_manager.get_bundled_ollama_dir", return_value=bundled_dir), \
                 patch("src.ollama_manager.sys.platform", "darwin"):
                env = get_ollama_env()

        self.assertIn(str(bundled_dir), env["DYLD_LIBRARY_PATH"])



class OllamaPidFileTests(unittest.TestCase):
    """The PID file is per user-data directory and names the binary (#658)."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.user_data = Path(self._tmp.name) / "user-data"
        self._env = patch.dict(os.environ, {"STENOAI_USER_DATA_DIR": str(self.user_data)})
        self._env.start()

    def tearDown(self):
        self._env.stop()
        self._tmp.cleanup()

    def test_pid_file_lives_in_the_user_data_directory(self):
        from src.ollama_manager import _get_pid_file

        self.assertEqual(_get_pid_file(), self.user_data / "ollama.pid")

    def test_write_pid_records_pid_and_binary_and_creates_the_directory(self):
        from src.ollama_manager import _write_pid

        binary = Path("/opt/steno/ollama/ollama")
        with patch("src.ollama_manager._process_start_time", return_value="Fri Dec 18 07:00:00 2026"):
            _write_pid(4242, binary)
        lines = (self.user_data / "ollama.pid").read_text(encoding="utf-8").splitlines()
        self.assertEqual(lines, ["4242", str(binary), "Fri Dec 18 07:00:00 2026"])

    def test_start_ollama_server_writes_the_started_binary(self):
        import src.ollama_manager as om

        binary = Path(self._tmp.name) / "ollama"

        class FakeProc:
            pid = 31337

        with patch.object(om, "is_ollama_running", return_value=False), \
                patch.object(om, "get_ollama_binary", return_value=binary), \
                patch.object(om, "_process_start_time", return_value="12345"), \
                patch.object(om.subprocess, "Popen", return_value=FakeProc()):
            self.assertTrue(om.start_ollama_server(wait=False))

        lines = (self.user_data / "ollama.pid").read_text(encoding="utf-8").splitlines()
        self.assertEqual(lines, ["31337", str(binary), "12345"])

    def test_write_pid_keeps_a_non_ascii_binary_path_as_utf8(self):
        from src.ollama_manager import _write_pid

        binary = Path("C:/Users/Zoë/AppData/Local/Programs/Steno/ollama.exe")
        with patch("src.ollama_manager._process_start_time", return_value=""):
            _write_pid(7, binary)
        raw = (self.user_data / "ollama.pid").read_bytes()
        self.assertIn(str(binary).encode("utf-8"), raw)

    @unittest.skipUnless(sys.platform.startswith("linux") or sys.platform == "darwin", "procfs/ps")
    def test_process_start_time_reads_the_running_process_and_is_stable(self):
        from src.ollama_manager import _process_start_time

        first = _process_start_time(os.getpid())
        self.assertTrue(first)
        self.assertEqual(_process_start_time(os.getpid()), first)
        self.assertEqual(_process_start_time(2 ** 22 + 12345), "")

    def test_process_start_time_on_windows_asks_powershell_for_the_filetime(self):
        import src.ollama_manager as om

        binary = Path("C:/Steno/ollama.exe")
        done = subprocess.CompletedProcess(args=[], returncode=0, stdout="134105796001234567\r\n")
        with patch.object(om.sys, "platform", "win32"), \
                patch.object(om.subprocess, "run", return_value=done) as run:
            self.assertEqual(om._process_start_time(4242), "134105796001234567")
            om._write_pid(4242, binary)

        argv = run.call_args.args[0]
        self.assertEqual(argv[0], "powershell.exe")
        self.assertIn('-Filter "ProcessId=4242"', argv[-1])
        self.assertIn(".CreationDate.ToFileTimeUtc()", argv[-1])
        self.assertEqual(run.call_args.kwargs["timeout"], 5)
        lines = (self.user_data / "ollama.pid").read_text(encoding="utf-8").splitlines()
        self.assertEqual(lines, ["4242", str(binary), "134105796001234567"])

    def test_process_start_time_on_windows_is_empty_when_powershell_fails(self):
        import src.ollama_manager as om

        with patch.object(om.sys, "platform", "win32"), \
                patch.object(om.subprocess, "run", side_effect=FileNotFoundError("powershell.exe")):
            self.assertEqual(om._process_start_time(4242), "")
        with patch.object(om.sys, "platform", "win32"), \
                patch.object(om.subprocess, "run", side_effect=subprocess.TimeoutExpired("powershell.exe", 5)):
            self.assertEqual(om._process_start_time(4242), "")


if __name__ == "__main__":
    unittest.main()
