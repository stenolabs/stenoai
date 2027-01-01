import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ConfirmDialog } from './confirm-dialog';

describe('ConfirmDialog', () => {
  it('shows every close control as disabled while a mutation is pending', () => {
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="Delete person"
        description="This cannot be undone."
        onConfirm={vi.fn()}
        isPending
      />,
    );

    expect(screen.getByRole('button', { name: 'Close' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Working...' }).hasAttribute('disabled')).toBe(true);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('returns focus to the control that opened it, which is no Dialog trigger', async () => {
    function Opener() {
      const [open, setOpen] = React.useState(false);
      const ref = React.useRef<HTMLElement | null>(null);
      return (
        <>
          <button
            type="button"
            onClick={(e) => {
              ref.current = e.currentTarget;
              setOpen(true);
            }}
          >
            Open
          </button>
          <ConfirmDialog open={open} onOpenChange={setOpen} title="Re-transcribe" onConfirm={vi.fn()} returnFocusRef={ref} />
        </>
      );
    }
    render(<Opener />);
    const opener = screen.getByRole('button', { name: 'Open' });
    opener.focus();
    fireEvent.click(opener);
    await screen.findByRole('dialog');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });
});
