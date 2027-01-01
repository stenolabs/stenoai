/**
 * Module-scoped state shared between MeetingDetail (classic) and
 * MeetingDetailV2 (new design). Keeping it here means:
 *   - title-regen spinners survive cross-component navigation (classic → v2)
 *   - partial streaming text restores when remounting either variant
 *   - toggling the design flag mid-session doesn't drop pending IPC promises
 */

import type { NoteGenerationErrorCode } from './noteGenerationError';

export type StreamPhase = 'idle' | 'analyzing' | 'generating' | 'done';

export interface StreamState {
  text: string;
  phase: StreamPhase;
}

export const streamCache = new Map<string, StreamState>();
/** Why the automatic summary of a finished recording failed, by note. The note
 *  is often opened only after that event (from the Processing screen or later),
 *  so MeetingDetail reads the cause from here. Not kept across a restart. */
export const summaryFailures = new Map<string, NoteGenerationErrorCode>();
export const pendingTitleRegens = new Map<string, Promise<void>>();
