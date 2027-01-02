/**
 * Deterministic mock IPC for the T1 (renderer-only) e2e tier.
 *
 * Installed from app/main.js when STENOAI_E2E_MOCK_IPC=1, BEFORE any of the
 * real `ipcMain.handle(...)` registrations run. Its job is to make the renderer
 * suite fully hermetic: no Python bundle, no Ollama, no adapter, no network.
 *
 * Mechanism — why a shim and not just pre-registering handlers:
 *   Electron's `ipcMain.handle` throws "second handler for '<channel>'" on a
 *   duplicate registration. main.js registers ~60 real handlers further down
 *   the file, so we can't simply register our own first. Instead we replace
 *   `ipcMain.handle` with a shim: when main.js later registers a channel, the
 *   shim swaps in a mock (or a permissive default) instead of the real,
 *   Python-spawning handler. Net result: exactly one registration per channel
 *   and not a single invoke() ever reaches the backend.
 *
 * Fidelity is intentionally renderer-shape only (see the plan's mock-IPC-drift
 * risk): T2 with the real backend is the cross-check for wire-shape truth. The
 * stateful handlers below model just enough of the org-lock state machine for
 * the T1 spec to drive UI sign-in and watch the provider flip.
 */

const fs = require('fs');
const { isValidOpenAiAsrApiKey, normalizeOpenAiAsrApiUrl } = require('./openai-asr-key-store');
const { normalizeOpenAiAsrModel } = require('./openai-asr-ipc');
const { EXPORT_CANCELED } = require('./ipc-sentinels');
const { NOTE_WRITE_CHANNELS } = require('./note-write-drain');

// A real, silent, 16-bit mono 8kHz WAV -- valid enough for the renderer's
// blob: URL + <audio> path to actually decode, unlike a placeholder string.
//
// It has real DURATION, and that is the point. The previous fixture was a
// 44-byte header with zero sample data, so the media element reported
// duration 0 and fired `ended` about 300ms after play() -- measured in this
// very renderer. PlaySampleButton flips its label back to "Play sample" on
// `ended`, so the "toggling to stop" spec was racing a state that existed
// for a third of a second: green on a Mac, red on a CI runner whose first
// assertion poll landed after the clip had already finished. A spec about
// playing a sample needs a sample that plays.
const SILENT_WAV_SECONDS = 5;
const SILENT_WAV_SAMPLE_RATE = 8000;

// The mocked Mac's memory: 16 GB unless STENOAI_E2E_TOTAL_MEMORY_GB says otherwise.
function mockTotalMemoryGb() {
  const value = Number(process.env.STENOAI_E2E_TOTAL_MEMORY_GB);
  return Number.isFinite(value) && value > 0 ? value : 16;
}

function buildSilentWavBase64(seconds, sampleRate) {
  const bytesPerSample = 2; // 16-bit
  const dataBytes = seconds * sampleRate * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes); // zero-filled == silence
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * bytesPerSample, 28); // byte rate
  buf.writeUInt16LE(bytesPerSample, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  return buf.toString('base64');
}

const MINIMAL_WAV_BASE64 = buildSilentWavBase64(SILENT_WAV_SECONDS, SILENT_WAV_SAMPLE_RATE);

// A deterministic meeting the transcript-export T1 spec navigates to. Seeded
// only when STENOAI_E2E_SEED_MEETING=1 so the other T1 specs keep an empty Home.
// Shape mirrors the renderer's Meeting (session_info + transcript/notes/etc.);
// the fields here are exactly what buildTranscriptBundle reads plus the minimum
// DetailContent renders without a backend.
const SEED_MEETING = {
  session_info: {
    // STENOAI_E2E_SEED_MEETING_NAME renames it (a placeholder-like title such
    // as "TBD" for the share-send-to T1); every other spec keeps the default.
    name: process.env.STENOAI_E2E_SEED_MEETING_NAME || 'Epsilon Planning',
    summary_file: process.env.STENOAI_E2E_EDIT_MARKDOWN === '1' ? 'epsilon_summary.md' : 'epsilon_summary.json',
    processed_at: '2026-06-19T12:00:00Z',
    duration_seconds: 1500,
    transcription_failed: false,
  },
  transcript: 'Alice: we ship Friday.\nBob: I will prep the release notes.',
  is_diarised: false,
  // The real backend (list-meetings -> _parse_meeting_markdown) returns the
  // user's notes under `user_notes`, not `notes`; mirror that here so the spec
  // exercises the same key buildTranscriptBundle reads for saved meetings.
  user_notes: 'Remember to send the deck.',
  participants: ['Alice', 'Bob'],
  // Non-empty so this seed is a genuinely *summarised* note — the
  // generate-notes-bar T1's "hides for a normal note" case must take the
  // has-summary render path, not the "no summary available" fallback
  // (#313 review).
  summary: 'The team agreed to ship on Friday; Bob owns the release notes.',
  key_points: [],
  action_items: [],
  discussion_areas: [],
};

// A transcript-only note (auto-summarise off, #276 → notes_generated:false):
// has a transcript, no summary. Drives the GenerateNotesBar T1 (the floating
// "Generate notes" CTA above the Ask bar). Seeded only when
// STENOAI_E2E_SEED_PENDING_NOTE=1.
const PENDING_MEETING = {
  session_info: {
    name: 'New note',
    summary_file: 'pending_summary.md',
    processed_at: '2026-07-05T10:00:00Z',
    duration_seconds: 60,
    notes_generated: false,
  },
  transcript: '[00:03] [You] we ship Friday.\n[00:06] [Others] I will prep the release notes.',
  is_diarised: true,
  summary: '',
  key_points: [],
  action_items: [],
  discussion_areas: [],
  participants: [],
};

// A recording the app quit or crashed during: its note was saved without a
// transcript and its recording is still on disk (pending-recordings.js).
// Seeded only when STENOAI_E2E_SEED_UNTRANSCRIBED_NOTE=1.
const UNTRANSCRIBED_MEETING = {
  session_info: {
    name: 'Interrupted note',
    summary_file: 'interrupted_summary.md',
    processed_at: '2026-07-05T10:00:00Z',
    duration_seconds: 60,
    notes_generated: false,
  },
  transcript: '',
  summary: '',
  key_points: [],
  action_items: [],
  discussion_areas: [],
  participants: [],
};

// A note whose transcript may miss part of the audio; its recording was kept.
// Seeded only when STENOAI_E2E_SEED_GAPS_NOTE=1.
const GAPS_MEETING = {
  ...UNTRANSCRIBED_MEETING,
  session_info: {
    name: 'Quiet start',
    summary_file: 'quiet-start_summary.md',
    processed_at: '2026-07-05T10:00:00Z',
    duration_seconds: 60,
    transcript_gaps: true,
  },
  transcript: 'Thank you.',
  summary: 'A short synthetic summary.',
};

// A note imported from a .stenomeeting package. Swift-authored notes carry
// their body as user_notes and have no generated summary, so the detail view
// should open directly on My notes. Opt-in to keep every existing T1 seed
// unchanged.
const TRANSFER_MEETING = {
  steno_transfer: { sourceMeetingID: '11111111-2222-4333-8444-555555555555' },
  session_info: {
    name: 'Imported Swift note',
    summary_file: 'imported-swift-note_summary.md',
    processed_at: '2026-09-12T04:00:00Z',
    duration_seconds: 0,
  },
  transcript: '',
  user_notes: 'Notes written on iPhone and transferred to this Mac.',
  summary: '',
  key_points: [],
  action_items: [],
  discussion_areas: [],
  participants: [],
};

// A continued note (continue-recording appended a segment after notes were
// generated → notes_stale:true): has a summary AND a stale marker. Drives the
// "Regenerate notes" variant of the floating CTA. Seeded only when
// STENOAI_E2E_SEED_STALE_NOTE=1.
const STALE_MEETING = {
  session_info: {
    name: 'Continued note',
    summary_file: 'stale_summary.md',
    processed_at: '2026-07-10T10:00:00Z',
    duration_seconds: 300,
    notes_stale: true,
  },
  transcript:
    '[00:03] [You] first segment.\n\n--- Resumed 10:20 ---\n\n[00:02] [You] second segment.',
  is_diarised: true,
  summary: 'Covers only the first segment.',
  key_points: [],
  action_items: [],
  discussion_areas: [],
  participants: [],
};

// An instant-stop placeholder (processing:true): written from the live
// transcript at stop, still upgrading in the background. Drives the
// "Finishing up…" affordance + the stop-navigates-to-note behaviour. Seeded
// only when STENOAI_E2E_SEED_PROCESSING_NOTE=1.
const PROCESSING_NOTE_FILE = 'processing_summary.md';
const PROCESSING_MEETING = {
  session_info: {
    name: 'Instant Note',
    summary_file: PROCESSING_NOTE_FILE,
    processed_at: '2026-07-12T10:00:00Z',
    duration_seconds: 60,
    notes_generated: false,
    processing: true,
  },
  transcript: '[00:03] we ship Friday.',
  is_diarised: false,
  summary: '',
  key_points: [],
  action_items: [],
  discussion_areas: [],
  participants: [],
};

// An early note (instant transcript, refining:true): notes written from the
// live transcript at stop while the batch pass refines them in the
// background. Readable like a normal note, with a small "Refining transcript"
// marker. Seeded only when STENOAI_E2E_SEED_REFINING_NOTE=1.
const REFINING_NOTE_FILE = 'refining_summary.md';
const REFINING_MEETING = {
  session_info: {
    name: 'Budget sync',
    summary_file: REFINING_NOTE_FILE,
    processed_at: '2026-07-12T10:00:00Z',
    duration_seconds: 60,
    is_live_transcript: true,
    refining: true,
  },
  transcript: "[00:01] [You] Let's review the budget.\n\n[00:06] [Others] Q3 came in under plan.",
  is_diarised: true,
  diarised_text: "[00:01] [You] Let's review the budget.\n\n[00:06] [Others] Q3 came in under plan.",
  summary: 'Early summary written from the live transcript.',
  key_points: ['Q3 came in under plan'],
  action_items: [],
  discussion_areas: [],
  participants: [],
};

// A generated template report attached to SEED_MEETING when
// STENOAI_E2E_SEED_REPORT=1 (copy-notes-report T1). Gated separately so the
// transcript-export T1 keeps seeing the report-less meeting it asserts on.
const SEED_REPORT = {
  id: 'rep_e2e_1',
  template_id: 'tpl_e2e_status',
  template_name: 'Status Report',
  model: 'mock-model',
  // Leading <think> block: the copy path must strip reasoning like the
  // rendered view does, so the spec can assert it never reaches the clipboard.
  content:
    '<think>secret chain of thought</think>\n## Status Report\n\n- Pipeline healthy\n- Next: open the reqs\n\n'
    + '| Identifier | Result |\n| --- | --- |\n| `' + 'M'.repeat(128) + '` | Passed |',
  created_at: '2026-06-19T13:00:00Z',
};

// A report whose template asks for YAML frontmatter, attached instead when
// STENOAI_E2E_SEED_REPORT=frontmatter (report-properties T1). The title is
// not the note's on purpose: title and date are left out of the properties by
// key, whatever their value.
const SEED_FRONTMATTER_REPORT = {
  id: 'rep_e2e_frontmatter',
  template_id: 'tpl_e2e_client_call',
  template_name: 'Client Call',
  model: 'mock-model',
  content:
    '---\ntitle: "Erika Mustermann: Empty Bcc field"\ndate: 2026-06-19\n'
    + 'client: Erika Mustermann\norganisation: Example Ltd\nissue: Empty Bcc field\n'
    + 'symptoms:\n  - Bcc stays empty on send\nresolved: true\n---\n\n'
    + '## Summary\nThe Bcc field stayed empty until the signature was recreated.\n\n'
    + '| Step | Result |\n| --- | --- |\n| Recreate signature | Bcc kept |\n| Send test mail | Delivered |',
  created_at: '2026-06-19T13:00:00Z',
};

// Tables that are hard to fit on a page, attached instead when
// STENOAI_E2E_SEED_REPORT=tables (notes-pdf-export T1): prose and a link beside
// short columns, eight columns with one of prose, twelve of unbroken code.
const seedTable = (rows) =>
  [rows[0], rows[0].map((_, i) => (i === rows[0].length - 1 ? '---:' : '---')), ...rows.slice(1)]
    .map((row) => `| ${row.join(' | ')} |`)
    .join('\n');
const SEED_PROSE = 'The team agreed on the next steps for each region. '.repeat(8).trim();
const SEED_TABLES_REPORT = {
  id: 'rep_e2e_tables',
  template_id: 'tpl_e2e_tables',
  template_name: 'Table Report',
  model: 'mock-model',
  content: [
    '## Tables',
    seedTable([
      ['Name', 'Text', 'No'],
      ['Alexandra', SEED_PROSE, '119'],
      ['Kim', `https://example.com/?token=${'a1b2'.repeat(40)}`, '7'],
    ]),
    seedTable([
      ['No', 'Owner', 'Area', 'Status', 'Due', 'Risk', 'Notes', 'Cost'],
      ['1', 'Kim', 'Installation', 'open', 'Friday', 'low', SEED_PROSE, '1200'],
      ['2', 'Alexandra', 'Purchasing', 'done', 'Monday', 'high', SEED_PROSE, '80'],
    ]),
    seedTable([Array(12).fill('No'), Array(12).fill(`\`${'W'.repeat(13)}\``)]),
  ].join('\n\n'),
  created_at: '2026-06-19T13:00:00Z',
};

// Mutable so the stateful set-active-report mock below persists the pill
// switch across the invalidate → get-meeting refetch, like the real sidecar.
let seedActiveReport = null;
// Inline report edits (update-report), keyed by report id, so the refetch that
// follows a save shows the edited body like the real sidecar would.
const seedReportContent = {};
const withReportEdits = (report) =>
  seedReportContent[report.id] !== undefined ? { ...report, content: seedReportContent[report.id] } : report;

// README demo tour (e2e/specs/zz-demo-tour.t1.spec.ts): a small, clearly
// fictional workspace. Seeded only when STENOAI_E2E_DEMO=1, so no other spec
// sees it. Dates are relative to launch so Home reads "today" / "yesterday".
const DEMO = process.env.STENOAI_E2E_DEMO === '1';
const demoAgo = (days, hour, minute = 0) => {
  const d = new Date();
  d.setDate(d.getDate() - days);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
};
const demoMeeting = (name, file, when, minutes, folder, body) => ({
  session_info: {
    name,
    summary_file: file,
    processed_at: when,
    updated_at: when,
    duration_seconds: minutes * 60,
    transcription_failed: false,
    folders: [folder],
  },
  folders: [folder],
  transcript: '',
  is_diarised: false,
  participants: [],
  key_points: [],
  action_items: [],
  discussion_areas: [],
  ...body,
});
const DEMO_FOLDERS = [
  { id: 'f-product', name: 'Product', color: '#6366f1', icon: 'folder', order: 0 },
  { id: 'f-customers', name: 'Customers', color: '#0ea5e9', icon: 'folder', order: 1 },
  { id: 'f-hiring', name: 'Hiring', color: '#f59e0b', icon: 'folder', order: 2 },
];
const DEMO_MEETINGS = DEMO
  ? [
      demoMeeting('Q1 roadmap review', 'q1-roadmap-review_summary.md', demoAgo(0, 10, 30), 42, 'f-product', {
        participants: ['Maya Okafor', 'Tomas Lindqvist', 'Priya Raman', 'Jonah Eze'],
        transcript:
          '[00:04] [You] Let us lock the three bets for Q1.\n[00:11] [Others] Onboarding first, it unblocks the Brightwater rollout.',
        is_diarised: true,
        summary:
          'The team locked the Q1 roadmap around three bets: self-serve onboarding, the mobile beta and usage-based billing. Onboarding ships first.',
        key_points: [
          'Self-serve onboarding is the top priority and ships by 24 January.',
          'The mobile beta opens to 50 design partners in February.',
          'Usage-based billing slips two weeks for a pricing review.',
          'One senior backend engineer is approved for the billing work.',
        ],
        action_items: [
          'Maya to draft the onboarding spec by Friday.',
          'Tomas to scope the mobile beta invite flow.',
          'Priya to share the pricing model with finance.',
          'Jonah to open the backend engineer role.',
        ],
        discussion_areas: [
          {
            title: 'Onboarding',
            analysis: 'A guided setup should cut the time to a first report from four days to one.',
          },
        ],
      }),
      demoMeeting('Brightwater kickoff', 'brightwater-kickoff_summary.md', demoAgo(1, 15, 0), 35, 'f-customers', {
        summary:
          'Kickoff with the Brightwater operations team. They want 120 seats live by March and a single sign-on setup before the pilot starts.',
        key_points: ['Pilot starts with the operations team in February.', 'Single sign-on is a hard requirement.'],
        action_items: ['Send the pilot plan to Brightwater.', 'Book the single sign-on setup call.', 'Share the security overview.'],
      }),
      demoMeeting('Design critique: mobile beta', 'design-critique-mobile-beta_summary.md', demoAgo(2, 11, 0), 28, 'f-product', {
        summary:
          'Reviewed the mobile beta flows. The capture screen is ready; the invite flow needs one more pass on empty states.',
        key_points: ['Capture screen approved.', 'Invite flow needs clearer empty states.'],
        action_items: ['Revise the invite flow empty states.', 'Prepare the beta feedback form.'],
      }),
      demoMeeting('Weekly standup', 'weekly-standup_summary.md', demoAgo(3, 9, 30), 14, 'f-product', {
        summary: 'No blockers. The onboarding prototype is on track and the billing migration is waiting on the pricing review.',
        key_points: ['Onboarding prototype on track.'],
        action_items: ['Unblock the billing migration after the pricing review.'],
      }),
      demoMeeting('Halden Freight renewal call', 'halden-freight-renewal_summary.md', demoAgo(4, 14, 0), 31, 'f-customers', {
        summary:
          'Halden Freight will renew for two years if reporting exports arrive this quarter. They asked for a named contact during the migration.',
        key_points: ['Two-year renewal is on the table.', 'Reporting exports are the deciding feature.'],
        action_items: [
          'Confirm the export timeline with product.',
          'Send the renewal proposal.',
          'Assign a migration contact.',
          'Schedule the quarterly review.',
          'Share the reporting roadmap.',
        ],
      }),
      demoMeeting('Backend engineer debrief', 'backend-engineer-debrief_summary.md', demoAgo(6, 16, 0), 22, 'f-hiring', {
        summary:
          'Debrief after the system design interview. Strong on data modelling and clear communication; the panel recommends moving to the final round.',
        key_points: ['Panel recommends the final round.'],
        action_items: ['Schedule the final round.'],
      }),
    ]
  : [];
const DEMO_HERO_FILE = 'q1-roadmap-review_summary.md';

const seededMeeting = () => {
  const meeting = process.env.STENOAI_E2E_SEED_DIARISED_EXPORT === '1'
    ? {
        ...SEED_MEETING,
        transcript: '',
        is_diarised: true,
        diarised_text:
          '[00:00] [You] We should ship Friday.\n[00:02] [You] I will prepare the release.\n[00:06] [Others] Sounds good.',
      }
    : SEED_MEETING;
  if (process.env.STENOAI_E2E_SEED_REPORT === 'frontmatter') {
    return { ...meeting, reports: [withReportEdits(SEED_FRONTMATTER_REPORT)], active_report: seedActiveReport };
  }
  if (process.env.STENOAI_E2E_SEED_REPORT === 'tables') {
    return { ...meeting, reports: [withReportEdits(SEED_TABLES_REPORT)], active_report: seedActiveReport };
  }
  return process.env.STENOAI_E2E_SEED_REPORT === '1'
    ? { ...meeting, reports: [withReportEdits(SEED_REPORT)], active_report: seedActiveReport }
    : meeting;
};

