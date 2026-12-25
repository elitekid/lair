// Check export-file results and copies at selected destinations. Reject relative paths, numbers, empty strings, NUL and oversized paths,
// existing files, missing directories, file components in directory paths, files outside the workspace for remote saves (insideOnly) and remote origins.
// Check source open failures for missing files, directories, links and unreadable files (permissions matter only under ordinary user privileges).
// Send export-file and export-note together in both orders. Only the first writes because the lock blocks the second.
// Reject remove-unused-files during simultaneous export-file.
// Cleanup completes without waiting, so concurrent export and undo refusals during cleanup cannot be reproduced.
// No engine runs or external connections. All files stay under the temporary root. Fixed contents make size and sha256 stable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const BODY = '사본으로 저장할 글\n둘째 줄\n';
// chmod cannot make a file unreadable on Windows, so that source case is left out there, along with its recorded entries.
const WINDOWS = process.platform === 'win32';
const withoutUnreadable = ({ steps, disk }) => ({
  steps: steps.filter(entry => entry.step !== 'export-source-unreadable'),
  disk: disk.filter(entry => entry.step !== 'disk-export-source-unreadable'),
});

test('J3 사본 저장', async () => {
  await withSession(async session => {
    mkdirSync(join(session.root, 'copy-work'));
    const work = realpathSync(join(session.root, 'copy-work'));
    const set = await session.raw({ kind: 'set-workspace', path: work });
    assert.equal(set.error, undefined, `set-workspace: ${set.error}`);
    writeFileSync(join(work, 'source.txt'), BODY);
    mkdirSync(join(session.root, 'copies'));
    const folder = realpathSync(join(session.root, 'copies'));
    const target = { workspacePath: join(work, 'source.txt') };
    const disk = [];
    const written = (label, path) => disk.push({ step: label, exists: existsSync(path), text: existsSync(path) ? readFileSync(path, 'utf8') : null });

    const first = join(folder, 'copy.txt');
    const copied = await session.call('export-copy', { kind: 'export-file', target, destination: first });
    assert.equal(copied.error, undefined, `export-copy: ${copied.error}`);
    written('disk-export-copy', first);
    const inside = join(folder, 'inside.txt');
    await session.call('export-copy-inside-only', { kind: 'export-file', target, destination: inside, insideOnly: true });
    written('disk-export-copy-inside-only', inside);

    const cases = [
      ['export-relative-destination', { kind: 'export-file', target, destination: 'copies/relative.txt' }],
      ['export-number-destination', { kind: 'export-file', target, destination: 5 }],
      ['export-empty-destination', { kind: 'export-file', target, destination: '' }],
      ['export-nul-destination', { kind: 'export-file', target, destination: join(folder, 'a\0b.txt') }],
      ['export-long-destination', { kind: 'export-file', target, destination: join(folder, 'x'.repeat(32769)) }],
      ['export-existing-destination', { kind: 'export-file', target, destination: first }],
      ['export-missing-folder', { kind: 'export-file', target, destination: join(session.root, 'no-such-folder', 'copy.txt') }],
      ['export-parent-is-file', { kind: 'export-file', target, destination: join(first, 'sub', 'copy.txt') }],
    ];
    for (const [label, request] of cases) await session.call(label, request);
    writeFileSync(join(session.root, 'outside.txt'), BODY);
    const outsideTarget = { workspacePath: join(realpathSync(session.root), 'outside.txt') };
    await session.call('export-inside-only-outside', { kind: 'export-file', target: outsideTarget, destination: join(folder, 'outside-copy.txt'), insideOnly: true });
    written('disk-export-inside-only-outside', join(folder, 'outside-copy.txt'));
    await session.call('export-remote-relative-destination', { kind: 'export-file', target, destination: 'copies/remote.txt' }, { remote: true });

    // Missing, directory, linked and unreadable sources must fail on open and leave the destination untouched.
    mkdirSync(join(work, 'source-folder'));
    symlinkSync(join(work, 'source.txt'), join(work, 'source-link.txt'));
    writeFileSync(join(work, 'source-locked.txt'), BODY);
    chmodSync(join(work, 'source-locked.txt'), 0o000);
    const sources = [
      ['export-source-missing', 'source-gone.txt'],
      ['export-source-folder', 'source-folder'],
      ['export-source-link', 'source-link.txt'],
      ...(WINDOWS ? [] : [['export-source-unreadable', 'source-locked.txt']]),
    ];
    for (const [label, name] of sources) {
      const destination = join(folder, `${label}.txt`);
      await session.call(label, { kind: 'export-file', target: { workspacePath: join(work, name) }, destination });
      written(`disk-${label}`, destination);
    }
    chmodSync(join(work, 'source-locked.txt'), 0o600);

    // File copies and note exports share a save lock.
    const noteId = (await session.raw({ kind: 'note-save', id: null, body: '잠금 시험 메모\n', expectedRevision: 0 })).value.id;
    const lockFile = { kind: 'export-file', target, destination: join(folder, 'lock-file.txt') };
    const lockNote = { kind: 'export-note', id: noteId, destination: join(folder, 'lock-note.md') };
    const [fileFirst, noteSecond] = await Promise.all([session.raw(lockFile), session.raw(lockNote)]);
    assert.equal(fileFirst.error, undefined, '먼저 보낸 사본 저장은 써야 해');
    assert.notEqual(noteSecond.error, undefined, '뒤에 보낸 메모 내보내기는 잠금으로 거절해야 해');
    session.steps.push({ step: 'lock-file-then-note', response: session.normalizer.normalize({ first: fileFirst, second: noteSecond }, 'lock-file-then-note') });
    assert.equal(existsSync(lockNote.destination), false);
    const lockNote2 = { kind: 'export-note', id: noteId, destination: join(folder, 'lock-note-first.md') };
    const lockFile2 = { kind: 'export-file', target, destination: join(folder, 'lock-file-second.txt') };
    const [noteFirst, fileSecond] = await Promise.all([session.raw(lockNote2), session.raw(lockFile2)]);
    assert.equal(noteFirst.error, undefined, '먼저 보낸 메모 내보내기는 써야 해');
    assert.notEqual(fileSecond.error, undefined, '뒤에 보낸 사본 저장은 잠금으로 거절해야 해');
    session.steps.push({ step: 'lock-note-then-file', response: session.normalizer.normalize({ first: noteFirst, second: fileSecond }, 'lock-note-then-file') });
    assert.equal(existsSync(lockFile2.destination), false);
    // Reject unused file cleanup during copying. Lock checks precede target validation.
    const lockFile3 = { kind: 'export-file', target, destination: join(folder, 'lock-file-unused.txt') };
    const unused = { kind: 'remove-unused-files', targets: [{ sessionId: '00000000-0000-4000-8000-000000000001', attachmentId: '00000000-0000-4000-8000-000000000002', name: 'a.txt' }] };
    const [fileThird, unusedSecond] = await Promise.all([session.raw(lockFile3), session.raw(unused)]);
    assert.equal(fileThird.error, undefined, '먼저 보낸 사본 저장은 써야 해');
    session.steps.push({ step: 'lock-file-then-unused', response: session.normalizer.normalize({ first: fileThird, second: unusedSecond }, 'lock-file-then-unused') });
    // Release the lock on completion.
    const after = join(folder, 'after-lock.txt');
    await session.call('export-after-lock', { kind: 'export-file', target, destination: after });
    written('disk-export-after-lock', after);

    checkBaseline('J3-file-copy', { steps: session.steps, disk }, WINDOWS ? withoutUnreadable : undefined);
  });
});
