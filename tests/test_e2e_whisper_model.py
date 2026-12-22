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


def _workflow_job(name: str) -> str:
    text = (ROOT / ".github" / "workflows" / "e2e.yml").read_text(encoding="utf-8")
    m = re.search(rf"\n  {re.escape(name)}:\n(.*?)(?=\n  [A-Za-z0-9_-]+:\n|\Z)", text, re.S)
    if m is None:
        raise AssertionError(f"{name} job not found in e2e.yml")
    return m.group(1)


def _pipeline_macos_job() -> str:
    return _workflow_job("t2-pipeline-macos")


def _active_lines(job: str) -> list[str]:
    return [ln.strip() for ln in job.splitlines() if not ln.strip().startswith("#")]


# The @pipeline lanes. Only these set STENOAI_E2E_FAIL_ON_ALL_SKIPPED, so the
# skip guard reporter fails a run of theirs in which every test skipped.
PIPELINE_JOBS = ("t2-pipeline-macos", "t2-pipeline-windows", "t2-pipeline-linux")


class E2EWhisperModelTests(unittest.TestCase):
    def test_fixture_model_is_a_backend_model(self):
        self.assertIn(_fixture_model(), SUPPORTED_WHISPER_MODELS)

    def test_macos_pipeline_job_pulls_and_caches_the_fixture_model(self):
        model = _fixture_model()
        # Active lines only, so a commented-out or misspelled step cannot pass.
        lines = _active_lines(_pipeline_macos_job())
        self.assertIn(f"key: whisper-{model}-ggml", lines)
        self.assertIn(f"./dist/stenoai/stenoai pull-whisper-model {model}", lines)
        self.assertTrue(
            any(f"['supported_models']['{model}']['installed']" in ln for ln in lines),
            f"t2-pipeline-macos does not verify that {model} is installed",
        )

    def test_pipeline_jobs_turn_on_the_skip_guard(self):
        for name in PIPELINE_JOBS:
            with self.subTest(job=name):
                lines = _active_lines(_workflow_job(name))
                self.assertIn("STENOAI_E2E_FAIL_ON_ALL_SKIPPED: '1'", lines)

    def test_no_other_e2e_job_turns_on_the_skip_guard(self):
        text = (ROOT / ".github" / "workflows" / "e2e.yml").read_text(encoding="utf-8")
        jobs = re.findall(r"\n  ([A-Za-z0-9_-]+):\n", text.split("\njobs:\n", 1)[1])
        for name in jobs:
            if name in PIPELINE_JOBS:
                continue
            with self.subTest(job=name):
                self.assertNotIn(
                    "STENOAI_E2E_FAIL_ON_ALL_SKIPPED",
                    "\n".join(_active_lines(_workflow_job(name))),
                )


if __name__ == "__main__":
    unittest.main()
