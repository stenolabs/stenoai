# Interoperability contract with Steno for Apple platforms

Steno exists as two codebases:

| Codebase | Repository | Platforms |
|---|---|---|
| Steno Legacy (this repository): Electron, React, Python CLI | `stenolabs/stenoai` | macOS, Windows, Linux |
| Steno for Apple platforms: SwiftUI, `StenoKit` | `stenolabs/stenoai-swift` | macOS 26, iOS 26, iPadOS 26 |

Windows and Linux are served by this repository only; the Swift app is native to
Apple platforms and does not plan to support them. The two codebases share no
code. They meet at exactly two data boundaries, and this document is the
contract for both:

1. **Meeting packages (`.stenomeeting`)**, exchanged in both directions.
2. **The Legacy library on disk**, which the Swift app reads once to migrate a
   user's existing meetings.

Anything not listed here is internal to one codebase and may change freely.

## Rules for changing either boundary

- A change to anything specified below needs a matching change, or an explicit
  "no change needed", in the other repository before it ships. Link the two pull
  requests to each other.
- Tests in this repository keep an unmodified Swift-written package
  (`tests/fixtures/swift-meeting-v1.stenomeeting`,
  `tests/fixtures/swift-meeting-aac-v1.stenomeeting`) as the independent oracle.
  Do not regenerate these fixtures with the Node writer. A new fixture must come
  from the unmodified Swift writer and be documented beside it, like the existing
  ones.
- `app/meeting-transfer-contract.test.js` checks that the limits in this
  document match `app/meeting-transfer-codec.js`. Update both together.

## 1. Meeting packages

### Versioning

The manifest carries `formatMajor` and `formatMinor`. The current version is
**1.0**. Both readers reject any `formatMajor` other than 1 and accept any valid
`formatMinor`.

Both readers ignore unknown JSON fields, but both reject unknown entry names,
unknown `capabilities`, and unknown values of every enumeration below. That
decides what a version change may contain:

| Change | Version |
|---|---|
| New optional JSON field that an older reader may safely ignore | Minor bump |
| New entry, capability, or enumeration value | Major bump |
| New required field, changed meaning, changed limit downwards | Major bump |
| Raised limit | Minor bump, but older readers still enforce their own limit |

A writer must never emit a version the other codebase's shipped reader cannot
read without a major bump and a coordinated release.

### Writers must, readers may

Every rule below is a requirement on writers. The two readers do not enforce
all of them equally: the Node reader checks the rules in this document, except
that it also accepts a `TYP` of width 2, 4 or 8, while the Swift reader relies
on Apple's AppleArchive parser plus its own preflight and decodes JSON with a
standard `JSONDecoder`. Rules marked **(Node only)**
are currently not checked by the Swift reader, so a package that Swift accepts
can still be rejected here. Treat that gap as a reason to keep both writers
strict, not as room to relax them.

### Container

A package is a raw, uncompressed AppleArchive (`AA01`) byte stream: a sequence
of entries, each one header followed immediately by its data. Only this subset
is valid:

- Header: the ASCII magic `AA01`, a little-endian `uint16` total header length,
  then exactly the four fields `TYP`, `PAT`, `SIZ`, `DAT`, each once.
- `TYP` is type `1` with value `F` (0x46, regular file). No directories,
  links, metadata or other entry types.
- `PAT` is type `P`: a little-endian `uint16` length and a UTF-8 path.
- `SIZ` is an unsigned integer of width 1, 2, 4 or 8 (`1`, `2`, `4`, `8`).
  `DAT` is a blob length of width 2, 4 or 8 (`A`, `B`, `C`) and equals `SIZ`.
- `manifest.json` is the first entry. Every other entry is listed in the
  manifest with the same size, appears once, and the archive contains nothing
  after the last entry.

The file extension is `.stenomeeting` and the document type is
`org.steno.meeting-transfer`.

### Entries

| Path | Media type | Required | Limit |
|---|---|---|---|
| `manifest.json` | `application/json` | yes, first | 1 MiB |
| `meeting.json` | `application/json` | yes | 1 MiB |
| `notes.md` | `text/markdown` | no | 16 MiB |
| `transcript.json` | `application/json` | no | 64 MiB |
| `audio/track-N.caf` | `audio/x-caf` | no | 16 GiB each |
| `audio/track-N.json` | `application/json` | with each track | 64 KiB |

`N` counts from 1 without gaps; every track has both files. A package needs at
least one of notes, transcript or audio.

All JSON is UTF-8. It contains no repeated keys in any object and nests at
most 128 levels **(Node only)**. Dates are seconds since 2001-01-01T00:00:00Z
(the Apple reference date) as JSON numbers. UUIDs are canonical hyphenated hex
strings. Short strings are at most 1024 UTF-8 bytes: the title and speaker
labels in both readers, and also speaker ids, `logicalTrackID`, the locale
identifier, `sourceAppVersion` and entry paths **(Node only)**.

