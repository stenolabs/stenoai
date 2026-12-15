/**
 * Versions of a note for pasting elsewhere: Slack (mrkdwn), the rich HTML that
 * "Copy notes" puts on the clipboard beside its Markdown, and email (plain
 * text). Pure and fed the same decomposed note, so each always carries
 * whichever note is on screen: the open report when there is one, otherwise
 * the Standard note.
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

// [label](url "title"): a URL may hold one level of balanced parentheses
// (Wikipedia's Foo_(bar)), which a plain [^)]+ would cut short.
const URL_PART = String.raw`((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?`;
const MD_IMAGE = new RegExp(String.raw`!\[([^\]]*)\]\(` + URL_PART + String.raw`\)`, 'g');
const MD_LINK = new RegExp(String.raw`\[([^\]]+)\]\(` + URL_PART + String.raw`\)`, 'g');

function linkText(label: string, url: string): string {
  const text = label.trim();
  return !text || text === url ? url : `${text} (${url})`;
}

function inline(text: string): string {
  // Code spans are protected first so their contents are never reformatted.
  const spans: string[] = [];
  let s = text.replace(/`[^`]+`/g, (m) => {
    spans.push(m);
    return `\uE000${spans.length - 1}\uE000`;
  });
  s = s
    // The text is pasted into Slack's composer, not sent through the API, so
    // <url|label> would arrive literally. A link reads as "label (url)", and
    // the composer turns the URL into a link itself.
    .replace(MD_IMAGE, (_m, alt: string, url: string) => linkText(alt, url))
    .replace(MD_LINK, (_m, label: string, url: string) => linkText(label, url))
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

// ── Copy notes: rich HTML ────────────────────────────────────────────────

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Escaped text with bare http(s) URLs turned into links, so a URL in the note
 * stays clickable in Slack, Gmail or a doc. Only http and https become links;
 * the href is escaped like any other attribute value.
 */
function textWithLinks(text: string): string {
  const out: string[] = [];
  let last = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g)) {
    const index = m.index ?? 0;
    out.push(escapeHtml(text.slice(last, index)));
    const url = escapeHtml(m[0]);
    out.push(`<a href="${url}">${url}</a>`);
    last = index + m[0].length;
  }
  out.push(escapeHtml(text.slice(last)));
  return out.join('');
}

// What survives into the pasted HTML: structure only. Everything else is
// unwrapped to its text, and every attribute but a link's http(s) href goes,
// so no class, inline style or app token fights the target app's own look.
const KEEP_TAGS = new Set([
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'BR', 'HR', 'UL', 'OL', 'LI', 'STRONG', 'B', 'EM', 'I',
  'DEL', 'S', 'CODE', 'PRE', 'BLOCKQUOTE', 'A', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'DL', 'DT', 'DD',
]);

/**
 * Strip rendered report HTML (react-markdown via renderToStaticMarkup) down
 * to clean semantic markup for the clipboard. Runs on a detached document, so
 * nothing in it is ever loaded or executed.
 */
