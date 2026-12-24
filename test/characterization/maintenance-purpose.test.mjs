// Coverage excludes prepareLiveRestore (requires a backup directory and restart), the management socket (src/server/data-life.ts),
// automatic maintenance lease expiry (no clock control) and counts during runs, delegation or exports (only idle zeros are checked).
// No engine runs, external connections or networking. All files stay under the temporary root.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, makeSandbox, startBackend, untilClockMoves } from './harness/scenario.mjs';
import { createNormalizer } from './harness/normalize.mjs';

const TURNS = [
  { id: '00000000-0000-4000-8000-000000000001', prompt: '첫 요청입니다', reply: '첫 답입니다' },
  { id: '00000000-0000-4000-8000-000000000002', prompt: '두 번째 요청입니다', reply: '두 번째 답입니다' },
];
const tick = () => untilClockMoves(Date.now());
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();


test('Z3 정비 목적과 거절 조건', async () => {
  const box = await makeSandbox();
  const normalizer = createNormalizer();
  for (const [path, label] of [[box.directory, '<dir>'], [box.root, '<root>']]) {
    normalizer.addLiteral(path, label);
    try { normalizer.addLiteral(realpathSync(path), label); } catch { /* Keep only the original path if missing. */ }
  }
  let backend = null;
  const steps = [];
  const start = async () => { backend = await startBackend({ directory: box.directory, home: box.home, root: box.root }); };
  let failed = false;
  try {
    await start();

    // The maintenance start time is under `since`, which the normalizer does not treat as a time key.
    const maskSince = (value) => Array.isArray(value) ? value.map(maskSince)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, name === 'since' && !Number.isNaN(Date.parse(item)) ? '<t>' : maskSince(item)]))
        : value;
    const show = (value, label) => normalizer.normalize(maskSince(value), label);

    // Record the value or error and code fields for one request.
    // Preserve existing maintenance number aliases, skipping numbers used by removed requests.
    const ids = [5, 7, 10, 12, 14];
    const call = async (label, request, options) => {
      const response = await backend.request(request, options);
      if (request.kind === 'maintenance-start' && response.value?.id) normalizer.addLiteral(response.value.id, `<id-${ids.shift()}>`);
      steps.push({ step: label, request: show(request, `${label}.request`), response: show(response, label) });
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const rejected = (response, label) => {
      assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
    };

    // 1. Set up one project, one session and two completed turns.
    const work = join(box.root, 'work');
    mkdirSync(work);
    const workReal = realpathSync(work);
    must(await backend.request({ kind: 'set-workspace', path: workReal }), 'set-workspace');
    const projectPath = join(workReal, 'proj');
    mkdirSync(join(projectPath, '.git'), { recursive: true });
    const projectReal = realpathSync(projectPath);
    const added = must(await backend.request({ kind: 'add-project', path: projectReal }), 'add-project');
    const project = added.projects.find(item => item.path === projectReal);
    assert.ok(project, '프로젝트가 스냅숏에 있어야 해');
    const projectId = project.id;
    const created = must(await backend.request({ kind: 'create-session', projectPath: projectReal, projectId, engine: 'codex', model: 'char-model' }), 'create-session');
    const sessionId = created.session?.id;
    assert.equal(typeof sessionId, 'string', '대화 번호');
    const legend = show({ session: sessionId, turns: TURNS.map(turn => turn.id) }, 'legend');

    await backend.close();
    const db = new DatabaseSync(join(box.directory, 'lair.sqlite'));
    try {
      const insert = db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)');
      TURNS.forEach((item, position) => {
        const turn = { id: item.id, prompt: item.prompt, status: 'completed', reply: item.reply, progress: '', usage: null, attachments: [],
          createdAt: iso(position * 2), completedAt: iso(position * 2 + 1) };
        insert.run(sessionId, position, item.id, JSON.stringify(turn));
      });
    } finally { db.close(); }
    await start();


    const remote = { remote: true };
    const restoreStart = { kind: 'maintenance-start', reason: '기록 복원', stopRunning: false, purpose: 'restore' };

    const normal = must(await call('normal-maintenance-start', { kind: 'maintenance-start', reason: '서버 갱신', stopRunning: false }), 'normal-maintenance-start');
    must(await call('normal-maintenance-status', { kind: 'maintenance-status', maintenanceId: normal.id }), 'normal-maintenance-status');
    must(await call('normal-maintenance-cancel', { kind: 'maintenance-cancel', maintenanceId: normal.id }), 'normal-maintenance-cancel');
    await tick();

    const restore = must(await call('restore-maintenance-start', restoreStart), 'restore-maintenance-start');
    must(await call('restore-maintenance-cancel', { kind: 'maintenance-cancel', maintenanceId: restore.id }), 'restore-maintenance-cancel');
    await tick();

    rejected(await call('remote-maintenance-start-rejected', restoreStart, remote), 'remote-maintenance-start-rejected');
    await tick();

    const first = must(await call('duplicate-first-start', { kind: 'maintenance-start', reason: '서버 갱신', stopRunning: false }), 'duplicate-first-start');
    rejected(await call('duplicate-second-start-rejected', restoreStart), 'duplicate-second-start-rejected');
    must(await call('duplicate-cancel', { kind: 'maintenance-cancel', maintenanceId: first.id }), 'duplicate-cancel');
    await tick();

    const purposeOnly = must(await call('purpose-only-start', { kind: 'maintenance-start', reason: '서버 갱신', stopRunning: false, purpose: 'restore' }), 'purpose-only-start');
    must(await call('purpose-only-cancel', { kind: 'maintenance-cancel', maintenanceId: purposeOnly.id }), 'purpose-only-cancel');
    await tick();
    const reasonOnly = must(await call('reason-only-start', { kind: 'maintenance-start', reason: '기록 복원', stopRunning: false }), 'reason-only-start');
    must(await call('reason-only-cancel', { kind: 'maintenance-cancel', maintenanceId: reasonOnly.id }), 'reason-only-cancel');
    await tick();

    assert.equal(steps.length, 13, `단계 수: ${steps.length}`);
    checkBaseline('Z3-maintenance-purpose', { legend, steps });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { if (backend) await backend.close(); } catch (error) { if (!failed) throw error; } finally { await box.remove(); }
  }
});