The Swift reader additionally rejects entry paths deeper than two levels and
paths that collide after Unicode normalization and case folding. Writers only
ever produce the names in the table above, which satisfy both.

### `manifest.json`

| Field | Type |
|---|---|
| `formatMajor` | integer, `1` |
| `formatMinor` | integer from 0 to 9007199254740991 (2^53 - 1; range checked by Node only) |
| `sourceMeetingID` | UUID, equal to `meeting.json` |
| `sourceRevisionID` | UUID, optional |
| `exportedAt` | date |
| `sourceAppVersion` | string, optional |
| `capabilities` | values from `notes`, `transcript`, `audio`, exactly matching the entries present, each once (Node rejects duplicates, Swift collapses them) |
| `localeIdentifier` | non-empty string, optional, no whitespace or control characters |
| `localeOrigin` | `explicit`, `estimated`, or `absent` (`absent` exactly when there is no identifier) |
| `entries` | array of `{ path, mediaType, byteCount, sha256 }` for every entry except the manifest |
| `contentDigest` | lowercase hex SHA-256, defined below |

Every `sha256` is the lowercase hex SHA-256 of the entry's bytes.
`contentDigest` is the SHA-256 over the entries sorted by `path` (byte order),
where each entry contributes `path`, the decimal `byteCount`, and `sha256`, in
that order, each as UTF-8 preceded by its byte length as a big-endian `uint64`.

### `meeting.json`

| Field | Type |
|---|---|
| `sourceMeetingID` | UUID |
| `title` | string |
| `createdAt` | date |
| `sourceStatus` | `draft`, `recording`, `interrupted`, `ready`, or `processing`; must be `ready` when audio is included |

### `notes.md`

Markdown, valid UTF-8. It carries the user's notes and the current saved
summary as text. Report history is not part of the format.

### `transcript.json`

| Field | Type |
|---|---|
| `localeIdentifier`, `localeOrigin` | as in the manifest, and equal to it |
| `speakers` | array of `{ id, label, kind }`, `kind` is `generic` or `confirmedDisplayName`, unique non-empty `id`, non-blank `label` |
| `turns` | array of `{ speakerID?, start, end, segments }`; `speakerID` refers to a speaker or is absent |
| `segments` | array of `{ text, start, end, words }` |
| `words` | array of `{ text, start, end }` |

Times are seconds from the start of the meeting, `0 <= start <= end`.
Speaker ids are unique and every `speakerID` resolves. Both readers require a
non-blank speaker label; the time ordering, id uniqueness and `speakerID`
resolution are **(Node only)**. A writer does not invent speakers or word
timings that the source does not have; a plain transcript is one turn without
a speaker. Limits: 10,000 speakers, 200,000 turns, 2,000,000 words.

### Audio

`audio/track-N.json`:

| Field | Type |
|---|---|
| `logicalTrackID` | non-empty string, unique within the package |
| `kind` | `micTrack`, `systemTrack`, or `imported` |
| `byteCount`, `sha256` | must match the CAF entry |
| `sampleRate`, `channelCount`, `duration` | positive, must match the CAF contents |

`audio/track-N.caf` is a CAF file (`caff`, version 1) with exactly one of:

- Linear PCM: integer 8/16/24/32-bit or float 32/64-bit, one frame per packet.
- AAC-LC: 1024 frames per packet, at most two channels, an MPEG-4 ES
  descriptor magic cookie, and a packet table whose priming and remainder
  frames add up exactly.
- Opus: 48 kHz, at most two channels, with a packet table and a 19-byte
  `OpusHead` magic cookie: version 1, the same channel count, an input sample
  rate of 0 or 48000, output gain 0 and mapping family 0. The description
  declares 0 bytes and 0 frames per packet. Each table entry gives the byte
  count (1 to 1048576), then the frame count (1 to 5760), which must match the
  duration in the packet's Opus header. The byte counts add up to the size of
  the audio data. The table's priming frames equal the
  cookie's pre-skip, its remainder frames are at most the last packet's frames,
  and valid, priming and remainder frames add up to the frames of all packets.

Writers stay within this subset. The Node reader inspects the audio itself and
rejects anything outside it rather than trying to decode it **(Node only)**:
the Swift reader has no codec allowlist and accepts any CAF that Core Audio
opens and reports a sample rate, channel count and length for.

### Package limits

At most 32 entries, 24 GiB of entry data, and 2 MiB of archive overhead.
Importers and exporters keep 2 GB of free space in addition to the data they
write. Importing here has one more limit: the meeting stored in the library,
which holds the transcript both as text and as structure, must fit in 100 MiB.

