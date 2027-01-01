import { describe, test, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildNotesHtml,
  cssString,
  hasNotesContent,
  escapeHtml,
  paperSizeForLocale,
  type NotesPdfInput,
} from '@/lib/notesPdf';
import { NoteMarkdown, ReportProperties } from '@/lib/markdown';

/**
 * Unit coverage for the branded-PDF HTML builder. Load-bearing cases: it must
 * (a) escape all dynamic note content so a title/item can't inject markup,
 * (b) omit empty sections cleanly, and (c) refuse to build for a note with no
 * structured content (which is what disables the Save-as-PDF action).
 */

const full: NotesPdfInput = {
  name: 'Weekly sync',
  meta: 'Mon, Jun 23, 2026 · 45m',
  summary: 'We discussed the roadmap.',
  discussionAreas: [
    { title: 'Roadmap', analysis: 'Q3 priorities agreed.' },
    { title: 'Hiring' },
  ],
  keyPoints: ['Ship v2 in July'],
  actionItems: ['Casey Example: draft the announcement'],
  participants: ['Casey Example', 'Morgan Example'],
};

describe('buildNotesHtml', () => {
  test('renders every populated section in the designed document', () => {
    const html = buildNotesHtml(full);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<title>Weekly sync</title>');
    expect(html).toContain('<h1>Weekly sync</h1>');
    expect(html).toContain('Mon, Jun 23, 2026 · 45m');
    // Numbered serif section heads.
    expect(html).toContain('<span class="idx">01</span>Summary</h2>');
    expect(html).toContain('<p class="lead">We discussed the roadmap.</p>');
    expect(html).toContain('<span class="idx">02</span>Key Topics</h2>');
    expect(html).toContain('<span class="topic">Roadmap</span><span class="analysis">Q3 priorities agreed.</span>');
    expect(html).toContain('<span class="topic">Hiring</span>');
    expect(html).toContain('>Key Points</h2>');
    expect(html).toContain('<li>Ship v2 in July</li>');
    expect(html).toContain('>Action Items</h2>');
    // Action items are checkbox rows with the owner bolded.
    expect(html).toContain(
      '<li><span class="box"></span><span><strong class="owner">Casey Example</strong> — draft the announcement</span></li>',
    );
    // The view's one-line meta under the title; the full participant list
    // closes the note, as in the view.
    expect(html).toContain('<p class="meta">Mon, Jun 23, 2026 · 45m</p>');
    expect(html).toContain('<span class="idx">05</span>Participants</h2>');
    expect(html).toContain('<p>Casey Example, Morgan Example</p>');
    expect(html).not.toContain('<dl class="meta"');
    // The title at the note view's size, not a display size.
    expect(html).toMatch(/h1 \{[^}]*font-size: 24pt/);
    // Embedded type, the brand masthead and the running footer.
    expect(html).toContain("font-family: 'Ovo'");
    expect(html).toContain("font-family: 'Inter'");
    expect(html).toContain("font-family: 'JetBrains Mono'");
    expect(html).toContain('<span class="wordmark">steno</span>');
    expect(html).toContain('<div class="label">Meeting notes</div>');
    expect(html).toContain('www.stenoai.co');
    expect(html).toContain('data:image/svg+xml;base64,');
    expect(html).toContain('counter(page)');
    expect(html).toContain('counter(pages)');
    // The tagline, as a CSS string in the footer margin box.
    expect(html).toContain(cssString('Steno is the privacy-first AI notepad for highly sensitive conversations.'));
    // No generative cover strip.
    expect(html).not.toContain('class="cover"');
  });

  test('loads nothing remote and carries no script', () => {
    const html = buildNotesHtml(full, null, { metaLine: 'Tue · 52m · Product' });
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/<script/i);
    // The masthead names the site as text; nothing is fetched or linked.
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/<a\s/);
  });

  test('renders Standard headings in the saved language and preserves template headings', () => {
    const input = { ...full, outputLanguage: 'de-CH' };
    const standard = buildNotesHtml(input);
    expect(standard).toContain('<html lang="de">');
    expect([...standard.matchAll(/<h2>(?:<span class="idx">\d+<\/span>)?(.*?)<\/h2>/g)].map((match) => match[1])).toEqual([
      'Zusammenfassung', 'Hauptthemen', 'Kernaussagen', 'Aufgaben', 'Teilnehmende',
    ]);

    const report = buildNotesHtml(input, {
      templateName: 'Status Report',
      contentHtml: '<h2>Action Items</h2><p>Publish draft</p>',
    });
    expect(report).toContain('<div class="kicker">Status Report</div>');
    expect(report).toContain('<h2>Action Items</h2>');
    expect(report).not.toContain('Aufgaben');
  });

  test.each([
    ['ar', 'المهام'],
    ['he', 'משימות'],
  ])('renders %s Standard notes right to left', (language, actionItems) => {
    const html = buildNotesHtml({ ...full, outputLanguage: language });
    expect(html).toContain(`<html lang="${language}" dir="rtl">`);
    expect(html).toContain(`${actionItems}</h2>`);
  });

  test('escapes HTML in every dynamic field (no markup injection)', () => {
    const html = buildNotesHtml(
      {
        ...full,
        name: '<script>alert(1)</script> & "quotes"',
        summary: 'a < b && c > d',
        keyPoints: ['<img src=x onerror=1>'],
        actionItems: ["O'Brien: <b>bold</b>", 'Eve Example: </style><script>x()</script>'],
        participants: ['A & B'],
        discussionAreas: [{ title: '<i>t</i>', analysis: '<u>a</u>' }],
      },
      null,
      {
        metaLine: '</p><script>s()</script> · <b>today</b> · "><img src=x>',
        locale: 'en-US"><script>l()</script>',
      },
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('a &lt; b &amp;&amp; c &gt; d');
    expect(html).toContain('&lt;img src=x onerror=1&gt;');
    expect(html).toContain('<strong class="owner">O&#39;Brien</strong> — &lt;b&gt;bold&lt;/b&gt;');
    expect(html).toContain('<strong class="owner">Eve Example</strong> — &lt;/style&gt;&lt;script&gt;x()&lt;/script&gt;');
    expect(html).toContain('A &amp; B');
    expect(html).toContain('&lt;/p&gt;&lt;script&gt;s()&lt;/script&gt;');
    expect(html).toContain('<html lang="en">');
    // The <h1>/<title> carry the escaped name, never raw markup.
    expect(html).toContain('<h1>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot;</h1>');
    // Exactly one style element: nothing closed it early.
    expect(html.match(/<\/style>/g)).toHaveLength(1);
  });

  test('the meta line is the one the caller built from the view, else the note meta', () => {
    const html = buildNotesHtml(full, null, { metaLine: 'Tue, 9 Dec 2026, 10:00 · 52m · Product · 2 participants' });
    expect(html).toContain('<p class="meta">Tue, 9 Dec 2026, 10:00 · 52m · Product · 2 participants</p>');
    expect(html).not.toContain('Mon, Jun 23, 2026 · 45m');
  });

  test('picks Letter for US-region locales and A4 elsewhere', () => {
    expect(paperSizeForLocale('en-US')).toBe('Letter');
    expect(paperSizeForLocale('en_CA')).toBe('Letter');
    expect(paperSizeForLocale('en_US.UTF-8')).toBe('Letter');
    expect(paperSizeForLocale('es-MX')).toBe('Letter');
    expect(paperSizeForLocale('en-GB')).toBe('A4');
    expect(paperSizeForLocale('de-DE')).toBe('A4');
    expect(paperSizeForLocale('zh-Hant-TW')).toBe('A4');
    expect(paperSizeForLocale('en')).toBe('A4');
    expect(paperSizeForLocale(undefined)).toBe('A4');
    expect(buildNotesHtml(full, null, { locale: 'en-US' })).toContain('size: Letter;');
    expect(buildNotesHtml(full, null, { locale: 'fr-FR' })).toContain('size: A4;');
  });

  test('footer: page X of Y and the export date, as CSS strings that cannot break out', () => {
    const html = buildNotesHtml(full, null, { locale: 'en-GB', exportedAt: new Date(2026, 11, 10, 12) });
    expect(html).toContain(
      'content: "Exported 10 December 2026" "   \\00b7   " "Page " counter(page) " of " counter(pages) "";',
    );
    // Linux reports a POSIX name; the words stay in the language of the interface.
    const footer = (locale: string) =>
      /"Exported ([^"]*)"/.exec(buildNotesHtml(full, null, { locale, exportedAt: new Date(2026, 11, 10, 12) }))?.[1];
    expect(footer('en_US.UTF-8')).toBe('December 10, 2026');
    expect(footer('de_DE.UTF-8@euro')).toBe('10 December 2026');
    expect(footer('C.UTF-8')).toBe('December 10, 2026');
    expect(cssString('a"b\\c</style>')).toBe('"a\\22 b\\5c c\\3c \\2f style\\3e "');
  });

  test('omits empty sections and the meta line', () => {
    const html = buildNotesHtml({
      name: 'Quick call',
      summary: 'Just a summary.',
      discussionAreas: [],
      keyPoints: [],
      actionItems: [],
      participants: [],
    });
    expect(html).toContain('>Summary</h2>');
    expect(html).not.toContain('>Key Topics</h2>');
    expect(html).not.toContain('>Key Points</h2>');
    expect(html).not.toContain('>Action Items</h2>');
    expect(html).not.toContain('>Participants</h2>');
    expect(html).not.toContain('class="meta"');
  });

  test('falls back to a placeholder title when the name is blank', () => {
    const html = buildNotesHtml({ ...full, name: '   ' });
    expect(html).toContain('<h1>Untitled note</h1>');
  });

  test('returns empty string when there is no structured content', () => {
    expect(
      buildNotesHtml({
        name: 'Transcript-only',
        summary: '   ',
        discussionAreas: [],
        keyPoints: [],
        actionItems: [],
        participants: ['Someone'],
      }),
    ).toBe('');
  });
});

