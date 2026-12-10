import * as React from 'react';
import {
  ArrowUp,
  ChevronRight,
  History,
  Sparkles,
} from 'lucide-react';
import { ChatHistoryRow } from '@/components/ChatHistoryRow';
import { FolderScopePicker, ORG_SHARED_SCOPE } from '@/components/FolderScopePicker';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from '@/components/ui/popover';
import { MeetingsShell } from '@/components/MeetingsShell';
import {
  useAllChatSessions,
  useChatSessions,
} from '@/hooks/useChatSessions';
import { useGlobalStreaming } from '@/hooks/useStreamingQuery';
import { useAiProvider } from '@/hooks/useAi';
import { useUserName } from '@/hooks/useSettings';
import { useOrgSession } from '@/hooks/useOrg';
import { GLOBAL_SCOPE, bucketKey, collectRequestAttachments, deriveSessionName, toBucketLabel, chatProviderReady } from '@/lib/chat';
import {
  AttachMenu,
  AttachmentCards,
  AttachmentPreviewDialog,
  AttachmentPrivacyHint,
  useComposerAttachments,
} from '@/components/chat/ComposerAttachments';
import type { ChatAttachment } from '@/lib/ipc';
import { BUILTIN_RECIPES, PresetGlyph, PRESET_COLORS, type Recipe } from '@/lib/recipes';
import { Mascot } from '@/components/Mascot';
import { ModelIndicator } from '@/components/ModelIndicator';
import { RecipeMenu } from '@/components/RecipeMenu';
import { useRecipes } from '@/hooks/useRecipes';
import { useSlashMenu } from '@/hooks/useSlashMenu';
import { trackChatTurn } from '@/lib/chatTurns';
import { getRouteParam, navigate, useRoute } from '@/lib/router';
import { t } from '@/i18n';

function TypewriterPlaceholder({ index, setIndex }: { index: number, setIndex: React.Dispatch<React.SetStateAction<number>> }) {
  const [text, setText] = React.useState('');
  const [isDeleting, setIsDeleting] = React.useState(false);
  const prefersReducedMotion = React.useSyncExternalStore(
    (callback) => {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      mq.addEventListener('change', callback);
      return () => mq.removeEventListener('change', callback);
    },
    () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );

  React.useEffect(() => {
    if (prefersReducedMotion) return;
    let timeout: ReturnType<typeof setTimeout>;
    const currentFullText = BUILTIN_RECIPES[index].label;

    if (isDeleting) {
      if (text === '') {
        timeout = setTimeout(() => {
          setIsDeleting(false);
          setIndex((i) => (i + 1) % BUILTIN_RECIPES.length);
        }, 400);
      } else {
        timeout = setTimeout(() => {
          setText(currentFullText.substring(0, text.length - 1));
        }, 30);
      }
    } else {
      if (text === currentFullText) {
        timeout = setTimeout(() => {
          setIsDeleting(true);
        }, 3000); // long pause when fully typed
      } else {
        timeout = setTimeout(() => {
          setText(currentFullText.substring(0, text.length + 1));
        }, 80); // natural typing speed
      }
    }

    return () => clearTimeout(timeout);
  }, [text, isDeleting, index, prefersReducedMotion]);

  const presetColor = PRESET_COLORS[index % PRESET_COLORS.length];

  return (
    <div aria-hidden="true" className="pointer-events-none absolute left-3 top-[10px] flex items-center gap-2">
      <PresetGlyph color={presetColor} size={22} />
      <span style={{ color: 'var(--fg-muted)', fontSize: 16 }}>
        {prefersReducedMotion ? BUILTIN_RECIPES[index].label : text}
        {!prefersReducedMotion && (
          <>
            <style>{`
              @keyframes cursor-blink {
                0%, 100% { opacity: 1; }
                50% { opacity: 0; }
              }
            `}</style>
            <span
              className="font-medium ml-[1px]"
              style={{
                color: 'var(--fg-1)',
                animation: 'cursor-blink 1s step-end infinite'
              }}
            >
              |
            </span>
          </>
        )}
      </span>
    </div>
  );
}

