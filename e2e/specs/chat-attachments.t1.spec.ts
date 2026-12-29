import { test, expect } from '../fixtures/electron';

/**
 * T1 — documents attached to a chat, Claude-style. The native picker is a
 * dialog, so the mock stands in for the user's choice (STENOAI_E2E_ATTACHMENT
 * in app/e2e-mock-ipc.js): "+" → Upload from computer → a card above the
 * input → sent inside the user's bubble → the question carries the document
 * id → the trace counts it → a follow-up still carries it → the preview shows
 * the extracted text → the card survives a reload. Removing a pending card
 * deletes its stored text.
 */

type Call = string | { channel: string; args: [string, { attachments?: Array<{ id: string; name: string }> }] };
const chatRequests = (calls: Call[]) =>
  calls.filter((c): c is Exclude<Call, string> => typeof c === 'object' && c.channel === 'chat-context-stream').map((c) => c.args[1]);
const recordedCalls = (app: { evaluate: <R>(fn: () => R) => Promise<R> }) =>
  app.evaluate(() => (globalThis as unknown as { __mockIpcCalls: Call[] }).__mockIpcCalls);
const storedAttachmentIds = (app: { evaluate: <R>(fn: () => R) => Promise<R> }) =>
  app.evaluate(() => Array.from((globalThis as unknown as { __mockAttachments: Map<string, string> }).__mockAttachments.keys()));

test('attach a PDF from the "+" menu, chat over it, keep it for follow-ups, preview it, survive a reload', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_ATTACHMENT: 'roadmap.pdf', STENOAI_E2E_CHAT_REPLY: 'The roadmap ships attachments in Q3.' },
  });
  await page.evaluate(() => { window.location.hash = '#/chat'; });
  const input = page.getByRole('textbox', { name: 'Ask about your notes' });
  await expect(input).toBeVisible();

  // "+" → Upload from computer → a card above the input, with type and size.
  await page.getByRole('button', { name: 'Attach' }).click();
  await page.getByRole('button', { name: 'Upload from computer' }).click();
  const pending = page.getByTestId('chat-attachments-pending');
  await expect(pending.getByTestId('chat-attachment-card')).toHaveCount(1);
  await expect(pending.getByTestId('chat-attachment-card')).toContainText('roadmap.pdf');
  await expect(pending.getByTestId('chat-attachment-card')).toContainText(/PDF · \d+ characters/);
  // Local provider: nothing leaves the machine, so no privacy hint.
  await expect(page.getByTestId('chat-attachment-privacy')).toHaveCount(0);

  // Send: the card moves into the user's bubble and the question carries the id.
  await input.fill('What does the roadmap say?');
  await input.press('Enter');
  await expect(page).toHaveURL(/#\/chat\/s-/);
  await expect(page.getByText('The roadmap ships attachments in Q3.')).toBeVisible();
  const bubbleCard = page.locator('.chat-bubble').getByTestId('chat-attachment-card');
  await expect(bubbleCard).toHaveCount(1);
  await expect(bubbleCard).toContainText('roadmap.pdf');
  await expect(page.getByTestId('chat-attachments-pending')).toHaveCount(0);
  await expect(page.getByTestId('chat-tool-step').filter({ hasText: 'Read 1 document · 3 notes' })).toBeVisible();
  let requests = chatRequests(await recordedCalls(app));
  expect(requests).toHaveLength(1);
  expect(requests[0].attachments).toEqual([{ id: 'att-e2e-1', name: 'roadmap.pdf' }]);

  // A follow-up with nothing new attached still asks over the document.
  const followUp = page.getByPlaceholder('Ask anything  /');
  await followUp.fill('And after that?');
  await followUp.press('Enter');
  await expect(page.getByText('The roadmap ships attachments in Q3.')).toHaveCount(2);
  requests = chatRequests(await recordedCalls(app));
  expect(requests).toHaveLength(2);
  expect(requests[1].attachments).toEqual([{ id: 'att-e2e-1', name: 'roadmap.pdf' }]);
  // Only the message that carried the file shows its card.
  await expect(page.locator('.chat-bubble').getByTestId('chat-attachment-card')).toHaveCount(1);

  // The card opens the extracted text: what the model reads.
  await bubbleCard.getByRole('button', { name: 'Open roadmap.pdf' }).click();
  const preview = page.getByTestId('chat-attachment-preview');
  await expect(preview).toBeVisible();
  await expect(preview.getByTestId('chat-attachment-preview-text')).toContainText('Extracted text of roadmap.pdf');
  // The footer's Close (the dialog's corner X is also named Close).
  await preview.getByRole('button', { name: 'Close' }).first().click();
  await expect(preview).toHaveCount(0);

  // Persisted with the message: still there after a reload.
  const conversation = await page.evaluate(() => window.location.hash);
  await page.reload();
  await page.evaluate((h) => { window.location.hash = h; }, conversation);
  await expect(page.locator('.chat-bubble').getByTestId('chat-attachment-card')).toContainText('roadmap.pdf');
  const saved = await page.evaluate(() => window.stenoai.chat.load());
  const session = saved.success ? saved.data?.sessions.find((s) => s.name === 'What does the roadmap say?') : undefined;
  expect(session?.messages[0]?.attachments).toEqual([
    { id: 'att-e2e-1', name: 'roadmap.pdf', kind: 'pdf', chars: expect.any(Number), truncated: false },
  ]);
});

test('removing a pending card deletes its stored text; a trimmed file says so', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_ATTACHMENT: 'minutes.docx', STENOAI_E2E_ATTACHMENT_TRIMMED: '1' },
  });
  await page.evaluate(() => { window.location.hash = '#/chat'; });
  await page.getByRole('button', { name: 'Attach' }).click();
  await page.getByRole('button', { name: 'Upload from computer' }).click();
  const card = page.getByTestId('chat-attachments-pending').getByTestId('chat-attachment-card');
  await expect(card).toContainText('Word · ');
  await expect(card).toContainText('trimmed');
  expect(await storedAttachmentIds(app)).toEqual(['att-e2e-1']);

  await card.getByRole('button', { name: 'Remove minutes.docx' }).click();
  await expect(page.getByTestId('chat-attachment-card')).toHaveCount(0);
  await expect.poll(() => storedAttachmentIds(app)).toEqual([]);
});

test('with a cloud provider, one privacy line says where the attached text goes', async ({ launchApp }) => {
  const { page } = await launchApp({ mockIpc: true, env: { STENOAI_E2E_ATTACHMENT: 'brief.md' } });
  await page.evaluate(() => { window.location.hash = '#/settings'; });
  // A cloud provider is ready once its key is set; the composer stays off otherwise.
  await page.evaluate(() => window.stenoai.ai.setCloudApiKey('sk-test', { provider: 'openai', url: '' }));
  await page.evaluate(() => window.stenoai.ai.setProvider('cloud'));
  await page.evaluate(() => { window.location.hash = '#/chat'; });
  await page.getByRole('button', { name: 'Attach' }).click();
  await page.getByRole('button', { name: 'Upload from computer' }).click();
  await page.getByRole('button', { name: 'Attach' }).click();
  await page.getByRole('button', { name: 'Upload from computer' }).click();
  await expect(page.getByTestId('chat-attachment-card')).toHaveCount(2);
  const hint = page.getByTestId('chat-attachment-privacy');
  await expect(hint).toHaveCount(1);
  await expect(hint).toHaveText('Attached text is sent to OpenAI with your question.');
});
