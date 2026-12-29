import { test, expect } from '../fixtures/electron';
import { openShareMenu } from '../fixtures/share-menu';
import type { Page } from '@playwright/test';

/**
 * T1 - renderer-only, mock IPC. The Share menu's "Send to" group and copies:
 * Copy for Slack and the two-format Copy notes (every platform; what Windows
 * gets instead of a share sheet), the macOS sheet's "Share PDF…" entry, and the connected-app entries,
 * which must appear only for connections that exist.
 *
 * Seams (see app/e2e-mock-ipc.js): STENOAI_E2E_SEED_MEETING seeds "Epsilon
 * Planning"; STENOAI_E2E_SEED_ACTIONS=notion adds a Notion connection; the
 * actions-propose-share mock records each call on global.__actionsProposedShare.
 */

const SUMMARY_FILE = 'epsilon_summary.json';

async function installClipboardRecorder(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __clipboardWrites: string[] };
    w.__clipboardWrites = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: (text: string) => {
          w.__clipboardWrites.push(text);
          return Promise.resolve();
        },
      },
    });
  });
}

const clipboardWrites = (page: Page) =>
  page.evaluate(() => (window as unknown as { __clipboardWrites: string[] }).__clipboardWrites);

async function openDetail(page: Page) {
  await page.evaluate((f) => {
    window.location.hash = `#/meetings/${encodeURIComponent(f)}`;
  }, SUMMARY_FILE);
  await expect(page.getByRole('button', { name: 'Share', exact: true })).toBeVisible();
}

test('Copy for Slack puts Slack mrkdwn on the clipboard and says where to paste it', async ({
  launchApp,
}) => {
  const { page } = await launchApp({ mockIpc: true, env: { STENOAI_E2E_SEED_MEETING: '1' } });
  await openDetail(page);
  await installClipboardRecorder(page);

  const menu = await openShareMenu(page);
  await menu.getByRole('button', { name: 'Copy for Slack' }).click();
  await expect(menu.getByRole('button', { name: 'Copied — paste into Slack' })).toBeVisible();
  await expect(menu).toBeHidden({ timeout: 5_000 });

  const [text] = await clipboardWrites(page);
  // Bold title in mrkdwn (single asterisks), then the summary as a paragraph.
  expect(text.startsWith('*Epsilon Planning*\n')).toBe(true);
  expect(text).toContain('\n\nThe team agreed to ship on Friday; Bob owns the release notes.');
  expect(text).toContain('*Participants* Alice, Bob');
  // Not Markdown: no "#" headings or "**" bold.
  expect(text).not.toMatch(/^#|\*\*/m);
});

test('Copy notes writes HTML for email and docs and Markdown for editors, in one copy', async ({
  launchApp,
}) => {
  const { page } = await launchApp({ mockIpc: true, env: { STENOAI_E2E_SEED_MEETING: '1' } });
  await openDetail(page);
  // A recorder for the rich clipboard API: one write, every format it carried.
  await page.evaluate(() => {
    const w = window as unknown as { __clipboardItems: Record<string, string>[] };
    w.__clipboardItems = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () => Promise.reject(new Error('expected the rich write')),
        write: async (items: ClipboardItem[]) => {
          for (const item of items) {
            const formats: Record<string, string> = {};
            for (const type of item.types) formats[type] = await (await item.getType(type)).text();
            w.__clipboardItems.push(formats);
          }
        },
      },
    });
  });

  const menu = await openShareMenu(page);
  await expect(menu.getByRole('button', { name: 'Copy for email' })).toHaveCount(0);
  await menu.getByRole('button', { name: 'Copy notes' }).click();
  await expect(menu.getByRole('button', { name: 'Copied: paste into email or a doc' })).toBeVisible();

  const items = await page.evaluate(
    () => (window as unknown as { __clipboardItems: Record<string, string>[] }).__clipboardItems,
  );
  expect(items).toHaveLength(1);
  const html = items[0]['text/html'];
  const text = items[0]['text/plain'];
  expect(html).toContain('<h1>Epsilon Planning</h1>');
  expect(html).toContain('<h2>Summary</h2>');
  expect(html).toContain('<p>The team agreed to ship on Friday; Bob owns the release notes.</p>');
  expect(html).not.toMatch(/\sstyle=|\sclass=/);
  expect(text.startsWith('# Epsilon Planning')).toBe(true);
  expect(text).toContain('## Summary');
});

