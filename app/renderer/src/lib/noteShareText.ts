/**
 * Versions of a note for pasting elsewhere: Slack (mrkdwn), the rich HTML that
 * "Copy notes" puts on the clipboard beside its Markdown, and email (plain
 * text). Pure and fed the same decomposed note, so each always carries
 * whichever note is on screen: the open report when there is one, otherwise
 * the Standard note. Section headings follow the note's own language, as in
 * the Markdown and PDF exports.
 */

import type { StructuredNoteSections } from '@/lib/notesCopy';
import { noteExportHeadings } from '@/lib/notesExportHeadings';
import { t } from '@/i18n';

/** An open template report, frontmatter already split off its body. */
export interface ShareTextReport {
  templateName: string;
  body: string;
  properties: [string, unknown][];
}

// Labels a summariser puts before a colon that look like a name and are not one.
const NOT_AN_OWNER =
  /^(notes?|to ?do|tb[dc]|updates?|next( steps?)?|follow[- ]up|actions?|action items?|reminder|fyi|decisions?|re|deadline|due( date)?|dates?|risks?|blockers?|issues?|questions?|open questions?|goals?|status|topics?|tasks?|context|background|outcome|result|priority|important|optional|agenda|summary|owner|everyone|team|all)$/i;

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
    !NOT_AN_OWNER.test(owner) &&
    words.every((w) => /^[\p{Lu}@&]/u.test(w) || /^(and|&|de|van|von|der|da|di|la|le)$/i.test(w));
  return nameLike ? { owner, text: m[2].trim() } : { text: item.trim() };
}

