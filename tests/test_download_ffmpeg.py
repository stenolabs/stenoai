"""Exercise the Linux ffmpeg build dispatch without network or a toolchain."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


@unittest.skipUnless(os.name == 'posix' and shutil.which('bash'), 'needs bash')
class LinuxFfmpegBuildDispatchTests(unittest.TestCase):
    def run_stage(self, mode):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scripts = root / 'scripts'
            scripts.mkdir()
            stubs = root / 'stubs'
            stubs.mkdir()
            source = (Path(__file__).resolve().parents[1] / 'scripts/download-ollama.sh').read_text()
            script = scripts / 'download-ollama.sh'
            script.write_text(source.split('# --- Download Ollama ---')[0])
            builder = scripts / 'build-ffmpeg-minimal.sh'
            builder.write_text('''#!/bin/bash
echo "$1" >> "$FIXTURE_ROOT/build-calls"
if [ "$FIXTURE_MODE" = fail ]; then exit 7; fi
mkdir -p "$(dirname "$1")"
printf '#!/bin/sh\\n' > "$1"
if [ "$FIXTURE_MODE" = bad-version ]; then
    printf 'echo "ffmpeg version 6.0"\\n' >> "$1"
else
    printf 'echo "ffmpeg version 7.1.1"\\n' >> "$1"
fi
yes '#' | head -c 1000000 >> "$1"
chmod +x "$1"
''')
            builder.chmod(0o755)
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
                     'FIXTURE_ROOT': str(root), 'FIXTURE_MODE': mode}, timeout=30,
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
        self.assertIn('not 7.1.1', result.stderr)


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
