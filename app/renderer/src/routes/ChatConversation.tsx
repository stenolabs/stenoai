import * as React from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  Square,
} from 'lucide-react';
import { FolderScopePicker, ORG_SHARED_SCOPE } from '@/components/FolderScopePicker';
import { ChatHistoryRow } from '@/components/ChatHistoryRow';
import { MeetingsShell } from '@/components/MeetingsShell';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { ModelIndicator } from '@/components/ModelIndicator';
import { RecipeMenu } from '@/components/RecipeMenu';
import { useRecipes } from '@/hooks/useRecipes';
import { useSlashMenu } from '@/hooks/useSlashMenu';
import {
  useAllChatSessions,
  useChatSessions,
  type ChatMessage,
} from '@/hooks/useChatSessions';

// Stable empty-array sentinel so `messages` keeps the same reference when
// session is null/loading — otherwise the useMemo around it would produce
// a fresh `[]` on every render, invalidating downstream deps.
const EMPTY_MESSAGES: ChatMessage[] = [];
import { useGlobalStreaming } from '@/hooks/useStreamingQuery';
import { AgentRecord, LiveAgentTrail } from '@/components/chat/ChatAgentTrail';
import { chatTurnInMessages, setChatTurnSaveFailed, trackChatTurn, untrackChatTurn, useChatTurn } from '@/lib/chatTurns';
import { useLocalAiNotSetUp } from '@/hooks/useModels';
import { ProviderRequiredBanner } from '@/components/chat/ProviderRequiredBanner';
import { useAiProvider } from '@/hooks/useAi';
import { useOrgSession } from '@/hooks/useOrg';
import { navigate } from '@/lib/router';
import {
  GLOBAL_SCOPE,
  boundedChatHistory,
  bucketKey,
  collectRequestAttachments,
  countConversationAttachments,
  MAX_CHAT_ATTACHMENTS,
  deriveSessionName,
  toBucketLabel,
  chatComposerReady,
} from '@/lib/chat';
import {
  AttachMenu,
  AttachmentCards,
  AttachmentPreviewDialog,
  AttachmentPrivacyHint,
  useComposerAttachments,
} from '@/components/chat/ComposerAttachments';
import type { ChatAttachment } from '@/lib/ipc';
import { consumePendingNewChat } from '@/routes/Chat';
import { renderMarkdown } from '@/lib/markdown';
import { aiErrorCode, aiErrorSavedText } from '@/lib/aiError';
import { AiErrorNotice } from '@/components/chat/AiErrorNotice';
import { t } from '@/i18n';
import { isComposingKey } from '@/lib/ime';

interface ChatConversationProps {
  sessionId: string;
}