test('without a share sheet (Windows) the copy entries stay and Share PDF is absent', async ({
  launchApp,
}) => {
  const { page } = await launchApp({ mockIpc: true, env: { STENOAI_E2E_SEED_MEETING: '1' } });
  await openDetail(page);

  const menu = await openShareMenu(page);
  await expect(menu.getByText('Send to', { exact: true })).toBeVisible();
  await expect(menu.getByRole('button', { name: /Share PDF/ })).toHaveCount(0);
  await expect(menu.getByRole('button', { name: 'Copy for Slack' })).toBeVisible();
  await expect(menu.getByRole('button', { name: /Save notes as PDF/ })).toBeVisible();
});

test('with a share sheet, Share PDF names Slack, Mail and Messages', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_SEED_MEETING: '1', STENOAI_E2E_SHARE_CAPABLE: '1' },
  });
  await openDetail(page);

  const menu = await openShareMenu(page);
  await expect(menu.getByRole('button', { name: /Share PDF…\s*Slack, Mail, Messages and more/ })).toBeVisible();
});

test('Send to Notion appears only with a Notion connection', async ({ launchApp }) => {
  const { page } = await launchApp({ mockIpc: true, env: { STENOAI_E2E_SEED_MEETING: '1' } });
  await openDetail(page);

  const menu = await openShareMenu(page);
  await expect(menu.getByRole('button', { name: 'Copy for Slack' })).toBeVisible();
  await expect(menu.getByRole('button', { name: /Send to Notion/ })).toHaveCount(0);
});

test('Send to Notion files a page card under the note for approval', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_SEED_MEETING: '1', STENOAI_E2E_SEED_ACTIONS: 'notion' },
  });
  await openDetail(page);

  const menu = await openShareMenu(page);
  await menu.getByRole('button', { name: 'Send to Notion' }).click();

  // Not "Always allow": nothing ran, the card waits under the note.
  await expect(menu.getByRole('button', { name: 'Review it below the note' })).toBeVisible();
  const calls = await app.evaluate(
    () => (global as unknown as { __actionsProposedShare?: unknown[] }).__actionsProposedShare ?? [],
  );
  expect(calls).toHaveLength(1);
  const call = calls[0] as { target: string; arguments: { title: string; content: string } };
  expect(call.target).toBe('notion');
  expect(call.arguments.title).toBe('Epsilon Planning');
  expect(call.arguments.content).toContain('The team agreed to ship on Friday');
  // The page title is the Notion title; the body does not repeat it as a heading.
  expect(call.arguments.content).not.toMatch(/^# /m);

  await page.keyboard.press('Escape');
  const actions = page.getByTestId('suggested-actions');
  // The seed already has one Notion card; the new one sits beside it.
  await expect
    .poll(() =>
      actions
        .getByRole('textbox')
        .evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value))
    )
    .toContain('Epsilon Planning');
});

test('Email draft sends the note through the built-in email action', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, env: { STENOAI_E2E_SEED_MEETING: '1' } });
  await openDetail(page);

  const menu = await openShareMenu(page);
  await menu.getByRole('button', { name: 'Email draft' }).click();
  await expect(menu.getByRole('button', { name: 'Review it below the note' })).toBeVisible();
  const calls = await app.evaluate(
    () => (global as unknown as { __actionsProposedShare?: unknown[] }).__actionsProposedShare ?? [],
  );
  expect(calls).toHaveLength(1);
  const call = calls[0] as { target: string; arguments: { subject: string; body: string } };
  expect(call.target).toBe('email');
  expect(call.arguments.subject).toBe('Epsilon Planning');
  expect(call.arguments.body).toContain('SUMMARY\nThe team agreed to ship on Friday');
});

test('a note titled "TBD" still sends, with the meeting date added to the title', async ({
  launchApp,
}) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_SEED_MEETING: '1', STENOAI_E2E_SEED_MEETING_NAME: 'TBD' },
  });
  await openDetail(page);
  const menu = await openShareMenu(page);
  await menu.getByRole('button', { name: 'Email draft' }).click();
  await expect(menu.getByRole('button', { name: 'Review it below the note' })).toBeVisible();
  const calls = await app.evaluate(
    () => (global as unknown as { __actionsProposedShare?: unknown[] }).__actionsProposedShare ?? [],
  );
  const subject = (calls[0] as { arguments: { subject: string } }).arguments.subject;
  expect(subject.startsWith('TBD — ')).toBe(true);
  expect(subject.length).toBeGreaterThan('TBD — '.length);
});

