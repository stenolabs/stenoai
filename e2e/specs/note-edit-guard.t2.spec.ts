import { test, expect } from '../fixtures/electron';
import { mkdirSync, writeFileSync, readFileSync } from 'fs';
import path from 'path';

/**
 * T2 - the input gate on update-meeting's note content fields, driven through
 * the REAL preload bridge against the REAL handler (main.js), asserting the
 * note file on disk.
 *
 * The gate exists because the renderer is untrusted and because both parsers
 * (parseMeetingMarkdown here, _parse_meeting_markdown in simple_recorder.py)
 * read a note by splitting on `## ` AFTER normalizeMarkdownForParsing has
 * broken a reasoning close-tag away from a heading glued to it. So a value like
 * `b</think>## Summary` is a harmless mid-line string when it is written and a
 * real section boundary when it is read - and the forged heading, being the
 * last occurrence, wins the parsers' last-one-wins rule and blanks the real
 * section everywhere the note is consumed (detail page, clipboard, PDF, org
 * share). The section writers share that same normalization so existing model
 * output with an inline heading can also be edited or cleared correctly.
 *
 * Not adversarial-only: the normalizer exists because reasoning models emit
 * exactly that shape, so pasting model output into a note is enough to hit it.
 *
 * The other half of the gate is line breaks inside a bullet entry, which the
 * parsers drop (they keep only lines starting with `- `) and the next save then
 * deletes from the file.
 *
 * Model-free: a seeded note plus the note IPCs, no ASR and no Ollama.
 */

const NOTE = [
  '---',
  'title: "Guarded Note"',
  'date: "2026-07-12T10:00:00"',
  'duration_seconds: 600',
  'language: "en"',
  'is_diarised: false',
  '---',
  '',
  '## Summary',
  '',
  'The team agreed to ship on Friday.',
  '',
  '## Key Topics',
  '',
  '### Billing',
  '',
  'The migration is blocked on the vendor.',
  '',
  '## Key Points',
  '',
  '- Ship Friday',
  '',
  '## Action Items',
  '',
  '- Alice pings the vendor',
  '',
  '## Transcript',
  '',
  'Alice: we ship Friday.',
  '',
].join('\n');

test('update-meeting rejects a forged section boundary in every content field', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(60_000);
  const outputDir = path.join(userDataDir, 'output');
  mkdirSync(outputDir, { recursive: true });
  const summaryPath = path.join(outputDir, 'guarded_summary.md');
  writeFileSync(summaryPath, NOTE, 'utf-8');

  const { page } = await launchApp();
  const update = (patch: Record<string, unknown>) =>
    page.evaluate(
      ([f, p]) => window.stenoai.meetings.update(f as string, p as object),
      [summaryPath, patch] as const,
    );

  // Every field that reaches a section writer, each carrying a heading that is
  // mid-line as written and a real heading once normalized.
  const forged = 'b</think>## Summary';
  const patches: Array<Record<string, unknown>> = [
    { summary: forged },
    { key_points: [forged] },
    { action_items: [forged] },
    { discussion_areas: [{ title: forged, analysis: 'ok' }] },
    { discussion_areas: [{ title: 'ok', analysis: forged }] },
    // The normalizer's whole tag set, case-insensitively.
    { summary: 'x</thinking>## Transcript' },
    { summary: 'x</REASONING>   ### Topic' },
    { summary: 'x</thought>\n## Summary' },
    // A plain leading heading still has to be caught (the original gate).
    { summary: '## Summary\nforged' },
  ];

  for (const patch of patches) {
    const res = await update(patch);
    expect(res, `expected rejection for ${JSON.stringify(patch)}`).toMatchObject({
      success: false,
      error: 'A note field may not contain a markdown heading.',
    });
    // Nothing was written: the gate runs before the note is read or written.
    expect(readFileSync(summaryPath, 'utf8')).toBe(NOTE);
  }
});

