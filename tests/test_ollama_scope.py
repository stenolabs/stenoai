"""Linux: Ollama runs in a systemd scope of its own (src/ollama_manager.py)."""

import os
import subprocess
import unittest
from unittest.mock import patch

from src import ollama_manager


class OllamaScopeTests(unittest.TestCase):
    def protect(self, platform="linux", frozen=False, env=None, error=None):
        with patch.object(ollama_manager.sys, "platform", platform), \
             patch.object(ollama_manager.sys, "frozen", frozen, create=True), \
             patch.dict(os.environ, env or {}), \
             patch.object(ollama_manager.Path, "write_text") as score, \
             patch.object(ollama_manager.subprocess, "run", side_effect=error) as run:
            ollama_manager._protect_from_ollama_memory(4242)
        return score, run

    def test_the_server_gets_a_scope_and_goes_first(self):
        score, run = self.protect()
        self.assertEqual(score.call_args.args, ("500",))
        # The same call as in app/linux-ollama-scope.js.
        self.assertEqual(run.call_args.args[0], [
            "busctl", "--user", "--quiet", "call",
            "org.freedesktop.systemd1", "/org/freedesktop/systemd1", "org.freedesktop.systemd1.Manager",
            "StartTransientUnit", "ssa(sv)a(sa(sv))",
            "steno-ollama-4242.scope", "fail", "2", "PIDs", "au", "1", "4242",
            "CollectMode", "s", "inactive-or-failed", "0",
        ])

    def test_busctl_does_not_load_the_bundles_libraries(self):
        _, run = self.protect(frozen=True, env={"LD_LIBRARY_PATH": "/bundle", "LD_LIBRARY_PATH_ORIG": ""})
        self.assertNotIn("LD_LIBRARY_PATH", run.call_args.kwargs["env"])

    def test_other_platforms_are_left_alone(self):
        for platform in ("darwin", "win32"):
            score, run = self.protect(platform)
            score.assert_not_called()
            run.assert_not_called()

    def test_a_system_without_systemd_still_gets_its_server(self):
        for error in (FileNotFoundError("busctl"), subprocess.CalledProcessError(1, "busctl"),
                      subprocess.TimeoutExpired("busctl", 5)):
            self.protect(error=error)


if __name__ == "__main__":
    unittest.main()
