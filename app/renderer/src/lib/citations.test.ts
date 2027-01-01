import { describe, expect, test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { turnIndexBySecond } from '@/lib/citations';
import { renderMarkdown } from '@/lib/markdown';
import { parseTranscript } from '@/lib/transcriptSegments';

const turns = (text: string) => [...turnIndexBySecond(parseTranscript(text, true))];

describe('turnIndexBySecond', () => {
  test('maps each turn, with hours', () => {
    expect(turns('[00:05] [You] a\n\n[1:00:05] [Others] b')).toEqual([[5, 0], [3605, 1]]);
  });

  test('a time a resumed recording repeats names no passage', () => {
    expect(turns('[00:05] [You] a\n\n[00:09] [You] b\n\n[00:05] [Others] c')).toEqual([[9, 1]]);
    // The first recording can end at the very second the next one starts with.
    expect(turns('[00:05] [You] a\n\n--- Resumed 10:30 ---\n\n[00:05] [Others] b')).toEqual([]);
  });

  test('a transcript without times has none', () => {
    expect(turns('[You] a\n\n[Others] b')).toEqual([]);
  });
});

describe('citations in chat answers', () => {
  const render = (text: string, known = [5, 754, 3723]) =>
    renderToStaticMarkup(renderMarkdown(text, { has: (s) => known.includes(s), open: () => {} }));
  const links = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

  test('links known times, alone and in lists, and keeps the text around them', () => {
    const html = render('Ship **Friday [12:34]**. Budget [0:05, 1:02:03].');
    expect(links(html)).toEqual(['12:34', '0:05', '1:02:03']);
    expect(html.replace(/<[^>]+>/g, '')).toBe('Ship Friday [12:34]. Budget [0:05, 1:02:03].');
  });

  test('a time the transcript does not have stays plain text', () => {
    const html = render('Ship Friday [59:59].');
    expect(links(html)).toEqual([]);
    expect(html).toContain('Ship Friday [59:59].');
  });

  test('leaves code, links and unbracketed times alone', () => {
    expect(links(render('`[12:34]` [12:34](https://example.com) at 12:34\n\n```\n[12:34]\n```'))).toEqual([]);
  });

  test('without a transcript to open, nothing is linked', () => {
    expect(links(renderToStaticMarkup(renderMarkdown('Ship [12:34].')))).toEqual([]);
  });
});
