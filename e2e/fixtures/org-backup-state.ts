import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';

/** What main keeps about the org backup, see getOrgBackupStatePath in main.js. */
const statePath = (userDataDir: string) => path.join(userDataDir, '.org-backup-state.json');

const readState = (userDataDir: string) =>
  existsSync(statePath(userDataDir))
    ? JSON.parse(readFileSync(statePath(userDataDir), 'utf8'))
    : { attempts: {} };

/** The notes that are due for auto-backup. */
export const pendingOrgBackups = (userDataDir: string): string[] =>
  Object.keys(readState(userDataDir).pending ?? {});

/** Make a note due, as processing a new recording does while signed in. */
export function markPendingOrgBackup(
  userDataDir: string,
  summaryFile: string,
  adapterUrl: string,
  orgId = 'org-e2e',
) {
  const state = readState(userDataDir);
  state.pending = {
    ...state.pending,
    [summaryFile]: { since: new Date().toISOString(), adapter_url: adapterUrl, org_id: orgId },
  };
  writeFileSync(statePath(userDataDir), JSON.stringify(state));
}
