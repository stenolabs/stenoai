'use strict';

// The policy for the offscreen PDF render window in main.js. That window
// loads renderer-supplied HTML as a data: URL, and response-header hooks such
// as webRequest.onHeadersReceived never fire for data: URLs, so the policy has
// to travel inside the document itself.
const PDF_RENDER_CSP =
  "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'";

const META = `<meta http-equiv="Content-Security-Policy" content="${PDF_RENDER_CSP}">`;

// Put the policy in front of everything the document says: right after its
// doctype when it has one, since other content before the doctype would drop
// the page into quirks mode and change the layout. Comments may precede the
// doctype, but only ones without a '<', so no markup (a script after an
// early comment close such as '--!>') can sit in front of the policy. A
// policy the document sets itself still applies too; browsers enforce the
// intersection.
function withPdfRenderCsp(html) {
  const text = typeof html === 'string' ? html : '';
  const doctype = /^(?:\s|<!--[^<]*?-->)*<!doctype[^>]*>/i.exec(text);
  if (!doctype) return META + text;
  const end = doctype[0].length;
  return text.slice(0, end) + META + text.slice(end);
}

module.exports = { PDF_RENDER_CSP, withPdfRenderCsp };
