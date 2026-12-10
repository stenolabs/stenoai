import { describe, test, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { coverSvgMarkup, LIGHT_COVER_TONES } from './coverSvg';

describe('coverSvgMarkup', () => {
  test('is deterministic for a seed, and differs across seeds', () => {
    const opts = { category: 'briefings' as const, tone: 'ink' as const, width: 720, height: 150 };
    const a = coverSvgMarkup({ ...opts, seedId: 'note-a' });
    expect(coverSvgMarkup({ ...opts, seedId: 'note-a' })).toBe(a);
    expect(coverSvgMarkup({ ...opts, seedId: 'note-b' })).not.toBe(a);
    expect(a.startsWith('<svg')).toBe(true);
    // Self-contained: no ids to collide, no filters, no external references.
    expect(a).not.toMatch(/\sid=|<filter|href=/);
  });

  test('inlines the tone colours', () => {
    const svg = coverSvgMarkup({ seedId: 'x', category: 'planning', tone: 'sage', width: 200, height: 100 });
    expect(svg).toContain(`fill="${LIGHT_COVER_TONES.sage.bg}"`);
    expect(svg).toContain(`color:${LIGHT_COVER_TONES.sage.fg}`);
  });

  test('mirrors the light --cover-* tokens in globals.css', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../globals.css'), 'utf8');
    const light = css.slice(0, css.indexOf('.dark'));
    for (const [tone, { bg, fg }] of Object.entries(LIGHT_COVER_TONES)) {
      expect(light).toContain(`--cover-${tone}-bg: ${bg};`);
      expect(light).toContain(`--cover-${tone}-fg: ${fg};`);
    }
  });
});
