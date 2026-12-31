'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { writePackage, readPackage } = require('./meeting-transfer-codec');
const { importIntoLibrary, makeExportContent, importedAudioSources, sweepTransferScratch, sweepAbandonedImports, STORE_DOCUMENT_LIMIT } = require('./meeting-transfer-store');
const ID = '11111111-2222-4333-8444-555555555555';
const fixture = (notes = 'Synthetic private agenda') => ({
  meeting: { sourceMeetingID: ID, title: 'Synthetic meeting', createdAt: 500000000, sourceStatus: 'ready' }, notes,
  transcript: { localeOrigin: 'absent', speakers: [], turns: [{ start: 0, end: 10,
    segments: [{ text: 'Synthetic transcript', start: 0, end: 10, words: [] }] }] },
});
async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'steno-transfer-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
async function packageAt(t, root, name, content) {
  const file = path.join(root, name + '.stenomeeting');
  await writePackage(file, content);
  const pkg = await readPackage(file);
  t.after(() => pkg.cleanup());
  return pkg;
}
test('import persists exact text; duplicate preserves local edits and changed origin conflicts', async t => {
  const root = await setup(t);
  const output = path.join(root, 'output');
  const pkg = await packageAt(t, root, 'original', fixture());
  const result = await importIntoLibrary(pkg, output);
  assert.equal(result.duplicate, false);
  const meeting = JSON.parse(await fs.readFile(result.summaryFile, 'utf8'));
  assert.equal(meeting.user_notes, 'Synthetic private agenda');
  assert.equal(meeting.transcript, 'Synthetic transcript');
  assert.equal(meeting.session_info.processing, undefined);
  assert.equal(meeting.steno_transfer.sourceMeetingID, ID);
  assert.equal(meeting.steno_transfer.importedTranscriptText, undefined);
  assert.equal(meeting.steno_transfer.importedTranscriptSHA256,
    createHash('sha256').update(meeting.transcript).digest('hex'));
  meeting.user_notes = 'My later edit';
  await fs.writeFile(result.summaryFile, JSON.stringify(meeting));
  assert.equal((await importIntoLibrary(pkg, output)).duplicate, true);
  assert.equal(JSON.parse(await fs.readFile(result.summaryFile, 'utf8')).user_notes, 'My later edit');
  const changed = await packageAt(t, root, 'changed', fixture('Changed sender note'));
  await assert.rejects(importIntoLibrary(changed, output), { code: 'transfer_conflict' });
  assert.equal((await fs.readdir(output)).filter(name => name.endsWith('_summary.json')).length, 1);
});
test('import never follows a conflicting summary symlink or changes its target', async t => {
  const root = await setup(t);
  const output = path.join(root, 'output');
  await fs.mkdir(output);
  const victim = path.join(root, 'keep.json');
  await fs.writeFile(victim, 'do not touch');
  // Windows has no O_NOFOLLOW, so this is the case that matters most there;
  // creating a file symlink needs Developer Mode or elevation, though.
  try { await fs.symlink(victim, path.join(output, `transfer_${ID}_summary.json`), 'file'); } catch (error) {
    if (error.code === 'EPERM') { t.skip('Creating a symlink needs Developer Mode or elevation on Windows'); return; }
    throw error;
  }
  const pkg = await packageAt(t, root, 'original', fixture());
  await assert.rejects(importIntoLibrary(pkg, output));
  assert.equal(await fs.readFile(victim, 'utf8'), 'do not touch');
});
test('export retains structured imported transcript and source identity', async t => {
  const root = await setup(t);
  const pkg = await packageAt(t, root, 'original', fixture());
  const result = await importIntoLibrary(pkg, path.join(root, 'output'));
  const meeting = JSON.parse(await fs.readFile(result.summaryFile, 'utf8'));
  const content = await makeExportContent(meeting, result.summaryFile, root, [], 'test');
  assert.equal(content.meeting.sourceMeetingID, ID);
  assert.deepEqual(content.transcript, pkg.transcript);
  assert.equal(content.notes, pkg.notes);
  const roundtrip = await packageAt(t, root, 'export', content);
  assert.equal(roundtrip.notes, pkg.notes);
  assert.deepEqual(roundtrip.transcript, pkg.transcript);
  meeting.transcript = 'Edited text without the original timing.';
  const edited = await makeExportContent(meeting, result.summaryFile, root, [], 'test');
  assert.equal(edited.transcript.turns[0].segments[0].text, meeting.transcript);
  assert.notDeepEqual(edited.transcript, pkg.transcript);
});
test('export identities are stable without changing the source; legacy text stays exact', async t => {
  const root = await setup(t);
  const meeting = { session_info: { name: 'Saved meeting', processed_at: '2026-09-12T01:02:03Z' },
    summary: 'Existing summary', user_notes: 'My notes', transcript: 'A text without reliable timing.' };
  const file = path.join(root, 'output', 'synthetic_summary.md');
  const first = await makeExportContent(meeting, file, root);
  const second = await makeExportContent(meeting, file, root);
  assert.equal(first.meeting.sourceMeetingID, second.meeting.sourceMeetingID);
  assert.equal(first.transcript.turns[0].segments[0].text, meeting.transcript);
  assert.equal(first.transcript.turns[0].speakerID, undefined);
  assert.match(first.notes, /Existing summary/);
  assert.match(first.notes, /My notes/);
  assert.equal(meeting.steno_transfer, undefined);
});

