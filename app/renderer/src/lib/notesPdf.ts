/**
 * Builds the self-contained, print-quality HTML for the note's PDF exports
 * ("Save notes as PDF…" and "Share PDF…" in MeetingDetail). Pure (like
 * buildNotesMarkdown) so section selection, escaping and the page setup are
 * unit-testable: the renderer hands the finished HTML to the main process,
 * which only rasterises it (renderHtmlToPdf) and writes the bytes.
 *
 * The document keeps Steno's masthead (mark, wordmark, "Meeting Notes" and the
 * site) and its tagline footer, around a typeset body: the title in the Ovo
 * display serif at the note view's size, the view's one-line meta, then the
 * note with numbered serif
 * section heads. It commits to the light paper+ink palette whatever the app
 * theme, because a PDF is a printed artifact, not a themed surface. Fonts and
 * the mark are embedded as data URIs (brandAssets.ts, pdfFonts.ts), so the
 * render needs no filesystem or network access and looks the same everywhere.
 *
 * Safety: every dynamic value passes through escapeHtml (or cssString inside
 * the stylesheet). The one exception is a report's contentHtml, see below. The
 * document's CSP is `default-src 'none'`, so it can load nothing and run no
 * script even if markup did get in.
 */

import { OVO_FONT_WOFF2_BASE64, STENO_LOGO_SVG_BASE64 } from '@/lib/brandAssets';
import { INTER_VARIABLE_WOFF2_BASE64, JETBRAINS_MONO_WOFF2_BASE64 } from '@/lib/pdfFonts';
import type { StructuredNoteSections } from '@/lib/notesCopy';
import { splitOwner } from '@/lib/noteShareText';
import { noteExportHeadings } from '@/lib/notesExportHeadings';
import { UI_LOCALE } from '@/lib/locale';
import { t } from '@/i18n';

// The PDF builder consumes the same decomposed Standard-note shape as the
// clipboard export (one source of truth, see notesCopy.ts). `meta` is a
// pre-formatted "date · duration" line, the fallback when the caller passes no
// `metaLine`.
export type NotesPdfInput = StructuredNoteSections;

/**
 * A generated template report, ready to drop into the document.
 *
 * `contentHtml` is PRE-RENDERED by the caller, deliberately: a report is
 * free-form markdown, and the only way to guarantee the PDF matches what the
 * detail view shows is to serialise the very same renderer (react-markdown)
 * rather than grow a second markdown implementation here that would drift.
 *
 * That means this one value is injected WITHOUT escaping, so its provenance
 * matters: react-markdown does not emit raw HTML from its input unless
 * rehype-raw is enabled (it is not), so note content cannot inject markup
 * through it. The document's CSP (`default-src 'none'`) is the second line of
 * defence. Never pass a hand-built or otherwise untrusted string here.
 */
export interface NotesPdfReport {
  templateName: string;
  contentHtml: string;
}

/** Everything about the document that is not the note's own text. */
export interface NotesPdfOptions {
  /** Locale of the OS, for the paper size and the day-month order of the export date. */
  locale?: string;
  exportedAt?: Date;
  /**
   * The line under the title (date · duration · participant count), built by
   * the caller with the view's own formatters. Falls back to the note's `meta`.
   */
  metaLine?: string;
}

// Escape the five characters that are unsafe in HTML text/attribute context, so
// note content (a title with "&", an action item with "<", etc.) can never
// inject markup into the rendered document. Every dynamic value routes through
// this before it reaches the template.
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * A CSS string literal for `content:`. Everything but letters, digits, spaces
 * and a little punctuation is written as a CSS hex escape, so no value can
 * close the string, the rule, or the <style> element around it.
 */
export function cssString(value: string): string {
  let out = '"';
  for (const ch of value) {
    out += /^[A-Za-z0-9 .,:-]$/.test(ch) ? ch : `\\${ch.codePointAt(0)!.toString(16)} `;
  }
  return `${out}"`;
}

// Regions that print on US Letter; everywhere else uses A4.
const LETTER_REGIONS = new Set(['US', 'CA', 'MX', 'PH', 'PR', 'CL', 'CO', 'VE', 'GT', 'CR', 'PA', 'DO', 'SV', 'NI']);

/** The region of a locale, POSIX spellings included ("en_US.UTF-8" is US). */
function regionOf(locale: string | undefined): string | undefined {
  return /^[A-Za-z]{2,3}(?:[-_][A-Za-z]{4})?[-_]([A-Za-z]{2})(?![A-Za-z0-9])/
    .exec(locale ?? '')?.[1]
    .toUpperCase();
}