// A diarised meeting for the speaker-review T1 spec -- seeded only when
// STENOAI_E2E_SEED_SPEAKER_SUGGESTIONS=1. summary_file's stem
// ("speaker-review-mtg") matches the meetingStem key used by the
// speakerState.suggestions seed below, since SpeakerReviewPanel derives the
// stem from summary_file client-side (meetingStemFromSummaryFile).
const SPEAKER_SEED_MEETING = {
  session_info: {
    name: 'Speaker Review Meeting',
    summary_file: 'speaker-review-mtg_summary.json',
    processed_at: '2026-06-19T12:00:00Z',
    duration_seconds: 900,
    transcription_failed: false,
  },
  transcript: '',
  is_diarised: true,
  has_speaker_sidecar: true,
  diarised_text:
    '[00:05] [Speaker 2] hello there\n\n' +
    '[00:10] [Speaker 3] another participant\n\n' +
    '[00:15] [Speaker 4] a third participant\n\n' +
    '[00:20] [Others] fallback channel speech',
  participants: [],
  summary: 'A test meeting for speaker review.',
  key_points: [],
  action_items: [],
  discussion_areas: [],
};

// The sidecar can retain several clusters even where the transcript correctly
// keeps its legacy non-diarised labels. This test-only mode exercises that
// distinction with the same multi-cluster payload as the normal speaker seed.
const seededSpeakerMeeting = () =>
  process.env.STENOAI_E2E_SEED_SPEAKER_SIDECAR === '1'
    ? { ...SPEAKER_SEED_MEETING, is_diarised: false }
    : SPEAKER_SEED_MEETING;

const MANY_PERSON_PROFILES = [
  { person_id: 'p-alex', display_name: 'Alex Morgan', prototype_counts: { remote: 1 }, hard_negative_counts: {}, updated_at: 0 },
  { person_id: 'p-bao', display_name: 'Bao Nguyen', prototype_counts: { in_person: 2 }, hard_negative_counts: {}, updated_at: 0 },
  { person_id: 'p-daria', display_name: 'Daria Novak', prototype_counts: { remote: 1 }, hard_negative_counts: {}, updated_at: 0 },
  { person_id: 'p-emil', display_name: 'Emil Fischer', prototype_counts: { in_person: 1 }, hard_negative_counts: {}, updated_at: 0 },
  { person_id: 'p-fatima', display_name: 'Fatima Rahman', prototype_counts: { remote: 2 }, hard_negative_counts: {}, updated_at: 0 },
  { person_id: 'p-greta', display_name: 'Greta Silva', prototype_counts: { in_person: 1 }, hard_negative_counts: {}, updated_at: 0 },
  { person_id: 'p-hugo', display_name: 'Hugo Costa', prototype_counts: { remote: 1 }, hard_negative_counts: {}, updated_at: 0 },
  { person_id: 'p-zora', display_name: 'Zora Quinn', prototype_counts: {}, hard_negative_counts: {}, updated_at: 0 },
].map((profile) => ({ ...profile, sample_available: false }));

/**
 * Carried-over segments for the resume/continue case, keyed off
 * STENOAI_E2E_SEED_PRIOR_SEGMENTS: `1` is one earlier recording, `twice` is a
 * note continued a second time - two recordings' worth, each numbering its
 * segments from its own start, which is what produces repeated (start, speaker)
 * pairs in a single carried-over list.
 */
function seedPriorSegments(rec) {
  const mode = process.env.STENOAI_E2E_SEED_PRIOR_SEGMENTS;
  if (!mode || !(rec.active || rec.processing)) return [];
  const first = [
    { text: 'earlier bit one', start: 3, end: 5, isFinal: true, speaker: 'You' },
    { text: 'earlier bit two', start: 6, end: 8, isFinal: true, speaker: 'Others' },
  ];
  if (mode !== 'twice') return first;
  return [
    ...first,
    { text: 'second session bit one', start: 3, end: 5, isFinal: true, speaker: 'You' },
    { text: 'second session bit two', start: 6, end: 8, isFinal: true, speaker: 'Others' },
  ];
}

// Two notes differing ONLY in whether their original recording still exists,
// for the overview's audio indicator (STENOAI_E2E_SEED_AUDIO_MEETINGS=1).
// keep_recordings defaults off, so "no audio" is the normal case -- the pair
// is what proves the icon tracks the flag rather than always rendering.
const AUDIO_SEED_MEETINGS = [
  {
    session_info: {
      name: 'With audio',
      summary_file: 'with-audio_summary.md',
      processed_at: '2026-08-02T12:00:00Z',
      duration_seconds: 600,
    },
    summary: 'A note whose recording was kept.',
    has_audio: true,
    key_points: [], action_items: [], discussion_areas: [], participants: [],
  },
  {
    session_info: {
      name: 'Without audio',
      summary_file: 'without-audio_summary.md',
      processed_at: '2026-08-02T11:00:00Z',
      duration_seconds: 900,
    },
    summary: 'A note whose recording was discarded after processing.',
    has_audio: false,
    key_points: [], action_items: [], discussion_areas: [], participants: [],
  },
];

function callerIdSettings(state) {
  return {
    success: true, supported: true, caller_id_enabled: state.callerIdEnabled, meeting_detection: true,
    status: { state: state.callerIdEnabled ? 'not-installed' : 'off', contacts: false },
    download_url: 'https://imcp.app/download', homebrew: 'brew install --cask mattt/tap/iMCP',
  };
}

// One cloud key per service, by the rule of the real store. Null for a custom
// service without a usable address.
const { bindingFor } = require('./cloud-key-store');
// Each addressed service keeps its own address, like src/config.py.
function cloudAddress(state) {
  return (state.cloudProvider === 'litellm' ? state.litellmUrl : state.cloudApiUrl) || '';
}

function cloudKeyId(state) {
  return bindingFor({ provider: state.cloudProvider, url: cloudAddress(state) })?.id ?? null;
}

function cloudKeyOf(state) {
  return (state.cloudKeys && state.cloudKeys[cloudKeyId(state)]) || '';
}

