import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, test, expect } from 'vitest';
import { NoteMarkdown, ReportProperties } from '@/lib/markdown';
import {
  buildEmailText,
  buildNotesClipboardHtml,
  buildSlackMrkdwn,
  markdownToMrkdwn,
  markdownToPlainText,
  reportAsMarkdown,
  shareTitle,
  splitOwner,
} from '@/lib/noteShareText';
import type { StructuredNoteSections } from '@/lib/notesCopy';

const note: StructuredNoteSections = {
  name: 'Weekly sync',
  meta: 'Mon, Jun 23, 2026 · 45m',
  summary: 'We agreed to ship v2 in July.',
  discussionAreas: [{ title: 'Roadmap', analysis: 'Q3 priorities agreed.' }, { title: 'Hiring' }],
  keyPoints: ['Ship v2 in July'],
  actionItems: ['Casey Example: draft the announcement', 'Book the venue'],
  participants: ['Casey Example', 'Morgan Example'],
};

describe('splitOwner', () => {
  test('a short, name-like lead before the colon is the owner', () => {
    expect(splitOwner('Casey Example: draft it')).toEqual({ owner: 'Casey Example', text: 'draft it' });
    expect(splitOwner("O'Brien: call back")).toEqual({ owner: "O'Brien", text: 'call back' });
  });

  test('labels, sentences and owner-less items stay whole', () => {
    expect(splitOwner('Deadline: Friday')).toEqual({ text: 'Deadline: Friday' });
    expect(splitOwner('Note: the venue changed')).toEqual({ text: 'Note: the venue changed' });
    expect(splitOwner('the team decided: ship it')).toEqual({ text: 'the team decided: ship it' });
    expect(splitOwner('Book the venue')).toEqual({ text: 'Book the venue' });
    expect(splitOwner('Review the plan with all five people today: yes')).toEqual({
      text: 'Review the plan with all five people today: yes',
    });
  });
});

describe('buildSlackMrkdwn', () => {
  test('formats the Standard note as Slack mrkdwn', () => {
    expect(buildSlackMrkdwn(note, null)).toBe(
      [
        '*Weekly sync*',
        '_Mon, Jun 23, 2026 · 45m_',
        '',
        'We agreed to ship v2 in July.',
        '',
        '*Key Topics*',
        '• *Roadmap* — Q3 priorities agreed.',
        '• *Hiring*',
        '',
        '*Key Points*',
        '• Ship v2 in July',
        '',
        '*Action Items*',
        '☐ *Casey Example* — draft the announcement',
        '☐ Book the venue',
        '',
        '*Participants* Casey Example, Morgan Example',
      ].join('\n'),
    );
  });

  test('an open report replaces the sections, converted from Markdown', () => {
    const text = buildSlackMrkdwn(note, {
      templateName: 'Status Report',
      properties: [['client', 'Acme'], ['tags', ['a', 'b']]],
      body: '## Outcome\n\nWe ship on **Friday**, *maybe*.\n\n- [x] done\n- open [doc](https://example.com/d)\n\n| A | B |\n| - | - |\n| 1 | 2 |',
    });
    expect(text).toContain('*Status Report*\n*client* Acme\n*tags* a, b');
    expect(text).toContain('*Outcome*');
    expect(text).toContain('We ship on *Friday*, _maybe_.');
    expect(text).toContain('☑ done');
    expect(text).toContain('• open doc (https://example.com/d)');
    expect(text).toContain('```\n| A | B |\n| 1 | 2 |\n```');
    expect(text).not.toContain('Ship v2 in July');
  });

  test('links read as "label (url)" for the composer, parentheses in URLs intact', () => {
    expect(markdownToMrkdwn('See [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) now')).toBe(
      'See Foo (https://en.wikipedia.org/wiki/Foo_(bar)) now',
    );
    expect(markdownToMrkdwn('[doc](https://x.test/a "Title")')).toBe('doc (https://x.test/a)');
    expect(markdownToMrkdwn('[https://x.test](https://x.test)')).toBe('https://x.test');
    expect(markdownToMrkdwn('![chart](https://x.test/c.png)')).toBe('chart (https://x.test/c.png)');
    expect(markdownToMrkdwn('[a](https://x.test/1) and [b](https://x.test/2)')).toBe(
      'a (https://x.test/1) and b (https://x.test/2)',
    );
  });

  test('& < > pass through readably, not as entities', () => {
    const text = buildSlackMrkdwn({ ...note, summary: 'R&D: latency < 200ms > target' }, null);
    expect(text).toContain('R&D: latency < 200ms > target');
    expect(text).not.toMatch(/&amp;|&lt;|&gt;/);
    expect(markdownToMrkdwn('a & b <c> d')).toBe('a & b <c> d');
  });

  test('emphasis never reaches into a URL, and a name like C# keeps its sign', () => {
    expect(markdownToMrkdwn('**Spec** [doc](https://x.test/a__b__c) and https://x.test/_d_e')).toBe(
      '*Spec* doc (https://x.test/a__b__c) and https://x.test/_d_e',
    );
    expect(markdownToMrkdwn('**https://x.test/a**')).toBe('*https://x.test/a*');
    expect(markdownToMrkdwn('## C#\n### Next ##')).toBe('*C#*\n*Next*');
    expect(markdownToMrkdwn('snake_case_name, 2 * 3 * 4, \\*kept\\*')).toBe('snake_case_name, 2 * 3 * 4, *kept*');
  });

  test('headings follow the language of the note', () => {
    const german = { ...note, outputLanguage: 'de' };
    expect(buildSlackMrkdwn(german, null)).toContain('*Aufgaben*');
    expect(buildEmailText(german, null)).toContain('AUFGABEN\n');
    expect(buildNotesClipboardHtml(german, null)).toContain('<h2>Aufgaben</h2>');
    expect(buildNotesClipboardHtml({ ...note, outputLanguage: 'he' }, null)).toMatch(/^<div dir="rtl">[\s\S]*<\/div>$/);
  });

  test('leaves code untouched', () => {
    expect(markdownToMrkdwn('Use `**raw**` here\n```\n**x**\n```')).toBe('Use `**raw**` here\n```\n**x**\n```');
  });
});

