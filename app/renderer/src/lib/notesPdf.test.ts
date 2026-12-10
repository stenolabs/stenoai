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
import { ReportProperties } from '@/lib/markdown';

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
    expect(html).toContain('<span class="idx">02</span>Key topics</h2>');
    expect(html).toContain('<span class="topic">Roadmap</span><span class="analysis">Q3 priorities agreed.</span>');
    expect(html).toContain('<span class="topic">Hiring</span>');
    expect(html).toContain('>Key points</h2>');
    expect(html).toContain('<li>Ship v2 in July</li>');
    expect(html).toContain('>Action items</h2>');
    // Action items are checkbox rows with the owner bolded.
    expect(html).toContain(
      '<li><span class="box"></span><span><strong class="owner">Casey Example</strong> — draft the announcement</span></li>',
    );
    // Participants live in the metadata row now, not a section of their own.
    expect(html).toContain('<dt>Participants</dt><dd>Casey Example, Morgan Example</dd>');
    // Embedded type, the cover art and the running footer.
    expect(html).toContain("font-family: 'Ovo'");
    expect(html).toContain("font-family: 'Inter'");
    expect(html).toContain("font-family: 'JetBrains Mono'");
    expect(html).toContain('<div class="cover"><svg');
    expect(html).toContain('counter(page)');
    expect(html).toContain('counter(pages)');
    expect(html).toContain('data:image/svg+xml;base64,');
  });

  test('loads nothing remote and carries no script', () => {
    const html = buildNotesHtml(full, null, { seedId: 'a_summary.json', space: 'Product' });
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/);
    expect(html).not.toContain('stenoai.co');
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
        space: '</dd><script>s()</script>',
        date: '<b>today</b>',
        duration: '"><img src=x>',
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
    expect(html).toContain('&lt;/dd&gt;&lt;script&gt;s()&lt;/script&gt;');
    expect(html).toContain('<html lang="en">');
    // The <h1>/<title> carry the escaped name, never raw markup.
    expect(html).toContain('<h1>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot;</h1>');
    // Exactly one style element: nothing closed it early.
    expect(html.match(/<\/style>/g)).toHaveLength(1);
  });

  test('lays out the metadata row from the separate fields', () => {
    const html = buildNotesHtml(full, null, {
      date: 'Tue, 9 Dec 2026',
      duration: '52m',
      space: 'Product',
    });
    expect(html).toContain('<dt>Date</dt><dd>Tue, 9 Dec 2026</dd>');
    expect(html).toContain('<dt>Duration</dt><dd>52m</dd>');
    expect(html).toContain('<dt>Space</dt><dd>Product</dd>');
    expect(html).not.toContain('<dt>Cookbook</dt>');
    // The pre-formatted line is not repeated once the fields are there.
    expect(html).not.toContain('Mon, Jun 23, 2026 · 45m');
  });

  test('picks Letter for US-region locales and A4 elsewhere', () => {
    expect(paperSizeForLocale('en-US')).toBe('Letter');
    expect(paperSizeForLocale('en_CA')).toBe('Letter');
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
    const html = buildNotesHtml(full, null, { locale: 'en-GB', exportedAt: new Date('2026-12-10T12:00:00Z') });
    expect(html).toContain('content: "Page " counter(page) " of " counter(pages) "";');
    expect(html).toContain('content: "Exported 10 December 2026";');
    expect(cssString('a"b\\c</style>')).toBe('"a\\22 b\\5c c\\3c \\2f style\\3e "');
  });

  test('the cover art is seeded from the note: stable per note, different across notes', () => {
    const cover = (html: string) => /<div class="cover">([\s\S]*?)<\/div>/.exec(html)?.[1];
    const a1 = cover(buildNotesHtml(full, null, { seedId: 'a_summary.json' }));
    const a2 = cover(buildNotesHtml({ ...full, name: 'Renamed' }, null, { seedId: 'a_summary.json' }));
    const b = cover(buildNotesHtml(full, null, { seedId: 'b_summary.json' }));
    expect(a1).toBeTruthy();
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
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
    expect(html).not.toContain('>Key topics</h2>');
    expect(html).not.toContain('>Key points</h2>');
    expect(html).not.toContain('>Action items</h2>');
    expect(html).not.toContain('<dt>Participants</dt>');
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
    // …labelled with the cookbook it came from, as the kicker and in the metadata row…
    expect(html).toContain('<div class="kicker">Shareable summary</div>');
    expect(html).toContain('<dt>Cookbook</dt><dd>Shareable summary</dd>');
    // …and the Standard note's sections are NOT along for the ride.
    expect(html).not.toContain('>Key topics</h2>');
    expect(html).not.toContain('Ship v2 in July');
    expect(html).not.toContain('Casey Example: draft the announcement');
  });

  test('uses its cookbook\'s cover tone and art', () => {
    const html = buildNotesHtml(full, { ...report, cookbookId: 'sales-call', cookbookCategory: 'interviews', cookbookTone: 'clay' });
    expect(html).toContain('fill="#E2BFA8"');
    expect(buildNotesHtml(full, report)).toContain('fill="#1B1B19"');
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
