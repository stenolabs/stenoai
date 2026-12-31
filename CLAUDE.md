# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Do not use excessive emojis anywhere.

## Architecture

The app is a thin Electron shell over a PyInstaller-bundled Python CLI. There is no long-running Python service — every operation is a subprocess invocation.

- **Electron main (`app/main.js`)** owns the UI window, tray, deep-link protocol, and orchestrates everything via `ipcMain.handle(...)`. Handlers shell out to the bundled backend through `getBackendPath()` → `process.resourcesPath/stenoai/stenoai` (or `dist/stenoai/stenoai` in dev) using `child_process.spawn`.
- **Renderer (`app/renderer/`)** is a Vite-built React + TypeScript SPA. Runs with `contextIsolation: true` and talks to the main process exclusively through the typed bridge in `app/preload.js` → `ipc()` (`app/renderer/src/lib/ipc.ts`). Built output lives at `app/renderer/dist/index.html` and is what Electron loads at runtime.
- **Python CLI (`simple_recorder.py`)** is the single entry point bundled by `stenoai.spec`. Sub-modules in `src/` include `transcriber` (pywhispercpp), `summarizer` (Ollama HTTP client), `ollama_manager` (lifecycle of the bundled `ollama serve`), `config` (JSON-backed user settings + model registry), `folders`, `models`, `whisper_models`.
- **State across CLI invocations** is persisted to small JSON files; there is no daemon. The renderer captures the audio (`app/renderer/src/hooks/useSystemAudioCapture.ts`); on Linux the system audio reaches it from `pw-record`, which the main process runs (`app/linux-loopback.js`; calls on another output get a recording of their own from `app/linux-loopback-outputs.js`, mixed in by `app/linux-loopback-mixer.js`). With the microphone on Auto detect, the default on Linux, a recording uses the one the call uses (`app/linux-call-microphone.js`). The one backend process that belongs to a running recording is the optional `transcribe-stream` sidecar for the live transcript, which the main process spawns and stops. A `process-streaming` job for an earlier recording can run alongside it.
- **User data lives in `~/Library/Application Support/stenoai/`** (`recordings/`, `transcripts/`, `output/`), resolved via `src.config.get_data_dirs()`. Repo-root `recordings/`/`transcripts/`/`output/` dirs are dev-only scratch.
- **Bundled binaries (`bin/`)**: Ollama + ffmpeg, downloaded by `scripts/download-ollama.sh`. PyInstaller copies them into `dist/stenoai/ollama/` and `dist/stenoai/ffmpeg`. Electron then re-bundles `dist/stenoai/` as an `extraResource`. `bin/steno-diarize` (macOS only) is a separate Swift/CoreML sidecar built by `scripts/build-diarize-sidecar.sh` — see "Speaker diarization" below.
- **Steno MCP server (`app/steno-mcp/`)**: a read-only stdio MCP server over the notes on disk (`store.mjs` owns path safety + the `mcp_folder_allowlist` / `mcp_exclude_transcripts` scope from `config.json`). `app/scripts/build-steno-mcp.mjs` (also run by the electron-builder `beforePack` hook, `app/scripts/before-pack.js`) bundles it to `steno-mcp/dist` (+ `Steno.mcpb` for Claude Desktop), shipped as `resources/steno-mcp`. Other assistants run it with Steno's own binary + `ELECTRON_RUN_AS_NODE=1` (`steno-mcp-install.js`). UI: the Connect page.
- **Suggested actions (MCP client, `app/mcp-*.js`)**: see "Suggested actions" below.
- **Swift sibling (`stenolabs/stenoai-swift`)**: the native app for macOS and iOS/iPadOS. This repository stays the only codebase for Windows and Linux. The two share no code, only `.stenomeeting` packages and the Legacy library layout that the Swift app migrates from. Both are specified in `docs/interop-contract.md`; change either only together with the Swift side.
- **Windows meeting detection**: the native helper `mic-monitor/windows/` prints Core Audio session snapshots; `app/windows-meeting-*.js` frame, classify and tie them to the recording lifecycle. One app list, `app/windows-meeting-apps.json`, feeds both sides; see `docs/windows-citrix-meeting-detection.md`.
- **Deep links**: app registers the `stenoai://` URL scheme. Handler logic is in `app/main.js` near `SHORTCUT_PROTOCOL`. Used by macOS Shortcuts: `stenoai://record/start?name=...` and `stenoai://record/stop`.

## Development Commands

### Backend (Python)
- Build the bundled backend: `source venv/bin/activate && pyinstaller stenoai.spec --noconfirm`
- Inspect CLI surface: `dist/stenoai/stenoai --help`
- Most relevant CLI commands for debugging: `status`, `setup-check`, `list-failed`, `reprocess path/to/summary.json`, `query transcript.txt -q "question"`, `process-streaming copy-of-recording.wav` (pass a copy under a new name: it deletes the audio file afterwards unless `keep_recordings` is on, and overwrites the transcript and note of a recording with the same name, even if the extension differs)
- Ad-hoc Python lint: `ruff check .`
- Lint and type-check setup requires Python 3.10+ (the application runtime remains Python 3.9+).
- Enforced Python lint ratchet: `python -m pip install -r requirements-lint.txt && python scripts/ruff_ratchet.py`
- Intentionally update the reviewed ratchet baseline: `python scripts/ruff_ratchet.py --update`
- Enforced Python type check (allowlisted modules, pinned mypy): `python -m pip install -r requirements-lint.txt && python -m mypy --config-file mypy.ini`
- Add a module to the type-check allowlist: append it to `files` in `mypy.ini` (steps in the file header)
- Run all tests: `python -m unittest discover tests`
- Run a single test: `python -m unittest tests.test_config.ConfigStoragePathTests.test_set_storage_path_handles_permission_errors`

