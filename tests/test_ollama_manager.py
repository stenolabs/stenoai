import contextlib
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from src.ollama_manager import get_ollama_env

# The servers below are mocks with made-up PIDs, which must not be moved to a
# scope: tests/test_ollama_scope.py covers that step.
_scope = patch("src.ollama_manager._protect_from_ollama_memory")


def setUpModule():
    _scope.start()


def tearDownModule():
    _scope.stop()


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

    def test_linux_drivers_do_not_get_the_libraries_of_the_bundle(self):
        bundled = Path("/opt/Steno/_internal/ollama")
        for frozen, variables, expected in (
            (True, {"LD_LIBRARY_PATH": "/opt/Steno/_internal"}, str(bundled)),
            (True, {"LD_LIBRARY_PATH": "/opt/Steno/_internal:/own", "LD_LIBRARY_PATH_ORIG": "/own"}, f"{bundled}{os.pathsep}/own"),
            (False, {"LD_LIBRARY_PATH": "/own"}, f"{bundled}{os.pathsep}/own"),
        ):
            with self.subTest(frozen=frozen, variables=variables), \
                 patch.dict(os.environ, variables, clear=True), \
                 patch("src.ollama_manager.get_bundled_ollama_dir", return_value=bundled), \
                 patch("src.ollama_manager.sys.platform", "linux"), \
                 patch("src.ollama_manager.sys.frozen", frozen, create=True):
                env = get_ollama_env()
                self.assertEqual(env["LD_LIBRARY_PATH"], expected)
                self.assertNotIn("LD_LIBRARY_PATH_ORIG", env)

    def test_does_not_use_ollamas_cloud_unless_the_user_says_so(self):
        for variables, expected in (({}, "1"), ({"OLLAMA_NO_CLOUD": "0"}, "0")):
            with self.subTest(variables=variables), \
                 patch.dict(os.environ, variables, clear=True), \
                 patch("src.ollama_manager.get_bundled_ollama_dir", return_value=None):
                self.assertEqual(get_ollama_env()["OLLAMA_NO_CLOUD"], expected)