test('export writes the note\'s sections as text, not as JSON', async t => {
  const root = await setup(t);
  const meeting = { session_info: { name: 'Planning', processed_at: '2026-09-12T01:02:03Z' },
    summary: 'Overview.', participants: ['Anna', 'Bo'],
    discussion_areas: [{ title: 'Budget', analysis: 'We cut "travel".\n- 10%' }, { title: 'Hiring', analysis: '' }, 'Loose topic'],
    key_points: ['One'], action_items: ['Call Dana', { description: 'Send it', owner: 'Bo', done: false }], transcript: '' };
  const { notes } = await makeExportContent(meeting, path.join(root, 'output', 'a_summary.md'), root);
  assert.equal(notes, [
    '## Summary', 'Overview.', '## Participants', 'Anna, Bo',
    '## Key Topics', '### Budget', 'We cut "travel".\n- 10%', '### Hiring', '### Loose topic',
    '## Key Points', '- One', '## Action Items', '- Call Dana\n- Send it - Bo',
  ].join('\n\n'));
});

test('export still recognizes unchanged transcripts from older text-based receipts', async t => {
  const root = await setup(t);
  const pkg = await packageAt(t, root, 'original', fixture());
  const result = await importIntoLibrary(pkg, path.join(root, 'output'));
  const meeting = JSON.parse(await fs.readFile(result.summaryFile, 'utf8'));
  delete meeting.steno_transfer.importedTranscriptSHA256;
  meeting.steno_transfer.importedTranscriptText = meeting.transcript;
  const content = await makeExportContent(meeting, result.summaryFile, root);
  assert.deepEqual(content.transcript, pkg.transcript);
});

test('an oversized stored document is rejected before copying media or publishing a summary', async t => {
  const root = await setup(t);
  const pkg = await readPackage(path.join(__dirname, '..', 'tests', 'fixtures', 'swift-meeting-v1.stenomeeting'));
  t.after(pkg.cleanup);
  const output = path.join(root, 'output');
  const copy = t.mock.method(fs, 'copyFile', async () => { throw new Error('No audio should be copied'); });
  await assert.rejects(importIntoLibrary(pkg, output, { documentLimit: 128 }), { code: 'package_too_large' });
  assert.equal(copy.mock.callCount(), 0);
  assert.deepEqual(await fs.readdir(output), ['.meeting-transfer']);
  assert.deepEqual(await fs.readdir(path.join(output, '.meeting-transfer')), []);
});

test('the stored-document bound cannot exceed the shared application read limit', async t => {
  const root = await setup(t);
  const pkg = await packageAt(t, root, 'original', fixture());
  assert.equal(STORE_DOCUMENT_LIMIT, 100 * 1024 * 1024);
  await assert.rejects(importIntoLibrary(pkg, path.join(root, 'output'), {
    documentLimit: STORE_DOCUMENT_LIMIT + 1,
  }), { code: 'package_too_large' });
  await assert.rejects(fs.stat(path.join(root, 'output')), { code: 'ENOENT' });
});

test('a bounded import retains validated audio and a readable summary', async t => {
  const root = await setup(t);
  const pkg = await readPackage(path.join(__dirname, '..', 'tests', 'fixtures', 'swift-meeting-v1.stenomeeting'));
  t.after(pkg.cleanup);
  const result = await importIntoLibrary(pkg, path.join(root, 'output'), { documentLimit: 4096 });
  const retained = await fs.readFile(result.summaryFile);
  assert.ok(retained.length <= 4096);
  const meeting = JSON.parse(retained);
  const audio = await importedAudioSources(meeting, result.summaryFile);
  assert.equal(audio.length, 1);
  assert.deepEqual(await fs.readFile(audio[0].sourcePath), await fs.readFile(pkg.audio[0].sourcePath));
  assert.deepEqual(await fs.readdir(path.dirname(audio[0].sourcePath)), ['track-1.caf']);
});