function propertyText(value: unknown): string {
  if (Array.isArray(value)) return value.map(propertyText).join(', ');
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? t('report.properties.yes') : t('report.properties.no');
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

// ── URLs ─────────────────────────────────────────────────────────────────

/**
 * Split text at its bare http(s) URLs. Punctuation that closes the sentence
 * around a URL is not part of it: a trailing full stop, emphasis marks, or a
 * bracket the URL itself never opened ("(see https://x/Foo_(bar))").
 */
function splitUrls(text: string): { text: string; url: boolean }[] {
  const out: { text: string; url: boolean }[] = [];
  let last = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    let url = m[0];
    for (;;) {
      const end = url[url.length - 1];
      const open = end === ')' ? '(' : end === ']' ? '[' : null;
      const unopened = open !== null && url.split(end).length > url.split(open).length;
      if (!unopened && !/[.,;:!?*_~]/.test(end)) break;
      url = url.slice(0, -1);
    }
    if (/^https?:\/*$/i.test(url)) continue;
    out.push({ text: text.slice(last, m.index), url: false }, { text: url, url: true });
    last = m.index + url.length;
  }
  out.push({ text: text.slice(last), url: false });
  return out;
}

// ── Markdown to Slack and to plain text ──────────────────────────────────

/** How a target writes the constructs a report uses. */
interface TextStyle {
  bold: string;
  italic: string;
  strike: string;
  code: string;
  fence: string | null;
  bullet: string;
  task: (done: boolean) => string;
  /** Applied to a heading's words, not to a URL or code in it. */
  headingWords: (text: string) => string;
  heading: (text: string) => string;
  tableRow: (row: string) => string;
}

const SLACK_STYLE: TextStyle = {
  bold: '*',
  italic: '_',
  strike: '~',
  code: '`',
  fence: '```',
  bullet: '• ',
  task: (done) => (done ? '☑ ' : '☐ '),
  headingWords: (text) => text,
  heading: (text) => bold(text),
  tableRow: (row) => row,
};

const PLAIN_STYLE: TextStyle = {
  bold: '',
  italic: '',
  // Struck-out words must not read as if they still stood.
  strike: '~',
  code: '',
  fence: null,
  bullet: '- ',
  task: (done) => (done ? '- [x] ' : '- [ ] '),
  headingWords: (text) => text.toLocaleUpperCase(),
  heading: (text) => text,
  tableRow: (row) => row.replace(/^\|\s*|\s*\|$/g, ''),
};

/** A table row with each cell as plain text; a `|` within a cell stays escaped, so the columns hold. */
function plainTableRow(row: string): string {
  const cells = row.replace(/^\||\|$/g, '').split(/(?<!\\)\|/);
  const text = (cell: string) => convertInline(cell.trim().replace(/\\\|/g, '|'), PLAIN_STYLE).replace(/\|/g, '\\|');
  return `| ${cells.map(text).join(' | ')} |`;
}

/**
 * GitHub-flavoured Markdown to the target's own text, for the constructs a
 * report actually uses. Fenced code passes through untouched; for Slack, which
 * has no tables, a table becomes a code block, since a monospace grid still
 * lines up; no markup works inside one, so its cells become plain text.
 */
function convertMarkdown(markdown: string, style: TextStyle): string {
  const out: string[] = [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let fence: string | null = null;
  let table: string[] = [];
  const pushFence = () => {
    if (style.fence) out.push(style.fence);
  };
  const flushTable = () => {
    if (!table.length) return;
    pushFence();
    out.push(...table.filter((l) => !/^[\s|:-]*-[\s|:-]*$/.test(l)).map((l) => style.tableRow(plainTableRow(l))));
    pushFence();
    table = [];
  };
  for (const raw of lines) {
    const marker = /^\s*(```|~~~)/.exec(raw)?.[1];
    if (marker && (fence === null || fence === marker)) {
      flushTable();
      fence = fence === null ? marker : null;
      pushFence();
      continue;
    }
    if (fence !== null) {
      out.push(raw);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(raw)) {
      table.push(raw.trim());
      continue;
    }
    flushTable();
    // A closing run of # needs a space before it, so "C#" keeps its own.
    const heading = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(raw);
    if (heading) {
      out.push(style.heading(convertInline(heading[1], { ...style, bold: '' }, style.headingWords)));
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(raw)) {
      out.push('───');
      continue;
    }
    const item = /^(\s*)[-*+]\s+(?:\[( |x|X)\]\s+)?(.*)$/.exec(raw);
    if (item) {
      const [, indent, box, text] = item;
      const lead = box === undefined ? style.bullet : style.task(box !== ' ');
      out.push(`${indent}${lead}${convertInline(text, style)}`);
      continue;
    }
    out.push(convertInline(raw, style));
  }
  flushTable();
  return out.join('\n');
}

/** A report's Markdown as Slack mrkdwn. */
export function markdownToMrkdwn(markdown: string): string {
  return convertMarkdown(markdown, SLACK_STYLE);
}

/** A report's Markdown as plain text for an email body. */
export function markdownToPlainText(markdown: string): string {
  return convertMarkdown(markdown, PLAIN_STYLE);
}

// [label](url "title"): a URL may hold one level of balanced parentheses
// (Wikipedia's Foo_(bar)), which a plain [^)]+ would cut short.
const URL_PART = String.raw`((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?`;
const MD_IMAGE = new RegExp(String.raw`!\[([^\]]*)\]\(` + URL_PART + String.raw`\)`, 'g');
const MD_LINK = new RegExp(String.raw`\[([^\]]+)\]\(` + URL_PART + String.raw`\)`, 'g');

function convertInline(text: string, style: TextStyle, words = (value: string) => value): string {
  // What must come through unchanged (code, URLs, escaped characters) is set
  // aside first, so the emphasis rules below never see an _ or * inside it.
  const kept: string[] = [];
  const keep = (value: string) => `\uE000${kept.push(value) - 1}\uE000`;
  const linkText = (label: string, url: string) => {
    const name = label.trim();
    return !name || name === url ? keep(url) : `${name} (${keep(url)})`;
  };
  const s = splitUrls(
    text
      .replace(/`([^`]+)`/g, (_m, code: string) => keep(`${style.code}${code}${style.code}`))
      .replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, (_m, ch: string) => keep(ch))
      // Slack's composer, like a mail body, takes no link markup: <url|label>
      // would arrive literally. A link reads as "label (url)", and the URL
      // becomes a link by itself.
      .replace(MD_IMAGE, (_m, alt: string, url: string) => linkText(alt, url))
      .replace(MD_LINK, (_m, label: string, url: string) => linkText(label, url)),
  )
    .map((part) => (part.url ? keep(part.text) : part.text))
    .join('')
    // Italic first, into a placeholder, so the bold rewrite below cannot be
    // read back as italic.
    .replace(/(^|[^*\w])\*(?![\s*])([^*\n]+?)\*(?!\*)/g, '$1\uE001$2\uE001')
    .replace(/(^|[^_\w])_(?![\s_])([^_\n]+?)_(?!\w)/g, '$1\uE001$2\uE001')
    .replace(/\*\*(.+?)\*\*/g, `${style.bold}$1${style.bold}`)
    .replace(/(^|[^\w])__(.+?)__(?!\w)/g, `$1${style.bold}$2${style.bold}`)
    .replace(/~~(.+?)~~/g, `${style.strike}$1${style.strike}`)
    .replace(/\uE001/g, style.italic);
  // A link label can hold code, so what was kept may itself refer to more.
  let restored = words(s);
  while (/\uE000\d+\uE000/.test(restored)) {
    restored = restored.replace(/\uE000(\d+)\uE000/g, (_m, i: string) => kept[Number(i)] ?? '');
  }
  return restored;
}

// ── Slack ────────────────────────────────────────────────────────────────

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
): string {
  const blocks: string[] = [];
  const title = sections.name.trim();
  blocks.push([bold(title || t('pdf.untitled')), sections.meta?.trim() ? `_${sections.meta.trim()}_` : '']
    .filter(Boolean)
    .join('\n'));

  if (report) {
    const head = [bold(report.templateName || t('pdf.reportFallback'))];
    for (const [key, value] of report.properties) head.push(`${bold(key)} ${propertyText(value)}`);
    blocks.push(head.join('\n'));
    const body = markdownToMrkdwn(report.body.trim());
    if (body.trim()) blocks.push(body.trim());
    return blocks.join('\n\n');
  }

  const { labels } = noteExportHeadings(sections.outputLanguage);
  const summary = sections.summary?.trim();
  if (summary) blocks.push(summary);
  if (sections.discussionAreas.length) {
    blocks.push(
      [
        bold(labels.discussionAreas),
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
  return splitUrls(text)
    .map((part) => {
      const value = escapeHtml(part.text);
      return part.url ? `<a href="${value}">${value}</a>` : value;
    })
    .join('');
}

// What survives into the pasted HTML: structure only. Everything else is
// unwrapped to its text, and every attribute but a link's http(s) href and an
// ordered list's start goes,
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
      const start = child.tagName === 'OL' ? child.getAttribute('start') : null;
      for (const attr of Array.from(child.attributes)) child.removeAttribute(attr.name);
      if (href && /^https?:\/\//i.test(href)) child.setAttribute('href', href);
      if (start && /^\d+$/.test(start)) child.setAttribute('start', start);
    }
  };
  // A list value of a report's properties is one <div> per entry; unwrapped,
  // the entries would run together.
  for (const dd of Array.from(doc.querySelectorAll('dd'))) {
    const entries = Array.from(dd.querySelectorAll(':scope > div > div'));
    if (entries.length) dd.textContent = entries.map((e) => e.textContent ?? '').join(', ');
  }
  // A task's checkbox says whether it is done; mail and docs drop <input>.
  for (const box of Array.from(doc.querySelectorAll('input[type="checkbox"]'))) {
    box.replaceWith(box.hasAttribute('checked') ? '☑' : '☐');
  }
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
): string {
  const parts: string[] = [`<h1>${escapeHtml(sections.name.trim() || t('pdf.untitled'))}</h1>`];
  if (sections.meta?.trim()) parts.push(`<p><em>${escapeHtml(sections.meta.trim())}</em></p>`);

  if (report) {
    parts.push(`<h2>${escapeHtml(report.templateName.trim() || t('pdf.reportFallback'))}</h2>`);
    const content = cleanClipboardHtml(report.contentHtml);
    if (content.trim()) parts.push(content);
    return parts.join('\n');
  }

  const { language, labels } = noteExportHeadings(sections.outputLanguage);
  const summary = sections.summary?.trim();
  if (summary) {
    parts.push(`<h2>${escapeHtml(labels.summary)}</h2>`);
    for (const p of summary.split(/\n\s*\n/)) parts.push(`<p>${textWithLinks(p.trim())}</p>`);
  }
  if (sections.discussionAreas.length) {
    parts.push(`<h2>${escapeHtml(labels.discussionAreas)}</h2>`, '<ul>');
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
  const html = parts.join('\n');
  return language === 'ar' || language === 'he' ? `<div dir="rtl">\n${html}\n</div>` : html;
}

// ── Email ────────────────────────────────────────────────────────────────

/**
 * The note as plain text for an email body: no markup characters, headings in
 * capitals with a blank line around each section, so it reads cleanly in any
 * mail client. A report's Markdown is converted the same way.
 */
export function buildEmailText(
  sections: StructuredNoteSections,
  report: ShareTextReport | null,
): string {
  const blocks: string[] = [];
  blocks.push([sections.name.trim() || t('pdf.untitled'), sections.meta?.trim() ?? ''].filter(Boolean).join('\n'));

  if (report) {
    const head = [(report.templateName.trim() || t('pdf.reportFallback')).toLocaleUpperCase()];
    for (const [key, value] of report.properties) head.push(`${key}: ${propertyText(value)}`);
    blocks.push(head.join('\n'));
    const body = markdownToPlainText(report.body.trim()).trim();
    if (body) blocks.push(body);
    return blocks.join('\n\n');
  }

  const { language, labels } = noteExportHeadings(sections.outputLanguage);
  const summary = sections.summary?.trim();
  if (summary) blocks.push(`${labels.summary.toLocaleUpperCase(language)}\n${summary}`);
  if (sections.discussionAreas.length) {
    blocks.push(
      [
        labels.discussionAreas.toLocaleUpperCase(language),
        ...sections.discussionAreas.map((a) =>
          a.analysis?.trim() ? `- ${a.title.trim()}: ${a.analysis.trim()}` : `- ${a.title.trim()}`,
        ),
      ].join('\n'),
    );
  }
  if (sections.keyPoints.length) {
    blocks.push([labels.keyPoints.toLocaleUpperCase(language), ...sections.keyPoints.map((p) => `- ${p.trim()}`)].join('\n'));
  }
  if (sections.actionItems.length) {
    blocks.push(
      [
        labels.actionItems.toLocaleUpperCase(language),
        ...sections.actionItems.map((item) => {
          const { owner, text } = splitOwner(item);
          return owner ? `- [ ] ${owner}: ${text}` : `- [ ] ${text}`;
        }),
      ].join('\n'),
    );
  }
  if (sections.participants.length) {
    blocks.push(`${labels.participants.toLocaleUpperCase(language)}\n${sections.participants.join(', ')}`);
  }
  return blocks.join('\n\n');
}

// ── Titles for connected apps ────────────────────────────────────────────

// Titles that read as "no title yet". The actions path refuses these as
// placeholders (they are what a model writes when it has no value; the first
// two patterns mirror app/mcp-proposals.js), so a note really called "TBD" or
// "Test" gets the date added instead of being refused.
const PLACEHOLDER_TITLES = [
  /^(not[ _-]specified|unspecified|unknown|tb[dc]|n\/a|na|none|null|nil|undefined|todo|placeholder|\?+|\.{3}|…|-+)$/i,
  /^(<[^>]*>|\{\{?[^}]*\}?\}|\[[^\]]*\]|your[_-][\w-]*|(example|sample|dummy|fake|test)([_-]?(id|page|item|issue|value|\d+))?|x{3,}|0{8}-0{4}-0{4}-0{4}-0{12}|123|1234|12345|123456|abc123|abcdef)$/i,
  /^(untitled( note| meeting)?|new (note|meeting))$/i,
];

/**
 * The title a Notion page or email subject gets: the note's own name, unless
 * it is empty or placeholder-like, in which case the meeting date is added so
 * the send still goes through and the page is findable.
 */
export function shareTitle(name: string, date: string | undefined, untitled: string): string {
  const base = name.trim();
  if (base && !PLACEHOLDER_TITLES.some((re) => re.test(base))) return base;
  const head = base || untitled;
  const suffix = date?.trim() || (head === untitled ? '' : untitled);
  return suffix ? `${head} — ${suffix}` : head;
}

/** An open report back as Markdown: its properties as lines, then the body. */
export function reportAsMarkdown(report: ShareTextReport): string {
  const props = report.properties.map(([key, value]) => `**${key}:** ${propertyText(value)}`);
  return [props.join('\n'), report.body.trim()].filter(Boolean).join('\n\n');
}
