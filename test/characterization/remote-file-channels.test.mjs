// Record server results and backend kinds for picking, two watch channels and upload confirmation, covering invalid arguments, real paths, the 31-grant limit, subscriptions, retries and failures.
// Use only dist/char/gate-entry.cjs and the backend worker port. Alias variable values such as attachment IDs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { createGateHarness, DEVICES } from './harness/gate.mjs';

const MISSING_SESSION = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const UPLOAD_OK = '11111111-1111-4111-8111-111111111111';
const UPLOAD_MISSING_FILE = '22222222-2222-4222-8222-222222222222';
const UPLOAD_NO_SESSION = '33333333-3333-4333-8333-333333333333';
const DEVICE = 'full';

test('G3 서버판 고르기·감시·올리기 확정', async () => {
  await withSession(async session => {
    const gate = createGateHarness({ backend: { request: session.raw }, dataDirectory: session.directory });
    const deviceId = DEVICES[DEVICE].deviceId;
    const rows = [];
    const record = (label, outcome, extra = {}) => rows.push({ label, ...outcome, ...extra });
    const call = (channel, args) => gate.call(DEVICE, channel, args, { value: true });
    const folder = (name) => {
      mkdirSync(join(session.root, name), { recursive: true });
      return realpathSync(join(session.root, name));
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };

    // --- Reject invalid picker arguments and verify real paths ---
    const plainFolder = folder('pick-folder');
    const plainFile = join(plainFolder, 'a.txt');
    writeFileSync(plainFile, '고를 파일\n');
    const linked = join(session.root, 'pick-link');
    symlinkSync(plainFolder, linked);
    record('pick:relative-path', await call('remote:pick', [{ path: 'relative/folder', purpose: 'backup' }]));
    record('pick:bad-purpose', await call('remote:pick', [{ path: plainFolder, purpose: '없는-목적' }]));
    record('pick:no-args', await call('remote:pick', []));
    record('pick:folder-missing', await call('remote:pick', [{ path: join(session.root, '없는-폴더'), purpose: 'backup' }]));
    record('pick:files-on-folder', await call('remote:pick', [{ path: plainFolder, purpose: 'files' }]));
    record('pick:folder-on-file', await call('remote:pick', [{ path: plainFile, purpose: 'backup' }]));
    record('pick:files', await call('remote:pick', [{ path: plainFile, purpose: 'files' }]));
    record('pick:through-link', await call('remote:pick', [{ path: linked, purpose: 'backup' }]));
    record('pick:new-chat-outside-workspace', await call('remote:pick', [{ path: plainFolder, purpose: 'new-chat' }]));

    // --- The first directory survives 31 more picks and drops out on the next pick ---
    const first = folder('limit-first');
    assert.equal((await call('remote:pick', [{ path: first, purpose: 'import' }])).ok, true);
    record('limit:first-not-picked-yet', await call('remote:import-inspect', [{ folder: folder('limit-never') }]));
    const others = [];
    for (let index = 0; index < 32; index += 1) others.push(folder(`limit-other-${index}`));
    for (let index = 0; index < 31; index += 1) {
      const outcome = await call('remote:pick', [{ path: others[index], purpose: 'import' }]);
      assert.equal(outcome.ok, true, `pick other ${index}: ${outcome.error}`);
    }
    record('limit:first-after-31-more', await call('remote:import-inspect', [{ folder: first }]));
    assert.equal((await call('remote:pick', [{ path: others[31], purpose: 'import' }])).ok, true);
    record('limit:first-after-32-more', await call('remote:import-inspect', [{ folder: first }]));
    record('limit:latest-after-32-more', await call('remote:import-inspect', [{ folder: others[31] }]));

    // --- Both watch channels ---
    const work = folder('work');
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    writeFileSync(join(work, 'watched.txt'), '감시할 파일\n');
    record('watch-workspace:null', await call('lair:watch-workspace', [null]));
    record('watch-workspace:folder', await call('lair:watch-workspace', [{ folder: work }]));
    record('watch-workspace:bad', await call('lair:watch-workspace', ['문자열']));
    record('watch-file:null', await call('lair:watch-file', [null]));
    record('watch-file:file', await call('lair:watch-file', [{ folder: work, path: 'watched.txt' }]));
    record('watch-file:bad', await call('lair:watch-file', [42]));

    // --- Confirm uploads ---
    const created = must(await session.raw({ kind: 'create-session', projectPath: work, engine: 'codex', model: 'char-model' }), 'create-session');
    const sessionId = created.session?.id;
    assert.equal(typeof sessionId, 'string');
    const uploaded = (uploadId, name, body) => {
      const dir = join(session.directory, 'remote', 'uploads', deviceId, uploadId, 'file');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), body);
    };
    uploaded(UPLOAD_OK, 'note.txt', '올린 파일 본문\n');
    uploaded(UPLOAD_NO_SESSION, 'note.txt', '대화 없는 올리기\n');
    record('commit:no-args', await call('internal:commit-upload', []));
    record('commit:bad-id', await call('internal:commit-upload', [{ sessionId, uploadId: 'x', name: 'note.txt' }]));
    record('commit:dot-name', await call('internal:commit-upload', [{ sessionId, uploadId: UPLOAD_OK, name: '.hidden' }]));
    record('commit:path-name', await call('internal:commit-upload', [{ sessionId, uploadId: UPLOAD_OK, name: 'a/note.txt' }]));
    record('commit:no-name', await call('internal:commit-upload', [{ sessionId, uploadId: UPLOAD_OK }]));
    record('commit:missing-session', await call('internal:commit-upload', [{ sessionId: MISSING_SESSION, uploadId: UPLOAD_NO_SESSION, name: 'note.txt' }]));
    record('commit:missing-file', await call('internal:commit-upload', [{ sessionId, uploadId: UPLOAD_MISSING_FILE, name: 'note.txt' }]));
    const firstCommit = await call('internal:commit-upload', [{ sessionId, uploadId: UPLOAD_OK, name: 'note.txt' }]);
    assert.equal(firstCommit.ok, true, `commit: ${firstCommit.error}`);
    record('commit:first', firstCommit);
    const again = await call('internal:commit-upload', [{ sessionId, uploadId: UPLOAD_OK, name: 'note.txt' }]);
    assert.equal(again.ok, true, `commit again: ${again.error}`);
    assert.equal(again.value.attachmentId, firstCommit.value.attachmentId, '다시 확정하면 앞서 만든 첨부 번호를 돌려준다');
    record('commit:again', again);
    const pending = must(await session.raw({ kind: 'snapshot', sessionId }), 'snapshot').session?.pendingAttachments ?? [];
    record('commit:pending-after', { ok: true }, { pending: pending.map(item => ({ id: item.id, name: item.name, mode: item.mode, size: item.size })) });

    await session.close();
    const table = session.normalizer.normalize(rows, 'remote-file-channels');
    assert.ok(table.length > 25);
    checkBaseline('G3-remote-file-channels', { table });
  });
});
