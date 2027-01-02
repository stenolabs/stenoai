"""
Ollama manager for bundled Ollama binary.

Handles finding and running the bundled Ollama binary that ships with StenoAI,
eliminating the need for users to install Ollama separately.
"""

import contextlib
import logging
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Optional

from src.subprocess_env import credential_free_env

logger = logging.getLogger(__name__)

# Platform-specific executable suffix (PyInstaller and Ollama both append .exe on Windows).
_EXE_SUFFIX = ".exe" if sys.platform == "win32" else ""

# Ollama download URL for macOS
OLLAMA_DOWNLOAD_URL = "https://github.com/ollama/ollama/releases/download/v0.16.3/ollama-darwin.tgz"


def get_bundled_ollama_dir() -> Optional[Path]:
    """
    Get the path to the bundled Ollama directory.

    Returns:
        Path to the ollama directory, or None if not found
    """
    binary_name = f"ollama{_EXE_SUFFIX}"

    # When running from PyInstaller bundle
    if getattr(sys, 'frozen', False):
        # PyInstaller sets _MEIPASS to the temp directory where files are extracted
        base_path = Path(sys._MEIPASS)
        ollama_dir = base_path / 'ollama'
        if (ollama_dir / binary_name).exists():
            return ollama_dir

        # Also check relative to executable
        exe_dir = Path(sys.executable).parent
        ollama_dir = exe_dir / 'ollama'
        if (ollama_dir / binary_name).exists():
            return ollama_dir

    # Development mode - check bin directory
    dev_ollama_dir = Path(__file__).parent.parent / 'bin'
    if (dev_ollama_dir / binary_name).exists():
        return dev_ollama_dir

    return None


def get_ollama_binary() -> Optional[Path]:
    """
    Get the path to the Ollama binary.

    Checks in order:
    1. Bundled Ollama (in PyInstaller bundle or dev bin/)
    2. System Ollama (in PATH or common locations)

    Returns:
        Path to ollama binary, or None if not found
    """
    binary_name = f"ollama{_EXE_SUFFIX}"

    # Check bundled first
    bundled_dir = get_bundled_ollama_dir()
    if bundled_dir:
        ollama_path = bundled_dir / binary_name
        if ollama_path.exists():
            logger.info(f"Using bundled Ollama: {ollama_path}")
            return ollama_path

    # Check PATH first (shutil.which is cross-platform; honours PATHEXT on Windows)
    on_path = shutil.which("ollama")
    if on_path:
        logger.info(f"Using system Ollama from PATH: {on_path}")
        return Path(on_path)

    # Fall back to common system install locations
    if sys.platform == "win32":
        local_app = os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local"))
        system_paths = [
            Path(local_app) / "Programs" / "Ollama" / "ollama.exe",
            Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Ollama" / "ollama.exe",
        ]
    else:
        system_paths = [
            Path("/opt/homebrew/bin/ollama"),  # Homebrew on Apple Silicon
            Path("/usr/local/bin/ollama"),     # Homebrew on Intel
            Path("/usr/bin/ollama"),           # System installation
        ]

    for path in system_paths:
        if path.exists():
            logger.info(f"Using system Ollama: {path}")
            return path

    logger.warning("No Ollama binary found")
    return None