describe('hasNotesContent', () => {
  test('true when any of summary/topics/points/actions is present', () => {
    const base = {
      name: 'x',
      discussionAreas: [],
      keyPoints: [],
      actionItems: [],
      participants: [],
    };
    expect(hasNotesContent({ ...base, summary: 'hi' })).toBe(true);
    expect(hasNotesContent({ ...base, keyPoints: ['a'] })).toBe(true);
    // Participants alone is NOT enough (matches the disabled-action rule).
    expect(hasNotesContent({ ...base, participants: ['a'] })).toBe(false);
    expect(hasNotesContent({ ...base, summary: '   ' })).toBe(false);
  });
});

describe('escapeHtml', () => {
  test('escapes the five HTML-significant characters', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
  });
});

/**
 * A generated template report is free-form markdown, not the Standard note's
 * structured fields — so when one is on screen the PDF must carry THAT, the way
 * "Copy notes" already does (#318). The caller serialises the markdown with the
 * same renderer the detail view uses and hands the HTML in; this builder only
 * places it inside the branded shell.
 */
describe('buildNotesHtml with an open template report', () => {
  const report = {
    templateName: 'Shareable summary',
    contentHtml: '<h2>Outcome</h2>\n<p>We ship on <strong>Friday</strong>.</p>',
  };

  test('renders the report instead of the Standard sections', () => {
    const html = buildNotesHtml(full, report);
    // The report's content is present…
    expect(html).toContain('<p>We ship on <strong>Friday</strong>.</p>');
    // …labelled with the cookbook it came from, as the kicker over the title…
    expect(html).toContain('<div class="kicker">Shareable summary</div>');
    // …and the Standard note's sections are NOT along for the ride.
    expect(html).not.toContain('>Key Topics</h2>');
    expect(html).not.toContain('Ship v2 in July');
    expect(html).not.toContain('Casey Example: draft the announcement');
  });

  test('keeps the brand chrome, title and meta line', () => {
    const html = buildNotesHtml(full, report);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<h1>Weekly sync</h1>');
    expect(html).toContain('Mon, Jun 23, 2026 · 45m');
    expect(html).toContain('@font-face');
  });

  test('renders a report even when the Standard note is empty', () => {
    // A transcript-only note (auto-summarise off) can still have a generated
    // report — the export must not be gated on the Standard sections.
    const empty: NotesPdfInput = {
      name: 'Transcript only',
      discussionAreas: [],
      keyPoints: [],
      actionItems: [],
      participants: [],
    };
    const html = buildNotesHtml(empty, report);
    expect(html).toContain('<p>We ship on <strong>Friday</strong>.</p>');
    expect(html).toContain('<h1>Transcript only</h1>');
  });

  test('escapes the template name but passes the pre-rendered content through', () => {
    const html = buildNotesHtml(full, {
      templateName: 'Q3 <Review> & Notes',
      contentHtml: '<p>kept &amp; intact</p>',
    });
    expect(html).toContain('Q3 &lt;Review&gt; &amp; Notes');
    expect(html).toContain('<p>kept &amp; intact</p>');
  });
});

