import { describe, expect, test } from 'vitest';
import { isLowMemoryMac, memoryLabelGb } from './systemMemory';

describe('isLowMemoryMac', () => {
  test.each([
    [8, true],
    [7.9, true],
    [11.9, true],
    [12, false],
    [16, false],
    [null, false],
    [undefined, false],
    [0, false],
  ])('a Mac with %s GiB -> %s', (gb, low) => {
    expect(isLowMemoryMac(true, gb as number | null | undefined)).toBe(low);
  });

  test('only on a Mac', () => {
    expect(isLowMemoryMac(false, 8)).toBe(false);
  });
});

test('memoryLabelGb rounds to the size a Mac is sold with', () => {
  expect(memoryLabelGb(7.99)).toBe(8);
  expect(memoryLabelGb(16)).toBe(16);
});
