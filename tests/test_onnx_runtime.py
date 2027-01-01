"""ONNX Runtime must not send telemetry (src/onnx_runtime.py).

Its official Linux builds create a device id and an event queue in the cache
directory as soon as the package is imported, then upload. Each case runs in a
fresh interpreter, because that happens at import.
"""

import importlib.util
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
DIRECT_IMPORT = re.compile(r"^\s*(?:import|from)\s+onnxruntime\b", re.MULTILINE)


class OnnxRuntimeTelemetryTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform.startswith("linux"), "the queue on disk is checked on Linux")
    @unittest.skipUnless(importlib.util.find_spec("onnxruntime"), "onnxruntime not installed")
    def test_nothing_is_queued_or_identified(self):
        with tempfile.TemporaryDirectory() as home:
            # A clean environment: onnxruntime holds back on CI machines, and
            # the machine may already have the variable set.
            env = {"PATH": os.environ.get("PATH", ""), "HOME": home}
            code = (
                "import sys; sys.path.insert(0, sys.argv[1])\n"
                "from src.silero_vad import _OnnxSilero\n"
                "_OnnxSilero()\n"
            )
            subprocess.run([sys.executable, "-c", code, str(REPO)], env=env, check=True, timeout=120)
            self.assertEqual([str(p) for p in Path(home).rglob("*") if "icrosoft" in str(p)], [])

    def test_the_variable_comes_before_the_import_and_the_call_after(self):
        # The Windows wheel ignores the first variable and needs the second.
        # Versions before 1.31 know neither, so the call has to stay.
        with tempfile.TemporaryDirectory() as folder:
            Path(folder, "onnxruntime.py").write_text(
                "import os\n"
                "print('import', os.environ.get('ORT_DISABLE_TELEMETRY'),"
                " os.environ.get('ORT_RUNNING_UNIT_TESTS'))\n"
                "def disable_telemetry_events(): print('disabled')\n",
                encoding="utf-8",
            )
            code = (
                "import sys; sys.path[:0] = sys.argv[1:]\n"
                "import src.onnx_runtime\n"
            )
            env = {k: v for k, v in os.environ.items() if k not in ("ORT_DISABLE_TELEMETRY", "ORT_RUNNING_UNIT_TESTS")}
            out = subprocess.run(
                [sys.executable, "-c", code, folder, str(REPO)],
                env=env, check=True, timeout=120, capture_output=True, text=True,
            ).stdout
            self.assertEqual(out.split(), ["import", "1", "1" if sys.platform == "win32" else "None", "disabled"])

    def test_the_backend_imports_it_only_through_the_wrapper(self):
        sources = [REPO / "simple_recorder.py", *(REPO / "src").rglob("*.py")]
        direct = [p.name for p in sources if DIRECT_IMPORT.search(p.read_text(encoding="utf-8"))]
        self.assertEqual(direct, ["onnx_runtime.py"])

    def test_parakeet_loads_the_wrapper_before_onnx_asr(self):
        source = (REPO / "src" / "_parakeet_onnx.py").read_text(encoding="utf-8")
        self.assertIn("from src import onnx_runtime", source)
        self.assertLess(source.index("from src import onnx_runtime"), source.index("import onnx_asr\n"))


if __name__ == "__main__":
    unittest.main()
