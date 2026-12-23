// Record the 16-attachment cap (17 imports, one more after 16 pending, 17 workspace files) and stored write delegation limits (41 operations trimmed to 40, 3000 changed files accepted, 3001 discarded).
// Preserve these results when consolidating duplicate constants. Record response errors and counts, asserting only success or rejection and counts.
// No engine runs or external HTTP. Record baselines with LAIR_CHAR_RECORD=1 before changing the implementation.
//
// Scenarios
//   1. Run set-workspace and create-session once for attachments and three more times for 41 operations, 3000 changed files and 3001 changed files.
//   2. Reject 17 imports and accept 16, leaving 16 pending attachments.
//   3. With 16 pending, reject one more import-files item, import-text and import-image.
//   4. Reject 17 files in attach-workspace-files.
//   5. Close the backend, insert write delegations directly into SQLite sessions.record, restart and read the snapshot.
//      Mark delegations completed to bypass startup recovery. Omit turn rows because turnId appears to require only format validation. Record any rejection.
//      All 41 operations are apply and done with no files or final outcome. Trimming should drop the first entry. Record the surviving IDs.
// Preserve the storage format. Normalize variable session IDs and temporary paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { injectDelegations } from './harness/delegations.mjs';

// Hand-coded 1x1 PNG.
const PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const DELEGATION = uid(100);
const TURN = uid(101);
const ATTEMPT = uid(102);
const OP = (n) => uid(1000 + n);
const FILE_COUNT = 17;