def get_ollama_env() -> dict:
    """
    Get environment variables needed to run bundled Ollama.

    Sets up library paths for the bundled dylibs.

    Returns:
        Dictionary of environment variables
    """
    env = credential_free_env()
    # Cloud-ASR, cloud-LLM, and org-adapter credentials are injected only for
    # the short-lived backend CLI. Ollama is detached and may outlive that
    # process, so never copy those credentials into its server or runners.
    # Ollama asks ollama.com for model recommendations at start and every few
    # hours. Steno does not use them, nor Ollama's cloud models.
    env.setdefault('OLLAMA_NO_CLOUD', '1')

    bundled_dir = get_bundled_ollama_dir()
    if bundled_dir:
        ollama_dir_str = str(bundled_dir)

        if sys.platform == "darwin":
            # macOS uses DYLD_LIBRARY_PATH for dylib resolution
            existing = env.get('DYLD_LIBRARY_PATH', '')
            env['DYLD_LIBRARY_PATH'] = (
                f"{ollama_dir_str}{os.pathsep}{existing}" if existing else ollama_dir_str
            )
            # Do NOT set MLX_METAL_PATH: Ollama (v0.31.1+) ships its Metal
            # library under versioned subdirectories (mlx_metal_v3/,
            # mlx_metal_v4/) selected by its own internal GPU-family
            # detection, not a flat <bundle>/mlx.metallib file. Pointing
            # this at the old flat path (stale since Ollama moved to the
            # versioned layout) makes it point at a file that no longer
            # exists. Leaving it unset matches how a standalone
            # (non-bundled) Ollama install behaves.
            logger.debug(f"Set DYLD_LIBRARY_PATH: {env['DYLD_LIBRARY_PATH']}")
        elif sys.platform == "win32":
            # Windows uses PATH for DLL resolution; ollama's GPU libs live under
            # ollama/lib/ollama/ (preserved by stenoai.spec's recursive walk).
            existing = env.get('PATH', '')
            env['PATH'] = (
                f"{ollama_dir_str}{os.pathsep}{existing}" if existing else ollama_dir_str
            )
        else:
            # Linux: LD_LIBRARY_PATH for .so resolution
            existing = env.get('LD_LIBRARY_PATH', '')
            if getattr(sys, "frozen", False):
                # PyInstaller put the bundle's own libraries there. The system's
                # Vulkan drivers must not load those: a driver that needs a newer
                # libstdc++ would fail, and Ollama would fall back to the CPU.
                existing = env.pop('LD_LIBRARY_PATH_ORIG', '')
            env['LD_LIBRARY_PATH'] = (
                f"{ollama_dir_str}{os.pathsep}{existing}" if existing else ollama_dir_str
            )

    return env


def is_ollama_running() -> bool:
    """
    Check if Ollama server is running.

    Returns:
        True if Ollama is responding, False otherwise
    """
    try:
        import httpx
        response = httpx.get('http://127.0.0.1:11434/api/tags', timeout=2)
        return response.status_code == 200
    except Exception:
        return False



def _get_pid_file() -> Path:
    """Get the path to the Ollama PID file.

    It lives in the user-data directory, not in the bundle, so two instances
    that run from the same bundle (an e2e run against the installed app, with
    its own STENOAI_USER_DATA_DIR) never read each other's file.
    """
    from src.config import get_user_data_dir

    return get_user_data_dir() / 'ollama.pid'


def _process_start_time(pid: int) -> str:
    """The start time of a process as the OS reports it, or '' if unreadable.

    It is only compared for equality, and app/ollama-pid.js reads the same
    source per platform: field 22 of /proc/<pid>/stat on Linux, `ps -o lstart=`
    on macOS, and CreationDate as a FILETIME on Windows.
    """
    try:
        if sys.platform.startswith("linux"):
            stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
            # The command name (field 2) is in parentheses and may contain spaces.
            fields = stat[stat.rindex(")") + 2:].split(" ")
            return fields[19] if len(fields) > 19 else ""
        if sys.platform == "win32":
            command = (
                f'(Get-CimInstance Win32_Process -Filter "ProcessId={pid}")'
                ".CreationDate.ToFileTimeUtc()"
            )
            out = subprocess.run(
                ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
                capture_output=True,
                text=True,
                timeout=5,
                env=credential_free_env(),
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            ).stdout
        else:
            out = subprocess.run(
                ["ps", "-p", str(pid), "-o", "lstart="],
                capture_output=True,
                text=True,
                timeout=5,
                env=credential_free_env({"LC_ALL": "C", "TZ": "UTC"}),
            ).stdout
        lines = out.splitlines()
        return lines[0].strip() if lines else ""
    except Exception:
        return ""


def _write_pid(pid: int, binary: Path) -> None:
    """Write Ollama's PID, binary and start time so Electron can stop it on quit.

    Electron stops the PID only while it is still `<binary> serve` with the same
    start time, so a stale file whose PID was reused stops nothing.
    """
    try:
        pid_file = _get_pid_file()
        pid_file.parent.mkdir(parents=True, exist_ok=True)
        start_time = _process_start_time(pid)
        pid_file.write_text(f"{pid}\n{binary}\n{start_time}\n", encoding="utf-8")
    except Exception as e:
        logger.debug(f"Could not write Ollama PID file: {e}")


# The PID file's content could not be read (not merely missing): nothing
# reliable to restore, so a withdrawal leaves the file alone.
_PID_UNREADABLE = object()


def _read_pid_text():
    """Return the PID file's raw content, None when there is none, or
    _PID_UNREADABLE when it exists but could not be read."""
    try:
        return _get_pid_file().read_text(encoding='utf-8')
    except FileNotFoundError:
        return None
    except Exception as e:
        logger.debug(f"Could not read Ollama PID file: {e}")
        return _PID_UNREADABLE


