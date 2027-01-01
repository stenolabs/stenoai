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

  // Back to the chat, then a second citation after a search in the transcript.
  await transcript.getByPlaceholder('Search transcript').fill('number 3');
  await expect(cited).toHaveCount(0);
  await composer.getByRole('textbox').click();
  await expect(transcript).toHaveCount(0);
  await citations.last().click();
  await expect(cited).toHaveText('Turn number 299.');
  await expect(cited).toBeInViewport();

  // Opened by hand, the transcript starts at the top with nothing marked.
  await page.getByTestId('transcript-toggle').click();
  await page.getByTestId('transcript-toggle').click();
  await expect(transcript.getByText('Turn number 0.', { exact: true })).toBeInViewport();
  await expect(cited).toHaveCount(0);
});