class FakeClock:
    """A monotonic clock that only moves when the code under test sleeps, so
    a wait runs to its deadline at once and the tests see where it ended."""

    def __init__(self):
        self.now = 0.0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class StartOllamaServerPidTests(unittest.TestCase):
    """start_ollama_server records its PID at spawn and withdraws it again
    when its process turns out not to be the one serving."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.pid_file = Path(tmp.name) / "ollama.pid"

    def _start(self, running_answers, poll_answers, previous=None, on_popen=None, clock=None):
        from unittest.mock import MagicMock
        from src import ollama_manager

        if previous is not None:
            self.pid_file.write_text(previous, encoding="utf-8")
        proc = MagicMock(pid=4242, returncode=1)
        proc.poll.side_effect = poll_answers
        seen_at_first_poll = []

        def running(*_args):
            seen_at_first_poll.append(self.pid_file.read_text(encoding="utf-8") if self.pid_file.exists() else None)
            return running_answers() if callable(running_answers) else running_answers.pop(0)

        def popen(*_args, **_kwargs):
            if on_popen:
                on_popen()
            return proc

        with patch.object(ollama_manager, "is_ollama_running", side_effect=running), \
             patch.object(ollama_manager, "get_ollama_binary", return_value=Path("/bin/ollama")), \
             patch.object(ollama_manager, "get_ollama_env", return_value={}), \
             patch.object(ollama_manager, "_get_pid_file", return_value=self.pid_file), \
             patch.object(ollama_manager, "_process_start_time", return_value=""), \
             patch.object(ollama_manager.subprocess, "Popen", side_effect=popen), \
             patch.object(ollama_manager.time, "sleep", side_effect=clock.sleep if clock else None), \
             (patch.object(ollama_manager.time, "monotonic", clock.monotonic) if clock else contextlib.nullcontext()):
            ok = ollama_manager.start_ollama_server(wait=True, timeout=30)
        # seen_at_first_poll[0] is the "already running?" check before the
        # lock, [1] the same check under the lock, [2] the first readiness
        # poll after spawn.
        return ok, seen_at_first_poll

    def _pid(self):
        # Only the first line names the process (pid, binary, start time).
        if not self.pid_file.exists():
            return None
        return self.pid_file.read_text(encoding="utf-8").split("\n", 1)[0]

    def test_pid_is_recorded_while_the_server_is_still_starting(self):
        # A quit during startup reads the PID file: it must already name our
        # process at the first readiness poll, not only once it is ready.
        ok, seen = self._start([False, False, False, True], lambda: None)
        self.assertTrue(ok)
        self.assertEqual(seen[2].split("\n", 1)[0], "4242")
        self.assertEqual(self._pid(), "4242")

    def test_a_server_that_came_up_while_we_waited_for_the_lock_is_not_spawned_again(self):
        # Another starter's server answers once we hold the lock: spawning a
        # second `ollama serve` would only lose the port to it.
        spawned = []
        ok, _ = self._start([False, True], lambda: None, previous="777",
                            on_popen=lambda: spawned.append(True))
        self.assertTrue(ok)
        self.assertEqual(spawned, [])
        self.assertEqual(self._pid(), "777")

    def test_a_concurrent_starter_waits_until_our_server_answers(self):
        # The lock stays held through the readiness wait: a starter that
        # comes in meanwhile must not get it, or it would spawn a second
        # `ollama serve` before ours has bound the port.
        from src import ollama_manager

        answers = [False, False, False, True]
        got_lock_while_starting = []

        def running():
            if len(answers) == 2:
                with ollama_manager._pid_file_lock(timeout=0.05) as acquired:
                    got_lock_while_starting.append(acquired)
            return answers.pop(0)

        ok, _ = self._start(running, lambda: None)
        self.assertTrue(ok)
        self.assertEqual(got_lock_while_starting, [False])
        self.assertEqual(self._pid(), "4242")

    def test_server_started_elsewhere_gets_its_pid_back(self):
        # Another starter recorded 777 and wins the port; our process exits.
        ok, _ = self._start([False, False, False, True], lambda: 1, previous="777")
        self.assertTrue(ok)
        self.assertEqual(self._pid(), "777")

    def test_ready_after_our_process_exited_gets_the_previous_pid_back(self):
        ok, _ = self._start([False, False, True], lambda: 1, previous="777")
        self.assertTrue(ok)
        self.assertEqual(self._pid(), "777")

    def test_lost_port_without_a_previous_pid_leaves_no_file(self):
        ok, _ = self._start([False, False, False, True], lambda: 1)
        self.assertTrue(ok)
        self.assertIsNone(self._pid())

    def test_a_pid_recorded_by_a_later_starter_is_kept(self):
        # After our spawn, another starter overwrote the file with its PID;
        # our withdrawal must not touch that record.
        def other_starter_writes():
            self.pid_file.write_text("999", encoding="utf-8")

        answers = [False, False, False, True]

        def running():
            if len(answers) == 2:
                other_starter_writes()
            return answers.pop(0)

        ok, _ = self._start(running, lambda: 1, previous="777")
        self.assertTrue(ok)
        self.assertEqual(self._pid(), "999")

    def test_a_starter_cannot_record_its_pid_between_our_read_and_write(self):
        # The other starter tries to take the PID lock while we spawn; it
        # must not get in before our write, so its later record survives
        # our withdrawal instead of being overwritten by it.

        from src import ollama_manager

        got_lock_during_spawn = []

        def other_starter_tries_lock():
            with ollama_manager._pid_file_lock(timeout=0.1) as acquired:
                got_lock_during_spawn.append(acquired)

        ok, _ = self._start([False, False, False, True], lambda: 1, previous="777", on_popen=other_starter_tries_lock)
        self.assertTrue(ok)
        self.assertEqual(got_lock_during_spawn, [False])
        self.assertEqual(self._pid(), "777")

    def _lock_held_by_another_process(self):
        # A separate process holds the PID lock until it is killed.
        lock = self.pid_file.with_name("ollama.pid.lock")
        holder = subprocess.Popen(
            [sys.executable, "-c",
             "import filelock, sys, time\n"
             "lock = filelock.FileLock(sys.argv[1]); lock.acquire()\n"
             "print('held', flush=True); time.sleep(60)",
             str(lock)],
            stdout=subprocess.PIPE, text=True,
        )
        self.addCleanup(holder.wait)
        self.addCleanup(holder.kill)
        self.assertEqual(holder.stdout.readline().strip(), "held")
        holder.stdout.close()
        return holder

    def test_a_lock_held_elsewhere_is_reported_busy(self):
        from src import ollama_manager

        self._lock_held_by_another_process()
        with patch.object(ollama_manager, "_get_pid_file", return_value=self.pid_file):
            with ollama_manager._pid_file_lock(timeout=0.1) as acquired:
                self.assertFalse(acquired)

    def test_a_lock_whose_holder_crashed_is_free_again(self):
        # No stale age: the OS drops the lock with its holder.
        from src import ollama_manager

        holder = self._lock_held_by_another_process()
        holder.kill()
        holder.wait()
        with patch.object(ollama_manager, "_get_pid_file", return_value=self.pid_file):
            with ollama_manager._pid_file_lock(timeout=0.5) as acquired:
                self.assertTrue(acquired)

    def test_the_spawned_server_does_not_keep_the_lock(self):
        # `ollama serve` outlives the starter; if it inherited the lock, no
        # later starter could take it again. The starter here dies holding
        # the lock (no release, which would also free an inherited copy),
        # while the process it spawned under the lock lives on.
        from src import ollama_manager

        starter = subprocess.run(
            [sys.executable, "-c",
             "import os, subprocess, sys\n"
             "from unittest.mock import patch\n"
             "from pathlib import Path\n"
             "from src import ollama_manager as om\n"
             "with patch.object(om, '_get_pid_file', return_value=Path(sys.argv[1])):\n"
             "    with om._pid_file_lock() as held:\n"
             "        assert held is True\n"
             "        child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'],\n"
             "                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n"
             "        print(child.pid, flush=True)\n"
             "        os._exit(0)\n",
             str(self.pid_file)],
            cwd=str(Path(__file__).resolve().parent.parent),
            stdout=subprocess.PIPE, text=True, timeout=30,
        )
        child_pid = int(starter.stdout.strip())
        self.addCleanup(self._kill, child_pid)
        with patch.object(ollama_manager, "_get_pid_file", return_value=self.pid_file):
            with ollama_manager._pid_file_lock(timeout=0.5) as acquired:
                self.assertIs(acquired, True)

    @staticmethod
    def _kill(pid):
        import signal

        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass

    def test_an_unusable_lock_is_reported_without_raising(self):
        from src import ollama_manager

        with patch.object(ollama_manager, "_get_pid_file", return_value=self.pid_file), \
             patch("filelock.FileLock", side_effect=OSError(13, "Permission denied")):
            with ollama_manager._pid_file_lock() as acquired:
                self.assertIsNone(acquired)

    def test_a_starter_that_cannot_get_the_lock_does_not_spawn(self):
        # The holder is the one starting Ollama; spawning past it would race
        # it for the port and overwrite its PID without the lock.
        from src import ollama_manager

        self._lock_held_by_another_process()
        for running, expected in (([False, False], False), ([False, True], True)):
            spawned = []
            with patch.object(ollama_manager, "is_ollama_running", side_effect=running), \
                 patch.object(ollama_manager, "get_ollama_binary", return_value=Path("/bin/ollama")), \
                 patch.object(ollama_manager, "get_ollama_env", return_value={}), \
                 patch.object(ollama_manager, "_get_pid_file", return_value=self.pid_file), \
                 patch.object(ollama_manager.subprocess, "Popen", side_effect=lambda *a, **k: spawned.append(a)):
                ok = ollama_manager.start_ollama_server(wait=True, timeout=0.2)
            self.assertEqual(ok, expected)
            self.assertEqual(spawned, [])
        self.assertFalse(self.pid_file.exists())

    def test_a_starter_that_got_the_lock_too_late_does_not_spawn(self):
        # The previous holder gave up at the deadline with its server maybe
        # still coming up; a spawn with no time left to wait would only
        # overwrite that server's PID with one that loses the port.
        from src import ollama_manager

        clock = iter([0.0])
        spawned = []
        with patch.object(ollama_manager.time, "monotonic", side_effect=lambda: next(clock, 1000.0)), \
             patch.object(ollama_manager, "is_ollama_running", return_value=False), \
             patch.object(ollama_manager, "get_ollama_binary", return_value=Path("/bin/ollama")), \
             patch.object(ollama_manager, "get_ollama_env", return_value={}), \
             patch.object(ollama_manager, "_get_pid_file", return_value=self.pid_file), \
             patch.object(ollama_manager.subprocess, "Popen", side_effect=lambda *a, **k: spawned.append(a)):
            ok = ollama_manager.start_ollama_server(wait=True, timeout=30)
        self.assertFalse(ok)
        self.assertEqual(spawned, [])
        self.assertFalse(self.pid_file.exists())

    def test_a_wall_clock_jump_does_not_end_the_wait_early(self):
        # Every elapsed-time check uses the monotonic clock: a system clock
        # set forward while Ollama starts must not cut the wait short.
        from src import ollama_manager

        wall = iter([0.0])

        class Proc:
            pid = 4242
            returncode = None

            def poll(self):
                return None

        with patch.object(ollama_manager.time, "time", side_effect=lambda: next(wall, 10_000.0)), \
             patch.object(ollama_manager.time, "sleep"), \
             patch.object(ollama_manager, "is_ollama_running", side_effect=[False, False, False, True]), \
             patch.object(ollama_manager, "get_ollama_binary", return_value=Path("/bin/ollama")), \
             patch.object(ollama_manager, "get_ollama_env", return_value={}), \
             patch.object(ollama_manager, "_get_pid_file", return_value=self.pid_file), \
             patch.object(ollama_manager, "_process_start_time", return_value=""), \
             patch.object(ollama_manager.subprocess, "Popen", return_value=Proc()):
            ok = ollama_manager.start_ollama_server(wait=True, timeout=30)
        self.assertTrue(ok)

    def test_restore_is_skipped_when_the_lock_cannot_be_taken(self):
        from src import ollama_manager

        self.pid_file.write_text("4242", encoding="utf-8")
        self._lock_held_by_another_process()
        with patch.object(ollama_manager, "_get_pid_file", return_value=self.pid_file):
            real_lock = ollama_manager._pid_file_lock
            with patch.object(ollama_manager, "_pid_file_lock", lambda: real_lock(timeout=0.05)):
                ollama_manager._restore_pid("777", 4242)
        self.assertEqual(self._pid(), "4242")

    def test_exit_during_the_last_wait_withdraws_our_pid(self):
        # Every poll inside the wait sees our process running; it exits during
        # the last sleep, so only the check after the deadline sees it gone.
        clock = FakeClock()
        ok, seen = self._start(lambda: False, lambda: None if clock.now < 30 else 1, previous="777", clock=clock)
        self.assertFalse(ok)
        self.assertEqual(clock.now, 30, "the wait ran to its deadline, no grace period after an exit")
        self.assertEqual(seen[2].split("\n", 1)[0], "4242", "our PID was recorded before it was withdrawn")
        # Two checks before the spawn, then one readiness poll per 0.5 s:
        # the exit was found by the check after the loop, not by a 61st poll.
        self.assertEqual(len(seen), 2 + 60)
        self.assertEqual(self._pid(), "777")

    def test_unreadable_previous_pid_file_is_left_alone(self):
        from src import ollama_manager

        # The file still names our process, so only the guard on the
        # unreadable previous record keeps it from being rewritten.
        self.pid_file.write_text("4242", encoding="utf-8")
        with patch.object(ollama_manager, "_get_pid_file", return_value=self.pid_file), \
             patch.object(ollama_manager, "_clear_pid") as clear, \
             patch.object(Path, "write_text") as write:
            ollama_manager._restore_pid(ollama_manager._PID_UNREADABLE, 4242)
        clear.assert_not_called()
        write.assert_not_called()
        self.assertEqual(self._pid(), "4242")

    def test_reports_failure_when_nothing_comes_up(self):
        from src import ollama_manager

        # Our process exits at once and no other server comes up in the grace
        # period: failure, and the file names the previous server again.
        clock = FakeClock()
        ok, seen = self._start(lambda: False, lambda: 1, previous="777", clock=clock)
        self.assertFalse(ok)
        self.assertEqual(clock.now, ollama_manager.OLLAMA_EXIT_GRACE_SECONDS, "only the grace period was waited")
        self.assertEqual(seen[2].split("\n", 1)[0], "4242", "our PID was recorded before it was withdrawn")
        # Two checks before the spawn, the first readiness poll, then one
        # check for another server every 0.5 s of the grace period.
        self.assertEqual(len(seen), 3 + int(ollama_manager.OLLAMA_EXIT_GRACE_SECONDS / 0.5))
        self.assertEqual(self._pid(), "777")

    def test_still_starting_at_the_deadline_stays_tracked(self):
        clock = FakeClock()
        ok, _ = self._start(lambda: False, lambda: None, clock=clock)
        self.assertFalse(ok)
        self.assertEqual(clock.now, 30, "the wait ran to its deadline")
        self.assertEqual(self._pid(), "4242")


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
