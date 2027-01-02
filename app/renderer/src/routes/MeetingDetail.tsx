import { t } from '@/i18n';
import * as React from 'react';
// Serialises the report markdown to an HTML string for the branded PDF, using
// the same NoteMarkdown renderer the detail view renders on screen.
import { renderToStaticMarkup } from 'react-dom/server';
import {
  Calendar as CalendarIcon,
  Check,
  ChevronDown,
  ChevronLeft,
  Clock,
  CloudOff,
  Copy,
  Download,
  FileDown,
  FileText,
  Mail,
  PackageOpen,
  Folder as FolderIcon,
  Globe,
  MoreHorizontal,
  Mic,
  PencilLine,
  RefreshCw,
  Share,
  Trash2,
  Users,
} from 'lucide-react';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as SelectPrimitive from '@radix-ui/react-select';
import { MeetingsShell } from '@/components/MeetingsShell';
import { SpeakerReviewPanel } from '@/components/SpeakerReviewPanel';
import { SuggestedActions } from '@/components/actions/SuggestedActions';
import { ObsidianNotice } from '@/components/ObsidianNotice';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
} from '@/components/ui/select';
import {
  useMeeting,
  useReprocessMeeting,
  useRetranscribeMeeting,
  useKeptRecordings,
  useRecordingAvailable,
  useDeleteMeeting,
  useGenerateReport,
  useSetActiveReport,
  useDeleteReport,
  useUpdateUserNotes,
  meetingsKeys,
} from '@/hooks/useMeetings';
import { useTemplates } from '@/hooks/useTemplates';
import {
  useOrgSession,
  useShareToOrg,
  useOrgBackupState,
  useUnshareFromOrgBySummary,
} from '@/hooks/useOrg';
import { UI_LOCALE, SYSTEM_HOUR12 } from '@/lib/locale';
import {
  keepNoteGenerationCause,
  noteGenerationErrorCode,
  noteGenerationErrorFromResult,
  noteGenerationErrorMessage,
  isRetranscribeError,
  type NoteGenerationErrorCode,
} from '@/lib/noteGenerationError';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogClose,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import {
  useFolders,
  useAddMeetingToFolder,
  useRemoveMeetingFromFolder,
  useCreateFolder,
} from '@/hooks/useFolders';
import { useActiveMeeting } from '@/lib/askBarContext';
import { ipc, type ActionConnection, type Meeting, type Report, type Template } from '@/lib/ipc';
import { buildTranscriptBundle, defaultExportFilename } from '@/lib/transcriptBundle';
import type { StructuredNoteSections } from '@/lib/notesCopy';
import { buildNotesMarkdown } from '@/lib/notesMarkdown';
import { buildNotesHtml, hasNotesContent } from '@/lib/notesPdf';
import {
  buildEmailText,
  buildNotesClipboardHtml,
  buildSlackMrkdwn,
  reportAsMarkdown,
  shareTitle,
  type ShareTextReport,
} from '@/lib/noteShareText';
import { actionsKeys, useActionsOverview } from '@/hooks/useActions';
import { actionErrorMessage } from '@/lib/actionErrors';
import { BRAND_LOGOS, MULTICOLOR_LOGOS } from '@/routes/connect/brandLogos';
import { ResultError, unwrap } from '@/lib/result';
import { cn } from '@/lib/utils';
import { navigate, setNavigationGuard } from '@/lib/router';
import { NoteMarkdown, ReportProperties, splitFrontmatter, stripReasoning } from '@/lib/markdown';
import {
  PROPERTIES_OPEN_KEY,
  PROPERTIES_PANEL_ID,
  PropertiesToggle,
  useStoredFlag,
} from '@/components/ReportPropertiesDisclosure';
import { asStringArray } from '@/lib/completionNotification';
import { pendingTitleRegens, streamCache, summaryFailures, type StreamPhase } from '@/lib/meetingDetailState';
import { useReprocessBridge } from '@/hooks/reprocessBridgeStore';
import { useRecording } from '@/hooks/useRecording';
import { useAutoSummarizeSetting } from '@/hooks/useSettings';
import type { NoteDraft } from '@/lib/noteDraft';
import { isEditableNoteFile, noteEditLock } from '@/lib/noteEditability';
import {
  IDLE_SAVE_STATE,
  InlineNote,
  hasCachedNoteDraft,
  type InlineEditorHandle,
  type InlineSaveState,
} from './InlineNote';
import { InlineReport } from './InlineReport';
import { renameByHand } from '@/hooks/liveDraftStore';

import { MEETING_TRANSFER_COPY, useExportMeetingPackage } from '@/hooks/useMeetingTransfer';

const LAST_OPENED_KEY = 'steno-last-opened-meeting';

// The `…` popover's entry markup, lifted to a constant so the Share menu is
// visually the same control rather than a near-copy that drifts from it. Both
// popovers are plain `Popover` + buttons (no roving focus); giving them
// keyboard navigation is an improvement to that shared pattern, not part of the
// Share menu.
const MENU_ENTRY_CLASS =
  'flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-[color:var(--surface-hover)] disabled:opacity-50';

// Group separator inside the Share menu. aria-hidden with role="none": it is
// pure visual grouping, and a `separator` role in a popover that is not a real
// menu would announce structure the keyboard cannot navigate.
function MenuDivider() {
  return (
    <div
      role="none"
      aria-hidden="true"
      className="mx-2 my-1 h-px"
      style={{ background: 'var(--border-subtle)' }}
    />
  );
}

// A menu-sized brand mark for the "Send to" entries: Slack in its own colours,
// Notion in ink. Decorative; the entry's label names the destination.
function MenuBrandMark({ brand }: { brand: 'slack' | 'notion' }) {
  if (brand === 'slack') {
    const logo = MULTICOLOR_LOGOS.slack;
    return (
      <svg viewBox={logo.viewBox} className="size-[13px] shrink-0" aria-hidden>
        {logo.paths.map((p) => (
          <path key={p.fill} d={p.d} fill={p.fill} />
        ))}
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" className="size-[13px] shrink-0" aria-hidden>
      <path d={BRAND_LOGOS.notion.path} fill="var(--fg-1)" />
    </svg>
  );
}

// In-flight key of the built-in email draft (Notion keys carry the connection id).
const EMAIL_SEND_KEY = 'email';

// Small-caps group label inside the Share menu ("Send to").
function MenuGroupLabel({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="px-3 pb-1 pt-1.5 text-[10.5px] font-semibold uppercase tracking-[0.14em]"
      style={{ color: 'var(--fg-2)' }}
    >
      {children}
    </div>
  );
}

// Cross-process sentinel: the export-transcript handler returns this exact error
// when the user dismisses the save dialog, which we treat as a silent no-op
// rather than a failure. Must match the producers' value (app/ipc-sentinels.js,
// mirrored in the mock IPC) and app/docs/ipc-contract.md — the renderer is bundled
// separately and can't require that CJS module, so the contract doc is the source
// of truth that keeps them aligned.
const EXPORT_CANCELED_ERROR = 'canceled';

// The note-snapshot sidecar records which sections were edited by their storage
// keys (`action_items`). A confirm dialog has to name them the way the note
// editor does, in the order the note lays them out, so the user recognises what
// is about to be replaced.
const SECTION_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['summary', 'Summary'],
  ['discussion_areas', 'Key topics'],
  ['key_points', 'Key points'],
  ['action_items', 'Action items'],
  ['participants', 'Participants'],
];

/** `action_items` -> `Action items`, for a key this version has no label for.
 *  A newer app version can record a section this one doesn't know about; naming
 *  it readably is better than printing a raw key, and far better than declining
 *  to warn at all. */