```json contract-limits
{
  "files": 32,
  "manifest": 1048576,
  "meeting": 1048576,
  "notes": 16777216,
  "transcript": 67108864,
  "audioMetadata": 65536,
  "audio": 17179869184,
  "total": 25769803776,
  "archiveOverhead": 2097152,
  "reserve": 2000000000,
  "speakers": 10000,
  "turns": 200000,
  "words": 2000000,
  "label": 1024
}
```

### Implementations

| | Legacy | Swift |
|---|---|---|
| Reader and writer | `app/meeting-transfer-codec.js` | `StenoKit/Sources/StenoExchange/MeetingTransferArchiveReader.swift`, `MeetingTransferArchiveWriter.swift` |
| Manifest and limits | `app/meeting-transfer-codec.js` (`LIMITS`) | `MeetingTransferManifest.swift`, `MeetingTransferLimits.swift`, `MeetingTransferDigest.swift` |
| Platforms | macOS, Windows, Linux (only macOS offers the share menu and the native AAC/Opus helper) | macOS, iOS, iPadOS |

User-facing behavior is described in [meeting-transfer.md](meeting-transfer.md).

## 2. The Legacy library on disk

The Swift app imports an existing Legacy library through
`StenoKit/Sources/StenoExchange/Legacy*.swift`. It reads one root folder,
normally the user data directory (`src.config.get_user_data_dir()`), so these
names and fields are part of the contract even though nothing in this
repository consumes them from outside:

| Location | Read by the Swift importer |
|---|---|
| `recordings/` | audio files `<stem>.<extension>` |
| `transcripts/<stem>_transcript.txt` | header lines `Session`, `File`, `Date`, `Language setting`, `Detected language`, `Summary output language`, then a line of exactly 60 `=` (required), then the transcript text. It is read as speaker turns when every paragraph has the form `[mm:ss] [Speaker] text`, or `[h:mm:ss] [Speaker] text` from one hour on |
| `output/<stem>_summary.json` | used only when there is no `_summary.md` for the stem. `session_info` is required; `name`, `summary`, `key_points`, `action_items`, `discussion_areas` (items with `title` and `analysis`), `participants`, `transcript`, `diarised_text`, `is_diarised`, `user_notes`, `folders`, `language`, `configured_language`, `detected_language`, `duration_seconds`, `audio_file`, `processed_at`, `updated_at`, `reprocessable` |
| `output/<stem>_summary.md` | preferred over `_summary.json` when both exist. Front matter between `---` lines with `title`, `date`, `duration_seconds`, `folders`, `is_diarised`, `processing`, `summary_generated_at`, `transcript_corrected_at`, `updated_at`, and the `##` sections `Summary`, `Participants`, `Key Topics` (with `###` topic titles), `Key Points`, `Action Items`, `User Notes`, `Transcript` |
| `output/<stem>_reports.json` | `reports[]` with `id`, `template_id`, `template_name`, `model`, `content`, `created_at`, and `active_report` |
| `output/<stem>_speakers.json` | `meeting_id`, `created_at` (required), `channels.<channel>` with `recording_type` and `clusters.<diarization speaker id>`, each cluster with `embedding`, `segments`, `segment_count`, `speech_duration_seconds`, `review_state`, `contains_multiple_speakers`; and at the top level `transcript_lines[]` with `start`, `channel`, `diarization_speaker_id`, `original_label` |
| `output/<stem>_overrides.json` | `fields.<name>` with `value` and `edited_at`. This repository does not write it |
| `folders.json` | `folders[]` with `id`, `name`, `color`, `icon`, `order`, `created_at` |
| `config.json` | `person_profiles` (with `person_id`, `display_name`, `created_at`, `updated_at`, and `prototypes` and `hard_negatives`, whose entries carry `embedding_mean` and metadata) and `custom_templates` (`id`, `name`) |

The importer currently does not cover these cases:

- With a custom storage location (`storage_path` in `config.json`), the
  recordings, transcripts, output and `folders.json` live there, while
  `config.json` stays in the user data directory. The importer does not follow
  `storage_path`, so one root never holds both. Changing the location moves
  nothing: existing meetings stay where they were stored. Steno lists meetings
  from the current custom location and the default location, preferring the
  custom one when a stem exists in both. It does not scan earlier custom
  locations.
- A note that was continued lists its later recordings in
  `continued_recordings`. Only the first one matches the note's stem.
- A meeting needs both a summary and a separate transcript file; without
  either one it is skipped. Meetings imported from a package keep their
  transcript inside `_summary.json`, so they are skipped, and so are their
  audio tracks under `output/.meeting-transfer/`.
- `output/<stem>_original.json`, a note's generated text before any edit,
  is not read.

The table names the files and their main keys; nested objects carry further
fields (timings, quality scores, `created_at`/`edited_at` and similar). The
authoritative list is the Swift importer itself and its tests
(`StenoKit/Tests/StenoExchangeTests`). Renaming, removing or changing the
meaning of any key it reads is a breaking change for users who later move to
the Swift app. Adding fields is safe.
