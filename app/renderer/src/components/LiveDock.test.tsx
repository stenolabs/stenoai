import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RecordingStatusAnnouncer } from './LiveDock';

/** The status region speaks on a change of status, and at no other time. */

const region = () => screen.getByRole('status');

describe('RecordingStatusAnnouncer', () => {
  it('announces each transition and clears once the recording ends', () => {
    const { rerender } = render(<RecordingStatusAnnouncer status="idle" isLoading={false} />);
    const node = region();
    expect(node.textContent).toBe('');
    const to = (status: 'idle' | 'recording' | 'paused' | 'processing') => {
      rerender(<RecordingStatusAnnouncer status={status} isLoading={false} />);
      expect(region()).toBe(node);
      return node.textContent;
    };
    expect(to('recording')).toBe('Recording');
    expect(to('paused')).toBe('Paused');
    expect(to('recording')).toBe('Recording');
    expect(to('processing')).toBe('');
    expect(to('idle')).toBe('');
  });

  it('stays silent when mounted into a running recording', () => {
    const first = render(<RecordingStatusAnnouncer status="recording" isLoading={false} />);
    expect(region().textContent).toBe('');
    first.unmount();
    render(<RecordingStatusAnnouncer status="recording" isLoading={false} />);
    expect(region().textContent).toBe('');
  });

  it('does not take the loading default for a status to change from', () => {
    const { rerender } = render(<RecordingStatusAnnouncer status="idle" isLoading />);
    rerender(<RecordingStatusAnnouncer status="paused" isLoading={false} />);
    expect(region().textContent).toBe('');
  });
});