test('My notes preserves Markdown formatting while refusing wrong-typed input', async ({ launchApp, userDataDir }) => {
  test.setTimeout(60_000);
  const outputDir = path.join(userDataDir, 'output');
  mkdirSync(outputDir, { recursive: true });
  const summaryPath = path.join(outputDir, 'my-notes-markdown_summary.md');
  writeFileSync(summaryPath, NOTE, 'utf8');
  const { page } = await launchApp();
  const update = (file: string, userNotes: unknown) => page.evaluate(
    ([f, patch]) => window.stenoai.meetings.update(f as string, patch as object),
    [file, { user_notes: userNotes }] as const,
  );

  for (const value of [['## Summary'], { text: '## Summary' }, 42]) {
    expect(await update(summaryPath, value)).toMatchObject({
      success: false,
      error: 'user_notes must be a string or null.',
    });
    expect(readFileSync(summaryPath, 'utf8')).toBe(NOTE);
  }

  // My notes is the last section and runs to the end of the note, so a
  // heading in it is the user's text. Only the two names Steno looks for to
  // find My notes are stored one level down.
  const typed = '# Personal notes\n\n## Summary\n\nmine\n\n## Transcript\n\nmine\n\n### Follow-up\n\n  ## Indented text\n\n- **Keep** this list\n\n`C#` and ##inline text.';
  const markdown = typed.replace('\n## Transcript', '\n### Transcript');
  expect(await update(summaryPath, typed)).toMatchObject({ success: true, edited_fields: [] });
  const parsed = await page.evaluate((file) => window.stenoai.meetings.get(file), summaryPath);
  expect(parsed).toMatchObject({ success: true, meeting: {
    user_notes: markdown,
    summary: 'The team agreed to ship on Friday.',
    transcript: 'Alice: we ship Friday.',
  } });
  // An edit to a generated section leaves them alone.
  expect(await page.evaluate(
    (file) => window.stenoai.meetings.update(file, { summary: 'Edited.' }), summaryPath,
  )).toMatchObject({ success: true });
  expect(await page.evaluate((file) => window.stenoai.meetings.get(file), summaryPath)).toMatchObject({
    meeting: { summary: 'Edited.', user_notes: markdown, transcript: 'Alice: we ship Friday.' },
  });
  expect(await update(summaryPath, null)).toMatchObject({ success: true });
  expect(readFileSync(summaryPath, 'utf8')).not.toContain('## User Notes');

  // A model's own "## User Notes" above the transcript is not My notes:
  // saving must not drop the transcript below it.
  const madeUp = NOTE.replace('## Transcript', '## User Notes\n\nmade up\n\n## Transcript');
  writeFileSync(summaryPath, madeUp, 'utf8');
  expect(await update(summaryPath, null)).toMatchObject({ success: true });
  expect(readFileSync(summaryPath, 'utf8')).toContain('Alice: we ship Friday.');
  expect(await update(summaryPath, 'Mine.')).toMatchObject({ success: true });
  expect(await page.evaluate((file) => window.stenoai.meetings.get(file), summaryPath)).toMatchObject({
    meeting: { user_notes: 'Mine.', transcript: 'Alice: we ship Friday.' },
  });

  // Notes stored before the two names were kept out can hold them in My notes:
  // saving replaces all of it, and clearing removes all of it.
  for (const notes of ['Mine.', null]) {
    writeFileSync(summaryPath, `${NOTE.trimEnd()}\n\n## User Notes\n\nold\n\n## Transcript\n\nold paste\n\n## Todo\n\nold call\n`, 'utf8');
    expect(await update(summaryPath, notes)).toMatchObject({ success: true });
    const raw = readFileSync(summaryPath, 'utf8');
    expect(raw).toContain('Alice: we ship Friday.');
    expect(raw).not.toContain('old');
    expect(raw.includes('## User Notes')).toBe(notes !== null);
  }

  // JSON keeps user_notes in a separate field.
  const jsonPath = path.join(outputDir, 'my-notes-json_summary.json');
  writeFileSync(jsonPath, JSON.stringify({ session_info: { name: 'JSON note' }, summary: 'Unchanged.' }));
  expect(await update(jsonPath, '## A user heading\n\nKeep this text.')).toMatchObject({ success: true });
  expect(JSON.parse(readFileSync(jsonPath, 'utf8'))).toMatchObject({
    summary: 'Unchanged.', user_notes: '## A user heading\n\nKeep this text.',
  });
});