export function Chat() {
  const allSessions = useAllChatSessions();
  // Reuse useChatSessions's persist/createSession with the global sentinel
  // so saves go through the same atomic-write path.
  const chat = useChatSessions(GLOBAL_SCOPE, null);
  const streaming = useGlobalStreaming();
  const provider = useAiProvider();
  const userName = useUserName();
  const orgSession = useOrgSession();
  // When signed in to an org adapter, the greeting reflects the org identity
  // (first name from "Alice Chen") so the demo feels like switching users.
  // Falls back to the local user-name setting when no org session is active.
  const greetingName =
    orgSession.data?.signedIn && orgSession.data?.name
      ? orgSession.data.name.split(' ')[0]
      : userName.data;

  const recipes = useRecipes();
  const [input, setInput] = React.useState('');
  const [isFocused, setIsFocused] = React.useState(false);
  const [suggestedIndex, setSuggestedIndex] = React.useState(0);
  // Scope: null = ask across every note. Folder ID limits the corpus
  // server-side. Default null so first-time users get the broadest
  // possible answer.
  const [scopeFolderId, setScopeFolderId] = React.useState<string | null>(null);
  const submittingRef = React.useRef(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  const isAdapter = provider.data?.ai_provider === 'adapter';
  // Cloud/local/remote readiness is the shared core (chatProviderReady); adapter
  // adds an active-org-session requirement here (a signed-out adapter user would
  // otherwise get an opaque submit failure). Local/remote answer over a
  // context-capped, most-recent slice (the backend sizes the corpus to the
  // model's window) — see the hint below.
  const orgSignedIn = orgSession.data?.signedIn === true;
  const providerReady =
    chatProviderReady(provider.data) || (isAdapter && orgSignedIn);
  const orgScopeActive = scopeFolderId === ORG_SHARED_SCOPE;
  const ready = providerReady || orgScopeActive;
  // Documents attached to the question being written (cards above the input).
  // Shared-notes questions go through the org adapter, which has no channel
  // for them, so attaching is off in that scope and a notice says why.
  const attach = useComposerAttachments({ enabled: ready && !orgScopeActive });
  const [previewAttachment, setPreviewAttachment] = React.useState<ChatAttachment | null>(null);

  // Recents = global-scope chats only (sessions started from THIS tab),
  // never the in-meeting AskBar history.
  const allRecents = React.useMemo(() => {
    const list = allSessions.data?.sessions ?? [];
    return list
      .filter((s) => s.summaryFile === GLOBAL_SCOPE)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [allSessions.data?.sessions]);

  // Default view shows the 8 most-recent chats; "See all" expands to the
  // full list grouped by time bucket (Today / Last 2 weeks / April / …).
  // Hide the toggle entirely when the list already fits.
  const COLLAPSED_LIMIT = 8;
  const [recentsExpanded, setRecentsExpanded] = React.useState(false);
  const canExpand = allRecents.length > COLLAPSED_LIMIT;
  const recents = recentsExpanded ? allRecents : allRecents.slice(0, COLLAPSED_LIMIT);
  const groupedRecents = React.useMemo(() => {
    if (!recentsExpanded) return null;
    const now = Date.now();
    const groups = new Map<string, typeof allRecents>();
    for (const s of allRecents) {
      const k = bucketKey(s.updatedAt, now);
      const arr = groups.get(k) ?? [];
      arr.push(s);
      groups.set(k, arr);
    }
    return Array.from(groups.entries()).map(([key, sessions]) => ({
      key,
      label: toBucketLabel(key),
      sessions,
    }));
  }, [recentsExpanded, allRecents]);

  const [submitError, setSubmitError] = React.useState<string | null>(null);
  const submit = async (raw: string) => {
    const q = raw.trim();
    // Org-scoped chat doesn't depend on the cloud-key gate (it goes through
    // the adapter's centrally-managed key). Local chat still does.
    const isOrgScope = scopeFolderId === ORG_SHARED_SCOPE;
    if (!q || submittingRef.current) return;
    if (!isOrgScope && !providerReady) return;
    submittingRef.current = true;
    setSubmitError(null);
    let createdSessionId: string | null = null;
    // The documents go with the message (they stay in context for follow-ups);
    // the composer lets go of them once the message is on disk.
    const attachments = isOrgScope ? [] : attach.pending;
    try {
      createdSessionId = await chat.createSession(deriveSessionName(q), scopeFolderId);
      await chat.appendMessage(createdSessionId, {
        role: 'user',
        context: scopeFolderId ?? 'notes',
        content: q,
        ts: Date.now(),
        ...(attachments.length ? { attachments } : {}),
      });
      setInput('');
      if (attachments.length) attach.clear();

      // Streaming for both local AND org scope — startGlobalStream picks
      // the right backend internally based on folderId.
      const streamId = streaming.startGlobalStream(
        q, scopeFolderId, undefined, createdSessionId,
        collectRequestAttachments([], attachments),
      );
      // Record the handoff under THIS sessionId so a fast double-submit
      // can't clobber an earlier in-flight stream before the conversation
      // page mounts and claims it.
      recordPendingNewChat({ sessionId: createdSessionId, streamId, folderId: scopeFolderId });
      trackChatTurn({ sessionId: createdSessionId, streamId, context: scopeFolderId ?? 'notes' });
      navigate(`/chat/${encodeURIComponent(createdSessionId)}`);
    } catch (err) {
      // appendMessage / startGlobalStream / createSession can all fail
      // (disk full, IPC error, cloud-key revoked). Surface the error,
      // restore the user's text so they don't have to retype, and roll
      // back the empty session so it doesn't appear in History/Recents.
      const message = err instanceof Error ? err.message : t('chat.home.sendFailed');
      setSubmitError(message);
      setInput(q);
      if (createdSessionId) {
        try {
          await chat.deleteSession(createdSessionId);
        } catch {
          // best-effort cleanup
        }
      }
    } finally {
      submittingRef.current = false;
    }
  };

  // Cookbooks → Recipes → Run lands here as /chat?recipe=<id>: fill the
  // composer with that recipe's prompt for the user to review and send.
  const route = useRoute();
  const recipeParam = getRouteParam(route, 'recipe');
  const recipeToFill = recipeParam ? recipes.find((r) => r.id === recipeParam) : undefined;
  React.useEffect(() => {
    if (!recipeToFill) return;
    setInput(recipeToFill.prompt);
    inputRef.current?.focus();
    navigate('/chat');
  }, [recipeToFill]);

  const slash = useSlashMenu({ recipes, input, setInput, enabled: ready });
  const presetsOpen = slash.open;
  const onPickPreset = (recipe: Recipe) => {
    slash.pick(recipe);
    inputRef.current?.focus();
  };

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submit(input);
  };

  return (
    <MeetingsShell activeSummaryFile={null}>
      <div className="mx-auto flex w-full max-w-[640px] flex-col min-h-[calc(100vh-64px)] px-2">
        <div className="h-[14vh] min-h-[72px] flex-shrink-0" />

        <div className="w-full">
          <Mascot resting={isFocused || input !== ''} />
          <h1
          className="mb-8 text-center"
          style={{
            fontFamily: 'var(--font-serif)',
            fontSize: 36,
            lineHeight: 1.1,
            letterSpacing: '-0.03em',
            color: 'var(--fg-1)',
          }}
        >
          {greetingName ? (
            <>
              {t('chat.home.greeting.prefix')}{' '}<span style={{ fontStyle: 'italic', fontWeight: 500 }}>{greetingName}</span>{t('chat.home.greeting.suffix')}
            </>
          ) : (
            t('chat.home.greeting.anonymous')
          )}
        </h1>

        {!providerReady && !orgScopeActive && provider.isFetched && <ProviderRequiredBanner />}
        {submitError && (
          <div
            role="alert"
            className="mb-4 rounded-md border px-3 py-2 text-[13px]"
            style={{
              borderColor: 'var(--border-subtle)',
              background: 'var(--danger-bg)',
              color: 'var(--danger)',
            }}
          >
            {submitError}
          </div>
        )}

        <Popover open={presetsOpen} onOpenChange={(next) => !next && slash.close()}>
          <PopoverAnchor asChild>
            <form
              onSubmit={onSubmit}
              data-tip-anchor="chat-composer"
              className="glass-input-wrapper mb-12 p-3 relative"
              style={{
                opacity: ready ? 1 : 0.6,
                ...(attach.dragOver ? { outline: '2px dashed var(--border-subtle)', outlineOffset: 2 } : {}),
              }}
              {...attach.dropProps}
            >
              {(attach.pending.length > 0 || attach.error) && (
                <div className="mb-2 flex flex-col gap-2 px-1 pt-1" data-testid="chat-attachments-pending">
                  <AttachmentCards attachments={attach.pending} onOpen={setPreviewAttachment} onRemove={attach.remove} />
                  {attach.error && (
                    <p role="alert" className="px-1 text-[12px]" style={{ color: 'var(--danger)' }}>
                      {attach.error}
                    </p>
                  )}
                  {attach.pending.length > 0 && (orgScopeActive
                    ? <p className="px-1 text-[11.5px]" style={{ color: 'var(--fg-muted)' }} data-testid="chat-attachment-org-notice">{t('chat.attach.orgNotice')}</p>
                    : <AttachmentPrivacyHint provider={provider.data} />)}
                </div>
              )}
              <div className="relative">
                {ready && !input && !presetsOpen && !isFocused && <TypewriterPlaceholder index={suggestedIndex} setIndex={setSuggestedIndex} />}
                <input
                  ref={inputRef}
                  aria-label={t('chat.presets.composerLabel')}
                  type="text"
                  value={input}
                  onFocus={() => setIsFocused(true)}
                  onBlur={() => setIsFocused(false)}
                  onChange={(e) => setInput(e.target.value)}
                  onPaste={attach.onPaste}
                  onKeyDown={(e) => {
                    if (slash.onKeyDown(e)) return;
                    if (e.key === 'Tab' && input === '' && ready) {
                      e.preventDefault();
                      setInput(BUILTIN_RECIPES[suggestedIndex].prompt);
                      return;
                    }
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void submit(input);
                    }
                  }}
                  disabled={!ready}
                  placeholder={ready ? (isFocused && !input && !presetsOpen ? `/ ${BUILTIN_RECIPES[suggestedIndex].label}` : '') : t('chat.home.providerRequiredPlaceholder')}
                  className="block w-full bg-transparent px-3 pb-4 pt-2.5 outline-none disabled:cursor-not-allowed placeholder:text-[color:var(--fg-muted)]"
                  style={{ fontSize: 16, color: 'var(--fg-1)', fontFamily: 'var(--font-sans)', fontWeight: 400 }}
                />
              </div>
          <div className="flex items-center justify-between gap-2 px-2 pb-1">
            <div className="flex items-center gap-1">
              <AttachMenu onUpload={() => void attach.pick()} disabled={!ready || orgScopeActive} busy={attach.busy} />
              <FolderScopePicker value={scopeFolderId} onChange={setScopeFolderId} />
              <ModelIndicator provider={provider.data} />
            </div>
            <div className="flex items-center gap-1">
              <button
                type="submit"
                disabled={!input.trim() || !ready}
                className="inline-flex size-7 items-center justify-center rounded-full transition-colors hover:bg-[color:var(--surface-hover)] disabled:opacity-40"
                style={{ color: 'var(--fg-1)' }}
                aria-label={t('chat.home.send')}
              >
                <ArrowUp className="size-[14px]" />
              </button>
            </div>
          </div>
        </form>
          </PopoverAnchor>
          <PopoverContent
            align="start"
            sideOffset={8}
            className="w-[var(--radix-popover-trigger-width)] max-w-none p-1"
            // Don't yank focus from the input when the popover opens — the
            // user is mid-typing and Enter/Esc need to keep working there.
            onOpenAutoFocus={(e) => e.preventDefault()}
          >
            <RecipeMenu
              recipes={slash.filtered}
              selectedIndex={slash.selected}
              onHover={slash.setSelected}
              onPick={onPickPreset}
            />
          </PopoverContent>
        </Popover>
        <AttachmentPreviewDialog attachment={previewAttachment} onClose={() => setPreviewAttachment(null)} />

        <section className="mt-6 flex-1 w-full">
          <SectionHead
            title={t('chat.home.recents')}
            action={
              canExpand ? (
                <button
                  type="button"
                  onClick={() => setRecentsExpanded((v) => !v)}
                  className="inline-flex items-center gap-0.5 text-[12px] transition-colors hover:text-[color:var(--fg-1)]"
                  style={{ color: 'var(--fg-2)' }}
                >
                  {recentsExpanded ? t('chat.home.showLess') : t('chat.home.seeAll')}
                  <ChevronRight
                    className={`size-[12px] transition-transform ${recentsExpanded ? 'rotate-90' : ''}`}
                  />
                </button>
              ) : undefined
            }
          />
          {allRecents.length === 0 ? (
            <div
              className="py-12 text-center text-[14px]"
              style={{
                color: 'var(--fg-muted)',
              }}
            >
              <div className="mb-3 flex justify-center">
                <History className="size-4 text-muted-foreground" />
              </div>
              {t('chat.home.noPastChats')}
              {ready && (
                <div className="mt-4 flex justify-center">
                  <button
                    type="button"
                    onClick={() => {
                      setInput(BUILTIN_RECIPES[0].prompt);
                      inputRef.current?.focus();
                    }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full border px-3.5 text-[13px] transition-colors hover:bg-[color:var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent-primary)]"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-raised)', color: 'var(--fg-1)' }}
                  >
                    <Sparkles aria-hidden className="size-[13px]" style={{ color: 'var(--fg-2)' }} />
                    {t('chat.home.tryRecipe', { label: BUILTIN_RECIPES[0].label })}
                  </button>
                </div>
              )}
            </div>
          ) : recentsExpanded && groupedRecents ? (
            <div className="flex flex-col">
              {groupedRecents.map((group) => (
                <div key={group.key} className="mb-2 last:mb-0">
                  <div
                    className="px-1 pb-1 pt-2 text-[11px] font-medium"
                    style={{ color: 'var(--fg-muted)' }}
                  >
                    {group.label}
                  </div>
                  {group.sessions.map((s) => (
                    <ChatHistoryRow
                      key={s.id}
                      session={s}
                      showTime
                      onRename={(name) => void chat.renameSession(s.id, name)}
                      onDelete={() => void chat.deleteSession(s.id)}
                    />
                  ))}
                </div>
              ))}
            </div>
          ) : (
            <div className="flex flex-col">
              {recents.map((s) => (
                <ChatHistoryRow
                  key={s.id}
                  session={s}
                  showTime
                  onRename={(name) => void chat.renameSession(s.id, name)}
                  onDelete={() => void chat.deleteSession(s.id)}
                />
              ))}
            </div>
          )}
        </section>
        </div>
      </div>
    </MeetingsShell>
  );
}