test('Z2 첨부·쓰기 위임 한도', async () => {
  await withSession(async session => {
    const record = (label, request, shown) => session.steps.push({
      step: label,
      request: session.normalizer.normalize(request, `${label}.request`),
      response: session.normalizer.normalize(shown, label),
    });
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const pendingNames = (value) => (value?.session?.pendingAttachments ?? []).map(item => item.name);
    const outcome = (response) => ('error' in response
      ? { error: response.error, code: response.code ?? null }
      : { ok: true, pending: pendingNames(response.value).length });
    // Record success, refusal or exception and the pending count. Keep only request kind and count to omit lengthy path lists.
    const step = async (label, request, shownRequest) => {
      let response;
      try { response = await session.raw(request); } catch (error) {
        record(label, shownRequest, { threw: String(error?.message ?? error).split('\n')[0] });
        return null;
      }
      record(label, shownRequest, outcome(response));
      return response;
    };

    // 1. Set up the workspace and sessions without running engines.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    const create = async (label) => {
      const id = must(await session.raw({ kind: 'create-session', projectPath: work, engine: 'codex', model: 'char-model' }), label).session?.id;
      assert.equal(typeof id, 'string', label);
      session.normalizer.text(id);
      return id;
    };
    const sessionId = await create('create-session-attach');
    const ids = {
      ops41: await create('create-session-ops41'),
      files3000: await create('create-session-files3000'),
      files3001: await create('create-session-files3001'),
    };
    // Create 17 small text files in the workspace.
    mkdirSync(join(work, 'files'));
    const paths = [];
    for (let n = 1; n <= FILE_COUNT; n += 1) {
      const path = join(realpathSync(join(work, 'files')), `f${String(n).padStart(2, '0')}.txt`);
      writeFileSync(path, `파일 ${n}\n`);
      paths.push(path);
    }

    // 2. Reject 17 imports and accept 16.
    const over = await step('import-files-17', { kind: 'import-files', sessionId, paths }, { kind: 'import-files', count: paths.length });
    assert.ok(over && 'error' in over, '17개 가져오기는 거절돼야 해');
    const sixteen = await step('import-files-16', { kind: 'import-files', sessionId, paths: paths.slice(0, 16) }, { kind: 'import-files', count: 16 });
    assert.ok(sixteen && !('error' in sixteen), '16개 가져오기는 성공해야 해');
    assert.equal(pendingNames(sixteen.value).length, 16);

    // 3. Add one attachment to a session with 16 pending.
    const one = await step('import-files-one-more', { kind: 'import-files', sessionId, paths: [paths[16]] }, { kind: 'import-files', count: 1 });
    assert.ok(one && 'error' in one, '대기 16개 뒤 하나 더는 거절돼야 해');
    const text = await step('import-text-one-more', { kind: 'import-text', sessionId, name: 'more.txt', text: '글 첨부' }, { kind: 'import-text', name: 'more.txt' });
    assert.ok(text && 'error' in text, '대기 16개 뒤 글 첨부는 거절돼야 해');
    const image = await step('import-image-one-more', { kind: 'import-image', sessionId, bytes: PNG, name: 'more.png' }, { kind: 'import-image', name: 'more.png', size: PNG.length });
    assert.ok(image && 'error' in image, '대기 16개 뒤 그림 첨부는 거절돼야 해');
    const afterPending = must(await session.raw({ kind: 'snapshot', sessionId }), 'snapshot-pending');
    record('pending-after-rejects', { kind: 'snapshot' }, { pending: pendingNames(afterPending) });
    assert.equal(pendingNames(afterPending).length, 16);

    // 4. Reject 17 workspace attachments.
    const workspace = await step('attach-workspace-files-17', { kind: 'attach-workspace-files', sessionId, paths }, { kind: 'attach-workspace-files', count: paths.length });
    assert.ok(workspace && 'error' in workspace, '작업 폴더 첨부 17개는 거절돼야 해');

    // 5. Close the backend, insert write delegations into SQLite and reopen to check trimming.
    await session.close();
    const attempt = (fileCount) => ({
      id: ATTEMPT, index: 1, engine: 'claude', model: 'char-model', status: 'completed', startedAt: iso(1), completedAt: iso(2),
      ...(fileCount === null ? {} : { files: Array.from({ length: fileCount }, (_, n) => ({ path: `f${n}.txt`, kind: 'added' })) }),
    });
    const delegation = (fileCount, opCount) => ({
      id: DELEGATION, turnId: TURN, mode: 'write', engine: 'claude', model: 'char-model', directory: work, task: '한도 확인',
      status: 'completed', createdAt: iso(1), completedAt: iso(2), result: '결과',
      write: {
        root: work, git: false, scopeRel: '', startRel: '', attemptsRequested: 1, attempts: [attempt(fileCount)],
        ...(opCount === null ? {} : { ops: Array.from({ length: opCount }, (_, n) => ({ id: OP(n + 1), kind: 'apply', attemptId: ATTEMPT, stage: 'done', startedAt: iso(3), files: [] })) }),
      },
    });
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      db.exec('PRAGMA busy_timeout=3000;');
      const put = (id, item) => {
        const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(id);
        assert.ok(row, '대화 행이 있어야 해');
        injectDelegations(db, id, [item]);
      };
      put(ids.ops41, delegation(null, 41));
      put(ids.files3000, delegation(3000, null));
      put(ids.files3001, delegation(3001, null));
    } finally { db.close(); }
    await session.start();
    for (const [name, id] of Object.entries(ids)) {
      const response = await session.raw({ kind: 'snapshot', sessionId: id });
      if ('error' in response) { record(`stored-${name}`, { kind: 'snapshot', sessionId: id }, { error: response.error, code: response.code ?? null }); continue; }
      const found = response.value?.session;
      const list = found?.delegations ?? [];
      const item = list.find(entry => entry.id === DELEGATION);
      record(`stored-${name}`, { kind: 'snapshot', sessionId: id }, {
        sessionKept: found?.id === id,
        delegationCount: list.length,
        delegationKept: item !== undefined,
        attemptCount: item?.write?.attempts?.length ?? null,
        attemptFiles: item?.write?.attempts?.[0]?.files?.length ?? null,
        opCount: item?.write?.ops?.length ?? null,
        // Record surviving operation IDs (n in OP(n)), endpoints and whether IDs are consecutive.
        opNumbers: item?.write?.ops ? item.write.ops.map(op => Number(String(op.id).slice(-12)) - 1000) : null,
      });
    }

    await session.close();
    session.assertTimes();
    checkBaseline('Z2-attach-write-limits', { steps: session.steps });
  });
});