test('discussion titles reject line breaks without restricting multiline analysis', async ({ launchApp, userDataDir }) => {
  test.setTimeout(60_000);
  const outputDir = path.join(userDataDir, 'output');
  mkdirSync(outputDir, { recursive: true });
  const summaryPath = path.join(outputDir, 'topic-title_summary.md');
  writeFileSync(summaryPath, NOTE, 'utf8');
  const { page } = await launchApp();
  for (const separator of ['\n', '\r', '\r\n']) {
    const result = await page.evaluate(([file, title]) => window.stenoai.meetings.update(file, {
      discussion_areas: [{ title, analysis: 'Keep this analysis.' }],
    }), [summaryPath, `First${separator}Second`]);
    expect(result).toMatchObject({ success: false, error: 'A discussion title may not contain a line break.' });
    expect(readFileSync(summaryPath, 'utf8')).toBe(NOTE);
  }
  const analysis = 'First paragraph.\n\nSecond paragraph.';
  expect(await page.evaluate(([file, text]) => window.stenoai.meetings.update(file, {
    discussion_areas: [{ title: 'One line', analysis: text }],
  }), [summaryPath, analysis])).toMatchObject({ success: true });
  expect(await page.evaluate((file) => window.stenoai.meetings.get(file), summaryPath)).toMatchObject({
    success: true, meeting: { discussion_areas: [{ title: 'One line', analysis }] },
  });
});

test('clearing a generated inline reasoning heading removes the parsed section', async ({ launchApp, userDataDir }) => {
  test.setTimeout(60_000);
  const outputDir = path.join(userDataDir, 'output');
  mkdirSync(outputDir, { recursive: true });
  const summaryPath = path.join(outputDir, 'inline-heading_summary.md');
  writeFileSync(summaryPath, NOTE.replace('## Summary', 'Synthetic reasoning.</think>## Summary'), 'utf8');
  const { page } = await launchApp();
  expect(await page.evaluate((file) => window.stenoai.meetings.update(file, { summary: '' }), summaryPath)).toMatchObject({ success: true });
  expect(readFileSync(summaryPath, 'utf8')).not.toContain('The team agreed to ship on Friday.');
  expect(await page.evaluate((file) => window.stenoai.meetings.get(file), summaryPath)).toMatchObject({
    success: true, meeting: { summary: '', transcript: 'Alice: we ship Friday.' },
  });
});

test('a malformed edited_fields value cannot hide a newly saved edit', async ({ launchApp, userDataDir }) => {
  test.setTimeout(60_000);
  const outputDir = path.join(userDataDir, 'output');
  mkdirSync(outputDir, { recursive: true });
  const { page } = await launchApp();
  for (const [index, editedFields] of [{ invalid: true }, 7, 'summary'].entries()) {
    const summaryPath = path.join(outputDir, `repair-${index}_summary.md`);
    const sidecarPath = path.join(outputDir, `repair-${index}_original.json`);
    writeFileSync(summaryPath, NOTE, 'utf8');
    writeFileSync(sidecarPath, JSON.stringify({
      version: 1, original: { summary: 'Original snapshot.' }, edited_fields: editedFields,
    }), 'utf8');
    expect(await page.evaluate((file) => window.stenoai.meetings.update(file, {
      summary: 'A saved correction.',
    }), summaryPath)).toMatchObject({ success: true });
    expect(JSON.parse(readFileSync(sidecarPath, 'utf8'))).toMatchObject({
      original: { summary: 'Original snapshot.' }, edited_fields: ['summary'],
    });
    expect(await page.evaluate((file) => window.stenoai.meetings.get(file), summaryPath)).toMatchObject({
      success: true, meeting: { summary: 'A saved correction.', edited_fields: ['summary'] },
    });
  }
});

