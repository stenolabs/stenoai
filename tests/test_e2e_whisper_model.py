"""The macOS e2e pipeline lane must use a Whisper model the backend knows.

e2e/fixtures/engine.ts pins WHISPER_MODEL for the @pipeline specs, and the
t2-pipeline-macos job in .github/workflows/e2e.yml pulls and caches a model
by name. When the fixture named a model that SUPPORTED_WHISPER_MODELS no
longer listed ("small"), every whisper spec read the model as not installed
and skipped, and the required check stayed green with nothing tested.
"""
import re
import unittest
from pathlib import Path

from src.whisper_models import SUPPORTED_WHISPER_MODELS

ROOT = Path(__file__).resolve().parents[1]


def _fixture_model() -> str:
    text = (ROOT / "e2e" / "fixtures" / "engine.ts").read_text(encoding="utf-8")
    m = re.search(r"export const WHISPER_MODEL\s*=\s*'([^']+)'", text)
    if m is None:
        raise AssertionError("WHISPER_MODEL not found in e2e/fixtures/engine.ts")
    return m.group(1)


def _pipeline_macos_job() -> str:
    text = (ROOT / ".github" / "workflows" / "e2e.yml").read_text(encoding="utf-8")
    m = re.search(r"\n  t2-pipeline-macos:\n(.*?)(?=\n  [A-Za-z0-9_-]+:\n|\Z)", text, re.S)
    if m is None:
        raise AssertionError("t2-pipeline-macos job not found in e2e.yml")
    return m.group(1)


class E2EWhisperModelTests(unittest.TestCase):
    def test_fixture_model_is_a_backend_model(self):
        self.assertIn(_fixture_model(), SUPPORTED_WHISPER_MODELS)

    def test_macos_pipeline_job_pulls_and_caches_the_fixture_model(self):
        model = _fixture_model()
        # Active lines only, so a commented-out or misspelled step cannot pass.
        lines = [ln.strip() for ln in _pipeline_macos_job().splitlines() if not ln.strip().startswith("#")]
        self.assertIn(f"key: whisper-{model}-ggml", lines)
        self.assertIn(f"./dist/stenoai/stenoai pull-whisper-model {model}", lines)
        self.assertTrue(
            any(f"['supported_models']['{model}']['installed']" in ln for ln in lines),
            f"t2-pipeline-macos does not verify that {model} is installed",
        )

if __name__ == "__main__":
    unittest.main()