describe('tables in a report PDF', () => {
  const minimums = (rows: string[][], attrs = '') => {
    const [head, ...body] = rows;
    const markup = `<table><thead><tr>${head.map((c) => `<th${attrs}>${c}</th>`).join('')}</tr></thead><tbody>${body
      .map((row) => `<tr>${row.map((c) => `<td>${c}</td>`).join('')}</tr>`)
      .join('')}</tbody></table>`;
    const html = buildNotesHtml(full, { templateName: 'Report', contentHtml: markup });
    return { html, mm: [...html.matchAll(/min-width: ([\d.]+)mm/g)].map((m) => Number(m[1])) };
  };
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

  test('a column gets room for its longest word', () => {
    const { mm } = minimums([['Name', 'No'], ['Alexandra Kim', '7']]);
    expect(mm).toHaveLength(2);
    expect(mm[0]).toBeGreaterThan(mm[1]);
  });

  test('the minimums leave room for prose, whatever the words', () => {
    for (const columns of [1, 4, 12, 40]) {
      const { mm } = minimums([Array<string>(columns).fill('No'), Array<string>(columns).fill('x'.repeat(200))]);
      expect(mm).toHaveLength(columns);
      expect(sum(mm)).toBeLessThan(170 * 0.75);
    }
  });

  test('a long word does not cost the short columns their minimum', () => {
    const short = minimums([['A', 'B'], ['Kim', 'Kim']]).mm[0];
    expect(minimums([['A', 'B'], ['Kim', 'x'.repeat(500)]]).mm[0]).toBe(short);
  });

  test('a link claims no more than its cap, so the text beside it keeps its room', () => {
    const { mm } = minimums([['Link', 'Text'], ['https://example.com/'.repeat(6), 'some text']]);
    expect(mm[0]).toBe(35);
  });

  test('a header is measured in the capitals it is set in', () => {
    expect(minimums([['Größe'], ['7']]).mm).toEqual(minimums([['GRÖSSE'], ['7']]).mm);
  });

  test("keeps a column's alignment", () => {
    const { html } = minimums([['No'], ['7']], ' style="text-align:right"');
    expect(html).toMatch(/<th style="text-align: ?right; min-width: /);
  });
});

/**
 * A report's frontmatter properties reach the PDF as the same <dl> the detail
 * view draws. The PDF has no Tailwind and none of the app's colour tokens, so
 * without its own rules the list loses its layout and colours.
 */
describe('buildNotesHtml with report properties', () => {
  const contentHtml = renderToStaticMarkup(
    ReportProperties({ properties: [['client', 'Erika Mustermann'], ['resolved', true]] })!,
  );
  const html = buildNotesHtml(full, { templateName: 'Client Call', contentHtml });

  test('defines every colour token the properties use', () => {
    const tokens = [...new Set([...contentHtml.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1]))];
    expect(tokens.length).toBeGreaterThan(0);
    for (const token of tokens) expect(html).toContain(`${token}:`);
  });

  test('lays the list out as a grid', () => {
    expect(html).toMatch(/\.report dl \{[^}]*display: grid/);
  });
});

test('a task item in a report has its checkbox for a marker, not a bullet as well', () => {
  const contentHtml = renderToStaticMarkup(NoteMarkdown({ children: '- [x] done\n- open' }));
  expect(contentHtml).toContain('class="task-list-item"');
  expect(buildNotesHtml(full, { templateName: 'R', contentHtml })).toMatch(
    /\.report li\.task-list-item::before \{ content: none; \}/,
  );
});
