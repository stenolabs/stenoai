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
    const block = css.match(/\.glass-input-wrapper\s*\{([^}]*)\}/);
    expect(block).not.toBeNull();
    const transition = block![1].match(/transition:\s*([^;]*);/);
    expect(transition?.[1]).toMatch(/(^|,\s*)opacity\s/);
  });
});
