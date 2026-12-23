'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { PDF_RENDER_CSP, withPdfRenderCsp } = require('./pdf-render-csp');

const META = `<meta http-equiv="Content-Security-Policy" content="${PDF_RENDER_CSP}">`;

test('policy allows only inline styles and data: images and fonts', () => {
  assert.strictEqual(
    PDF_RENDER_CSP,
    "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'",
  );
});

test('policy goes right after the doctype so standards mode is kept', () => {
  const html = '<!doctype html>\n<html><head><title>x</title></head><body><script>1</script></body></html>';
  const out = withPdfRenderCsp(html);
  assert.ok(out.startsWith(`<!doctype html>${META}`), out);
  assert.ok(out.indexOf(META) < out.indexOf('<script>'));
  assert.strictEqual(out.replace(META, ''), html);
});

test('policy is prepended when the document has no doctype', () => {
  const html = '<script>alert(1)</script><p>x</p>';
  assert.strictEqual(withPdfRenderCsp(html), META + html);
});

test('doctype match is case-insensitive and tolerates leading whitespace', () => {
  const html = '  <!DOCTYPE html><p>x</p>';
  assert.strictEqual(withPdfRenderCsp(html), `  <!DOCTYPE html>${META}<p>x</p>`);
});

test('non-string input becomes an empty policy-only document', () => {
  assert.strictEqual(withPdfRenderCsp(undefined), META);
});

test('comments before the doctype stay in front of the policy', () => {
  const html = '<!-- generated -->\n<!doctype html><p>x</p>';
  assert.strictEqual(withPdfRenderCsp(html), `<!-- generated -->\n<!doctype html>${META}<p>x</p>`);
});

test('markup hidden behind an early comment close is not skipped', () => {
  const html = '<!-- a --!><script>x()</script><!-- -->\n<!doctype html><p>x</p>';
  assert.strictEqual(withPdfRenderCsp(html), META + html);
});

test('text that would open the body before the doctype gets the policy in front', () => {
  // HTML closes a comment early at '--!>' or '<!-->', and treats a
  // no-break space as text. Either puts what follows in <body>, where a CSP
  // meta tag is ignored, so the policy has to come first instead.
  for (const html of [
    '<!-- --!>x--><!doctype html><script>1</script>',
    '<!-->x--><!doctype html><script>1</script>',
    '\u00a0<!doctype html><script>1</script>',
    '\u000b<!doctype html><script>1</script>',
  ]) {
    assert.strictEqual(withPdfRenderCsp(html), META + html, JSON.stringify(html));
  }
});

test('a leading byte order mark still counts as before the doctype', () => {
  const html = '\uFEFF<!doctype html><p>x</p>';
  assert.strictEqual(withPdfRenderCsp(html), `\uFEFF<!doctype html>${META}<p>x</p>`);
});