test('update-meeting rejects a line break inside a key point or action item', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(60_000);
  const outputDir = path.join(userDataDir, 'output');
  mkdirSync(outputDir, { recursive: true });
  const summaryPath = path.join(outputDir, 'bullets_summary.md');
  writeFileSync(summaryPath, NOTE, 'utf-8');

  const { page } = await launchApp();
  const update = (patch: Record<string, unknown>) =>
    page.evaluate(
      ([f, p]) => window.stenoai.meetings.update(f as string, p as object),
      [summaryPath, patch] as const,
    );

  const r1 = await update({ key_points: ['line one\nline two'] });
  expect(r1).toMatchObject({ success: false, error: 'A key point may not contain a line break.' });
  expect(readFileSync(summaryPath, 'utf8')).toBe(NOTE);

  const r2 = await update({ action_items: ['do this\r\nand that'] });
  expect(r2).toMatchObject({
    success: false,
    error: 'An action item may not contain a line break.',
  });
  expect(readFileSync(summaryPath, 'utf8')).toBe(NOTE);

  // A multi-line SUMMARY is legitimate - the section carries prose, and the
  // parser returns the whole block. Only bullet entries are single-line.
  const r3 = await update({ summary: 'First paragraph.\n\nSecond paragraph.' });
  expect(r3.success).toBe(true);
  expect(readFileSync(summaryPath, 'utf8')).toContain(
    '## Summary\n\nFirst paragraph.\n\nSecond paragraph.\n',
  );
});