### Desktop App (Electron)
- Start app (dev): `cd app && npm start` — rebuilds the renderer (`vite build`), then launches Electron
- Start without rebuilding renderer: `cd app && npm run start:nobuild` — fast relaunch when only `main.js` / `preload.js` changed
- Renderer dev server (HMR, no Electron): `cd app && npm run dev:renderer`
- Typecheck renderer: `cd app && npm run typecheck:renderer`
- Lint renderer: `cd app && npm run lint:renderer`
- Lint Electron main process: `cd app && npm run lint:main`
- Format renderer: `cd app && npm run format:renderer`
- Build DMG (local, for testing): `cd app && npm run build`

The Electron build pulls the bundled backend from `../dist/stenoai` via `extraResources`, so the PyInstaller step (`pyinstaller stenoai.spec --noconfirm`) must succeed *before* `npm run build` — otherwise the packaged app will be missing `stenoai`, `ollama`, and `ffmpeg`. The same applies in dev: `getBackendPath()` falls back to `dist/stenoai/stenoai`, so a fresh checkout needs the backend built once before the app can record or transcribe.

For setup from a clean checkout, see `CONTRIBUTING.md` and `README.md`.

### Speaker diarization (macOS and Linux)
Linux has a sidecar of its own, see the end of this section; the rest is macOS.

Per-channel acoustic speaker diarization (splitting multiple speakers sharing
one side of a call — e.g. two people around one mic, or multiple remote
participants on system audio) runs through `bin/steno-diarize`, a Swift/
CoreML sidecar (`diarize-sidecar/`) wrapping FluidAudio's diarizers —
Sortformer (default) or Nemotron 3, an 8-speaker streaming model (streaming
preset via `STENOAI_DIARIZE_NEMOTRON_PRESET`, default `c128-split-w8a8`, the
100%-ANE-resident split-graph build). The user picks the engine in
Settings -> Transcribe ("Speaker detection"), persisted as the
`diarization_engine` config key; `src.transcriber._steno_diarize_env()`
turns it into the sidecar's `STENOAI_DIARIZE_ENGINE` for every invocation
(`diarize`, `model-status`, `prepare-models`), and an already-set
`STENOAI_DIARIZE_ENGINE` still wins as a developer override. Because
meeting processing never downloads models, `set-diarization-engine` refuses
a non-default engine until its models are ready; the renderer prepares them
first via `prepare-speaker-models --engine nemotron3`. The stdout JSON contract is
identical for both engines, so Python never branches on engine.
Invoked from Python (`src.transcriber._run_steno_diarize`) — never
from Electron, since the batch pipeline is entirely Python-orchestrated.
Build it *before* `pyinstaller stenoai.spec`, same as `download-ollama.sh`:

```
scripts/build-diarize-sidecar.sh   # outputs bin/steno-diarize
scripts/download-ollama.sh
pyinstaller stenoai.spec --noconfirm
```

`stenoai.spec` bundles `bin/steno-diarize` only on macOS (`_IS_DARWIN`), and
there it is required: `scripts/diarize_bundle_guard.py` fails the build when it
is missing or not executable. The release workflow also checks the bundled
copy. A failed individual
diarization run still falls back without failing the meeting. Windows
never gets acoustic diarization;
`_steno_diarize_command()` returns `None` there.

FluidAudio models are prepared explicitly during macOS onboarding with
`prepare-speaker-models` and checked without writes via `speaker-model-status`.
FluidAudio 0.17 moved the Sortformer cache to `sortformer/v3/fp16/` (a
rebuilt model set), so an install onboarded on an older build reads as
missing until it re-downloads; Settings -> Speaker detection shows the saved
engine's readiness and offers that Download, since nothing else will.
Normal meeting processing never downloads or repairs these models: the Swift
sidecar enables FluidAudio's offline-only mode before loading them and falls
back to channel labels when the cache is unavailable. The cache lives below
the Steno user-data directory and therefore honors `STENOAI_USER_DATA_DIR` in
tests; `STENOAI_DIARIZE_MODEL_DIR` is the lower-level sidecar override.

**Linux** (`src/speaker_onnx.py`): the backend starts itself again with the hidden
`speaker-sidecar` command, which speaks the same contract (subcommands, JSON on
stdout, exit code 3 without models, progress lines on stderr). It runs an 8-bit ONNX
export of Nemotron 3 Diarization and WeSpeaker's voiceprint model on the CPU, so
there is nothing to build. There is one engine: `diarization_engine` is ignored, and
Settings shows no picker. The model files are pinned to a revision and SHA-256 in
`MODEL_FILES`, and only `prepare-models` downloads them. Voiceprints are computed only
while speaker identification is on (`STENOAI_DIARIZE_VOICEPRINTS=0` otherwise).

### Suggested actions (remote MCP client)
Connect page -> "Turn meetings into actions", plus the action cards under a note.
The main process is an MCP client over Streamable HTTP (`mcp-remote-client.js`, the
remote sibling of `imcp-client.js`); `mcp-actions.js` is the Electron-free service and
`mcp-actions-ipc.js` its IPC. Connections (name, URL, kind, auth type, header name,
toggle, last tools/list) live in `<userData>/mcp-connections.json`, owned by main only.
Tokens, OAuth token sets and DCR registrations live in `mcp-secret-store.js`:
safeStorage-encrypted, one file per secret under `mcp-credentials/`, bound to the
endpoint origin like the cloud ASR key; never in config, argv, env or logs
(`diagnostics-filter.redactCredentials` masks Bearer/OAuth shapes in the debug log).
Auth: none / bearer / custom header, or OAuth 2.1 (`mcp-oauth.js`): WWW-Authenticate ->
RFC 9728 -> RFC 8414/OIDC discovery; CIMD (`https://stenoai.co/oauth/client.json`,
served from `website/public/oauth/client.json`) only when advertised, else DCR cached
per issuer (not for Atlassian), else the static registry in `mcp-connectors.js`
(HubSpot/Asana stubbed as needing registration); PKCE S256 + RFC 8707 `resource`
everywhere; a 127.0.0.1 loopback listener (`mcp-oauth-loopback.js`); serialized
proactive refresh that persists rotated refresh tokens before use. Suggestions come
from the configured summariser provider via the Python `suggest-actions` command
(`src/action_suggest.py`): it sees only the note's title, summary and action items,
fenced as untrusted data; proposals are filtered to catalogue tools and re-validated
against the tool's JSON schema (`mcp-schema.js`) at proposal and at Approve. Nothing runs
without Approve. Cards persist in `<userData>/mcp-actions/<hash>.json`; every approved
call is appended to `<userData>/mcp-actions-audit.jsonl` (argument SHA-256, not content).
**Org hook:** a signed-in org's adapter `GET /policy` may return
`mcp_actions_enabled: false` (feature off) and `mcp_endpoint_allowlist: [origin or URL
prefix, ...]`; both are re-checked before every network call. If the policy cannot be
fetched, the last good one (24 h) applies, else actions are off. Under e2e,
`STENOAI_E2E_MCP_OAUTH_AUTOFOLLOW=1` replaces the browser step of the OAuth sign-in.