function install({ ipcMain, noteWrites }) {
  // Renderer tests can save and reopen chat turns without a backend or disk.
  let chatSessions = { sessions: [] };
  let privacyNoticeSeen = true;
  // Record shortcut state for GeneralTab / Home hints (T1). Mirrors main.js's
  // recordHotkeyState() shape.
  let mockRecordHotkey = {
    enabled: true,
    registered: true,
    accelerator: 'Control+Alt+R',
    customAccelerator: null,
    defaultAccelerator: 'Control+Alt+R',
  };
  let delayPrivacyNotice = process.env.STENOAI_E2E_DELAY_PRIVACY_NOTICE === '1';
  const initialAsrUrl = normalizeOpenAiAsrApiUrl(process.env.STENOAI_E2E_OAI_ASR_URL ?? 'https://api.openai.com/v1') ?? '';
  const initialAsrKeyOrigin = initialAsrUrl && process.env.STENOAI_E2E_OAI_ASR_KEY_SET === '1'
    ? new URL(initialAsrUrl).origin
    : null;
  // In-memory stand-in for the org session + provider config that the real
  // handlers persist to disk. Mutated by the org-login / org-logout / set-ai
  // mocks so a test can assert the UI reacts to its own actions.
  const state = {
    language: 'auto',
    autoOpen: { mode: 'off', lead_minutes: 1, providers: [], accepted_only: true },
    provider: 'local', // 'local' | 'remote' | 'cloud' | 'adapter'
    orgSession: null, // { adapterUrl, email, name, orgId, exp } when signed in
    everSignedIn: false,
    // local/remote Ollama model (config.model); STENOAI_E2E_MOCK_MODEL sets it.
    model: process.env.STENOAI_E2E_MOCK_MODEL || 'gemma4:e2b-it-qat',
    cloudProvider: 'openai',
    cloudApiUrl: '', // the custom endpoint's address
    litellmUrl: '', // the LiteLLM gateway's own address
    cloudModel: 'gpt-6-luna',
    remoteUrl: '', // remote Ollama URL (empty = not configured)
    autoInstallWhenIdle: true, // idle auto-install toggle (config default on)
    callerIdEnabled: false, // caller recognition (opt-in, macOS)
    // "Set up notes later" in setup (config summaries_deferred), or set by
    // STENOAI_E2E_MOCK_SUMMARIES_DEFERRED=1.
    summariesDeferred: process.env.STENOAI_E2E_MOCK_SUMMARIES_DEFERRED === '1',
    // STENOAI_E2E_MOCK_UNUSED_NVFP4=<model id>: that model's NVFP4 build is
    // installed but unused, as list-models reports it on a Mac with too
    // little memory for it. delete-model removes it.
    unusedNvfp4: process.env.STENOAI_E2E_MOCK_UNUSED_NVFP4 || '',
    obsidianEnabled: !!process.env.STENOAI_E2E_OBSIDIAN_VAULT,
    obsidianVaultPath: process.env.STENOAI_E2E_OBSIDIAN_VAULT || '',
    transcriptionEngine: process.env.STENOAI_E2E_MOCK_ENGINE || 'parakeet',
    parakeetInstalled: false,
    hebrewModelInstalled: false, // ivrit-large-v3-turbo; flipped by pull-whisper-model
    // STENOAI_E2E_MOCK_WHISPER_CURRENT names the selected main Whisper model
    // (defaults to large-v3-turbo as in Config). Main models start uninstalled and
    // a pull installs them, or with STENOAI_E2E_SETUP_PROGRESS=1 the current
    // one reports 37% and holds. STENOAI_E2E_MOCK_WHISPER_INSTALLED=1 starts
    // with that model (default large-v3-turbo) selected and installed, as a
    // real Whisper user has it.
    whisperCurrentModel: process.env.STENOAI_E2E_MOCK_WHISPER_CURRENT || 'large-v3-turbo',
    mainWhisperInstalled: new Set(
      process.env.STENOAI_E2E_MOCK_WHISPER_INSTALLED === '1'
        ? [process.env.STENOAI_E2E_MOCK_WHISPER_CURRENT || 'large-v3-turbo']
        : [],
    ),
    // STENOAI_E2E_MOCK_WHISPER_PULL_RUNNING=1 starts the app with the
    // large-v3-turbo download already running, as after leaving Settings
    // mid-download; the test ends it with globalThis.__releaseWhisperPull().
    mainWhisperPull: process.env.STENOAI_E2E_MOCK_WHISPER_PULL_RUNNING === '1'
      ? { progress: 'Downloading 42%', select: { expectEngine: 'parakeet' }, waiters: [] }
      : null,
    languageModelsEnabled: true, // config.language_models_enabled default
    diarizationEngine: 'sortformer',
    // STENOAI_E2E_SPEAKER_MODELS_MISSING=1 simulates an upgraded install whose
    // speaker models predate the current cache layout: every engine reports
    // its models missing until setup-speaker-models prepares THAT engine.
    speakerModelsMissing: new Set(
      process.env.STENOAI_E2E_SPEAKER_MODELS_MISSING === '1' ? ['sortformer', 'nemotron3'] : [],
    ),
    openAiAsrUrl: initialAsrUrl,
    openAiAsrModel: 'whisper-1',
    openAiAsrKeyOrigin: initialAsrKeyOrigin,
  };
  // The onboarding T1 specs can fail or hold individual IPC operations.
  // Record only model ids. Never store the ASR key or its arguments here.
  const setupSpeech = global.__setupSpeech = {
    blockRead: process.env.STENOAI_E2E_SETUP_ENGINE_READ_FAIL === '1',
    failWrite: false,
    holdWrite: false,
    releaseWrite: null,
    failParakeet: false,
    failCloudKey: false,
    whisperPulls: [],
  };
  const openAiAsrKeySet = () => Boolean(state.openAiAsrUrl) && state.openAiAsrKeyOrigin === new URL(state.openAiAsrUrl).origin;

  const asrConfig = () => ({
    success: true,
    api_url: state.openAiAsrUrl,
    api_key_set: openAiAsrKeySet(),
    model: state.openAiAsrModel,
  });

  // The select step of whisper-pull-registry.js: use large-v3-turbo unless the
  // engine was changed away from what the requester saw.
  function mockSelectWhisper(expectEngine) {
    const engine = state.transcriptionEngine;
    if (engine !== 'whisper' && engine !== expectEngine) return { selected: false, skipped: 'engine-changed' };
    state.transcriptionEngine = 'whisper';
    state.whisperCurrentModel = 'large-v3-turbo';
    return { selected: true };
  }
  global.__releaseWhisperPull = () => {
    const pull = state.mainWhisperPull;
    if (!pull) return;
    state.mainWhisperPull = null;
    state.mainWhisperInstalled.add('large-v3-turbo');
    const result = { success: true, model: 'large-v3-turbo', ...mockSelectWhisper(pull.select.expectEngine) };
    for (const resolve of pull.waiters) resolve(result);
  };

  // In-memory recording state machine for the pill-dock T1: start/pause/
  // resume/stop mutate it and get-queue-status reflects it, so the renderer's
  // queue poll drives the same status transitions the real backend would.
  // Idle shape matches the old static default, so specs that never record
  // see no difference.
  const rec = {
    active: false,
    paused: false,
    processing: false,
    // STENOAI_E2E_STALE_SESSION_NAME seeds the state main.js is left in after a
    // capture start that failed in the renderer: no recording, but the session
    // NAME retained. See the get-queue-status handler for why that state is not
    // otherwise reachable through this mock.
    sessionName: process.env.STENOAI_E2E_STALE_SESSION_NAME || null,
    // The append/resume target (summary file) of the active recording, mirrored
    // into get-queue-status.recordingSummaryFile so the detail view can match
    // "recording this note" by identity (not display name).
    appendTo: null,
    startedAt: 0,
    recordingId: null,
    pausedAt: 0,
  };

  // In-memory overlay so update-meeting → get-meeting round-trips the My notes
  // tab in T1 (summaryFile → { user_notes }). The real handler persists to the
  // note file; the T1 seeds are consts, so we overlay here instead.
  const meetingOverlay = {};

  // Every update-meeting call, verbatim, so a T1 spec can assert the bridge
  // was invoked exactly once with exactly the fields it expects (note-edit.t1).
  // Read via ElectronApplication.evaluate (the main process), not through
  // window.stenoai in the page: contextBridge's exposed API is read-only from
  // the renderer's world, so monkey-patching window.stenoai.meetings.update in
  // page.evaluate silently no-ops instead of recording anything.
  global.__stenoaiE2eUpdateMeetingCalls = [];
  global.__stenoaiE2eUpdateReportCalls = [];

  // Every reprocess-meeting call, same recording trick and the same reason. A
  // spec that has to prove a rebuild did NOT start cannot assert on the UI
  // (with the editor open the streaming view is suppressed on purpose), so the
  // only honest evidence is that the IPC was never reached.
  global.__stenoaiE2eReprocessCalls = [];

  // In-flight soft-deletes (#234), id → the deleted meeting. Mirrors main's
  // pendingDelete map just far enough for undo to hand the row back.
  const pendingDeletes = {};
  let pendingDeleteSeq = 0;

  const applyOverlay = (m) => {
    if (!m || !m.session_info) return m;
    const o = meetingOverlay[m.session_info.summary_file];
    return o ? { ...m, ...o } : m;
  };

  // Speaker-review (SpeakerReviewPanel) mock state -- seeded only when a
  // spec sets STENOAI_E2E_SEED_SPEAKER_SUGGESTIONS=1 so the other T1 specs
  // are unaffected. Shape mirrors the real suggest-speakers/list-person-
  // profiles JSON (see src.speaker_suggestions + app/docs/ipc-contract.md's
  // "6b. Speakers" section). Mutated by confirm/create/rename/delete so a
  // spec can click a real action and assert the panel re-renders from the
  // (mocked) refetch, the same way org-login/org-status do for org state.
  const seedSpeakers =
    process.env.STENOAI_E2E_SEED_SPEAKER_SUGGESTIONS === '1'
    || process.env.STENOAI_E2E_SEED_SPEAKER_SIDECAR === '1'
    || process.env.STENOAI_E2E_SEED_SPEAKER_SINGLE_CLUSTER === '1'
    || process.env.STENOAI_E2E_SEED_MANY_PEOPLE === '1';
  const speakerState = {
    personProfiles: seedSpeakers
      ? [
          { person_id: 'p-alpha', display_name: 'Person Alpha', prototype_counts: { remote: 2 }, hard_negative_counts: {}, sample_available: true, updated_at: 0 },
          { person_id: 'p-beta', display_name: 'Person Beta', prototype_counts: { remote: 1 }, hard_negative_counts: {}, sample_available: false, updated_at: 0 },
          ...(process.env.STENOAI_E2E_SEED_MANY_PEOPLE === '1' ? MANY_PERSON_PROFILES : []),
        ]
      : [],
    // channels -> { diarization_speaker_id: SpeakerSuggestion }
    suggestions: seedSpeakers
      ? {
          mic: {
            SPEAKER_0: {
              status: 'confirmed', suggested_person_id: 'p-alpha', suggested_name: 'Person Alpha',
              merged_from: [],
              candidates: [{ person_id: 'p-alpha', display_name: 'Person Alpha', distance: 0.05, hard_negative_conflict: false, negative_distance: null }],
              reasons: [],
              speech_duration_seconds: 245, segment_count: 60, first_timestamp: '02:10',
              sample_text: 'I think we should ship this on Friday',
              // Several excerpts so the row can expand. The third has no
              // transcript text (a real, common case -- a diarized segment
              // no transcript line covers); it stays in the list because
              // dropping it would shift every later play button's index.
              // The fourth is a turn the backend could not place in the
              // audio: extract_segment_samples collapses those to
              // start === end and extract_speaker_sample_audio refuses to
              // cut them, so the row must not offer a play button for it.
              samples: [
                { start: 130.0, end: 138.0, text: 'I think we should ship this on Friday' },
                { start: 400.0, end: 406.0, text: 'the migration is the risky part' },
                { start: 900.0, end: 904.0, text: null },
                { start: 1200.0, end: 1200.0, text: 'a line with no audio to match it' },
              ],
              contains_multiple_speakers: false,
              is_likely_artifact: false,
              confirmed_by_user: null,
            },
            // "possible" still carries a suggested_person_id/suggested_name
            // (the real suggest_speaker always attaches the best candidate,
            // regardless of confidence tier) -- only "none" has them null.
            SPEAKER_1: {
              status: 'possible', suggested_person_id: 'p-beta', suggested_name: 'Person Beta',
              merged_from: [],
              candidates: [{ person_id: 'p-beta', display_name: 'Person Beta', distance: 0.28, hard_negative_conflict: false, negative_distance: null }],
              reasons: [],
              speech_duration_seconds: 80, segment_count: 20, first_timestamp: '05:45',
              sample_text: 'let me check the numbers again',
              samples: [{ start: 345.0, end: 351.0, text: 'let me check the numbers again' }],
              contains_multiple_speakers: false,
              is_likely_artifact: false,
              confirmed_by_user: null,
            },
            // status "none" but with a below-threshold candidate still
            // attached -- shown (Change/New person/Keep, no Approve),
            // unlike a truly empty-candidates "none" row (hidden).
            SPEAKER_2: {
              status: 'none', suggested_person_id: null, suggested_name: null,
              merged_from: [],
              candidates: [{ person_id: 'p-alpha', display_name: 'Person Alpha', distance: 0.55, hard_negative_conflict: false, negative_distance: null }],
              reasons: [],
              speech_duration_seconds: 30, segment_count: 8, first_timestamp: '00:42',
              sample_text: null,
              samples: [{ start: 42.0, end: 46.0, text: null }],
              contains_multiple_speakers: false,
              is_likely_artifact: false,
              confirmed_by_user: null,
            },
            SPEAKER_3: {
              status: 'none', suggested_person_id: null, suggested_name: null,
              merged_from: [], candidates: [], reasons: [],
              speech_duration_seconds: 5, segment_count: 1, first_timestamp: '10:02',
              sample_text: null,
              samples: [],
              contains_multiple_speakers: false,
              is_likely_artifact: false,
              confirmed_by_user: null,
            },
            // Real-library shape (short scattered turns) -- hidden by
            // default behind the panel's "Show N filtered rows" toggle.
            SPEAKER_4: {
              status: 'possible', suggested_person_id: 'p-beta', suggested_name: 'Person Beta',
              merged_from: [],
              candidates: [{ person_id: 'p-beta', display_name: 'Person Beta', distance: 0.35, hard_negative_conflict: false, negative_distance: null }],
              reasons: [],
              speech_duration_seconds: 12, segment_count: 20, first_timestamp: '08:03',
              sample_text: null,
              samples: [],
              contains_multiple_speakers: false,
              is_likely_artifact: true,
              confirmed_by_user: null,
            },
          },
        }
      : {},
  };

  let speakerDiarizationRunId = 'e2e-speaker-run-1';
  const speakerSuggestionsForResponse = () => {
    if (process.env.STENOAI_E2E_SEED_SPEAKER_SINGLE_CLUSTER !== '1') {
      return speakerState.suggestions;
    }
    const firstCluster = speakerState.suggestions.mic?.SPEAKER_0;
    return firstCluster ? { mic: { SPEAKER_0: firstCluster } } : {};
  };

  const minimumSpeakerCount = (channels) => Math.max(
    0,
    ...Object.values(channels).map(
      (clusters) =>
        Object.keys(clusters).length
        + Object.values(clusters).filter((cluster) => cluster.contains_multiple_speakers).length,
    ),
  );

  // Mirrors Config._person_name_taken's case/whitespace-insensitive
  // uniqueness check (src/config.py) -- keeps the mock's error path
  // consistent with the real backend for the T1 duplicate-name tests.
  function personNameTaken(name, excludeId) {
    const foldName = (value) => value.trim().normalize('NFKC').toLowerCase()
      .replaceAll('ß', 'ss').replaceAll('ς', 'σ');
    const normalized = foldName(name);
    return speakerState.personProfiles.some(
      (p) => p.person_id !== excludeId && foldName(p.display_name) === normalized,
    );
  }

  // Channels with behaviour a test depends on. Each is (event, ...args) like a
  // real ipcMain.handle callback. Mirror the real handlers' return shapes from
  // app/main.js (get-ai-provider ~5950, org-* ~7990).
  // Connect page (Steno MCP server). The scope settings are stateful so the
  // connect.t1 spec can assert what the renderer asked the bridge to save;
  // global.__connectSettings exposes them to app.evaluate().
  global.__connectSettings = { folderAllowlist: null, excludeTranscripts: false };
  global.__mockRecipes = [];
  // Built with the real snippet builders, from the stable launcher path, so the
  // T1 spec asserts the exact text a user copies.
  const connectInstall = require('./steno-mcp-install');
  const CONNECT_LAUNCHER = { command: '/Users/sam/Library/Application Support/stenoai/bin/steno-mcp', args: [], env: {} };
  const connectInfo = () => ({
    success: true,
    serverAvailable: true,
    claudeBundleAvailable: true,
    snippets: connectInstall.snippets(CONNECT_LAUNCHER, 'darwin'),
    launch: CONNECT_LAUNCHER,
    // Claude Code: MCP + the skill; Codex: the skill only; Claude: MCP. So the
    // spec covers Connected (+ the Skill installed badge), Skill installed
    // alone, the not-connected state, and Last used on both kinds of card.
    // STENOAI_E2E_CONNECT_MCP_ONLY swaps the coding agents: Claude Code has
    // nothing installed and Codex is connected over MCP without the skill, so
    // the spec covers the MCP-only card (no badge) and the fresh card too.
    ...(process.env.STENOAI_E2E_CONNECT_MCP_ONLY === '1'
      ? {
          clients: { claudeDesktop: true, claudeCode: false, codex: true, cursor: false },
          skills: { claudeCode: false, codex: false },
        }
      : {
          clients: { claudeDesktop: true, claudeCode: true, codex: false, cursor: false },
          skills: { claudeCode: true, codex: true },
        }),
    lastUsed: {
      any: new Date(Date.now() - 5 * 60_000).toISOString(),
      claudeCode: new Date(Date.now() - 5 * 60_000).toISOString(),
      claudeDesktop: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      codex: new Date(Date.now() - 60_000).toISOString(),
      cursor: null,
    },
  });

  // Suggested actions (Connect page + action cards). Stateful so the
  // mcp-actions.t1 spec can assert what the renderer asked to send:
  // global.__actionsApproved records every approve (card id + exact args,
  // and alwaysAllow: true when "Always allow for <app>" was chosen),
  // global.__actionsDismissed every dismiss. STENOAI_E2E_SEED_ACTIONS=1 starts
  // with one connected endpoint and two proposals for the seed meeting. A
  // connection with autoApprove set runs new suggestions at once (cards come
  // back done, marked autoApproved), as the real service does.
  const ACTION_TOOLS = [
    { name: 'create_issue', title: 'Create issue', description: 'Create an issue in the tracker.', readOnly: false },
    { name: 'send_message', title: 'Send message', description: 'Post a message to a channel.', readOnly: false },
    { name: 'search_issues', title: 'Search issues', description: 'Find issues.', readOnly: true },
  ];
  const ACTION_SCHEMAS = {
    create_issue: {
      type: 'object',
      properties: {
        title: { type: 'string', title: 'Title' },
        description: { type: 'string' },
        priority: { type: 'string', enum: ['low', 'medium', 'high'] },
      },
      required: ['title'],
    },
    send_message: {
      type: 'object',
      properties: { channel: { type: 'string' }, text: { type: 'string' } },
      required: ['channel', 'text'],
    },
    // A Notion-shaped page tool for the readable-card screenshot and the
    // STENOAI_E2E_SEED_ACTIONS=notion seed.
    create_page: {
      type: 'object',
      properties: {
        title: { type: 'string', title: 'Title' },
        content: { type: 'string', title: 'Content' },
        parent_page_id: { type: 'string', title: 'Parent page' },
        icon: { type: 'string', title: 'Icon' },
      },
      required: ['title'],
    },
  };
  const NOTION_TOOLS = [
    { name: 'notion-create-pages', title: 'Create Notion pages', description: 'Create Notion pages.', readOnly: false },
    { name: 'search', title: 'Search', description: 'Search the workspace.', readOnly: true },
  ];
  const ACTION_CONNECTORS = [
    { id: 'linear', name: 'Linear', url: 'https://mcp.linear.app/mcp', auth: 'oauth', status: 'available' },
    { id: 'notion', name: 'Notion', url: 'https://mcp.notion.com/mcp', auth: 'oauth', status: 'available' },
    { id: 'atlassian', name: 'Jira and Confluence', url: 'https://mcp.atlassian.com/v2/mcp', auth: 'oauth', status: 'available' },
    { id: 'hubspot', name: 'HubSpot', url: 'https://mcp.hubspot.com', auth: 'oauth', status: 'needs-registration' },
    { id: 'asana', name: 'Asana', url: 'https://mcp.asana.com/v2/mcp', auth: 'oauth', status: 'needs-registration' },
    { id: 'slack', name: 'Slack', url: 'https://mcp.slack.com/mcp', auth: 'oauth', status: 'needs-registration' },
  ];
  let actionSeq = 0;
  const mockConnection = (over) => ({
    id: `conn-${++actionSeq}`,
    name: 'Team n8n',
    url: 'http://127.0.0.1:5678/mcp/steno',
    origin: 'http://127.0.0.1:5678',
    locality: 'device',
    kind: 'custom',
    auth: 'bearer',
    headerName: null,
    enabled: true,
    autoApprove: false,
    account: null,
    status: 'ok',
    tools: ACTION_TOOLS,
    toolsFetchedAt: 1,
    blockedByPolicy: false,
    ...over,
  });
  const mockCard = (connection, tool, args, reason, actionItem) => ({
    id: `card-${++actionSeq}`,
    connectionId: connection.id,
    connectionName: connection.name,
    connectionAvailable: true,
    origin: connection.origin,
    locality: connection.locality,
    tool,
    toolTitle: [...ACTION_TOOLS, ...NOTION_TOOLS].find((t) => t.name === tool)?.title ?? null,
    toolDescription: null,
    inputSchema: ACTION_SCHEMAS[tool],
    arguments: args,
    reason,
    actionItem,
    validationErrors: [],
    status: 'proposed',
    createdAt: 1,
    updatedAt: 1,
  });
  global.__actionsApproved = [];
  global.__actionsDismissed = [];
  global.__actionsAdded = [];
  const actionsState = { connections: [], cards: [], autoSuggest: true, recent: [] };
  const actionsPolicy = () => ({
    actionsEnabled: process.env.STENOAI_E2E_ACTIONS_DISABLED !== '1',
    managed: process.env.STENOAI_E2E_ACTIONS_DISABLED === '1' || process.env.STENOAI_E2E_ACTIONS_NO_AUTO_APPROVE === '1',
    endpointAllowlist: null,
    autoApproveAllowed: process.env.STENOAI_E2E_ACTIONS_NO_AUTO_APPROVE !== '1',
    reason: null,
  });
  const connectionOf = (card) => [...actionsState.connections, emailConnection].find((c) => c.id === card.connectionId) || null;
  // What the real enrichCard adds: whether "Always allow" is still on offer.
  const enrichMockCard = (card) => {
    const c = connectionOf(card);
    return { ...card, autoApproveOffered: Boolean(c) && c.autoApprove !== true && actionsPolicy().autoApproveAllowed };
  };
  const recordRun = (card, { autoApproved = false } = {}) => {
    actionsState.recent.unshift({
      time: new Date(Date.UTC(2026, 11, 7, 10, 30)).toISOString(),
      connectionId: card.connectionId,
      connectionName: card.connectionName,
      origin: card.origin,
      tool: card.tool,
      argumentsSha256: 'f'.repeat(64),
      status: 'ok',
      ...(autoApproved ? { autoApproved: true } : {}),
      link: 'https://mock.example/items/1',
    });
  };
  const seedActionCards = () => {
    const c = actionsState.connections.find((x) => x.enabled) || actionsState.connections[0];
    if (!c) return;
    const fresh = [
      mockCard(c, 'create_issue', { title: 'Prep the release notes', priority: 'high' }, 'Bob owns the release notes', 'Bob to prep the release notes'),
      mockCard(c, 'send_message', { channel: '#release', text: 'We ship on Friday.' }, 'Tell the team the date', 'Alice to tell the team we ship Friday'),
    ];
    // "Always allow" on the connection: new suggestions run at once.
    if (c.autoApprove && actionsPolicy().autoApproveAllowed) {
      for (const card of fresh) {
        Object.assign(card, { status: 'done', autoApproved: true, result: { status: 'ok', link: 'https://mock.example/items/1', text: '' } });
        recordRun(card, { autoApproved: true });
      }
    }
    actionsState.cards = [...actionsState.cards.filter((x) => x.status !== 'proposed'), ...fresh];
  };
  if (process.env.STENOAI_E2E_SEED_ACTIONS === '1') {
    actionsState.connections.push(mockConnection({}));
    seedActionCards();
  }
  // A tool whose schema the card form cannot edit (a nested object): the card
  // shows the arguments read-only and sends them as proposed.
  if (process.env.STENOAI_E2E_SEED_ACTIONS === 'nested') {
    const c = mockConnection({
      tools: [...ACTION_TOOLS, { name: 'create_record', title: 'Create record', description: 'Create a CRM record.', readOnly: false }],
    });
    actionsState.connections.push(c);
    actionsState.cards = [{
      ...mockCard(c, 'create_record', {
        record: { name: 'Acme renewal', amount: 1200, owner: 'dana@acme.co' },
        tags: ['q3', 'renewal'],
        notify: true,
      }, '', 'Log the Acme renewal in the CRM'),
      toolTitle: 'Create record',
      inputSchema: {
        type: 'object',
        properties: {
          record: { type: 'object', properties: { name: { type: 'string' }, amount: { type: 'number' }, owner: { type: 'string' } }, required: ['name'] },
          tags: { type: 'array', items: { type: 'string' } },
          notify: { type: 'boolean' },
        },
        required: ['record'],
      },
    }];
  }
  // A Notion connection and the note's concrete, Notion-ready action item.
  if (process.env.STENOAI_E2E_SEED_ACTIONS === 'notion') {
    const notion = mockConnection({
      name: 'Notion', url: 'https://mcp.notion.com/mcp', origin: 'https://mcp.notion.com', locality: 'internet',
      kind: 'notion', auth: 'oauth', account: 'Acme workspace', tools: NOTION_TOOLS, takesNotes: true,
    });
    actionsState.connections.push(notion);
    // A simple action (app/mcp-simple-actions.js): flat fields on the card,
    // translated to Notion's nested notion-create-pages call by sendTemplate.
    actionsState.cards = [
      {
        ...mockCard(
          notion,
          'notion-create-pages',
          { title: 'Website content cleanup', content: 'Pages to trim:\n- Defence\n- Law enforcement' },
          '',
          "Create a Notion page called 'Website content cleanup' listing the pages to trim: Defence, Law enforcement",
        ),
        toolTitle: 'Create page',
        inputSchema: {
          type: 'object',
          properties: { title: { type: 'string', minLength: 1 }, content: { type: 'string' } },
          required: ['title'],
          additionalProperties: false,
        },
        sendTemplate: { pages: [{ properties: { title: '{{title}}' }, content: '{{content}}' }] },
      },
    ];
  }
  // README demo tour: Linear and Notion connected, one suggestion each on the
  // hero note (get-cards answers per note there, so the other notes stay quiet).
  if (DEMO) {
    const linear = mockConnection({
      name: 'Linear', url: 'https://mcp.linear.app/mcp', origin: 'https://mcp.linear.app', locality: 'internet',
      kind: 'linear', auth: 'oauth', account: 'Larkspur',
    });
    const notion = mockConnection({
      name: 'Notion', url: 'https://mcp.notion.com/mcp', origin: 'https://mcp.notion.com', locality: 'internet',
      kind: 'notion', auth: 'oauth', account: 'Larkspur', tools: NOTION_TOOLS, takesNotes: true,
    });
    actionsState.connections.push(linear, notion);
    actionsState.cards = [
      mockCard(
        linear,
        'create_issue',
        { title: 'Draft the self-serve onboarding spec', priority: 'high' },
        '',
        'Maya to draft the onboarding spec by Friday.',
      ),
      {
        ...mockCard(
          notion,
          'notion-create-pages',
          { title: 'Q1 roadmap decisions', content: 'Onboarding ships by 24 January.\nMobile beta opens in February.\nBilling slips two weeks.' },
          '',
          'Priya to share the pricing model with finance.',
        ),
        toolTitle: 'Create page',
        inputSchema: {
          type: 'object',
          properties: { title: { type: 'string', minLength: 1 }, content: { type: 'string' } },
          required: ['title'],
          additionalProperties: false,
        },
        sendTemplate: { pages: [{ properties: { title: '{{title}}' }, content: '{{content}}' }] },
      },
    ];
  }
  // The built-in Email drafts (app/mcp-email.js): always listed, on by default.
  const emailTool = require('./mcp-email');
  const emailConnection = {
    id: emailTool.EMAIL_CONNECTION_ID,
    name: 'Email',
    url: '',
    origin: null,
    locality: 'device',
    kind: 'email',
    transport: 'builtin',
    builtin: true,
    auth: 'none',
    headerName: null,
    enabled: true,
    autoApprove: false,
    account: null,
    status: 'ok',
    tools: [{ name: 'draft_email', title: 'Draft email', description: '', readOnly: false }],
    toolsFetchedAt: 1,
    blockedByPolicy: false,
  };
  global.__actionsAddedLocal = [];
  // A suggested follow-up email on the note, as the real service would make it.
  if (process.env.STENOAI_E2E_SEED_ACTIONS === 'email') {
    actionsState.cards = [{
      ...mockCard(emailConnection, 'draft_email', {
        to: ['dana@acme.co'],
        subject: 'Follow-up: release plan',
        body: 'Hi Dana,\n\nThanks for today. We ship Friday & Bob preps the notes.\n\nBest',
      }, 'Recap the decisions for Dana', 'Alice to tell the team we ship Friday'),
      connectionKind: 'email',
      toolTitle: 'Draft email',
      inputSchema: emailTool.EMAIL_TOOL.inputSchema,
    }];
  }
  const actionsOverview = () => ({
    success: true,
    connections: [...actionsState.connections, emailConnection],
    connectors: ACTION_CONNECTORS,
    autoSuggest: actionsState.autoSuggest,
    policy: actionsPolicy(),
    secureStorage: true,
  });
  const ACTIONS_MOCKS = {
    'actions-list': async () => actionsOverview(),
    'actions-add-custom': async (_event, input) => {
      global.__actionsAdded.push({ ...input, token: input.token ? '<set>' : undefined });
      const connection = mockConnection({ name: input.name || 'Endpoint', url: input.url, auth: input.auth, headerName: input.headerName || null });
      actionsState.connections.push(connection);
      return { success: true, connection };
    },
    'actions-add-local': async (_event, input) => {
      // Env values never come back to a spec: only their names.
      global.__actionsAddedLocal.push({ ...input, env: Object.keys(input.env || {}) });
      const connection = mockConnection({
        name: input.name || input.command, url: '', origin: null, locality: 'device', kind: 'local', transport: 'stdio',
        auth: 'none', command: [input.command, ...(input.args || [])].join(' '), envKeys: Object.keys(input.env || {}),
      });
      actionsState.connections.push(connection);
      return { success: true, connection };
    },
    'actions-connect-connector': async (_event, id) => {
      // A spec sets global.__connectConnectorError = { [id]: code } to make a
      // vendor sign-in fail with that ActionError code.
      const failure = global.__connectConnectorError?.[id];
      if (failure) return { success: false, error_code: failure, error: 'Sign-in did not complete' };
      const c = ACTION_CONNECTORS.find((x) => x.id === id);
      const connection = mockConnection({ name: c.name, url: c.url, origin: new URL(c.url).origin, locality: 'internet', kind: id, auth: 'oauth', account: 'sam@example.com' });
      actionsState.connections.push(connection);
      return { success: true, connection };
    },
    'actions-authorize': async (_event, id) => ({ success: true, connection: actionsState.connections.find((c) => c.id === id) }),
    'actions-cancel-authorize': async () => ({ success: true, cancelled: false }),
    'actions-refresh-tools': async (_event, id) => ({ success: true, connection: actionsState.connections.find((c) => c.id === id) }),
    'actions-set-enabled': async (_event, id, enabled) => {
      if (id === emailConnection.id) {
        emailConnection.enabled = enabled;
        return { success: true, connection: emailConnection };
      }
      const c = actionsState.connections.find((x) => x.id === id);
      c.enabled = enabled;
      return { success: true, connection: c };
    },
    'actions-remove': async (_event, id) => {
      actionsState.connections = actionsState.connections.filter((c) => c.id !== id);
      return { success: true, removed: true };
    },
    'actions-set-auto-suggest': async (_event, value) => {
      actionsState.autoSuggest = value;
      return { success: true, autoSuggest: value };
    },
    'actions-set-auto-approve': async (_event, id, value) => {
      if (!actionsPolicy().autoApproveAllowed && value) {
        return { success: false, error_code: 'auto-approve-not-allowed', error: 'Your organisation requires approving each action' };
      }
      const c = id === emailConnection.id ? emailConnection : actionsState.connections.find((x) => x.id === id);
      c.autoApprove = value === true;
      return { success: true, connection: c };
    },
    'actions-get-cards': async (_event, summaryFile) => ({
      success: true,
      cards: (DEMO && summaryFile !== DEMO_HERO_FILE ? [] : actionsState.cards).map(enrichMockCard),
      // Email drafts alone make every note offer actions in the real app; the
      // mock keeps other specs' notes quiet unless a spec seeds actions.
      available: actionsState.connections.some((c) => c.enabled) || (process.env.STENOAI_E2E_SEED_ACTIONS === 'email' && emailConnection.enabled),
    }),
    'actions-suggest': async () => {
      if (!actionsState.cards.some((c) => c.status === 'proposed')) seedActionCards();
      return { success: true, skipped: false, cards: actionsState.cards.map(enrichMockCard) };
    },
    'actions-approve': async (_event, _summaryFile, cardId, args, options) => {
      const alwaysAllow = Boolean(options && options.alwaysAllow === true);
      global.__actionsApproved.push({ cardId, args, ...(alwaysAllow ? { alwaysAllow: true } : {}) });
      const card = actionsState.cards.find((c) => c.id === cardId);
      if (alwaysAllow) {
        const c = connectionOf(card);
        if (c) c.autoApprove = true;
      }
      if (card.connectionKind === 'email') {
        // The real mailto builder and the real shell.openExternal (a spec stubs it).
        try {
          const res = await emailTool.runDraftEmail(args, {
            openMailto: (url) => require('electron').shell.openExternal(url),
            writeClipboard: async (text) => require('electron').clipboard.writeText(text),
          });
          Object.assign(card, { status: 'done', arguments: args, result: { status: 'ok', link: null, text: res.text, ...(res.clipboard ? { clipboard: true } : {}) } });
          return { success: true, card };
        } catch (_) {
          return { success: false, error_code: 'invalid-arguments', error: 'Check the email addresses', validationErrors: [] };
        }
      }
      // A spec sets global.__actionsFailDetail to make the endpoint reject
      // the call with that (already redacted) message.
      if (typeof global.__actionsFailDetail === 'string') {
        Object.assign(card, { status: 'failed', arguments: args, result: { status: 'tool-error', link: null, text: '', detail: global.__actionsFailDetail } });
        return { success: true, card };
      }
      Object.assign(card, { status: 'done', arguments: args, result: { status: 'ok', link: 'https://mock.example/items/1', text: '' } });
      recordRun(card);
      return { success: true, card: enrichMockCard(card) };
    },
    'actions-dismiss': async (_event, _summaryFile, cardId) => {
      global.__actionsDismissed.push(cardId);
      actionsState.cards.find((c) => c.id === cardId).status = 'dismissed';
      return { success: true, cards: actionsState.cards.map(enrichMockCard) };
    },
    'actions-recent': async () => ({ success: true, entries: actionsState.recent }),
    // "Send to" from the Share menu: a card built from the note, run at once on
    // an "Always allow" connection, as the real proposeShare does.
    'actions-propose-share': async (_event, _summaryFile, input) => {
      global.__actionsProposedShare = [...(global.__actionsProposedShare || []), input];
      const connection = input.target === 'email'
        ? emailConnection
        : actionsState.connections.find((c) => c.id === input.connectionId && c.kind === 'notion');
      if (!connection) return { success: false, error_code: 'connection-unavailable', error: 'Connect Notion first' };
      const tool = input.target === 'email' ? 'draft_email' : 'notion-create-pages';
      const card = {
        ...mockCard(connection, tool, input.arguments, '', ''),
        share: true,
        ...(input.target === 'email'
          ? { connectionKind: 'email', toolTitle: 'Draft email', inputSchema: emailTool.EMAIL_TOOL.inputSchema }
          : { connectionKind: 'notion', toolTitle: 'Create page', inputSchema: { type: 'object', properties: { title: { type: 'string', minLength: 1 }, content: { type: 'string' } }, required: ['title'], additionalProperties: false } }),
      };
      actionsState.cards.push(card);
      if (connection.autoApprove && actionsPolicy().autoApproveAllowed) {
        if (typeof global.__actionsFailDetail === 'string') {
          Object.assign(card, { status: 'failed', autoApproved: true, result: { status: 'tool-error', link: null, text: '', detail: global.__actionsFailDetail } });
          return { success: true, card: enrichMockCard(card), auto: true };
        }
        if (input.target === 'email') {
          // The real mailto builder and shell.openExternal, as in actions-approve.
          const res = await emailTool.runDraftEmail(input.arguments, {
            openMailto: (url) => require('electron').shell.openExternal(url),
            writeClipboard: async (text) => require('electron').clipboard.writeText(text),
          });
          Object.assign(card, { status: 'done', autoApproved: true, result: { status: 'ok', link: null, text: res.text } });
          return { success: true, card: enrichMockCard(card), auto: true };
        }
        Object.assign(card, { status: 'done', autoApproved: true, result: { status: 'ok', link: 'https://mock.example/items/1', text: '' } });
        recordRun(card, { autoApproved: true });
        return { success: true, card: enrichMockCard(card), auto: true };
      }
      return { success: true, card: enrichMockCard(card) };
    },
  };

  // Launch on login, stateful so a spec can see what Setup/Settings write.
  // STENOAI_E2E_MOCK_LAUNCH_ON_LOGIN=0 seeds it off (default on, as on macOS);
  // STENOAI_E2E_MOCK_LAUNCH_ON_LOGIN_UNSUPPORTED=1 answers like a Flatpak
  // (not offered, off); STENOAI_E2E_MOCK_LAUNCH_ON_LOGIN_DELAY_MS delays the
  // read. Every write lands in global.__mockLaunchOnLoginWrites.
  const launchUnsupported = process.env.STENOAI_E2E_MOCK_LAUNCH_ON_LOGIN_UNSUPPORTED === '1';
  let mockLaunchOnLogin = !launchUnsupported && process.env.STENOAI_E2E_MOCK_LAUNCH_ON_LOGIN !== '0';
  global.__mockLaunchOnLoginWrites = [];
  // My notes of a running recording: every write lands in
  // global.__mockNotesSaves; global.__mockNotesSaveFails makes them fail.
  global.__mockNotesSaves = [];
  global.__mockNotesSaveFails = false;

  // The chosen storage folder: STENOAI_E2E_MOCK_STORAGE_UNREACHABLE=<path>
  // reports it missing until a spec sets global.__mockStorageReachable.
  global.__mockStorageReachable = !process.env.STENOAI_E2E_MOCK_STORAGE_UNREACHABLE;

  const MOCKS = {
    ...ACTIONS_MOCKS,
    'save-meeting-notes': async (_event, _name, notes) => {
      global.__mockNotesSaves.push(notes);
      return global.__mockNotesSaveFails ? { success: false, error: 'disk full' } : { success: true };
    },
    'get-storage-status': async () => ({
      success: true,
      reachable: Boolean(global.__mockStorageReachable),
      path: process.env.STENOAI_E2E_MOCK_STORAGE_UNREACHABLE || null,
    }),
    'get-launch-on-login': async () => {
      const delay = Number(process.env.STENOAI_E2E_MOCK_LAUNCH_ON_LOGIN_DELAY_MS) || 0;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      return { success: true, launch_on_login: mockLaunchOnLogin, supported: !launchUnsupported };
    },
    'set-launch-on-login': async (_event, enabled) => {
      global.__mockLaunchOnLoginWrites.push(enabled);
      if (launchUnsupported) return { success: false, error: 'not available' };
      mockLaunchOnLogin = Boolean(enabled);
      return { success: true, launch_on_login: mockLaunchOnLogin };
    },
    // Recipes: an in-memory list (the store itself is covered by recipes-store.test.js / recipes.t2).
    'recipes-list': async () => ({ success: true, recipes: global.__mockRecipes }),
    'recipes-save': async (_event, input) => {
      const recipe = { description: '', ...input, id: input.id || `r_${String(global.__mockRecipes.length + 1).padStart(12, '0')}`, updatedAt: Date.now() };
      global.__mockRecipes = [...global.__mockRecipes.filter((r) => r.id !== recipe.id), recipe];
      return { success: true, recipe };
    },
    'recipes-delete': async (_event, id) => {
      global.__mockRecipes = global.__mockRecipes.filter((r) => r.id !== id);
      return { success: true, deleted: true };
    },
    'connect-get-info': async () => connectInfo(),
    'connect-get-settings': async () => ({ success: true, ...global.__connectSettings }),
    'connect-set-settings': async (_event, patch) => {
      global.__connectSettings = { ...global.__connectSettings, ...patch };
      return { success: true, ...global.__connectSettings };
    },
    'get-privacy-notice-seen': async () => {
      if (delayPrivacyNotice) {
        delayPrivacyNotice = false;
        return new Promise(resolve => {
          // Let the modal-stacking spec resolve the initial query explicitly.
          global.__resolvePrivacyNotice = seen => {
            privacyNoticeSeen = seen;
            resolve({ success: true, privacy_notice_seen: seen });
          };
        });
      }
      return { success: true, privacy_notice_seen: privacyNoticeSeen };
    },
    'set-privacy-notice-seen': async () => {
      privacyNoticeSeen = true;
      return { success: true, privacy_notice_seen: true };
    },
    'load-chat-sessions': async () => ({ success: true, data: chatSessions }),
    'save-chat-sessions': async (_event, data) => {
      chatSessions = data;
      return { success: true };
    },
    // Off by default, so the Re-transcribe entry only shows for specs that
    // opt in (note-generation-error.t1's re-transcribe refusal).
    'recording-available': async () => {
      // Counted so a spec can wait until the check has answered.
      global.__stenoaiE2eRecordingAvailableCalls = (global.__stenoaiE2eRecordingAvailableCalls || 0) + 1;
      const available = process.env.STENOAI_E2E_RECORDING_AVAILABLE === '1';
      // 'some': a part of a continued note lost its recording.
      const kept = process.env.STENOAI_E2E_RECORDINGS_KEPT || (available ? 'all' : 'none');
      return { success: true, available, kept };
    },
    // Record every call for the editor guards, including requests held open
    // so the generation-error specs can inject a failure and retry.
    'reprocess-meeting': async (_event, summaryFile, regenerateTitle, sessionName, retranscribe) => {
      global.__stenoaiE2eReprocessCalls.push({ summaryFile, regenerateTitle, sessionName, retranscribe });
      if (process.env.STENOAI_E2E_REPROCESS_PENDING !== '1') return { success: true };
      const state = global.__reprocessTest || (global.__reprocessTest = { calls: 0 });
      state.calls++;
      return new Promise(resolve => { state.finish = resolve; });
    },
    // The permissive default ({success:true}) would leave sampleRate/channels
    // undefined, making the renderer's bytesPerFrame NaN. Mirror the real
    // handler's shape (main.js start-linux-loopback) instead.
    'start-linux-loopback': async () => ({ success: true, id: 1, sampleRate: 48000, channels: 2 }),
    // A spec sets global.__callMicrophone to the label of a call's microphone.
    'get-call-microphone': async () => ({ success: true, label: global.__callMicrophone ?? null }),
    // A spec sets global.__holdNextOpenSystemAudioFile (via app.evaluate) to
    // park a capture start mid-way, then calls global.__releaseOpenSystemAudioFile.
    'open-system-audio-file': async () => {
      if (!global.__holdNextOpenSystemAudioFile) return { success: true };
      global.__holdNextOpenSystemAudioFile = false;
      return new Promise((resolve) => {
        global.__releaseOpenSystemAudioFile = () => resolve({ success: true });
      });
    },
    'start-recording-ui': async (_event, name, _trigger, appendTo) => {
      if (rec.active) return { success: false, error: 'Recording already in progress' };
      rec.active = true;
      rec.paused = false;
      rec.processing = false;
      rec.sessionName = name && String(name).trim() ? String(name).trim() : 'Note';
      rec.appendTo = appendTo && String(appendTo).trim() ? String(appendTo).trim() : null;
      rec.startedAt = Date.now();
      // Unique even for two starts in one millisecond, like main.js.
      rec.lastRecordingId = Math.max(rec.startedAt, (rec.lastRecordingId || 0) + 1);
      rec.recordingId = String(rec.lastRecordingId);
      return { success: true, sessionName: rec.sessionName, recordingId: rec.recordingId };
    },
    'claim-system-audio-capture': async (_event, recordingId) => ({
      success: rec.active && rec.recordingId === recordingId,
    }),
    'stop-recording-ui': async () => {
      rec.active = false;
      rec.paused = false;
      rec.appendTo = null;
      // Park in "processing" — T1 has no backend to complete it; the spec only
      // asserts the renderer's optimistic transition to the processing dock.
      rec.processing = true;
      // Instant stop: with the processing-note seed, return the placeholder's
      // path so useRecording.stopRecording navigates to the note (not the dock).
      if (process.env.STENOAI_E2E_SEED_PROCESSING_NOTE === '1') {
        return { success: true, summaryFile: PROCESSING_NOTE_FILE };
      }
      return { success: true };
    },
    'pause-recording-ui': async () => {
      if (rec.active && !rec.paused) {
        rec.paused = true;
        rec.pausedAt = Date.now();
      }
      return { success: true };
    },
    'resume-recording-ui': async () => {
      if (rec.active && rec.paused) {
        rec.paused = false;
        // Freeze elapsed across the pause, like the real backend: shift the
        // start forward by the paused span so elapsed doesn't tick while
        // paused.
        rec.startedAt += Date.now() - rec.pausedAt;
      }
      return { success: true };
    },
    // Scripted-sequence seam for the processing-watchdog T1: when
    // STENOAI_E2E_QUEUE_STATE_PATH points at a JSON file, each poll returns that
    // file's contents (merged over the idle defaults) so a spec can drive the
    // real stop→enqueue state SEQUENCE over time (optimistic processing → a
    // legitimate idle+empty handoff gap → late enqueue) by rewriting the file
    // between polls. Falls through to the rec-based machine if the file is
    // absent/unreadable (e.g. not yet written on the first poll).
    'get-queue-status': async () => {
      const statePath = process.env.STENOAI_E2E_QUEUE_STATE_PATH;
      if (statePath) {
        try {
          const override = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
          if (override.holdForTransferTest && !global.__transferQueueReleased) {
            await new Promise(resolve => {
              (global.__pendingTransferQueue ??= []).push(resolve);
            });
          }
          return {
            success: true,
            isProcessing: false,
            queueSize: 0,
            currentJob: null,
            currentReprocesses: [],
            hasRecording: false,
            isPaused: false,
            elapsedSeconds: 0,
            sessionName: null,
            recordingSummaryFile: null,
            ...override,
          };
        } catch {
          /* file not ready yet — fall through to the rec-based default below */
        }
      }
      return {
        success: true,
        isProcessing: rec.processing,
        queueSize: 0,
        currentJob: rec.processing ? rec.sessionName : null,
        currentReprocesses: [],
        hasRecording: rec.active,
        isPaused: rec.paused,
        elapsedSeconds: rec.active
          ? Math.floor(((rec.paused ? rec.pausedAt : Date.now()) - rec.startedAt) / 1000)
          : 0,
        // The real main.js does NOT clear currentRecordingSessionName when the
        // renderer reports its capture inactive — it deliberately keeps the
        // name so a brief capture flap can't drop the "which meeting is live"
        // label, on the assumption that "a stale name while hasRecording is
        // false is inert" (main.js, system-audio-recording-state handler).
        // This mock nulls it instead, which is a *more* correct contract than
        // the app implements — and is why no T1 spec could ever reproduce the
        // phantom "Recording" row a failed capture start left behind.
        // STENOAI_E2E_STALE_SESSION_NAME reproduces main's actual behaviour so
        // that regression stays covered; opt-in, so no existing spec shifts.
        sessionName:
          rec.active || rec.processing || process.env.STENOAI_E2E_STALE_SESSION_NAME
            ? rec.sessionName
            : null,
        recordingSummaryFile: rec.active ? rec.appendTo : null,
        recordingId: rec.active ? rec.recordingId : null,
        chatSummaryFile: rec.active ? rec.appendTo || `/mock/output/live-${rec.recordingId}_summary.md` : null,
      };
    },

    // Live transcript backfill. Real main.js populates liveTranscriptState from
    // the ASR sidecar (a model) — unreachable in T1 — so we seed it here. With
    // STENOAI_E2E_SEED_PRIOR_SEGMENTS=1 it returns carried-over priorSegments
    // (the resume/continue case) so the generate-notes-bar T1 can assert the
    // live bar shows earlier speech instead of starting blank. `=twice` seeds
    // the note that has been continued a second time: main.js prepends the
    // existing priors on every continue (main.js, `carryPrior`), and each
    // recording's `start` counts from zero again, so the carried-over text
    // legitimately contains repeated offsets for the same speaker.
    'get-live-transcript-state': async () => ({
      success: true,
      sessionName: rec.active || rec.processing ? rec.sessionName : null,
      segments: [],
      priorSegments: seedPriorSegments(rec),
      ready: true,
      error: null,
    }),

    'get-language': async () => ({ success: true, language: state.language }),
    'set-language': async (_event, language) => {
      state.language = language;
      return { success: true, language };
    },

    'get-auto-open-meetings': async () => ({
      success: true,
      auto_open_meetings: state.autoOpen.mode,
      auto_open_lead_minutes: state.autoOpen.lead_minutes,
      auto_open_providers: state.autoOpen.providers,
      auto_open_accepted_only: state.autoOpen.accepted_only,
    }),
    'set-auto-open-meetings': async (_event, patch) => {
      Object.assign(state.autoOpen, patch || {});
      return {
        success: true,
        auto_open_meetings: state.autoOpen.mode,
        auto_open_lead_minutes: state.autoOpen.lead_minutes,
        auto_open_providers: state.autoOpen.providers,
        auto_open_accepted_only: state.autoOpen.accepted_only,
      };
    },

    'get-transcription-engine': async () => setupSpeech.blockRead
      ? { success: false, error: 'mock read rejected' }
      : { success: true, engine: state.transcriptionEngine },
    'set-transcription-engine': async (_event, engine, whisperModel, expectedEngine) => {
      if (setupSpeech.holdWrite) {
        await new Promise((resolve) => { setupSpeech.releaseWrite = resolve; });
      }
      if (setupSpeech.failWrite) return { success: false, error: 'mock write rejected' };
      const engines = ['parakeet', 'whisper', 'openai-asr'];
      if (!engines.includes(engine)) {
        return { success: false, error: 'Unknown transcription engine' };
      }
      if (whisperModel !== undefined) {
        const catalog = DEFAULTS['list-whisper-models'].supported_models;
        if (engine !== 'whisper' || typeof whisperModel !== 'string' || !Object.hasOwn(catalog, whisperModel)) {
          return { success: false, error: 'Invalid Whisper model selection' };
        }
      }
      if (expectedEngine !== undefined) {
        if (!engines.includes(expectedEngine)) return { success: false, error: 'Unknown expected transcription engine' };
        if (state.transcriptionEngine !== expectedEngine) {
          return { success: false, error: 'Transcription engine changed before saving', error_code: 'transcription_engine_changed' };
        }
      }
      if (whisperModel !== undefined) state.whisperCurrentModel = whisperModel;
      state.transcriptionEngine = engine;
      return { success: true, engine };
    },

    // Stateful over the static catalog in DEFAULTS so the Hebrew model row can
    // go Download -> installed switch -> off (hebrew-model.t1). A pull of the
    // Hebrew model installs it at once; nothing is downloaded.
    'list-whisper-models': async () => {
      if (process.env.STENOAI_E2E_MOCK_WHISPER_LIST_FAIL === '1') {
        return { success: false, error: 'synthetic whisper model list failure' };
      }
      const base = DEFAULTS['list-whisper-models'];
      const hebrew = base.language_models['ivrit-large-v3-turbo'];
      const current = state.whisperCurrentModel;
      return {
        ...base,
        current_model: current,
        supported_models: Object.fromEntries(
          Object.entries({
            ...base.supported_models,
            ...(current && !base.supported_models[current] ? { [current]: { name: current } } : {}),
          }).map(([id, info]) => [id, { ...info, installed: state.mainWhisperInstalled.has(id) }]),
        ),
        language_models: {
          'ivrit-large-v3-turbo': { ...hebrew, installed: state.hebrewModelInstalled },
        },
        language_models_enabled: state.languageModelsEnabled,
      };
    },
    'set-whisper-model': async (_event, model) => {
      state.whisperCurrentModel = model;
      return { success: true, whisper_model: model };
    },
    // Mirrors whisper-pull-registry.js: `select` uses the model after the
    // download unless the engine changed away from `expectEngine`.
    'pull-whisper-model': async (event, name, options) => {
      setupSpeech.whisperPulls.push(name);
      if (name === 'ivrit-large-v3-turbo') {
        state.hebrewModelInstalled = true;
        return { success: true, model: name };
      }
      if (name === 'large-v3-turbo' && state.mainWhisperPull) {
        return new Promise((resolve) => state.mainWhisperPull.waiters.push(resolve));
      }
      if (name && name === state.whisperCurrentModel && process.env.STENOAI_E2E_SETUP_PROGRESS === '1') {
        event.sender.send('whisper-pull-progress', { model: name, progress: 'Downloading: 37%' });
        return new Promise(() => {});
      }
      state.mainWhisperInstalled.add(name);
      if (!(options && options.select === true)) return { success: true, model: name };
      return { success: true, model: name, ...mockSelectWhisper(options.expectEngine ?? null) };
    },
    'join-whisper-pull': async (_event, name) => {
      if (name !== 'large-v3-turbo' || !state.mainWhisperPull) {
        return { success: false, error_code: 'not-running', error: 'No download is running for this model' };
      }
      return new Promise((resolve) => state.mainWhisperPull.waiters.push(resolve));
    },
    'set-language-models-enabled': async (_event, enabled) => {
      state.languageModelsEnabled = enabled === true;
      return { success: true, language_models_enabled: state.languageModelsEnabled };
    },
    'get-active-whisper-pulls': async () => (
      state.mainWhisperPull ? { 'large-v3-turbo': state.mainWhisperPull.progress } : {}
    ),

    'get-diarization-engine': async () => (
      process.env.STENOAI_E2E_DIARIZATION_ENGINE_READ_FAILURE === '1'
        ? { success: false, error: 'synthetic speaker detection setting read failure' }
        : {
            success: true,
            engine: state.diarizationEngine,
            valid_engines: ['sortformer', 'nemotron3'],
          }
    ),
    'set-diarization-engine': async (_event, engine) => {
      state.diarizationEngine = engine;
      return { success: true, engine };
    },

    // OpenAI-compatible ASR config. Shape-only for first paint; the real
    // set/get round-trip + key storage is covered by cloud-asr-config.t2.
    'get-openai-asr-config': async () => {
      if (global.__cloudAsrConfigRace) global.__cloudAsrConfigRace.reads += 1;
      return asrConfig();
    },
    'set-openai-asr-config': async (_event, cfg, expected) => {
      const race = global.__cloudAsrConfigRace;
      if (race) {
        race.writes += 1;
        await new Promise((resolve) => race.pending.push(resolve));
      }
      if (process.env.STENOAI_E2E_OAI_ASR_SAVE_FAIL === '1') {
        return { success: false, error: 'mock save rejected' };
      }
      // Validate the entire update before changing either field, as in the real IPC.
      const url = cfg?.api_url === undefined ? state.openAiAsrUrl
        : expected && cfg.api_url === '' ? '' : normalizeOpenAiAsrApiUrl(cfg.api_url);
      const model = cfg?.model === undefined ? state.openAiAsrModel : normalizeOpenAiAsrModel(cfg.model);
      if (url === null) return { success: false, error: 'OpenAI ASR endpoint is invalid' };
      if (model === null) return { success: false, error: 'OpenAI ASR model is invalid' };
      if (expected !== undefined) {
        const guardUrl = normalizeOpenAiAsrApiUrl(expected?.api_url);
        const guardModel = normalizeOpenAiAsrModel(expected?.model);
        if (!guardUrl || !guardModel) return { success: false, error: 'Invalid ASR guard' };
        if (guardUrl !== state.openAiAsrUrl || guardModel !== state.openAiAsrModel) return asrConfig();
      }
      state.openAiAsrUrl = url;
      state.openAiAsrModel = model;
      // A visible saved-key hint proves React consumed the subsequent refetch.
      if (race && url) state.openAiAsrKeyOrigin = new URL(url).origin;
      return asrConfig();
    },
    'set-openai-asr-key': async (_event, key, expectedUrl) => {
      if (key !== '' && !isValidOpenAiAsrApiKey(key)) {
        return { success: false, error: 'Invalid ASR key' };
      }
      if (setupSpeech.failCloudKey || process.env.STENOAI_E2E_OAI_ASR_SAVE_FAIL === '1') {
        return { success: false, error: 'mock save rejected' };
      }
      if (process.env.STENOAI_E2E_OAI_ASR_KEY_RACE === '1' && key) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (key && !state.openAiAsrUrl) return { success: false, error: 'ASR endpoint is invalid' };
      if (key && expectedUrl !== undefined) {
        const expected = normalizeOpenAiAsrApiUrl(expectedUrl);
        if (!expected || new URL(expected).origin !== new URL(state.openAiAsrUrl).origin) {
          return { success: false, error: 'ASR endpoint changed' };
        }
      }
      state.openAiAsrKeyOrigin = key ? new URL(state.openAiAsrUrl).origin : null;
      return { success: true, api_key_set: openAiAsrKeySet() };
    },

    // Default not-installed keeps most T1 specs on their routes; the pill-dock
    // T1 sets STENOAI_E2E_MOCK_PARAKEET_INSTALLED=1 so App.tsx's first-run
    // setup gate doesn't redirect it to /setup before it can hit Record.
    'parakeet-status': async () => ({
      success: true,
      model: '',
      installed: state.parakeetInstalled || process.env.STENOAI_E2E_MOCK_PARAKEET_INSTALLED === '1',
    }),

    'get-ai-provider': async () => ({
      success: true,
      ai_provider: state.provider,
      cloud_provider: state.cloudProvider,
      cloud_api_url: cloudAddress(state),
      cloud_model: state.cloudModel,
      model: state.model,
      remote_ollama_url: state.remoteUrl,
      cloud_api_key_set: Boolean(cloudKeyOf(state)),
    }),

    // Mirror the real hard-lock: while a valid session exists the provider is
    // managed by the org and can only be 'adapter' (app/main.js set-ai-provider).
    'set-ai-provider': async (_event, provider) => {
      if (state.orgSession && provider !== 'adapter') {
        return { success: true, locked: true, ai_provider: 'adapter' };
      }
      state.provider = provider;
      return { success: true, ai_provider: provider };
    },

    // Cloud key flow (onboarding + Settings). Stateful like the real config:
    // switching provider recalls that provider's default model, and the key
    // test answers from the pasted key so a T1 spec can drive each outcome:
    // a key containing "bad" is rejected, "nocredit" has no credit,
    // "offline" cannot reach the provider, anything else connects.
    // global.__cloudKeyTests counts test calls.
    'set-cloud-provider': async (_event, provider) => {
      const defaults = {
        openai: 'gpt-6-luna',
        anthropic: 'claude-haiku-4-5-20251001',
        bedrock: 'anthropic.claude-haiku-4-5-20251001-v1:0',
        custom: 'gpt-4o-mini',
        openrouter: 'google/gemini-2.5-flash',
        litellm: 'gpt-4o-mini',
      };
      if (!Object.prototype.hasOwnProperty.call(defaults, provider)) {
        return { success: false, error: `Invalid cloud provider: ${provider}` };
      }
      state.cloudProvider = provider;
      state.cloudModel = defaults[provider];
      return { success: true, cloud_provider: provider };
    },
    // Mirrors set-cloud-api-url: http(s) only; a LiteLLM gateway is stored as
    // its /v1 base.
    'set-cloud-api-url': async (_event, url, provider = state.cloudProvider) => {
      let value = String(url || '').trim();
      if (value && !/^https?:\/\/[^/]/i.test(value)) {
        return { success: false, error: 'The URL must start with http:// or https://.' };
      }
      if (value && provider === 'litellm') {
        value = value.replace(/\/+$/, '').replace(/\/(chat\/completions|completions|models)$/, '');
        if (!/\/v1$/.test(value)) value = `${value}/v1`;
      }
      if (provider === 'litellm') state.litellmUrl = value;
      else state.cloudApiUrl = value;
      return { success: true, cloud_api_url: value };
    },
    // LiteLLM model list. A gateway URL containing "nolist" has no /models
    // route; a key containing "bad" is refused; anything else lists two models.
    // global.__litellmCalls records { channel, url, key } per call.
    'list-cloud-models': async () => {
      const calls = global.__litellmCalls ||= [];
      calls.push({ channel: 'list', url: cloudAddress(state), key: cloudKeyOf(state) || '' });
      if (state.cloudProvider !== 'litellm') {
        return { success: false, error: 'Model listing is only for a LiteLLM gateway', error_code: 'unknown' };
      }
      if ((cloudKeyOf(state) || '').includes('bad')) {
        return { success: false, error: 'Gateway HTTP 401: Authentication Error', error_code: 'invalid_key' };
      }
      if (cloudAddress(state).includes('nolist')) {
        return { success: false, error: 'Gateway HTTP 404: Not Found', error_code: 'unknown' };
      }
      return { success: true, models: ['team-gpt-4o', 'team-claude-sonnet'] };
    },
    'set-cloud-model': async (_event, model, provider = state.cloudProvider) => {
      if (provider === state.cloudProvider) state.cloudModel = model;
      return { success: true, cloud_model: model };
    },
    'set-cloud-api-key': async (_event, key, service) => {
      const addressed = state.cloudProvider === 'custom' || state.cloudProvider === 'litellm';
      if (service?.provider !== state.cloudProvider || (addressed && service.url !== cloudAddress(state))) {
        return { success: false, error: 'service changed', error_code: 'service_changed' };
      }
      if (!cloudKeyId(state)) {
        return { success: false, error: 'address missing', error_code: 'address_missing' };
      }
      state.cloudKeys = { ...(state.cloudKeys || {}), [cloudKeyId(state)]: key || '' };
      return { success: true, cloud_api_key_set: Boolean(key) };
    },
    'test-cloud-api': async () => {
      const tests = global.__cloudKeyTests ||= { calls: 0, providers: [] };
      tests.calls++;
      tests.providers.push(state.cloudProvider);
      if (state.cloudProvider === 'litellm') {
        // The tiny completion: no key needed; "bad" keys and a model named
        // "missing" fail like a real gateway would.
        (global.__litellmCalls ||= []).push({
          channel: 'test',
          url: cloudAddress(state),
          key: cloudKeyOf(state) || '',
          model: state.cloudModel,
        });
        if ((cloudKeyOf(state) || '').includes('bad')) {
          return { success: false, error: 'Error code: 401 - Authentication Error', error_code: 'invalid_key' };
        }
        if (state.cloudModel.includes('missing')) {
          return { success: false, error: 'Error code: 400 - Invalid model name passed in model=missing', error_code: 'unknown' };
        }
        return { success: true, model: state.cloudModel, models: [] };
      }
      const key = cloudKeyOf(state);
      if (!key) return { success: false, error: 'No API key configured' };
      if (key.includes('bad')) {
        return { success: false, error: "Error code: 401 - {'error': {'code': 'invalid_api_key'}}", error_code: 'invalid_key' };
      }
      if (key.includes('nocredit')) {
        return { success: false, error: 'Error code: 429 - insufficient_quota', error_code: 'no_credit' };
      }
      if (key.includes('offline')) return { success: false, error: 'Connection error.', error_code: 'network' };
      const models = {
        openai: ['gpt-6-luna', 'gpt-6.2-sol'],
        anthropic: ['claude-haiku-4-5-20251001', 'claude-sonnet-5-6'],
        openrouter: ['google/gemini-2.5-flash', 'anthropic/claude-sonnet-4.5'],
      }[state.cloudProvider] || [];
      return { success: true, models };
    },

    // Stateful idle auto-install toggle: set updates the in-memory value that
    // get returns, like the other stateful setting mocks — so a T1 flip is
    // observable on the next get (and the switch isn't stuck disabled). Lives
    // in MOCKS (which shadows DEFAULTS) so this is the single source.
    'get-auto-install-when-idle': async () => ({
      success: true,
      auto_install_when_idle: state.autoInstallWhenIdle,
      supported: true,
      from_system: false,
    }),
    'set-auto-install-when-idle': async (_event, enabled) => {
      state.autoInstallWhenIdle = !!enabled;
      return { success: true, auto_install_when_idle: state.autoInstallWhenIdle };
    },

    // Memory for the low-memory Mac notices; STENOAI_E2E_TOTAL_MEMORY_GB sets
    // it, as for the real handler (system-memory.js).
    'get-system-memory': async () => ({ success: true, total_gb: mockTotalMemoryGb(), apple_silicon: true }),
    'get-summaries-deferred': async () => ({ success: true, summaries_deferred: state.summariesDeferred }),
    'defer-summaries': async () => {
      state.summariesDeferred = true;
      return { success: true };
    },
    // Choosing a local model ends "Set up notes later", as the backend's
    // set-model does; one on the user's own server does not.
    'set-model': async (_event, name) => {
      state.model = name;
      if (state.provider === 'local') state.summariesDeferred = false;
      return { success: true, model: name };
    },
    // The chosen model, as set-model left it, and the provider, as
    // set-ai-provider left it, so Settings > AI takes the same branch as with
    // the backend (no memory badges or "Set up notes later" off local). The
    // catalog stays the local one in DEFAULTS: a remote server's models are
    // not mocked.
    'get-current-model': async () => ({ success: true, model: state.model }),
    'list-models': async () => {
      const listed = { ...DEFAULTS['list-models'], current_model: state.model, provider: state.provider };
      const unused = state.unusedNvfp4 && listed.supported_models[state.unusedNvfp4];
      if (!unused) return listed;
      return {
        ...listed,
        supported_models: {
          ...listed.supported_models,
          [state.unusedNvfp4]: { ...unused, gguf_installed: Boolean(unused.installed), unused_mlx_tag: state.unusedNvfp4.replace(/-it-qat$/, '-nvfp4'), unused_mlx_size: '9.5GB' },
        },
      };
    },
    // The tags Settings pulled and deleted, for the spec to read.
    'pull-model': async (_event, name) => {
      (global.__mockPulledModels ||= []).push(name);
      return { success: true };
    },
    'delete-model': async (_event, name) => {
      (global.__mockDeletedModels ||= []).push(name);
      if (state.unusedNvfp4 && name === state.unusedNvfp4.replace(/-it-qat$/, '-nvfp4')) state.unusedNvfp4 = '';
      return { success: true };
    },

    // Caller recognition row: macOS-shaped and stateful like the toggle above.
    // set answers with the whole settings shape, as main does, since the
    // renderer caches that answer as the row's data. No iMCP under mock IPC,
    // so switched on it reads as not installed.
    'get-caller-id': async () => callerIdSettings(state),
    'set-caller-id': async (_event, enabled) => {
      state.callerIdEnabled = enabled === true;
      return callerIdSettings(state);
    },

    'get-obsidian-sync': async () => ({ success: true, obsidian_sync_enabled: state.obsidianEnabled }),
    'set-obsidian-sync': async (_event, enabled) => {
      state.obsidianEnabled = !!enabled;
      return { success: true, obsidian_sync_enabled: state.obsidianEnabled };
    },
    'get-obsidian-vault-path': async () => ({ success: true, obsidian_vault_path: state.obsidianVaultPath }),
    'set-obsidian-vault-path': async (_event, vaultPath) => {
      state.obsidianVaultPath = vaultPath;
      return { success: true, obsidian_vault_path: vaultPath };
    },
    'get-obsidian-conflicts': async () => ({ success: true, conflicts: {} }),
    'get-obsidian-note-state': async () => ({ success: true, state: null }),
    // Keep the seeded error even after disable/clear to exercise the renderer's
    // guard against stale query data, before its next polling refetch.
    'get-obsidian-failures': async () => ({
      success: true,
      failures: process.env.STENOAI_E2E_OBSIDIAN_VAULT
        ? [{ code: 'EACCES', at: '2026-11-15T10:00:00.000Z' }] : [],
    }),

    // Seed meetings for the specs that need them, gated per env so the
    // org/shared-notes specs keep an empty Home. STENOAI_E2E_SEED_MEETING (one
    // known meeting) drives the transcript-export T1; STENOAI_E2E_SEED_MEETINGS
    // (the recency-sorted trio) drives the command-palette T1. This handler
    // lives in MOCKS, which shadows DEFAULTS, so it is the single source for the
    // channel.
    'list-meetings': async () => {
      if (DEMO) return { success: true, meetings: DEMO_MEETINGS.map(applyOverlay) };
      if (process.env.STENOAI_E2E_MEETING_TRANSFER === '1') {
        return { success: true, meetings: [TRANSFER_MEETING] };
      }
      if (process.env.STENOAI_E2E_SEED_AUDIO_MEETINGS === '1') {
        return { success: true, meetings: AUDIO_SEED_MEETINGS };
      }
      if (process.env.STENOAI_E2E_SEED_PENDING_NOTE === '1') {
        return { success: true, meetings: [PENDING_MEETING] };
      }
      if (process.env.STENOAI_E2E_SEED_UNTRANSCRIBED_NOTE === '1') {
        return { success: true, meetings: [UNTRANSCRIBED_MEETING] };
      }
      if (process.env.STENOAI_E2E_SEED_GAPS_NOTE === '1') {
        return { success: true, meetings: [GAPS_MEETING] };
      }
      if (process.env.STENOAI_E2E_SEED_STALE_NOTE === '1') {
        return { success: true, meetings: [STALE_MEETING] };
      }
      if (process.env.STENOAI_E2E_SEED_PROCESSING_NOTE === '1') {
        return { success: true, meetings: [PROCESSING_MEETING] };
      }
      if (process.env.STENOAI_E2E_SEED_REFINING_NOTE === '1') {
        return { success: true, meetings: [REFINING_MEETING] };
      }
      if (seedSpeakers) {
        return { success: true, meetings: [seededSpeakerMeeting()] };
      }
      if (process.env.STENOAI_E2E_SEED_MEETING === '1') {
        return { success: true, meetings: [seededMeeting()] };
      }
      return { success: true, meetings: SEEDED_MEETINGS };
    },

    // Mirror the real handler just enough for the copy-notes-report T1: persist
    // the switch so the refetch that follows the mutation doesn't reset the
    // pill. 'standard' clears it, like src/reports.py set_active.
    // Inline report editing. Runs the real pure transform (report-body.js), so
    // a T1 sees the same accept/refuse decisions main makes; every call is
    // recorded on global.__stenoaiE2eUpdateReportCalls like update-meeting.
    'update-report': async (_event, summaryFile, reportId, frontmatter, body) => {
      global.__stenoaiE2eUpdateReportCalls.push({ summaryFile, reportId, frontmatter, body });
      const { updateReportInSidecar } = require('./report-body');
      const reports = [SEED_REPORT, SEED_FRONTMATTER_REPORT].map(withReportEdits);
      const result = updateReportInSidecar({ reports }, reportId, frontmatter, body);
      if (!result.ok) return { success: false, error: result.error };
      seedReportContent[reportId] = result.content;
      return { success: true, content: result.content };
    },

    'set-active-report': async (_event, _summaryFile, reportId) => {
      seedActiveReport = !reportId || reportId === 'standard' ? null : reportId;
      return { success: true };
    },

    // Mirrors main.js's set-record-hotkey shape (enabled + live registered
    // flag). Stateless under mock IPC — the real registration is asserted by
    // the T2 spec; here it just keeps the toggle mutation from erroring.
    'set-record-hotkey': async (_event, enabled) => {
      mockRecordHotkey = { ...mockRecordHotkey, enabled: !!enabled, registered: !!enabled };
      return { success: true, ...mockRecordHotkey };
    },
    // STENOAI_E2E_MOCK_HOTKEY_IN_USE names an accelerator another app "owns",
    // so the Settings warning can be exercised without a real conflict.
    'set-record-hotkey-accelerator': async (_event, accel) => {
      if (accel && accel === process.env.STENOAI_E2E_MOCK_HOTKEY_IN_USE) {
        return { success: false, error_code: 'in-use', error: 'That shortcut is already in use by another app.', ...mockRecordHotkey };
      }
      mockRecordHotkey = {
        ...mockRecordHotkey,
        customAccelerator: accel || null,
        accelerator: accel || mockRecordHotkey.defaultAccelerator,
      };
      return { success: true, ...mockRecordHotkey };
    },

    // The detail route loads via get-meeting (the lazy per-meeting fetch), not
    // by filtering list-meetings — answer it with the same seeded meeting so the
    // transcript-export detail route resolves and renders the transcript actions.
    'get-meeting': async (_event, summaryFile) => {
      if (DEMO) {
        const demo = DEMO_MEETINGS.find((x) => x.session_info.summary_file === summaryFile);
        return demo ? { success: true, meeting: applyOverlay(demo) } : { success: false, error: 'meeting not found' };
      }
      if (
        process.env.STENOAI_E2E_MEETING_TRANSFER === '1' &&
        summaryFile === TRANSFER_MEETING.session_info.summary_file
      ) {
        return { success: true, meeting: applyOverlay(TRANSFER_MEETING) };
      }
      if (process.env.STENOAI_E2E_SEED_PENDING_NOTE === '1') {
        return { success: true, meeting: applyOverlay(PENDING_MEETING) };
      }
      if (process.env.STENOAI_E2E_SEED_UNTRANSCRIBED_NOTE === '1') {
        return { success: true, meeting: applyOverlay(UNTRANSCRIBED_MEETING) };
      }
      if (process.env.STENOAI_E2E_SEED_GAPS_NOTE === '1') {
        return { success: true, meeting: applyOverlay(GAPS_MEETING) };
      }
      if (process.env.STENOAI_E2E_SEED_STALE_NOTE === '1') {
        return { success: true, meeting: applyOverlay(STALE_MEETING) };
      }
      if (process.env.STENOAI_E2E_SEED_PROCESSING_NOTE === '1') {
        return { success: true, meeting: applyOverlay(PROCESSING_MEETING) };
      }
      if (process.env.STENOAI_E2E_SEED_REFINING_NOTE === '1') {
        return { success: true, meeting: applyOverlay(REFINING_MEETING) };
      }
      if (seedSpeakers) {
        return { success: true, meeting: seededSpeakerMeeting() };
      }
      if (process.env.STENOAI_E2E_SEED_MEETING === '1') {
        // seededMeeting() carries main's optional template-report; applyOverlay
        // layers my user_notes edits on top (My notes tab round-trip).
        return { success: true, meeting: applyOverlay(seededMeeting()) };
      }
      const m = SEEDED_MEETINGS.find(
        (x) => x.session_info && x.session_info.summary_file === summaryFile,
      );
      return m
        ? { success: true, meeting: applyOverlay(m) }
        : { success: false, error: 'meeting not found' };
    },

    'meeting-transfer-ready': async () => ({ success: true }),
    'import-meeting-package': async (event) => {
      if (process.env.STENOAI_E2E_MEETING_TRANSFER !== '1') {
        return { success: true, cancelled: true };
      }
      const payload = {
        summaryFile: TRANSFER_MEETING.session_info.summary_file,
        duplicate: false,
      };
      event.sender.send('meeting-transfer-imported', payload);
      return { success: true, ...payload };
    },
    'export-meeting-package': async () => ({ success: true, cancelled: false }),

    // Soft-delete (#234). The permissive unknown-channel default would answer
    // `{success:true}` with no `id`, and useDeleteMeeting skips the Undo toast
    // without one — so the delete-UX T1 needs the real response shape here.
    // State is per-launch: the id counter and store let undo/commit key off it
    // the way main's pendingDelete map does.
    'delete-meeting': async (_event, meeting) => {
      const id = `e2e-delete-${++pendingDeleteSeq}`;
      pendingDeletes[id] = meeting;
      // Long enough that the window can't expire mid-assertion; the spec drives
      // undo/dismiss explicitly rather than waiting this out.
      return { success: true, id, deadline: Date.now() + 60_000 };
    },
    'undo-delete-meeting': async (_event, id) => {
      const meeting = pendingDeletes[id];
      if (!meeting) return { success: false, error: 'no pending delete' };
      delete pendingDeletes[id];
      return { success: true, meeting };
    },
    'commit-delete-meeting': async (_event, id) => {
      delete pendingDeletes[id];
      return { success: true };
    },
    // Nothing survives a mock launch, so there is never a window to restore —
    // but answer with the real shape (`pending: []`) rather than letting the
    // permissive default hand the toast an undefined array to map over.
    'list-pending-deletes': async () => ({ success: true, pending: [] }),

    // My notes autosave AND the note editor (D9) share this one handler, like
    // the real update-meeting IPC. `user_notes` overlays the My notes tab; the
    // four structural note fields overlay the Standard note AND accumulate
    // into `edited_fields`, mirroring app/note-snapshot.js's markEdited so the
    // regenerate guard (which reads meeting.edited_fields) sees the same shape
    // under mock IPC that it would from the real sidecar.
    'update-meeting': async (_event, summaryFile, patch) => {
      global.__stenoaiE2eUpdateMeetingCalls.push({ summaryFile, patch });
      // Hold an actual note write until the T1 releases it. Metadata writes
      // remain immediate; only the explicit test seam enables this.
      if (process.env.STENOAI_E2E_DEFER_NOTE_SAVE === '1' && patch &&
          ['summary', 'key_points', 'action_items', 'discussion_areas', 'user_notes'].some((key) => patch[key] !== undefined)) {
        const success = await new Promise((resolve) => {
          global.__stenoaiE2eReleaseNoteSave = resolve;
        });
        delete global.__stenoaiE2eReleaseNoteSave;
        if (!success) return { success: false, error: 'Synthetic note save failure' };
      }
      if (patch && typeof patch.user_notes === 'string') {
        meetingOverlay[summaryFile] = {
          ...(meetingOverlay[summaryFile] || {}),
          user_notes: patch.user_notes,
        };
      }
      const changed = [];
      for (const key of ['summary', 'key_points', 'action_items', 'discussion_areas']) {
        if (patch && patch[key] !== undefined) {
          meetingOverlay[summaryFile] = {
            ...(meetingOverlay[summaryFile] || {}),
            [key]: patch[key],
          };
          changed.push(key);
        }
      }
      if (changed.length) {
        const existing = meetingOverlay[summaryFile]?.edited_fields || [];
        meetingOverlay[summaryFile] = {
          ...(meetingOverlay[summaryFile] || {}),
          edited_fields: [...new Set([...existing, ...changed])],
        };
      }
      // STENOAI_E2E_NOTE_SAVE_DELAY_MS makes the write as slow as a storage
      // folder that takes its time; STENOAI_E2E_NOTE_SAVE_LOG then gets one
      // JSON line per write that finished, which a spec can still read after
      // the app has quit (note-save-on-quit.t1).
      const delayMs = Number(process.env.STENOAI_E2E_NOTE_SAVE_DELAY_MS) || 0;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (process.env.STENOAI_E2E_NOTE_SAVE_LOG) {
        fs.appendFileSync(
          process.env.STENOAI_E2E_NOTE_SAVE_LOG,
          JSON.stringify({ summaryFile, patch }) + '\n',
          'utf-8',
        );
      }
      return { success: true, message: 'ok', edited_fields: changed };
    },

    // Mirror the real export-transcript handler's seam: with STENOAI_E2E_EXPORT_PATH
    // set, write the renderer-built bundle there so a T1 spec can read back exactly
    // what the Save action passed (the real handler is never installed under mock
    // IPC). Without the seam there's no dialog here, so report a cancel.
    'export-transcript': async (_event, _defaultFilename, content) => {
      if (typeof content !== 'string' || content.length === 0) {
        return { success: false, error: 'No transcript content to export.' };
      }
      const seamPath = process.env.STENOAI_E2E_EXPORT_PATH;
      if (!seamPath) return { success: false, error: EXPORT_CANCELED };
      fs.writeFileSync(seamPath, content, 'utf-8');
      return { success: true, path: seamPath };
    },

    // Notification handlers — the real ones return { success, shown } after the
    // notifications_enabled gate; the mock has no OS toast, so it just reports
    // "shown" so a T1 that drives the transcript-ready branch (#bug2/#bug3) sees
    // a realistic shape instead of the permissive fallback. (The gate itself is
    // covered by the T2 spec against the real handler.)
    'show-transcript-ready-notification': async () => ({ success: true, shown: true }),

    // Mirror the real export-note-pdf handler's seam. The mock has no Chromium
    // to rasterise HTML, so instead of a PDF it writes the renderer-built HTML
    // verbatim to STENOAI_E2E_EXPORT_PATH — that lets a T1 spec assert the exact
    // document the renderer produced (the HTML→PDF render is covered by the T2
    // spec against the real handler). Without the seam there's no dialog here,
    // so report a cancel.
    'export-note-pdf': async (_event, _defaultFilename, html) => {
      if (typeof html !== 'string' || html.length === 0) {
        return { success: false, error: 'No notes content to export.' };
      }
      const seamPath = process.env.STENOAI_E2E_EXPORT_PATH;
      if (!seamPath) return { success: false, error: EXPORT_CANCELED };
      fs.writeFileSync(seamPath, html, 'utf-8');
      return { success: true, path: seamPath };
    },

    // Mirror the real save-diagnostics handler's seam: with
    // STENOAI_E2E_DIAGNOSTICS_PATH set, write the renderer-built (redacted)
    // bundle there so a T1 spec can read back exactly what Save passed. Without
    // the seam there's no dialog here, so report a cancel.
    'save-diagnostics': async (_event, _defaultFilename, content) => {
      if (typeof content !== 'string' || content.length === 0) {
        return { success: false, error: 'No diagnostics content to save.' };
      }
      const seamPath = process.env.STENOAI_E2E_DIAGNOSTICS_PATH;
      if (!seamPath) return { success: false, error: EXPORT_CANCELED };
      fs.writeFileSync(seamPath, content, 'utf-8');
      return { success: true, path: seamPath };
    },

    // Share capability. Injectable precisely because the real answer is a
    // platform fact: gating the renderer on this instead of navigator.platform
    // is what lets a T1 spec exercise BOTH branches on any OS, including the
    // absent branch that keeps Windows away from a ShareMenu it does not have.
    'share-capability': async () => process.env.STENOAI_E2E_SHARE_CAPABLE === '1',

    // Mirror the real share-note-file handler far enough to observe the call.
    // Appends one JSON line per call to STENOAI_E2E_SHARE_LOG so a spec can
    // count calls (the pending guard) and read back what was passed. No file is
    // materialised and no sheet is popped: that is the real handler's job and
    // the T2 spec's assertion. STENOAI_E2E_SHARE_DELAY_MS holds the call open so
    // the "Preparing…" state is observable without racing the clock.
    //
    // STENOAI_E2E_SHARE_PAYLOAD_PATH writes the payload VERBATIM, the same seam
    // STENOAI_E2E_EXPORT_PATH gives the save path. The log's 200-char head is
    // enough to tell a PDF from markdown, but a branded PDF's first 200 chars
    // are doctype and font CSS — the note itself is thousands of characters in,
    // so asserting WHICH note was shared needs the whole payload.
    'share-system-locale': async () => process.env.STENOAI_E2E_SYSTEM_LOCALE || 'en-US',

    'share-note-file': async (_event, kind, defaultFilename, payload, anchor, fallbackText) => {
      const logPath = process.env.STENOAI_E2E_SHARE_LOG;
      if (logPath) {
        fs.appendFileSync(
          logPath,
          JSON.stringify({
            kind,
            defaultFilename,
            anchor,
            payloadLength: typeof payload === 'string' ? payload.length : null,
            payloadHead: typeof payload === 'string' ? payload.slice(0, 200) : null,
            fallbackText: typeof fallbackText === 'string' ? fallbackText.slice(0, 200) : null,
          }) + '\n',
          'utf-8',
        );
      }
      const payloadPath = process.env.STENOAI_E2E_SHARE_PAYLOAD_PATH;
      if (payloadPath && typeof payload === 'string') {
        fs.writeFileSync(payloadPath, payload, 'utf-8');
      }
      const delay = Number(process.env.STENOAI_E2E_SHARE_DELAY_MS || 0);
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      // STENOAI_E2E_SHARE_FALLBACK=1: answer as the real handler does when the
      // PDF render failed and the fallback text was shared instead.
      if (kind === 'pdf' && process.env.STENOAI_E2E_SHARE_FALLBACK === '1' && typeof fallbackText === 'string') {
        return { success: true, fallback: 'text' };
      }
      return { success: true };
    },

    'org-status': async () => {
      if (!state.orgSession) {
        return { signedIn: false, everSignedIn: state.everSignedIn };
      }
      const s = state.orgSession;
      return {
        signedIn: true,
        everSignedIn: true,
        exp: s.exp,
        adapterUrl: s.adapterUrl,
        email: s.email,
        name: s.name,
        orgId: s.orgId,
      };
    },

    // Accept the same { adapterUrl, email, password } envelope the renderer
    // sends. No network — synthesise a session and lock the provider, the way
    // a successful real login + autoSwitchToAdapterOnSignIn would.
    'org-login': async (_event, payload) => {
      const { adapterUrl, email, password } = payload || {};
      if (!adapterUrl) return { success: false, error: 'adapter URL is required' };
      if (!email || !password) {
        return { success: false, error: 'email and password are required' };
      }
      state.orgSession = {
        adapterUrl,
        email,
        name: email.includes('@') ? email.split('@')[0] : 'Org User',
        orgId: 'org-e2e',
        exp: Math.floor(Date.now() / 1000) + 3600,
      };
      state.everSignedIn = true;
      state.provider = 'adapter';
      return {
        success: true,
        signedIn: true,
        adapterUrl,
        email,
        name: state.orgSession.name,
        orgId: state.orgSession.orgId,
      };
    },

    'org-logout': async () => {
      state.orgSession = null;
      state.provider = 'local';
      return { success: true };
    },

    // Onboarding permission gate. The real handlers ask macOS; under mock IPC we
    // grant so the setup-progress spec can run past the first step. Harmless for
    // other specs, none of which invoke these channels.
    'check-microphone-permission': async () => ({ success: true, status: 'granted' }),
    'request-microphone-permission': async () => ({ success: true, granted: true }),

    // Onboarding model downloads. With STENOAI_E2E_SETUP_PROGRESS=1 the handler
    // emits the same renderer progress events the real handlers do, then holds
    // the step in its 'running' state (the promise never resolves) so the
    // download-progress spec can observe the bar. The app is torn down at test
    // end. Without the flag they resolve success, matching the permissive
    // default so nothing else changes.
    'create-folder': async () => {
      if (process.env.STENOAI_E2E_FOLDER_CREATE_PENDING !== '1') return { success: true };
      const state = global.__folderCreateTest ||= { calls: 0, finish: null };
      state.calls++;
      return new Promise(resolve => { state.finish = resolve; });
    },
    'pull-parakeet-model': async (event, model) => {
      if (process.env.STENOAI_E2E_SETUP_PROGRESS !== '1') return { success: true };
      event.sender.send('parakeet-pull-progress', {
        model, stage: 'downloading', completed_files: 1, total_files: 2, file_bytes: 120000000,
      });
      return new Promise(() => {});
    },
    'setup-parakeet': async (event) => {
      if (setupSpeech.failParakeet) return { success: false, error: 'mock download rejected' };
      if (process.env.STENOAI_E2E_SETUP_PROGRESS === '1') {
        const wc = event && event.sender;
        if (wc && !wc.isDestroyed()) {
          // First event may arrive before any file/byte measurement.
          wc.send('parakeet-pull-progress', { stage: 'downloading' });
        }
        return new Promise(() => {});
      }
      state.parakeetInstalled = true;
      return { success: true, message: 'Parakeet model ready' };
    },
    // Speaker models, per engine (state.speakerModelsMissing). Like the real
    // CLI, no engine argument means the saved engine.
    // STENOAI_E2E_SPEAKER_MODEL_FAILURE: the status check and the download
    // both fail. STENOAI_E2E_SPEAKER_MODELS_MISSING: every engine starts
    // missing, and a download emits a progress event then waits until the
    // spec resolves it through global.__speakerModels.finish() (calls counts
    // downloads, so a spec can assert that onboarding did not start one).
    'speaker-model-status': async (_event, engine) => {
      if (process.env.STENOAI_E2E_SPEAKER_MODEL_FAILURE === '1') {
        return { success: false, ready: false, error: 'synthetic model status failure' };
      }
      const missing = state.speakerModelsMissing.has(engine || state.diarizationEngine);
      return {
        success: true,
        ready: !missing,
        cache_directory: '/tmp/e2e/models/speaker-diarization',
        required_models: missing ? ['model'] : [],
        missing_models: missing ? ['model'] : [],
      };
    },
    'setup-speaker-models': async (event, engine) => {
      const downloads = global.__speakerModels ||= { calls: 0, finish: null, inFlight: new Map() };
      downloads.calls++;
      if (process.env.STENOAI_E2E_SPEAKER_MODEL_FAILURE === '1') {
        return { success: false, ready: false, error: 'synthetic model setup failure' };
      }
      const target = engine || state.diarizationEngine;
      const ready = {
        success: true,
        ready: true,
        cache_directory: '/tmp/e2e/models/speaker-diarization',
        required_models: [],
        missing_models: [],
      };
      if (!state.speakerModelsMissing.has(target)) return ready;
      const wc = event && event.sender;
      if (wc && !wc.isDestroyed()) wc.send('speaker-models-progress', { percent: 37, phase: 'downloading' });
      // Like main.js, concurrent callers for one engine share its download.
      if (!downloads.inFlight.has(target)) {
        downloads.inFlight.set(target, new Promise((resolve) => {
          downloads.finish = () => {
            state.speakerModelsMissing.delete(target);
            downloads.inFlight.delete(target);
            resolve(ready);
          };
        }));
      }
      return downloads.inFlight.get(target);
    },
    'setup-ollama-and-model': async (event) => {
      if (process.env.STENOAI_E2E_SETUP_PROGRESS === '1') {
        const wc = event && event.sender;
        if (wc && !wc.isDestroyed()) {
          // Two records: the phase change (manifest -> blob) and a byte-progress
          // line, mirroring the real { status, pct, completed, total } payload.
          wc.send('setup-ollama-progress', { status: 'pulling manifest', pct: 0, completed: 0, total: 0 });
          wc.send('setup-ollama-progress', {
            status: 'pulling sha256:abcd',
            pct: 42,
            completed: 42,
            total: 100,
          });
        }
        return new Promise(() => {});
      }
      // It chooses the model, as the real one does, which ends "Set up notes later".
      if (state.provider === 'local') state.summariesDeferred = false;
      return { success: true, message: 'Ollama and AI model ready' };
    },

    'list-person-profiles': async () => ({ success: true, person_profiles: speakerState.personProfiles }),

    'suggest-speakers': async (_event, meetingStem) => {
      const channels = speakerSuggestionsForResponse();
      return {
        success: true,
        schema_version: 1,
        diarization_run_id: speakerDiarizationRunId,
        meeting_id: meetingStem,
        recording_available: seedSpeakers,
        // Same conservative derivation as the backend: voices can leak across
        // mic/system channels, so use the largest channel, not their sum.
        minimum_speaker_count: minimumSpeakerCount(channels),
        channels,
      };
    },

    // Marks/clears "this cluster holds more than one person". Mirrors the
    // real CLI's effect on a later suggest-speakers refetch, which is what
    // the panel actually re-renders from: a marked cluster loses its
    // suggestion AND its candidates, so the T1 spec sees the same row shape
    // a real backend would produce rather than just a flag flipping.
    'mark-speaker-cluster': async (_event, params) => {
      const { channel, diarizationSpeakerId, containsMultipleSpeakers } = params || {};
      const cluster = (speakerState.suggestions[channel] || {})[diarizationSpeakerId];
      if (!cluster) {
        return { success: false, error: `No cluster ${diarizationSpeakerId} in ${channel}` };
      }
      cluster.contains_multiple_speakers = Boolean(containsMultipleSpeakers);
      const clearedFrom = [];
      if (cluster.contains_multiple_speakers) {
        // Only on the FIRST mark. Marking an already-marked cluster would
        // otherwise snapshot the already-cleared state over the real one,
        // and the undo would restore nothing.
        cluster.prevSuggestion = cluster.prevSuggestion ?? {
          status: cluster.status,
          suggested_person_id: cluster.suggested_person_id,
          suggested_name: cluster.suggested_name,
          candidates: cluster.candidates,
          confirmed_by_user: cluster.confirmed_by_user,
          confirmed_person_id: cluster.confirmed_person_id,
        };
        cluster.status = 'none';
        cluster.suggested_person_id = null;
        cluster.suggested_name = null;
        cluster.candidates = [];
        // The real CLI also WITHDRAWS a confirmation already made on this
        // cluster -- someone typically confirms first and only later, on a
        // second excerpt, hears the second voice. Leaving it would keep a
        // blended embedding enrolled as that person.
        if (cluster.confirmed_by_user) {
          clearedFrom.push(cluster.confirmed_by_user);
          cluster.confirmed_by_user = null;
          cluster.confirmed_person_id = null;
        }
        // "A human kept this generic" is superseded by "a human says it is
        // several people" -- same transition the real CLI performs.
        cluster.review_state = null;
      } else if (cluster.prevSuggestion) {
        Object.assign(cluster, cluster.prevSuggestion);
        delete cluster.prevSuggestion;
      }
      return {
        success: true,
        resolved_diarization_speaker_id: diarizationSpeakerId,
        contains_multiple_speakers: cluster.contains_multiple_speakers,
        cleared_confirmation_from: clearedFrom,
        minimum_speaker_count: minimumSpeakerCount(speakerSuggestionsForResponse()),
      };
    },

    // Mutates the same speakerState the suggestions echo is built from, so
    // a spec sees the marking the way the real backend delivers it: written
    // to the sidecar, read back on the next suggest-speakers. The real CLI
    // also clears it on a confirm and on a mixed marking (both are stronger
    // statements about the same cluster); those transitions live in the two
    // handlers above so the mock cannot drift from that contract.
    'set-cluster-review-state': async (_event, params) => {
      if (process.env.STENOAI_E2E_SET_REVIEW_FAIL === '1') {
        return { success: false, error: 'simulated private backend detail' };
      }
      const { channel, diarizationSpeakerId, generic } = params || {};
      const cluster = (speakerState.suggestions[channel] || {})[diarizationSpeakerId];
      if (!cluster) {
        return { success: false, error: `No cluster ${diarizationSpeakerId} in ${channel}` };
      }
      cluster.review_state = generic ? 'generic' : null;
      return {
        success: true,
        resolved_diarization_speaker_id: diarizationSpeakerId,
        fragment_ids: [diarizationSpeakerId],
        review_state: cluster.review_state,
      };
    },

    'speaker-naming-status': async (_event, meetingStem) => {
      const clusters = Object.values(speakerState.suggestions).flatMap((c) => Object.values(c));
      const countable = clusters.filter((c) => !c.contains_multiple_speakers);
      return {
        success: true,
        meeting_id: meetingStem,
        has_sidecar: seedSpeakers,
        total_clusters: countable.length,
        named_clusters: countable.filter((c) => c.confirmed_by_user).length,
        unnamed_clusters: countable.filter((c) => !c.confirmed_by_user).length,
      };
    },

    // Deterministic fake clip -- no real ffmpeg/audio decode in T1. Always
    // "succeeds" when speaker suggestions are seeded, mirroring
    // recording_available: true above.
    // `segmentIndex` (which excerpt to play) is accepted and ignored: T1 has
    // no real audio to slice, so which moment comes back is not something
    // this tier can be honest about. That the index selects the right
    // segment is proven where the selection actually happens -- see
    // tests/test_speaker_multi_marking.py's sample_segments/segment_index
    // cases and the T2 samples-ordering spec.
    'get-speaker-sample-audio': async (_event, _meetingStem, _channel, _diarizationSpeakerId, _segmentIndex) => {
      if (!seedSpeakers) return { success: false, error: 'no source audio available' };
      if (process.env.STENOAI_E2E_SPEAKER_SAMPLE_FAIL === '1') {
        return { success: false, error: 'simulated private backend detail' };
      }
      // A real (if silent/empty) minimal 16-bit mono WAV -- so the renderer's
      // blob: URL construction + <audio> playback path is exercised with
      // valid audio data, not just a placeholder string.
      return { success: true, audio_base64: MINIMAL_WAV_BASE64 };
    },

    'get-person-sample-audio': async (_event, personId) => {
      const profile = speakerState.personProfiles.find((person) => person.person_id === personId);
      if (!profile?.sample_available) {
        return { success: false, error: 'voice sample unavailable' };
      }
      if (process.env.STENOAI_E2E_PERSON_SAMPLE_FAIL === '1') {
        return { success: false, error: 'simulated private backend detail' };
      }
      return { success: true, audio_base64: MINIMAL_WAV_BASE64 };
    },

    // Accepts either --person-id (Change) or --new-person (New person) mode,
    // mirroring the real CLI's exactly-one-of contract. Mutates
    // speakerState so a subsequent suggest-speakers refetch (the panel's
    // real post-confirm behaviour) reflects the confirmation.
    'confirm-speaker': async (_event, params) => {
      // Test-only seam: STENOAI_E2E_CONFIRM_SPEAKER_DELAY_MS holds this
      // mutation pending for a bit so a spec can assert on the panel's
      // in-flight disabled state (e.g. that a SECOND row's buttons are also
      // disabled while a FIRST row's confirm is still resolving -- a real
      // gap found in production: overlapping confirm-speaker calls both
      // rewrite the same saved transcript, so any two must never run
      // concurrently). No effect when unset.
      const delayMs = Number(process.env.STENOAI_E2E_CONFIRM_SPEAKER_DELAY_MS || 0);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (process.env.STENOAI_E2E_CONFIRM_SPEAKER_FAIL === '1') {
        return { success: false, error: 'simulated private backend detail' };
      }
      const { meetingStem, channel, diarizationSpeakerId, personId, newPersonName } = params || {};
      if (process.env.STENOAI_E2E_STALE_SPEAKER_RUN === '1') {
        const staleCluster = (speakerState.suggestions[channel] || {})[diarizationSpeakerId];
        if (staleCluster) staleCluster.sample_text = 'refreshed after new analysis';
        speakerDiarizationRunId = 'e2e-speaker-run-2';
        return {
          success: false,
          error: 'This speaker analysis changed. Reload the meeting before making changes.',
          error_code: 'stale_diarization_run',
        };
      }
      if (!meetingStem || !channel || !diarizationSpeakerId) {
        return { success: false, error: 'missing required fields' };
      }
      if (Boolean(personId) === Boolean(newPersonName)) {
        return { success: false, error: 'Specify exactly one of personId or newPersonName' };
      }
      let person = personId
        ? speakerState.personProfiles.find((p) => p.person_id === personId)
        : null;
      if (newPersonName) {
        if (personNameTaken(newPersonName)) {
          return { success: false, error: `A person named '${newPersonName.trim()}' already exists` };
        }
        person = {
          person_id: `p-${newPersonName.toLowerCase().replace(/\s+/g, '-')}`,
          display_name: newPersonName,
          prototype_counts: {}, hard_negative_counts: {}, sample_available: false, updated_at: Date.now(),
        };
        speakerState.personProfiles.push(person);
      }
      if (!person) return { success: false, error: `No person profile with id ${personId}` };

      // Preserve the cluster's identification anchors (duration/segment
      // count/first_timestamp never change just because a name was
      // confirmed) -- only the suggestion fields are overwritten.
      const channelSuggestions = speakerState.suggestions[channel] || (speakerState.suggestions[channel] = {});
      const previous = channelSuggestions[diarizationSpeakerId] || {
        speech_duration_seconds: 0, segment_count: 0, first_timestamp: null,
        sample_text: null, is_likely_artifact: false, confirmed_by_user: null,
        confirmed_person_id: null,
      };
      channelSuggestions[diarizationSpeakerId] = {
        ...previous,
        status: 'confirmed', suggested_person_id: person.person_id, suggested_name: person.display_name,
        merged_from: [],
        candidates: [{ person_id: person.person_id, display_name: person.display_name, distance: 0, hard_negative_conflict: false, negative_distance: null }],
        reasons: [],
        // Real persisted evidence now exists for this cluster -- mirrors the
        // real backend's confirmed_by_user derivation (a matching
        // SpeakerPrototype), so it survives a simulated navigate-away-and-back
        // (a fresh suggest-speakers refetch) even after this panel unmounts.
        confirmed_by_user: person.display_name,
        // The id travels with the name: the panel decides which people
        // already hold a cluster of this meeting by id, never by display
        // name (a rename can leave two profiles reading alike).
        confirmed_person_id: person.person_id,
        // Naming the row supersedes "a human kept this generic" -- the real
        // CLI clears it across the whole fragment set on every confirm.
        review_state: null,
      };

      return {
        success: true,
        person_id: person.person_id,
        display_name: person.display_name,
        prototype_id: `proto-${diarizationSpeakerId}`,
        resolved_diarization_speaker_id: diarizationSpeakerId,
        merged_from: [],
        hard_negatives_added_against: [],
        reassigned_from: [],
        relabeled_lines: 0,
      };
    },

    'create-person-profile': async (_event, displayName) => {
      if (personNameTaken(displayName)) {
        return { success: false, error: `A person named '${displayName.trim()}' already exists` };
      }
      const person = {
        person_id: `p-${displayName.toLowerCase().replace(/\s+/g, '-')}`,
        display_name: displayName,
        prototype_counts: {}, hard_negative_counts: {}, sample_available: false, updated_at: Date.now(),
      };
      speakerState.personProfiles.push(person);
      return { success: true, person_id: person.person_id, display_name: person.display_name };
    },

    'rename-person-profile': async (_event, id, displayName) => {
      const person = speakerState.personProfiles.find((p) => p.person_id === id);
      if (!person) return { success: false };
      if (personNameTaken(displayName, id)) {
        return { success: false, error: `A person named '${displayName.trim()}' already exists` };
      }
      person.display_name = displayName;
      return { success: true };
    },

    // Mirrors the real backend: suggest-speakers recomputes candidates/
    // confirmed_by_user from person_profiles on every call, so a deleted
    // person's references disappear from any cluster that pointed at them.
    'delete-person-profile': async (_event, id) => {
      const delayMs = Number(process.env.STENOAI_E2E_DELETE_PERSON_DELAY_MS || 0);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (process.env.STENOAI_E2E_DELETE_PERSON_FAIL === '1') {
        return { success: false, error: 'simulated delete failure' };
      }
      const before = speakerState.personProfiles.length;
      speakerState.personProfiles = speakerState.personProfiles.filter((p) => p.person_id !== id);
      const deleted = speakerState.personProfiles.length < before;
      if (deleted) {
        for (const channelSuggestions of Object.values(speakerState.suggestions)) {
          for (const suggestion of Object.values(channelSuggestions)) {
            if (suggestion.suggested_person_id === id) {
              suggestion.status = 'none';
              suggestion.suggested_person_id = null;
              suggestion.suggested_name = null;
              suggestion.confirmed_by_user = null;
              suggestion.confirmed_person_id = null;
              suggestion.candidates = suggestion.candidates.filter((c) => c.person_id !== id);
            }
          }
        }
      }
      return { success: deleted };
    },
  };

  // Static shapes for the channels that fire on first paint and would throw in
  // render if the shape is wrong (consumers that .map / .filter / for-of over
  // the result). Everything not listed here and not in MOCKS falls through to a
  // permissive { success: true } — enough to keep invoke() from rejecting.
  // Optional seeded notes for specs that exercise note lists / search
  // (e.g. the command-palette T1). Gated so other specs keep the empty list.
  const seedMeeting = (name, summaryFile, summary, processedAt) => ({
    session_info: { name, summary_file: summaryFile, processed_at: processedAt },
    summary,
    transcript: '',
  });
  // Inserted oldest-first on purpose: distinct processed_at timestamps let the
  // command-palette spec prove the recency sort actually reorders them (without
  // timestamps every row tied at epoch 0 and insertion order masked a missing sort).
  const SEEDED_MEETINGS =
    process.env.STENOAI_E2E_SEED_MEETINGS === '1'
      ? [
          seedMeeting('Standup notes', 'standup.json', 'No blockers today.', '2026-06-18T10:00:00Z'),
          seedMeeting('Marketing sync', 'marketing.json', 'Budget owner is now Sarah.', '2026-06-19T10:00:00Z'),
          seedMeeting('Q3 Budget review', 'q3-budget.json', 'We revised the budget numbers for Q3.', '2026-06-20T10:00:00Z'),
        ]
      : [];

  // Matches src/parakeet.py's platform dispatch: MLX on darwin, ONNX
  // elsewhere. Mock IDs should track that split so a T1 run on Windows/Linux
  // CI doesn't advertise a macOS-only model as installed/current.
  const PARAKEET_MODEL_ID =
    process.platform === 'darwin'
      ? 'mlx-community/parakeet-tdt-0.6b-v3'
      : 'istupakov/parakeet-tdt-0.6b-v3-onnx';

  // Mirrors main.js: a successful check that finds no update settles an earlier
  // FAILED check, and it does so in the state the About tab rehydrates from —
  // so the T1 spec asserts the contract (check clears it for good), not just a
  // local setState. Seeded by STENOAI_E2E_SEED_UPDATE_ERROR.
  let seededUpdateError =
    process.env.STENOAI_E2E_SEED_UPDATE_ERROR === '1'
      ? "Steno couldn't reach the update server. Check your connection — it will try again later."
      : null;

  // Only the FIRST get-update-status is delayed, so the About tab's mount-time
  // request is still in flight when the check that settles the error completes,
  // and its stale reply lands last. Delaying every call would let the check's
  // own re-read arrive after it and paper over the bug being guarded against.
  let slowUpdateStatusCallsLeft = process.env.STENOAI_E2E_SLOW_UPDATE_STATUS === '1' ? 1 : 0;

  const DEFAULTS = {
    // STENOAI_E2E_PINNED_MIC_ID seeds a pinned microphone (Settings >
    // Microphone) so a spec can drive useSystemAudioCapture's pinned-device
    // fallback. Unset, it is "system default", as the permissive default was.
    'get-microphone': () => ({
      success: true,
      device_id: process.env.STENOAI_E2E_PINNED_MIC_ID || null,
      label: null,
    }),
    'get-app-version': { success: true, version: process.env.STENOAI_E2E_APP_VERSION || '0.0.0-e2e', name: 'Steno' },
    // Read-only display poll for the About tab's "Check for Updates" button
    // (settings-about.t1). Fully hermetic — no real GitHub call under mock
    // IPC, so this is the only source of truth for that flow in T1.
    'check-for-updates': () => {
      // STENOAI_E2E_SEED_UPDATE_BLOCKED_OS=1 simulates an under-floor Mac: an
      // update exists on GitHub but this OS is below the 14.4 launch floor, so
      // osUpdateEligible is false and the About tab must explain that instead of
      // offering a broken install/download nudge (#432, settings-about.t1).
      if (process.env.STENOAI_E2E_SEED_UPDATE_BLOCKED_OS === '1') {
        return {
          success: true,
          updateAvailable: true,
          currentVersion: '0.0.0-e2e',
          latestVersion: '9.9.9',
          releaseUrl: 'https://github.com/stenolabs/stenoai/releases/latest',
          releaseName: 'Version 9.9.9',
          downloadUrl: null,
          osUpdateEligible: false,
        };
      }
      // Up to date, and that settles a previously failed check — main.js
      // clears the persisted error in exactly this branch, so the mock does
      // too and the spec can assert it stays gone across a remount.
      seededUpdateError = null;
      return {
        success: true,
        updateAvailable: false,
        currentVersion: '0.0.0-e2e',
        latestVersion: '0.0.0-e2e',
        releaseUrl: '',
        releaseName: '',
        downloadUrl: null,
        osUpdateEligible: true,
      };
    },
    // AboutTab's mount-time re-seed effect. Without an explicit stub, both
    // fields fall through to the permissive default (undefined, not null),
    // and `downloadPercent !== null` reads true for undefined — showing a
    // stray "Downloading update… undefined%" bar on first paint.
    // STENOAI_E2E_SEED_UPDATE_ERROR seeds a persisted failed background update
    // so the About tab's mount-time rehydration (settings-about.t1) can assert
    // the failure is restored on navigation, not just from the live one-shot
    // 'update-error' event.
    'get-update-status': async () => {
      // Answer with the state as of the REQUEST, not as of the reply. That is
      // what main.js does (it reads pendingUpdateError when the handler runs),
      // and it is what makes STENOAI_E2E_SLOW_UPDATE_STATUS a real race rather
      // than a sleep.
      const snapshot = seededUpdateError;
      if (slowUpdateStatusCallsLeft > 0) {
        slowUpdateStatusCallsLeft -= 1;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      return {
        success: true,
        downloadedVersion: null,
        downloadPercent: null,
        // main.js sends the About tab a finished sentence, not the raw
        // electron-updater text (update-error-copy.js), so the seed mirrors that
        // shape and the spec asserts what a user would actually read.
        downloadError: snapshot,
      };
    },
    // Fires on first paint once signed in (Sidebar + RouteView gate the
    // Shared notes feature on it). Default to feature-enabled to match the
    // adapter's default and keep the org-lock spec's UI unchanged. A spec can
    // drive the hidden path by launching with STENOAI_E2E_SHARED_NOTES=0.
    'org-get-policy': {
      success: true,
      policy: {
        auto_share_default: true,
        shared_notes_enabled: process.env.STENOAI_E2E_SHARED_NOTES !== '0',
      },
    },
    // Seeded only for specs that need folders (connect.t1); others stay empty.
    'list-folders': () => ({
      success: true,
      folders: DEMO ? DEMO_FOLDERS : process.env.STENOAI_E2E_SEED_FOLDERS === '1'
        ? [
          { id: 'f-sales', name: 'Sales', color: '#6366f1', icon: 'folder', order: 0 },
          { id: 'f-eng', name: 'Engineering', color: '#6366f1', icon: 'folder', order: 1 },
        ]
        : [],
    }),
    'get-calendar-events': { success: true, events: [] },
    // Without these, both new toggles fall through to the permissive
    // {success:true} default (no show_menu_bar_icon/premeeting_notifications_enabled
    // field), and GeneralTab's disabled={...data === undefined} leaves both
    // switches permanently disabled under mock IPC.
    'get-system-audio': { success: true, system_audio_enabled: true },
    'get-keep-running': { success: true, keep_running_enabled: false },
    'get-spellcheck': { success: true, spellcheck_enabled: false },
    'get-menu-bar-icon': { success: true, show_menu_bar_icon: true },
    'get-premeeting-notifications': { success: true, premeeting_notifications_enabled: true },
    // Global record shortcut toggle (GeneralTab's "Global record shortcut"
    // row + the hero copy). Default enabled + registered so T1 renderer specs
    // render the ON state without a real globalShortcut registration.
    'get-record-hotkey': () => ({ success: true, ...mockRecordHotkey }),
    // Auto-record (#463) defaults off; answered so its row isn't stuck loading.
    'get-auto-record-meetings': { success: true, auto_record_meetings_enabled: false },
    // parakeet-status lives in MOCKS (env-gated installed flag).
    // Transcribe tab reads this on first paint. (The engine itself moved to
    // MOCKS so STENOAI_E2E_MOCK_ENGINE can override it; default parakeet keeps
    // the language picker enabled — parakeet-language-picker.t1.)
    // get/set-language live in MOCKS so selections survive query refetches.
    // Real production catalog (src/whisper_models.py / src/parakeet_models.py)
    // rather than empty — so the Settings UI's model list actually renders
    // cards to look at (manual/dev use) instead of always erroring "Could not
    // load transcription models." Parakeet ships pre-"installed" (matches the
    // fresh-install default engine); Whisper stays uninstalled so the
    // Download button state is also visible in the same screen. Served through
    // the stateful MOCKS entry, which shadows this one.
    'list-whisper-models': {
      success: true,
      supported_models: {
        'large-v3-turbo': {
          name: 'Whisper Large V3 Turbo',
          size: '1.6GB',
          installed: false,
          description:
            'Best accuracy Whisper model. Supports 99 languages including non-European languages such as Chinese, Japanese, Arabic, Korean, and Hindi.',
          speed: 'medium',
          quality: 'excellent',
        },
      },
      current_model: 'large-v3-turbo',
      provider: 'whisper',
      language_models: {
        'ivrit-large-v3-turbo': {
          name: 'ivrit.ai Hebrew Turbo',
          language: 'he',
          size: '1.6GB',
          description:
            'Whisper Large V3 Turbo fine-tuned on Hebrew by ivrit.ai. Used automatically for Hebrew recordings.',
          installed: false,
        },
      },
      language_models_enabled: true,
    },
    'list-parakeet-models': {
      success: true,
      supported_models: {
        [PARAKEET_MODEL_ID]: {
          name: 'Parakeet TDT v3',
          size: process.platform === 'darwin' ? '2.5GB' : '670MB',
          installed: process.env.STENOAI_E2E_MOCK_PARAKEET_INSTALLED !== '0',
          description:
            'Highest quality. Supports live transcription in English and 25 European languages — Spanish, French, German, Italian, Portuguese, Dutch, Russian, Polish, Czech, and 16 others.',
          speed: 'very fast',
          quality: 'excellent',
        },
      },
      current_model: PARAKEET_MODEL_ID,
    },
    // Summarisation & Chat's local "Model" list (ModelList in AiTab.tsx). Real
    // production catalog (Config.SUPPORTED_MODELS in src/config.py) so that
    // section also renders cards to look at under mock IPC instead of always
    // erroring "Could not reach Ollama." -- the same reasoning as the Whisper/
    // Parakeet lists above. Only the default model ships "installed"; the
    // matches config.py's fresh-install default and its deprecated flag.
    'list-models': {
      success: true,
      current_model: 'gemma4:e2b-it-qat',
      provider: 'local',
      // A 16 GB Mac: enough for the small models but not gemma4:12b / gpt-oss:20b,
      // which drives the "May exceed memory" badge (see model-memory.ts, #248).
      total_ram_gb: mockTotalMemoryGb(),
      supported_models: {
        'gemma4:e2b-it-qat': {
          name: 'Gemma 4 E2B (QAT)',
          size: '4.3GB',
          params: '2B',
          description: 'Lightest Gemma 4, quantization-aware, real 128K context (default)',
          speed: 'fast',
          quality: 'good',
          installed: true,
        },
        'gemma4:e4b-it-qat': {
          name: 'Gemma 4 E4B (QAT)',
          size: '6.1GB',
          params: '4B',
          description: 'Quantization-aware E4B — higher quality than E2B at a modest footprint',
          speed: 'medium',
          quality: 'excellent',
          installed: false,
        },
        'llama3.2:3b': {
          name: 'Llama 3.2 3B',
          size: '2GB',
          params: '3B',
          description: 'Replaced by Gemma 4 E2B',
          speed: 'very fast',
          quality: 'good',
          deprecated: true,
          installed: false,
        },
        'qwen3.5:9b': {
          name: 'Qwen 3.5 9B',
          size: '6.6GB',
          params: '9B',
          description: 'Excellent at structured output and action items',
          speed: 'medium',
          quality: 'excellent',
          installed: false,
        },
        'gemma4:12b-it-qat': {
          name: 'Gemma 4 12B (QAT)',
          size: '7.2GB',
          params: '12B',
          description: 'Large 256K context, quantization-aware - best for long meetings',
          speed: 'medium',
          quality: 'excellent',
          installed: false,
        },
        'gpt-oss:20b': {
          name: 'GPT-OSS 20B',
          size: '14GB',
          params: '20B',
          description: 'OpenAI open-weight model with reasoning capabilities',
          speed: 'medium',
          quality: 'excellent',
          installed: false,
        },
      },
    },
    // get-current-model lives in MOCKS (reads what set-model stored).
    'get-current-model': { success: true, model: 'gemma4:e2b-it-qat' },
    // get-queue-status lives in MOCKS (stateful recording machine) — its idle
    // shape is identical to the static default that used to sit here.
    // Cookbooks renders a card per template with badge/prompt/action variety
    // (default, locked built-in, unlocked built-in, custom) — an empty list
    // would only ever show the "New cookbook" tile.
    'list-templates': {
      success: true,
      templates: [
        {
          id: 'standard',
          name: 'Standard Summary',
          icon: '',
          prompt: '',
          language: 'auto',
          format: 'structured',
          builtin: true,
          locked: true,
        },
        {
          id: 'action-items',
          name: 'Action Items',
          icon: '',
          prompt:
            'Summarise the meeting into a punchy list of action items, each with an owner and a due date if one was mentioned.',
          language: 'auto',
          format: 'markdown',
          builtin: true,
          locked: false,
        },
        {
          id: 'exec-summary',
          name: '1:1 Notes',
          icon: '',
          prompt:
            'Write a short executive summary followed by decisions made and open questions still outstanding.',
          language: 'en',
          format: 'markdown',
          builtin: false,
          locked: false,
        },
        // The real built-in gallery (src/templates.py) plus the seeded sample,
        // so the Cookbooks page renders its curated Featured row + sections.
        ...[
          ['product-demo', 'Product Demo', 'Summarise this call for someone evaluating a product or service being demonstrated to them.'],
          ['sales-call', 'Sales Call', "Summarise this call for the person running the sales conversation. Cover the prospect's needs and objections."],
          ['one-on-one', '1:1', 'Summarise this 1:1 conversation. Cover updates, feedback, blockers and follow-up actions.'],
          ['standup', 'Standup', 'Summarise this standup/status meeting concisely: done, next, blockers.'],
        ].map(([id, name, prompt]) => ({
          id,
          name,
          icon: '',
          prompt,
          language: 'auto',
          format: 'markdown',
          builtin: true,
          locked: false,
        })),
        {
          id: 'shareable-summary',
          name: 'Shareable summary',
          icon: 'megaphone',
          prompt:
            'Write a clear, plain-language summary I can forward to a colleague or manager: the key points, decisions, and any next steps.',
          language: 'auto',
          format: 'markdown',
          builtin: false,
          locked: false,
        },
      ],
      default_template_id: 'standard',
    },
  };

  // Invoked-channel log, readable from a spec via app.evaluate(). The
  // contextBridge object is frozen, so a spec cannot spy on the renderer side;
  // this is the observable seam for "which IPC did the renderer actually call".
  global.__mockIpcCalls = [];

  // Chat-agent turns waiting on an action card (STENOAI_E2E_CHAT_AGENT=1).
  // The Linear connection the turn writes to is a real entry in the mock's
  // connections, so Settings → Connectors can turn "Run actions without
  // asking" on or off and the next turn behaves accordingly.
  const chatAgentTurns = new Map();
  global.__chatActionApproved = [];
  const chatLinear = process.env.STENOAI_E2E_CHAT_AGENT === '1'
    ? mockConnection({ id: 'conn-linear', name: 'Linear', url: 'https://mcp.linear.app/mcp', origin: 'https://mcp.linear.app', locality: 'internet', kind: 'linear', auth: 'oauth', account: 'sam@example.com' })
    : null;
  if (chatLinear) actionsState.connections.push(chatLinear);
  MOCKS['chat-action-approve'] = async (_event, queryId, cardId, args, options) => {
    const turn = chatAgentTurns.get(queryId);
    if (!turn || turn.card.id !== cardId) return { success: false, error_code: 'not-found', error: 'This action is no longer waiting for approval' };
    const alwaysAllow = Boolean(options && options.alwaysAllow === true);
    global.__chatActionApproved.push({ cardId, args, ...(alwaysAllow ? { alwaysAllow: true } : {}) });
    if (alwaysAllow && chatLinear) chatLinear.autoApprove = true;
    const card = { ...turn.card, arguments: args, status: 'done', autoApproveOffered: false, result: { status: 'ok', link: 'https://linear.app/acme/issue/REL-2', text: 'Created REL-2' } };
    chatAgentTurns.delete(queryId);
    turn.send('query-action-card', { card });
    setTimeout(() => {
      turn.send('query-chunk', { chunk: `Done: I created REL-2, "${args.title}", in Linear.` });
      turn.send('query-done', { success: true });
    }, 20);
    return { success: true, card };
  };
  MOCKS['chat-action-dismiss'] = async (_event, queryId, cardId) => {
    const turn = chatAgentTurns.get(queryId);
    if (!turn || turn.card.id !== cardId) return { success: false, error_code: 'not-found', error: 'This action is no longer waiting for approval' };
    const card = { ...turn.card, status: 'dismissed' };
    chatAgentTurns.delete(queryId);
    turn.send('query-action-card', { card });
    setTimeout(() => {
      turn.send('query-chunk', { chunk: "OK, I won't create it." });
      turn.send('query-done', { success: true });
    }, 20);
    return { success: true, card };
  };
  // Chat attachments (chat-attachments.js). The picker is a native dialog, so
  // under mock IPC STENOAI_E2E_ATTACHMENT=<name> stands in for the user's choice:
  // each pick "extracts" one document of that name; its text lives here so the
  // preview reads it back; remove deletes it (the spec checks both).
  const attachmentTexts = new Map();
  global.__mockAttachments = attachmentTexts;
  let attachmentSeq = 0;
  const mockAttachment = (name) => {
    attachmentSeq += 1;
    const id = `att-e2e-${attachmentSeq}`;
    const ext = String(name).split('.').pop().toLowerCase();
    const kind = { pdf: 'pdf', docx: 'docx', md: 'markdown', csv: 'csv' }[ext] || 'text';
    const text = `Extracted text of ${name}: the Q3 roadmap ships document attachments.`;
    attachmentTexts.set(id, text);
    return { id, name, kind, chars: text.length, truncated: process.env.STENOAI_E2E_ATTACHMENT_TRIMMED === '1' };
  };
  MOCKS['chat-attachment-pick'] = async () => {
    const name = process.env.STENOAI_E2E_ATTACHMENT;
    if (!name) return { success: true, cancelled: true, attachments: [], errors: [] };
    return { success: true, attachments: [mockAttachment(name)], errors: [] };
  };
  MOCKS['chat-attachment-add'] = async (_event, paths) => ({
    success: true,
    attachments: (Array.isArray(paths) ? paths : []).filter((p) => /\.(pdf|docx|txt|md|csv)$/i.test(p)).map((p) => mockAttachment(p.split(/[\\/]/).pop())),
    errors: (Array.isArray(paths) ? paths : []).filter((p) => !/\.(pdf|docx|txt|md|csv)$/i.test(p)).map((p) => ({ name: p.split(/[\\/]/).pop(), code: 'unsupported', error: 'Only these document types can be attached: .pdf, .docx, .txt, .md, .csv.' })),
  });
  MOCKS['chat-attachment-remove'] = async (_event, id) => ({ success: true, removed: attachmentTexts.delete(id) });
  MOCKS['chat-attachment-read'] = async (_event, id) => (attachmentTexts.has(id)
    ? { success: true, text: attachmentTexts.get(id) }
    : { success: false, error: 'This attachment is no longer available.' });
  let chatData = null;
  MOCKS['load-chat-sessions'] = async () => ({ success: true, data: chatData });
  MOCKS['save-chat-sessions'] = async (_event, data) => {
    if (global.__holdNextChatSave) {
      global.__holdNextChatSave = false;
      return new Promise((resolve) => { global.__failChatSave = () => resolve({ success: false, error: 'Save failed' }); });
    }
    chatData = data;
    return { success: true };
  };
  // Send-channel log for the few fire-and-forget channels a spec needs to see
  // with their arguments (__mockIpcCalls only records invoke()). Deliberately
  // an allowlist: live-transcribe-chunk fires several times a second and has
  // no business accumulating here. The real handler still runs.
  const LOGGED_SENDS = new Set([
    'live-transcribe-stop',
    'recording-capture-error',
    'recording-loopback-status',
    'system-audio-heard',
    'system-audio-recording-state',
  ]);
  global.__mockIpcSends = [];
  const originalOn = ipcMain.on.bind(ipcMain);
  ipcMain.on = (channel, handler) => {
    if (LOGGED_SENDS.has(channel)) {
      return originalOn(channel, (event, ...args) => {
        global.__mockIpcSends.push({ channel, args });
        return handler(event, ...args);
      });
    }
    if (channel === 'chat-context-stream') {
      return originalOn(channel, (event, queryId, request) => {
        global.__mockIpcCalls.push({ channel, args: [queryId, request] });
        const reply = process.env.STENOAI_E2E_CHAT_REPLY || '1. First point\n\n2. Second point\n\n3. Third point';
        // What the answer read, as the backend reports it (src/chat_query.py
        // context_step): the notes count plus the attached documents the
        // request carried, so the trace line can say "Read 1 document · 3 notes".
        const documents = Array.isArray(request && request.attachments) ? request.attachments.length : 0;
        const contextStep = { id: 'context', source: 'context', connection: '', tool: 'notes', count: DEMO ? DEMO_MEETINGS.length : 3, title: null, ...(documents ? { documents } : {}) };
        // Tests release held answers explicitly to exercise recording transitions.
        const finish = () => {
          if (event.sender.isDestroyed()) return;
          if (documents) event.sender.send('query-tool-step', { queryId, step: contextStep });
          event.sender.send('query-chunk', { queryId, chunk: reply });
          event.sender.send('query-done', { queryId, success: true });
        };
        if (process.env.STENOAI_E2E_CHAT_AGENT === '1') {
          // A chat-agent turn (chat-agent.js): one read step, then an action
          // card the turn waits on; chat-action-approve / -dismiss finish it.
          const send = (channel, data) => { if (!event.sender.isDestroyed()) event.sender.send(channel, { queryId, ...data }); };
          const card = {
            ...mockCard(chatLinear, 'create_issue', { title: 'Prep the release notes', priority: 'high' }, '', undefined),
            actionItem: undefined,
            autoApproveOffered: !chatLinear.autoApprove && actionsPolicy().autoApproveAllowed,
          };
          setTimeout(() => {
            send('query-tool-step', { step: { id: 's1', source: 'connection', connection: 'Linear', tool: 'search_issues', title: 'Search issues' } });
            // A read on a custom endpoint carries what it asked for (chat-agent.js compactArguments).
            send('query-tool-step', { step: { id: 's2', source: 'connection', connection: 'Tracker', tool: 'search_issues', title: 'Search issues', detail: 'query: "release notes", limit: "5"' } });
            if (chatLinear.autoApprove && actionsPolicy().autoApproveAllowed) {
              // "Always allow" for Linear: the service ran it; the card arrives done and the turn goes on.
              global.__chatActionApproved.push({ cardId: card.id, args: card.arguments, auto: true });
              send('query-action-card', { card: { ...card, status: 'done', autoApproved: true, autoApproveOffered: false, result: { status: 'ok', link: 'https://linear.app/acme/issue/REL-3', text: 'Created REL-3' } } });
              send('query-chunk', { chunk: `Done: I created REL-3, "${card.arguments.title}", in Linear.` });
              send('query-done', { success: true });
              return;
            }
            chatAgentTurns.set(queryId, { send, card });
            send('query-action-card', { card });
          }, 20);
          return;
        }
        if (process.env.STENOAI_E2E_CHAT_NOTICE === '1' && !event.sender.isDestroyed()) {
          event.sender.send('query-tool-step', { queryId, step: { id: 'notice-tools', source: 'notice', connection: 'Notion', tool: 'tools-unavailable', title: 'gemma4:e2b-it-qat' } });
        }
        // STENOAI_E2E_CHAT_ERROR=<code>: the answer fails with that stable
        // failure code (chat-query.js AI_ERROR_CODES), as the real backend
        // reports it. Clearing global.__chatErrorCode lets a Retry succeed.
        if (process.env.STENOAI_E2E_CHAT_ERROR) {
          if (global.__chatErrorCode === undefined) global.__chatErrorCode = process.env.STENOAI_E2E_CHAT_ERROR;
          const errorCode = global.__chatErrorCode;
          if (errorCode) {
            setTimeout(() => {
              if (event.sender.isDestroyed()) return;
              event.sender.send('query-done', { queryId, success: false, error: 'Unable to answer. Check your AI provider and try again.', errorCode });
            }, 20);
            return;
          }
        }
        if (process.env.STENOAI_E2E_HOLD_CHAT === '1') global.__finishChat = finish;
        else if (process.env.STENOAI_E2E_CHAT_STREAM === '1') {
          // Word by word, holding before the last word until __finishChat.
          const words = reply.split(/(?<= )/);
          const send = (c, d) => { if (!event.sender.isDestroyed()) event.sender.send(c, { queryId, ...d }); };
          send('query-tool-step', { step: contextStep });
          // STENOAI_E2E_CHAT_STREAM_MS slows the stream to a readable pace (demo tour).
          const stepMs = Number(process.env.STENOAI_E2E_CHAT_STREAM_MS) || 20;
          words.slice(0, -1).forEach((w, i) => setTimeout(() => send('query-chunk', { chunk: w }), 400 + stepMs * i));
          global.__finishChat = () => {
            send('query-chunk', { chunk: words[words.length - 1] });
            send('query-done', { success: true });
          };
        } else setTimeout(finish, 20);
      });
    }
    return originalOn(channel, handler);
  };

  const originalHandle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, realFn) => {
    let fn;
    if (channel === 'open-external' && process.env.STENOAI_E2E_OPEN_EXTERNAL === '1') {
      // Interactive previews can open docs in the user's browser. Tests that
      // opt in replace shell.openExternal with a spy before clicking a link.
      // Retain the production URL validation; all other T1 runs stay inert.
      fn = realFn;
    } else if (MOCKS[channel]) {
      fn = MOCKS[channel];
    } else if (Object.prototype.hasOwnProperty.call(DEFAULTS, channel)) {
      const value = DEFAULTS[channel];
      // A function-valued default is evaluated per invoke (so it can read
      // env seeds set for a specific spec); a plain value is returned as-is.
      fn = typeof value === 'function' ? value : async () => value;
    } else {
      // Unknown channel — resolve permissively so no renderer invoke() rejects
      // with "no handler registered". The real (backend-spawning) handler is
      // never installed under mock IPC.
      fn = async () => ({ success: true });
    }
    // Count the note write channels like main.js does for the real handlers,
    // so a quit under mock IPC waits for them the same way.
    const run = noteWrites && NOTE_WRITE_CHANNELS.includes(channel) ? noteWrites.track(fn) : fn;
    return originalHandle(channel, (...args) => {
      global.__mockIpcCalls.push(channel);
      return run(...args);
    });
  };

}

module.exports = { install };