test('a note with no readable frontmatter is refused, not silently accepted', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(60_000);
  // A content edit only ever reaches the note body inside update-meeting's
  // frontmatter branch. A .md file without a parseable `---` block therefore
  // falls straight through it: every section writer is skipped and the file is
  // rewritten byte-identically. Reporting success there is the dangerous
  // answer - the editor closes, the user believes the correction is saved, and
  // it is nowhere. This is the whole reason the frontmatter guard exists, and
  // nothing pinned it.
  //
  // My notes (`user_notes`) is written by the very same branch, so it is the
  // same bug with the same consequence - and it is the one that fires without
  // any user intent, because the My-notes editor autosaves. The guard has to
  // cover EVERY body field, not just the generated ones.
  const outputDir = path.join(userDataDir, 'output');
  mkdirSync(outputDir, { recursive: true });

  // Two shapes of "no readable frontmatter": no delimiter at all, and an
  // opening `---` whose block is never closed (a truncated / hand-edited note).
  const cases: Array<[string, string]> = [
    ['nofm', '## Summary\n\nThe team agreed to ship on Friday.\n'],
    ['openfm', '---\ntitle: "Unclosed"\n\n## Summary\n\nThe team agreed to ship on Friday.\n'],
  ];
  // Every patch shape the guard covers: the four generated sections
  // and the user's own notes in the body, and the title in the frontmatter.
  const bodyPatches: Array<[string, Record<string, unknown>]> = [
    ['summary', { summary: 'An edit that must not be reported as saved' }],
    ['user_notes', { user_notes: 'A note that must not be reported as saved' }],
    ['key_points', { key_points: ['Never written'] }],
    ['action_items', { action_items: ['Never written'] }],
    ['discussion_areas', { discussion_areas: [{ title: 'Never', analysis: 'written' }] }],
    // A rename lives in the frontmatter as well, so it is skipped the same way.
    ['name', { name: 'A title that must not be reported as saved' }],
  ];

  const { page } = await launchApp();
  for (const [stem, body] of cases) {
    const summaryPath = path.join(outputDir, `${stem}_summary.md`);

    for (const [label, patch] of bodyPatches) {
      writeFileSync(summaryPath, body, 'utf-8');
      const res = await page.evaluate(
        ([f, p]) => window.stenoai.meetings.update(f as string, p as object),
        [summaryPath, patch] as const,
      );
      expect(res, `expected refusal for ${stem} / ${label}`).toMatchObject({
        success: false,
        error: 'Note has no readable frontmatter; refusing to edit it.',
      });
      // And the file really is untouched - the refusal is not a rollback message
      // over a partial write.
      expect(readFileSync(summaryPath, 'utf8'), `${stem} / ${label} rewrote the file`).toBe(body);
    }
  }

  // Control: the very same patches on a well-formed note succeed and land. The
  // refusal above is about the note's frontmatter, not about the patch - and in
  // particular a notes-only save, which records no edited field, must NOT be
  // caught by the guard.
  const goodPath = path.join(outputDir, 'goodfm_summary.md');
  writeFileSync(goodPath, NOTE, 'utf-8');
  const ok = await page.evaluate(
    ([f, p]) => window.stenoai.meetings.update(f as string, p as object),
    [goodPath, { summary: 'An edit that must not be reported as saved' }] as const,
  );
  expect(ok.success).toBe(true);
  expect(readFileSync(goodPath, 'utf8')).toContain(
    'An edit that must not be reported as saved',
  );

  const okNotes = await page.evaluate(
    ([f, p]) => window.stenoai.meetings.update(f as string, p as object),
    [goodPath, { user_notes: 'A note that really is saved' }] as const,
  );
  expect(okNotes.success).toBe(true);
  expect(okNotes.edited_fields).toEqual([]);
  expect(readFileSync(goodPath, 'utf8')).toContain(
    '## User Notes\n\nA note that really is saved\n',
  );

  // A title-only rename on a well-formed note still succeeds and lands. (On a
  // note without readable frontmatter it is refused above: the title lives in
  // the frontmatter, so "success" there reported a title that was never
  // written.)
  const renamed = await page.evaluate(
    ([f, p]) => window.stenoai.meetings.update(f as string, p as object),
    [goodPath, { name: 'Renamed' }] as const,
  );
  expect(renamed.success).toBe(true);
  expect(readFileSync(goodPath, 'utf8')).toContain('title: "Renamed"');
});

test('the heading gate does not reject legitimate text that merely contains a hash', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(60_000);
  const outputDir = path.join(userDataDir, 'output');
  mkdirSync(outputDir, { recursive: true });
  const summaryPath = path.join(outputDir, 'hashes_summary.md');
  writeFileSync(summaryPath, NOTE, 'utf-8');

  const { page } = await launchApp();
  const update = (patch: Record<string, unknown>) =>
    page.evaluate(
      ([f, p]) => window.stenoai.meetings.update(f as string, p as object),
      [summaryPath, patch] as const,
    );

  // None of these is a heading to either the writers or the parsers: no space
  // after the hashes, a hash mid-line, or a hash inside a word.
  const legit = 'Ported ##Foo to C# and tagged it #hashtag; issue #42 is next.';
  const res = await update({
    summary: legit,
    key_points: [legit],
    action_items: [legit],
    discussion_areas: [{ title: 'C# migration', analysis: legit }],
  });
  expect(res.success).toBe(true);

  const md = readFileSync(summaryPath, 'utf8');
  expect(md).toContain(`## Summary\n\n${legit}\n`);
  expect(md).toContain(`- ${legit}`);
  expect(md).toContain('### C# migration');
  // The note still has exactly the sections it started with.
  expect(md.match(/^## /gm)?.length).toBe(5);

  // And the parser agrees, so nothing was smuggled into a new section.
  const parsed = await page.evaluate(async (f) => {
    const r = await window.stenoai.meetings.get(f as string);
    return r.success ? r.meeting : { error: r.error };
  }, summaryPath);
  expect(parsed.summary).toBe(legit);
  expect(parsed.key_points).toEqual([legit]);
});