### Caller recognition (macOS only, opt-in)
Settings -> General -> "Identify call participants" (`caller_id_enabled`, off
by default, turned on only after a dialog that says caller names reach the AI
model, cloud ones included) puts the other party of a phone or FaceTime call
into a note's Participants, by Contacts name. Steno does not access the
call-history database directly: iMCP (https://imcp.app), a separate menu bar
app the user installs and grants access, serves it over MCP.
`app/imcp-client.js` connects through iMCP's bundled `imcp-server` bridge
(`@modelcontextprotocol/client`) and reports a status for Settings;
`app/caller-id.js` follows the mic monitor's call audio
(`com.apple.avconferenced`) and the recordings, and once a recording that
overlapped a call has stopped and the call has ended, picks the call with
`app/call-matching.js`, looks the number up, and runs `apply-call-info`. That
stores `<stem>_call.json` beside the note (`src/call_info.py`) and adds the
caller to Participants; `_update_summary_participants` keeps callers through
every speaker-side rewrite, and `OllamaSummarizer.meeting_context` tells the
prompts who the call was with. Only names reach the note and the prompts, since
both reach the models (chat over notes included); a caller without a name adds
nothing there. The number stays in the sidecar on this Mac: no prompt, chat or
export reads it, the Obsidian copy included. It needs Auto-detected meetings
on, since the mic monitor is what notices a call, so under E2E only the setting
and status are exercised (`STENOAI_IMCP_SERVER` points at the mock bridge).

### End-to-end tests (Playwright)
The e2e suite drives the **real Electron app** (real window, real clicks) to catch
full-app regressions like the org-provider reset before they reach users. It lives
at repo-root `e2e/` (config, fixtures, specs); run it from `app/`.

**Standing rule — keep coverage current:** when you add or materially change a
user-facing feature, add or update its e2e spec in the **same** change. Prefer a
model-free T2 spec that drives the `window.stenoai.<group>` preload bridge and
asserts backend state on disk (config/files/JSON), using the existing specs +
`e2e/fixtures/` helpers as templates — only reach for a UI/T1 spec when the
interaction itself is the risk, and keep model/network-bearing assertions in the
`@pipeline`/nightly lanes. This applies to agent-built work too: this file
overrides an agent's own test-level defaults.

- Run the whole suite: `cd app && npm run test:e2e` (needs the renderer built and,
  for T2, the backend bundle at `dist/stenoai/`).
- Run one tier: `cd app && npm run test:e2e -- --project=t1` (or `t2`).
- Tiers are chosen by spec filename:
  - **T1 — `*.t1.spec.ts`**: renderer-only with mock IPC (`STENOAI_E2E_MOCK_IPC=1`,
    stubs in `app/e2e-mock-ipc.js`). No Python/Ollama/network — fully hermetic.
  - **T2 — `*.t2.spec.ts`**: the real bundled backend + mock org adapter / Ollama
    (`e2e/fixtures/`). Proves end-to-end wiring.
  - **`@pipeline` (a T2 spec)**: the transcription→summarize smoke drives a synthetic
    WAV through the real pipeline and asserts HEARTBEAT + a summary written. The engine is
    env-selected (`STENOAI_E2E_ENGINE`): **parakeet** locally (the Mac-divergent path) but
    **whisper** in the macOS CI job — GitHub-hosted macOS runners have no Metal GPU, so
    parakeet-mlx can't load there; Windows and Linux CI use parakeet. Models aren't bundled (download on use), so it's tagged `@pipeline` and split
    out: `--grep @pipeline` runs it (CI's `t2-pipeline-macos` job caches a whisper model),
    `--grep-invert @pipeline` keeps the other T2 specs model-free. A dev machine without the
    active engine's model **skips** it (loudly) rather than failing. In CI the
    `t2-pipeline-*` jobs set `STENOAI_E2E_FAIL_ON_ALL_SKIPPED=1`, and
    `e2e/fixtures/skip-guard-reporter.js` then fails a run in which every selected test
    skipped (other lanes are left alone); the whisper model name in `e2e/fixtures/engine.ts`
    must be a key of `SUPPORTED_WHISPER_MODELS` (an unknown name throws, it does not skip).
  - **`@perf` (a T1 spec)**: `live-transcript-perf.t1` is a measurement harness, not a
    gate - it drives paced synthetic partials into the live transcript panel and reports
    per-tick script/style/layout cost (CDP `Performance.getMetrics`), retained heap after a
    forced GC, and DOM node count against a growing segment list. CI excludes it
    (`--grep-invert @perf`) because wall-clock work on a shared runner is not something to
    block a PR on. Run it before **and** after any change to live-transcript rendering:
    `cd app && npm run test:e2e -- --project=t1 --grep @perf`. Pace matters - fired
    back-to-back the ticks get batched into one React render and the measurement silently
    collapses; the harness paces one per animation frame and counts DOM writes to prove it.
  - **Finding a spec:** `ls e2e/specs/`. The file name says the feature and the tier, and
    most specs open with a comment on what they cover, and where relevant the platforms
    they run on and the `STENOAI_E2E_*` seams they use. Describe a new spec in that comment, not here.
    Engine selection for `@pipeline` specs is shared via `e2e/fixtures/engine.ts`;
    model-free T2 setup helpers (deterministic recording config + seeded meeting
    summaries) live in `e2e/fixtures/user-config.ts`. Good templates: `recording-lifecycle.t2`
    drives the start/pause/resume/stop state machine over the preload bridge without a
    model, and skips where system audio is not supported; `settings-roundtrip.t2`,
    `ai-provider.t2` and `model-management.t2` assert that settings persist to the right
    `config.json` keys. Model-free specs pull only from the Ollama mock; real downloads
    belong to the jobs that need a real model.
  - **Windows T2:** the same specs run on `windows-latest` via explicit per-OS jobs
    (`build-backend-windows` → `t2-windows` / `t2-pipeline-windows`). Differences from the
    macOS jobs: no exec-bit restore (Windows has no exec bit), `taskkill`/`Stop-Process`
    instead of `pkill`, and the `@pipeline` job uses the REAL parakeet path —
    `STENOAI_E2E_ENGINE=parakeet` runs onnx-asr on CPU (no Metal needed), caching the
    `models--istupakov--parakeet-tdt-0.6b-v3-onnx` HF snapshot. org-lock T2 may **skip** on
    Windows (safeStorage/DPAPI on a headless runner), acceptable while non-blocking.
  - **T3 — `*.t3.spec.ts` (nightly, release gate or manual run, never per PR):** the heavy `@long-meeting` chunking smoke. Drives a
    multi-minute WAV (`STENOAI_E2E_LONG_WAV_SECONDS`, default 1200) through the real
    **parakeet** windowing path (`PARAKEET_CHUNK_DURATION_S` = 60 s, a hard constant) and
    asserts the pipeline completes. parakeet-only — whisper.cpp doesn't use that path; it
    `skip`s on whisper. Exercises the long-file chunking **plumbing**, NOT the MLX/Metal OOM
    (that needs a GPU runner — tracked follow-up). Too slow for per-PR: the job is defined
    in `e2e.yml` (`long-meeting-windows`) but gated on the `run_long_meeting` input, which
    only the nightly, the release gate or a manual run passes, so a PR run skips it.
- **Isolation keystone:** every test sets `STENOAI_USER_DATA_DIR` to a temp dir, which
  both `getUserDataDir()` (main.js) and `get_user_data_dir()` (`src/config.py`) honor,
  so a test can never read/write the real `~/Library/Application Support/stenoai`. The
  launch fixture (`e2e/fixtures/electron.ts`) waits on `[data-app-ready]` (no fixed timeouts)
  and force-kills the app process tree if a graceful close hangs on teardown (Windows).
- **CI:** `.github/workflows/e2e.yml` runs per PR. T1 on Ubuntu/xvfb plus the macOS T2 and
  pipeline jobs are required checks for `main`; Windows and Linux T2 remain advisory.
  The Playwright runs are **sharded** (`--shard=i/N`, one runner per shard, still
  `workers: 1` because every spec launches a real Electron app): T1 into 4 shards, each
  model-free T2 lane (macOS/Windows/Linux) into 3. The required-check **names are stable**
  and belong to small aggregate jobs that `needs:` their shards and fail if any did not
  succeed: `T1 (renderer + mock IPC)` (needs the 4 T1 shards + `T1 gates`, which runs the
  privacy scan, Electron main-process ESLint, the pinned Ruff ratchet and the mypy
  allowlist check once, so any of those failures still fails the required T1 check), `T2 (real backend + mock adapter)`
  (the 3 macOS shards) and `T2 pipeline (transcribe + summarize)` (unsharded, short).
  Branch protection should keep requiring exactly those three; never require a shard job.
  Each shard uploads its own failure report (`e2e-<lane>-report-shard-<i>`).
  The PyInstaller backend bundles are **cached per OS** (`actions/cache`, key =
  `backend-bundle-<version>-<os>-<arch>-py311[-gpupruned]-img<runner image>-<hash of
  simple_recorder.py, src/**, stenoai.spec, THIRD_PARTY_NOTICES.md,
  licenses/**, requirements.txt, scripts/**, and on macOS
  diarize-sidecar/** + native-audio-helper/**>`); a hit skips the build and every T2 job
  restores from the cache, falling back to the uploaded artifact only on a miss. Bump
  `BACKEND_CACHE_VERSION` in `e2e.yml` to invalidate. The CI-only Linux bundle is built
  with `STENOAI_PRUNE_OLLAMA_GPU=1`, which also drops Ollama's Vulkan runner
  (Linux packages never ship the CUDA runners) and is verified with
  `scripts/verify_ollama_gpu_bundle.py --expect-pruned`; release builds
  (`build-linux.yml`) never set it.
  `.github/workflows/e2e-nightly.yml` (scheduled) and `e2e-release-gate.yml` reuse that
  suite via `workflow_call` with `run_long_meeting: true` (adds the T3 job alongside the
  T2 shards); the nightly also passes `rebuild_backend: true` so bundle drift is still
  caught daily. A CI-only Playwright `globalSetup` kills a stray Ollama + waits for a
  clean 11434 before the run.

## Interface copy and i18n

The app ships English-only today, but the groundwork is gated so that adding a language
stays a matter of adding a locale file rather than rebuilding the interface.

**Why the gate exists.** An i18n migration rewrites hundreds of hardcoded strings into
`t()` lookups. That edit is supposed to be pure motion — same words, new home. In practice
it is where copy changes silently: an attempt at this rewrote `Nothing to process` into
`Nothing was recorded.` in passing, three e2e specs went red, and nothing in the diff said
why. Roughly two thirds of this app's copy is asserted by no test at all, so the same slip
elsewhere would land unseen.

**Two checks, run per PR (`npm run lint:i18n`, `npm run i18n:inventory`):**

- **No new hardcoded copy.** `renderer/eslint.config.i18n.mjs` runs
  `i18next/no-literal-string` plus the local interpolated-template rule at `error` over
  JSX text and the copy-bearing attributes -
  the DOM ones (`placeholder`, `title`, `alt`, `aria-label`) and this app's own component
  props (`label`, `description`, `hint`, `confirmLabel`, …), which carry ~170 sites of
  visible copy. It is a *separate* config from
  `eslint.config.mjs` on purpose: the existing hardcoded copy still trips it hundreds of
  times, and folding that into the main lint run would make it permanently red - which this repo
  has already seen end in four react-hooks rules downgraded to `warn`, where they are now
  write-only. Instead `app/scripts/i18n-lint-gate.mjs` compares per-file counts against
  `renderer/i18n-lint-baseline.json` and fails on any divergence, in both directions: a
  higher count is new hardcoded copy, a lower one is progress that should be committed
  (`npm run lint:i18n:update`) so the burn-down number stays honest.
  The companion rule is intentionally syntax-only: it follows direct JSX expressions,
  transparent conditional/type wrappers, and direct literal/template ReactNode values,
  then stops at functions, callbacks, helpers, and other calls. That keeps the blocking
  rule precise; broader rendered-copy paths belong to the inventory ratchet below.
- **The English copy inventory.** `app/scripts/i18n-copy-inventory.mjs` extracts every
  English string the renderer shows into `docs/i18n/copy-inventory.json` (split into
  `copy` and `uncertain`, repeated copy recorded per occurrence). Interpolations use stable
  `{{…}}` placeholders so expression renames do not create copy churn. It blocks nothing; it
  witnesses. The review rule for an i18n migration is then one sentence: *the inventory
  diff must show strings moving, never changing.* Afterwards it keeps working as a copy
  changelog — an intentional wording change shows up as a one-file diff in the PR that
  makes it.

  In particular, the inventory covers callback returns, nested/filtered maps, helper
  calls, indirect ReactNode props such as `action`, and property-access callbacks. Those
  paths are deliberately outside the custom ESLint rule, but changing their wording still
  makes the checked-in inventory stale and therefore fails `npm run i18n:inventory`.

  Its burden of proof is **inverted** relative to the linter, and that asymmetry is the
  design. The linter blocks, so a false positive costs a contributor time and a noisy rule
  gets downgraded — precision wins, an allowlist is right. The inventory only witnesses, so
  a false positive is one extra line in a generated file while a false negative is a string
  that can be reworded with nothing to notice — recall wins. An earlier version got this
  backwards and used an allowlist of copy *shapes*; three review rounds each found it
  dropping different real copy (`All notes`, `AI`, `note`/`notes`, `Ask AI`, `Re-run
  first-time setup`), because such a list has to enumerate every shape English can take.
  Now a string is recorded unless **provably** not copy: AST position decides most of it,
  and a reject list handles what position cannot (`const cls = 'flex items-center'` and
  `const heading = 'Nothing to process'` sit in identical positions). Entries split into
  `copy` — the contract a migration must hold — and `uncertain`, the recall safety net, so
  a styling PR that only moves `uncertain` lines is a quick read.

**e2e selectors stay in English — that is a feature.** Many specs match on English copy
(`getByRole('button', { name: 'Delete' })` and friends). Do not convert them to
`data-testid`: they are the runtime half of the baseline oracle, and they are what caught
the rewrite above. `e2e/fixtures/electron.ts` pins `STENOAI_UI_LANGUAGE=en` for the whole
suite so they are deterministic regardless of the host's OS locale or a stored preference.
Per-language coverage belongs in one dedicated locale-smoke spec (switch language, assert
a handful of translated strings, assert no raw dotted keys leak into the UI), not in
translating existing specs.

`COPY_ATTRIBUTES` is an allowlist, so `i18n-gate.test.mjs` carries a **tripwire**: it walks
every JSX prop name the renderer actually uses and fails if a copy-sounding one
(`label`, `caption`, `hint`, …) is classified in neither `COPY_ATTRIBUTES` nor
`KNOWN_NON_COPY_ATTRIBUTES`. An allowlist is acceptable exactly when its gaps are
mechanically detectable.

One gap is deliberate and covered by the other half: swapping a literal for a different
one inside the same file leaves the per-file count unchanged, so `lint:i18n` stays green.
That is the copy-rewrite case, and `i18n:inventory` fails on it — the two checks are built
to cover each other rather than to duplicate each other.

**What the gate does not catch,** so nobody mistakes green for complete: strings assembled
at runtime from fragments, copy in the Electron main process (menus, tray, native
dialogs), user-facing text emitted by the Python CLI, date and number formatting, and
translation quality. The linter also cannot see a plain TypeScript literal that is later
rendered — `const heading = 'Nothing to process'` — which is precisely why the inventory
casts a wider net than the linter.


## Production Readiness
This app ships as a signed DMG to real users.
- **Packaged app test**: Dev mode (`npm start`) is not sufficient for a change that can behave differently once packaged: packaging or signing config, entitlements, `stenoai.spec`, bundled binaries, Python dependencies, how the backend is located or spawned, app startup, or code that branches on `app.isPackaged` or loads packaged resources (auto-update, launch at login, deep links, meeting detection, the Steno MCP server). Rebuild the DMG (`npm run build`) on a Mac and test the installed app from `/Applications`. A local build without a signing certificate still produces a DMG, so for signing or entitlement changes also check the signature with `codesign`. Say in the PR which of these tests is still open, for example because you have no Mac or no certificate.
- **Cold start test**: For the same changes, and for changes to the Ollama lifecycle, kill all background processes (`pkill -f ollama`) and launch the app fresh. The full pipeline (record, transcribe, summarize) must work with no pre-existing services running.
- **No shelling out to bundled binaries for operations that have an HTTP/library API**. macOS SIP + Electron hardened runtime strips `DYLD_LIBRARY_PATH` from child processes. Use the `ollama` Python package (HTTP API) for model operations, not `subprocess.run([ollama_path, ...])`. The only acceptable use of the Ollama binary is `ollama serve` (starting the server), which is covered by the `com.apple.security.cs.allow-dyld-environment-variables` entitlement.
- **No bare `exit()` in Python code**. PyInstaller bundles don't have `exit` as a builtin. Always use `sys.exit()`.

## Cross-Platform (macOS, Windows, Linux)
The app ships on **macOS** (primary, signed + notarised DMG), **Windows** (alpha, NSIS installer) **and Linux** (alpha, AppImage, `.deb` and `.rpm`). **Any change to shared code must be considered for all three platforms** — a fix for one can silently break or regress another. The macOS build is the stable, signed one; never let a Windows or Linux fix change it.

- **Gate platform-specific code on `process.platform`** (JS) / `sys.platform` (Python). Don't apply a platform-only change globally. Examples of macOS-only things that must be gated: `titleBarStyle: 'hiddenInset'` + traffic-light insets (the 82px `sb-top` / toggle offset, behind `html.is-mac`), the `services`/`hide`/`unhide` menu roles, `forceCoreAudioTap`, `app.dock`/dock-icon APIs, `askForMediaAccess`. Windows-only: `windowsHide` on spawns, `setAppUserModelId`, `taskkill` tree-kill, the explicit `BrowserWindow` icon.
- **electron-builder config is per-platform.** `asar: false` lives in the `win` block only — macOS keeps `asar` (its signing/notarisation integrity depends on it). Put platform-specific build options in the `mac`/`win`/`linux` blocks, or in the blocks electron-builder expects at the top level (`dmg`, `nsis`, `deb`, `rpm`, `toolsets`).
- **Paths must be cross-platform.** Use `os.pathsep` (not `:`), `src.config.get_user_data_dir()` (Python) and `getUserDataDir()` (main.js) — never hardcode `~/Library/Application Support/...`. The `.exe` suffix + `shutil.which` for bundled binaries.
- **Transcription backend dispatches by platform**: macOS uses `parakeet-mlx` (Apple Silicon GPU); Windows/Linux use `onnx-asr` (ONNX Runtime, CPU) — both behind `src/parakeet.py`. Call sites must not branch on engine. Windows is CPU-only today (slower; DirectML is a tracked follow-up).
- **PyInstaller spec (`stenoai.spec`) is conditional per `sys.platform`** — MLX hidden-imports/dylibs on darwin, onnx-asr + `copy_metadata('onnx-asr')` + onnxruntime DLLs off-darwin; UPX off and Ollama GPU libs pruned on Windows; Linux ships Ollama's Vulkan runner but not CUDA. Keep new bundling additions gated so they don't bloat or break the other platform's bundle.
- **Verify all three.** Windows is built + smoke-tested in CI (`.github/workflows/build-windows.yml`, includes `onnx-selftest`), Linux via `build-linux.yml`; macOS via `build-release.yml`. When you can't test another platform locally, at minimum confirm the change is correctly gated.

## Brand Colors
Paper + ink — a cream page with deep ink text. The logo
(`website/public/stenoai-logo.svg`) is `#1B1B19` ink on `#FAF9F5` paper.
There is no chromatic brand accent; UI accents (focus rings, active
states, links) use the foreground ink itself, so the whole interface
reads as one neutral palette.

**Light mode**
- Page / surface: `#FAF9F5` (paper-0)
- Sunken / hover: `#F5F3EC` (paper-1)
- Primary text + accent: `#1B1B19` (ink-900)
- Secondary text: `#6B6B66` (ink-500)

**Dark mode**
- Page / surface: `#1A1A18`
- Raised: `#24241F`
- Primary text + accent: `#EDEAE0`
- Secondary text: `#9A968A`

Tokens live in `app/renderer/src/globals.css` under `:root` (light) and
`.dark, [data-theme="dark"]` (dark). Prefer the semantic tokens
(`--fg-1`, `--surface-raised`, `--accent-primary`) over raw hex.

## Git Workflow
- Always create a branch for changes unless explicitly told otherwise
- Never commit directly to `main`
- Before creating a PR, run a self-review of the full branch diff (`git diff main...HEAD`), as deep as the change needs (see below):
  - Review backend code for security issues, error handling gaps, edge cases, and best practices
  - Review frontend code for layout bugs, CSS consistency, accessibility, and polish
  - Put UI changes through a design pass too, not just a correctness one
  - Categorize findings by severity (critical/medium/low) and fix critical issues before merging

### How much process a change earns (guideline, not a mandate)
Match the rigor to the change — don't run the heavyweight loop on a one-line edit.
- **New features, risky changes, wide-blast-radius refactors**: build it, then put the
  full branch diff through a real review pass (a multi-agent panel, a second model, or
  a human) before opening the PR. This is the work that earns the extra round.
- **Mechanical refactors, dead-code cleanup, copy/docs**: implement, run
  test/typecheck, exercise the runtime surface if there is one, then PR.
- **Whoever wrote the code shouldn't be the one to sign it off.** When an agent wrote
  it, have a different model or a human review the diff. Shared blind spots are exactly
  the ones that survive self-review.
- **Every PR, whatever its size**: take it to green-and-reviewed. Evaluate bot and human
  comments critically: fix the real issues, push back with reasons on the wrong ones.
  Stop at green; a human merges.
- **Show the evidence.** Don't report a check as passing without having run it, and say
  which failures are caused by the change versus pre-existing, environmental, or flaky.

The maintainer drives this with a private agent crew (`luffy` for the build-and-review
loop, `nami` for taking a PR to green). Those aren't part of this repo, so use whatever
tooling you have. The workflow above is the portable part.

## Git Commit Guidelines
- Do NOT include "Generated with Claude Code" attribution in commit messages
- Do NOT include "Co-Authored-By: Claude <noreply@anthropic.com>" in commit messages
- Keep commit messages concise and focused on what changed
- Use conventional commit format when appropriate (feat:, fix:, docs:, etc.)

## Release Process
Releases are automated via `.github/workflows/build-release.yml`. Never create releases manually. The full checklist for shipping a new version (do all of this before pushing the tag — the tag push is the public release trigger):

1. **Survey what's shipping** — `git log v<previous>..HEAD --oneline` and `gh pr list --state merged --limit 20` to confirm the changeset.
2. **Update the README** to reflect what's shipping:
   - Add bullet entries to the "📢 What's New" section for each notable user-facing change. Format: `- **YYYY-MM-DD** <emoji> <Title> — <one-sentence description>`. Most recent entries at the top.
   - Keep only the **most recent 4 entries** in the section — trim older ones as you add new ones, regardless of date. The section is a rolling marquee, not a changelog.
   - Update the "Features" list if any new user-facing capability is being added (or an existing one materially changed).
   - Update "Models & Performance" if the bundled Whisper or Ollama model lineup changed.
3. **Update `docs/changelog.mdx`** (the public docs changelog page) with a new `<Update label="v<version>" description="<Month DD, YYYY>">` block, grouped under `**New**` / `**Improved**` / `**Fixed**` / `**Known Issues**` as applicable — same source list as the README bullets, but every entry gets its own line here (not trimmed to 4).
   - **Copy-review pass before merging:** re-read every bullet for readability, not just accuracy. Rewrite any sentence that:
     - buries the actual instruction after multiple clauses (put the action first: "Turn off X to do Y" beats "Do Y, whenever ..., turn off X");
     - has a trailing modifier or restatement that makes you re-read it (drop "with X hidden"-style tails; don't restate the same point twice, e.g. "...so it can be reprocessed -- it's never lost");
     - uses a pronoun with no clear antecedent ("turn it on" referring to something not named in the sentence);
     - is vague about what actually broke ("Fixed an issue choosing X" → "Fixed an issue that could prevent choosing X").
   - Each bullet should read as one clear clause on first pass. If in doubt, read it aloud.
4. **Bump version** in `app/package.json`.
   - **Update the in-app What's new panel** in `app/renderer/src/lib/releaseHighlights.ts`
     alongside the public changelog. Keep 2–4 short, user-facing highlights for
     this release, with a working in-app destination for each. Remove the previous
     release's highlights; the build binds this list to `app/package.json`'s version.
     Reuse bundled logos where relevant (for example Anthropic/OpenAI for Agents),
     and include a small local illustration or screenshot when it explains the feature.
     Keep visuals optional, accessible, and readable in light and dark mode; do not
     fetch release content or images on launch. For a maintenance release with no
     highlights, use an empty list so no dialog is shown.
   - Preview both themes and check: an upgrade shows the panel once when the app
     is foregrounded and idle; dismissal survives restart; first-run setup and
     recording are not interrupted; Settings → About can reopen it. Run
     `npm run test:e2e -- --project=t1 whats-new.t1.spec.ts` from `app/`.
5. **Commit and merge** the README + changelog + version bump to `main` (or push directly if explicitly authorised).
6. **Draft release notes** as markdown — they become the main part of the GitHub Release body. The first paragraph becomes the tag subject, which appears in the Discord announcement but not in the release body (unless the tag has nothing but a subject):
   - One-line summary at the top.
   - Headline features grouped under `### Section` headers (e.g., "System audio", "UX polish", "Under the hood", "Fixes").
   - Migration/upgrade notes if anything changed paths, identifiers, defaults, or requires user action.
   - A `### Thanks to our contributors` section crediting everyone with a merged PR since the last tag — derive the list with `git shortlog -sne v<previous>..HEAD`, resolve each to their GitHub @handle (`gh pr list --state merged --json number,author,mergedAt`), and @-mention them so they're linked and notified in the release body. Credit the external contributors (the maintainer running the release need not self-credit).
   - Apply the same copy-review pass as step 3 — these notes are public-facing too.
7. **Run the release gate (blocks the tag).** Push a `release/v<version>` branch — `git push origin main:refs/heads/release/v0.3.0` — to trigger `.github/workflows/e2e-release-gate.yml`, which runs the full e2e matrix (T1 + macOS/Windows/Linux T2 + `@pipeline` + the `@long-meeting` T3 smoke). **Do not create the tag until this run is green, except for jobs of a platform that is held back (see below).** The gate runs on the branch, before the immutable tag exists, so a failure is fixed-and-re-pushed rather than leaving a half-released tag. (You can also dry-run it via `workflow_dispatch`.) `build-release.yml` additionally runs a fast T1 backstop smoke (`gate-smoke`) before signing, but that is defense-in-depth — the branch gate is the real signal.
   - **Check the default macOS engine by hand.** No CI job runs parakeet-mlx: GitHub's macOS runners have no Metal GPU, so the gate's macOS pipeline job uses Whisper and the Parakeet jobs on Windows and Linux use the ONNX backend (#516). Before tagging, build the backend on an Apple Silicon Mac from the commit being released (`source venv/bin/activate && PYTHON=python scripts/install-mlx-macos14.sh && scripts/download-ollama.sh && scripts/build-audio-helper.sh && scripts/build-diarize-sidecar.sh && pyinstaller stenoai.spec --noconfirm`) and run `dist/stenoai/stenoai spike-parakeet`. It loads `mlx-community/parakeet-tdt-0.6b-v3` (about 600 MB on the first run), then records ten seconds from the default microphone, so the terminal needs microphone access: once it prints `streaming_started`, read out a fixed test sentence such as "The quick brown fox jumps over the lazy dog". It prints one JSON line per event. It passes when it exits 0 with `model_loaded`, a `final` event whose text matches that sentence apart from case and punctuation, and `done`; an `error` event names the stage that failed. An empty `final` text also exits 0 but fails the check: speak after `streaming_started`, check the microphone access and input, and treat it as a failed transcription if it stays empty. Post the commit, the exit code and whether the `final` text matched the sentence as a comment on the merged version-bump PR; the comment is public, so do not post the raw `final` text. A failure here (for example a metallib that MLX cannot find, #515) blocks the tag just like a red gate.
8. **Create an annotated tag** on `main` with the release notes as the tag message. **Always pass `--cleanup=whitespace`** — without it, `git tag -F` strips every line starting with `#`, which silently deletes Markdown `### Section` headers from the release body:
   ```
   git tag -a v0.3.0 --cleanup=whitespace -F /path/to/notes.md
   git push origin v0.3.0
   ```
   (If using `-m` instead of `-F`, pass `--cleanup=whitespace` anyway — the comment-stripping default applies to both.)
9. The tag push also triggers `build-windows.yml` and `build-linux.yml`, which build the installers for those platforms and upload them to the release once it exists. An AppImage, `.deb` or `.rpm` of 2 GiB or more (GitHub's asset limit) fails the build. `build-linux.yml` also signs the `.rpm` (secret `LINUX_PACKAGE_SIGNING_KEY` of the environment `linux-release`, public key in `website/public/rpm/`) and makes the dnf repository at `stenoai.co/rpm`, which `deploy-website.yml` publishes (`scripts/build-rpm-repo.sh`). `build-release.yml`:
   - Builds the signed + notarized macOS arm64 DMG and ZIP; the release workflow is Apple-Silicon-only
   - Creates a GitHub Release with the tag message in the body (see step 6 for the subject)
   - Uploads the DMG, ZIP, stable download alias, and `latest-mac.yml` update manifest as release assets
   - Posts a release announcement to Discord (summary + a few headline features + the contributor thank-you), via the `Announce release on Discord` step (`scripts/discord-release-announce.mjs`). This is automatic and requires no manual Discord post. It no-ops unless the `DISCORD_WEBHOOK_URL` repo secret is set (an incoming webhook for the announcements channel), and is `continue-on-error` so a Discord hiccup never fails the release.
10. Do NOT build DMGs locally for releases, do NOT use `gh release create` manually. Do NOT post the Discord release announcement by hand — the workflow does it.

### Publishing a beta
A patch number from 90 is a beta of the next version: `0.9.90`, then `0.9.91`, are betas of `0.10.0`. The release workflows publish it as a pre-release and skip the Discord post. Installed apps, the download links and the dnf repository stay on the last final version. Do not use `0.10.0-beta.1`: "Check for updates" would never offer the final version.
1. Bump the version in `app/package.json` and update the in-app What's new panel (step 4 above). Leave the README and `docs/changelog.mdx` for the final version.
2. Before pushing the tag, run `node app/scripts/release-hold.mjs` on the commit you are about to tag and check that it prints `prerelease=true`. Then run the release gate and tag it like a final version (steps 6 to 8). Say in the notes what to test, where to report bugs, and how to back up the data, because an older version may not read everything the beta saves.
3. Check that the release is marked as a pre-release, and never remove that mark: every installed app would update to the beta. Post the link on Discord by hand once the files of every platform that is not held back are attached.
4. Testers install every further beta by hand. The final version reaches them as an ordinary update, a patch such as `0.9.2` does not.
5. For the final version, compare with the last final tag (`v0.9.1`), not with a beta, in steps 1 and 6 above. If a beta holds back a platform, leave the download links alone: they never point to a beta.

### Holding back Windows or Linux
A bug that only affects Windows or Linux does not stop the macOS release: that platform is left out and follows with the next patch version. A bug on macOS or on every platform stops the release, because `build-release.yml` creates it.
1. In the version-bump PR, add `"releaseHold": { "version": "0.10.0", "platforms": ["windows"] }` to `app/package.json` (`windows`, `linux` or both, with the version being released). `app/scripts/release-hold.mjs` reads it in all three release workflows. The packages are still built and tested, but not attached, and the release page and the Discord post say so. Installed apps find no update feed and stay on their version.
2. In the same PR, link the platform's last version instead of `releases/latest`, which has no file for it until it is back: Windows in `README.md`, `website/src/lib/downloads.js` and `website/src/components/ComparisonPage.astro`, Linux in `README.md`. The PR must be merged and the website deployed before you push the tag. If the bug only turns up in the release gate, do steps 1 and 2 in a follow-up PR and run the gate again on the new commit.
3. Before pushing the tag, run `node app/scripts/release-hold.mjs` on the commit you are about to tag and check that it prints `true` for the platform.
4. Remove `releaseHold` with the next version bump; a leftover entry fails the unit tests. Restore the links only once the release with the platform's packages is out.

### Pulling back a release
For a severe bug, such as lost recordings or an app that does not start. A smaller bug only gets a patch version.
1. Cancel release workflows that are still running for the tag, and do not run them again. If the release already exists, mark it as a pre-release: `gh release edit v0.10.0 --prerelease`. `releases/latest`, the updaters and the download links then use the previous release again, on every platform. Do not delete the release or its tag.
2. Run `deploy-website.yml` by hand. Until then, the dnf repository keeps offering the version, and computers with cached metadata can still install it for up to 48 hours. If the previous release has no package for a platform, link that platform's last version as in step 2 of "Holding back Windows or Linux".
3. Put a warning at the top of the release notes and post it on Discord: the release announcement links directly to the bad version. If the app does not start, it cannot update itself, so tell these users to download the fix once it is out.
4. Release the fix as the next patch version. Everyone who has already installed the bad version needs it, because Steno never downgrades itself. An update that was already downloaded may still be installed. Leave the bad release marked as a pre-release.

Keep the files of the previous release until the new one has run for a few days without a severe bug: they are what users get after step 1.

## Session Logging
When the user says "log session" or similar (e.g., "update session log", "document this session"):
1. Update SESSION_LOG.md in the root directory with the current session details
2. Include: date/time, summary of work, key decisions, files modified, issues resolved, next steps
3. REPLACE or CONDENSE previous session entries to keep the file concise (max 2-3 most recent sessions)
4. Keep only relevant context for the next Claude session - remove outdated or completed work details
5. Format with clear headers and organized sections
