import { test, expect } from '../fixtures/electron';
import { writeUserConfig } from '../fixtures/user-config';
import { startMockOllama } from '../fixtures/mock-ollama';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  unlinkSync,
  rmSync,
  realpathSync,
} from 'fs';
import path from 'path';
import { createHash } from 'crypto';

/**
 * T2 — Obsidian vault sync (#413). Model-free: seeds a note file directly in
 * `output/`, then drives the real app's settings + meeting bridges and asserts
 * on-disk vault state. No ASR/LLM. Needs the bundled backend (the config +
 * meeting IPCs shell `simple_recorder.py`); skips cleanly when it's absent.
 *
 * Covers the plan's acceptance criteria: backfill-on-enable writes a readable
 * note with Obsidian frontmatter and NO transcript; a title change renames the
 * vault file (no orphan); an externally-edited vault copy is preserved and
 * flagged (never clobbered); a deleted note's vault copy is removed on commit.
 */

type StenoWin = Window & {
  stenoai: {
    settings: {
      setObsidianVaultPath: (p: string) => Promise<unknown>;
      setObsidianSync: (v: boolean) => Promise<unknown>;
      getObsidianConflicts: () => Promise<{ success: boolean; conflicts: Record<string, unknown> }>;
      getObsidianFailures: () => Promise<{
        success: boolean;
        failures?: { code: string; at: string }[];
      }>;
    };
    meetings: {
      update: (f: string, patch: { name: string }) => Promise<unknown>;
      reprocess: (f: string, regenTitle: boolean, name: string) => Promise<{ success: boolean }>;
      delete: (m: unknown) => Promise<{ id?: string; deleteId?: string } | null>;
      commitDelete: (id: string) => Promise<unknown>;
    };
  };
};

const BACKEND = path.resolve(
  __dirname, '..', '..', 'dist', 'stenoai',
  process.platform === 'win32' ? 'stenoai.exe' : 'stenoai',
);

const STEM = 'obsnote';
const NOTE_MD = `---
title: "Quarterly Planning"
date: 2026-07-20T10:00:00
is_diarised: true
---

## Summary

Ship the pricing page Friday. Bob owns the release notes.

## Participants

Alice, Bob

## Transcript

[You] we ship Friday.
[Others] I will prep the notes.

## User Notes

Follow up Monday.
`;

function vaultFiles(vault: string): string[] {
  try { return readdirSync(vault).filter((f) => f.endsWith('.md')); } catch { return []; }
}

