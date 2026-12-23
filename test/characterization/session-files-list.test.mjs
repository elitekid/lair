// Capture existing list-session-files behavior for the full file view.
// Use the real backend and SQLite without engine runs or external connections. Record baselines with LAIR_CHAR_RECORD=1.
//
// Scenarios
//   1. Call set-workspace, add files and create sessions A and B with engine 'codex' and model 'char-model'.
//      Stop the backend, insert a completed request for A directly into SQLite turns as in the search scenario, then restart.
//      Include two results (changed and mentioned) and two checkpoint changes (one overlapping result and one checkpoint-only file).
//      Import shared-a1.txt and a2.txt as text and refs/shared-ref.txt and refs/ref-two.md as files into A. Import shared-b1.txt and refs/b-ref.md into B.
//      Wait 20 ms between attachments for stable createdAt order. import-text archives copies and import-files references originals.
//   2. a-all lists A without filters.
//   3. all-sessions uses null sessionId without filters. No copied requests belong to originals, so archive hiding is untested.
//   4. query-shared searches all sessions for 'shared'.
//   5. a-source-attachment and a-source-result filter A by source.
//   6. a-kind-doc and a-kind-code filter A by kind.
//   7. a-broken repeats the query after removing refs/ref-two.md from disk (broken 1, problem missing).
//   8. a-hide-broken sets hideBroken true in the same state.
//   9. a-since-unchanged uses the stamp from step 7 as since and expects unchanged.
//  10. a-since-changed imports refs/ref-three.json into A and reuses since. The new stamp triggers a full check.
//  11. all-after-delete-b lists all sessions after delete-session for B. A query scoped to B returns deleted.
//
// Coverage limits
//   - Engine results, generated images and steer or queue attachments require an engine or a running session.
//     Seed result and checkpoint changes directly in a request row to simulate execution.
//   - Outside-workspace labels, sensitive locations and denied access require outside paths or permission changes.
//   - Other scenarios cover forRestart and unused queries.
//   - Testing truncation at 1000 requires a thousand files.
// Normalize session and attachment IDs, at, createdAt, mtime and temporary paths. Replace at manually with '<t>' because its name bypasses normalization.
// Alias stamps as <stamp-N> in encounter order to preserve equality and keep response item order.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test('K1 파일함 전체 파일 목록', async () => {
  await withSession(async session => {
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    // Alias stamps in encounter order to preserve only equality.
    const stamps = new Map();
    const stampName = (value) => {
      if (typeof value !== 'string') return value;
      if (!stamps.has(value)) stamps.set(value, `<stamp-${stamps.size + 1}>`);
      return stamps.get(value);
    };
    const list = async (label, sessionId, filter) => {
      const request = { kind: 'list-session-files', sessionId, filter };
      const response = await session.raw(request);
      const shownRequest = filter && typeof filter.since === 'string' ? { ...request, filter: { ...filter, since: stampName(filter.since) } } : request;
      let shown = response;
      if (response.value && typeof response.value === 'object') {
        shown = { ...response, value: { ...response.value } };
        if (typeof shown.value.stamp === 'string') shown.value.stamp = stampName(shown.value.stamp);
        if (typeof shown.value.at === 'string') shown.value.at = '<t>';
      }
      session.steps.push({ step: label, request: session.normalizer.normalize(shownRequest, `${label}.request`), response: session.normalizer.normalize(shown, label) });
      return response;
    };

    // 1. Set up the workspace, files and sessions.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    for (const folder of ['refs', 'out', 'src']) mkdirSync(join(work, folder));
    const write = (relative, text) => writeFileSync(join(work, relative), text);
    write('refs/shared-ref.txt', '공통 낱말 참조 파일\n');
    write('refs/ref-two.md', '둘째 참조 파일\n');
    write('refs/ref-three.json', '{"three":3}\n');
    write('refs/b-ref.md', 'B 의 참조 파일\n');
    write('out/report.md', '# 보고서\n');
    write('out/notes.md', '# 메모\n');
    write('src/changed.js', 'export const changed = true;\n');
    const create = async (label) => {
      const id = must(await session.raw({ kind: 'create-session', projectPath: work, engine: 'codex', model: 'char-model' }), label).session?.id;
      assert.equal(typeof id, 'string', label);
      session.normalizer.text(id);
      return id;
    };
    const sessionA = await create('create-session-a');
    const sessionB = await create('create-session-b');

    // Insert a request row directly for results and checkpoint changes without running an engine.
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      const seeded = { id: uid(1), prompt: '보고서를 만들어 줘', status: 'completed', reply: '만들었어', progress: '', usage: null, attachments: [],
        createdAt: iso(1), completedAt: iso(2),
        resultFiles: [{ path: join(work, 'out', 'report.md'), source: 'changed' }, { path: join(work, 'out', 'notes.md'), source: 'mentioned' }],
        checkpoint: { key: work, dir: work, files: [
          { path: join(work, 'out', 'report.md'), kind: 'added', source: 'both' },
          { path: join(work, 'src', 'changed.js'), kind: 'modified', source: 'observed' },
        ] } };
      db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)').run(sessionA, 0, seeded.id, JSON.stringify(seeded));
    } finally { db.close(); }
    await session.start();

    // Mix attachment names, original references and archived copies with brief delays.
    const pending = (value) => value?.session?.pendingAttachments ?? [];
    const addText = async (label, sessionId, name) => {
      const list1 = pending(must(await session.raw({ kind: 'import-text', sessionId, name, text: `${name} 내용\n` }), label));
      assert.ok(list1.some(item => item.name === name), `${label}: 대기 첨부에 ${name} 이 있어야 해`);
      await sleep(20);
    };
    const addFile = async (label, sessionId, relative) => {
      const list1 = pending(must(await session.raw({ kind: 'import-files', sessionId, paths: [join(work, relative)] }), label));
      assert.ok(list1.length > 0, `${label}: 대기 첨부가 있어야 해`);
      await sleep(20);
    };
    await addText('import-text-a1', sessionA, 'shared-a1.txt');
    await addText('import-text-a2', sessionA, 'a2.txt');
    await addFile('import-files-a1', sessionA, 'refs/shared-ref.txt');
    await addFile('import-files-a2', sessionA, 'refs/ref-two.md');
    await addText('import-text-b1', sessionB, 'shared-b1.txt');
    await addFile('import-files-b1', sessionB, 'refs/b-ref.md');

    // 2–6. List and filter files.
    await list('a-all', sessionA, {});
    await list('all-sessions', null, {});
    await list('query-shared', null, { query: 'shared' });
    await list('a-source-attachment', sessionA, { source: 'attachment' });
    await list('a-source-result', sessionA, { source: 'result' });
    await list('a-kind-doc', sessionA, { kind: 'doc' });
    await list('a-kind-code', sessionA, { kind: 'code' });

    // 7–8. After deleting the referenced original
    rmSync(join(work, 'refs', 'ref-two.md'));
    const broken = await list('a-broken', sessionA, {});
    await list('a-hide-broken', sessionA, { hideBroken: true });
    const since = must(broken, 'a-broken').stamp;
    assert.equal(typeof since, 'string', 'a-broken: stamp 가 있어야 해');

    // 9–10. since
    await list('a-since-unchanged', sessionA, { since });
    await addFile('import-files-a3', sessionA, 'refs/ref-three.json');
    await list('a-since-changed', sessionA, { since });

    // 11. After deleting B
    must(await session.raw({ kind: 'delete-session', sessionId: sessionB }), 'delete-session-b');
    await list('all-after-delete-b', null, {});
    await list('b-after-delete', sessionB, {});

    checkBaseline('K1-session-files-list', { steps: session.steps });
  });
});