/** The paper size for a locale: Letter for en-US and the other Letter regions, A4 elsewhere. */
export function paperSizeForLocale(locale: string | undefined): 'Letter' | 'A4' {
  const region = regionOf(locale);
  return region && LETTER_REGIONS.has(region) ? 'Letter' : 'A4';
}

/**
 * The export date: its words in the language of the interface, like the footer
 * around it (see lib/locale.ts), its order as the region writes it.
 */
function exportDate(date: Date, locale: string | undefined): string {
  const region = regionOf(locale);
  return new Intl.DateTimeFormat(region ? `${UI_LOCALE}-${region}` : UI_LOCALE, { dateStyle: 'long' }).format(date);
}

// True when there is at least one note section worth exporting. Callers disable
// the Save-as-PDF action on an empty note (a transcript-only or failed note has
// no structured content to render).
export function hasNotesContent(input: NotesPdfInput): boolean {
  return Boolean(
    input.summary?.trim() ||
      input.discussionAreas.length ||
      input.keyPoints.length ||
      input.actionItems.length,
  );
}

// From this many columns on, a report table is set smaller and tighter.
const DENSE_COLUMNS = 6;
// What the column minimums of a table may take of the 170mm between the page
// margins. The rest goes to the columns with the most text; without it, a
// column of prose beside many short ones runs over dozens of pages.
const COLUMN_MINIMUMS_MM = 170 * 0.7;
// No single word, such as a link, claims more than this for its column.
const COLUMN_MINIMUM_MAX_MM = 35;

/**
 * Estimates in mm how wide `cell` must be to keep its longest word whole, in the
 * type sizes of `.report td`. A wrong guess only costs a word break: the cells
 * can always break anywhere, so the table never leaves the page.
 */
