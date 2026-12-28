const { test } = require('node:test');
const assert = require('node:assert');
const { callbackErrorHtml, safeAuthorizeUrl } = require('./sso-callback');

test('callback error is escaped for the page', () => {
  assert.strictEqual(
    callbackErrorHtml('<img src=x onerror="alert(1)">&\''),
    '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;&#39;',
  );
});

test('callback error is cut to 80 characters before escaping', () => {
  assert.strictEqual(callbackErrorHtml('a'.repeat(200)), 'a'.repeat(80));
  assert.strictEqual(callbackErrorHtml(undefined), 'undefined');
});

test('only a plain https authorize URL is opened', () => {
  assert.strictEqual(
    safeAuthorizeUrl('https://accounts.example.com/o/oauth2/auth?x=1'),
    'https://accounts.example.com/o/oauth2/auth?x=1',
  );
  for (const bad of [
    'http://accounts.example.com/auth',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'steno://evil',
    'https://user:pass@evil.example.com/',
    'https://user@evil.example.com/',
    'not a url',
    undefined,
    null,
  ]) {
    assert.strictEqual(safeAuthorizeUrl(bad), null, String(bad));
  }
});