test('backfill writes a transcript-free note; rename moves it; external edits and deletes are honoured', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(180_000);
  test.skip(!existsSync(BACKEND), 'backend bundle not built');

  // Seed a note directly in output/ (no pipeline needed).
  const outputDir = path.join(userDataDir, 'output');
  mkdirSync(outputDir, { recursive: true });
  const summaryPath = path.join(outputDir, `${STEM}_summary.md`);
  writeFileSync(summaryPath, NOTE_MD, 'utf8');

  // A throwaway vault, isolated under the test's userData dir.
  const vault = path.join(userDataDir, 'obs-vault');
  mkdirSync(vault, { recursive: true });

  const { app, page } = await launchApp();
  expect(await app.evaluate(() => process.env.STENOAI_USER_DATA_DIR)).toBe(userDataDir);

  // Enable sync + point at the vault → backfill mirrors the seeded note.
  await page.evaluate(async (v) => {
    const s = (window as StenoWin).stenoai.settings;
    await s.setObsidianVaultPath(v);
    await s.setObsidianSync(true);
  }, vault);

  const targetName = '2026-07-20 Quarterly Planning.md';
  await expect
    .poll(() => vaultFiles(vault).includes(targetName), { timeout: 20_000, intervals: [250] })
    .toBe(true);

  const written = readFileSync(path.join(vault, targetName), 'utf8');
  expect(written).toContain('source: Steno');
  expect(written).toMatch(/steno_stem:\s*"obsnote"/);
  expect(written).toMatch(/participants:/);
  expect(written).not.toContain('## Transcript');
  expect(written).not.toContain('we ship Friday'); // transcript body gone

  // Rename via update-meeting → vault file renames, no orphan.
  await page.evaluate((f) => (window as StenoWin).stenoai.meetings.update(f, { name: 'Renamed Planning' }), summaryPath);
  const renamedName = '2026-07-20 Renamed Planning.md';
  // Wait for the new name to appear, then assert the old is gone — with the
  // actual vault contents in the message so a failure is diagnosable.
  let files: string[] = [];
  await expect
    .poll(async () => {
      files = vaultFiles(vault);
      if (files.includes(renamedName) && !files.includes(targetName)) return true;
      // Re-nudge a sync so a Windows file-lock that delayed the old-file unlink
      // gets drained (re-setting the vault path re-runs a backfill → drainStale).
      await page.evaluate((v) => (window as StenoWin).stenoai.settings.setObsidianVaultPath(v), vault);
      return false;
    }, { timeout: 30_000, intervals: [1000] })
    .toBe(true);

  // Externally edit the vault copy, then re-run a sync. Re-setting the vault
  // path re-triggers a backfill deterministically (an update-meeting with an
  // unchanged title is a backend no-op). The edit must be preserved + flagged.
  const renamedPath = path.join(vault, renamedName);
  writeFileSync(renamedPath, 'HAND-EDITED IN OBSIDIAN', 'utf8');
  await page.evaluate((v) => (window as StenoWin).stenoai.settings.setObsidianVaultPath(v), vault);
  await expect
    .poll(async () => {
      const c = await page.evaluate(() => (window as StenoWin).stenoai.settings.getObsidianConflicts());
      return Boolean(c?.success) && Object.keys(c.conflicts || {}).length > 0;
    }, { timeout: 20_000, intervals: [250] })
    .toBe(true);
  expect(readFileSync(renamedPath, 'utf8')).toBe('HAND-EDITED IN OBSIDIAN');

  // Clear the conflict by removing the vault copy, then re-sync to recreate a
  // clean tracked copy, so the delete below isn't blocked by the conflict.
  unlinkSync(renamedPath);
  await page.evaluate((v) => (window as StenoWin).stenoai.settings.setObsidianVaultPath(v), vault);
  await expect
    .poll(() => vaultFiles(vault).includes(renamedName), { timeout: 20_000, intervals: [250] })
    .toBe(true);

  const meeting = { session_info: { summary_file: summaryPath, name: 'Renamed Planning' } };
  const delId = await page.evaluate(async (m) => {
    const r = await (window as StenoWin).stenoai.meetings.delete(m);
    return (r && (r.id || r.deleteId)) || null;
  }, meeting);
  if (delId) {
    await page.evaluate((id) => (window as StenoWin).stenoai.meetings.commitDelete(id), delId);
  }
  await expect
    .poll(() => !vaultFiles(vault).includes(renamedName), { timeout: 20_000, intervals: [250] })
    .toBe(true);
});

test('a vault changed while closed drops persisted failures for a same-name target', async ({
  launchApp,
  userDataDir,
}) => {
  test.skip(!existsSync(BACKEND), 'backend bundle not built');
  const dataDir = process.platform === 'win32' ? realpathSync.native(userDataDir) : userDataDir;
  const oldVault = path.join(dataDir, 'old', 'vault');
  const newVault = path.join(dataDir, 'new', 'vault');
  mkdirSync(oldVault, { recursive: true });
  mkdirSync(newVault, { recursive: true });
  writeUserConfig(dataDir, {
    // No reconcile/backfill: this tests identity comparison at config load.
    obsidian_sync_enabled: false,
    obsidian_vault_path: newVault,
  });
  const statePath = path.join(dataDir, '.obsidian-sync-state.json');
  writeFileSync(statePath, JSON.stringify({
    version: 1, notes: {}, conflicts: {}, stale: [], failureVaultPath: oldVault,
    failures: { synthetic_note: { code: 'EACCES', at: '2026-11-15T10:00:00.000Z' } },
  }));

  const { app, page } = await launchApp({ env: { STENOAI_USER_DATA_DIR: dataDir } });
  expect(await app.evaluate(() => process.env.STENOAI_USER_DATA_DIR)).toBe(dataDir);
  await expect.poll(() => {
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    return { failureVaultPath: state.failureVaultPath, failures: state.failures };
  }).toEqual({ failureVaultPath: newVault, failures: {} });
  await page.evaluate(() => (window as StenoWin).stenoai.settings.setObsidianSync(true));
  expect(await page.evaluate(() => (window as StenoWin).stenoai.settings.getObsidianFailures()))
    .toEqual({ success: true, failures: [] });
});