function humaniseFieldKey(field: string): string {
  const words = field.replace(/_/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : field;
}

/** The human names of the note sections the user has edited, in the order the
 *  note shows them (not the order the sidecar accumulated them). Empty for
 *  every "nothing was edited" shape (absent, null, empty, or not an array),
 *  because a confirm on a note with no edits to lose is worse than none. */
export function describeEditedSections(editedFields: string[] | undefined | null): string[] {
  if (!Array.isArray(editedFields) || editedFields.length === 0) return [];
  const known = SECTION_LABELS.filter(([key]) => editedFields.includes(key)).map(
    ([, label]) => label
  );
  const knownKeys = new Set(SECTION_LABELS.map(([key]) => key));
  const unknown = editedFields
    .filter((f) => typeof f === 'string' && !knownKeys.has(f))
    .map(humaniseFieldKey);
  return [...known, ...[...new Set(unknown)]];
}

/** "Summary", "Summary and Action items", "Summary, Key points and Action items". */
function formatSectionList(labels: string[]): string {
  if (labels.length <= 1) return labels[0] ?? '';
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

interface MeetingDetailProps {
  summaryFile: string;
}

export function MeetingDetail({ summaryFile }: MeetingDetailProps) {
  const meeting = useMeeting(summaryFile);
  useActiveMeeting(summaryFile, meeting.data?.session_info.name ?? null);

  React.useEffect(() => {
    if (meeting.data) {
      localStorage.setItem(LAST_OPENED_KEY, summaryFile);
    }
  }, [meeting.data, summaryFile]);

  return (
    <MeetingsShell activeSummaryFile={summaryFile}>
      {meeting.isLoading || (meeting.isFetching && !meeting.data) ? (
        <div className="flex min-h-[40vh] items-center justify-center text-[color:var(--fg-2)]">
          {t('meeting.loading')}
        </div>
      ) : meeting.isError ? (
        <div className="space-y-4 text-center">
          <h1 className="mv-title">{t('meeting.loadError.title')}</h1>
          <p className="text-[17px] leading-[1.55]" style={{ color: 'var(--fg-2)' }}>
            {(meeting.error as Error)?.message ?? t('meeting.loadError.fallback')}
          </p>
          <button type="button" className="mv-chip" onClick={() => navigate('/meetings')}>
            {t('meeting.backToMeetings')}
          </button>
        </div>
      ) : !meeting.data ? (
        <div className="space-y-4 text-center">
          <h1 className="mv-title">{t('meeting.notFound.title')}</h1>
          <p className="text-[17px] leading-[1.55]" style={{ color: 'var(--fg-2)' }}>
            {t('meeting.notFound.detail')}
          </p>
          <button type="button" className="mv-chip" onClick={() => navigate('/meetings')}>
            {t('meeting.backToMeetings')}
          </button>
        </div>
      ) : (
        <DetailContent key={summaryFile} meeting={meeting.data} routeSummaryFile={summaryFile} />
      )}
    </MeetingsShell>
  );
}

function DetailContent({
  meeting,
  routeSummaryFile,
}: {
  meeting: Meeting;
  /** The summaryFile as it appears in the route — the same identity
   *  useActiveMeeting registers as activeSummaryFile. Can differ from
   *  info.summary_file when the storage path crosses a symlink (macOS
   *  /var → /private/var, custom storage dirs): the backend realpaths,
   *  the route doesn't. Anything compared against activeSummaryFile
   *  (the reprocess bridge) must use THIS identity; anything talking to
   *  the backend keeps info.summary_file. */
  routeSummaryFile: string;
}) {
  const info = meeting.session_info;
  const summaryFile = info.summary_file;
  const date = formatDetailDate(info);
  const duration = formatDuration(info.duration_seconds);
  const [copied, setCopied] = React.useState(false);
  // Surfaces a refused delete (e.g. main's busy-guard while the note is
  // recording/processing). Without the old confirm dialog there is no other
  // place for that failure to show, so it must not stay silent.
  const [deleteError, setDeleteError] = React.useState<string | null>(null);
  const deleteMeeting = useDeleteMeeting();
  const reprocess = useReprocessMeeting();
  const retranscribe = useRetranscribeMeeting();
  // Re-transcribe (#266) is only offered when the source recording still exists
  // on disk (keep-recordings was on) — otherwise re-running ASR is impossible.
  const recordingAvailable = useRecordingAvailable(summaryFile);
  const keptRecordings = useKeptRecordings(summaryFile);
  // Whether this processing note will get notes generated after transcription.
  // Defaults to true (config default) while the setting loads, so the copy
  // doesn't flash the transcript-only wording for the common auto-on case.
  const willGenerateNotes = useAutoSummarizeSetting().data ?? true;
  const [retranscribeOpen, setRetranscribeOpen] = React.useState(false);
  // Where focus goes back when the dialog closes: the card's button. The
  // menu entry closes with its menu, so there is nothing to return to.
  const retranscribeReturnRef = React.useRef<HTMLElement | null>(null);
  const generateReport = useGenerateReport();
  const setActiveReport = useSetActiveReport();
  const deleteReport = useDeleteReport();
  const { templates } = useTemplates();
  const orgSession = useOrgSession();
  const shareToOrg = useShareToOrg();
  const backupState = useOrgBackupState(orgSession.data?.signedIn ? summaryFile : null);
  const unshareFromOrg = useUnshareFromOrgBySummary();
  const [unshareOpen, setUnshareOpen] = React.useState(false);
  const [shareError, setShareError] = React.useState<string | null>(null);

  const isShared = backupState.data?.shared ?? false;
  const isSharing = shareToOrg.isPending;
  const isUnsharing = unshareFromOrg.isPending;
  // A persisted upload failure on a note that never landed — surfaced as a
  // "Backup failed · Retry" affordance so an auto-backup that silently failed
  // (e.g. behind a corporate proxy) is visible and one-click retryable.
  const backupFailed = !isShared && Boolean(backupState.data?.failed_at);
  const backupError = backupState.data?.error ?? null;

  const onShareToOrg = async () => {
    setShareError(null);
    const title = meeting.session_info.name || t('meeting.untitledNote');
    // Body = structured summary markdown (same as local detail page).
    // Transcript ships as a separate S3 artifact so the org viewer can
    // toggle it via the side panel rather than rendering it inline below
    // the summary. Diarised text (with [You]/[Others] tags) is preferred
    // when available so the org viewer gets the speaker-attributed view.
    const body = composeShareBody(meeting);
    const transcript = pickTranscriptForShare(meeting);
    try {
      await shareToOrg.mutateAsync({ title, body, transcript, visibility: 'org', summaryFile });
      // Successful share — useShareToOrg invalidates the backup-state
      // query, so the button flips to "Unshare" on the next render.
    } catch (e) {
      setShareError(e instanceof Error ? e.message : String(e));
    }
  };

  const onUnshareFromOrg = async () => {
    setShareError(null);
    try {
      await unshareFromOrg.mutateAsync(summaryFile);
      setUnshareOpen(false);
    } catch (e) {
      setShareError(e instanceof Error ? e.message : String(e));
    }
  };
  const [titleRegening, setTitleRegening] = React.useState(() =>
    pendingTitleRegens.has(summaryFile)
  );
  const [prevSummaryFile, setPrevSummaryFile] = React.useState(summaryFile);
  if (summaryFile !== prevSummaryFile) {
    setPrevSummaryFile(summaryFile);
    setTitleRegening(pendingTitleRegens.has(summaryFile));
  }

  const [isEditingTitle, setIsEditingTitle] = React.useState(false);
  const [titleError, setTitleError] = React.useState<string | null>(null);
  const titleEditRef = React.useRef<HTMLSpanElement>(null);
  // Set when the title edit ends from the keyboard (Enter or Escape): the
  // edit field is replaced by the title button, and the button, also the one
  // remounted after a rename, takes focus back so Tab continues from there.
  // Cleared once focus leaves the title.
  const refocusTitleRef = React.useRef(false);
  const titleButtonRef = React.useCallback((el: HTMLSpanElement | null) => {
    if (el && refocusTitleRef.current) el.focus();
  }, []);

  React.useEffect(() => {
    const pending = pendingTitleRegens.get(summaryFile);
    if (!pending) return;
    let cancelled = false;
    pending.finally(() => {
      if (!cancelled) setTitleRegening(false);
    });
    return () => {
      cancelled = true;
    };
  }, [summaryFile]);

  React.useEffect(() => {
    if (isEditingTitle) refocusTitleRef.current = false;
    if (isEditingTitle && titleEditRef.current) {
      const el = titleEditRef.current;
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
  }, [isEditingTitle]);

  const [titleKey, setTitleKey] = React.useState(0);
  const prevNameRef = React.useRef(info.name);
  React.useEffect(() => {
    if (info.name !== prevNameRef.current) {
      prevNameRef.current = info.name;
      setTitleKey((k) => k + 1);
      setTitleRegening(false);
      setTitleError(null);
    }
  }, [info.name]);

  const cached = streamCache.get(summaryFile);
  const [streamText, setStreamText] = React.useState(cached?.text ?? '');
  const [streamPhase, setStreamPhase] = React.useState<StreamPhase>(cached?.phase ?? 'idle');
  const [chunkProgress, setChunkProgress] = React.useState<{ step: number; total: number } | null>(
    null
  );
  const [reprocessError, setReprocessError] = React.useState<NoteGenerationErrorCode | null>(
    info.notes_generated === false
      ? summaryFailures.get(routeSummaryFile) ?? summaryFailures.get(summaryFile) ?? null
      : null
  );
  const reprocessFailed = reprocessError !== null;
  // Error-code fallback for the message lookup below. Hoisted out of JSX so the
  // i18n gate does not read the code as user-facing copy.
  const reprocessErrorCode: NoteGenerationErrorCode = reprocessError ?? 'generation_failed';
  const qc = useQueryClient();

  // Inline note editing: the note is always editable while nothing else is
  // writing it (see noteEditability.ts). Whichever inline editor is mounted
  // (the Standard note or a template report) registers here, so everything
  // that leaves the view or rebuilds the note can flush its autosave first.
  const editorRef = React.useRef<InlineEditorHandle | null>(null);
  const [saveState, setSaveState] = React.useState<InlineSaveState>(IDLE_SAVE_STATE);
  // Something on screen is not on disk yet (pending, in flight, failed, or
  // text that cannot be saved as it stands). Exports read the saved note, so
  // they wait for it.
  const noteUnsaved =
    saveState.invalid ||
    saveState.status === 'pending' ||
    saveState.status === 'saving' ||
    saveState.status === 'error';
  // Where the user tried to go when the unsaved draft could not be written
  // (invalid text, or a failed save). Non-null opens the discard confirmation.
  const [pendingRoute, setPendingRoute] = React.useState<string | null>(null);
  /** Write any pending inline edit. False when it could not be written. */
  const flushEdits = React.useCallback(
    async () => (editorRef.current ? editorRef.current.flush() : true),
    []
  );
  /** Run `action` once any unsaved inline edit is on disk; synchronously when
   *  there is none (so the rebuild guards keep their same-tick re-entrancy
   *  check), and not at all when it cannot be written - the editor then shows
   *  why, and nothing rebuilds over text the user still has on screen. */
  const afterEditsSaved = React.useCallback((action: () => void) => {
    const editor = editorRef.current;
    if (!editor || !editor.hasUnsaved()) {
      action();
      return;
    }
    void editor.flush().then((ok) => {
      if (ok) action();
    });
  }, []);

  // Report switch: null = the structured Standard summary, otherwise the id of
  // a generated report in meeting.reports. Seeded from the meeting's persisted
  // active_report so reopening a note lands on whatever was last viewed.
  const reports = meeting.reports ?? [];
  const [activeReportId, setActiveReportId] = React.useState<string | null>(
    meeting.active_report ?? null
  );
  const [prevMeetingReport, setPrevMeetingReport] = React.useState<string | null>(
    meeting.active_report ?? null
  );
  if ((meeting.active_report ?? null) !== prevMeetingReport) {
    setPrevMeetingReport(meeting.active_report ?? null);
    setActiveReportId(meeting.active_report ?? null);
  }
  const activeReport = activeReportId
    ? (reports.find((r) => r.id === activeReportId) ?? null)
    : null;
  // When a report generation finishes, summaryComplete fires for THIS meeting
  // and we want to land on the freshly-created report. The IPC stream doesn't
  // carry the new report id, so we flag "the active stream is a report" and,
  // on complete, refetch + adopt the meeting's refreshed active_report.
  const generatingReportRef = React.useRef(false);

  React.useEffect(() => {
    streamCache.set(summaryFile, { text: streamText, phase: streamPhase });
  }, [summaryFile, streamText, streamPhase]);

  React.useEffect(() => {
    const sessionName = info.name;
    const offChunk = ipc().on.summaryChunk((e) => {
      if (e.summaryFile !== summaryFile) return;
      // Promote from idle too (not just analyzing): an instant-stop note's
      // first-ever summary streams in with no prior reprocess to seed
      // 'analyzing', so without idle→generating the StreamingView (gated on
      // phase !== 'idle') would never render and the summary would silently
      // pop in only at completion. Chunks are summaryFile-filtered, so this
      // can't fire for the wrong note; auto-off sends no chunks, so it no-ops.
      setStreamPhase((prev) => (prev === 'analyzing' || prev === 'idle' ? 'generating' : prev));
      setStreamText((prev) => prev + e.chunk);
    });
    // The streamed text was cut off and is not kept. Only the text goes: the
    // phase stays, because the job still owns the note until it completes.
    const offDiscarded = ipc().on.summaryDiscarded((e) => {
      if (e.summaryFile !== summaryFile) return;
      setChunkProgress(null);
      setStreamText('');
    });
    const offComplete = ipc().on.summaryComplete((e) => {
      if (e.summaryFile !== summaryFile) return;
      if (!e.success) {
        setStreamPhase('idle');
        setChunkProgress(null);
        if (e.report) {
          // A failed report generation is not a reprocess/model-memory failure.
          // Keyed on the event's `report` flag (not the local ref) so it's
          // correct regardless of summary-complete vs processing-complete order.
          generatingReportRef.current = false;
          setStreamText('');
          streamCache.delete(summaryFile);
        } else {
          setStreamText('');
          streamCache.delete(summaryFile);
          setReprocessError((previous) => keepNoteGenerationCause(previous, e.error_code));
        }
        return;
      }
      setStreamPhase('done');
      if (!e.report) setReprocessError(null);
      // Report generation reuses the summary stream. On success, refetch this
      // meeting so reports[]/active_report refresh, then land on the new report
      // (the backend marks it active) once the fresh detail payload arrives.
      if (generatingReportRef.current) {
        generatingReportRef.current = false;
        void qc.invalidateQueries({ queryKey: meetingsKeys.detail(summaryFile) }).then(() => {
          const fresh = qc.getQueryData<Meeting>(meetingsKeys.detail(summaryFile));
          if (fresh?.active_report) setActiveReportId(fresh.active_report);
        });
        setChunkProgress(null);
        setTimeout(() => {
          setStreamText('');
          setStreamPhase('idle');
          streamCache.delete(summaryFile);
        }, 400);
      }
    });
    const offProcessing = ipc().on.processingComplete((e) => {
      // Scope on summaryFile (unique) when the event carries one — the display
      // name is shareable, so two same-named notes would otherwise clear each
      // other's stream state mid-run (re-transcribe lengthens the job, widening
      // the race). Fall back to the sessionName match only when the event has no
      // summaryFile (the plain recording pipeline may emit none). Mirrors how the
      // chunk/progress handlers above guard on summaryFile.
      if (e.summaryFile) {
        if (e.summaryFile !== summaryFile) {
          // Started from the "Transcript ready" message, which knows the note
          // by its route. That run does not stream here, but its result counts.
          if (e.summaryFile === routeSummaryFile && !e.report) {
            setReprocessError(
              e.success && !e.error_code ? null : noteGenerationErrorCode(e.error_code)
            );
          }
          return;
        }
      } else if (e.sessionName !== sessionName) {
        return;
      }
      setChunkProgress(null);
      if (!e.success) {
        setStreamPhase('idle');
        if (e.report) {
          // Terminal event of a failed report generation (e.g. non-zero exit
          // with no STREAM_ERROR). Roll back without the reprocess banner.
          generatingReportRef.current = false;
          setStreamText('');
          streamCache.delete(summaryFile);
        } else {
          setStreamText('');
          streamCache.delete(summaryFile);
          setReprocessError((previous) => keepNoteGenerationCause(previous, e.error_code));
        }
        return;
      }
      void qc.invalidateQueries({ queryKey: meetingsKeys.all });
      setTimeout(() => {
        setStreamText('');
        setStreamPhase('idle');
        streamCache.delete(summaryFile);
      }, 400);
    });
    const offProgress = ipc().on.processingProgress((e) => {
      // Ignore progress from a different meeting's concurrent reprocess — without
      // this scope check this view would render another meeting's map/reduce step.
      // Scoped on summaryFile (unique) rather than the display name (shareable).
      if (e.summaryFile !== summaryFile) return;
      const mapMatch = e.line.match(/^PROGRESS:summarize:(\d+)\/(\d+)$/);
      if (mapMatch) {
        setChunkProgress({ step: parseInt(mapMatch[1]), total: parseInt(mapMatch[2]) });
      } else if (e.line === 'PROGRESS:summarize:reducing') {
        setChunkProgress(null);
      }
    });
    // Instant transcript: the early note (from the live transcript) was saved
    // mid-job, or its summary failed and the full pass will stream one. Drop
    // the early stream and show the note as it now is on disk.
    const offNoteUpdated = ipc().on.noteUpdated((e) => {
      if (e.summaryFile !== summaryFile) return;
      setChunkProgress(null);
      void qc.invalidateQueries({ queryKey: meetingsKeys.all }).then(() => {
        setStreamText('');
        setStreamPhase('idle');
        streamCache.delete(summaryFile);
      });
    });
    return () => {
      offChunk();
      offDiscarded();
      offComplete();
      offProcessing();
      offProgress();
      offNoteUpdated();
    };
  }, [info.name, summaryFile, routeSummaryFile, qc]);

  // Non-Standard templates only — the locked `standard` template drives the
  // structured summary, not an on-demand report.
  const reportTemplates = templates.filter((t) => !t.locked);

  const onGenerateReport = (templateId: string) =>
    afterEditsSaved(() => generateReportNow(templateId));
  const generateReportNow = (templateId: string) => {
    // A new title does not touch the reports.
    if (rebuildInFlight(pendingTitleRegens.has(summaryFile))) return;
    setStreamText('');
    setStreamPhase('analyzing');
    setChunkProgress(null);
    setReprocessError(null);
    generatingReportRef.current = true;
    streamCache.set(summaryFile, { text: '', phase: 'analyzing' });
    generateReport.mutate(
      { summaryFile, templateId },
      {
        // Failures before the first stream event (e.g. the backend never starts
        // streaming) won't emit summary-complete, so roll the UI back here instead
        // of stranding it in the analyzing state.
        onError: () => {
          generatingReportRef.current = false;
          setStreamPhase('idle');
          setStreamText('');
          setChunkProgress(null);
          streamCache.delete(summaryFile);
        },
      }
    );
  };

  // Which sections of this note the user has edited since it was generated, as
  // main read them from the `_original.json` sidecar. Every path that rebuilds
  // the note replaces these, so each one asks first. Empty whenever there is
  // nothing to lose (no sidecar, an unreadable one, or an unedited note), which
  // is what keeps the confirm off notes it would only teach people to dismiss.
  const editedSections = React.useMemo(
    () => describeEditedSections(meeting.edited_fields),
    [meeting.edited_fields]
  );
  const hasNoteEdits = editedSections.length > 0;
  const editedSectionsText = formatSectionList(editedSections);
  const [confirmRegenerate, setConfirmRegenerate] = React.useState(false);

  // Synchronous re-entrancy guard (#313 review): the floating dock button's
  // disabled state arrives one commit late (published via effect to the
  // reprocess bridge), so a fast double-click there could fire two
  // overlapping `reprocess` jobs for the same file - main.js deliberately
  // allows concurrent jobs across files and has no same-file dedupe.
  // streamCache is a module-level Map written synchronously by the starters
  // below, so it can't lag the way state/props can.
  //
  // Every rebuild entry point flushes the inline editor's autosave BEFORE it
  // gets here (startReprocess / startRetranscribe / onGenerateReport), so a
  // rebuild never starts with an unsaved draft that a later save would write
  // over the regenerated note. Once the stream starts the editor unmounts
  // (noteEditLock 'streaming').
  const rebuildInFlight = (ignoreQueue = false) => {
    const cached = streamCache.get(summaryFile);
    return (
      // The processing pipeline still owns this note (placeholder or early
      // note being refined); its final write would race a rebuild.
      backgroundWriterActive ||
      // Started elsewhere, for example from the "Transcript ready" message.
      // Counts a new title as well.
      (!ignoreQueue && reprocessingThisNote) ||
      reprocess.isPending ||
      streamPhase !== 'idle' ||
      cached?.phase === 'analyzing' ||
      cached?.phase === 'generating'
    );
  };

  const runReprocess = () => {
    // Re-checked here and not only at the entry points: the confirm dialog puts
    // an arbitrary amount of user time between the click and this call, and a
    // background job for this note can start in that window.
    if (rebuildInFlight()) return;
    setStreamText('');
    setStreamPhase('analyzing');
    setChunkProgress(null);
    setReprocessError(null);
    summaryFailures.delete(routeSummaryFile);
    summaryFailures.delete(summaryFile);
    streamCache.set(summaryFile, { text: '', phase: 'analyzing' });
    reprocess.mutate(
      { summaryFile, regenTitle: false, name: info.name },
      {
        // A rejection here means the IPC call itself failed (e.g. the backend
        // never spawned) BEFORE any processing-complete/summary-complete event
        // could fire to roll the UI back — without this the analyzing/streaming
        // state would be stuck forever with no way to retry (mirrors
        // onGenerateReport's onError below).
        onError: (error) => {
          setStreamPhase('idle');
          setStreamText('');
          setChunkProgress(null);
          streamCache.delete(summaryFile);
          setReprocessError((previous) => keepNoteGenerationCause(previous, noteGenerationErrorFromResult(error)));
        },
      }
    );
  };

  // The single entry point for "rebuild this note from the transcript". The
  // header icon, the retry banner and the floating GenerateNotesBar all come
  // through here, so the guard lives here rather than on each click handler:
  // one of those three is not even in this component's tree.
  const startReprocess = (): void => {
    if (rebuildInFlight()) return;
    // An unsaved inline edit is written first; if it cannot be (invalid text,
    // or the write failed) the rebuild does not start and the editor says why.
    if (editorRef.current?.hasUnsaved()) {
      afterEditsSaved(startReprocess);
      return;
    }
    // hasNoteEdits comes from the last render; an edit written by the flush
    // above (or earlier in this visit) has not reached it yet.
    if (hasNoteEdits || editorRef.current?.savedEditsThisSession()) {
      setConfirmRegenerate(true);
      return;
    }
    runReprocess();
  };

  // Re-transcribe (#266): re-run ASR on the source recording with the current
  // settings, then re-summarise. Reuses the SAME streaming UI as reprocess —
  // the backend drives summary-chunk/-complete keyed by summaryFile — so we only
  // swap which mutation fires. Transcription is silent (no CHUNK), so the view
  // stays in "analyzing" until summarisation streams, matching reprocess's
  // pre-first-chunk state. Mirrors startReprocess's re-entrancy guard + onError.
  // It rewrites the note too, so it discards edits exactly like a reprocess:
  // its existing confirm below carries the warning instead of stacking a second
  // dialog on top of it.
  const startRetranscribe = (): void => {
    if (retranscribe.isPending || rebuildInFlight()) return;
    if (editorRef.current?.hasUnsaved()) {
      afterEditsSaved(startRetranscribe);
      return;
    }
    setStreamText('');
    setStreamPhase('analyzing');
    setChunkProgress(null);
    setReprocessError(null);
    summaryFailures.delete(routeSummaryFile);
    summaryFailures.delete(summaryFile);
    streamCache.set(summaryFile, { text: '', phase: 'analyzing' });
    retranscribe.mutate(
      { summaryFile, name: info.name },
      {
        // A rejection means the IPC/backend failed (e.g. RETRANSCRIBE_NO_AUDIO,
        // or ASR crashed) BEFORE a summary-complete could roll the UI back —
        // surface the shared reprocess failure affordance. Same as startReprocess.
        onError: (error) => {
          setStreamPhase('idle');
          setStreamText('');
          setChunkProgress(null);
          streamCache.delete(summaryFile);
          setReprocessError((previous) => keepNoteGenerationCause(previous, noteGenerationErrorFromResult(error)));
        },
      }
    );
  };

  // Persist the choice so it survives navigation (B1 review: active_report not
  // persisted). `null` selects the structured Standard summary → 'standard'.
  const onSelectReport = (id: string | null) => {
    setActiveReportId(id);
    setActiveReport.mutate({ summaryFile, reportId: id ?? 'standard' });
  };

  const onDeleteReport = (reportId: string) => {
    if (activeReportId === reportId) setActiveReportId(null);
    deleteReport.mutate({ summaryFile, reportId });
  };

  // My notes tab: an always-available editable notes layer, independent of
  // the summary. Persists to the `## User Notes` section (autosave). Local
  // state resets per meeting because DetailContent is keyed by summaryFile.
  const hasUserNotes = Boolean((meeting.user_notes ?? '').trim());
  const [tab, setTab] = React.useState<'summary' | 'notes'>(() =>
    meeting.steno_transfer && !meeting.summary?.trim() && hasUserNotes ? 'notes' : 'summary'
  );

  const [copiedTranscript, setCopiedTranscript] = React.useState(false);
  const [exportError, setExportError] = React.useState<string | null>(null);
  // Built once per meeting — the transcript can be large, and it's read on every
  // render for the buttons' disabled state as well as in both handlers.
  const transcriptBundle = React.useMemo(() => buildTranscriptBundle(meeting), [meeting]);

  // Await the write and only flip to "Copied" once it actually succeeds — a
  // rejected clipboard (permission denied, no focus) must not show a false
  // success. The transcript bundle is large and the only thing a user pastes
  // into an LLM, so a silent miscopy is worse here than for the small notes copy.
  // Returns whether the copy actually landed, so the Share menu only
  // self-closes on success and a failure keeps the error line in view.
  const copyTranscriptForAi = async () => {
    if (!transcriptBundle) return false;
    setExportError(null);
    try {
      await navigator.clipboard.writeText(transcriptBundle);
      setCopiedTranscript(true);
      setTimeout(() => setCopiedTranscript(false), 1500);
      return true;
    } catch (error) {
      setExportError(t('meeting.copyTranscriptFailed', { error: getErrorMessage(error) }));
      return false;
    }
  };

  // Save writes a file, which can genuinely fail — so unlike the copy paths we
  // surface a real failure. A user-cancelled dialog is not an error (the handler
  // returns error: EXPORT_CANCELED_ERROR) and stays silent.
  const saveTranscript = async () => {
    if (!transcriptBundle) return;
    setExportError(null);
    try {
      const res = await ipc().meetings.exportTranscript(
        defaultExportFilename(meeting),
        transcriptBundle
      );
      if (!res.success && res.error !== EXPORT_CANCELED_ERROR) {
        setExportError(
          t('meeting.saveTranscriptFailed', { error: res.error || t('meeting.unknownError') })
        );
      }
    } catch (error) {
      setExportError(t('meeting.saveTranscriptFailed', { error: getErrorMessage(error) }));
    }
  };

  // All Standard note exports share the same saved language and sections.
  // Strip reasoning blocks as in the rendered view.
  const noteSections = React.useMemo<StructuredNoteSections>(() => {
    const meta = [formatDetailDate(info), formatDuration(info.duration_seconds)]
      .filter(Boolean)
      .join(' · ');
    return {
      name: info.name,
      meta: meta || undefined,
      outputLanguage: info.output_language || info.language,
      summary: meeting.summary ? stripReasoning(meeting.summary) : undefined,
      discussionAreas: asDiscussionAreas(meeting.discussion_areas),
      keyPoints: meeting.key_points ?? [],
      actionItems: asStringArray(meeting.action_items),
      participants: asStringArray(meeting.participants),
    };
  }, [info, meeting]);

  // Whether there is anything worth exporting to PDF — the disabled state only
  // needs this boolean, so the ~45KB branded HTML (base64 font included) is
  // built lazily on click in saveNotesPdf, not on every render. An open report
  // counts on its own: a transcript-only note (auto-summarise off) has no
  // structured sections but can still have a generated report on screen.
  // The OS locale (with region) picks Letter or A4 for the PDF.
  const systemLocale = useQuery({
    queryKey: ['share', 'systemLocale'],
    queryFn: () => ipc().share.systemLocale(),
    staleTime: Infinity,
  });

  // A report can OPEN with YAML frontmatter (a template that asks for it).
  // Markdown has no concept of it, so react-markdown renders the delimiters as
  // a rule and a heading underline (see splitFrontmatter). Split once here,
  // and both the view and the PDF render the same two halves.
  const reportParts = React.useMemo(
    () => splitFrontmatter(activeReport ? stripReasoning(activeReport.content) : ''),
    [activeReport],
  );
  // On screen the properties fold away behind a disclosure (see
  // ReportPropertiesDisclosure); the PDF always has them.
  const [propertiesOpen, toggleProperties] = useStoredFlag(PROPERTIES_OPEN_KEY);

  const canExportNotesPdf = activeReport
    ? Boolean(reportParts.body.trim() || reportParts.properties.length)
    : hasNotesContent(noteSections);

  // The open report as the view renders it, for the PDF and the rich copy.
  const renderedReport = () =>
    activeReport
      ? {
          templateName: activeReport.template_name,
          contentHtml: renderToStaticMarkup(
            <>
              <ReportProperties properties={reportParts.properties} />
              <NoteMarkdown>{reportParts.body}</NoteMarkdown>
            </>,
          ),
        }
      : null;

  // Branded PDF of whichever note is on screen — the open template report when
  // one is selected, otherwise the Standard structured note. The report's
  // markdown is serialised with the SAME renderer the view above uses
  // (react-markdown), so the PDF can't drift from what the user is looking at.
  //
  // Both PDF surfaces go through here — "Save notes as PDF" below and "Share
  // notes as PDF" in the share menu. They are two adjacent actions on the same
  // document, and #426 exists because one of them was left exporting the
  // Standard note while a report was open; a single builder is what keeps them
  // from disagreeing again. Called on click, never on render: the branded shell
  // is ~45KB with its base64 font.
  const buildNotesPdfHtml = () =>
    buildNotesHtml(noteSections, renderedReport(), {
      locale: systemLocale.data || navigator.language,
      exportedAt: new Date(),
      // The chips under the title in the view, as one line: the same
      // formatters and labels, so the PDF says what the screen says. Not the
      // space: a PDF is for others, and the folder's name is the user's own.
      metaLine: [
        noteSections.meta,
        noteSections.participants.length === 0
          ? undefined
          : noteSections.participants.length === 1
            ? t('meeting.participantCount.one', { count: 1 })
            : t('meeting.participantCount.other', { count: noteSections.participants.length }),
      ]
        .filter(Boolean)
        .join(' · '),
    });

  // Hands finished HTML to the export-note-pdf IPC, which rasterises + writes it.
  const saveNotesPdf = async () => {
    if (notesExportBlocked || !canExportNotesPdf) return;
    setExportError(null);
    try {
      const res = await ipc().meetings.exportNotePdf(
        defaultExportFilename(meeting, 'pdf'),
        buildNotesPdfHtml()
      );
      if (!res.success && res.error !== EXPORT_CANCELED_ERROR) {
        setExportError(
          t('meeting.saveNotesFailed', { error: res.error || t('meeting.unknownError') })
        );
      }
    } catch (error) {
      setExportError(t('meeting.saveNotesFailed', { error: getErrorMessage(error) }));
    }
  };

  // Copies whichever note is on screen (the open report, or the Standard
  // note) in two formats at once: text/html, clean semantic markup that Gmail,
  // Outlook, Notion and Google Docs paste as formatted text, and text/plain,
  // the Markdown that Obsidian, GitHub and editors want. Where the rich
  // clipboard API is missing it falls back to the Markdown alone. Returns
  // whether the copy landed, so the menu only self-closes on success.
  const copyNotes = async () => {
    if (notesExportBlocked) return false;
    setExportError(null);
    try {
      const markdown = buildNotesMarkdown(noteSections, reportForExport);
      const html = buildNotesClipboardHtml(noteSections, renderedReport());
      if (typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard.write === 'function') {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob([html], { type: 'text/html' }),
            'text/plain': new Blob([markdown], { type: 'text/plain' }),
          }),
        ]);
      } else {
        await navigator.clipboard.writeText(markdown);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      return true;
    } catch (error) {
      setExportError(t('noteShare.copyFailed', { error: getErrorMessage(error) }));
      return false;
    }
  };

  // The active report, reasoning stripped, in the shape the note builders take.
  // Same selection as copyNotes: whichever note is on screen is what leaves.
  const reportForExport = activeReport
    ? { content: stripReasoning(activeReport.content) }
    : null;

  // Notes exports are off while a summary/report stream is on screen, for the
  // same reason Copy notes is: otherwise the pre-stream note is written out
  // while its replacement is still arriving. The same holds while an inline
  // edit is not saved yet: the exports read the saved note, not the screen.
  // Opening the Share menu flushes the autosave, so this clears in a beat.
  const notesExportBlocked = noteUnsaved || streamPhase !== 'idle';

  // Notes and transcript must not suggest the same filename. Both are .md, and
  // on the share path they land in ONE directory where the second write would
  // silently replace the first - including under an already-open mail draft,
  // whose attachment would then quietly become the other document.
  const notesMarkdownFilename = () =>
    defaultExportFilename(meeting, 'md').replace(/\.md$/, '-notes.md');

  // Markdown export of the note. Needs no main-process code of its own:
  // export-transcript already takes an arbitrary string and filters to .md.
  const saveNotesMarkdown = async () => {
    if (!canExportNotesPdf || notesExportBlocked) return;
    setExportError(null);
    try {
      const res = await ipc().meetings.exportTranscript(
        notesMarkdownFilename(),
        buildNotesMarkdown(noteSections, reportForExport)
      );
      if (!res.success && res.error !== EXPORT_CANCELED_ERROR) {
        setExportError(`Couldn't save notes: ${res.error || 'unknown error'}`);
      }
    } catch (error) {
      setExportError(`Couldn't save notes: ${getErrorMessage(error)}`);
    }
  };

  // The Share menu is controlled so a copy can leave its "Copied" label on
  // screen for a beat before dismissing itself. Inside a menu the old checkmark
  // feedback would vanish with the popover before it registered.
  const [shareOpen, setShareOpen] = React.useState(false);
  const shareCloseTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // Identifies the current menu instance. An auto-close belongs to the instance
  // the copy happened in, and cancelling on open/close is not enough on its own:
  // the transcript copy awaits the clipboard first, so a menu closed and
  // reopened during that await has no timer yet to cancel, and the resolving
  // promise would then schedule one against the new instance. Both the
  // scheduling and the firing therefore check the epoch.
  const shareEpoch = React.useRef(0);
  const cancelShareClose = () => {
    if (shareCloseTimer.current) {
      clearTimeout(shareCloseTimer.current);
      shareCloseTimer.current = null;
    }
  };
  const closeShareAfterCopy = (epoch: number) => {
    if (shareEpoch.current !== epoch) return;
    cancelShareClose();
    shareCloseTimer.current = setTimeout(() => {
      if (shareEpoch.current === epoch) setShareOpen(false);
    }, 800);
  };
  const onShareOpenChange = (open: boolean) => {
    if (open) void flushEdits();
    cancelShareClose();
    shareEpoch.current += 1;
    setShareOpen(open);
  };
  React.useEffect(() => cancelShareClose, []);

  // Is there a native share sheet here at all. A capability answered by the main
  // process, NOT the renderer's isMac: that is a navigator.platform constant
  // frozen at import, so it can neither be flipped at runtime nor exercised in
  // both directions by a test - and the absent branch is the one that keeps
  // Windows from reaching a ShareMenu that does not exist there.
  // `=== true` means an unresolved query counts as false, so the group never
  // flashes in before it is known to exist. Cached across notes: the answer
  // cannot change while the app runs.
  const shareCapability = useQuery({
    queryKey: ['share', 'canShare'],
    queryFn: () => ipc().share.canShare(),
    staleTime: Infinity,
  });
  const canShareToSheet = shareCapability.data === true;

  // Which share is in flight, or null. Unlike the save actions there is no
  // dialog to react to a click: up to 15 seconds pass before the sheet appears,
  // and in that gap everyone clicks a second time. So the clicked entry says so,
  // and only one share may be in flight across all three.
  type ShareEntry = 'notes-pdf' | 'notes-md' | 'transcript';
  const [sharing, setSharing] = React.useState<ShareEntry | null>(null);

  // A non-error outcome worth telling the user about (the PDF fell back to
  // text). Shown under the header like exportError, as a polite status.
  const [shareNotice, setShareNotice] = React.useState<string | null>(null);
  const shareNoticeTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const showShareNotice = (message: string) => {
    setShareNotice(message);
    if (shareNoticeTimer.current) clearTimeout(shareNoticeTimer.current);
    shareNoticeTimer.current = setTimeout(() => setShareNotice(null), 8000);
  };
  React.useEffect(
    () => () => {
      if (shareNoticeTimer.current) clearTimeout(shareNoticeTimer.current);
    },
    []
  );

  const runShare = async (
    entry: ShareEntry,
    kind: 'pdf' | 'text',
    what: 'notes' | 'transcript',
    filename: string,
    payload: string,
    trigger: HTMLElement,
    fallbackText?: string,
  ) => {
    // The disabled attribute already blocks the second click; this is what
    // actually holds if a re-render lands between the click and the state
    // update.
    if (sharing) return;
    // Read the anchor BEFORE the await: the entry re-renders as "Preparing…"
    // and the menu can reflow, so a rectangle read afterwards would point at
    // something else. The sheet is anchored under the clicked entry.
    const rect = trigger.getBoundingClientRect();
    const anchor = { x: Math.round(rect.left), y: Math.round(rect.bottom) };
    setSharing(entry);
    setExportError(null);
    setShareNotice(null);
    try {
      const res = await ipc().share.shareFile(kind, filename, payload, anchor, fallbackText);
      if (!res.success) {
        setExportError(`Couldn't share ${what}: ${res.error || 'unknown error'}`);
      } else if (res.fallback === 'text') {
        // The PDF render failed and the note went to the sheet as text: say
        // so, or the user finds a .txt attachment with no explanation.
        showShareNotice(t('noteShare.sharedAsText'));
      }
    } catch (error) {
      setExportError(`Couldn't share ${what}: ${getErrorMessage(error)}`);
    } finally {
      setSharing(null);
    }
  };

  // ── Send to ─────────────────────────────────────────────────────────
  // The open report in the shape the text builders take, frontmatter apart.
  const shareReport: ShareTextReport | null = activeReport
    ? { templateName: activeReport.template_name, body: reportParts.body, properties: reportParts.properties }
    : null;

  // Copy for Slack: the entry's own label says it landed, then the
  // menu closes, the same feedback the other copies give.
  const [copiedFor, setCopiedFor] = React.useState<'slack' | null>(null);
  const copyFor = async (target: 'slack') => {
    if (notesExportBlocked || !canExportNotesPdf) return false;
    setExportError(null);
    try {
      await navigator.clipboard.writeText(buildSlackMrkdwn(noteSections, shareReport));
      setCopiedFor(target);
      setTimeout(() => setCopiedFor(null), 1500);
      return true;
    } catch (error) {
      setExportError(t('noteShare.copyFailed', { error: getErrorMessage(error) }));
      return false;
    }
  };

  // Connected apps that can take the note: enabled, signed in, allowed by the
  // org, and offering the tool. Nothing shows for a connection that is not set
  // up, so the group only lists places the note can actually go.
  const actionsOverview = useActionsOverview();
  const actionsPolicy = actionsOverview.data?.policy;
  const notionConnections = (actionsOverview.data?.connections ?? []).filter(
    (c) =>
      c.kind === 'notion' &&
      c.enabled &&
      c.status === 'ok' &&
      !c.blockedByPolicy &&
      c.takesNotes
  );
  // Two workspaces must not read the same: a note could go to the wrong one.
  const notionLabel = (connection: ActionConnection) => {
    if (notionConnections.length < 2) return t('noteShare.sendToNotion');
    const account = connection.account ?? '';
    const unique = account && notionConnections.filter((c) => c.account === account).length === 1;
    const number = `#${notionConnections.indexOf(connection) + 1}`;
    return t('noteShare.sendToNotionAccount', {
      account: unique ? account : [account, number].filter(Boolean).join(' '),
    });
  };
  const emailConnection = (actionsOverview.data?.connections ?? []).find(
    (c) => c.kind === 'email' && c.enabled && !c.blockedByPolicy
  );
  const canSendToApps = Boolean(actionsPolicy?.actionsEnabled);
  const canEmailDraft = canSendToApps && Boolean(emailConnection) && actionsPolicy?.emailDraftsAllowed !== false;

  // Which send is in flight, and what the last one did: ran ('sent', the app
  // is "Always allow") or is waiting for approval as a card under the note.
  const myNotesUnsaved = React.useRef(false);
  const onMyNotesUnsaved = React.useCallback((unsaved: boolean) => {
    myNotesUnsaved.current = unsaved;
  }, []);
  const [sendingTo, setSendingTo] = React.useState<string | null>(null);
  const [sentTo, setSentTo] = React.useState<{ key: string; outcome: 'sent' | 'review' } | null>(null);
  const sendToApp = async (
    key: string,
    buildInput: () => Parameters<ReturnType<typeof ipc>['actions']['proposeShare']>[1]
  ) => {
    if (sendingTo || sentTo || notesExportBlocked || !canExportNotesPdf) return;
    // Captured BEFORE the await, as for the copies.
    const epoch = shareEpoch.current;
    setSendingTo(key);
    setExportError(null);
    try {
      const res = await ipc().actions.proposeShare(routeSummaryFile, buildInput());
      if (!res.success) {
        setExportError(
          t('noteShare.sendFailed', {
            error:
              res.error_code === 'note-too-long'
                ? t('noteShare.tooLong')
                : res.error_code === 'invalid-arguments'
                  ? t('noteShare.needsTitleAndText')
                  : actionErrorMessage(new ResultError(res.error || '', res.error_code)),
          })
        );
        return;
      }
      void qc.invalidateQueries({ queryKey: actionsKeys.all });
      // `auto` only says that the app is "Always allow" and it was tried.
      const failed = res.card.status === 'failed';
      const outcome = res.card.status === 'done' ? 'sent' : 'review';
      if (failed) {
        setExportError(
          t('noteShare.sendFailed', {
            error:
              res.card.result?.status === 'needs-auth'
                ? t('actions.error.needsAuth')
                : res.card.result?.detail || t('meeting.unknownError'),
          })
        );
      }
      setSentTo({ key, outcome });
      // The label says what happened, then the menu closes, as for the copies.
      // Until then the entries stay off, so a second click cannot send again.
      setTimeout(() => setSentTo((cur) => (cur?.key === key ? null : cur)), 1200);
      closeShareAfterCopy(epoch);
      if (outcome === 'review') {
        // The card waits under the note: bring it into view once it renders.
        // Not from My notes that are not saved yet: should that fail, they are
        // only on screen.
        if (!myNotesUnsaved.current) setTab('summary');
        setTimeout(() => {
          document
            .querySelector('[data-testid="suggested-actions"]')
            ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 1000);
      }
    } catch (error) {
      setExportError(t('noteShare.sendFailed', { error: getErrorMessage(error) }));
    } finally {
      setSendingTo(null);
    }
  };
  // A placeholder-like name ("TBD") would be refused as a model placeholder,
  // so the meeting date is added to it rather than the send failing.
  const sendTitle = () => shareTitle(info.name || '', formatDetailDate(info) || undefined, t('pdf.untitled'));
  const sendToNotion = (connectionId: string) =>
    sendToApp(`notion:${connectionId}`, () => ({
      target: 'notion',
      connectionId,
      arguments: {
        title: sendTitle(),
        // The note on screen, as PDF and email send it: the open report (its
        // properties and body) or the Standard note. Notion takes the title as
        // the page title, so the body starts after it.
        content: buildNotesMarkdown(
          noteSections,
          shareReport ? { content: reportAsMarkdown(shareReport) } : null
        )
          .replace(/^# .*\n?/, '')
          .trim(),
      },
    }));
  const sendEmailDraft = () =>
    sendToApp(EMAIL_SEND_KEY, () => ({
      target: 'email',
      arguments: {
        subject: sendTitle(),
        body: buildEmailText(noteSections, shareReport),
      },
    }));
  const sendLabel = (key: string, idle: string, sent: string) =>
    sendingTo === key
      ? t('noteShare.sending')
      : sentTo?.key === key
        ? sentTo.outcome === 'sent'
          ? sent
          : t('noteShare.reviewBelow')
        : idle;

  const summary = meeting.summary?.trim();
  // Seeded from what the read-only note actually shows, reasoning stripped.
  // Editing the summary must not resurrect a <think> block the UI hides.
  const noteDraft = React.useMemo<NoteDraft>(
    () => ({
      summary: summary ? stripReasoning(summary) : '',
      keyPoints: meeting.key_points ?? [],
      actionItems: asStringArray(meeting.action_items),
      discussionAreas: asDiscussionAreas(meeting.discussion_areas),
    }),
    [summary, meeting.key_points, meeting.action_items, meeting.discussion_areas]
  );
  // Every way out of this view (back button, sidebar, command palette, a deep
  // link to another note) goes through navigate(). An unsaved inline edit is
  // written first and the navigation continues once it lands; only when it
  // cannot be written (invalid text, a failed save) does the user get asked
  // whether to leave without it (#447).
  React.useEffect(
    () =>
      setNavigationGuard((target) => {
        const editor = editorRef.current;
        const notesUnsaved = unsavedNotes.has(routeSummaryFile);
        const editorUnsaved = Boolean(editor?.hasUnsaved());
        if (!editorUnsaved && !notesUnsaved) return true;
        void Promise.all([
          editor && editorUnsaved ? editor.flush() : true,
          flushNotes(routeSummaryFile),
        ]).then(([editorOk, notesOk]) => {
          if (editorOk && notesOk) {
            navigate(target, { force: true });
            return;
          }
          // Show the text that is at stake behind the question. An inline edit
          // stays open: discarding it needs its editor.
          if (editorOk) setTab('notes');
          setPendingRoute(target);
        });
        return false;
      }),
    [routeSummaryFile]
  );
  const leaveDetail = () => navigate('/');
  const participants = asStringArray(meeting.participants);
  const keyPoints = meeting.key_points ?? [];
  const actionItems = asStringArray(meeting.action_items);
  const discussionAreas = asDiscussionAreas(meeting.discussion_areas);
  const transcriptionFailed = Boolean(meeting.session_info.transcription_failed);
  const transcriptionError = meeting.session_info.error?.trim();
  // The real signal for "auto-summarize was off" (#258) — NOT `!summary`, which
  // also matches an older/imported meeting whose ## Summary section is empty or
  // unparsable for unrelated reasons and would otherwise be misclassified as
  // transcript-only.
  const notesNotGenerated = meeting.session_info.notes_generated === false;
  // Instant-stop placeholder: written from the live transcript at stop while
  // the batch transcribe/summarise upgrades it in the background. Show a quiet
  // "finishing up" affordance and suppress the Generate-notes CTA until the
  // pipeline completes (or clears the flag on failure).
  const isProcessing = meeting.session_info.processing === true;
  // Instant transcript: notes already written from the live transcript, the
  // batch pass is refining transcript + notes. Readable (summary, transcript,
  // search, chat) like any note; only rewrites stay off until it lands.
  const isRefining = meeting.session_info.refining === true && !isProcessing;
  const backgroundWriterActive = isProcessing || isRefining;
  // While a recording is live on THIS note (resume/continue), the transcript
  // is still growing — offering "Generate notes" mid-recording would summarise
  // a moving target and strand the CTA once it finishes. Suppress it until the
  // recording is stopped. Matched by summary-file IDENTITY (not display name,
  // which collides for two default-"Note" notes); a recording on a *different*
  // note leaves this note's CTA untouched.
  const recording = useRecording();
  // info.summary_file is the realpath; the route can go through a symlink.
  const reprocessingThisNote =
    recording.reprocessingSummaryFiles.has(summaryFile) ||
    recording.reprocessingSummaryFiles.has(routeSummaryFile);
  const exportMeeting = useExportMeetingPackage();
  const isRecordingThisNote =
    recording.status !== 'idle' &&
    recording.status !== 'processing' &&
    recording.recordingSummaryFile != null &&
    recording.recordingSummaryFile === info.summary_file;

  // Whether anything else is writing this note right now. One helper owns the
  // rule (lib/noteEditability.ts); null means the note is editable in place.
  const editLock = noteEditLock({
    streaming: streamPhase !== 'idle',
    rebuildPending: reprocess.isPending || retranscribe.isPending || generateReport.isPending,
    processing: isProcessing,
    refining: isRefining,
    recordingThisNote: isRecordingThisNote,
  });
  // The Standard note renders as the inline editor whenever it may be edited
  // and there is a note to edit: not a transcription failure, and not a
  // transcript-only note that is still offering "Generate notes".
  const hasStructuredNote =
    Boolean(summary) || keyPoints.length > 0 || actionItems.length > 0 || discussionAreas.length > 0;
  const inlineEditable =
    isEditableNoteFile(summaryFile) &&
    editLock === null &&
    !transcriptionFailed &&
    !(notesNotGenerated && !hasStructuredNote && Boolean(meeting.transcript));
  // A draft the editor could not write before the note was locked; it is
  // restored and saved when the lock lifts.
  const lockedHint =
    editLock === 'refining' || editLock === 'recording'
      ? hasCachedNoteDraft(routeSummaryFile)
        ? t('noteInline.readOnlyPendingHint')
        : t('noteInline.readOnlyHint')
      : null;

  // Publish this note's reprocess trigger + streaming state so the floating
  // GenerateNotesBar (mounted at App level, above the Ask bar) drives THIS
  // detail's `startReprocess` and shares its disabled state — one source of
  // truth, no double-fire. Only while showing a transcript-only note.
  const publishReprocess = useReprocessBridge((s) => s.publish);
  const clearReprocess = useReprocessBridge((s) => s.clear);
  // Mirrors the render ternary below: a transcription-failed note shows its
  // failure notice and hides its own reprocess controls, so the floating
  // trigger must not offer "Generate notes" for it either (#313 review —
  // reprocess on a failed note exits non-zero and strands the UI).
  const summaryPending =
    notesNotGenerated &&
    !transcriptionFailed &&
    !backgroundWriterActive &&
    !isRecordingThisNote &&
    Boolean(meeting.transcript);
  // A continued note (continue-recording appended a segment after notes were
  // generated): the summary no longer covers the transcript — offer the same
  // floating "Generate notes" CTA. reprocess clears the flag on rewrite.
  const summaryStale =
    meeting.session_info.notes_stale === true &&
    !transcriptionFailed &&
    !backgroundWriterActive &&
    !isRecordingThisNote &&
    Boolean(meeting.transcript);
  // A recording whose processing never finished (the app quit or crashed,
  // pending-recordings.js): its note has no transcript, so nothing above
  // offers a way on. Its recording is still on disk: offer Re-transcribe here,
  // not only in the menu.
  const untranscribedRecording =
    notesNotGenerated &&
    !transcriptionFailed &&
    !backgroundWriterActive &&
    !isRecordingThisNote &&
    // The same test for a transcript as the no-notes-yet card, so never both.
    !meeting.transcript &&
    recordingAvailable.data === true;
  // Steno noticed that words may be missing and kept the recording for it.
  const transcriptGaps =
    meeting.session_info.transcript_gaps === true &&
    !transcriptionFailed &&
    !backgroundWriterActive &&
    !isRecordingThisNote &&
    !untranscribedRecording &&
    // As for the card above: trying again would be refused the same way.
    !(reprocessFailed && isRetranscribeError(reprocessErrorCode)) &&
    (keptRecordings.data === 'all' || keptRecordings.data === 'some');
  const untranscribedHeadingId = React.useId();
  const reprocessStreaming = reprocess.isPending || streamPhase !== 'idle';
  const startReprocessRef = React.useRef(startReprocess);
  startReprocessRef.current = startReprocess;
  const stableStartReprocess = React.useCallback(() => startReprocessRef.current(), []);
  React.useEffect(() => {
    // Publish under the ROUTE identity (routeSummaryFile): the bar compares
    // against activeSummaryFile, which useActiveMeeting registered from the
    // route. info.summary_file can be a realpath'd variant of the same file
    // (symlinked storage path) and would never match.
    // When reprocess has FAILED, the inline retry card (data-testid=
    // "reprocess-retry") owns the CTA — don't also publish the floating dock
    // button, or the user sees two identical "Generate notes" buttons at once
    // (the failure path doesn't invalidate the query, so notes_stale /
    // notes_generated stay true here). The floating CTA returns on the next
    // startReprocess, which resets reprocessFailed.
    if ((summaryPending || summaryStale) && !reprocessFailed) {
      publishReprocess({
        summaryFile: routeSummaryFile,
        streaming: reprocessStreaming,
        // Always "Generate notes" — no separate Regenerate wording. Every
        // record/continue → stop leaves this one CTA.
        label: t('meeting.generateNotes'),
        start: stableStartReprocess,
      });
    } else {
      clearReprocess(routeSummaryFile);
    }
    return () => clearReprocess(routeSummaryFile);
  }, [
    summaryPending,
    summaryStale,
    reprocessFailed,
    reprocessStreaming,
    routeSummaryFile,
    stableStartReprocess,
    publishReprocess,
    clearReprocess,
  ]);


  // Only a generated report that opens with frontmatter has properties.
  const showProperties =
    tab === 'summary' &&
    !!activeReport &&
    streamPhase === 'idle' &&
    reportParts.properties.length > 0;

  return (
    <article data-testid="meeting-detail" className="space-y-9">
      <header
        className="flex flex-col gap-4 pb-6"
        style={{ borderBottom: '1px solid var(--border-subtle)' }}
      >
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={leaveDetail}
            aria-label={t('meeting.backHomeAria')}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12.5px] transition-colors hover:bg-[color:var(--surface-hover)] hover:text-[color:var(--fg-1)]"
            style={{ color: 'var(--fg-2)' }}
          >
            <ChevronLeft className="size-[15px]" />
            {t('meeting.home')}
          </button>
          <div className="flex items-center gap-1">
            {tab === 'summary' && (
              <SaveStatus
                state={saveState}
                onRetry={() => {
                  void flushEdits();
                }}
              />
            )}
            {/* Re-runs summarisation on the existing transcript. A
                transcription-failure note has no transcript, so reprocess
                would exit non-zero and strand the UI on a spinner — hide it
                until a real re-transcribe-from-audio retry ships. The same
                for a note with no transcript at all (a recording the app quit
                before processing, pending-recordings.js): Re-transcribe it. */}
            {!info.transcription_failed && Boolean(meeting.transcript) && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <ActionIconButton
                    label={t('meeting.generateNotes')}
                    onClick={startReprocess}
                    // Disable while a recording is live on THIS note — same
                    // reason the floating CTA hides: don't summarise a
                    // still-growing transcript out from under the recording.
                    // An unsaved inline edit is flushed first (startReprocess).
                    disabled={
                      reprocess.isPending ||
                      streamPhase !== 'idle' ||
                      isRecordingThisNote ||
                      backgroundWriterActive
                    }
                  >
                    <RefreshCw
                      className={cn(
                        'size-[13px]',
                        (reprocess.isPending ||
                          streamPhase === 'analyzing' ||
                          streamPhase === 'generating') &&
                          'animate-spin'
                      )}
                    />
                  </ActionIconButton>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('meeting.generateNotes')}</TooltipContent>
              </Tooltip>
            )}
            {/* Everything that carries this note OUT of the app, in one place:
                the two clipboard actions, the file saves, and (macOS only) the
                native share sheet. The org share deliberately stays in the `…`
                menu next to Delete: it uploads to a server and has an inverse
                action, where every entry here is a one-off local act. */}
            <Popover open={shareOpen} onOpenChange={onShareOpenChange}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  aria-label={t('noteShare.menuLabel')}
                  title={t('noteShare.menuLabel')}
                  className="inline-flex size-7 items-center justify-center rounded-md transition-colors hover:bg-[color:var(--surface-hover)] hover:text-[color:var(--fg-1)]"
                  style={{ color: 'var(--fg-2)' }}
                >
                  <Share className="size-[14px]" />
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-64 p-1" data-testid="note-share-menu">
                {/* Disabled while a summary/report stream is on screen - the
                    clipboard would otherwise get the old note while the body
                    shows the in-flux streamed text. */}
                <button
                  type="button"
                  className={MENU_ENTRY_CLASS}
                  style={{ color: 'var(--fg-1)' }}
                  onClick={() => {
                    // Captured BEFORE the await, as for the transcript copy.
                    const epoch = shareEpoch.current;
                    void copyNotes().then((ok) => {
                      if (ok) closeShareAfterCopy(epoch);
                    });
                  }}
                  disabled={notesExportBlocked}
                  aria-describedby="copy-notes-hint"
                >
                  <Copy className="size-[13px] shrink-0 self-start mt-[3px]" style={{ color: 'var(--fg-2)' }} />
                  <span className="flex min-w-0 flex-col">
                    <span>{copied ? t('noteShare.copiedNotes') : t('meeting.copyNotes')}</span>
                    {/* A description, not part of the name: the entry stays
                        "Copy notes" to assistive tech and to the specs. */}
                    <span
                      id="copy-notes-hint"
                      aria-hidden="true"
                      className="text-[11.5px]"
                      style={{ color: 'var(--fg-2)' }}
                    >
                      {t('noteShare.copyNotesHint')}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className={MENU_ENTRY_CLASS}
                  style={{ color: 'var(--fg-1)' }}
                  onClick={() => {
                    // Captured BEFORE the await: if the menu is dismissed and
                    // reopened while the clipboard write is in flight, this copy
                    // no longer owns the menu that is on screen.
                    const epoch = shareEpoch.current;
                    void copyTranscriptForAi().then((ok) => {
                      if (ok) closeShareAfterCopy(epoch);
                    });
                  }}
                  disabled={!transcriptBundle}
                >
                  <FileText className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                  {copiedTranscript ? t('meeting.copied') : t('meeting.copyTranscript')}
                </button>
                <MenuDivider />
                <button
                  type="button"
                  className={MENU_ENTRY_CLASS}
                  style={{ color: 'var(--fg-1)' }}
                  onClick={() => void saveNotesPdf()}
                  disabled={!canExportNotesPdf || notesExportBlocked}
                >
                  <FileDown className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                  {t('meeting.saveNotesAs')}
                </button>
                <button
                  type="button"
                  className={MENU_ENTRY_CLASS}
                  style={{ color: 'var(--fg-1)' }}
                  onClick={() => void saveNotesMarkdown()}
                  disabled={!canExportNotesPdf || notesExportBlocked}
                >
                  <Download className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                  {t('noteShare.saveNotesMarkdown')}
                </button>
                <button
                  type="button"
                  className={MENU_ENTRY_CLASS}
                  style={{ color: 'var(--fg-1)' }}
                  onClick={() => void saveTranscript()}
                  disabled={!transcriptBundle}
                >
                  <Download className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                  {t('meeting.saveTranscriptAs')}
                </button>
                {/* Send to: everywhere the note can go from here. The native
                    share sheet (macOS only, and rendered only when the main
                    process says a sheet exists) is where Slack, Mail and
                    Messages live, so its PDF entry says so. Share transcript
                    stands as its own entry rather than riding along inside a
                    combined action: it puts the full verbatim transcript into
                    an outbound channel, and that deserves a deliberate click.
                    Copy for Slack / email work on every platform, which is
                    what Windows gets instead of a sheet. Connected apps list
                    only connections that are set up and allowed. */}
                <MenuDivider />
                <MenuGroupLabel>
                  {/* Names the open report: from My notes, or with the menu over
                      it, nothing else says that it is what goes out. */}
                  {activeReport
                    ? t('noteShare.sendReportTo', { name: activeReport.template_name })
                    : t('noteShare.sendTo')}
                </MenuGroupLabel>
                {canShareToSheet && (
                  <>
                    <button
                      type="button"
                      className={MENU_ENTRY_CLASS}
                      style={{ color: 'var(--fg-1)' }}
                      onClick={(e) =>
                        void runShare(
                          'notes-pdf',
                          'pdf',
                          'notes',
                          defaultExportFilename(meeting, 'pdf'),
                          buildNotesPdfHtml(),
                          e.currentTarget,
                          buildEmailText(noteSections, shareReport)
                        )
                      }
                      disabled={!canExportNotesPdf || notesExportBlocked || sharing !== null}
                    >
                      <Share className="size-[13px] shrink-0 self-start mt-[3px]" style={{ color: 'var(--fg-2)' }} />
                      <span className="flex min-w-0 flex-col">
                        <span>
                          {sharing === 'notes-pdf' ? t('noteShare.preparing') : t('noteShare.notesPdf')}
                        </span>
                        <span className="text-[11.5px]" style={{ color: 'var(--fg-2)' }}>
                          {t('noteShare.notesPdfHint')}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className={MENU_ENTRY_CLASS}
                      style={{ color: 'var(--fg-1)' }}
                      onClick={(e) =>
                        void runShare(
                          'notes-md',
                          'text',
                          'notes',
                          notesMarkdownFilename(),
                          buildNotesMarkdown(noteSections, reportForExport),
                          e.currentTarget
                        )
                      }
                      disabled={!canExportNotesPdf || notesExportBlocked || sharing !== null}
                    >
                      <Share className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                      {sharing === 'notes-md' ? t('noteShare.preparing') : t('noteShare.notesMarkdown')}
                    </button>
                    <button
                      type="button"
                      className={MENU_ENTRY_CLASS}
                      style={{ color: 'var(--fg-1)' }}
                      onClick={(e) =>
                        void runShare(
                          'transcript',
                          'text',
                          'transcript',
                          defaultExportFilename(meeting),
                          transcriptBundle ?? '',
                          e.currentTarget
                        )
                      }
                      disabled={!transcriptBundle || sharing !== null}
                    >
                      <FileText className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                      {sharing === 'transcript' ? t('noteShare.preparing') : t('noteShare.transcript')}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className={MENU_ENTRY_CLASS}
                  style={{ color: 'var(--fg-1)' }}
                  onClick={() => {
                    const epoch = shareEpoch.current;
                    void copyFor('slack').then((ok) => {
                      if (ok) closeShareAfterCopy(epoch);
                    });
                  }}
                  disabled={!canExportNotesPdf || notesExportBlocked}
                >
                  <MenuBrandMark brand="slack" />
                  <span>
                    {copiedFor === 'slack' ? t('noteShare.copiedForSlack') : t('noteShare.copyForSlack')}
                  </span>
                </button>
                {/* One polite status region for the group's outcomes (copied,
                    sent, waiting for review), so they are announced; the
                    entries' own labels change too, for sighted users. */}
                <span className="sr-only" role="status" aria-live="polite">
                  {copiedFor === 'slack'
                    ? t('noteShare.copiedForSlack')
                    : copied
                      ? t('noteShare.copiedNotes')
                      : sentTo
                        ? sentTo.outcome === 'review'
                          ? t('noteShare.reviewBelow')
                          : sentTo.key === EMAIL_SEND_KEY
                            ? t('noteShare.emailDraftOpened')
                            : t('noteShare.sentToNotion')
                        : ''}
                </span>
                {canSendToApps &&
                  notionConnections.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className={MENU_ENTRY_CLASS}
                      style={{ color: 'var(--fg-1)' }}
                      onClick={() => void sendToNotion(c.id)}
                      disabled={!canExportNotesPdf || notesExportBlocked || sendingTo !== null || sentTo !== null}
                    >
                      <MenuBrandMark brand="notion" />
                      <span>
                        {sendLabel(
                          `notion:${c.id}`,
                          notionLabel(c),
                          t('noteShare.sentToNotion')
                        )}
                      </span>
                    </button>
                  ))}
                {canEmailDraft && (
                  <button
                    type="button"
                    className={MENU_ENTRY_CLASS}
                    style={{ color: 'var(--fg-1)' }}
                    onClick={() => void sendEmailDraft()}
                    disabled={!canExportNotesPdf || notesExportBlocked || sendingTo !== null || sentTo !== null}
                  >
                    <Mail className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                    <span>
                      {sendLabel(EMAIL_SEND_KEY, t('noteShare.emailDraft'), t('noteShare.emailDraftOpened'))}
                    </span>
                  </button>
                )}
              </PopoverContent>
            </Popover>
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  aria-label={t('meeting.moreOptions')}
                  title={t('meeting.moreOptions')}
                  className="inline-flex size-7 items-center justify-center rounded-md transition-colors hover:bg-[color:var(--surface-hover)] hover:text-[color:var(--fg-1)]"
                  style={{ color: 'var(--fg-2)' }}
                >
                  <MoreHorizontal className="size-[14px]" />
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-56 p-1">
                <button
                  type="button"
                  className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-[color:var(--surface-hover)]"
                  style={{ color: 'var(--fg-1)' }}
                  onClick={() => {
                    const file = info.summary_file || info.transcript_file || info.audio_file;
                    if (file) ipc().meetings.revealFolder(file);
                  }}
                >
                  <FolderIcon className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                  {t('meeting.viewContainingFolder')}
                </button>
                <button
                  type="button"
                  className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-[color:var(--surface-hover)] disabled:opacity-50"
                  style={{ color: 'var(--fg-1)' }}
                  onClick={() => exportMeeting.mutate(info.summary_file)}
                  disabled={
                    noteUnsaved ||
                    exportMeeting.isPending ||
                    recording.isLoading ||
                    recording.reprocessingSummaryFiles.size > 0 ||
                    recording.status === 'recording' ||
                    recording.status === 'paused' ||
                    recording.status === 'processing' ||
                    backgroundWriterActive ||
                    streamPhase !== 'idle'
                  }
                >
                  <PackageOpen className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                  {MEETING_TRANSFER_COPY.exportAction}
                </button>
                {/* Re-transcribe (#266): only when the source recording still
                    exists (keep-recordings was on). Disabled while a stream is on
                    screen or a recording is live on this note. */}
                {keptRecordings.data === 'all' && (
                  <button
                    type="button"
                    className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-[color:var(--surface-hover)] disabled:opacity-50"
                    style={{ color: 'var(--fg-1)' }}
                    data-testid="retranscribe-action"
                    onClick={() => {
                      retranscribeReturnRef.current = null;
                      setRetranscribeOpen(true);
                    }}
                    disabled={
                      reprocess.isPending ||
                      retranscribe.isPending ||
                      streamPhase !== 'idle' ||
                      isRecordingThisNote ||
                      backgroundWriterActive ||
                      reprocessingThisNote
                    }
                  >
                    <Mic className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                    {t('meeting.retranscribeAction')}
                  </button>
                )}
                {orgSession.data?.signedIn &&
                  (isShared ? (
                    <button
                      type="button"
                      className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-[color:var(--surface-hover)] disabled:opacity-50"
                      style={{ color: 'var(--fg-1)' }}
                      onClick={() => setUnshareOpen(true)}
                      disabled={isUnsharing}
                      title={t('meeting.unshareFrom', { org: orgSession.data.orgId })}
                    >
                      <Globe className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                      {t('meeting.unshareFrom', { org: orgSession.data.orgId })}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-[color:var(--surface-hover)] disabled:opacity-50"
                      style={{ color: 'var(--fg-1)' }}
                      onClick={() => void onShareToOrg()}
                      // Disable while the persistent share state is still
                      // loading — otherwise a fast click during initial
                      // mount would treat the note as "not shared" and
                      // upload a duplicate against an already-shared note.
                      disabled={isSharing || backupState.isLoading}
                      title={t('meeting.shareWith', { org: orgSession.data.orgId })}
                    >
                      <Globe className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                      {isSharing
                        ? t('meeting.sharing')
                        : shareError
                          ? t('meeting.shareFailed', { error: shareError })
                          : t('meeting.shareWith', { org: orgSession.data.orgId })}
                    </button>
                  ))}
                {/* Deletes straight away, no confirm step: the delete is a
                    soft-delete and the Undo toast (#234) is the safety net.
                    Asking first *and* offering undo made the flow feel heavy
                    (maintainer feedback) — one or the other, not both. */}
                <button
                  type="button"
                  className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-[color:var(--surface-hover)] disabled:opacity-50"
                  style={{ color: 'var(--danger)' }}
                  disabled={deleteMeeting.isPending}
                  onClick={async () => {
                    setDeleteError(null);
                    // The note is going away: an unsaved draft must not be
                    // written to (or restored onto) a deleted note.
                    editorRef.current?.discard();
                    // A save of My notes must not meet the delete half-way. What it
                    // cannot write goes with the note.
                    await flushNotes(routeSummaryFile);
                    try {
                      await deleteMeeting.mutateAsync(meeting);
                    } catch (err) {
                      setDeleteError(
                        t('meeting.deleteFailed', {
                          error: err instanceof Error ? err.message : String(err),
                        }),
                      );
                      return;
                    }
                    // Only now: a refused delete must not cost the text.
                    unsavedNotes.delete(routeSummaryFile);
                    // The note is gone; leaving is the only sensible next step,
                    // so it must not wait on the unsaved-edit guard.
                    navigate('/', { force: true });
                  }}
                >
                  <Trash2 className="size-[13px] shrink-0" />
                  {t('meeting.deleteNote')}
                </button>
              </PopoverContent>
            </Popover>
          </div>
        </div>

        {exportError && (
          <p role="alert" className="text-[12.5px]" style={{ color: 'var(--danger)' }}>
            {exportError}
          </p>
        )}
        <p
          role="status"
          aria-live="polite"
          className={cn('text-[12.5px]', !shareNotice && 'sr-only')}
          style={{ color: 'var(--fg-2)' }}
        >
          {shareNotice}
        </p>

        {deleteError && (
          <p role="alert" className="text-[12.5px]" style={{ color: 'var(--danger)' }}>
            {deleteError}
          </p>
        )}

        <h1
          data-testid="meeting-detail-title"
          key={titleKey}
          className={cn('mv-title group', titleKey > 0 && 'animate-title-in')}
        >
          <button
            type="button"
            onClick={async () => {
              if (pendingTitleRegens.has(summaryFile)) return;
              setTitleError(null);
              setTitleRegening(true);
              const task = (async () => {
                try {
                  unwrap(await ipc().meetings.regenTitle(summaryFile, info.name));
                  await qc.invalidateQueries({ queryKey: meetingsKeys.all });
                } finally {
                  pendingTitleRegens.delete(summaryFile);
                }
              })();
              pendingTitleRegens.set(summaryFile, task);
              try {
                await task;
              } catch (error) {
                setTitleError(getErrorMessage(error));
              } finally {
                setTitleRegening(false);
              }
            }}
            disabled={
              titleRegening ||
              reprocess.isPending ||
              reprocessingThisNote ||
              streamPhase !== 'idle' ||
              isEditingTitle
            }
            aria-label={t('meeting.regenerateTitleAria')}
            title={t('meeting.regenerateTitleAria')}
            className={cn(
              'inline-flex items-center justify-center opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 disabled:pointer-events-none',
              titleRegening && 'opacity-100'
            )}
            style={{
              verticalAlign: 'middle',
              color: 'var(--fg-1)',
              width: '1em',
              height: '1em',
              marginRight: '0.15em',
              marginLeft: '-1.15em',
            }}
          >
            <RefreshCw className={cn('size-[0.45em]', titleRegening && 'animate-spin')} />
          </button>
          {isEditingTitle ? (
            // Keyed apart from the title button: reusing the node would keep
            // whatever was typed, an emptied title included, in the button.
            <span
              key="title-edit"
              ref={titleEditRef}
              contentEditable
              suppressContentEditableWarning
              onBlur={(e) => {
                const next = (e.currentTarget.textContent ?? '').trim();
                setIsEditingTitle(false);
                if (!next || next === info.name) return;
                void renameByHand(summaryFile, async () =>
                  unwrap(await ipc().meetings.update(summaryFile, { name: next })),
                )
                  .catch(() => {
                    // The refetch below shows the name the note kept.
                  })
                  .then(() => qc.invalidateQueries({ queryKey: meetingsKeys.all }));
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  refocusTitleRef.current = true;
                  (e.currentTarget as HTMLSpanElement).blur();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  refocusTitleRef.current = true;
                  if (titleEditRef.current) titleEditRef.current.textContent = info.name;
                  setIsEditingTitle(false);
                }
              }}
              className="outline-none"
            >
              {info.name}
            </span>
          ) : (
            <span
              key="title-button"
              ref={titleButtonRef}
              role="button"
              tabIndex={0}
              onBlur={() => {
                refocusTitleRef.current = false;
              }}
              className="cursor-text rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)]"
              onClick={() => setIsEditingTitle(true)}
              onKeyDown={(e) => {
                if (e.metaKey || e.ctrlKey || e.altKey) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setIsEditingTitle(true);
                }
              }}
            >
              {info.name}
            </span>
          )}
        </h1>

        <div className="flex flex-wrap gap-1.5">
          {date && <ChipV2 icon={<CalendarIcon className="size-[11px]" />}>{date}</ChipV2>}
          {duration && <ChipV2 icon={<Clock className="size-[11px]" />}>{duration}</ChipV2>}
          <FolderPicker
            summaryFile={summaryFile}
            assignedFolderIds={meeting.folders ?? meeting.session_info.folders ?? []}
          />
          {participants.length > 0 && (
            <ChipV2 icon={<Users className="size-[11px]" />}>
              {participants.length === 1
                ? t('meeting.participantCount.one', { count: participants.length })
                : t('meeting.participantCount.other', { count: participants.length })}
            </ChipV2>
          )}
          {/* Quiet, non-alarming backup status for org users — a calm
              metadata chip (not a red alert) that a user can click to retry.
              The failure is also written to the diagnostic log for support. */}
          {orgSession.data?.signedIn && backupFailed && (
            <ChipV2
              icon={<CloudOff className="size-[11px]" />}
              onClick={() => void onShareToOrg()}
              title={
                backupError
                  ? t('meeting.backup.failedTooltip', { error: backupError })
                  : t('meeting.backup.notBackedUpTooltip')
              }
            >
              {isSharing ? t('meeting.backingUp') : t('meeting.notBackedUp')}
            </ChipV2>
          )}
        </div>

        {titleError && (
          <p className="text-sm" style={{ color: 'var(--danger)' }}>
            {titleError}
          </p>
        )}
        <ObsidianNotice summaryFile={summaryFile} />
      </header>

      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <NoteViewToggle
            tab={tab}
            onTab={setTab}
            hasNotes={hasUserNotes}
            activeReportId={activeReportId}
            reports={reports}
            templates={reportTemplates}
            onSelectReport={onSelectReport}
            onDeleteReport={onDeleteReport}
            onGenerate={onGenerateReport}
            generating={generateReport.isPending}
            disabled={false}
          />
          {showProperties && (
            <PropertiesToggle
              count={reportParts.properties.length}
              open={propertiesOpen}
              onToggle={toggleProperties}
            />
          )}
        </div>
        {/* Outside the report's 72ch column, so the box is as wide as the row
            its toggle sits in. */}
        {showProperties && propertiesOpen && (
          <ReportProperties id={PROPERTIES_PANEL_ID} properties={reportParts.properties} />
        )}
      </div>

      {tab === 'summary' && (
        <>
          {/* Not during a new attempt, which the notification can start too. */}
          {reprocessFailed && streamPhase === 'idle' && !reprocessingThisNote && (
            <section
              className="flex flex-col items-start gap-2 rounded-lg p-4"
              style={{
                background: 'var(--surface-raised)',
                border: '1px solid var(--border-subtle, var(--surface-raised))',
              }}
              data-testid="reprocess-retry"
              role="alert"
            >
              <div className="text-[15px] font-medium" style={{ color: 'var(--fg-1)' }}>
                {isRetranscribeError(reprocessErrorCode)
                  ? t('meeting.noteNotRetranscribed')
                  : t('meeting.notesNotGenerated')}
              </div>
              <p
                className="text-[14px] leading-[1.6]"
                style={{ color: 'var(--fg-2)', maxWidth: '64ch' }}
              >
                {noteGenerationErrorMessage(reprocessErrorCode)}
              </p>
              {/* Generating notes needs a transcript; without one the card
                  below offers Re-transcribe again instead. */}
              {!isRetranscribeError(reprocessErrorCode) && Boolean(meeting.transcript) && (
                <Button
                  className="mt-1"
                  onClick={startReprocess}
                  disabled={reprocess.isPending || isRecordingThisNote}
                >
                  {t('meeting.generateNotes')}
                </Button>
              )}
            </section>
          )}
          {lockedHint && streamPhase === 'idle' && (
            <p
              className="text-[13px] leading-[1.5]"
              style={{ color: 'var(--fg-2)' }}
              data-testid="note-readonly-hint"
            >
              {lockedHint}
            </p>
          )}
          {transcriptGaps && streamPhase === 'idle' && (
            <div className="flex flex-col items-start gap-2" data-testid="transcript-gaps">
              <p
                className="text-[13px] leading-[1.5]"
                style={{ color: 'var(--fg-2)', maxWidth: '64ch' }}
              >
                {keptRecordings.data === 'all'
                  ? t('meeting.transcriptGaps')
                  : t('meeting.transcriptGapsPartlyKept')}
              </p>
              {keptRecordings.data === 'all' && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={(e) => {
                    retranscribeReturnRef.current = e.currentTarget;
                    setRetranscribeOpen(true);
                  }}
                  disabled={reprocess.isPending || retranscribe.isPending || reprocessingThisNote}
                >
                  {t('meeting.retranscribeAction')}
                </Button>
              )}

            </div>
          )}
          {streamPhase !== 'idle' ? (
            <StreamingView text={streamText} phase={streamPhase} chunkProgress={chunkProgress} />
          ) : activeReport ? (
            <div className="flex flex-col gap-9">
              {editLock === null ? (
                <InlineReport
                  key={activeReport.id}
                  summaryFile={summaryFile}
                  cacheKey={routeSummaryFile}
                  reportId={activeReport.id}
                  frontmatter={reportParts.frontmatter}
                  body={reportParts.body}
                  handleRef={editorRef}
                  onStateChange={setSaveState}
                />
              ) : (
                <section
                  className="stream-markdown"
                  data-testid="report-content"
                  style={{ color: 'var(--fg-1)', maxWidth: '72ch' }}
                >
                  <NoteMarkdown>{reportParts.body}</NoteMarkdown>
                </section>
              )}
              <SuggestedActions summaryFile={routeSummaryFile} hasNote={false} sharedOnly />
            </div>
          ) : (
            <div className="flex flex-col gap-9">
              {/* Also after a failed attempt: the banner above says what went
                  wrong, and Re-transcribe stays the way on. Not after a
                  refusal (no usable recording, say two files of one name):
                  trying again would be refused the same way. */}
              {untranscribedRecording && !(reprocessFailed && isRetranscribeError(reprocessErrorCode)) && (
                <section
                  className="flex flex-col items-start gap-2 rounded-lg p-4"
                  style={{
                    background: 'var(--surface-raised)',
                    border: '1px solid var(--border-subtle, var(--surface-raised))',
                  }}
                  aria-labelledby={untranscribedHeadingId}
                  data-testid="untranscribed-recording"
                >
                  <div
                    id={untranscribedHeadingId}
                    className="text-[15px] font-medium"
                    style={{ color: 'var(--fg-1)' }}
                  >
                    {t('meeting.noNotesYet')}
                  </div>
                  <p
                    className="text-[14px] leading-[1.6]"
                    style={{ color: 'var(--fg-2)', maxWidth: '64ch' }}
                  >
                    {t('meeting.notTranscribedYet')}
                  </p>
                  <Button
                    className="mt-1"
                    onClick={(e) => {
                      retranscribeReturnRef.current = e.currentTarget;
                      setRetranscribeOpen(true);
                    }}
                    disabled={reprocess.isPending || retranscribe.isPending}
                  >
                    {t('meeting.retranscribeAction')}
                  </Button>
                </section>
              )}
              {transcriptionFailed ? (
                <section
                  className="flex flex-col gap-2 rounded-lg p-4"
                  style={{
                    background: 'var(--surface-raised)',
                    border: '1px solid var(--border-subtle, var(--surface-raised))',
                  }}
                  data-testid="transcription-failed-notice"
                >
                  <div className="text-[15px] font-medium" style={{ color: 'var(--fg-1)' }}>
                    {t('meeting.transcriptionFailed')}
                  </div>
                  <p
                    className="text-[14px] leading-[1.6]"
                    style={{ color: 'var(--fg-2)', maxWidth: '64ch' }}
                  >
                    {t('meeting.transcriptionFailedDetail')}
                  </p>
                  {transcriptionError && (
                    <p
                      className="text-[12.5px] leading-[1.5]"
                      style={{ color: 'var(--fg-2)', opacity: 0.8 }}
                    >
                      {t('meeting.errorDetails', { error: transcriptionError })}
                    </p>
                  )}
                </section>
              ) : isProcessing ? (
                <section
                  className="flex flex-col gap-2 rounded-lg p-4"
                  style={{
                    background: 'var(--surface-raised)',
                    border: '1px solid var(--border-subtle, var(--surface-raised))',
                  }}
                  data-testid="note-processing"
                >
                  <div
                    className="flex items-center gap-1.5 text-[15px] font-medium"
                    style={{ color: 'var(--fg-1)' }}
                  >
                    {t('meeting.finishingUp')}
                    <span className="thinking-dot" />
                    <span className="thinking-dot" />
                    <span className="thinking-dot" />
                  </div>
                  <p
                    className="text-[14px] leading-[1.6]"
                    style={{ color: 'var(--fg-2)', maxWidth: '64ch' }}
                  >
                    {willGenerateNotes ? (
                      <>
                        {t('meeting.transcriptFinishing.withNotes.beforeStrong')}{' '}<strong>{t('meeting.myNotes')}</strong>{' '}{t('meeting.transcriptFinishing.withNotes.afterStrong')}
                      </>
                    ) : (
                      <>
                        {t('meeting.transcriptFinishing.readNotes.beforeStrong')}{' '}
                        <strong>{t('meeting.myNotes')}</strong>{' '}{t('meeting.transcriptFinishing.readNotes.afterStrong')}
                      </>
                    )}
                  </p>
                </section>
              ) : inlineEditable ? (
                <InlineNote
                  summaryFile={summaryFile}
                  cacheKey={routeSummaryFile}
                  value={noteDraft}
                  handleRef={editorRef}
                  onStateChange={setSaveState}
                  // Not while a card above offers the next step (the tip
                  // would sit on its button), nor over an empty note. It
                  // comes with the first notes.
                  tipAnchor={
                    !notesNotGenerated && hasStructuredNote && !reprocessFailed &&
                    !(meeting.session_info.transcript_gaps && keptRecordings.data !== 'none')
                  }
                />
              ) : summary ? (
                <section className="flex flex-col gap-3">
                  {isRefining && (
                    <div
                      className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px]"
                      style={{ color: 'var(--fg-2)' }}
                      role="status"
                      data-testid="note-refining"
                    >
                      <span className="flex items-center gap-1.5 font-medium">
                        {t('meeting.refiningTranscript')}
                        <span className="thinking-dot" aria-hidden="true" />
                        <span className="thinking-dot" aria-hidden="true" />
                        <span className="thinking-dot" aria-hidden="true" />
                      </span>
                      <span>{t('meeting.refiningTranscriptHint')}</span>
                    </div>
                  )}
                  <SectionTitle>{t('meeting.summary')}</SectionTitle>
                  <div data-testid="tab-summary-content">
                    {stripReasoning(summary)
                      .split(/\n{2,}/)
                      .map((para, i) => (
                        <p
                          key={i}
                          className="text-[15.5px] leading-[1.65]"
                          style={{ color: 'var(--fg-1)', maxWidth: '64ch' }}
                        >
                          {para}
                        </p>
                      ))}
                  </div>
                </section>
              ) : notesNotGenerated && meeting.transcript && reprocessFailed ? (
                // The card above has the cause and the button.
                null
              ) : notesNotGenerated && meeting.transcript ? (
                <section
                  className="flex flex-col items-start gap-2 rounded-lg p-4"
                  style={{
                    background: 'var(--surface-raised)',
                    border: '1px solid var(--border-subtle, var(--surface-raised))',
                  }}
                  data-testid="no-notes-yet"
                >
                  <div className="text-[15px] font-medium" style={{ color: 'var(--fg-1)' }}>
                    {t('meeting.noNotesYet')}
                  </div>
                  <p
                    className="text-[14px] leading-[1.6]"
                    style={{ color: 'var(--fg-2)', maxWidth: '64ch' }}
                  >
                    {t('meeting.noNotesAuto.beforeAction')}{' '}<strong>{t('meeting.noNotesAuto.actionName')}</strong>{' '}{t('meeting.noNotesAuto.afterAction')}
                  </p>
                </section>
              ) : (
                <p className="py-2 text-sm" style={{ color: 'var(--fg-2)' }}>
                  {t('meeting.noSummary')}
                </p>
              )}

              {!inlineEditable && discussionAreas.length > 0 && (
                <section className="flex flex-col gap-3">
                  <SectionTitle>{t('meeting.keyTopics')}</SectionTitle>
                  <div className="mv-topics">
                    {discussionAreas.map((area, i) => (
                      <div key={i} className="flex flex-col gap-1">
                        <div className="mv-topic-title">{area.title}</div>
                        {area.analysis && <div className="mv-topic-body">{area.analysis}</div>}
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {!inlineEditable && keyPoints.length > 0 && (
                <section className="flex flex-col gap-3">
                  <SectionTitle>{t('meeting.keyPoints')}</SectionTitle>
                  <ul className="mv-bullets">
                    {keyPoints.map((p, i) => (
                      <li key={i}>{p}</li>
                    ))}
                  </ul>
                </section>
              )}

              {!inlineEditable && actionItems.length > 0 && (
                <section className="flex flex-col gap-3">
                  <SectionTitle>{t('meeting.actionItems')}</SectionTitle>
                  <ul className="mv-bullets">
                    {actionItems.map((a, i) => (
                      <li key={i}>{a}</li>
                    ))}
                  </ul>
                </section>
              )}

              {!transcriptionFailed && (
                <SuggestedActions
                  summaryFile={routeSummaryFile}
                  hasNote={Boolean(summary) || actionItems.length > 0}
                  sharedOnly={backgroundWriterActive}
                />
              )}

              {participants.length > 0 && (
                <section className="flex flex-col gap-3">
                  <SectionTitle>{t('meeting.participantsTitle')}</SectionTitle>
                  <div className="flex flex-wrap gap-1.5">
                    {participants.map((p, i) => (
                      <ChipV2 key={i}>{p}</ChipV2>
                    ))}
                  </div>
                </section>
              )}

              <SpeakerReviewPanel
                summaryFile={summaryFile}
                isDiarised={Boolean(meeting.is_diarised)}
                hasSpeakerSidecar={Boolean(meeting.has_speaker_sidecar)}
              />
            </div>
          )}
        </>
      )}

      {tab === 'notes' && (
        <MyNotesEditor
          summaryFile={routeSummaryFile}
          initialNotes={meeting.user_notes ?? ''}
          onUnsaved={onMyNotesUnsaved}
        />
      )}

      <Dialog open={unshareOpen} onOpenChange={setUnshareOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {t('meeting.unshareConfirm.title', {
                org: orgSession.data?.signedIn
                  ? orgSession.data.orgId
                  : t('meeting.unshareConfirm.yourOrg'),
              })}
            </DialogTitle>
            <DialogDescription>
              {t('meeting.unshareConfirm.description')}
            </DialogDescription>
          </DialogHeader>
          {shareError && (
            <p className="text-sm" style={{ color: 'var(--danger)' }}>
              {shareError}
            </p>
          )}
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost">{t('meeting.cancel')}</Button>
            </DialogClose>
            <Button
              variant="destructive"
              disabled={isUnsharing}
              onClick={() => void onUnshareFromOrg()}
            >
              {isUnsharing ? t('meeting.unsharing') : t('meeting.unshare')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={retranscribeOpen}
        onOpenChange={setRetranscribeOpen}
        returnFocusRef={retranscribeReturnRef}
        title={t('meeting.retranscribeConfirm.title')}
        description={
          t('meeting.retranscribeConfirm.description') +
          // #249: reprocess (which --retranscribe runs through) snapshots the
          // current note as a switchable report before overwriting it, so the
          // edited version is one click away in the menu next to Summary
          // rather than gone. Say so plainly - not "replaced, but kept" in
          // the same breath - and name where it lands by what's on screen
          // (the Summary switcher), not the data-testid.
          (hasNoteEdits
            ? ' ' + t('noteEditor.editedPrefix', { sections: editedSectionsText }).trimEnd() +
              t('noteEditor.savedStandard')
            : '')
        }
        confirmLabel={t('meeting.retranscribeConfirm.action')}
        destructive={hasNoteEdits}
        isPending={retranscribe.isPending}
        onConfirm={() => {
          setRetranscribeOpen(false);
          startRetranscribe();
        }}
      />

      {/* Every rebuild path funnels through startReprocess, so this one dialog
          covers the header CTA, the retry banner and the floating bar. */}
      <ConfirmDialog
        open={confirmRegenerate}
        onOpenChange={setConfirmRegenerate}
        title={t('noteEditor.regenerateTitle')}
        // #249: reprocess snapshots the current note as a switchable report
        // before overwriting it, so the edited version is one click away in
        // the menu next to Summary rather than gone. Say so plainly - not
        // "replaced, but kept" in the same breath - and name where it lands
        // by what's on screen (the Summary/report switcher), not the
        // data-testid.
        description={
          (hasNoteEdits ? t('noteEditor.editedPrefix', { sections: editedSectionsText }) : '') +
          t('noteEditor.rewriteExplanation') +
          (hasNoteEdits
            ? t('noteEditor.savedStandard')
            : '')
        }
        confirmLabel={t('noteEditor.regenerateAction')}
        cancelLabel={t('noteEditor.keepEdits')}
        destructive
        onConfirm={() => {
          setConfirmRegenerate(false);
          runReprocess();
        }}
      />

      <ConfirmDialog
        open={pendingRoute !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRoute(null);
        }}
        title={t('noteEditor.discardTitle')}
        description={t('noteEditor.discardDescription')}
        confirmLabel={t('noteEditor.discardAction')}
        cancelLabel={t('noteEditor.keepEditing')}
        destructive
        onConfirm={() => {
          const target = pendingRoute ?? '/';
          setPendingRoute(null);
          editorRef.current?.discard();
          discardNotes(routeSummaryFile);
          navigate(target, { force: true });
        }}
      />
    </article>
  );
}

// ---------------------------------------------------------------------------
// Subcomponents
// ---------------------------------------------------------------------------

/**
 * Summary / My notes tab switcher. My notes is always present (the note's own
 * notes layer survives regardless of summary state); a dot marks when notes
 * exist so the tab reads as non-empty without opening it.
 */
/**
 * Split toggle (Granola-style): one pill split into "My notes" (left) and a
 * template picker (right). The left switches to the notes editor; the right
 * shows the active summary/report view and drops a menu of Summary + generated
 * reports + "Generate from template". Replaces the old Summary/My-notes tabs +
 * the separate report switcher — one control for every view of the note.
 */
function NoteViewToggle({
  tab,
  onTab,
  hasNotes,
  activeReportId,
  reports,
  templates,
  onSelectReport,
  onDeleteReport,
  onGenerate,
  generating,
  disabled = false,
}: {
  tab: 'summary' | 'notes';
  onTab: (t: 'summary' | 'notes') => void;
  hasNotes: boolean;
  activeReportId: string | null;
  reports: Report[];
  templates: Template[];
  onSelectReport: (id: string | null) => void;
  onDeleteReport: (reportId: string) => void;
  onGenerate: (templateId: string) => void;
  generating: boolean;
  /** Locks the control. Inline edits flush on unmount / before a report is
   *  generated, so nothing passes true today; kept for callers that need it. */
  disabled?: boolean;
}) {
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [deleteTarget, setDeleteTarget] = React.useState<Report | null>(null);
  const notesActive = tab === 'notes';
  const summaryActive = tab === 'summary';
  const activeLabel =
    activeReportId === null
      ? t('meeting.summary')
      : (reports.find((r) => r.id === activeReportId)?.template_name ?? t('meeting.summary'));

  const selectView = (id: string | null) => {
    setMenuOpen(false);
    onSelectReport(id);
    onTab('summary');
  };
  const generateView = (templateId: string) => {
    setMenuOpen(false);
    onGenerate(templateId);
    onTab('summary');
  };

  return (
    <div className="flex items-center" data-testid="note-view-toggle">
      <div
        role="tablist"
        aria-label={t('meeting.noteViewAria')}
        className="inline-flex items-stretch overflow-hidden rounded-full"
        style={{ border: '1px solid var(--border-subtle)', opacity: disabled ? 0.5 : 1 }}
      >
        {/* Left — My notes */}
        <button
          type="button"
          role="tab"
          aria-selected={notesActive}
          data-testid="tab-notes"
          onClick={() => onTab('notes')}
          disabled={disabled}
          className="inline-flex items-center gap-1.5 px-3 py-1 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          style={{
            background: notesActive ? 'var(--surface-active)' : 'transparent',
            color: notesActive ? 'var(--fg-1)' : 'var(--fg-2)',
          }}
        >
          <PencilLine className="size-[13px]" />
          {t('meeting.myNotes')}
          {hasNotes && !notesActive && (
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full"
              style={{ background: 'hsl(var(--accent-primary))' }}
            />
          )}
        </button>
        <span aria-hidden="true" style={{ width: 1, background: 'var(--border-subtle)' }} />
        {/* Right — a split button: the label switches to the active summary/
            report view directly; only the chevron opens the template menu. */}
        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
          {/* Anchor the menu to the WHOLE right segment (label + chevron) so it
              drops straight down from the Summary box, not off the tiny
              chevron. */}
          <PopoverAnchor asChild>
            <div
              className="inline-flex items-stretch"
              style={{ background: summaryActive ? 'var(--surface-active)' : 'transparent' }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={summaryActive}
                data-testid="tab-summary"
                onClick={() => onTab('summary')}
                disabled={disabled}
                className="inline-flex items-center py-1 pl-3 pr-1.5 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                style={{ color: summaryActive ? 'var(--fg-1)' : 'var(--fg-2)' }}
              >
                {generating ? t('meeting.generatingEllipsis') : activeLabel}
              </button>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  aria-label={t('meeting.chooseViewAria')}
                  data-testid="note-view-menu-trigger"
                  disabled={disabled}
                  className="inline-flex items-center py-1 pl-0.5 pr-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring hover:text-[color:var(--fg-1)]"
                  style={{ color: 'var(--fg-2)' }}
                >
                  <ChevronDown className="size-[13px]" />
                </button>
              </PopoverTrigger>
            </div>
          </PopoverAnchor>
          <PopoverContent align="start" className="w-56 p-1" data-testid="note-view-menu">
            <ViewMenuItem
              selected={summaryActive && activeReportId === null}
              onClick={() => selectView(null)}
            >
              {t('meeting.summary')}
            </ViewMenuItem>
            {reports.map((r) => {
              const meta = [r.model, formatReportDate(r.created_at)].filter(Boolean).join(' · ');
              return (
                <div
                  key={r.id}
                  className="group flex items-center rounded-md transition-colors hover:bg-[color:var(--surface-hover)]"
                >
                  <button
                    type="button"
                    onClick={() => selectView(r.id)}
                    className="flex min-w-0 flex-1 flex-col items-start gap-0.5 px-3 py-2 text-left text-sm"
                    style={{ color: 'var(--fg-1)' }}
                    title={meta || undefined}
                  >
                    <span className="truncate">{r.template_name}</span>
                    {meta && (
                      <span className="text-[10.5px]" style={{ color: 'var(--fg-2)' }}>
                        {meta}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={t('meeting.deleteReportAria', { name: r.template_name })}
                    onClick={(e) => {
                      e.stopPropagation();
                      setDeleteTarget(r);
                    }}
                    className="mr-1.5 rounded-full p-1 opacity-0 transition-opacity hover:bg-[color:var(--danger-bg)] hover:text-[color:var(--danger)] group-hover:opacity-100"
                    style={{ color: 'var(--fg-2)' }}
                  >
                    <Trash2 className="size-[11px]" />
                  </button>
                </div>
              );
            })}
            {templates.length > 0 && (
              <>
                <div className="my-1 border-t" style={{ borderColor: 'var(--border-subtle)' }} />
                <div
                  className="px-3 pb-1 pt-1.5 text-[11px] font-medium"
                  style={{ color: 'var(--fg-muted)' }}
                >
                  {t('meeting.generateFromTemplate')}
                </div>
                {templates.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    disabled={generating}
                    onClick={() => generateView(t.id)}
                    data-testid="note-view-generate"
                    className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-[color:var(--surface-hover)] disabled:opacity-50"
                    style={{ color: 'var(--fg-1)' }}
                  >
                    <FileText className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
                    <span className="truncate">{t.name}</span>
                  </button>
                ))}
              </>
            )}
          </PopoverContent>
        </Popover>
      </div>

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
        title={deleteTarget ? t('meeting.deleteReportConfirm.title', { name: deleteTarget.template_name }) : ''}
        description={t('meeting.deleteReportConfirm.description')}
        confirmLabel={t('meeting.delete')}
        destructive
        onConfirm={() => {
          if (!deleteTarget) return;
          onDeleteReport(deleteTarget.id);
          setDeleteTarget(null);
        }}
      />
    </div>
  );
}

function ViewMenuItem({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-[color:var(--surface-hover)]"
      style={{ color: 'var(--fg-1)', fontWeight: selected ? 600 : 400 }}
    >
      <span className="truncate">{children}</span>
      {selected && <Check className="size-[13px]" style={{ color: 'var(--fg-2)' }} />}
    </button>
  );
}

/**
 * My notes typed but not on disk yet, per note. The editor goes with its tab
 * and its note, so a text whose save fails would otherwise be gone without a
 * word. The draft, not the editor, owns the writes: one runs at a time and
 * always takes the latest text, whichever editor it was typed in.
 */
interface NotesDraft {
  text: string;
  /** The text of the last save that worked. */
  saved: string;
  /** My notes as last known on disk: more than was typed here when a continued
   *  recording added notes. */
  stored: string;
  /** My notes as the note was last loaded. */
  loaded: string;
  failed: boolean;
  /** Given up while a write was under way. */
  discarded: boolean;
  /** The pending autosave. */
  timer: number | undefined;
  running: Promise<void> | null;
  save: (text: string, base: string) => Promise<string>;
  /** Tells the open editor, if there is one. */
  onChange: (() => void) | null;
}
const unsavedNotes = new Map<string, NotesDraft>();

/** Write what is unsaved of My notes. False when it could not be written. */
async function flushNotes(summaryFile: string): Promise<boolean> {
  const draft = unsavedNotes.get(summaryFile);
  if (!draft) return true;
  const isCurrent = () => unsavedNotes.get(summaryFile) === draft;
  const write = async () => {
    while (isCurrent() && draft.text !== draft.saved) {
      window.clearTimeout(draft.timer); // this write is what it waits for
      const next = draft.text;
      try {
        draft.stored = await draft.save(next, draft.saved);
        draft.saved = next;
        draft.failed = false;
      } catch {
        draft.stored = draft.loaded; // notes added meanwhile
        // Never retry the same failed value automatically; blur, leaving or
        // the explicit retry action can try it again.
        if (draft.text === next) {
          window.clearTimeout(draft.timer); // set by typing that led back here
          draft.failed = true;
          return;
        }
      }
    }
  };
  draft.running ??= write().finally(() => {
    draft.running = null;
    if (isCurrent() && (draft.discarded || draft.text === draft.saved)) unsavedNotes.delete(summaryFile);
    draft.onChange?.();
  });
  await draft.running;
  return !unsavedNotes.has(summaryFile);
}

/** Give up what is unsaved. A write still under way is put back after it. */
function discardNotes(summaryFile: string) {
  const draft = unsavedNotes.get(summaryFile);
  if (!draft) return;
  draft.text = draft.saved;
  draft.failed = false;
  draft.discarded = true;
  window.clearTimeout(draft.timer);
  if (!draft.running) unsavedNotes.delete(summaryFile);
}

/**
 * My notes editor — an always-editable notes layer for the meeting, decoupled
 * from the AI summary (borrowed from meetily's separate meeting_notes store).
 * Autosaves the `## User Notes` section: debounced while typing and flushed on
 * blur/unmount. The textarea is the source of truth while focused, so a
 * background summary regenerate doesn't clobber in-progress typing.
 */
function MyNotesEditor({
  summaryFile,
  initialNotes,
  onUnsaved,
}: {
  summaryFile: string;
  initialNotes: string;
  /** True while something typed is not saved. */
  onUnsaved: (unsaved: boolean) => void;
}) {
  // mutateAsync is stable; the mutation wrapper changes on every render.
  const { mutateAsync } = useUpdateUserNotes();
  // Goes on with text an earlier editor of this note could not save (or is
  // still saving).
  const [draft] = React.useState<NotesDraft>(
    () =>
      unsavedNotes.get(summaryFile) ?? {
        text: initialNotes,
        saved: initialNotes,
        stored: initialNotes,
        loaded: initialNotes,
        failed: false,
        discarded: false,
        timer: undefined,
        running: null,
        save: (userNotes, baseNotes) => mutateAsync({ summaryFile, userNotes, baseNotes }),
        onChange: null,
      }
  );
  const [value, setValue] = React.useState(draft.text);
  const [saveFailed, setSaveFailed] = React.useState(draft.failed);
  const errorId = React.useId();
  const inputRef = React.useRef<HTMLTextAreaElement>(null);
  // What is stored is shown once nothing is unsaved and nobody is typing.
  const showStored = React.useCallback(() => {
    if (
      draft.running ||
      draft.text !== draft.saved ||
      document.activeElement === inputRef.current
    ) {
      return;
    }
    draft.saved = draft.stored;
    draft.text = draft.stored;
    setValue(draft.stored);
  }, [draft]);
  React.useEffect(() => {
    draft.loaded = initialNotes;
    if (draft.running) return; // the save returns what is stored
    draft.stored = initialNotes;
    showStored();
  }, [draft, initialNotes, showStored]);

  const flush = React.useCallback(() => {
    void flushNotes(summaryFile);
  }, [summaryFile]);

  // Unmounting (tab switch / navigation) writes any pending edit.
  React.useEffect(() => {
    const onDraftChange = () => {
      onUnsaved(draft.text !== draft.saved || draft.running !== null);
      setSaveFailed(draft.failed);
      showStored();
    };
    draft.onChange = onDraftChange;
    onDraftChange();
    return () => {
      draft.onChange = null;
      onUnsaved(false);
      window.clearTimeout(draft.timer); // it would write a later editor's draft
      flush();
    };
  }, [draft, flush, onUnsaved, showStored]);

  const onChange = (next: string) => {
    draft.text = next;
    draft.failed = false;
    draft.discarded = false;
    if (next !== draft.saved || draft.running) unsavedNotes.set(summaryFile, draft);
    else unsavedNotes.delete(summaryFile);
    onUnsaved(next !== draft.saved || draft.running !== null);
    setValue(next);
    setSaveFailed(false);
    window.clearTimeout(draft.timer);
    draft.timer = window.setTimeout(flush, 800);
  };
  const error = saveFailed ? t('myNotes.saveError') : null;

  return (
    <section className="flex flex-col gap-2" data-testid="my-notes">
      <textarea
        ref={inputRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => {
          flush();
          // Focus has not left the field yet.
          window.setTimeout(showStored, 0);
        }}
        aria-describedby={error ? errorId : undefined}
        placeholder={t('meeting.writeNotesPlaceholder')}
        spellCheck
        data-testid="my-notes-input"
        className="block w-full resize-none border-0 bg-transparent text-[15.5px] outline-none"
        style={{
          color: 'var(--fg-1)',
          fontFamily: 'var(--font-sans)',
          lineHeight: 1.65,
          minHeight: 360,
          maxWidth: '64ch',
        }}
      />
      {error && (
        <div className="flex flex-col items-start gap-2">
          <p id={errorId} role="alert" className="text-sm" style={{ color: 'var(--danger)' }}>
            {error}
          </p>
          <Button variant="outline" size="sm" onClick={flush}>{t('myNotes.retry')}</Button>
        </div>
      )}
    </section>
  );
}

/**
 * The inline editor's autosave state, next to the note's actions: quiet while
 * writing, a short "Saved" once on disk, and a retry when a write failed.
 * Nothing at all until the first edit.
 */
function SaveStatus({ state, onRetry }: { state: InlineSaveState; onRetry: () => void }) {
  const text =
    state.status === 'saving' || state.status === 'pending'
      ? t('noteInline.saving')
      : state.status === 'saved'
        ? t('noteInline.saved')
        : null;
  return (
    <span
      role="status"
      aria-live="polite"
      data-testid="note-save-status"
      data-status={state.status}
      className="mr-1 inline-flex items-center gap-1.5 text-[12px]"
      style={{ color: state.status === 'error' ? 'var(--danger)' : 'var(--fg-2)' }}
    >
      {state.status === 'error' ? (
        <>
          <span title={state.error ?? undefined}>{t('noteInline.saveFailed')}</span>
          <button
            type="button"
            onClick={onRetry}
            className="rounded px-1 underline underline-offset-2 hover:text-[color:var(--fg-1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)]"
          >
            {t('noteInline.retry')}
          </button>
        </>
      ) : (
        text
      )}
    </span>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h2
      className="text-[13px] font-semibold tracking-[0.01em]"
      style={{
        color: 'var(--fg-2)',
        fontFamily: 'var(--font-sans)',
        margin: 0,
      }}
    >
      {children}
    </h2>
  );
}

interface ChipV2Props {
  icon?: React.ReactNode;
  children: React.ReactNode;
  onClick?: () => void;
  title?: string;
}

function ChipV2({ icon, children, onClick, title }: ChipV2Props) {
  return (
    <button
      type="button"
      className="mv-chip"
      onClick={onClick}
      title={title}
      style={onClick ? undefined : { cursor: 'default' }}
    >
      {icon}
      <span>{children}</span>
    </button>
  );
}

const ActionIconButton = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string }
>(function ActionIconButton({ label, children, ...rest }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      className="inline-flex size-7 items-center justify-center rounded-md transition-colors hover:bg-[color:var(--surface-hover)] hover:text-[color:var(--fg-1)] disabled:opacity-50"
      style={{ color: 'var(--fg-2)' }}
      {...rest}
    >
      {children}
    </button>
  );
});