export function ChatConversation({ sessionId }: ChatConversationProps) {
  const scopeOwnerRef = React.useRef(sessionId);
  React.useLayoutEffect(() => {
    scopeOwnerRef.current = sessionId;
  });
  const allSessions = useAllChatSessions();
  const chat = useChatSessions(GLOBAL_SCOPE, null);
  const { setActiveId } = chat;
  const streaming = useGlobalStreaming();
  const provider = useAiProvider();
  const orgSession = useOrgSession();

  const [input, setInput] = React.useState('');
  // The live answer for this session, if any (it outlives this page: see lib/chatTurns).
  const activeTurn = useChatTurn(sessionId);
  const activeStreamId = activeTurn?.streamId ?? null;
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const recipes = useRecipes();
  // Folder scope persists for the lifetime of the conversation page mount.
  // The entry page's scope is handed off via consumePendingNewChat; later
  // turns in the same conversation can be re-scoped from this composer.
  const [scopeFolderId, setScopeFolderId] = React.useState<string | null>(null);
  const submittingRef = React.useRef(false);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);

  // Same rule as the Chat tab; local/remote answer over a context-capped,
  // most-recent slice (see hint).
  const notSetUp = useLocalAiNotSetUp();
  const providerReady = !notSetUp && chatComposerReady(provider.data, orgSession.data?.signedIn === true);
  // Org-scoped follow-ups go through the adapter and don't need the local
  // cloud provider configured — the cloud-key gate becomes irrelevant.
  const isOrgScope = (s: string | null | undefined) => s === ORG_SHARED_SCOPE;
  const ready = providerReady || isOrgScope(scopeFolderId);
  // Documents attached to the next message. Earlier messages' documents stay
  // in context on their own (collectRequestAttachments); these are the new ones.
  const attach = useComposerAttachments({ enabled: ready && !isOrgScope(scopeFolderId), owner: sessionId });
  const [previewAttachment, setPreviewAttachment] = React.useState<ChatAttachment | null>(null);

  // Make THIS session the active one as soon as the route mounts so
  // chat.activeSession / chat.appendMessage operate on the right record
  // instead of whichever one useChatSessions's auto-restore landed on.
  React.useEffect(() => {
    setActiveId(sessionId);
  }, [sessionId, setActiveId]);

  // Pick up an in-flight stream the entry page kicked off right before
  // navigating, so we don't lose its tokens during the route change.
  // The entry page's chosen scope rides along with the handoff so the
  // composer here starts with the same folder context.
  React.useEffect(() => {
    const pending = consumePendingNewChat(sessionId);
    if (pending) setScopeFolderId(pending.folderId);
  }, [sessionId]);

  const session = React.useMemo(() => {
    const list = allSessions.data?.sessions ?? [];
    return list.find((s) => s.id === sessionId) ?? null;
  }, [allSessions.data?.sessions, sessionId]);

  const restoredScopeRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (session && restoredScopeRef.current !== session.id) {
      restoredScopeRef.current = session.id;
      setScopeFolderId(session.scopeFolderId ?? null);
    }
  }, [session]);

  const otherSessions = React.useMemo(() => {
    const list = allSessions.data?.sessions ?? [];
    return list
      .filter((s) => s.summaryFile === GLOBAL_SCOPE)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [allSessions.data?.sessions]);

  // Group sessions into time buckets for the History dropdown ("Today",
  // "Last 2 weeks", "April", etc.) — same pattern Granola uses. Order is
  // determined by the highest updatedAt in each group, so a stale "April"
  // group sinks below a fresh "Today" automatically.
  const groupedSessions = React.useMemo(() => {
    const groups = new Map<string, typeof otherSessions>();
    const now = Date.now();
    for (const s of otherSessions) {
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
  }, [otherSessions]);

  const activeStream = activeStreamId ? streaming.streams[activeStreamId] : null;
  const isStreaming = activeStream?.status === 'streaming';
  const slash = useSlashMenu({ recipes, input, setInput, enabled: ready && !isStreaming });

  // ChatTurnPersister saves the answer when it finishes, even if this page is gone.

  // Virtualized message list. Long meetings produce thousands of messages
  // (diarised replay + long prompts), and rendering them all on every
  // streaming-text update or message append made input feel laggy on
  // longer conversations. The virtualizer only mounts what's visible
  // (+ overscan), so frame time stays O(visible) instead of O(messages).
  //
  // The streaming bubble is rendered as a synthetic last item when
  // `isStreaming`, derived at render time rather than cloned into a new
  // array — cloning per token was O(messages) work on every streaming
  // update, which defeated the virtualization.
  const messages = React.useMemo(
    () => session?.messages ?? EMPTY_MESSAGES,
    [session?.messages],
  );
  // The live bubble stays while the turn is tracked: streaming, or (saveFailed)
  // waiting for the user, so a finished answer whose save failed is still on
  // screen rather than dropped. While the save is in flight the saved message
  // is already in `messages`, so the live bubble steps aside to avoid showing
  // the answer twice; a failed save rolls it back and the live bubble returns.
  const streamingContent = activeTurn !== null && activeStream && !chatTurnInMessages(activeTurn, messages)
    ? activeStream.text || ''
    : null;
  const totalItems = messages.length + (streamingContent !== null ? 1 : 0);

  const rowVirtualizer = useVirtualizer({
    count: totalItems,
    getScrollElement: () => scrollRef.current,
    // Bubbles are typically 60-120 px tall; measureElement reads the real
    // height on first paint so the estimate only matters for off-screen
    // items that haven't been mounted yet.
    estimateSize: () => 96,
    overscan: 6,
  });

  // Keep the conversation pinned to the bottom on new content. Mirrors
  // the previous `scrollTop = scrollHeight` behaviour but routed through
  // the virtualizer so the target row is actually materialised before the
  // scroll lands at the right offset.
  React.useEffect(() => {
    if (totalItems === 0) return;
    rowVirtualizer.scrollToIndex(totalItems - 1, { align: 'end' });
  }, [totalItems, streamingContent, rowVirtualizer]);

  // More documents in this chat than one question can carry: the oldest stay
  // out (collectRequestAttachments keeps the newest), and the composer says so.
  const documentCount = countConversationAttachments(messages, attach.pending);
  const documentOverflow = !isOrgScope(scopeFolderId) && documentCount > MAX_CHAT_ATTACHMENTS;

  const [submitError, setSubmitError] = React.useState<string | null>(null);
  const submit = async (raw: string) => {
    const q = raw.trim();
    if (!q || isStreaming || submittingRef.current || !ready || !session) return;
    // A document still being read would be left behind by the question.
    if (attach.busy && !isOrgScope(scopeFolderId)) return;
    submittingRef.current = true;
    setSubmitError(null);
    let appended = false;
    const attachments = isOrgScope(scopeFolderId) ? [] : attach.pending;
    attach.hold(attachments);
    try {
      await chat.appendMessage(session.id, {
        role: 'user',
        context: scopeFolderId ?? 'notes',
        content: q,
        ts: Date.now(),
        ...(attachments.length ? { attachments } : {}),
      });
      appended = true;
      setInput('');
      attach.sent(attachments);

      // Follow-ups include only bounded history from the selected context, and
      // every document attached so far in this conversation (newest kept first).
      const history = boundedChatHistory(session.messages ?? [], scopeFolderId ?? 'notes', 'notes');
      const streamId = streaming.startGlobalStream(
        q, scopeFolderId, history, session.id,
        collectRequestAttachments(session.messages ?? [], attachments),
      );
      trackChatTurn({ sessionId: session.id, streamId, context: scopeFolderId ?? 'notes' });
    } catch (err) {
      // Disk write / IPC / streaming setup can all fail. Surface the error.
      // Only restore the input if nothing made it to disk — once the user
      // message is persisted it's already visible in the thread, and
      // re-populating the box would duplicate it on the next submit.
      const message = err instanceof Error ? err.message : 'Failed to send';
      setSubmitError(message);
      if (!appended) setInput(q);
    } finally {
      attach.release(attachments);
      submittingRef.current = false;
    }
  };

  // Ask the latest question again after a failed answer, without repeating
  // the question in the thread.
  const retry = () => {
    if (isStreaming || submittingRef.current || !ready || !session) return;
    const list = session.messages ?? [];
    const at = list.map((m) => m.role).lastIndexOf('user');
    if (at === -1) return;
    const history = boundedChatHistory(list.slice(0, at), scopeFolderId ?? 'notes', 'notes');
    const streamId = streaming.startGlobalStream(
      list[at].content, scopeFolderId, history, session.id,
      collectRequestAttachments(list.slice(0, at + 1), []),
    );
    trackChatTurn({ sessionId: session.id, streamId, context: scopeFolderId ?? 'notes' });
  };

  const stop = () => {
    if (!activeStreamId) return;
    streaming.cancelStream(activeStreamId);
  };

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submit(input);
  };

  // Session might not exist yet on cold reload (allSessions is still
  // loading). Show a soft loading state rather than dumping the user
  // back to /chat — the URL is the source of truth.
  if (!session && allSessions.isFetched) {
    return (
      <MeetingsShell activeSummaryFile={null}>
        <div className="mx-auto max-w-[640px] py-20 text-center">
          <h1 className="mv-title mb-3">Chat not found.</h1>
          <p className="text-[14px]" style={{ color: 'var(--fg-2)' }}>
            This conversation may have been deleted.
          </p>
          <button
            type="button"
            onClick={() => navigate('/chat')}
            className="mt-4 inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-[13px] transition-colors hover:bg-[color:var(--surface-hover)]"
            style={{ color: 'var(--fg-1)', background: 'var(--surface-raised)' }}
          >
            <ArrowLeft className="size-[13px]" />
            Back to Chat
          </button>
        </div>
      </MeetingsShell>
    );
  }

  return (
    // bleed: skip AppShell's centered scroll wrapper (which has pb-36 baked
    // in) so we can own the layout — flex column with a scrolling message
    // area + composer pinned to the bottom of the viewport with no padding
    // gap underneath.
    <MeetingsShell activeSummaryFile={null} bleed>
      <div className="flex min-h-0 flex-1 flex-col" style={{ background: 'var(--page)' }}>
        {/* Toolbar — back, History dropdown, New chat. */}
        <div className="mx-auto flex w-full max-w-[760px] items-center justify-between gap-2 px-10 pb-3 pt-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => navigate('/chat')}
              className="inline-flex size-8 items-center justify-center rounded-md transition-colors hover:bg-[color:var(--surface-hover)]"
              style={{ color: 'var(--fg-2)' }}
              aria-label="Back to Chat"
              title="Back to Chat"
            >
              <ArrowLeft className="size-[15px]" />
            </button>

            <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="ml-1 inline-flex items-center gap-1 rounded-full border px-3 py-1.5 text-[13px] transition-colors hover:bg-[color:var(--surface-hover)]"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--fg-1)',
                    background: 'var(--surface-raised)',
                  }}
                  aria-label="Switch chat"
                >
                  History
                  <ChevronDown className="size-[12px]" style={{ color: 'var(--fg-2)' }} />
                </button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-[320px] p-1">
                {otherSessions.length === 0 ? (
                  <div className="px-3 py-3 text-[13px]" style={{ color: 'var(--fg-2)' }}>
                    No other chats yet.
                  </div>
                ) : (
                  <div className="max-h-[420px] overflow-y-auto py-1">
                    {/* Few chats → flat list, no group headers (less visual
                        noise). Many chats → grouped by time bucket so old
                        ones are findable. */}
                    {otherSessions.length <= 5 ? (
                      otherSessions.map((s) => (
                        <ChatHistoryRow
                          key={s.id}
                          session={s}
                          activeId={sessionId}
                          onSelect={() => setHistoryOpen(false)}
                          onRename={(name) => void chat.renameSession(s.id, name)}
                          onDelete={async () => {
                            const wasActive = s.id === sessionId;
                            await chat.deleteSession(s.id);
                            if (wasActive) navigate('/chat');
                          }}
                        />
                      ))
                    ) : (
                      groupedSessions.map((group) => (
                        <div key={group.key} className="mb-1.5 last:mb-0">
                          <div
                            className="px-2 pb-0.5 pt-1 text-[11px] font-medium"
                            style={{ color: 'var(--fg-muted)' }}
                          >
                            {group.label}
                          </div>
                          {group.sessions.map((s) => (
                            <ChatHistoryRow
                              key={s.id}
                              session={s}
                              activeId={sessionId}
                              onSelect={() => setHistoryOpen(false)}
                              onRename={(name) => void chat.renameSession(s.id, name)}
                              onDelete={async () => {
                                const wasActive = s.id === sessionId;
                                await chat.deleteSession(s.id);
                                if (wasActive) navigate('/chat');
                              }}
                            />
                          ))}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </PopoverContent>
            </Popover>
          </div>

          {/* "New chat" lives in the global toolbar (route-aware "+ New" pill)
              when on chat routes, so we don't repeat it here. */}
        </div>

        {/* Scrolling message area. flex-1 takes all remaining vertical space
            so the composer below it renders at the actual viewport bottom
            with no empty band underneath. */}
        <div
          ref={scrollRef}
          className="scrollbar-clean min-h-0 flex-1 overflow-y-auto"
          style={{ scrollbarGutter: 'stable' }}
        >
          <div className="mx-auto w-full max-w-[760px] px-10 pb-6 pt-2">
            <div
              style={{
                height: rowVirtualizer.getTotalSize(),
                position: 'relative',
                width: '100%',
              }}
            >
              {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                const isStreamingBubble =
                  virtualRow.index >= messages.length;
                const msg = isStreamingBubble
                  ? null
                  : messages[virtualRow.index];
                const role: 'user' | 'assistant' = isStreamingBubble
                  ? 'assistant'
                  : msg!.role;
                const content = isStreamingBubble
                  ? (streamingContent ?? '')
                  : msg!.content;
                const msgError = msg?.role === 'assistant' ? aiErrorCode(msg.error) : null;
                return (
                  <div
                    key={virtualRow.key}
                    data-index={virtualRow.index}
                    ref={rowVirtualizer.measureElement}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      right: 0,
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                    // pb-5 recreates the previous flex `gap-5` between
                    // bubbles. Applied to every row including the last —
                    // the wrapper's pb-6 provides additional breathing
                    // room above the composer.
                    className="pb-5"
                  >
                    {isStreamingBubble && activeStreamId ? (
                      <LiveAgentTrail
                        queryId={activeStreamId}
                        steps={activeStream?.steps}
                        cards={activeStream?.cards}
                        pending={!activeStream?.text}
                      />
                    ) : msg?.role === 'assistant' ? (
                      <AgentRecord steps={msg.steps} actions={msg.actions} />
                    ) : null}
                    {msgError ? (
                      <>
                        {/* A partial answer before the failure stays readable. */}
                        {msg!.content.trim() && msg!.content !== aiErrorSavedText(msgError) && (
                          <div className="mb-2"><Bubble role="assistant" content={msg!.content} /></div>
                        )}
                        <div className="max-w-[85%]">
                          <AiErrorNotice
                            code={msgError}
                            onRetry={virtualRow.index === messages.length - 1 && !isStreaming && ready ? retry : undefined}
                          />
                        </div>
                      </>
                    ) : !(isStreamingBubble && !activeStream?.text) && (
                      <Bubble
                        role={role}
                        content={content}
                        live={isStreamingBubble}
                        attachments={msg?.role === 'user' ? msg.attachments : undefined}
                        onOpenAttachment={setPreviewAttachment}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Composer pinned at the visual bottom — out of the scroll
            container, in the flex column. No leftover padding underneath. */}
        <div className="mx-auto w-full max-w-[760px] px-10 pb-6 pt-2">
          {activeTurn?.saveFailed && (
            <div
              role="alert"
              data-testid="chat-save-failed"
              className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border px-3 py-2 text-[13px]"
              style={{
                borderColor: 'var(--border-subtle)',
                background: 'var(--danger-bg)',
                color: 'var(--danger)',
              }}
            >
              <span className="min-w-0 flex-1">{t('chat.saveError')}</span>
              <button
                type="button"
                className="font-medium underline underline-offset-2"
                onClick={() => setChatTurnSaveFailed(activeTurn.streamId, false)}
              >
                {t('chat.saveRetry')}
              </button>
              <button
                type="button"
                className="font-medium underline underline-offset-2"
                onClick={() => {
                  // Explicit: the answer is given up only on the user's say-so.
                  streaming.clearStream(activeTurn.streamId);
                  untrackChatTurn(activeTurn.streamId);
                }}
              >
                {t('chat.saveDismiss')}
              </button>
            </div>
          )}
          {submitError && (
            <div
              role="alert"
              className="mb-3 rounded-md border px-3 py-2 text-[13px]"
              style={{
                borderColor: 'var(--border-subtle)',
                background: 'var(--danger-bg)',
                color: 'var(--danger)',
              }}
            >
              {submitError}
            </div>
          )}
          {notSetUp && !ready && <ProviderRequiredBanner notSetUp />}
          <Popover open={slash.open} onOpenChange={(next) => !next && slash.close()}>
            <PopoverAnchor asChild>
          <form
            onSubmit={onSubmit}
            data-tip-anchor="chat-composer"
            className="rounded-2xl border p-3 transition-shadow focus-within:shadow-[var(--shadow-md)]"
            style={{
              borderColor: attach.dragOver ? 'var(--fg-2)' : 'var(--border-subtle)',
              borderStyle: attach.dragOver ? 'dashed' : undefined,
              background: 'var(--surface-raised)',
            }}
            {...attach.dropProps}
          >
          {(documentCount > 0 || attach.error) && (
            <div className="mb-2 flex flex-col gap-2 px-1 pt-1" data-testid={attach.pending.length > 0 ? 'chat-attachments-pending' : undefined}>
              <AttachmentCards attachments={attach.pending} onOpen={setPreviewAttachment} onRemove={attach.remove} />
              {attach.error && (
                <p role="alert" className="px-1 text-[12px]" style={{ color: 'var(--danger)' }}>
                  {attach.error}
                </p>
              )}
              {documentOverflow && (
                <p className="px-1 text-[11.5px]" style={{ color: 'var(--fg-muted)' }} data-testid="chat-attachment-overflow">
                  {t('chat.attach.olderNotIncluded', { max: MAX_CHAT_ATTACHMENTS })}
                </p>
              )}
              {/* Earlier documents go with every question too, so the line stays
                  for the whole chat (the provider may have changed meanwhile). */}
              {documentCount > 0 && (isOrgScope(scopeFolderId)
                ? <p className="px-1 text-[11.5px]" style={{ color: 'var(--fg-muted)' }} data-testid="chat-attachment-org-notice">{t('chat.attach.orgNotice')}</p>
                : <AttachmentPrivacyHint provider={provider.data} />)}
            </div>
          )}
          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onPaste={attach.onPaste}
            onKeyDown={(e) => {
              // Same '/' recipe menu as the entry page: a leading slash opens
              // it and the text after it filters; a slash mid-sentence is text.
              if (isComposingKey(e)) return;
              if (slash.onKeyDown(e)) return;
              if (e.key === 'Enter' && !e.shiftKey && !isStreaming) {
                e.preventDefault();
                void submit(input);
              }
            }}
            disabled={!ready || isStreaming}
            placeholder="Ask anything  /"
            className="block w-full bg-transparent px-2 pb-3 pt-1 outline-none disabled:cursor-not-allowed"
            style={{ fontSize: 15, color: 'var(--fg-1)', fontFamily: 'var(--font-sans)' }}
          />
          <div className="flex items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-1">
              <AttachMenu onUpload={attach.pick} disabled={!ready || isStreaming || isOrgScope(scopeFolderId)} busy={attach.busy} />
              <FolderScopePicker value={scopeFolderId} onChange={(scope) => {
                if (!session) return;
                setScopeFolderId(scope);
                void chat.setScope(session.id, scope).catch(() => {
                  if (scopeOwnerRef.current !== session.id) return;
                  setScopeFolderId((current) => current === scope ? session.scopeFolderId ?? null : current);
                  setSubmitError(t('chat.saveError'));
                });
              }} disabled={isStreaming || !session} />
              <ModelIndicator provider={provider.data} />
            </div>
            <div className="flex items-center gap-1">
              {isStreaming ? (
                <button
                  type="button"
                  onClick={stop}
                  className="inline-flex size-7 items-center justify-center rounded-full transition-colors hover:bg-[color:var(--surface-hover)]"
                  style={{ color: 'var(--fg-1)' }}
                  aria-label="Stop"
                >
                  <Square className="size-[12px]" fill="currentColor" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!input.trim() || !ready || (attach.busy && !isOrgScope(scopeFolderId))}
                  className="inline-flex size-7 items-center justify-center rounded-full transition-colors hover:bg-[color:var(--surface-hover)] disabled:opacity-40"
                  style={{ color: 'var(--fg-1)' }}
                  aria-label="Send"
                >
                  <ArrowUp className="size-[14px]" />
                </button>
              )}
            </div>
          </div>
          </form>
            </PopoverAnchor>
            <PopoverContent
              align="start"
              side="top"
              sideOffset={8}
              className="w-[var(--radix-popover-trigger-width)] max-w-none p-1"
              onOpenAutoFocus={(e) => e.preventDefault()}
            >
              <RecipeMenu
                recipes={slash.filtered}
                selectedIndex={slash.selected}
                onHover={slash.setSelected}
                onPick={(r) => {
                  slash.pick(r);
                  inputRef.current?.focus();
                }}
              />
            </PopoverContent>
          </Popover>
          <AttachmentPreviewDialog attachment={previewAttachment} onClose={() => setPreviewAttachment(null)} />
        </div>
      </div>
    </MeetingsShell>
  );
}


function Bubble({
  role,
  content,
  live,
  attachments,
  onOpenAttachment,
}: {
  role: 'user' | 'assistant';
  content: string;
  live?: boolean;
  /** User turns: the documents sent with this message, shown as cards above the text. */
  attachments?: ChatAttachment[];
  onOpenAttachment?: (attachment: ChatAttachment) => void;
}) {
  const isUser = role === 'user';
  return (
    <div className={isUser ? 'flex justify-end' : 'flex'}>
      <div
        className={`chat-bubble min-w-0 max-w-[85%] rounded-2xl px-4 py-3 text-[14px] leading-[1.55] has-[[data-chat-chart]]:w-full ${live ? 'animate-pulse' : ''}`}
        style={{
          background: isUser ? 'var(--surface-active)' : 'var(--surface-sunken)',
          color: 'var(--fg-1)',
          fontFamily: 'var(--font-sans)',
        }}
      >
        {isUser && attachments && attachments.length > 0 && (
          <AttachmentCards attachments={attachments} onOpen={onOpenAttachment} className="mb-2" />
        )}
        {/* User turns are typed plain text — render as-is to preserve any
            literal asterisks/backticks. Assistant turns get full markdown. */}
        {isUser ? (
          <span style={{ whiteSpace: 'pre-wrap' }}>{content}</span>
        ) : (
          renderMarkdown(content)
        )}
      </div>
    </div>
  );
}

// Re-export so callers don't need to know about deriveSessionName here.
export { deriveSessionName };
