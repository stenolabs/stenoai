import { test, expect } from '../fixtures/electron';
import { realUserDataDir, fileSig } from '../fixtures/real-user-data';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';

/**
 * T2 — a document attached to a chat goes through the REAL backend:
 * `extract-attachment` (pypdf for PDF, the stdlib for .docx/.txt) extracts the
 * text, main stores it at <userData>/chat-attachments/<id>.txt, and the
 * renderer keeps only the record. Model-free: no question is asked.
 */

type Attached = {
  success: boolean;
  error?: string;
  attachments: Array<{ id: string; name: string; kind: string; chars: number; truncated: boolean }>;
  errors: Array<{ name: string; code: string; error: string }>;
};

type StenoWindow = Window & {
  stenoai: {
    chat: {
      load: () => Promise<{ success: boolean }>;
      attachPaths: (paths: string[]) => Promise<Attached>;
      readAttachment: (id: string) => Promise<{ success: boolean; text?: string }>;
      removeAttachment: (id: string) => Promise<{ success: boolean; removed: boolean }>;
      save: (data: unknown) => Promise<{ success: boolean }>;
    };
  };
};

/** A one-page PDF drawing `text` with Helvetica; the xref is computed, so pypdf reads it cleanly. */
function writePdf(file: string, text: string) {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const content = `BT /F1 12 Tf 40 150 Td (${escaped}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) body += `${String(o).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  writeFileSync(file, body, 'latin1');
}

test('a PDF attached through the bridge is extracted on-device and stored as text; removing it deletes the file', async ({
  launchApp,
  userDataDir,
}) => {
  const realDirBefore = fileSig(realUserDataDir());
  const { page } = await launchApp();

  const docs = mkdtempSync(path.join(os.tmpdir(), 'steno-attach-'));
  const pdf = path.join(docs, 'roadmap.pdf');
  writePdf(pdf, 'Q3 roadmap: ship document attachments in chat.');
  const txt = path.join(docs, 'notes.txt');
  writeFileSync(txt, 'Plain notes about the roadmap.\n', 'utf8');
  const png = path.join(docs, 'photo.png');
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const result = await page.evaluate(
    (paths) => (window as unknown as StenoWindow).stenoai.chat.attachPaths(paths),
    [pdf, txt, png],
  );
  expect(result.success).toBe(true);
  expect(result.attachments.map((a) => [a.name, a.kind, a.truncated])).toEqual([
    ['roadmap.pdf', 'pdf', false],
    ['notes.txt', 'text', false],
  ]);
  expect(result.errors).toEqual([
    { name: 'photo.png', code: 'unsupported', error: 'Only these document types can be attached: .pdf, .docx, .txt, .md, .csv.' },
  ]);

  // The extracted text lives under the temp user-data dir, named by id; the
  // original file is not copied there.
  const dir = path.join(userDataDir, 'chat-attachments');
  const [pdfRecord, txtRecord] = result.attachments;
  const pdfText = path.join(dir, `${pdfRecord.id}.txt`);
  expect(existsSync(pdfText)).toBe(true);
  expect(readFileSync(pdfText, 'utf8')).toContain('Q3 roadmap: ship document attachments in chat.');
  expect(pdfRecord.chars).toBe(readFileSync(pdfText, 'utf8').length);
  expect(readFileSync(path.join(dir, `${txtRecord.id}.txt`), 'utf8')).toBe('Plain notes about the roadmap.');
  expect(existsSync(path.join(dir, 'roadmap.pdf'))).toBe(false);

  // The preview reads the same text back through the bridge.
  const preview = await page.evaluate((id) => (window as unknown as StenoWindow).stenoai.chat.readAttachment(id), pdfRecord.id);
  expect(preview.success).toBe(true);
  expect(preview.text).toContain('Q3 roadmap');

  // Removing a pending attachment deletes its text.
  const removed = await page.evaluate((id) => (window as unknown as StenoWindow).stenoai.chat.removeAttachment(id), txtRecord.id);
  expect(removed).toEqual({ success: true, removed: true });
  expect(existsSync(path.join(dir, `${txtRecord.id}.txt`))).toBe(false);

  // The history must have been read before it can be saved: a refused save
  // changes nothing on disk and deletes no attachment.
  expect((await page.evaluate(() => (window as unknown as StenoWindow).stenoai.chat.load())).success).toBe(true);
  // A saved chat that references the PDF keeps it; saving without it (the chat
  // was deleted) removes the text too.
  const message = { role: 'user', content: 'What ships?', ts: 1, attachments: [pdfRecord] };
  const withChat = { sessions: [{ id: 's1', name: 'Roadmap', messages: [message], createdAt: 1, updatedAt: 1 }] };
  expect((await page.evaluate((data) => (window as unknown as StenoWindow).stenoai.chat.save(data), withChat)).success).toBe(true);
  expect(existsSync(pdfText)).toBe(true);
  expect((await page.evaluate((data) => (window as unknown as StenoWindow).stenoai.chat.save(data), { sessions: [] })).success).toBe(true);
  await expect.poll(() => existsSync(pdfText)).toBe(false);

  // Ids are validated main-side: a traversal never reads or deletes outside the dir.
  const traversal = await page.evaluate(() => (window as unknown as StenoWindow).stenoai.chat.readAttachment('../config'));
  expect(traversal.success).toBe(false);

  expect(fileSig(realUserDataDir())).toBe(realDirBefore);
});