// ---------------------------------------------------------------------------
// Streaming view (kept in this file because StreamingView's pinned-indicator
// reads #ask-bar-slot dimensions; staying close to MeetingDetail keeps the
// scroll/position math explicit).
// ---------------------------------------------------------------------------

interface MarkdownBlock {
  type: 'heading' | 'bullet' | 'paragraph';
  text: string;
}

function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const lines = text.split('\n');
  const blocks: MarkdownBlock[] = [];
  let bulletBuffer: string[] = [];

  const flushBullets = () => {
    if (bulletBuffer.length === 0) return;
    bulletBuffer.forEach((t) => blocks.push({ type: 'bullet', text: t }));
    bulletBuffer = [];
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (/^#{1,3}\s+/.test(line)) {
      flushBullets();
      blocks.push({ type: 'heading', text: line.replace(/^#{1,3}\s+/, '') });
    } else if (/^[-*]\s+/.test(line)) {
      bulletBuffer.push(line.replace(/^[-*]\s+/, ''));
    } else if (line.trim() === '') {
      flushBullets();
    } else {
      flushBullets();
      blocks.push({ type: 'paragraph', text: line });
    }
  }
  flushBullets();
  return blocks.filter((b) => b.text.trim());
}

const CHAR_TRANSITION = 'top 0.12s ease-out';
const ROW_TRANSITION = 'top 0.35s cubic-bezier(0.45, 0, 0.55, 1)';

function StreamingView({
  text,
  phase,
  chunkProgress,
}: {
  text: string;
  phase: StreamPhase;
  chunkProgress?: { step: number; total: number } | null;
}) {
  const blocks = parseMarkdownBlocks(stripReasoning(text));
  const isStreaming = phase === 'analyzing' || phase === 'generating';

  const [prevBlocksCount, setPrevBlocksCount] = React.useState(blocks.length);
  const [firstNewIdx, setFirstNewIdx] = React.useState(blocks.length);
  if (blocks.length !== prevBlocksCount) {
    setFirstNewIdx(prevBlocksCount);
    setPrevBlocksCount(blocks.length);
  }

  const blocksContainerRef = React.useRef<HTMLDivElement>(null);
  const indicatorRef = React.useRef<HTMLDivElement>(null);
  const rowCountRef = React.useRef(blocks.length);
  const rowTransitionTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const currentTransitionRef = React.useRef(CHAR_TRANSITION);
  const naturalTopRef = React.useRef(0);
  const isPinnedRef = React.useRef(false);

  const repositionIndicator = React.useCallback(() => {
    const container = blocksContainerRef.current;
    const indicator = indicatorRef.current;
    if (!container || !indicator) return;

    const containerRect = container.getBoundingClientRect();
    const naturalViewportTop = containerRect.top + naturalTopRef.current;
    const indicatorH = 44;
    const askBar = document.getElementById('ask-bar-slot');
    const clearance = (askBar ? askBar.offsetHeight : 80) + 8;
    const pinnedViewportTop = window.innerHeight - indicatorH - clearance;

    if (naturalViewportTop <= pinnedViewportTop) {
      if (isPinnedRef.current) {
        isPinnedRef.current = false;
        indicator.style.transition = 'none';
        indicator.style.position = 'absolute';
        indicator.style.top = `${naturalTopRef.current}px`;
        indicator.style.left = '-12px';
        indicator.style.right = '-12px';
        indicator.style.width = '';
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (indicatorRef.current)
              indicatorRef.current.style.transition = currentTransitionRef.current;
          })
        );
        return;
      }
      indicator.style.position = 'absolute';
      indicator.style.top = `${naturalTopRef.current}px`;
      indicator.style.left = '-12px';
      indicator.style.right = '-12px';
      indicator.style.width = '';
    } else {
      if (!isPinnedRef.current) {
        isPinnedRef.current = true;
        indicator.style.transition = 'none';
      }
      indicator.style.position = 'fixed';
      indicator.style.top = `${pinnedViewportTop}px`;
      indicator.style.left = `${containerRect.left - 12}px`;
      indicator.style.right = 'auto';
      indicator.style.width = `${container.offsetWidth + 24}px`;
    }
  }, []);

  React.useLayoutEffect(() => {
    const container = blocksContainerRef.current;
    const indicator = indicatorRef.current;
    if (!container || !indicator) return;

    const newTop = container.offsetHeight;
    const isNewRow = blocks.length !== rowCountRef.current;

    if (isNewRow) {
      rowCountRef.current = blocks.length;
      currentTransitionRef.current = ROW_TRANSITION;
      if (rowTransitionTimerRef.current) clearTimeout(rowTransitionTimerRef.current);
      rowTransitionTimerRef.current = setTimeout(() => {
        currentTransitionRef.current = CHAR_TRANSITION;
        if (indicatorRef.current && !isPinnedRef.current) {
          indicatorRef.current.style.transition = CHAR_TRANSITION;
        }
      }, 360);
    }

    naturalTopRef.current = newTop;
    if (!isPinnedRef.current) {
      indicator.style.transition = currentTransitionRef.current;
    }
    repositionIndicator();
  });

  React.useEffect(() => {
    if (!isStreaming) return;
    window.addEventListener('scroll', repositionIndicator, { passive: true });
    return () => window.removeEventListener('scroll', repositionIndicator);
  }, [isStreaming, repositionIndicator]);

  React.useEffect(
    () => () => {
      if (rowTransitionTimerRef.current) clearTimeout(rowTransitionTimerRef.current);
    },
    []
  );

  const indicatorLabel = chunkProgress
    ? t('meeting.streamProgress.partial', { step: chunkProgress.step, total: chunkProgress.total })
    : phase === 'analyzing'
      ? t('meeting.streamProgress.analysing')
      : t('meeting.streamProgress.generating');

  return (
    <div className="relative">
      <div ref={blocksContainerRef} className="space-y-4">
        {blocks.map((block, i) => {
          const animate = i >= firstNewIdx;
          if (block.type === 'heading') {
            return <SectionTitle key={i}>{block.text}</SectionTitle>;
          }
          if (block.type === 'bullet') {
            return (
              <div key={i} className={cn('flex gap-2', animate && 'animate-fade-in')}>
                <span className="mt-[0.45em] size-1 flex-shrink-0 rounded-full bg-[color:var(--fg-2)]" />
                <p className="text-sm leading-[1.65]" style={{ color: 'var(--fg-1)' }}>
                  {block.text}
                </p>
              </div>
            );
          }
          return (
            <p
              key={i}
              className={cn('text-[15px] leading-[1.7]', animate && 'animate-fade-in')}
              style={{ color: 'var(--fg-1)' }}
            >
              {block.text}
            </p>
          );
        })}
      </div>
      {isStreaming && (
        <div
          ref={indicatorRef}
          className="pointer-events-none absolute -left-3 -right-3 flex h-11 items-center gap-2 rounded-lg px-3"
          style={{
            top: 0,
            background: 'var(--surface-raised)',
            boxShadow: 'var(--shadow-md)',
          }}
        >
          <span
            className="inline-block size-3 animate-spin-fast rounded-full border-2 border-transparent"
            style={{ borderTopColor: 'var(--fg-2)' }}
          />
          <span className="text-xs" style={{ color: 'var(--fg-1)' }}>
            {indicatorLabel}
          </span>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Folder picker (meeting → folder assignment via the chip dropdown)
// ---------------------------------------------------------------------------

const FOLDER_NONE = '__none__';
const FOLDER_NEW = '__new__';

function FolderPicker({
  summaryFile,
  assignedFolderIds,
}: {
  summaryFile: string;
  assignedFolderIds: string[];
}) {
  const folders = useFolders();
  const addMeeting = useAddMeetingToFolder();
  const removeMeeting = useRemoveMeetingFromFolder();
  const createFolder = useCreateFolder();
  const [newFolderName, setNewFolderName] = React.useState('');
  const [creatingFolder, setCreatingFolder] = React.useState(false);
  const [folderError, setFolderError] = React.useState<string | null>(null);
  const newFolderInputRef = React.useRef<HTMLInputElement>(null);

  const allFolders = folders.data ?? [];
  const serverFolderId = assignedFolderIds[0] ?? null;
  const [localFolderId, setLocalFolderId] = React.useState<string | null>(serverFolderId);
  const [prevServerFolderId, setPrevServerFolderId] = React.useState<string | null>(serverFolderId);
  if (serverFolderId !== prevServerFolderId) {
    setPrevServerFolderId(serverFolderId);
    setLocalFolderId(serverFolderId);
  }

  const currentFolder = allFolders.find((f) => f.id === localFolderId) ?? null;

  const assignFolder = async (nextFolderId: string | null) => {
    const previousFolderId = localFolderId;
    if (previousFolderId === nextFolderId) return;

    setFolderError(null);
    setLocalFolderId(nextFolderId);

    try {
      if (previousFolderId && nextFolderId) {
        await addMeeting.mutateAsync({ summaryFile, folderId: nextFolderId });
        try {
          await removeMeeting.mutateAsync({ summaryFile, folderId: previousFolderId });
        } catch (error) {
          await removeMeeting.mutateAsync({ summaryFile, folderId: nextFolderId }).catch(() => {
            // Query invalidation from the mutation hooks will restore server state.
          });
          throw error;
        }
        return;
      }

      if (previousFolderId) {
        await removeMeeting.mutateAsync({ summaryFile, folderId: previousFolderId });
      }
      if (nextFolderId) {
        await addMeeting.mutateAsync({ summaryFile, folderId: nextFolderId });
      }
    } catch (error) {
      setLocalFolderId(previousFolderId);
      setFolderError(getErrorMessage(error));
    }
  };

  const handleValueChange = (value: string) => {
    if (value === FOLDER_NEW) {
      setFolderError(null);
      setCreatingFolder(true);
      setTimeout(() => newFolderInputRef.current?.focus(), 50);
      return;
    }
    void assignFolder(value === FOLDER_NONE ? null : value);
  };

  const submitNewFolder = async () => {
    const name = newFolderName.trim();
    if (!name) {
      setCreatingFolder(false);
      setFolderError(null);
      return;
    }
    setFolderError(null);

    try {
      const result = await createFolder.mutateAsync({ name });
      setNewFolderName('');
      setCreatingFolder(false);
      await assignFolder(result.folder.id);
    } catch (error) {
      setFolderError(getErrorMessage(error));
    }
  };

  if (creatingFolder) {
    return (
      <div className="space-y-1">
        <div className="inline-flex h-9 items-center gap-1 rounded-md border border-border px-3 text-sm">
          <input
            ref={newFolderInputRef}
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void submitNewFolder();
              }
              if (e.key === 'Escape') {
                setNewFolderName('');
                setFolderError(null);
                setCreatingFolder(false);
              }
            }}
            onBlur={() => void submitNewFolder()}
            placeholder={t('meeting.folderNamePlaceholder')}
            className="w-28 bg-transparent outline-none placeholder:text-muted-foreground"
          />
        </div>
        {folderError && <p className="text-xs text-destructive">{folderError}</p>}
      </div>
    );
  }

  const currentFolderLabel = currentFolder?.name ?? t('meeting.addToFolder');

  return (
    <div className="space-y-1">
      <Select value={localFolderId ?? FOLDER_NONE} onValueChange={handleValueChange}>
        <SelectPrimitive.Trigger asChild>
          <button type="button" className="mv-chip">
            {currentFolderLabel}
          </button>
        </SelectPrimitive.Trigger>
        <SelectContent align="start">
          <SelectItem value={FOLDER_NONE}>{t('meeting.noFolder')}</SelectItem>
          <SelectSeparator />
          {allFolders.map((f) => (
            <SelectItem key={f.id} value={f.id}>
              {f.name}
            </SelectItem>
          ))}
          <SelectSeparator />
          <SelectItem value={FOLDER_NEW}>{t('meeting.newFolder')}</SelectItem>
        </SelectContent>
      </Select>
      {folderError && <p className="text-xs text-destructive">{folderError}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pure formatting / parsing helpers
// ---------------------------------------------------------------------------

function formatDetailDate(info: {
  processed_at?: string;
  updated_at?: string;
}): string | undefined {
  const raw = info.processed_at ?? info.updated_at;
  if (!raw) return undefined;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return undefined;
  // The only formatter that mixes words with a clock: English weekday/month
  // names, but the host's 12-vs-24-hour habit — see lib/locale.ts for why those
  // two are separated.
  return d.toLocaleString(UI_LOCALE, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: SYSTEM_HOUR12,
  });
}

// Compact date for the report-pill secondary line (e.g. "Jun 23"). Kept
// terser than formatDetailDate so the pill stays small.
function formatReportDate(raw?: string): string | undefined {
  if (!raw) return undefined;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toLocaleDateString(UI_LOCALE, { month: 'short', day: 'numeric' });
}

function formatDuration(seconds?: number): string | undefined {
  if (!seconds || seconds <= 0) return undefined;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.max(1, Math.floor(seconds % 60)); // imported meetings have fractions
  if (h > 0) return t('meeting.duration.hoursMinutes', { hours: h, minutes: m });
  if (m > 0) return t('meeting.duration.minutes', { minutes: m });
  return t('meeting.duration.seconds', { seconds: s });
}

interface DiscussionArea {
  title: string;
  analysis?: string;
}

function asDiscussionAreas(value: unknown): DiscussionArea[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v): DiscussionArea | null => {
      if (typeof v === 'string') return { title: v };
      if (typeof v !== 'object' || v === null) return null;
      const obj = v as Record<string, unknown>;
      const title = typeof obj.title === 'string' ? obj.title : '';
      const analysis = typeof obj.analysis === 'string' ? obj.analysis : undefined;
      if (!title && !analysis) return null;
      return { title: title || t('meeting.discussionTopicFallback'), analysis };
    })
    .filter((v): v is DiscussionArea => v !== null);
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  return t('meeting.errorFallback');
}