test('insufficient library-volume capacity leaves neither media nor a published summary', async t => {
  const root = await setup(t);
  const pkg = await readPackage(path.join(__dirname, '..', 'tests', 'fixtures', 'swift-meeting-v1.stenomeeting'));
  t.after(pkg.cleanup);
  const output = path.join(root, 'output');
  const capacity = t.mock.method(fs, 'statfs', async () => ({ bsize: 1n, bavail: 1n }));
  const copy = t.mock.method(fs, 'copyFile', async () => { throw new Error('No audio should be copied'); });
  await assert.rejects(importIntoLibrary(pkg, output), { code: 'insufficient_space' });
  assert.equal(copy.mock.callCount(), 0);
  assert.equal(capacity.mock.callCount(), 1);
  assert.equal(path.dirname(capacity.mock.calls[0].arguments[0]), await fs.realpath(path.join(output, '.meeting-transfer')));
  assert.deepEqual(await fs.readdir(output), ['.meeting-transfer']);
  assert.deepEqual(await fs.readdir(path.join(output, '.meeting-transfer')), []);
});

test('export rejects a media root replaced with a symlink even when track hashes match', { skip: process.platform === 'win32' }, async t => {
  const root = await setup(t);
  const pkg = await readPackage(path.join(__dirname, '..', 'tests', 'fixtures', 'swift-meeting-v1.stenomeeting'));
  t.after(pkg.cleanup);
  const output = path.join(root, 'output');
  const imported = await importIntoLibrary(pkg, output);
  const meeting = JSON.parse(await fs.readFile(imported.summaryFile, 'utf8'));
  const media = path.join(output, '.meeting-transfer');
  const moved = path.join(root, 'outside');
  await fs.rename(media, moved);
  await fs.symlink(moved, media);
  await assert.rejects(importedAudioSources(meeting, imported.summaryFile), { code: 'unsafe_storage' });
  assert.equal((await fs.readdir(path.join(moved, meeting.steno_transfer.mediaDirectory))).length, 1);
});

test('a volume without hard links publishes through an exclusive reservation and still deduplicates', async t => {
  const root = await setup(t);
  const output = path.join(root, 'output');
  const noLinks = async () => { throw Object.assign(new Error('no hard links'), { code: 'EPERM' }); };
  const pkg = await packageAt(t, root, 'nolinks', fixture());
  const result = await importIntoLibrary(pkg, output, { link: noLinks });
  assert.equal(result.duplicate, false);
  const meeting = JSON.parse(await fs.readFile(result.summaryFile, 'utf8'));
  assert.equal(meeting.user_notes, 'Synthetic private agenda');
  assert.deepEqual((await fs.readdir(output)).filter(name => !name.startsWith('.')), [path.basename(result.summaryFile)]);
  assert.equal((await importIntoLibrary(pkg, output, { link: noLinks })).duplicate, true);
  const changed = await packageAt(t, root, 'nolinks-changed', fixture('Changed agenda'));
  await assert.rejects(importIntoLibrary(changed, output, { link: noLinks }), { code: 'transfer_conflict' });
});

test('without hard links a failed publish leaves no partial meeting and no media', async t => {
  const root = await setup(t);
  const output = path.join(root, 'output');
  const noLinks = async () => { throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' }); };
  const failing = async () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); };
  const pkg = await packageAt(t, root, 'renamefail', fixture());
  await assert.rejects(importIntoLibrary(pkg, output, { link: noLinks, rename: failing }), { code: 'EIO' });
  assert.deepEqual((await fs.readdir(output)).filter(name => !name.startsWith('.')), []);
  assert.deepEqual(await fs.readdir(path.join(output, '.meeting-transfer')), []);
  // The import can simply be retried.
  assert.equal((await importIntoLibrary(pkg, output, { link: noLinks })).duplicate, false);
});

test('without hard links cleanup never removes a file that replaced the reservation', async t => {
  const root = await setup(t);
  const output = path.join(root, 'output');
  const noLinks = async () => { throw Object.assign(new Error('no hard links'), { code: 'EXDEV' }); };
  const summary = path.join(output, `transfer_${ID}_summary.json`);
  const replacing = async () => {
    await fs.unlink(summary);
    await fs.writeFile(summary, 'someone else');
    throw Object.assign(new Error('disk'), { code: 'EIO' });
  };
  const pkg = await packageAt(t, root, 'replaced', fixture());
  await assert.rejects(importIntoLibrary(pkg, output, { link: noLinks, rename: replacing }), { code: 'EIO' });
  assert.equal(await fs.readFile(summary, 'utf8'), 'someone else');
});