test('a delete still pending from another vault never removes a file in the current one', async ({
  launchApp,
  userDataDir,
}) => {
  test.skip(!existsSync(BACKEND), 'backend bundle not built');
  // Long form on Windows, as in the tests around this one.
  const dataDir = process.platform === 'win32' ? realpathSync.native(userDataDir) : userDataDir;
  const oldVault = path.join(dataDir, 'old-vault');
  const newVault = path.join(dataDir, 'new-vault');
  mkdirSync(oldVault, { recursive: true });
  mkdirSync(newVault, { recursive: true });
  writeFileSync(path.join(newVault, 'Shared name.md'), 'my own note', 'utf8');
  writeFileSync(path.join(newVault, 'Legacy name.md'), 'my own note too', 'utf8');
  writeFileSync(path.join(newVault, 'Leftover.md'), 'written by Steno', 'utf8');
  writeUserConfig(dataDir, {
    obsidian_sync_enabled: true,
    obsidian_vault_path: newVault,
  });
  const pending = (vaultPath: string, vaultRelPath: string, content: string) => ({
    vaultPath,
    vaultRelPath,
    lastWrittenHash: createHash('sha256').update(content).digest('hex'),
  });
  const statePath = path.join(dataDir, '.obsidian-sync-state.json');
  writeFileSync(statePath, JSON.stringify({
    version: 1, notes: {}, conflicts: {}, failures: {}, failureVaultPath: newVault,
    // What builds before this format wrote: a path without its vault.
    stale: ['Legacy name.md'],
    pendingDeletes: [
      pending(oldVault, 'Shared name.md', 'my own note'),
      pending(newVault, 'Leftover.md', 'written by Steno'),
    ],
  }));

  await launchApp({ env: { STENOAI_USER_DATA_DIR: dataDir } });
  // The leftover of this vault going away proves that the launch reconcile ran.
  await expect.poll(() => vaultFiles(newVault).sort()).toEqual(['Legacy name.md', 'Shared name.md']);
  await expect
    .poll(() => {
      const { pendingDeletes, stale } = JSON.parse(readFileSync(statePath, 'utf8'));
      return { pendingDeletes, stale };
    })
    .toEqual({ pendingDeletes: [pending(oldVault, 'Shared name.md', 'my own note')], stale: undefined });
});

test('a launch without the drive some notes are on keeps their vault copies', async ({
  launchApp,
  userDataDir,
}) => {
  test.skip(!existsSync(BACKEND), 'backend bundle not built');
  // Long form on Windows, as in the tests around this one.
  const dataDir = process.platform === 'win32' ? realpathSync.native(userDataDir) : userDataDir;
  const outputDir = path.join(dataDir, 'output');
  const vault = path.join(dataDir, 'obs-vault');
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(vault, { recursive: true });
  writeFileSync(path.join(outputDir, `${STEM}_summary.md`), NOTE_MD, 'utf8');
  writeUserConfig(dataDir, { obsidian_sync_enabled: true, obsidian_vault_path: vault });
  // Both copies are what Steno wrote and neither note is found at launch: one was
  // deleted from the default folder, the other one's drive is not connected.
  const exported = (vaultRelPath: string, sourceDir: string) => {
    writeFileSync(path.join(vault, vaultRelPath), vaultRelPath, 'utf8');
    const lastWrittenHash = createHash('sha256').update(vaultRelPath).digest('hex');
    return { vaultRelPath, lastWrittenHash, sourceDir, lastSyncedAt: '2026-07-20T10:00:00.000Z' };
  };
  writeFileSync(path.join(dataDir, '.obsidian-sync-state.json'), JSON.stringify({
    version: 1, conflicts: {}, failures: {}, failureVaultPath: vault, pendingDeletes: [],
    notes: {
      // Steno records the folder with links resolved; on macOS the temp folder is one.
      gone: exported('Deleted note.md', realpathSync.native(outputDir)),
      away: exported('Note on the drive.md', path.join(dataDir, 'missing-drive', 'output')),
    },
  }));

  await launchApp({ env: { STENOAI_USER_DATA_DIR: dataDir } });
  // The launch reconcile exports the present note after it has cleaned up.
  await expect
    .poll(() => vaultFiles(vault).sort(), { timeout: 20_000, intervals: [250] })
    .toEqual(['2026-07-20 Quarterly Planning.md', 'Note on the drive.md']);
});

