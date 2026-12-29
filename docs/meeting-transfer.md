# Steno meeting packages

Steno can exchange `.stenomeeting` files with the Swift Steno app on Mac,
iPhone and iPad, on macOS, Windows and Linux alike.

## Receive a meeting

Choose **Import Steno package…** in the recording options menu, drop a package
onto Steno, or open it from Finder, Explorer or your Linux file manager
(**Open With → Steno**). Opening a package also works when Steno is closed.
Confirm the title and included content before importing. Packages received
through AirDrop use the same file-opening path.

Imported notes appear under **My notes**. Transcripts retain their structured
timing, speaker labels and language provenance for subsequent export. Importing
the same package again opens the existing meeting and preserves local edits.
A changed package with the same source meeting ID produces a conflict instead
of overwriting the existing meeting.

## Send a meeting

Open a saved meeting, then choose **Share Steno package…** in its **More options**
menu. The package includes the saved summary, personal notes and transcript.
Select **Include audio** if the recipient should also receive the recording;
audio is excluded by default.

On macOS, choose **Save and share…**, select a new file location, then choose
**AirDrop** in the sharing menu. **Save…** creates the package without opening
that menu. The saved file remains at the selected location after sharing.
Windows and Linux offer **Save…** only: move the file to the other device any
way you like, for example a USB stick, a cloud folder or a messenger. Packages
are not encrypted, so store and share them with the same care as the meeting.

Recording or processing must finish before importing or exporting. Unsaved
editor changes are not part of the export.

## Compatibility and limits

- The format is version 1 of Swift Steno's uncompressed AppleArchive `AA01`
  contract, with `org.steno.meeting-transfer` as its document type.
- Meeting title, creation date, notes, transcript segments, word timings,
  speaker display labels, and explicit/estimated language provenance are
  preserved where present. Plain legacy transcripts remain plain text; export
  does not invent speaker identities or word timings.
- Optional audio supports PCM, AAC-LC and the documented Opus CAF subset.
  On Apple Silicon macOS, PCM WAV/CAF export copies use a native AAC-LC helper
  (64 kbit/s mono, 128 kbit/s stereo where the source rate supports it).
  Original recordings remain unchanged. Existing AAC/Opus CAF is re-exported
  byte-identically. Small or multichannel PCM CAF is retained; PCM CAF is also
  retained when AAC would be larger.
  WebM Opus uses native packet remux without re-encoding, preserving pre-skip
  and final trim. Only a single 48 kHz mono/stereo mapping-family-0 track with
  contiguous timestamps is supported. Unsupported gaps, offsets, lacing,
  codec headers or padding fail explicitly, with no ffmpeg fallback.
  Other recording formats retain the existing ffmpeg-to-PCM normalization
  before native AAC encoding; multichannel normalized PCM remains PCM. Native
  helper failures never trigger a fallback.
  Windows and Linux have no native helper: the bundled ffmpeg converts a WAV,
  WebM or other recording to a 16-bit PCM CAF at its original rate and channel
  count. That is larger than AAC (about 690 MB per hour of 48 kHz stereo), so
  audio stays opt-in. A recording that is already a CAF, and imported AAC and
  Opus tracks, are re-exported byte-identically, so a 24-bit or float PCM CAF
  stays as it is.
  Gaps of more than about a tenth of a second in the recording's timestamps
  are filled with silence, so the track keeps its length. In a file whose
  timestamps also jump backwards, a gap can be missed or some audio around the
  jump dropped. A recording that is
  recognisably cut short fails the audio export: ffmpeg runs with `-v error`
  and any message it prints fails the conversion (it exits 0 for a truncated
  WebM), and a WAV whose data chunk is shorter than its header declares is
  refused before conversion. For PCM and float WAV the converted length is also
  checked against the declared one. Known limit: a WebM that was never finalised and ends exactly
  between two clusters cannot be told from a complete one, so its export is
  shorter than the original recording without an error.
  Imported tracks are retained for package export; the maintenance command
  `full-reprocess` rejects imported meetings to protect their source media.
  Normal note generation from an imported transcript remains available.
- Voice embeddings, enrolled speaker profiles, credentials, attachments and
  report history are not included. The current saved summary is included as
  text in the notes payload.
- Archive limits include 32 entries, 24 GiB total payload, 16 GiB per audio
  track, 16 MiB notes and 64 MiB transcript JSON. The mapped local meeting must
  also fit the 100 MiB document limit. Imports and exports reserve 2 GB free
  space in addition to their destination data.
- Hashes, schema, entry names, sizes and audio metadata are validated before a
  meeting becomes visible. Existing destination files are never overwritten.
  Known limit: on a shared folder whose file system has no hard links, two
  computers importing the same meeting at the same moment can overwrite or
  remove one another's result. On any shared folder, with three or more importing it at
  once, its audio can end up set aside in an `import-*` folder under
  `.meeting-transfer`. Import it on one computer first.
  Failed imports remove their staging files. Deleting an imported meeting
  retains audio during Undo and moves its owned tracks to the trash when
  deletion commits. A track that the trash refuses twice is removed for good.
- File associations: macOS declares the `org.steno.meeting-transfer` type;
  the Windows installer registers `.stenomeeting`; the Linux .deb installs the
  `application/x-stenomeeting` MIME type and the AppImage desktop entry
  declares it. Windows and Linux pass an opened package on the command line,
  including to an already running Steno.
- On Windows, a package named on the command line needs a drive letter. UNC
  paths (`\\server\share`) are ignored there because other programs can supply
  them, so double-clicking a package in such a folder does not import it. The
  import dialog and drag and drop accept it, since you pick the file yourself,
  and so does a share mapped to a drive letter.

## Tests

The checked-in [Swift fixture](../tests/fixtures/swift-meeting-v1.md) was generated
by the unmodified Swift writer and contains only synthetic data. Unit tests
exercise that independent fixture, archive validation, deduplication, atomic
publication, storage limits and IPC lifecycle. The matching T1 and T2 specs
cover the UI and real application bridge, including audio, Undo and reimport.

```sh
scripts/build-audio-helper.sh
cd app
node --test meeting-transfer-*.test.js
npm run test:e2e -- --project=t1 meeting-transfer.t1.spec.ts
npm run test:e2e -- --project=t2 meeting-transfer.t2.spec.ts
```

The T2 tests use isolated user data and the bundled backend. Native share-menu
availability and receiving on a second physical device require a separate
macOS/device check; a successful file export alone does not prove delivery.

## Native helper build and validation

The sources and upstream hashes live in `native-audio-helper/`. Build the helper
before PyInstaller on macOS; release and macOS T2 workflows enforce this. It is
bundled at `stenoai/_internal/steno-audio-encode`, outside `app.asar`, and is signed
with the enclosing application. Its deployment target is macOS 14.4, without
changing the Electron minimum system version. Runtime acceptance on macOS 14/15
and notarized distribution remains a separate check.

The parent uses exclusive temporary output and inherited file descriptors,
bounds helper output, and waits for child close after timeout/termination before
cleanup. It checks source identity and SHA-256 and independently inspects the CAF
codec, packet timing, size and hash before accepting helper metadata. Opus packet
sizes and frame counts are bounded and cross-checked against packet headers.
The helper caps WebM at one million packets and rejects unsupported timing.
Unknown-length WebM cannot prove that whole trailing packets were not lost earlier.

To exercise the same T2 specs against a packaged app, set `STENOAI_E2E_APP_PATH`
to its executable when running Playwright. The existing fixture still creates
an isolated `STENOAI_USER_DATA_DIR`; do not point it at a real library.