test('an empty reservation left by an interrupted import does not block a retry', async t => {
  const root = await setup(t);
  const output = path.join(root, 'output');
  await fs.mkdir(output);
  const summary = path.join(output, `transfer_${ID}_summary.json`);
  await fs.writeFile(summary, '');
  const pkg = await packageAt(t, root, 'stale', fixture());
  const noLinks = async () => { throw Object.assign(new Error('no hard links'), { code: 'EPERM' }); };
  // A new one can be another computer's, which is about to publish.
  await assert.rejects(importIntoLibrary(pkg, output, { link: noLinks }), { code: 'import_unfinished' });
  assert.equal(await fs.readFile(summary, 'utf8'), '');
  assert.deepEqual(await fs.readdir(path.join(output, '.meeting-transfer')), []);
  const interrupted = new Date(Date.now() - 2 * 60 * 1000);
  await fs.utimes(summary, interrupted, interrupted);
  const result = await importIntoLibrary(pkg, output, { link: noLinks });
  assert.equal(result.duplicate, false);
  assert.equal(JSON.parse(await fs.readFile(summary, 'utf8')).user_notes, 'Synthetic private agenda');
  // A damaged, non-empty document is still never replaced.
  await fs.writeFile(summary, '{"broken"');
  await assert.rejects(importIntoLibrary(pkg, output, { link: noLinks }), SyntaxError);
  assert.equal(await fs.readFile(summary, 'utf8'), '{"broken"');
});

test('media of an import that never published is replaced, any other media is kept', async t => {
  const root = await setup(t);
  const pkg = await readPackage(path.join(__dirname, '..', 'tests', 'fixtures', 'swift-meeting-v1.stenomeeting'));
  t.after(pkg.cleanup);
  const output = path.join(root, 'output');
  const media = path.join(output, '.meeting-transfer', `transfer_${pkg.manifest.sourceMeetingID.toLowerCase()}`);
  await fs.mkdir(media, { recursive: true });
  await fs.writeFile(path.join(media, 'track-1.caf'), 'retained');
  await assert.rejects(importIntoLibrary(pkg, output), { code: 'transfer_conflict' });
  assert.equal(await fs.readFile(path.join(media, 'track-1.caf'), 'utf8'), 'retained');
  await fs.writeFile(path.join(media, 'meeting.json'), '{}');
  // Fresh: another computer on a shared library may be about to publish it.
  await assert.rejects(importIntoLibrary(pkg, output), { code: 'import_unfinished' });
  assert.equal(await fs.readFile(path.join(media, 'track-1.caf'), 'utf8'), 'retained');
  const earlier = new Date(Date.now() - 120000);
  await fs.utimes(path.join(media, 'meeting.json'), earlier, earlier);
  const result = await importIntoLibrary(pkg, output);
  assert.equal(result.duplicate, false);
  assert.deepEqual(await fs.readdir(media), ['track-1.caf']);
  const meeting = JSON.parse(await fs.readFile(result.summaryFile, 'utf8'));
  assert.equal((await importedAudioSources(meeting, result.summaryFile)).length, 1);
});

test('a stalled import leaves the audio of the import that replaced it alone', async t => {
  const root = await setup(t);
  const pkg = await readPackage(path.join(__dirname, '..', 'tests', 'fixtures', 'swift-meeting-v1.stenomeeting'));
  t.after(pkg.cleanup);
  const output = path.join(root, 'output');
  const media = path.join(output, '.meeting-transfer', `transfer_${pkg.manifest.sourceMeetingID.toLowerCase()}`);
  let other;
  // While this import stalls before publishing, another computer takes it for
  // an interrupted one, replaces its media and publishes the meeting.
  const stalled = async (staged, target) => {
    other = await importIntoLibrary(pkg, output, { interruptedAfter: 0 });
    return fs.link(staged, target);
  };
  assert.equal((await importIntoLibrary(pkg, output, { link: stalled })).duplicate, true);
  assert.equal(other.duplicate, false);
  assert.deepEqual(await fs.readdir(media), ['track-1.caf']);
  const meeting = JSON.parse(await fs.readFile(other.summaryFile, 'utf8'));
  assert.equal((await importedAudioSources(meeting, other.summaryFile)).length, 1);
  // Its own media still goes when its own publishing fails.
  await fs.rm(output, { recursive: true });
  const failing = async () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); };
  await assert.rejects(importIntoLibrary(pkg, output, { link: failing }), { code: 'EIO' });
  assert.deepEqual(await fs.readdir(path.join(output, '.meeting-transfer')), []);
});

