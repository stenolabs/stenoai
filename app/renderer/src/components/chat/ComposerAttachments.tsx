import * as React from 'react';
import { FileText, Loader2, Plus, Table2, Upload, X } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { ipc, type AiProvider, type ChatAttachment, type CloudProvider } from '@/lib/ipc';
import { isAudioFile } from '@/hooks/useImportAudio';
import { isMeetingPackage } from '@/hooks/useMeetingTransfer';
import { MAX_CHAT_ATTACHMENTS, formatAttachmentChars, pastedDocumentFiles } from '@/lib/chat';
import { setUnsentAttachments } from '@/lib/unsentAttachments';
import { t } from '@/i18n';

/** Mirrors src/attachments.py MAX_FILE_BYTES, for the menu's hint only. */
const MAX_FILE_MB = 25;

export function attachmentKindLabel(kind: ChatAttachment['kind']): string {
  switch (kind) {
    case 'pdf':
      return t('chat.attach.kind.pdf');
    case 'docx':
      return t('chat.attach.kind.docx');
    case 'markdown':
      return t('chat.attach.kind.markdown');
    case 'csv':
      return t('chat.attach.kind.csv');
    default:
      return t('chat.attach.kind.text');
  }
}

/** "PDF · 12,400 characters · trimmed" */
export function attachmentMeta(a: ChatAttachment): string {
  const parts = [attachmentKindLabel(a.kind), t('chat.attach.characters', { count: formatAttachmentChars(a.chars) })];
  if (a.truncated) parts.push(t('chat.attach.trimmed'));
  return parts.join(' · ');
}

/**
 * One attached document, Claude-style: an icon tile, the file name and its
 * type and size. Pending cards (above the input) carry a remove button; sent
 * cards (inside the user's bubble) do not. Clicking the card opens the
 * extracted text.
 */
export function AttachmentCard({
  attachment,
  onOpen,
  onRemove,
}: {
  attachment: ChatAttachment;
  onOpen?: (attachment: ChatAttachment) => void;
  onRemove?: (attachment: ChatAttachment) => void;
}) {
  const Icon = attachment.kind === 'csv' ? Table2 : FileText;
  return (
    <div
      className="group relative flex max-w-[260px] min-w-0 items-center gap-2.5 rounded-xl border py-2 pl-2.5 pr-3 text-left"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-raised)' }}
      data-testid="chat-attachment-card"
      data-attachment-id={attachment.id}
    >
      <button
        type="button"
        onClick={() => onOpen?.(attachment)}
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent-primary)] disabled:cursor-default"
        aria-label={t('chat.attach.open', { name: attachment.name })}
        disabled={!onOpen}
      >
        <span
          className="flex size-8 shrink-0 items-center justify-center rounded-lg"
          style={{ background: 'var(--surface-sunken)', color: 'var(--fg-2)' }}
          aria-hidden
        >
          <Icon className="size-4" />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-[13px] font-medium" style={{ color: 'var(--fg-1)' }}>
            {attachment.name}
          </span>
          <span className="block truncate text-[11.5px]" style={{ color: 'var(--fg-muted)' }}>
            {attachmentMeta(attachment)}
          </span>
        </span>
      </button>
      {onRemove && (
        <button
          type="button"
          onClick={() => onRemove(attachment)}
          className="absolute -right-1.5 -top-1.5 inline-flex size-5 items-center justify-center rounded-full border transition-colors hover:bg-[color:var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent-primary)]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-raised)', color: 'var(--fg-2)' }}
          aria-label={t('chat.attach.remove', { name: attachment.name })}
          data-testid="chat-attachment-remove"
        >
          <X className="size-3" />
        </button>
      )}
    </div>
  );
}

export function AttachmentCards({
  attachments,
  onOpen,
  onRemove,
  className,
}: {
  attachments: ChatAttachment[];
  onOpen?: (attachment: ChatAttachment) => void;
  onRemove?: (attachment: ChatAttachment) => void;
  className?: string;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className={`flex flex-wrap gap-2 ${className ?? ''}`} data-testid="chat-attachment-cards">
      {attachments.map((a) => (
        <AttachmentCard key={a.id} attachment={a} onOpen={onOpen} onRemove={onRemove} />
      ))}
    </div>
  );
}