test('a note changed in Obsidian can be handed back to Steno from Connect', async ({
  launchApp,
  userDataDir,
}) => {
  test.skip(!existsSync(BACKEND), 'backend bundle not built');
  // The long form of a Windows short path, see the unusable-vault test below.
  const dataDir = process.platform === 'win32' ? realpathSync.native(userDataDir) : userDataDir;
  const outputDir = path.join(dataDir, 'output');
  const vault = path.join(dataDir, 'obs-vault');
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(vault, { recursive: true });
  const summaryPath = path.join(outputDir, `${STEM}_summary.md`);
  writeFileSync(summaryPath, NOTE_MD, 'utf8');
  writeUserConfig(dataDir, {
    obsidian_sync_enabled: true, obsidian_vault_path: vault, privacy_notice_seen: true,
  });

  const { app, page } = await launchApp({
    env: { STENOAI_USER_DATA_DIR: dataDir }, releaseHighlightsSeen: true,
  });
  const trash = path.join(dataDir, 'trash');
  mkdirSync(trash);
  // A CI runner has no trash to speak of; keep what would go there.
  await app.evaluate(({ shell }, dir) => {
    shell.trashItem = async (file: string) => {
      const { renameSync } = process.getBuiltinModule('fs');
      renameSync(file, `${dir}/trashed.md`);
    };
  }, trash);
  const copy = path.join(vault, '2026-07-20 Quarterly Planning.md');
  await expect.poll(() => existsSync(copy), { timeout: 20_000, intervals: [250] }).toBe(true);
  writeFileSync(copy, 'HAND-EDITED IN OBSIDIAN', 'utf8');
  await page.evaluate((f) => (window as StenoWin).stenoai.meetings.update(f, { name: 'Renamed Planning' }), summaryPath);

  // The note says so itself, and Connect lists it.
  const list = page.locator('[data-obsidian-conflicts]');
  await page.evaluate((f) => { window.location.hash = `#/meetings/${encodeURIComponent(f)}`; }, summaryPath);
  await expect(list.getByText(/^The copy in Obsidian was edited/)).toBeVisible();
  await page.evaluate(() => { window.location.hash = '#/connect'; });
  await expect(list.getByText('2026-07-20 Quarterly Planning', { exact: true })).toBeVisible();
  expect(vaultFiles(vault)).toEqual(['2026-07-20 Quarterly Planning.md']);
  await list.getByRole('button', { name: /^Use Steno’s version of/ }).click();
  await page.getByRole('button', { name: 'Replace', exact: true }).click();

  await expect(list).toHaveCount(0);
  expect(vaultFiles(vault)).toEqual(['2026-07-20 Renamed Planning.md']);
  expect(readFileSync(path.join(vault, '2026-07-20 Renamed Planning.md'), 'utf8')).toContain('source: Steno');
  expect(readFileSync(path.join(trash, 'trashed.md'), 'utf8')).toBe('HAND-EDITED IN OBSIDIAN');
});

