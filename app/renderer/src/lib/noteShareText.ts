/**
 * Text versions of a note for pasting elsewhere: Slack (mrkdwn) and email
 * (plain text). Pure, like buildNotesCopyText, and fed the same decomposed
 * note, so "Copy for Slack" and "Copy for email" always carry whichever note
 * is on screen: the open report when there is one, otherwise the Standard note.
 */

import type { StructuredNoteSections } from '@/lib/notesCopy';

/** An open template report, frontmatter already split off its body. */
export interface ShareTextReport {
  templateName: string;
  body: string;
  properties: [string, unknown][];
}

/** Section headings, passed in so the caller can translate them. */
export interface ShareTextLabels {
  summary: string;
  keyTopics: string;
  keyPoints: string;
  actionItems: string;
  participants: string;
}

export const DEFAULT_SHARE_LABELS: ShareTextLabels = {
  summary: 'Summary',
  keyTopics: 'Key topics',
  keyPoints: 'Key points',
  actionItems: 'Action items',
  participants: 'Participants',
};

/**
 * Split an action item into owner and task. The summariser writes owned items
 * as "Owner: task" (asStringArray does the same for {owner, description}), so
 * a short, name-like lead before the first colon is the owner. Anything longer
 * or sentence-like ("Note: the venue changed") stays whole.
 */
export function splitOwner(item: string): { owner?: string; text: string } {
  const m = /^\s*([^:\n]{1,40}):\s+(\S[\s\S]*)$/.exec(item);
  if (!m) return { text: item.trim() };
  const owner = m[1].trim();
  const words = owner.split(/\s+/);
  const nameLike =
    words.length <= 4 &&
    !/[.!?;,()[\]{}<>*_`#]/.test(owner) &&
    !/^(note|notes|todo|to do|tbd|update|next steps?|follow[- ]up|action|reminder|fyi|decision|re)$/i.test(owner) &&
    words.every((w) => /^[\p{Lu}@&]/u.test(w) || /^(and|&|de|van|von|der|da|di|la|le)$/i.test(w));
  return nameLike ? { owner, text: m[2].trim() } : { text: item.trim() };
}

function propertyText(value: unknown): string {
  if (Array.isArray(value)) return value.map(propertyText).join(', ');
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

// ── Slack ────────────────────────────────────────────────────────────────

/**
 * GitHub-flavoured Markdown to Slack mrkdwn, for the constructs a report
 * actually uses. Fenced code passes through untouched; a table becomes a code
 * block, since Slack has no tables and a monospace grid still lines up.
 */
export function markdownToMrkdwn(markdown: string): string {
  const out: string[] = [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let inFence = false;
  let table: string[] = [];
  const flushTable = () => {
    if (!table.length) return;
    out.push('```', ...table.filter((l) => !/^[\s|:-]*-[\s|:-]*$/.test(l)), '```');
    table = [];
  };
  for (const raw of lines) {
    if (/^\s*```/.test(raw)) {
      flushTable();
      inFence = !inFence;
      out.push('```');
      continue;
    }
    if (inFence) {
      out.push(raw);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(raw)) {
      table.push(raw.trim());
      continue;
    }
    flushTable();
    let line = raw;
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      out.push(`*${inline(heading[1]).replace(/\*/g, '')}*`);
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push('───');
      continue;
    }
    line = line.replace(/^(\s*)[-*+]\s+\[( |x|X)\]\s+/, (_m, ind: string, c: string) => `${ind}${c.trim() ? '☑' : '☐'} `);
    line = line.replace(/^(\s*)[-*+]\s+/, (_m, ind: string) => `${ind}• `);
    out.push(inline(line));
  }
  flushTable();
  return out.join('\n');
}