/** The composer's "+" button and its menu: upload from the computer. */
export function AttachMenu({
  onUpload,
  disabled,
  busy,
}: {
  onUpload: () => void;
  disabled?: boolean;
  busy?: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled || busy}
          className="inline-flex size-7 items-center justify-center rounded-full border transition-colors hover:bg-[color:var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
          style={{ borderColor: 'var(--border-subtle)', color: 'var(--fg-2)' }}
          aria-label={t('chat.attach.button')}
          title={t('chat.attach.button')}
          data-testid="chat-attach-button"
        >
          {busy ? <Loader2 className="size-[14px] animate-spin" /> : <Plus className="size-[14px]" />}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" sideOffset={8} className="w-[260px] p-1">
        <button
          type="button"
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors hover:bg-[color:var(--surface-hover)]"
          style={{ color: 'var(--fg-1)' }}
          onClick={() => {
            setOpen(false);
            onUpload();
          }}
          data-testid="chat-attach-upload"
        >
          <Upload aria-hidden className="size-[13px] shrink-0" style={{ color: 'var(--fg-2)' }} />
          <span className="min-w-0 flex-1 truncate">{t('chat.attach.menu.upload')}</span>
        </button>
        <p className="px-2 pb-1.5 pt-1 text-[11.5px] leading-snug" style={{ color: 'var(--fg-muted)' }}>
          {t('chat.attach.menu.hint', { max: MAX_CHAT_ATTACHMENTS, mb: MAX_FILE_MB })}
        </p>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Where attached text goes: a cloud provider or the organisation's. Local and
 * remote Ollama keep it on the user's machines, so nothing is shown.
 */
export function AttachmentPrivacyHint({
  provider,
}: {
  provider: { ai_provider: AiProvider; cloud_provider?: CloudProvider } | undefined;
}) {
  if (!provider) return null;
  let text: string | null = null;
  if (provider.ai_provider === 'cloud') text = t('chat.attach.privacy', { provider: cloudProviderLabel(provider.cloud_provider) });
  else if (provider.ai_provider === 'adapter') text = t('chat.attach.privacyOrg');
  if (!text) return null;
  return (
    <p className="px-1 text-[11.5px]" style={{ color: 'var(--fg-muted)' }} data-testid="chat-attachment-privacy">
      {text}
    </p>
  );
}

function cloudProviderLabel(provider: CloudProvider | undefined): string {
  switch (provider) {
    case 'openai':
      return t('chat.attach.provider.openai');
    case 'anthropic':
      return t('chat.attach.provider.anthropic');
    case 'bedrock':
      return t('chat.attach.provider.bedrock');
    case 'openrouter':
      return t('chat.attach.provider.openrouter');
    case 'litellm':
      return t('aiError.provider.litellm');
    default:
      return t('chat.attach.provider.custom');
  }
}

/** The extracted text of an attachment, read-only. */
export function AttachmentPreviewDialog({
  attachment,
  onClose,
}: {
  attachment: ChatAttachment | null;
  onClose: () => void;
}) {
  const [text, setText] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const id = attachment?.id ?? null;
  React.useEffect(() => {
    if (!id) return;
    let cancelled = false;
    setText(null);
    setError(null);
    void ipc()
      .chat.readAttachment(id)
      .then((res) => {
        if (cancelled) return;
        if (res.success) setText(res.text);
        else setError(t('chat.attach.previewUnavailable'));
      })
      .catch(() => {
        if (!cancelled) setError(t('chat.attach.previewUnavailable'));
      });
    return () => {
      cancelled = true;
    };
  }, [id]);
  return (
    <Dialog open={attachment !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-2xl" data-testid="chat-attachment-preview">
        {attachment && (
          <>
            <DialogHeader>
              <DialogTitle className="truncate">{attachment.name}</DialogTitle>
              <DialogDescription>
                {attachmentMeta(attachment)}
                {' — '}
                {t('chat.attach.previewDescription')}
              </DialogDescription>
            </DialogHeader>
            {attachment.truncated && (
              <p className="text-[12.5px]" style={{ color: 'var(--fg-2)' }}>
                {t('chat.attach.trimmedNote', { count: formatAttachmentChars(attachment.chars) })}
              </p>
            )}
            <div
              className="scrollbar-clean max-h-[55vh] overflow-y-auto rounded-lg border p-3"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-sunken)' }}
            >
              {error ? (
                <p className="text-[13px]" style={{ color: 'var(--fg-2)' }}>
                  {error}
                </p>
              ) : text === null ? (
                <Loader2 aria-hidden className="size-4 animate-spin" style={{ color: 'var(--fg-muted)' }} />
              ) : (
                <pre
                  className="whitespace-pre-wrap break-words text-[12.5px] leading-[1.5]"
                  style={{ color: 'var(--fg-1)', fontFamily: 'var(--font-mono, ui-monospace, monospace)' }}
                  data-testid="chat-attachment-preview-text"
                >
                  {text}
                </pre>
              )}
            </div>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="ghost">{t('chat.attach.close')}</Button>
              </DialogClose>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

const DOCUMENT_EXTENSIONS = /\.(pdf|docx|txt|md|csv)$/i;

type AttachResult = Awaited<ReturnType<ReturnType<typeof ipc>['chat']['pickAttachments']>>;
const NO_ATTACHMENTS: ChatAttachment[] = [];

/** The preload's path for a File, or '' for one that has none (dragged out of a web page, a pasted picture). */
function pathOf(file: File): string {
  try {
    return ipc().recording.getPathForFile(file);
  } catch {
    return '';
  }
}

/**
 * The documents a composer holds before its message is sent: picker, drop and
 * paste all land here; remove deletes the stored text.
 *
 * `owner` is the chat being written in. The conversation page stays mounted
 * while the user moves between chats, so each chat keeps its own pending
 * documents and a slow file still lands in the chat it was added to.
 *
 * Sending goes `hold` (the message is being saved; leaving the page must not
 * delete its text) and then `sent` (the message owns the text now) or
 * `release` (the save failed; the cards stay in the composer).
 */
export function useComposerAttachments({ enabled = true, owner = '' }: { enabled?: boolean; owner?: string } = {}) {
  const [pendingByOwner, setPendingByOwner] = React.useState<Record<string, ChatAttachment[]>>({});
  const [busyByOwner, setBusyByOwner] = React.useState<Record<string, number>>({});
  const [errorByOwner, setErrorByOwner] = React.useState<Record<string, string | null>>({});
  const [dragOver, setDragOver] = React.useState(false);
  // Written together with the state, so queued work sees the latest list
  // without waiting for a render.
  const pendingRef = React.useRef(pendingByOwner);
  const heldRef = React.useRef(new Set<string>());
  const mountedRef = React.useRef(true);
  const waitingRef = React.useRef<Record<string, number>>({});
  const queueRef = React.useRef<Promise<void>>(Promise.resolve());

  const deleteText = (id: string) => void ipc().chat.removeAttachment(id).catch(() => {});

  const updatePending = React.useCallback((who: string, change: (list: ChatAttachment[]) => ChatAttachment[]) => {
    pendingRef.current = { ...pendingRef.current, [who]: change(pendingRef.current[who] ?? NO_ATTACHMENTS) };
    setPendingByOwner(pendingRef.current);
  }, []);
  const setError = React.useCallback((who: string, message: string | null) => {
    setErrorByOwner((prev) => ({ ...prev, [who]: message }));
  }, []);

  // Cards that were never sent go with the page, and so does their text.
  React.useEffect(() => {
    mountedRef.current = true;
    const held = heldRef.current; // the one Set, mutated in place
    return () => {
      mountedRef.current = false;
      for (const list of Object.values(pendingRef.current)) {
        for (const a of list) if (!held.has(a.id)) deleteText(a.id);
      }
      pendingRef.current = {};
    };
  }, []);

  /** Requests run one after another, so a second drop waits instead of being lost. */
  const run = React.useCallback(
    (request: (room: number) => Promise<AttachResult> | null, surplus: (room: number) => boolean = () => false) => {
      if (!enabled) return;
      const who = owner;
      const tooMany = () => t('chat.attach.tooMany', { max: MAX_CHAT_ATTACHMENTS });
      const roomNow = () => Math.max(0, MAX_CHAT_ATTACHMENTS - (pendingRef.current[who] ?? NO_ATTACHMENTS).length);
      // A new request clears the last message, but one that waits behind another
      // leaves what that one is about to say.
      const waiting = waitingRef.current;
      if (!waiting[who]) setError(who, null);
      waiting[who] = (waiting[who] ?? 0) + 1;
      setBusyByOwner((prev) => ({ ...prev, [who]: (prev[who] ?? 0) + 1 }));
      queueRef.current = queueRef.current.then(async () => {
        try {
          if (!mountedRef.current) return;
          const room = roomNow();
          if (room === 0) {
            setError(who, tooMany());
            return;
          }
          const over = surplus(room);
          const res = await request(room);
          if (!res) return;
          if (!res.success) {
            setError(who, res.error);
            return;
          }
          if (!mountedRef.current) {
            for (const a of res.attachments) deleteText(a.id);
            return;
          }
          if (res.attachments.length) updatePending(who, (list) => [...list, ...res.attachments]);
          const failed = res.errors.find((e) => e.code !== 'too-many');
          if (failed) setError(who, t('chat.attach.failed', { name: failed.name, error: failed.error }));
          else if (over || res.errors.length > 0) setError(who, tooMany());
        } catch (err) {
          setError(who, err instanceof Error ? err.message : String(err));
        } finally {
          waiting[who] -= 1;
          setBusyByOwner((prev) => ({ ...prev, [who]: Math.max(0, (prev[who] ?? 0) - 1) }));
        }
      });
    },
    [enabled, owner, setError, updatePending],
  );

  const pick = React.useCallback(() => run((room) => ipc().chat.pickAttachments(room)), [run]);

  const addFiles = React.useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      const readable = files.filter((f) => pathOf(f) !== '');
      if (readable.length === 0) {
        setError(owner, t('chat.attach.noPath', { name: files[0].name }));
        return;
      }
      run(
        (room) => ipc().chat.attachFiles(readable.slice(0, room)),
        (room) => readable.length > room,
      );
    },
    [owner, run, setError],
  );

  const remove = React.useCallback(
    (attachment: ChatAttachment) => {
      // Being sent right now: the message needs its text.
      if (heldRef.current.has(attachment.id)) return;
      updatePending(owner, (list) => list.filter((a) => a.id !== attachment.id));
      setError(owner, null);
      deleteText(attachment.id);
    },
    [owner, setError, updatePending],
  );

  const hold = React.useCallback((list: ChatAttachment[]) => {
    for (const a of list) heldRef.current.add(a.id);
  }, []);
  const release = React.useCallback((list: ChatAttachment[]) => {
    for (const a of list) heldRef.current.delete(a.id);
  }, []);
  const sent = React.useCallback(
    (list: ChatAttachment[]) => {
      if (list.length === 0) return;
      const ids = new Set(list.map((a) => a.id));
      updatePending(owner, (current) => current.filter((a) => !ids.has(a.id)));
      setError(owner, null);
    },
    [owner, setError, updatePending],
  );

  const unsent =
    Object.values(pendingByOwner).some((list) => list.length > 0) || Object.values(busyByOwner).some((n) => n > 0);
  React.useEffect(() => {
    setUnsentAttachments(unsent);
    return () => setUnsentAttachments(false);
  }, [unsent]);

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const dropProps = {
    onDragOver: (e: React.DragEvent) => {
      if (!enabled || !hasFiles(e)) return;
      e.preventDefault();
      if (!dragOver) setDragOver(true);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setDragOver(false);
    },
    onDrop: (e: React.DragEvent) => {
      if (!enabled || !hasFiles(e)) return;
      e.preventDefault();
      setDragOver(false);
      // Audio and meeting packages belong to the importer (ImportDropZone),
      // which also sees this drop; the composer takes the documents.
      const files = Array.from(e.dataTransfer.files);
      const documents = files.filter((f) => DOCUMENT_EXTENSIONS.test(f.name));
      const others = files.filter((f) => !DOCUMENT_EXTENSIONS.test(f.name) && !isAudioFile(f.name) && !isMeetingPackage(f.name));
      addFiles([...documents, ...others]);
    },
  };

  const onPaste = React.useCallback(
    (e: React.ClipboardEvent) => {
      if (!enabled) return;
      // Only documents with a resolvable path are ours. An image-only paste
      // (a screenshot) is left to the input, since images are not supported yet.
      const files = pastedDocumentFiles(Array.from(e.clipboardData?.files ?? []), pathOf);
      if (files.length === 0) return;
      e.preventDefault();
      addFiles(files);
    },
    [addFiles, enabled],
  );

  return {
    pending: pendingByOwner[owner] ?? NO_ATTACHMENTS,
    busy: (busyByOwner[owner] ?? 0) > 0,
    error: errorByOwner[owner] ?? null,
    dragOver, pick, addFiles, remove, hold, release, sent, dropProps, onPaste,
  };
}