/** Pick which transcript flavour to ship to org. Diarised text (with
 *  [You]/[Others] tags) preferred when available so org viewers get the
 *  speaker-attributed view; falls back to the plain transcript. Returns
 *  an empty string for meetings with no transcript at all, which the
 *  upload path treats as "skip the second presign+PUT". Kept here next
 *  to composeShareBody so manual-share (MeetingDetail) and auto-backup
 *  (useRecording) can't drift out of sync. */
export function pickTranscriptForShare(meeting: Meeting): string {
  if (meeting.is_diarised && meeting.diarised_text) return meeting.diarised_text;
  return meeting.transcript ?? '';
}

/** Compose the markdown body that will be uploaded to S3 when sharing
 *  a local note. Mirrors what the local note view renders (minus the raw
 *  transcript) so colleagues see the same structured summary. */
export function composeShareBody(meeting: Meeting): string {
  const sections: string[] = [];

  const summary = meeting.summary ? stripReasoning(meeting.summary).trim() : undefined;
  if (summary) {
    sections.push(`## Summary\n\n${summary}`);
  }

  const topics = asDiscussionAreas(meeting.discussion_areas);
  if (topics.length) {
    const block = topics
      .map((t) => {
        const title = (t.title || '').trim();
        const analysis = (t.analysis || '').trim();
        if (title && analysis) return `### ${title}\n\n${analysis}`;
        return `### ${title || analysis}`;
      })
      .join('\n\n');
    sections.push(`## Key topics\n\n${block}`);
  }

  const keyPoints = (meeting.key_points ?? []).filter(Boolean);
  if (keyPoints.length) {
    sections.push(`## Key points\n\n${keyPoints.map((kp) => `- ${kp}`).join('\n')}`);
  }

  const actionItems = asStringArray(meeting.action_items);
  if (actionItems.length) {
    sections.push(`## Action items\n\n${actionItems.map((ai) => `- ${ai}`).join('\n')}`);
  }

  // Deliberately do NOT fall back to meeting.transcript here: the raw
  // transcript is excluded from shared notes by design (limits blast radius
  // if the bucket is ever leaked, and matches what local meeting views
  // already show in the body — summary, not transcript). If every structured
  // field is empty, return empty rather than secretly upload the transcript.
  return sections.join('\n\n');
}
