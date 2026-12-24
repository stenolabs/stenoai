"""Exercise the ffmpeg build dispatch without network or a toolchain."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import re
import unittest

REPO = Path(__file__).resolve().parents[1]
FFMPEG_VERSION = re.search(
    r'^FFMPEG_VERSION="([^"]+)"', (REPO / 'scripts/ffmpeg-source.sh').read_text(), re.M,
).group(1)


def _copy_dispatch_scripts(scripts):
    """download-ollama.sh up to its Ollama part, plus the version file it sources."""
    source = (REPO / 'scripts/download-ollama.sh').read_text()
    (scripts / 'download-ollama.sh').write_text(source.split('# --- Download Ollama ---')[0])
    shutil.copy(REPO / 'scripts/ffmpeg-source.sh', scripts / 'ffmpeg-source.sh')
    return scripts / 'download-ollama.sh'


@unittest.skipUnless(os.name == 'posix' and shutil.which('bash'), 'needs bash')
class LinuxFfmpegBuildDispatchTests(unittest.TestCase):
    def run_stage(self, mode, prebuilt=None):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scripts = root / 'scripts'
            scripts.mkdir()
            stubs = root / 'stubs'
            stubs.mkdir()
            script = _copy_dispatch_scripts(scripts)
            (root / 'build-calls').touch()
            builder = scripts / 'build-ffmpeg-minimal.sh'
            builder.write_text('''#!/bin/bash
echo "$1" >> "$FIXTURE_ROOT/build-calls"
if [ -n "${FFMPEG_TARGET:-}" ]; then echo "cross-build target leaked" >&2; exit 8; fi
if [ "$FIXTURE_MODE" = fail ]; then exit 7; fi
mkdir -p "$(dirname "$1")"
printf '#!/bin/sh\\n' > "$1"
if [ "$FIXTURE_MODE" = bad-version ]; then
    printf 'echo "ffmpeg version 6.0"\\n' >> "$1"
else
    printf 'echo "ffmpeg version %s Copyright"\\n' "$FIXTURE_VERSION" >> "$1"
fi
yes '#' | head -c 1000000 >> "$1"
chmod +x "$1"
''')
            builder.chmod(0o755)
            if prebuilt and prebuilt != 'missing':
                # What a CI cache restore leaves in bin/: run the stub builder
                # once up front, outside the script under test.
                (root / 'prebuild').mkdir()
                subprocess.run(
                    ['bash', str(builder), str(root / 'bin/ffmpeg')], check=True,
                    env={**os.environ, 'FIXTURE_ROOT': str(root / 'prebuild'),
                         'FIXTURE_MODE': prebuilt, 'FIXTURE_VERSION': FFMPEG_VERSION,
                         'FFMPEG_TARGET': ''},
                )
            for name, body in {
                'uname': '#!/bin/sh\necho Linux\n',
                'curl': '#!/bin/sh\necho unexpected curl >&2; exit 99\n',
            }.items():
                stub = stubs / name
                stub.write_text(body)
                stub.chmod(0o755)
            result = subprocess.run(
                ['bash', str(script)], capture_output=True, text=True,
                env={**os.environ, 'PATH': str(stubs) + os.pathsep + os.environ['PATH'],
                     'FIXTURE_ROOT': str(root), 'FIXTURE_MODE': mode,
                     # Left over from a cross-build; bin/ still gets the native ffmpeg.
                     'FFMPEG_TARGET': 'windows-x86_64',
                     'FIXTURE_VERSION': FFMPEG_VERSION,
                     'STENOAI_FFMPEG_PREBUILT': 'true' if prebuilt else ''}, timeout=30,
            )
            calls = (root / 'build-calls').read_text().splitlines()
            return result, calls, (root / 'bin/ffmpeg').exists()

    def test_builds_once_and_uses_local_output(self):
        result, calls, built = self.run_stage('valid')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(calls), 1)
        self.assertEqual(Path(calls[0]).name, 'ffmpeg')
        self.assertTrue(built)

    def test_failed_build_stops(self):
        result, calls, built = self.run_stage('fail')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(len(calls), 1)
        self.assertFalse(built)

    def test_wrong_version_stops(self):
        result, calls, built = self.run_stage('bad-version')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(len(calls), 1)
        self.assertTrue(built)
        self.assertIn(f'not {FFMPEG_VERSION}', result.stderr)

    def test_cached_build_is_checked_not_rebuilt(self):
        result, calls, built = self.run_stage('valid', prebuilt='valid')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls, [])
        self.assertTrue(built)

    def test_cached_build_with_wrong_version_stops(self):
        result, calls, _ = self.run_stage('valid', prebuilt='bad-version')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, [])
        self.assertIn(f'not {FFMPEG_VERSION}', result.stderr)

    def test_missing_cached_build_stops(self):
        result, calls, built = self.run_stage('valid', prebuilt='missing')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, [])
        self.assertFalse(built)


WINDOWS_FFMPEG_STUB = '''#!/bin/bash
echo "$1" >> "$FIXTURE_ROOT/build-calls"
mkdir -p "$(dirname "$1")"
cat > "$1" <<'STUB'
#!/bin/bash
for arg in "$@"; do
    if [ "$arg" = -L ]; then
        echo "${FIXTURE_LICENSE:-GNU Lesser General Public License}"
        exit "${FIXTURE_LICENSE_EXIT:-0}"
    fi
done
echo "ffmpeg version ${FIXTURE_VERSION} Copyright (c) 2000-2025 the FFmpeg developers"
echo "configuration: --disable-everything ${FIXTURE_CONFIG:-}"
STUB
yes '#' | head -c 1000000 >> "$1"
chmod +x "$1"
'''


@unittest.skipUnless(os.name == 'posix' and shutil.which('bash'), 'needs bash')
class WindowsFfmpegBuildDispatchTests(unittest.TestCase):
    """The Git Bash branch builds ffmpeg.exe through MSYS2 and checks its licence."""

    def run_stage(self, extra_env=None, with_msys2=True, prebuilt=False):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scripts = root / 'scripts'
            scripts.mkdir()
            stubs = root / 'stubs'
            stubs.mkdir()
            script = _copy_dispatch_scripts(scripts)
            builder = scripts / 'build-ffmpeg-minimal.sh'
            builder.write_text(WINDOWS_FFMPEG_STUB)
            builder.chmod(0o755)
            if prebuilt:
                # What a CI cache restore leaves in bin/.
                (root / 'prebuild').mkdir()
                subprocess.run(
                    ['bash', str(builder), str(root / 'bin/ffmpeg.exe')], check=True,
                    env={**os.environ, 'FIXTURE_ROOT': str(root / 'prebuild')},
                )
            msys2_root = root / 'msys64'
            if with_msys2:
                (msys2_root / 'usr/bin').mkdir(parents=True)
                # Stands in for MSYS2's bash: records the MSYSTEM environment
                # and runs the command with the host bash.
                msys2_bash = msys2_root / 'usr/bin/bash.exe'
                msys2_bash.write_text(
                    '#!/bin/bash\n'
                    'echo "$MSYSTEM" >> "$FIXTURE_ROOT/msystem"\n'
                    'shift\n'
                    'case "$1" in *"command -v gcc"*) [ -n "$FIXTURE_NO_GCC" ] && exit 1 ;; esac\n'
                    'exec bash -c "$@"\n'
                )
                msys2_bash.chmod(0o755)
            for name, body in {
                'uname': '#!/bin/sh\necho MINGW64_NT-10.0-20348\n',
                'cygpath': '#!/bin/sh\necho "$2"\n',
                'curl': '#!/bin/sh\necho unexpected curl >&2; exit 99\n',
                'gcc': '#!/bin/sh\nexit 0\n',
                'pacman': '#!/bin/sh\necho unexpected pacman >&2; exit 98\n',
                'make': '#!/bin/sh\nexit 0\n',
                'cmp': '#!/bin/sh\nexit 0\n',
            }.items():
                stub = stubs / name
                stub.write_text(body)
                stub.chmod(0o755)
            result = subprocess.run(
                ['bash', str(script)], capture_output=True, text=True,
                env={**os.environ, 'PATH': str(stubs) + os.pathsep + os.environ['PATH'],
                     'FIXTURE_ROOT': str(root), 'MSYS2_ROOT': str(msys2_root),
                     'FIXTURE_VERSION': FFMPEG_VERSION,
                     'STENOAI_FFMPEG_PREBUILT': 'true' if prebuilt else '',
                     **(extra_env or {})},
                timeout=30,
            )
            calls_file = root / 'build-calls'
            calls = calls_file.read_text().splitlines() if calls_file.exists() else []
            msystem_file = root / 'msystem'
            msystems = msystem_file.read_text().split() if msystem_file.exists() else []
            return result, calls, msystems

    def test_builds_ffmpeg_exe_in_a_ucrt64_shell(self):
        result, calls, msystems = self.run_stage()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(calls), 1)
        self.assertEqual(Path(calls[0]).name, 'ffmpeg.exe')
        self.assertTrue(msystems)
        self.assertEqual(set(msystems), {'UCRT64'})

    def test_missing_msys2_stops_with_a_hint(self):
        result, calls, _ = self.run_stage(with_msys2=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, [])
        self.assertIn('MSYS2 not found', result.stderr)

    def test_gpl_nonfree_or_v3_build_is_rejected(self):
        for flag in ('--enable-gpl', '--enable-nonfree', '--enable-version3'):
            with self.subTest(flag=flag):
                result, _, _ = self.run_stage({'FIXTURE_CONFIG': flag})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('not an LGPL-2.1 build', result.stderr)

    def test_binary_that_does_not_report_the_lgpl_is_rejected(self):
        result, _, _ = self.run_stage({'FIXTURE_LICENSE': 'GNU General Public License'})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('does not report the LGPL', result.stderr)

    def test_license_output_from_a_failing_binary_is_not_trusted(self):
        result, _, _ = self.run_stage({'FIXTURE_LICENSE_EXIT': '9'})
        self.assertNotEqual(result.returncode, 0)

    def test_cached_ffmpeg_exe_needs_no_msys2_but_is_checked(self):
        result, calls, msystems = self.run_stage(with_msys2=False, prebuilt=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls, [])
        self.assertEqual(msystems, [])
        result, _, _ = self.run_stage(
            {'FIXTURE_CONFIG': '--enable-gpl'}, with_msys2=False, prebuilt=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('not an LGPL-2.1 build', result.stderr)

    def test_missing_toolchain_is_reported_not_installed(self):
        # Without gcc in the MSYS2 shell the script stops with the pacman
        # command to run, instead of updating the user's MSYS2 itself.
        result, calls, _ = self.run_stage({'FIXTURE_NO_GCC': '1'})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, [])
        self.assertIn('pacman -Syu', result.stderr)


@unittest.skipUnless(
    os.name == 'posix' and shutil.which('bash') and shutil.which('python3'),
    'needs bash and python3',
)
class ExtractZipTests(unittest.TestCase):
    """extract_zip falls back to Python's zipfile where unzip is missing."""

    def test_extracts_with_python_when_neither_unzip_nor_powershell_exists(self):
        import re
        import zipfile

        source = (Path(__file__).resolve().parents[1] / 'scripts/download-ollama.sh').read_text()
        # bash keeps the last definition, so a second one would silently win.
        definitions = re.findall(r'^extract_zip\(\) \{.*?^\}', source, re.S | re.M)
        self.assertEqual(len(definitions), 1)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with zipfile.ZipFile(root / 'a.zip', 'w') as archive:
                archive.writestr('dir/file.txt', 'payload')
            # A PATH with python3 only: no unzip, no powershell.exe, no 7z.
            stubs = root / 'stubs'
            stubs.mkdir()
            (stubs / 'python3').symlink_to(shutil.which('python3'))
            result = subprocess.run(
                [shutil.which('bash'), '-c', definitions[-1] + '\nextract_zip a.zip out'],
                cwd=root, capture_output=True, text=True, timeout=30,
                env={'PATH': str(stubs)},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((root / 'out/dir/file.txt').read_text(), 'payload')
