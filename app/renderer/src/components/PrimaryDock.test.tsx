import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

/**
 * The status announcer stays mounted while nothing is recording: a live region
 * that appears together with its text is often not announced.
 */

vi.mock('@/hooks/useRecording', () => ({
  useRecording: () => ({ status: 'idle', isLoading: false }),
}));
vi.mock('@/hooks/useModels', () => ({ useLiveTranscriptAvailable: () => false }));
vi.mock('@/components/AskBar', () => ({ AskBar: () => null, TranscriptToggle: () => null }));
vi.mock('@/components/LiveTranscriptBar', () => ({ LiveTranscriptBar: () => null }));

import { PrimaryDock } from './PrimaryDock';

describe('PrimaryDock', () => {
  it('keeps an empty status region mounted while idle', () => {
    render(<PrimaryDock showAskBar={false} />);
    expect(screen.getByRole('status').textContent).toBe('');
  });
});