describe('buildEmailText', () => {
  test('plain text with capitalised heads and blank lines between sections', () => {
    expect(buildEmailText(note, null)).toBe(
      [
        'Weekly sync',
        'Mon, Jun 23, 2026 · 45m',
        '',
        'SUMMARY',
        'We agreed to ship v2 in July.',
        '',
        'KEY TOPICS',
        '- Roadmap: Q3 priorities agreed.',
        '- Hiring',
        '',
        'KEY POINTS',
        '- Ship v2 in July',
        '',
        'ACTION ITEMS',
        '- [ ] Casey Example: draft the announcement',
        '- [ ] Book the venue',
        '',
        'PARTICIPANTS',
        'Casey Example, Morgan Example',
      ].join('\n'),
    );
  });
});

describe('markdownToPlainText', () => {
  test('a report body reads as plain text', () => {
    expect(
      markdownToPlainText(
        '## Outcome\n\nWe ship **Friday**, *maybe*; see [plan](https://x.test/p).\n\n- [x] `done`\n- open\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```\n**x**\n```',
      ),
    ).toBe(
      'OUTCOME\n\nWe ship Friday, maybe; see plan (https://x.test/p).\n\n- [x] done\n- open\n\nA | B\n1 | 2\n\n**x**',
    );
  });
});

describe('details of a report as plain text', () => {
  test('a URL in a heading keeps its case', () => {
    expect(markdownToPlainText('## Plan https://x.test/AbC [doc](https://x.test/Q1)')).toBe(
      'PLAN https://x.test/AbC DOC (https://x.test/Q1)',
    );
  });
  test('struck-out words stay marked', () => {
    expect(markdownToPlainText('~~Monday~~ Wednesday')).toBe('~Monday~ Wednesday');
  });
  test('each table cell stands alone', () => {
    expect(markdownToPlainText('| *.csv | *.pdf |')).toBe('*.csv | *.pdf');
    expect(markdownToPlainText('| a \\| b | c |')).toBe('a \\| b | c');
    expect(markdownToPlainText('| https://x.test/p | **b** |')).toBe('https://x.test/p | b');
    expect(markdownToPlainText('# See HTTPS://X.test/AbC')).toBe('SEE HTTPS://X.test/AbC');
  });
  test('table cells carry no markup', () => {
    const table = '| **Approval** | [Plan](https://x.test/p) |\n| - | - |\n| `a` | b |';
    expect(markdownToPlainText(table)).toBe('Approval | Plan (https://x.test/p)\na | b');
    expect(markdownToMrkdwn(table)).toBe('```\n| Approval | Plan (https://x.test/p) |\n| a | b |\n```');
  });
});

describe('shareTitle', () => {
  test('keeps a real title', () => {
    expect(shareTitle('Weekly sync', 'Tue, 9 Dec 2026', 'Untitled note')).toBe('Weekly sync');
  });

  test('a placeholder-like or empty title gets the date, so the send is not refused', () => {
    expect(shareTitle('TBD', 'Tue, 9 Dec 2026', 'Untitled note')).toBe('TBD — Tue, 9 Dec 2026');
    expect(shareTitle('Untitled', 'Tue, 9 Dec 2026', 'Untitled note')).toBe('Untitled — Tue, 9 Dec 2026');
    expect(shareTitle('  ', 'Tue, 9 Dec 2026', 'Untitled note')).toBe('Untitled note — Tue, 9 Dec 2026');
    expect(shareTitle('TBD', undefined, 'Untitled note')).toBe('TBD — Untitled note');
    expect(shareTitle('', undefined, 'Untitled note')).toBe('Untitled note');
    for (const name of ['not_specified', 'Test', '[title]', 'xxx']) {
      expect(shareTitle(name, 'Tue', 'Untitled note')).toBe(`${name} — Tue`);
    }
  });
});

