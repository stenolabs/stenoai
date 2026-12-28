import { describe, test, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { ActionCard } from '@/lib/ipc';

/**
 * An action card shows two or three fields inline, but Approve sends every
 * field of the form. The others used to go out unseen; they are now listed,
 * editable, under a collapsed "More fields".
 */

vi.mock('@/lib/ipc', () => ({ ipc: () => ({ shell: { openExternal: vi.fn() } }) }));

const { ActionCardView } = await import('./ActionCardView');

const card: ActionCard = {
  id: 'c1',
  connectionId: 'k1',
  connectionName: 'Tracker',
  connectionAvailable: true,
  origin: 'https://tracker.example',
  locality: null,
  connectionKind: 'custom',
  tool: 'create_issue',
  toolTitle: 'Create issue',
  toolDescription: null,
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Title' },
      body: { type: 'string', description: 'Body' },
      assignee: { type: 'string', description: 'Assignee' },
      labels: { type: 'string', description: 'Labels' },
      priority: { type: 'string', description: 'Priority' },
    },
    required: ['title'],
  },
  arguments: { title: 'Ship it', body: 'Friday', assignee: 'alex', labels: 'release', priority: 'high' },
  reason: 'From the action items',
  validationErrors: [],
  status: 'proposed',
  createdAt: 0,
} as unknown as ActionCard;

describe('ActionCardView more fields', () => {
  test('the fields not shown inline are under a collapsed More fields', () => {
    render(<ActionCardView card={card} onApprove={vi.fn()} onDismiss={vi.fn()} approving={false} />);
    const more = screen.getByTestId('action-more-fields') as HTMLDetailsElement;
    expect(more.open).toBe(false);
    const inMore = Array.from(more.querySelectorAll('label')).map((l) => l.textContent);
    const all = Array.from(document.querySelectorAll('label')).map((l) => l.textContent);
    expect(inMore.length).toBeGreaterThan(0);
    expect(all.length).toBe(5);
    expect(more.querySelector('summary')?.textContent).toBe(`More fields (${inMore.length})`);
  });

  test('a field changed under More fields is what Approve sends', async () => {
    const onApprove = vi.fn(async () => undefined);
    render(<ActionCardView card={card} onApprove={onApprove} onDismiss={vi.fn()} approving={false} />);
    const more = screen.getByTestId('action-more-fields');
    const label = more.querySelector('label')!;
    const input = document.getElementById(label.htmlFor) as HTMLInputElement;
    const key = Object.entries(card.arguments).find(([, v]) => v === input.value)![0];
    fireEvent.change(input, { target: { value: 'changed' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Approve' })); });
    expect(onApprove).toHaveBeenCalledWith(expect.objectContaining({ [key]: 'changed' }), undefined);
  });
});