@contextlib.contextmanager
def _pid_file_lock(timeout: float = 2.0):
    """Serialize PID-file ownership changes between concurrent starters.

    A starter holds it from reading the PID file until its server answers or
    gives up. It is an OS file lock (filelock), so the OS drops it when its
    holder exits or crashes: there is no stale age to guess.

    Yields True when the lock was taken, False when another holder kept it
    past `timeout`, and None when the lock cannot be used at all (then the
    spawn path still starts Ollama). Callers that only rewrite ownership
    (see _restore_pid) must skip unless it is True.
    """
    import filelock

    lock = None
    state: Optional[bool] = None
    try:
        lock_path = _get_pid_file().with_name('ollama.pid.lock')
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        lock = filelock.FileLock(str(lock_path), timeout=timeout)
        lock.acquire()
        state = True
    except filelock.Timeout:
        logger.debug("Ollama PID lock busy")
        lock, state = None, False
    except Exception as e:
        logger.debug(f"Could not take Ollama PID lock: {e}")
        lock, state = None, None
    try:
        yield state
    finally:
        if lock is not None:
            try:
                lock.release()
            except Exception as e:
                logger.debug(f"Could not release Ollama PID lock: {e}")


def _restore_pid(previous, ours: int, lock_held: bool = False) -> None:
    """Undo our PID write once our process turned out not to be the server.

    Only while the file still holds our PID: a later writer may have
    recorded its own process since, and that record must stay. Runs under
    the PID lock, so that check and the restore cannot interleave with
    another starter's write; `lock_held` says the caller already holds it.
    """
    if lock_held:
        _restore_pid_locked(previous, ours)
        return
    with _pid_file_lock() as locked:
        if locked is not True:
            # Without the lock another starter may write between our check
            # and the restore; leaving our PID is the smaller harm than
            # overwriting a newer server's record.
            logger.debug("Ollama PID lock busy; leaving the PID file as it is")
            return
        _restore_pid_locked(previous, ours)


def _restore_pid_locked(previous, ours: int) -> None:
    current = _read_pid_text()
    # The file is `pid\nbinary\nstart_time\n` (see _write_pid): only
    # the first line names the process.
    current_pid = current.split('\n', 1)[0].strip() if isinstance(current, str) else None
    if current_pid != str(ours):
        return
    if previous is _PID_UNREADABLE:
        return
    if previous is None:
        _clear_pid()
        return
    try:
        _get_pid_file().write_text(previous, encoding='utf-8')
    except Exception as e:
        logger.debug(f"Could not restore Ollama PID file: {e}")


def _clear_pid() -> None:
    """Remove the PID file."""
    try:
        _get_pid_file().unlink(missing_ok=True)
    except Exception:
        pass


# How long to keep polling after our own `ollama serve` exited, in case a
# concurrently started server owns the port and is still starting.
OLLAMA_EXIT_GRACE_SECONDS = 5


def _protect_from_ollama_memory(pid: int) -> None:
    """Linux: when memory runs out, lose the AI model rather than the whole app.

    systemd stops every process of a unit once the kernel killed one of them for
    lack of memory, and Ollama would run in the unit of the app. It gets a scope
    of its own and is marked as the first to go; model processes started later
    inherit both. Best effort, see app/linux-ollama-scope.js, which does the
    same for the server Electron starts.
    """
    if not sys.platform.startswith("linux"):
        return
    try:
        Path(f"/proc/{pid}/oom_score_adj").write_text("500", encoding="utf-8")
    except OSError as e:
        logger.debug(f"Could not mark Ollama for the OOM killer: {e}")
    env = credential_free_env()
    if getattr(sys, "frozen", False):
        # busctl is the system's: it must not load the bundle's libraries.
        env.pop('LD_LIBRARY_PATH', None)
        original = env.pop('LD_LIBRARY_PATH_ORIG', '')
        if original:
            env['LD_LIBRARY_PATH'] = original
    try:
        subprocess.run(
            [
                'busctl', '--user', '--quiet', 'call',
                'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager',
                'StartTransientUnit', 'ssa(sv)a(sa(sv))',
                f'steno-ollama-{pid}.scope', 'fail', '2', 'PIDs', 'au', '1', str(pid),
                'CollectMode', 's', 'inactive-or-failed', '0',
            ],
            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2, check=True,
        )
    except (OSError, subprocess.SubprocessError) as e:
        logger.debug(f"Could not give Ollama its own systemd scope: {e}")