describe('reportAsMarkdown', () => {
  test('properties first, then the body', () => {
    expect(reportAsMarkdown({ templateName: 'R', properties: [['client', 'Acme']], body: '## Outcome\n\nShip.' })).toBe(
      '**client:** Acme\n\n## Outcome\n\nShip.',
    );
  });
});

describe('buildNotesClipboardHtml', () => {
  test('clean semantic HTML: headings, paragraphs, lists, owners in bold, links', () => {
    const html = buildNotesClipboardHtml(
      { ...note, summary: 'Plan is at https://example.com/plan. Ship it.' },
      null,
    );
    expect(html).toContain('<h1>Weekly sync</h1>');
    expect(html).toContain('<p><em>Mon, Jun 23, 2026 · 45m</em></p>');
    expect(html).toContain('<h2>Summary</h2>');
    expect(html).toContain(
      '<p>Plan is at <a href="https://example.com/plan">https://example.com/plan</a>. Ship it.</p>',
    );
    expect(html).toContain('<li><strong>Roadmap</strong> — Q3 priorities agreed.</li>');
    expect(html).toContain('<h2>Action Items</h2>');
    expect(html).toContain('<li><strong>Casey Example</strong> — draft the announcement</li>');
    expect(html).toContain('<li>Book the venue</li>');
    expect(html).toContain('<h2>Participants</h2>\n<p>Casey Example, Morgan Example</p>');
    // Nothing that would fight the target app's styles.
    expect(html).not.toMatch(/\sstyle=|\sclass=/);
  });

  test('escapes all note text', () => {
    const html = buildNotesClipboardHtml(
      {
        ...note,
        name: '<script>alert(1)</script>',
        summary: 'a < b & "c" javascript:alert(1)',
        keyPoints: ['<img src=x onerror=1>'],
        actionItems: ['Eve: <b>x</b>'],
        participants: ['A & B'],
      },
      null,
    );
    expect(html).not.toMatch(/<script|<img|<b>/);
    expect(html).toContain('<h1>&lt;script&gt;alert(1)&lt;/script&gt;</h1>');
    expect(html).toContain('a &lt; b &amp; &quot;c&quot; javascript:alert(1)');
    expect(html).toContain('<li><strong>Eve</strong> — &lt;b&gt;x&lt;/b&gt;</li>');
    expect(html).not.toContain('href="javascript');
  });

  test('a report: its rendered content, stripped to structure', () => {
    const html = buildNotesClipboardHtml(note, {
      templateName: 'Status Report',
      contentHtml:
        '<dl class="grid" style="background:var(--x)"><dt style="color:red">client</dt><dd>Acme</dd></dl>' +
        '<h2 class="x">Outcome</h2><p>See <a href="https://x.test/a" target="_blank" onclick="evil()">doc</a>' +
        ' and <a href="javascript:alert(1)">bad</a></p><div><span data-x="1">kept text</span></div>' +
        '<script>evil()</script><img src="x"><table><tr><td>1</td></tr></table>',
    });
    expect(html).toContain('<h2>Status Report</h2>');
    expect(html).toContain('<dl><dt>client</dt><dd>Acme</dd></dl>');
    expect(html).toContain('<h2>Outcome</h2>');
    expect(html).toContain('<a href="https://x.test/a">doc</a>');
    expect(html).toContain('<a>bad</a>');
    expect(html).toContain('kept text');
    expect(html).toContain('<table>');
    expect(html).not.toMatch(/style=|class=|onclick|target=|data-x|<script|<img|<div|<span|javascript:/);
    expect(html).not.toContain('Ship v2 in July');
  });

  test('a report keeps list numbering, task state and separate list values', () => {
    const contentHtml = renderToStaticMarkup(
      createElement('div', null,
        createElement(ReportProperties, { properties: [['tags', ['alpha', 'beta']]] }),
        createElement(NoteMarkdown, null, '3. third\n4. fourth\n\ntext\n\n- [x] done\n- [ ] open'),
      ),
    );
    const html = buildNotesClipboardHtml(note, { templateName: 'R', contentHtml });
    expect(html).toContain('<dd>alpha, beta</dd>');
    expect(html).toContain('<ol start="3">');
    expect(html).toContain('<li>☑ done</li>');
    expect(html).toContain('<li>☐ open</li>');
  });

  test('links end where the URL does', () => {
    const link = (summary: string) => buildNotesClipboardHtml({ ...note, summary }, null);
    expect(link('(see https://x.test/Foo_(bar)).')).toContain('>https://x.test/Foo_(bar)</a>).');
    expect(link('at http://x now')).toContain('<a href="http://x">http://x</a> now');
  });
});