// Module-level handoff between the entry page (kicks off the stream right
// before navigating) and the conversation page (picks up the stream id +
// session id on mount). Avoids stuffing them in the URL.
//
// Keyed by sessionId so a fast double-submit can't clobber an earlier
// in-flight handoff before the conversation page mounts to claim it.
export interface PendingNewChat {
  sessionId: string;
  streamId: string;
  folderId: string | null;
}
const pendingNewChats = new Map<string, PendingNewChat>();

export function recordPendingNewChat(pending: PendingNewChat) {
  pendingNewChats.set(pending.sessionId, pending);
}

export function consumePendingNewChat(sessionId: string): PendingNewChat | null {
  const out = pendingNewChats.get(sessionId);
  if (!out) return null;
  pendingNewChats.delete(sessionId);
  return out;
}

function ProviderRequiredBanner() {
  return (
    <div
      className="mb-4 flex items-start gap-3 rounded-md border px-3 py-2.5 text-[13px]"
      style={{
        borderColor: 'var(--border-subtle)',
        background: 'var(--surface-sunken)',
        color: 'var(--fg-2)',
      }}
    >
      <Sparkles className="mt-0.5 size-[14px] flex-shrink-0" style={{ color: 'var(--fg-2)' }} />
      <div className="flex-1">
        {t('chat.home.providerNotReady.beforeLink')}{' '}
        <button
          type="button"
          className="underline transition-colors hover:text-[color:var(--fg-1)]"
          onClick={() => navigate('/settings')}
          style={{ color: 'var(--fg-1)' }}
        >
          {t('chat.home.providerNotReady.link')}
        </button>
        .
      </div>
    </div>
  );
}

function SectionHead({
  title,
  action,
}: {
  title: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="mb-3 flex items-baseline justify-between">
      <h2 className="text-[13px] font-medium tracking-[-0.005em]" style={{ color: 'var(--fg-1)' }}>
        {title}
      </h2>
      {action}
    </div>
  );
}
