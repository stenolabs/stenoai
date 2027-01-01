import { test, expect } from '../fixtures/electron';

/**
 * T1 — times cited in an answer about a note. A time the transcript has opens
 * it at that turn; any other time stays plain text. The transcript is far
 * longer than its panel, so the turn only shows if the panel scrolled to it.
 */
test('a cited time opens the transcript at that turn', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: {
      STENOAI_E2E_SEED_MEETING: '1',
      STENOAI_E2E_SEED_DIARISED_EXPORT: 'long',
      STENOAI_E2E_CHAT_REPLY: 'They agreed [40:10] and confirmed it [49:50]. Not in the transcript [40:11].',
    },
  });
  await page.evaluate(() => {
    window.location.hash = `#/meetings/${encodeURIComponent('epsilon_summary.json')}`;
  });
  const composer = page.locator('[data-ask-bar]');
  await composer.getByRole('textbox').fill('What did they agree?');
  await composer.getByRole('button', { name: 'Send', exact: true }).click();

  const citations = page.getByTestId('chat-citation');
  await expect(citations).toHaveText(['40:10', '49:50']);
  await expect(composer.getByText('[40:11]')).toBeVisible();

  const transcript = page.locator('[data-transcript-bar]');
  const cited = transcript.locator('[aria-current="true"]');
  await citations.first().click();
  await expect(cited).toHaveText('Turn number 241.');
  await expect(cited).toBeInViewport();

  // Back to the chat. With the transcript opened over it by hand, a citation
  // reached by keyboard clears the search that would hide its turn.
  const search = transcript.getByPlaceholder('Search transcript');
  const toggle = page.getByTestId('transcript-toggle');
  await composer.getByRole('textbox').click();
  await expect(transcript).toHaveCount(0);
  await toggle.click();
  await expect(transcript.getByText('Turn number 0.', { exact: true })).toBeInViewport();
  await expect(cited).toHaveCount(0);
  await search.fill('number 3');
  await citations.last().press('Enter');
  await expect(search).toHaveValue('');
  await expect(cited).toHaveText('Turn number 299.');
  await expect(cited).toBeInViewport();
  await expect(transcript.getByRole('region', { name: 'Transcript' })).toBeFocused();
});

test('an answer given while recording has no links in the saved note', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_SEED_MEETING: '1', STENOAI_E2E_SEED_DIARISED_EXPORT: 'long' },
  });
  const answer = (tool: string) => ({
    role: 'assistant' as const, content: `From ${tool} [40:10].`, ts: 1, context: '__meeting__',
    steps: [{ id: 'context', source: 'context' as const, connection: '', tool, title: null }],
  });
  await page.evaluate((messages) => window.stenoai.chat.save({ sessions: [{
    id: 's', name: 'Saved chat', summaryFile: 'epsilon_summary.json', messages, createdAt: 1, updatedAt: 1,
  }] }), [answer('live'), answer('meeting')]);
  await page.reload();
  await page.evaluate(() => { window.location.hash = '#/meetings/epsilon_summary.json'; });
  const composer = page.locator('[data-ask-bar]');
  await composer.getByRole('textbox').click();
  const links = (text: string) => composer.locator('.chat-markdown', { hasText: text }).getByTestId('chat-citation');
  await expect(links('From meeting')).toHaveCount(1);
  await expect(composer.getByText('From live [40:10].')).toBeVisible();
  await expect(links('From live')).toHaveCount(0);
});