test('audio another import puts in place or publishes during a cleanup survives it', async t => {
  const root = await setup(t);
  const pkg = await readPackage(path.join(__dirname, '..', 'tests', 'fixtures', 'swift-meeting-v1.stenomeeting'));
  t.after(pkg.cleanup);
  const name = `transfer_${pkg.manifest.sourceMeetingID.toLowerCase()}`;
  const age = async staged => { const earlier = new Date(Date.now() - 120000); await fs.utimes(staged, earlier, earlier); };
  // Runs at the last moment before the media directory is moved or deleted.
  let media; let meanwhile = null;
  for (const method of ['rm', 'rename']) {
    const original = fs[method];
    t.mock.method(fs, method, async (...args) => {
      if (args[0] === media && meanwhile) { const run = meanwhile; meanwhile = null; await run(); }
      return original.apply(fs, args);
    });
  }
  const audioIn = async output => {
    assert.equal(meanwhile, null, 'the race never ran');
    assert.deepEqual(await fs.readdir(path.join(output, '.meeting-transfer')), [name]);
    const summary = path.join(output, `${name}_summary.json`);
    return (await importedAudioSources(JSON.parse(await fs.readFile(summary, 'utf8')), summary)).length;
  };
  await t.test('a failed import checks its own media, then another import replaces it', async () => {
    const output = path.join(root, 'replaced');
    await fs.mkdir(output); media = path.join(await fs.realpath(output), '.meeting-transfer', name);
    const failing = async () => {
      meanwhile = () => importIntoLibrary(pkg, output, { interruptedAfter: 0 });
      throw Object.assign(new Error('disk'), { code: 'EIO' });
    };
    await assert.rejects(importIntoLibrary(pkg, output, { link: failing }), { code: 'EIO' });
    assert.equal(await audioIn(output), 1);
  });
  await t.test('a failed import cannot tell whether its meeting was published', async () => {
    const output = path.join(root, 'unreadable');
    await fs.mkdir(output); media = path.join(await fs.realpath(output), '.meeting-transfer', name);
    const summary = path.join(output, `${name}_summary.json`);
    const lstat = fs.lstat;
    let unreadable;
    const failing = async (staged, target) => {
      meanwhile = async () => {
        await fs.link(staged, target);
        unreadable = t.mock.method(fs, 'lstat', async (...args) => {
          if (args[0] === summary) throw Object.assign(new Error('disk'), { code: 'EIO' });
          return lstat.apply(fs, args);
        });
      };
      throw Object.assign(new Error('disk'), { code: 'EIO' });
    };
    await assert.rejects(importIntoLibrary(pkg, output, { link: failing }), { code: 'EIO' });
    unreadable.mock.restore();
    assert.equal(await audioIn(output), 1);
  });
  await t.test('a stalled import publishes just as another one clears it away', async () => {
    const output = path.join(root, 'published');
    await fs.mkdir(output); media = path.join(await fs.realpath(output), '.meeting-transfer', name);
    const stalled = async (staged, target) => {
      await age(staged);
      meanwhile = async () => { await fs.link(staged, target); await fs.unlink(staged); };
      await importIntoLibrary(pkg, output).catch(error => assert.equal(error.code, 'import_unfinished'));
    };
    await importIntoLibrary(pkg, output, { link: stalled });
    assert.equal(await audioIn(output), 1);
  });
});

