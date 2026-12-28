import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The chat composer (.glass-input-wrapper) fades its inline opacity when it
 * becomes ready, so its transition list has to keep opacity.
 */
describe('.glass-input-wrapper transition', () => {
  it('includes opacity', () => {
    const css = readFileSync(resolve(__dirname, 'globals.css'), 'utf8');
    // The base rule only: its selector starts the line, so a .dark or
    // descendant variant does not match.
    const block = css.match(/^\s*\.glass-input-wrapper\s*\{([^}]*)\}/m);
    expect(block).not.toBeNull();
    const transition = block![1].match(/transition:\s*([^;]*);/);
    expect(transition?.[1]).toMatch(/(^|,\s*)opacity\s/);
  });
});