function inline(text: string): string {
  // Code spans are protected first so their contents are never reformatted.
  const spans: string[] = [];
  let s = text.replace(/`[^`]+`/g, (m) => {
    spans.push(m);
    return `\uE000${spans.length - 1}\uE000`;
  });
  s = s
    .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_m, alt: string, url: string) => `<${url}|${alt || url}>`)
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (_m, label: string, url: string) => `<${url}|${label}>`)
    // Italic first, into a placeholder, so the bold rewrite below cannot be
    // read back as italic.
    .replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\*)/g, '$1\uE001$2\uE001')
    .replace(/(^|[^_\w])_(?!\s)([^_\n]+?)_(?!_)/g, '$1\uE001$2\uE001')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '*$1*')
    .replace(/~~(.+?)~~/g, '~$1~')
    .replace(/\uE001/g, '_');
  return s.replace(/\uE000(\d+)\uE000/g, (_m, i: string) => spans[Number(i)]);
}

/** Bold in mrkdwn breaks on an asterisk inside it, so one is dropped. */
const bold = (text: string) => `*${text.replace(/\*/g, '').trim()}*`;

/**
 * The note as Slack mrkdwn: bold title, the meta line, the summary as a
 * paragraph, bulleted sections, and action items as checkbox rows with the
 * owner in bold. Pasted into Slack's composer, it renders formatted.
 */
export function buildSlackMrkdwn(
  sections: StructuredNoteSections,
  report: ShareTextReport | null,
  labels: ShareTextLabels = DEFAULT_SHARE_LABELS,
): string {
  const blocks: string[] = [];
  const title = sections.name.trim();
  blocks.push([bold(title || 'Untitled note'), sections.meta?.trim() ? `_${sections.meta.trim()}_` : '']
    .filter(Boolean)
    .join('\n'));

  if (report) {
    const head = [bold(report.templateName || 'Report')];
    for (const [key, value] of report.properties) head.push(`${bold(key)} ${propertyText(value)}`);
    blocks.push(head.join('\n'));
    const body = markdownToMrkdwn(report.body.trim());
    if (body.trim()) blocks.push(body.trim());
    return blocks.join('\n\n');
  }

  const summary = sections.summary?.trim();
  if (summary) blocks.push(summary);
  if (sections.discussionAreas.length) {
    blocks.push(
      [
        bold(labels.keyTopics),
        ...sections.discussionAreas.map((a) =>
          a.analysis?.trim() ? `• ${bold(a.title)} — ${a.analysis.trim()}` : `• ${bold(a.title)}`,
        ),
      ].join('\n'),
    );
  }
  if (sections.keyPoints.length) {
    blocks.push([bold(labels.keyPoints), ...sections.keyPoints.map((p) => `• ${p.trim()}`)].join('\n'));
  }
  if (sections.actionItems.length) {
    blocks.push(
      [
        bold(labels.actionItems),
        ...sections.actionItems.map((item) => {
          const { owner, text } = splitOwner(item);
          return owner ? `☐ ${bold(owner)} — ${text}` : `☐ ${text}`;
        }),
      ].join('\n'),
    );
  }
  if (sections.participants.length) {
    blocks.push(`${bold(labels.participants)} ${sections.participants.join(', ')}`);
  }
  return blocks.join('\n\n');
}

// ── Email ────────────────────────────────────────────────────────────────

/**
 * The note as plain text for an email body: no markup characters, headings in
 * capitals with a blank line around each section, so it reads cleanly in any
 * mail client. A report keeps its own Markdown body, which already reads as
 * plain text.
 */
export function buildEmailText(
  sections: StructuredNoteSections,
  report: ShareTextReport | null,
  labels: ShareTextLabels = DEFAULT_SHARE_LABELS,
): string {
  const blocks: string[] = [];
  blocks.push([sections.name.trim() || 'Untitled note', sections.meta?.trim() ?? ''].filter(Boolean).join('\n'));

  if (report) {
    const head = [report.templateName.toUpperCase()];
    for (const [key, value] of report.properties) head.push(`${key}: ${propertyText(value)}`);
    blocks.push(head.join('\n'));
    if (report.body.trim()) blocks.push(report.body.trim());
    return blocks.join('\n\n');
  }

  const summary = sections.summary?.trim();
  if (summary) blocks.push(`${labels.summary.toUpperCase()}\n${summary}`);
  if (sections.discussionAreas.length) {
    blocks.push(
      [
        labels.keyTopics.toUpperCase(),
        ...sections.discussionAreas.map((a) =>
          a.analysis?.trim() ? `- ${a.title.trim()}: ${a.analysis.trim()}` : `- ${a.title.trim()}`,
        ),
      ].join('\n'),
    );
  }
  if (sections.keyPoints.length) {
    blocks.push([labels.keyPoints.toUpperCase(), ...sections.keyPoints.map((p) => `- ${p.trim()}`)].join('\n'));
  }
  if (sections.actionItems.length) {
    blocks.push(
      [
        labels.actionItems.toUpperCase(),
        ...sections.actionItems.map((item) => {
          const { owner, text } = splitOwner(item);
          return owner ? `- [ ] ${owner}: ${text}` : `- [ ] ${text}`;
        }),
      ].join('\n'),
    );
  }
  if (sections.participants.length) {
    blocks.push(`${labels.participants.toUpperCase()}\n${sections.participants.join(', ')}`);
  }
  return blocks.join('\n\n');
}