test('an import overtaken while it publishes reports what happened', async t => {
  const root = await fs.realpath(await setup(t));
  const pkg = await readPackage(path.join(__dirname, '..', 'tests', 'fixtures', 'swift-meeting-v1.stenomeeting'));
  t.after(pkg.cleanup);
  const summaryIn = output => path.join(output, `transfer_${pkg.manifest.sourceMeetingID.toLowerCase()}_summary.json`);
  const failing = code => { throw Object.assign(new Error('link'), { code }); };

  // The other one has only reserved the name so far.
  for (const code of ['EEXIST', 'EPERM']) {
    const output = path.join(root, `reserved-${code}`);
    await assert.rejects(importIntoLibrary(pkg, output, { link: async (_, target) => {
      await fs.writeFile(target, ''); failing(code);
    } }), { code: 'import_unfinished' });
    assert.equal((await fs.stat(summaryIn(output))).size, 0);
  }

  // It published the meeting, which was deleted again at once.
  const deleted = path.join(root, 'deleted');
  await assert.rejects(importIntoLibrary(pkg, deleted, { link: async (_, target) => {
    const pending = path.join(path.dirname(target), '.pending-delete', 'someone');
    await fs.mkdir(pending, { recursive: true });
    await fs.writeFile(path.join(pending, path.basename(target)), '{}');
    failing('EEXIST');
  } }), { code: 'delete_pending' });

  // It cleared this import's empty reservation and published the same meeting.
  const done = path.join(root, 'done');
  await importIntoLibrary(pkg, done);
  const published = await fs.readFile(summaryIn(done));
  const output = path.join(root, 'replaced');
  const lstat = fs.lstat; let replaced = false;
  const mocked = t.mock.method(fs, 'lstat', async (...args) => {
    if (args[0] === summaryIn(output) && !replaced && (await lstat(args[0]).catch(() => null))?.size === 0) {
      replaced = true;
      await fs.rename(args[0], `${args[0]}.old`); await fs.writeFile(args[0], published);
    }
    return lstat.apply(fs, args);
  });
  const result = await importIntoLibrary(pkg, output, { link: async () => failing('EPERM') });
  mocked.mock.restore();
  assert.ok(replaced);
  assert.equal(result.duplicate, true);
  assert.deepEqual(await fs.readFile(summaryIn(output)), published);

  // It has cleared the reservation and published nothing yet.
  const cleared = path.join(root, 'cleared');
  let removed = false;
  const clearing = t.mock.method(fs, 'lstat', async (...args) => {
    if (args[0] === summaryIn(cleared) && !removed && (await lstat(args[0]).catch(() => null))?.size === 0) {
      removed = true; await fs.unlink(args[0]);
    }
    return lstat.apply(fs, args);
  });
  await assert.rejects(importIntoLibrary(pkg, cleared, { link: async () => failing('EPERM') }), { code: 'import_unfinished' });
  clearing.mock.restore();
  assert.ok(removed);

  // It replaced the empty reservation while this import was reading it.
  const reading = path.join(root, 'reading');
  const open = fs.open; let swapped = false;
  const opening = t.mock.method(fs, 'open', async (...args) => {
    if (args[0] === summaryIn(reading) && !swapped) {
      swapped = true;
      await fs.rename(args[0], `${args[0]}.old`); await fs.writeFile(args[0], published);
    }
    return open.apply(fs, args);
  });
  const read = await importIntoLibrary(pkg, reading, { link: async (_, target) => {
    await fs.writeFile(target, ''); failing('EEXIST');
  } });
  opening.mock.restore();
  assert.ok(swapped);
  assert.equal(read.duplicate, true);

  // Nothing happened, but the volume gives a moved file a new number.
  const renumbered = await importIntoLibrary(pkg, path.join(root, 'renumbered'), {
    link: async () => failing('EPERM'),
    rename: async (from, to) => { await fs.copyFile(from, to); await fs.unlink(from); },
  });
  assert.equal(renumbered.duplicate, false);

  // It put its own import in place of this stalled one, which then publishes
  // that: the same meeting is a duplicate, another version a conflict.
  for (const digest of [pkg.manifest.contentDigest, '0'.repeat(64)]) {
    const theirs = JSON.parse(published); theirs.steno_transfer.contentDigest = digest;
    const stalled = path.join(root, `stalled-${digest.slice(0, 4)}`);
    const importing = importIntoLibrary(pkg, stalled, { link: async (staged, target) => {
      await fs.rename(staged, `${staged}.old`); await fs.writeFile(staged, JSON.stringify(theirs));
      return fs.link(staged, target);
    } });
    if (digest === pkg.manifest.contentDigest) assert.equal((await importing).duplicate, true);
    else await assert.rejects(importing, { code: 'transfer_conflict' });
    const media = path.join(stalled, '.meeting-transfer', path.basename(summaryIn('')).replace('_summary.json', ''));
    assert.deepEqual((await fs.readdir(media)).sort(), ['meeting.json.old', 'track-1.caf']);
  }

  // Whatever is there instead of a readable meeting is no success.
  const unreadable = path.join(root, 'unreadable');
  await assert.rejects(importIntoLibrary(pkg, unreadable, { link: async (staged, target) => fs.mkdir(target) }),
    { code: 'unsafe_storage' });
});

