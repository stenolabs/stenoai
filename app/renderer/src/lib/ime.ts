import type * as React from 'react';

/**
 * True for a key that belongs to an IME composition (Japanese, Chinese,
 * Korean input): its Enter confirms the composed text and must not also send
 * or pick anything. Safari-style engines report such keys as keyCode 229.
 */
export function isComposingKey(e: React.KeyboardEvent): boolean {
  return e.nativeEvent.isComposing || e.keyCode === 229;
}