def start_ollama_server(wait: bool = True, timeout: int = 30) -> bool:
    """
    Start the Ollama server if not already running.

    Args:
        wait: If True, wait for server to be ready. With False the lock is
            released right after the spawn, so a concurrent starter can still
            spawn a second server; only use it where nothing else starts Ollama.
        timeout: Maximum seconds to wait for server

    Returns:
        True if server is running, False if failed to start
    """
    if is_ollama_running():
        logger.info("Ollama server is already running")
        return True

    ollama_binary = get_ollama_binary()
    if not ollama_binary:
        logger.error("Cannot start Ollama - binary not found")
        return False

    try:
        env = get_ollama_env()

        # Start Ollama server in background, detached from this process so it
        # outlives the short-lived CLI invocation that spawns it. start_new_session
        # is POSIX-only; on Windows the equivalent is CREATE_NEW_PROCESS_GROUP.
        logger.info(f"Starting Ollama server: {ollama_binary}")
        popen_kwargs: dict = {
            "env": env,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
        }
        if sys.platform == "win32":
            popen_kwargs["creationflags"] = (
                subprocess.CREATE_NEW_PROCESS_GROUP  # type: ignore[attr-defined]
                | getattr(subprocess, "DETACHED_PROCESS", 0)
            )
        else:
            popen_kwargs["start_new_session"] = True
        # Record our PID right away, so a quit while the server is still
        # starting stops it too. Keep what was there: if our process turns
        # out to have lost the port to a server started elsewhere, that
        # server's PID goes back (see _restore_pid), so Electron's quit
        # handler does not end up holding our dead PID instead.
        # The lock is held from the read until our server answers or gives
        # up. A concurrent starter waits for it and then finds the server
        # running, instead of spawning a second `ollama serve` that would
        # only lose the port and leave its own PID in the file.
        # One deadline covers both the wait for the lock and the wait for
        # the server.
        deadline = time.monotonic() + timeout
        with _pid_file_lock(timeout=timeout if wait else 2.0) as locked:
            if locked is False:
                # Another starter held the lock the whole time. It is the
                # one starting Ollama; spawning past it would only race it
                # for the port and overwrite its PID without the lock.
                running = is_ollama_running()
                if not running:
                    logger.error("Ollama is still being started by another process")
                return running
            if is_ollama_running():
                logger.info("Ollama server is already running")
                return True
            if wait and time.monotonic() >= deadline:
                # The lock came free only at the deadline: the previous
                # holder gave up, maybe with its server still coming up. A
                # spawn now could not be waited for and would only replace
                # that server's PID.
                logger.error(f"Ollama server did not start within {timeout} seconds")
                return False
            previous_pid_text = _read_pid_text()
            proc = subprocess.Popen([str(ollama_binary), 'serve'], **popen_kwargs)
            _write_pid(proc.pid, ollama_binary)
            _protect_from_ollama_memory(proc.pid)

            if not wait:
                return True

            # Wait for server to be ready (bail early if ollama serve exits)
            while time.monotonic() < deadline:
                if is_ollama_running():
                    if proc.poll() is not None:
                        _restore_pid(previous_pid_text, proc.pid, locked is True)
                    logger.info("Ollama server is ready")
                    return True
                if proc.poll() is not None:
                    # Our process is gone. It may have lost the port to
                    # another `ollama serve` that is still coming up, so
                    # give that one a short grace period before reporting
                    # failure. Our PID is withdrawn so the file names the
                    # surviving server again.
                    _restore_pid(previous_pid_text, proc.pid, locked is True)
                    grace_deadline = min(deadline, time.monotonic() + OLLAMA_EXIT_GRACE_SECONDS)
                    while time.monotonic() < grace_deadline:
                        if is_ollama_running():
                            logger.info("Ollama server is ready (started by another process)")
                            return True
                        time.sleep(0.5)
                    logger.error(f"Ollama server exited prematurely with code {proc.returncode}")
                    return False
                time.sleep(0.5)

            # Still starting at the deadline: its PID stays recorded, so
            # quit can stop it. If it exited during the last sleep, withdraw
            # it.
            if proc.poll() is not None:
                _restore_pid(previous_pid_text, proc.pid, locked is True)
            logger.error(f"Ollama server did not start within {timeout} seconds")
            return False

    except Exception as e:
        logger.error(f"Failed to start Ollama server: {e}")
        return False