test('an import that meets another one of the same meeting reports what happened', async t => {
  const root = await fs.realpath(await setup(t)); // the paths the store itself uses
  const pkg = await readPackage(path.join(__dirname, '..', 'tests', 'fixtures', 'swift-meeting-v1.stenomeeting'));
  t.after(pkg.cleanup);
  const name = `transfer_${pkg.manifest.sourceMeetingID.toLowerCase()}`;
  const paths = output => ({ media: path.join(output, '.meeting-transfer', name), summary: path.join(output, `${name}_summary.json`) });
  const age = async file => { const earlier = new Date(Date.now() - 120000); await fs.utimes(file, earlier, earlier); };

  // Runs `before` ahead of the first matching call, then the real function.
  const once = (method, matches, before) => {
    const real = fs[method]; let done = false;
    const mocked = t.mock.method(fs, method, async (...args) => {
      if (!done && matches(...args)) { done = true; await before(...args); }
      return real.apply(fs, args);
    });
    return () => { assert.ok(done, `${method} was not reached`); mocked.mock.restore(); };
  };

  // The other one finishes while this one copies its audio.
  const finished = path.join(root, 'finished');
  let restore = once('copyFile', () => true, () => importIntoLibrary(pkg, finished));
  assert.equal((await importIntoLibrary(pkg, finished)).duplicate, true);
  restore();
  assert.ok((await fs.readdir(paths(finished).media)).includes('track-1.caf'));

  // The other one moves its audio into place first.
  const taken = path.join(root, 'taken');
  restore = once('rename', (from, to) => to.endsWith(name), async (from, to) => {
    await fs.mkdir(to); await fs.writeFile(path.join(to, 'track-1.caf'), 'theirs');
  });
  await assert.rejects(importIntoLibrary(pkg, taken), { code: 'import_unfinished' });
  restore();
  assert.equal(await fs.readFile(path.join(paths(taken).media, 'track-1.caf'), 'utf8'), 'theirs');

  // Both clear the same interrupted import and the other one is faster.
  const cleared = path.join(root, 'cleared');
  await fs.mkdir(paths(cleared).media, { recursive: true });
  await fs.chmod(path.dirname(paths(cleared).media), 0o700);
  await fs.writeFile(path.join(paths(cleared).media, 'meeting.json'), '{}');
  await age(path.join(paths(cleared).media, 'meeting.json'));
  restore = once('rename', from => from.endsWith(name), from => fs.rm(from, { recursive: true }));
  await assert.rejects(importIntoLibrary(pkg, cleared), { code: 'import_unfinished' });
  restore();
  assert.equal((await importIntoLibrary(pkg, cleared)).duplicate, false);

  // Published, but its staged document could not be removed; then the meeting
  // is deleted and can still be restored.
  const undo = path.join(root, 'undo');
  await importIntoLibrary(pkg, undo);
  const { media, summary } = paths(undo);
  await fs.link(summary, path.join(media, 'meeting.json'));
  const hidden = path.join(undo, 'hidden.json');
  await fs.rename(summary, hidden);
  await age(hidden);
  await assert.rejects(importIntoLibrary(pkg, undo), { code: 'import_unfinished' });
  assert.ok((await fs.readdir(media)).includes('track-1.caf'));

  // Another computer deleted it. An edit has replaced the published file since,
  // so the staged document has no second link any more.
  const staged = path.join(media, 'meeting.json');
  await fs.unlink(staged); await fs.writeFile(staged, '{}'); await age(staged);
  const pending = path.join(undo, '.pending-delete', 'someone');
  await fs.mkdir(pending, { recursive: true });
  await fs.rename(hidden, path.join(pending, path.basename(summary)));
  await assert.rejects(importIntoLibrary(pkg, undo), { code: 'delete_pending' });
  assert.ok((await fs.readdir(media)).includes('track-1.caf'));
  // The same when the deletion comes after the import has looked.
  await fs.rename(path.join(pending, path.basename(summary)), hidden);
  restore = once('rename', from => from === media, () => fs.rename(hidden, path.join(pending, path.basename(summary))));
  await assert.rejects(importIntoLibrary(pkg, undo), { code: 'delete_pending' });
  restore();
  assert.ok((await fs.readdir(media)).includes('track-1.caf'));
  await fs.rm(pending, { recursive: true });
  await fs.writeFile(path.join(path.dirname(pending), '.DS_Store'), ''); // not a deletion

  // Cleared away between the two looks at an interrupted import, and cleared
  // away from under an import that stalled before publishing.
  restore = once('lstat', file => file === staged, () => fs.rm(media, { recursive: true }));
  assert.equal((await importIntoLibrary(pkg, undo)).duplicate, false);
  restore();
  const gone = path.join(root, 'gone');
  await assert.rejects(importIntoLibrary(pkg, gone, { link: async (from, to) => {
    await fs.rm(path.dirname(from), { recursive: true }); return fs.link(from, to);
  } }), { code: 'import_unfinished' });
  // The same on a volume without hard links, and with the other import already
  // in its place.
  const noLinks = async () => { throw Object.assign(new Error('link'), { code: 'EPERM' }); };
  await assert.rejects(importIntoLibrary(pkg, gone, { link: noLinks, rename: async (from, to) => {
    await fs.rm(path.dirname(from), { recursive: true }); return fs.rename(from, to);
  } }), { code: 'import_unfinished' });
  await assert.rejects(fs.lstat(paths(gone).summary), { code: 'ENOENT' });
  await assert.rejects(importIntoLibrary(pkg, gone, { link: async from => {
    await fs.rename(from, `${from}.old`); await fs.writeFile(from, 'theirs');
    throw Object.assign(new Error('link'), { code: 'ENOENT' });
  } }), { code: 'import_unfinished' });
  assert.equal(await fs.readFile(path.join(paths(gone).media, 'meeting.json'), 'utf8'), 'theirs');
  await fs.unlink(summary); await fs.writeFile(staged, '{}');

  // Deleted while the audio is being copied: said so, not called a conflict.
  await fs.unlink(path.join(media, 'meeting.json'));
  const deleted = () => { throw Object.assign(new Error('deleted'), { code: 'delete_pending' }); };
  await assert.rejects(importIntoLibrary(pkg, undo, { beforePublish: deleted }), { code: 'delete_pending' });
  assert.ok((await fs.readdir(media)).includes('track-1.caf'));
});