test('Send to Notion sends the open report, properties and body, like the PDF and email', async ({
  launchApp,
}) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: {
      STENOAI_E2E_SEED_MEETING: '1',
      STENOAI_E2E_SEED_REPORT: 'frontmatter',
      STENOAI_E2E_SEED_ACTIONS: 'notion',
    },
  });
  await openDetail(page);
  await page.getByTestId('note-view-menu-trigger').click();
  await page.getByTestId('note-view-menu').getByRole('button', { name: /^Client Call/ }).click();
  await expect(page.getByText('The Bcc field stayed empty until the signature was recreated.')).toBeVisible();

  const menu = await openShareMenu(page);
  await menu.getByRole('button', { name: 'Send to Notion' }).click();
  await expect(menu.getByRole('button', { name: 'Review it below the note' })).toBeVisible();
  const calls = await app.evaluate(
    () => (global as unknown as { __actionsProposedShare?: unknown[] }).__actionsProposedShare ?? [],
  );
  const content = (calls[0] as { arguments: { content: string } }).arguments.content;
  expect(content).toContain('**client:** Erika Mustermann');
  expect(content).toContain('The Bcc field stayed empty until the signature was recreated.');
  // The frontmatter block itself is not sent as text.
  expect(content).not.toContain('---\ntitle:');
  // The Standard note's summary did not ride along.
  expect(content).not.toContain('The team agreed to ship on Friday');
});

test('a sent report leaves its card under the report, and the menu closes', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: {
      STENOAI_E2E_SEED_MEETING: '1',
      STENOAI_E2E_SEED_REPORT: 'frontmatter',
      STENOAI_E2E_SEED_ACTIONS: 'notion',
    },
  });
  await openDetail(page);
  await page.getByTestId('note-view-menu-trigger').click();
  await page.getByTestId('note-view-menu').getByRole('button', { name: /^Client Call/ }).click();
  // Suggestions belong to the note, so the report shows none.
  await expect(page.getByTestId('suggested-actions')).toHaveCount(0);

  const menu = await openShareMenu(page);
  await expect(menu.getByText('Send “Client Call” to', { exact: true })).toBeVisible();
  const send = menu.getByRole('button', { name: 'Send to Notion' });
  await send.click();
  await expect(menu.getByRole('button', { name: 'Review it below the note' })).toBeDisabled();
  await expect(menu).toBeHidden({ timeout: 5_000 });
  await expect(page.getByTestId('suggested-actions').getByRole('listitem')).toHaveCount(1);
});

test('on an "Always allow" app a failed send is not called sent', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_SEED_MEETING: '1', STENOAI_E2E_SEED_ACTIONS: 'notion' },
  });
  await app.evaluate(() => {
    (global as unknown as { __actionsFailDetail?: string }).__actionsFailDetail = 'workspace is read-only';
  });
  await page.evaluate(async () => {
    const bridge = (window as unknown as {
      stenoai: { actions: { list: () => Promise<{ connections: { id: string; kind: string }[] }>; setAutoApprove: (id: string, value: boolean) => Promise<unknown> } };
    }).stenoai.actions;
    const notion = (await bridge.list()).connections.find((c) => c.kind === 'notion')!;
    await bridge.setAutoApprove(notion.id, true);
  });
  await openDetail(page);
  const menu = await openShareMenu(page);
  await menu.getByRole('button', { name: 'Send to Notion' }).click();
  await expect(page.getByRole('alert').filter({ hasText: "Couldn't send the note: workspace is read-only" })).toBeVisible();
  await expect(menu.getByRole('button', { name: 'Sent to Notion' })).toHaveCount(0);
});

test('when the PDF falls back to text, the note view says so', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: {
      STENOAI_E2E_SEED_MEETING: '1',
      STENOAI_E2E_SHARE_CAPABLE: '1',
      STENOAI_E2E_SHARE_FALLBACK: '1',
    },
  });
  await openDetail(page);
  const menu = await openShareMenu(page);
  await menu.getByRole('button', { name: /Share PDF/ }).click();
  await expect(page.getByRole('status').filter({ hasText: "Couldn't make the PDF, shared as text" })).toBeVisible();
});
