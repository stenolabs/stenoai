"""Exercise the Linux ffmpeg download stage with deterministic HTTP payloads."""
import io
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest


@unittest.skipUnless(
    os.name == 'posix' and all(shutil.which(tool) for tool in ('bash', 'tar', 'xz')),
    'Linux download stage requires a POSIX shell, tar and xz',
)
class LinuxFfmpegDownloadTests(unittest.TestCase):
    def run_download(self, mode):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scripts = root / 'scripts'
            scripts.mkdir()
            stubs = root / 'stubs'
            stubs.mkdir()
            # Execute the actual ffmpeg stage without downloading unrelated Ollama.
            source = (Path(__file__).resolve().parents[1] / 'scripts/download-ollama.sh').read_text()
            script = scripts / 'download.sh'
            script.write_text(source.split('# --- Download Ollama ---')[0])
            payload = b'fake ffmpeg\n' + b'\0' * 5_000_000
            with tarfile.open(root / 'valid.tar.xz', 'w:xz') as archive:
                entry = tarfile.TarInfo('ffmpeg-static/ffmpeg')
                entry.size = len(payload)
                archive.addfile(entry, io.BytesIO(payload))
            # The fallback source (BtbN builds) nests the binary under bin/.
            with tarfile.open(root / 'valid-bin.tar.xz', 'w:xz') as archive:
                entry = tarfile.TarInfo('ffmpeg-master-latest-linux64-gpl/bin/ffmpeg')
                entry.size = len(payload)
                archive.addfile(entry, io.BytesIO(payload))
            with tarfile.open(root / 'missing.tar.xz', 'w:xz') as archive:
                entry = tarfile.TarInfo('ffmpeg-static/README')
                archive.addfile(entry, io.BytesIO(b''))
            for name, body in {
                'uname': 'echo Linux\n',
                'sleep': 'exit 0\n',
                'curl': '''count=0
[ ! -f "$FIXTURE_ROOT/count" ] || count=$(cat "$FIXTURE_ROOT/count")
count=$((count + 1))
echo "$count" > "$FIXTURE_ROOT/count"
while [ "$#" -gt 0 ]; do
    if [ "$1" = -o ]; then shift; output=$1; fi
    shift
done
case "$FIXTURE_MODE" in
    invalid) printf '<html>upstream unavailable</html>' > "$output" ;;
    missing) cp "$FIXTURE_ROOT/missing.tar.xz" "$output" ;;
    retry)
        if [ "$count" -eq 1 ]; then
            printf '<html>upstream unavailable</html>' > "$output"
        else
            cp "$FIXTURE_ROOT/valid.tar.xz" "$output"
        fi ;;
    fallback)
        # The primary source fails every attempt; the second source serves a
        # valid archive in the other layout.
        if [ "$count" -le 3 ]; then
            printf '<html>upstream unavailable</html>' > "$output"
        else
            cp "$FIXTURE_ROOT/valid-bin.tar.xz" "$output"
        fi ;;
    valid) cp "$FIXTURE_ROOT/valid.tar.xz" "$output" ;;
esac
''',
            }.items():
                stub = stubs / name
                stub.write_text('#!/bin/sh\n' + body)
                stub.chmod(0o755)
            result = subprocess.run(
                ['bash', str(script)], capture_output=True, text=True,
                env={**os.environ, 'PATH': str(stubs) + os.pathsep + os.environ['PATH'],
                     'FIXTURE_ROOT': str(root), 'FIXTURE_MODE': mode},
                timeout=30,
            )
            return result, int((root / 'count').read_text()), (root / 'bin/ffmpeg').exists()

    def test_valid_archive_succeeds_without_retry(self):
        result, calls, extracted = self.run_download('valid')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls, 1)
        self.assertTrue(extracted)

    def test_http_200_error_page_is_retried(self):
        result, calls, extracted = self.run_download('retry')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls, 2)
        self.assertTrue(extracted)

    def test_invalid_payloads_fail_after_bounded_retries(self):
        for mode in ('invalid', 'missing'):
            with self.subTest(mode=mode):
                result, calls, extracted = self.run_download(mode)
                self.assertNotEqual(result.returncode, 0)
                # Three attempts per source, two sources.
                self.assertEqual(calls, 6)
                self.assertFalse(extracted)
                self.assertIn('from any source', result.stderr)

    def test_falls_back_to_the_second_source(self):
        result, calls, extracted = self.run_download('fallback')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls, 4)
        self.assertTrue(extracted)
        self.assertIn('Falling back to the next ffmpeg source', result.stderr)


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
