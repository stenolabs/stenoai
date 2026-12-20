"""A broken stdout ends a pipeline run only when its parent has gone."""
import os
import subprocess
import sys
import unittest
from unittest import mock

from src import _heartbeat
from src._heartbeat import _emit_heartbeat, set_chunk_heartbeat, stop_if_orphaned


class StopIfOrphanedTests(unittest.TestCase):
    def test_parent_gone_stops_the_process(self):
        with mock.patch.object(_heartbeat.os, "getppid", return_value=1):
            with self.assertRaises(SystemExit):
                stop_if_orphaned(4242)

    def test_from_a_worker_thread_the_process_exits_at_once(self):
        with mock.patch.object(_heartbeat.os, "getppid", return_value=1), \
                mock.patch.object(_heartbeat.os, "_exit", side_effect=SystemExit(1)) as hard_exit:
            with self.assertRaises(SystemExit):
                stop_if_orphaned(4242, from_thread=True)
        hard_exit.assert_called_once_with(1)

    def test_default_parent_is_the_one_at_start(self):
        with mock.patch.object(_heartbeat.os, "getppid", return_value=_heartbeat._START_PPID):
            stop_if_orphaned()

    def test_parent_still_there_lets_the_work_go_on(self):
        # `stenoai ... | head`: the pipe is closed, but the shell that started
        # the run is still there and the note is still saved to disk.
        with mock.patch.object(_heartbeat.os, "getppid", return_value=4242):
            stop_if_orphaned(4242)

    def test_the_heartbeat_registry_does_not_swallow_the_stop(self):
        def sink(_done, _total):
            raise SystemExit(1)

        set_chunk_heartbeat(sink)
        self.addCleanup(set_chunk_heartbeat, None)
        with self.assertRaises(SystemExit):
            _emit_heartbeat(1, 2)

    def test_the_heartbeat_registry_still_swallows_an_ordinary_error(self):
        def sink(_done, _total):
            raise BrokenPipeError

        set_chunk_heartbeat(sink)
        self.addCleanup(set_chunk_heartbeat, None)
        _emit_heartbeat(1, 2)


@unittest.skipIf(sys.platform == "win32", "relies on reparenting")
class OrphanedChildTests(unittest.TestCase):
    """A real orphan: a child whose parent exits while it is mid-work."""

    CHILD = r"""
import os, sys, time
sys.path.insert(0, {root!r})
from src._heartbeat import _emit_heartbeat, set_chunk_heartbeat, stop_if_orphaned
parent = os.getppid()
marker = {marker!r}
guard = {guard!r}

def sink(done, total):
    try:
        sys.stdout.write("HEARTBEAT:%d/%d\n" % (done, total))
        sys.stdout.flush()
    except BrokenPipeError:
        if guard:
            stop_if_orphaned(parent)
        raise

set_chunk_heartbeat(sink)
for i in range(120):
    time.sleep(0.05)
    _emit_heartbeat(i, 120)  # swallows the BrokenPipeError, as in the backends
open(marker, "w").write("finished")
"""

    def _orphan(self, guard):
        """Run the child orphaned; True if it was gone within 3 s of its
        parent exiting, False if it ran on to the end (6 s of work)."""
        import tempfile
        import time

        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with tempfile.TemporaryDirectory() as tmp:
            marker = os.path.join(tmp, "marker")
            child = self.CHILD.format(root=root, marker=marker, guard=guard)
            # The middle process starts the child with a pipe, reads one line
            # and exits without waiting: the child is orphaned with a dead pipe.
            middle = (
                "import subprocess, sys\n"
                # stderr to DEVNULL: an inherited capture pipe would make
                # subprocess.run below wait for the child, not the middle.
                f"p = subprocess.Popen([sys.executable, '-c', {child!r}], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)\n"
                "p.stdout.readline()\n"
                "print(p.pid, flush=True)\n"
            )
            out = subprocess.run([sys.executable, "-c", middle], capture_output=True, text=True, timeout=30)
            pid = int(out.stdout.strip())
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    return not os.path.exists(marker)
                time.sleep(0.1)
            os.kill(pid, 9)
            return False

    def test_orphan_stops_at_its_next_heartbeat(self):
        self.assertTrue(self._orphan(guard=True))

    def test_control_without_the_guard_the_orphan_runs_on(self):
        self.assertFalse(self._orphan(guard=False))

if __name__ == "__main__":
    unittest.main()