function longestWordMm(cell: Element, dense: boolean): number {
  const isHeader = cell.tagName === 'TH';
  const wide = cell.querySelector('code, strong') ? 1.1 : 1;
  const text = cell.textContent ?? '';
  let longest = 0;
  // Headers are set in capitals, which makes "ß" two letters wide.
  for (const word of (isHeader ? text.toUpperCase() : text).split(/[ \t\n]+|(?<=-)/)) {
    let width = 0;
    // Glyph widths of Inter, as multiples of a lower-case letter.
    for (const char of word) {
      if (isHeader) width += 1.2; // letter-spaced capitals
      else if (/[mwMW@%]/.test(char)) width += 1.6 * wide;
      else if (/\p{Lu}/u.test(char)) width += 1.3 * wide;
      else if (/[\d&+=€]/.test(char)) width += 1.15 * wide;
      else if (/[iljtfrI.,:;/|']/.test(char)) width += 0.6 * wide;
      else width += 1.05 * wide;
    }
    longest = Math.max(longest, width);
  }
  return dense ? longest * 1.5 + 3.3 : longest * 1.75 + 6.5;
}

/**
 * Gives each column of a report table a minimum width that fits its longest
 * word. Without one, the browser squeezes a narrow column beside prose to one
 * letter per line. Where the minimums would take too much of the page, the
 * widest are cut to what is left, evenly.
 */
function fitReportTables(contentHtml: string): string {
  if (!contentHtml.includes('<table')) return contentHtml;
  const { body } = new DOMParser().parseFromString(contentHtml, 'text/html');
  for (const table of body.querySelectorAll('table')) {
    const head = Array.from(table.rows[0]?.cells ?? []);
    const dense = head.length >= DENSE_COLUMNS;
    if (dense) table.classList.add('dense');
    const widths = head.map(() => 0);
    for (const row of table.rows) {
      Array.from(row.cells).forEach((cell, i) => {
        widths[i] = Math.max(widths[i] ?? 0, longestWordMm(cell, dense));
      });
    }
    let room = COLUMN_MINIMUMS_MM;
    let limit = COLUMN_MINIMUM_MAX_MM;
    const ascending = widths.map((width) => Math.min(width, limit)).sort((a, b) => a - b);
    for (const [i, width] of ascending.entries()) {
      const share = room / (ascending.length - i);
      if (width > share) {
        limit = share;
        break;
      }
      room -= width;
    }
    head.forEach((cell, i) => {
      // Set one property, not the attribute: it may hold the column's alignment.
      cell.style.minWidth = `${Math.min(widths[i], limit).toFixed(1)}mm`;
    });
  }
  return body.innerHTML;
}

function heading(index: number, label: string): string {
  const n = String(index).padStart(2, '0');
  return `<h2><span class="idx">${n}</span>${escapeHtml(label)}</h2>`;
}

export function buildNotesHtml(
  input: NotesPdfInput,
  activeReport?: NotesPdfReport | null,
  options: NotesPdfOptions = {},
): string {
  // A report carries its own content, so it is exportable even when the
  // Standard note is empty (a transcript-only note can still have one).
  const reportHtml = activeReport?.contentHtml?.trim();
  if (!reportHtml && !hasNotesContent(input)) return '';

  const title = (input.name ?? '').trim() || t('pdf.untitled');

  // When a report is open it REPLACES the Standard sections: the PDF must show
  // what is on screen, not both (as Copy notes does).
  if (reportHtml && activeReport) {
    const name = (activeReport.templateName || '').trim() || t('pdf.reportFallback');
    return renderDocument({
      title,
      input,
      options,
      kicker: name,
      body: `  <section class="report" dir="auto">
${fitReportTables(reportHtml)}
  </section>`,
    });
  }

  const { language, labels } = noteExportHeadings(input.outputLanguage);
  const sections: string[] = [];
  let n = 0;
  const summary = input.summary?.trim();
  if (summary) {
    const paragraphs = summary
      .split(/\n\s*\n/)
      .map((p) => `    <p class="lead">${escapeHtml(p.trim())}</p>`)
      .join('\n');
    sections.push(`  <section class="summary">
    ${heading(++n, labels.summary)}
${paragraphs}
  </section>`);
  }

  if (input.discussionAreas.length) {
    const rows = input.discussionAreas
      .map((a) => {
        const topic = escapeHtml((a.title || t('pdf.topicFallback')).trim());
        const analysis = a.analysis?.trim();
        return analysis
          ? `      <li><span class="topic">${topic}</span><span class="analysis">${escapeHtml(analysis)}</span></li>`
          : `      <li><span class="topic">${topic}</span></li>`;
      })
      .join('\n');
    sections.push(`  <section>
    ${heading(++n, labels.discussionAreas)}
    <ul class="topics">
${rows}
    </ul>
  </section>`);
  }

  if (input.keyPoints.length) {
    sections.push(`  <section>
    ${heading(++n, labels.keyPoints)}
    <ul class="points">
${input.keyPoints.map((p) => `      <li>${escapeHtml(p)}</li>`).join('\n')}
    </ul>
  </section>`);
  }

  if (input.actionItems.length) {
    const rows = input.actionItems
      .map((item) => {
        const { owner, text } = splitOwner(item);
        const who = owner ? `<strong class="owner">${escapeHtml(owner)}</strong> — ` : '';
        return `      <li><span class="box"></span><span>${who}${escapeHtml(text)}</span></li>`;
      })
      .join('\n');
    sections.push(`  <section class="actions">
    ${heading(++n, labels.actionItems)}
    <ul class="checklist">
${rows}
    </ul>
  </section>`);
  }

  // The full list closes the note, as in the note view (the header line only
  // carries the count).
  const people = input.participants.map((p) => p.trim()).filter(Boolean);
  if (people.length) {
    sections.push(`  <section>
    ${heading(++n, labels.participants)}
    <p>${escapeHtml(people.join(', '))}</p>
  </section>`);
  }

  return renderDocument({
    title,
    input,
    options,
    language,
    body: sections.join('\n'),
  });
}

interface DocumentParts {
  title: string;
  input: NotesPdfInput;
  options: NotesPdfOptions;
  /** Above the title: the cookbook's name for a report (the masthead already says "Meeting Notes"). */
  kicker?: string;
  /** Language of the note's headings; a report brings its own and is not labelled. */
  language?: string;
  body: string;
}

function metaLine(parts: DocumentParts): string {
  const line = (parts.options.metaLine ?? parts.input.meta ?? '').trim();
  return line ? `    <p class="meta">${escapeHtml(line)}</p>` : '';
}

/**
 * The document shell: cover strip, title block, the body, and the running
 * footer. Shared by the Standard note and the report path so the two can never
 * drift apart on chrome, fonts or layout.
 */
function renderDocument(parts: DocumentParts): string {
  const { title, options, kicker, body, language = 'en' } = parts;
  const paper = paperSizeForLocale(options.locale);
  const exported = exportDate(options.exportedAt ?? new Date(), options.locale);
  // "Page {{page}} of {{pages}}" split around its counters, so the sentence
  // stays translatable while the numbers come from the print engine.
  const [beforePage = '', between = '', afterPages = ''] = t('pdf.footer.page', {
    page: '\u0000',
    pages: '\u0000',
  }).split('\u0000');
  const pageContent = `${cssString(beforePage)} counter(page) ${cssString(between)} counter(pages) ${cssString(afterPages)}`;
  const exportedContent = cssString(t('pdf.footer.exported', { date: exported }));
  const tagline = cssString(t('pdf.footer.tagline'));
  const direction = language === 'ar' || language === 'he' ? ' dir="rtl"' : '';

  return `<!doctype html>
<html lang="${escapeHtml(language)}"${direction}>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'">
<title>${escapeHtml(title)}</title>
<style>
  @font-face {
    font-family: 'Ovo';
    src: url(data:font/woff2;base64,${OVO_FONT_WOFF2_BASE64}) format('woff2');
    font-weight: 400; font-style: normal;
  }
  @font-face {
    font-family: 'Inter';
    src: url(data:font/woff2;base64,${INTER_VARIABLE_WOFF2_BASE64}) format('woff2');
    font-weight: 100 900; font-style: normal;
  }
  @font-face {
    font-family: 'JetBrains Mono';
    src: url(data:font/woff2;base64,${JETBRAINS_MONO_WOFF2_BASE64}) format('woff2');
    font-weight: 400; font-style: normal;
  }
  @page {
    size: ${paper};
    margin: 20mm 20mm 22mm;
    /* The paper fills the whole sheet, margins included, not just the body. */
    background: #FAF9F5;
    @bottom-left {
      content: ${tagline};
      font-family: 'Inter', sans-serif; font-size: 7.5pt; color: #6B6B66;
      vertical-align: top; padding-top: 6.6mm; width: 60%;
    }
    @bottom-right {
      content: ${exportedContent} "   \\00b7   " ${pageContent};
      font-family: 'Inter', sans-serif; font-size: 7.5pt; color: #6B6B66;
      vertical-align: top; padding-top: 6.6mm; white-space: pre; width: 40%; text-align: right;
    }
  }
  :root {
    --paper-0: #FAF9F5;
    --paper-1: #F5F3EC;
    --paper-2: #EFEBE1;
    --ink-900: #1B1B19;
    --ink-700: #3D3D39;
    --ink-500: #6B6B66;
    --rule: #E3E0D6;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0;
    background: var(--paper-0);
    color: var(--ink-900);
    font-family: 'Inter', -apple-system, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif;
    font-size: 9.75pt;
    line-height: 1.6;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  p { margin: 0; }
  ul, ol { margin: 0; padding: 0; }

  /* Letter-spacing breaks the joined letters of Arabic. */
  [dir='rtl'] h1, [dir='rtl'] h2 { letter-spacing: 0; }

  /* Masthead: the mark and wordmark left, "Meeting Notes" and the site right,
     over an ink rule. */
  .masthead {
    display: flex; align-items: center; justify-content: space-between;
    padding-bottom: 3mm; border-bottom: 0.75pt solid var(--ink-900);
  }
  .brand { display: flex; align-items: center; gap: 2.5mm; }
  .brand img { width: 7.5mm; height: 7.5mm; display: block; }
  .brand .wordmark { font-family: 'Ovo', Georgia, serif; font-size: 17pt; letter-spacing: 0.01em; line-height: 1; }
  .masthead-meta { text-align: end; }
  .masthead-meta .label {
    font-size: 6.5pt; font-weight: 600; letter-spacing: 0.18em; text-transform: uppercase; color: var(--ink-500);
  }
  .masthead-meta .site { margin-top: 0.8mm; font-size: 8pt; letter-spacing: 0.01em; color: var(--ink-900); }
  .title-block { margin-top: 11mm; }
  .kicker {
    margin: 0 0 3mm;
    font-size: 7pt; font-weight: 600; letter-spacing: 0.18em; text-transform: uppercase;
    color: var(--ink-500);
  }
  /* The note view's title is 40px Ovo over 15px body text, read at
     fit-width; 24pt on the page reads at that size and keeps the view's
     title-to-text proportion against the 9.75pt body. */
  h1 {
    font-family: 'Ovo', Georgia, serif; font-weight: 400;
    font-size: 24pt; line-height: 1.12; letter-spacing: -0.02em;
    margin: 0 0 2.5mm; max-width: 34ch; overflow-wrap: anywhere;
  }
  /* The view's meta line under the title. */
  .meta {
    margin: 0 0 9mm; padding-bottom: 5mm; border-bottom: 0.5pt solid var(--rule);
    font-size: 9pt; color: var(--ink-500); overflow-wrap: anywhere;
  }

  /* Sections: numbered serif heads over a hairline. */
  section { margin: 0 0 8mm; }
  h2 {
    display: flex; align-items: baseline; gap: 3mm;
    font-family: 'Ovo', Georgia, serif; font-weight: 400; font-size: 14.5pt;
    letter-spacing: -0.01em; line-height: 1.2;
    margin: 0 0 3.5mm; padding-bottom: 2mm; border-bottom: 0.5pt solid var(--rule);
    break-after: avoid;
  }
  h2 .idx {
    font-family: 'Inter', sans-serif; font-size: 7pt; font-weight: 600;
    letter-spacing: 0.12em; color: var(--ink-500);
  }
  .lead {
    font-family: 'Ovo', Georgia, serif; font-size: 12.5pt; line-height: 1.55;
    margin: 0 0 3mm; overflow-wrap: anywhere;
  }
  .lead:last-child { margin-bottom: 0; }
  li { list-style: none; break-inside: avoid; overflow-wrap: anywhere; }

  /* Key topics: the topic is a run-in head over its analysis. */
  .topics li { margin: 0 0 3mm; padding-inline-start: 5mm; position: relative; }
  .topics li::before {
    content: ''; position: absolute; inset-inline-start: 0; top: 0.8em; width: 2.4mm; height: 0.75pt;
    background: var(--ink-900);
  }
  .topics .topic { display: block; font-weight: 600; }
  .topics .analysis { display: block; color: var(--ink-700); }

  /* Key points: hanging bullets. */
  .points li { margin: 0 0 2mm; padding-inline-start: 5mm; position: relative; }
  .points li::before {
    content: ''; position: absolute; inset-inline-start: 0.4mm; top: 0.62em; width: 1.3mm; height: 1.3mm;
    border-radius: 50%; background: var(--ink-900);
  }

  /* Action items: checkbox rows on a tinted panel. */
  .actions {
    background: var(--paper-1); border: 0.5pt solid var(--rule); border-radius: 2.5mm;
    padding: 4.5mm 5mm 2.5mm;
  }
  .actions h2 { border-bottom-color: #DDD8CB; }
  .checklist li { display: flex; gap: 3mm; margin: 0 0 2.2mm; }
  .checklist .box {
    flex: none; width: 3mm; height: 3mm; margin-top: 0.38em;
    border: 0.8pt solid var(--ink-900); border-radius: 0.6mm; background: var(--paper-0);
  }
  .checklist .owner { font-weight: 600; }

  /* A cookbook report: free-form markdown (react-markdown output), set in
     the same voice as the structured note. The app's colour tokens it uses
     inline are mapped onto the paper palette. */
  .report {
    --surface-raised: var(--paper-1);
    --border-subtle: var(--rule);
    --fg-1: var(--ink-900);
    --fg-2: var(--ink-500);
  }
  .report > :first-child { margin-top: 0; }
  .report h1, .report h2, .report h3, .report h4 {
    font-family: 'Ovo', Georgia, serif; font-weight: 400; color: var(--ink-900);
    letter-spacing: -0.01em; max-width: none; display: block;
    margin: 7mm 0 2.5mm; padding: 0; border: none; break-after: avoid;
  }
  .report h1 { font-size: 17pt; }
  .report h2 { font-size: 14.5pt; padding-bottom: 2mm; border-bottom: 0.5pt solid var(--rule); }
  .report h3 { font-size: 12pt; }
  .report h4 {
    font-family: 'Inter', sans-serif; font-size: 7pt; font-weight: 600;
    letter-spacing: 0.16em; text-transform: uppercase; color: var(--ink-500);
  }
  .report p { margin: 0 0 3mm; }
  .report ul, .report ol { margin: 0 0 3.5mm; padding-inline-start: 5mm; }
  .report ul > li { list-style: none; position: relative; margin: 0 0 1.6mm; }
  .report ul > li::before {
    content: ''; position: absolute; inset-inline-start: -4.6mm; top: 0.62em; width: 1.3mm; height: 1.3mm;
    border-radius: 50%; background: var(--ink-900);
  }
  /* A task list item has its checkbox for a marker. */
  .report li.task-list-item::before { content: none; }
  .report li.task-list-item > input:first-child, .report li.task-list-item > p > input:first-child { margin-inline-start: -4.6mm; }
  .report ol > li { list-style: decimal; margin: 0 0 1.6mm; padding-inline-start: 1mm; }
  .report ol > li::marker { font-size: 8pt; font-weight: 600; color: var(--ink-500); }
  .report li > ul, .report li > ol { margin: 1.6mm 0 0; }
  .report strong { font-weight: 600; }
  .report a { color: var(--ink-900); text-decoration: underline; text-decoration-thickness: 0.5pt; }
  .report blockquote {
    margin: 0 0 3.5mm; padding-block: 0.5mm; padding-inline: 4.5mm 0; border-inline-start: 1.5pt solid var(--ink-900);
    font-family: 'Ovo', Georgia, serif; font-size: 11pt; color: var(--ink-700);
  }
  .report blockquote p:last-child { margin-bottom: 0; }
  .report code {
    font-family: 'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace; font-size: 8.25pt;
    background: var(--paper-2); padding: 0.3mm 1.2mm; border-radius: 0.8mm;
  }
  .report pre {
    margin: 0 0 3.5mm; padding: 3.5mm 4mm; background: var(--paper-1);
    border: 0.5pt solid var(--rule); border-radius: 2mm;
    white-space: pre-wrap; overflow-wrap: anywhere; break-inside: avoid;
  }
  .report pre code { background: none; padding: 0; font-size: 8pt; line-height: 1.55; }
  .report table {
    width: 100%; border-collapse: collapse; margin: 1mm 0 4.5mm; font-size: 8.75pt;
    font-variant-numeric: tabular-nums;
  }
  .report thead { display: table-header-group; }
  .report tr { break-inside: avoid; }
  .report th {
    text-align: start; font-size: 6.75pt; font-weight: 600; letter-spacing: 0.12em;
    text-transform: uppercase; color: var(--ink-500);
    padding-block: 0 2mm; padding-inline: 0 3mm; border-bottom: 0.75pt solid var(--ink-900); vertical-align: bottom;
  }
  .report th + th, .report td + td { padding-inline-start: 3mm; }
  .report td {
    padding-block: 2mm; padding-inline: 0 3mm; border-bottom: 0.5pt solid var(--rule); vertical-align: top;
  }
  /* fitReportTables gives the columns their minimum widths. */
  .report th, .report td { overflow-wrap: anywhere; }
  .report table.dense { font-size: 7.75pt; }
  .report .dense th { font-size: 6pt; letter-spacing: 0.06em; }
  .report .dense code { font-size: 7pt; padding-inline: 0.5mm; }
  .report .dense th, .report .dense td { padding-inline: 0 1.5mm; }
  .report .dense th + th, .report .dense td + td { padding-inline-start: 1.5mm; }
  .report hr { border: none; border-top: 0.5pt solid var(--rule); margin: 6mm 0; }
  .report input[type='checkbox'] { margin-block: 0; margin-inline: 0 2mm; }
  /* A report that opens with YAML frontmatter puts its properties first, as
     the same <dl> the detail view shows (ReportProperties in markdown.tsx).
     Its Tailwind classes do nothing here, so the layout is restated in the
     metadata row's language: small-caps keys beside their values. */
  .report dl {
    display: grid; grid-template-columns: minmax(28mm, max-content) 1fr; column-gap: 6mm; row-gap: 1.8mm;
    margin: 0 0 7mm; padding: 4mm 5mm; border-radius: 2.5mm;
    font-size: 9pt; break-inside: avoid;
  }
  .report dt {
    font-size: 6.5pt; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase;
    padding-top: 0.6mm;
  }
  .report dd { margin: 0; }
</style>
</head>
<body>
  <div class="masthead">
    <div class="brand">
      <img src="data:image/svg+xml;base64,${STENO_LOGO_SVG_BASE64}" alt="Steno">
      <span class="wordmark">steno</span>
    </div>
    <div class="masthead-meta">
      <div class="label">${escapeHtml(t('pdf.kicker'))}</div>
      <div class="site">www.stenoai.co</div>
    </div>
  </div>
  <div class="title-block">
${kicker ? `  <div class="kicker">${escapeHtml(kicker)}</div>
` : ''}  <h1>${escapeHtml(title)}</h1>
  </div>
${metaLine(parts)}
${body}
</body>
</html>`;
}
