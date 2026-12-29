import { test, expect } from '../fixtures/electron';
import type { Locator } from '@playwright/test';

/**
 * T1 - Enter that confirms an IME composition (Japanese, Chinese, Korean
 * input) only commits the text; it does not send the half-typed question.
 * Covers the chat home composer and the follow-up composer of a conversation.
 * Playwright cannot drive a real IME, so the test dispatches the keydown an
 * IME sends: Enter with isComposing set, or keyCode 229 in Safari-style engines.
 */
// Chromium marks the key with isComposing; Safari-style engines leave that
// false on the confirming Enter and report keyCode 229 instead.
async function composingEnter(input: Locator, style: 'isComposing' | 'keyCode229' = 'isComposing') {
  await input.evaluate((el, s) => {
    el.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: s === 'keyCode229' ? 229 : 13,
      isComposing: s === 'isComposing', bubbles: true, cancelable: true,
    }));
  }, style);
}

test('Enter during IME composition does not send a chat question', async ({ launchApp }) => {
  const { page } = await launchApp({ mockIpc: true, env: { STENOAI_E2E_CHAT_REPLY: 'First answer.' } });
  await page.evaluate(() => { window.location.hash = '#/chat'; });
  const input = page.getByRole('textbox', { name: 'Ask about your notes' });

  await input.fill('会議のまとめ');
  await composingEnter(input);
  await composingEnter(input, 'keyCode229');
  await expect(input).toHaveValue('会議のまとめ');
  await expect(page).toHaveURL(/#\/chat$/);

  // A plain Enter still sends.
  await input.press('Enter');
  await expect(page.getByText('First answer.')).toBeVisible();

  // The follow-up composer of the conversation behaves the same.
  const followUp = page.getByRole('textbox').last();
  await followUp.fill('次の質問');
  await composingEnter(followUp);
  await expect(followUp).toHaveValue('次の質問');
  await expect(page.getByText('次の質問')).toHaveCount(0);
});