test('a regenerated note goes beside the copy edited in Obsidian', async ({ launchApp, userDataDir }) => {
  test.setTimeout(90_000);
  test.skip(!existsSync(BACKEND), 'backend bundle not built');
  // The long form of a Windows short path, see the unusable-vault test below.
  const dataDir = process.platform === 'win32' ? realpathSync.native(userDataDir) : userDataDir;
  const outputDir = path.join(dataDir, 'output');
  const vault = path.join(dataDir, 'obs-vault');
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(vault, { recursive: true });
  const summaryPath = path.join(outputDir, `${STEM}_summary.md`);
  writeFileSync(summaryPath, NOTE_MD, 'utf8');
  writeUserConfig(dataDir, {
    ai_provider: 'local', obsidian_sync_enabled: true, obsidian_vault_path: vault, privacy_notice_seen: true,
  });

  const ollama = await startMockOllama({ chatReply: '## Summary\nA regenerated summary.\n' });
  try {
    const { page } = await launchApp({ env: { STENOAI_USER_DATA_DIR: dataDir }, releaseHighlightsSeen: true });
    const [edited, second] = ['2026-07-20 Quarterly Planning', `2026-07-20 Quarterly Planning (${STEM})`];
    const inVault = (name: string) => path.join(vault, `${name}.md`);
    await expect.poll(() => existsSync(inVault(edited)), { timeout: 20_000, intervals: [250] }).toBe(true);
    writeFileSync(inVault(edited), 'HAND-EDITED IN OBSIDIAN', 'utf8');

    const res = await page.evaluate(
      (f) => (window as StenoWin).stenoai.meetings.reprocess(f, false, 'Quarterly Planning'), summaryPath,
    );
    expect(res.success).toBe(true);
    await expect.poll(() => vaultFiles(vault).sort(), { timeout: 30_000 }).toEqual([`${second}.md`, `${edited}.md`].sort());
    expect(readFileSync(inVault(edited), 'utf8')).toBe('HAND-EDITED IN OBSIDIAN');
    expect(readFileSync(inVault(second), 'utf8')).toContain('A regenerated summary.');

    await page.evaluate((f) => { window.location.hash = `#/meetings/${encodeURIComponent(f)}`; }, summaryPath);
    await expect(page.getByText(`“${edited}” was edited in Obsidian.`)).toContainText(`“${second}”`);
  } finally {
    await ollama.close();
  }
});

test("a call recording's caller reaches the vault copy by name, its number nowhere", async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);
  test.skip(!existsSync(BACKEND), 'backend bundle not built');

  // Caller recognition (src/call_info.py) names callers in the note and keeps
  // their numbers in <stem>_call.json only; the vault copy carries the name in
  // participants and no number. Invented data.
  const outputDir = path.join(userDataDir, 'output');
  mkdirSync(outputDir, { recursive: true });
  const summaryPath = path.join(outputDir, 'callnote_summary.md');
  writeFileSync(summaryPath, NOTE_MD.replace('Alice, Bob', 'Erika Mustermann'), 'utf8');
  writeFileSync(
    path.join(outputDir, 'callnote_call.json'),
    JSON.stringify({
      calls: [
        { name: 'Erika Mustermann', number: '+12025550100', direction: 'incoming', service: 'phone' },
      ],
    }),
    'utf8',
  );
  const vault = path.join(userDataDir, 'obs-vault');
  mkdirSync(vault, { recursive: true });

  const { page } = await launchApp();
  await page.evaluate(async (v) => {
    const s = (window as StenoWin).stenoai.settings;
    await s.setObsidianVaultPath(v);
    await s.setObsidianSync(true);
  }, vault);

  const targetName = '2026-07-20 Quarterly Planning.md';
  await expect
    .poll(() => vaultFiles(vault).includes(targetName), { timeout: 20_000, intervals: [250] })
    .toBe(true);
  const written = readFileSync(path.join(vault, targetName), 'utf8');
  expect(written).toMatch(/participants:\n {2}- "Erika Mustermann"\n/);
  expect(written).not.toContain('+12025550100');
  expect(written).not.toContain('call_numbers');
  expect(readFileSync(summaryPath, 'utf8')).not.toContain('+12025550100');
});

