import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (file: string) => readFileSync(resolve(__dirname, file), 'utf8');

/**
 * The reduced-motion reset flattens every transition with !important. The
 * undo-delete countdown is a progress indicator, not decorative motion, so it
 * has to keep its real duration or it reads as empty while Undo still works.
 */
describe('undo-delete countdown under reduced motion', () => {
  it('keeps the remaining-time duration', () => {
    const reduced = read('globals.css').match(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\*,[\s\S]*?\n\}/,
    )?.[0];
    expect(reduced).toMatch(
      /\.undo-countdown\s*\{\s*transition-duration:\s*var\(--undo-countdown-ms\)\s*!important;/,
    );
    const toast = read('components/UndoDeleteToast.tsx');
    expect(toast).toContain('className="undo-countdown"');
    expect(toast).toContain("'--undo-countdown-ms'");
  });
});

/**
 * In light mode --surface-sunken (the search field) equals --surface-hover, so
 * a control inside the field needs --surface-active to show its hover.
 */
describe('home search clear button', () => {
  it('has a hover background that differs from the field', () => {
    const button = read('routes/Home.tsx').match(
      /aria-label=\{t\('home\.search\.clear'\)\}\s*className="([^"]*)"/,
    )?.[1];
    expect(button).toContain('hover:bg-[color:var(--surface-active)]');
  });
});