test('other hard-link failures are not mistaken for a missing feature', async t => {
  const root = await setup(t);
  const output = path.join(root, 'output');
  const pkg = await packageAt(t, root, 'linkfail', fixture());
  const failing = async () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); };
  await assert.rejects(importIntoLibrary(pkg, output, { link: failing }), { code: 'EIO' });
  assert.deepEqual((await fs.readdir(output)).filter(name => !name.startsWith('.')), []);
});

test('the launch sweep removes only abandoned export scratch, never through a link', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'steno-sweep-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'meeting-transfer');
  const elsewhere = path.join(base, 'elsewhere');
  await fs.mkdir(path.join(root, 'export-audio-Ab12Cd'), { recursive: true });
  await fs.mkdir(path.join(root, 'import-audio-Mn78Op'));
  await fs.mkdir(path.join(root, 'audio-backup'));
  await fs.mkdir(path.join(elsewhere, 'export-audio-Ab12Cd'), { recursive: true });
  await fs.writeFile(path.join(root, 'export-audio-Ab12Cd', 'track.caf'), 'x');
  await fs.writeFile(path.join(root, 'export-audio-Ef34Gh'), 'a file, not scratch');
  await fs.symlink(elsewhere, path.join(root, 'export-audio-Ij56Kl'), 'junction');
  sweepTransferScratch(root);
  assert.deepEqual((await fs.readdir(root)).sort(), ['audio-backup', 'export-audio-Ef34Gh', 'export-audio-Ij56Kl']);
  const link = path.join(base, 'linked');
  await fs.symlink(elsewhere, link, 'junction');
  sweepTransferScratch(link);
  assert.deepEqual(await fs.readdir(elsewhere), ['export-audio-Ab12Cd']);
  sweepTransferScratch(path.join(base, 'missing'));
});

test('the library sweep removes only day-old copies of imports that never got to publish', async t => {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'steno-sweep-'));
  t.after(() => fs.rm(output, { recursive: true, force: true }));
  const root = path.join(output, '.meeting-transfer');
  const now = Date.now();
  const put = async (name, files, ageHours) => {
    const directory = path.join(root, name);
    await fs.mkdir(directory, { recursive: true });
    const when = new Date(now - ageHours * 3600 * 1000);
    for (const file of files) {
      await fs.writeFile(path.join(directory, file), 'x');
      await fs.utimes(path.join(directory, file), when, when);
    }
    await fs.utimes(directory, when, when);
  };
  await put('import-Old001', ['track-1.caf', 'meeting.json'], 25);
  await put('import-Old002', [], 25);
  await put('import-New001', ['track-1.caf'], 23);
  await put('import-Aside1', [], 25);
  await fs.mkdir(path.join(root, 'import-Aside1', 'media'));
  await fs.writeFile(path.join(root, 'import-Aside1', 'media', 'track-1.caf'), 'x');
  await fs.utimes(path.join(root, 'import-Aside1'), new Date(0), new Date(0));
  await put('transfer_11111111-2222-4333-8444-555555555555', ['track-1.caf'], 25);
  await sweepAbandonedImports(output, now);
  assert.deepEqual((await fs.readdir(root)).sort(),
    ['import-Aside1', 'import-New001', 'transfer_11111111-2222-4333-8444-555555555555']);
  await sweepAbandonedImports(path.join(output, 'missing'));
});