test('an unusable vault is reported as a sync failure, and clears once the vault works (#602)', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);
  test.skip(!existsSync(BACKEND), 'backend bundle not built');

  // The Windows runner's temp dir is an 8.3 short path (C:\Users\RUNNER~1\...).
  // update-meeting resolves the note with the native realpath (long form) and
  // the sync then checks it against the data dir as configured (short form),
  // so the per-note sync is skipped there and no failure can be recorded.
  // Hand the app the long form so this test exercises the failure report, not
  // that mismatch. No-op where the temp dir has no short form.
  const dataDir = process.platform === 'win32' ? realpathSync.native(userDataDir) : userDataDir;
  // eslint-disable-next-line no-console
  console.log(`[t2] obsidian failure test data dir: short-form=${dataDir !== userDataDir}`);

  const outputDir = path.join(dataDir, 'output');
  mkdirSync(outputDir, { recursive: true });
  const summaryPath = path.join(outputDir, `${STEM}_summary.md`);
  writeFileSync(summaryPath, NOTE_MD, 'utf8');
  const vault = path.join(dataDir, 'obs-vault');

  let { app, page } = await launchApp({ env: { STENOAI_USER_DATA_DIR: dataDir } });
  expect(await app.evaluate(() => process.env.STENOAI_USER_DATA_DIR)).toBe(dataDir);
  await page.evaluate(async (v) => {
    const s = (window as StenoWin).stenoai.settings;
    await s.setObsidianVaultPath(v); // the CLI creates the folder
    await s.setObsidianSync(true);
  }, vault);
  await expect
    .poll(() => vaultFiles(vault).length, { timeout: 20_000, intervals: [250] })
    .toBe(1);
  // A failed IPC call must fail the test, not read as "no failures".
  const failures = async () => {
    const r = await page.evaluate(() =>
      (window as StenoWin).stenoai.settings.getObsidianFailures(),
    );
    expect(r.success).toBe(true);
    return r.failures ?? [];
  };
  expect(await failures()).toEqual([]);

  // Break the vault after setup: a regular file where the folder was, so every
  // write underneath fails (ENOTDIR) on all platforms regardless of privileges.
  rmSync(vault, { recursive: true, force: true });
  writeFileSync(vault, 'not a directory', 'utf8');

  // A rename runs the per-note sync hook against the broken vault.
  await page.evaluate((f) => (window as StenoWin).stenoai.meetings.update(f, { name: 'Broken Vault Note' }), summaryPath);
  await expect
    .poll(async () => (await failures()).length, { timeout: 20_000, intervals: [250] })
    .toBe(1);
  const [f] = await failures();
  expect(f.code).toMatch(/^[A-Z_]+$/);
  expect(Number.isNaN(Date.parse(f.at))).toBe(false);
  // Reason and time only: the note's stem (which can carry its title) stays
  // in the main process.
  expect(Object.keys(f).sort()).toEqual(['at', 'code']);

  // Restart against the same broken, isolated vault, then disable sync. Errors
  // stay durable on disk but are not exposed while the feature is off.
  await app.close();
  ({ app, page } = await launchApp({ env: { STENOAI_USER_DATA_DIR: dataDir } }));
  await expect.poll(async () => (await failures()).length).toBe(1);
  await page.evaluate(() => (window as StenoWin).stenoai.settings.setObsidianSync(false));
  expect(await failures()).toEqual([]);
  const persisted = JSON.parse(readFileSync(path.join(dataDir, '.obsidian-sync-state.json'), 'utf8'));
  expect(persisted.failures[STEM].code).toBe(f.code);
  expect(persisted.failureVaultPath).toBe(vault);

  // Repair the vault; the next sync of the same note clears the entry.
  unlinkSync(vault);
  mkdirSync(vault, { recursive: true });
  await page.evaluate(() => (window as StenoWin).stenoai.settings.setObsidianSync(true));
  await page.evaluate((f2) => (window as StenoWin).stenoai.meetings.update(f2, { name: 'Repaired Vault Note' }), summaryPath);
  await expect
    .poll(async () => (await failures()).length, { timeout: 20_000, intervals: [250] })
    .toBe(0);
  expect(vaultFiles(vault).length).toBe(1);
});
