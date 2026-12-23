// Record per-file failures from remove-unused-files and rejection messages from undo-delete-session.
// Use the real backend and SQLite without engines or external access.
//
// Scenarios
//   1. Set the workspace and create sessions A and B. Use import-text to attach pending archived copies of a.txt to A and b.txt, c.txt and d.txt to B.
//   2. unused-in-use keeps A's pending attachment because the session uses it.
//   3. unused-missing uses missing session and attachment IDs for an already absent copy.
//   4. Delete B, retaining deleted-session copy records. Get its three attachment IDs from the unused list in list-session-files.
//   5. unused-shapes adds extra.txt beside b.txt to block deletion, then attempts all three deletions together and checks remaining copies on disk.
//   6. undo-after-cleanup fails because the session's copies were removed.
//   7. undo-unknown-session reports expiry for an ID never deleted.
//   8. undo-expired-other creates and deletes C. Undoing A reports expiry because C now occupies the undo slot.
//
// Coverage limits
//   - Attachment preparation rejection requires timing the test cannot reproduce.
//   - Undo during shutdown, save errors, backups, imports, cleanup or account rejection requires unavailable timing or state.
//   - removeCopy refusals for changed layout, nonregular files or moved paths require specific timing or special files.
//   - A copy name mismatch cannot be triggered because removeUnusedFiles prefers record?.name over the supplied name for deleted-session records.
//     All B copies have records, so a different supplied name has no effect. Delete c.txt normally like d.txt.
// Normalize variable session IDs, attachment IDs and temporary paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

// Missing IDs with fixed UUID v4 syntax
const GONE_SESSION = '00000000-0000-4000-8000-0000000000a1';
const GONE_ATTACHMENT = '00000000-0000-4000-8000-0000000000a2';
const NEVER_DELETED = '00000000-0000-4000-8000-0000000000a3';

test('J4 미사용 사본 정리·삭제 되돌리기', async () => {
  await withSession(async session => {
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const disk = [];

    // 1. Set up sessions.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    const create = async (label) => {
      const id = must(await session.raw({ kind: 'create-session', projectPath: work, engine: 'codex', model: 'char-model' }), label).session?.id;
      assert.equal(typeof id, 'string', label);
      session.normalizer.text(id);
      return id;
    };
    const sessionA = await create('create-session-a');
    const sessionB = await create('create-session-b');
    // import-files references workspace originals without copying. import-text creates archived copies.
    const pending = (value) => value?.session?.pendingAttachments ?? [];
    const importTexts = async (label, sessionId, names) => {
      let list = [];
      for (const name of names) list = pending(must(await session.raw({ kind: 'import-text', sessionId, name, text: `${name} 내용\n` }), `${label}-${name}`));
      assert.equal(list.length, names.length, label);
      for (const item of list) {
        assert.equal(item.mode, 'copy', label);
        session.normalizer.text(item.id);
      }
      return list;
    };
    const attachA = await importTexts('import-text-a', sessionA, ['a.txt']);
    await importTexts('import-text-b', sessionB, ['b.txt', 'c.txt', 'd.txt']);

    // 2. Copy in use by a session
    const inUse = await session.call('unused-in-use', { kind: 'remove-unused-files',
      targets: [{ sessionId: sessionA, attachmentId: attachA[0].id, name: attachA[0].name }] });
    assert.equal(inUse.error, undefined, `unused-in-use: ${inUse.error}`);
    assert.equal(inUse.value.failed.length, 1);
    assert.equal(inUse.value.removed, 0);

    // 3. Missing copy
    await session.call('unused-missing', { kind: 'remove-unused-files',
      targets: [{ sessionId: GONE_SESSION, attachmentId: GONE_ATTACHMENT, name: 'gone.txt' }] });

    // 4. Delete B and find its copies in the unused list.
    must(await session.raw({ kind: 'delete-session', sessionId: sessionB }), 'delete-session-b');
    const listed = must(await session.raw({ kind: 'list-session-files', filter: { unused: true } }), 'list-unused');
    const copies = (listed.items ?? []).filter(item => item.sessionId === sessionB);
    assert.equal(copies.length, 3, 'B 의 미사용 사본이 셋이어야 해');
    const copyOf = (name) => {
      const item = copies.find(entry => entry.name === name);
      assert.ok(item, `${name} 사본이 목록에 있어야 해`);
      return item;
    };
    const b = copyOf('b.txt');
    const c = copyOf('c.txt');
    const d = copyOf('d.txt');
    const copyDirectory = (item) => join(session.directory, 'attachments', sessionB, item.attachmentId);

    // 5. Add another file beside b.txt to trigger a layout rejection.
    writeFileSync(join(copyDirectory(b), 'extra.txt'), '끼어든 파일\n');
    const target = (item) => ({ sessionId: sessionB, attachmentId: item.attachmentId, name: item.name });
    await session.call('unused-shapes', { kind: 'remove-unused-files', targets: [target(b), target(c), target(d)] });
    for (const item of [b, c, d]) {
      const path = join(copyDirectory(item), item.name);
      disk.push({ step: `disk-${item.name}`, exists: existsSync(path) });
    }
    disk.push({ step: 'disk-b-extra', exists: existsSync(join(copyDirectory(b), 'extra.txt')) });

    // 6. A session cannot be restored after cleaning up copies.
    await session.call('undo-after-cleanup', { kind: 'undo-delete-session', sessionId: sessionB });

    // 7. ID never deleted
    await session.call('undo-unknown-session', { kind: 'undo-delete-session', sessionId: NEVER_DELETED });

    // 8. Deleting another session replaces the undo slot.
    const sessionC = await create('create-session-c');
    must(await session.raw({ kind: 'delete-session', sessionId: sessionC }), 'delete-session-c');
    await session.call('undo-expired-other', { kind: 'undo-delete-session', sessionId: sessionA });

    // 9. Baseline
    checkBaseline('J4-unused-undo', { steps: session.steps, disk });
  });
});