export function cleanClipboardHtml(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const walk = (node: Element) => {
    for (const child of Array.from(node.children)) {
      walk(child);
      if (!KEEP_TAGS.has(child.tagName)) {
        // Unwrap: keep the text and kept descendants, drop the element.
        if (/^(SCRIPT|STYLE|IFRAME|OBJECT|EMBED|TEMPLATE|SVG|IMG|INPUT|BUTTON)$/i.test(child.tagName)) {
          child.remove();
        } else {
          child.replaceWith(...Array.from(child.childNodes));
        }
        continue;
      }
      const href = child.tagName === 'A' ? child.getAttribute('href') : null;
      for (const attr of Array.from(child.attributes)) child.removeAttribute(attr.name);
      if (href && /^https?:\/\//i.test(href)) child.setAttribute('href', href);
    }
  };
  walk(doc.body);
  return doc.body.innerHTML;
}

/** An open report for the HTML copy: its rendered content (properties + body). */
export interface ClipboardHtmlReport {
  templateName: string;
  /** react-markdown output (trusted renderer, no raw HTML); cleaned here. */
  contentHtml: string;
}

/**
 * The note as clean semantic HTML for "Copy notes": what Slack, Gmail,
 * Outlook, Notion and Google Docs take from a paste. A title heading, the
 * meta line, h2 sections, lists, owners in bold on action items. All note
 * text is escaped; no styles.
 */
export function buildNotesClipboardHtml(
  sections: StructuredNoteSections,
  report: ClipboardHtmlReport | null,
  labels: ShareTextLabels = DEFAULT_SHARE_LABELS,
): string {
  const parts: string[] = [`<h1>${escapeHtml(sections.name.trim() || 'Untitled note')}</h1>`];
  if (sections.meta?.trim()) parts.push(`<p><em>${escapeHtml(sections.meta.trim())}</em></p>`);

  if (report) {
    parts.push(`<h2>${escapeHtml(report.templateName.trim() || 'Report')}</h2>`);
    const content = cleanClipboardHtml(report.contentHtml);
    if (content.trim()) parts.push(content);
    return parts.join('\n');
  }

  const summary = sections.summary?.trim();
  if (summary) {
    parts.push(`<h2>${escapeHtml(labels.summary)}</h2>`);
    for (const p of summary.split(/\n\s*\n/)) parts.push(`<p>${textWithLinks(p.trim())}</p>`);
  }
  if (sections.discussionAreas.length) {
    parts.push(`<h2>${escapeHtml(labels.keyTopics)}</h2>`, '<ul>');
    for (const a of sections.discussionAreas) {
      const head = `<strong>${escapeHtml(a.title.trim())}</strong>`;
      parts.push(a.analysis?.trim() ? `<li>${head} — ${textWithLinks(a.analysis.trim())}</li>` : `<li>${head}</li>`);
    }
    parts.push('</ul>');
  }
  if (sections.keyPoints.length) {
    parts.push(`<h2>${escapeHtml(labels.keyPoints)}</h2>`, '<ul>');
    for (const p of sections.keyPoints) parts.push(`<li>${textWithLinks(p.trim())}</li>`);
    parts.push('</ul>');
  }
  if (sections.actionItems.length) {
    parts.push(`<h2>${escapeHtml(labels.actionItems)}</h2>`, '<ul>');
    for (const item of sections.actionItems) {
      const { owner, text } = splitOwner(item);
      parts.push(owner ? `<li><strong>${escapeHtml(owner)}</strong> — ${textWithLinks(text)}</li>` : `<li>${textWithLinks(text)}</li>`);
    }
    parts.push('</ul>');
  }
  if (sections.participants.length) {
    parts.push(`<h2>${escapeHtml(labels.participants)}</h2>`, `<p>${escapeHtml(sections.participants.join(', '))}</p>`);
  }
  return parts.join('\n');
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

// ── Titles for connected apps ────────────────────────────────────────────

// Titles that read as "no title yet". The actions path refuses these as
// placeholders (they are what a model writes when it has no value), so a note
// really called "TBD" gets the date added instead of being refused.
const PLACEHOLDER_TITLES = /^(tbd|tbc|todo|n\/a|na|none|null|unknown|untitled( note| meeting)?|new (note|meeting)|placeholder|\?+|\.{3}|…|-+)$/i;

/**
 * The title a Notion page or email subject gets: the note's own name, unless
 * it is empty or placeholder-like, in which case the meeting date is added so
 * the send still goes through and the page is findable.
 */
export function shareTitle(name: string, date: string | undefined, untitled: string): string {
  const base = name.trim();
  if (base && !PLACEHOLDER_TITLES.test(base)) return base;
  const head = base || untitled;
  return date?.trim() ? `${head} — ${date.trim()}` : `${head} — ${untitled}`;
}

/** An open report back as Markdown: its properties as lines, then the body. */
export function reportAsMarkdown(report: ShareTextReport): string {
  const props = report.properties.map(([key, value]) => `**${key}:** ${propertyText(value)}`);
  return [props.join('\n'), report.body.trim()].filter(Boolean).join('\n\n');
}
