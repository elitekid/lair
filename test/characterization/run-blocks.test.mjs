// Set one lock reason per session in lockReasonOf order (restart required, workspace issue, retired engine, unknown engine). An unknown outcome does not lock.
// Record snapshot sessionLockReason, sessionRelocatable and steerable, summary lockedReason and its I18n field, global workspace and storage, and rejected sends.
// Stop the backend, edit SQLite sessions and turns and restart. Avoid sends to unlocked sessions because they could run an engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SEND_ID = '33333333-3333-4333-8333-333333333333';
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();

test('I2 대화 실행 차단 조합', async () => {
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

    // Keep only this session's lock fields and global fields because other response fields vary.
    const snap = async (label, sessionId) => {
      const request = { kind: 'snapshot', ...(sessionId ? { sessionId } : {}) };
      const response = await session.raw(request);
      if (response.error !== undefined) { record(label, request, { error: response.error, code: response.code ?? null, i18n: response.i18n ?? null }); return; }
      const value = response.value;
      const summary = sessionId ? value.sessions.find(item => item.id === sessionId) : undefined;
      const workspace = value.workspace ?? {};
      record(label, request, {
        ...(sessionId ? {
          sessionLockReason: value.sessionLockReason ?? null,
          sessionRelocatable: value.sessionRelocatable,
          steerable: value.steerable,
          summary: summary ? { lockedReason: summary.lockedReason ?? null, lockedReasonI18n: summary.lockedReasonI18n ?? null } : null,
        } : {}),
        workspace: { restartRequired: workspace.restartRequired ?? null, problem: workspace.problem ?? null,
          hasPath: Boolean(workspace.path), hasPendingPath: Boolean(workspace.pendingPath) },
        storage: value.storage ?? null,
      });
    };
    const send = async (label, sessionId) => {
      const request = { kind: 'send', sessionId, requestId: SEND_ID, text: '차단 확인' };
      const response = await session.raw(request);
      const value = response.value;
      const shown = response.error !== undefined
        ? { error: response.error, code: response.code ?? null, i18n: response.i18n ?? null, rejectedSend: response.rejectedSend ?? null }
        : value && typeof value === 'object' && value.rejected
          ? { rejected: true, reason: value.reason ?? null, reasonI18n: value.reasonI18n ?? null, code: value.code ?? null }
          : { accepted: true };
      record(label, request, shown);
    };

    // 0. Global snapshot state before workspace selection
    await snap('global-before-workspace');

    // 1. Set up a workspace, two projects and seven sessions.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    mkdirSync(join(work, 'gone'));
    const gonePath = realpathSync(join(work, 'gone'));
    must(await session.raw({ kind: 'add-project', path: gonePath }), 'add-project-gone');
    const make = async (label, path) => {
      const id = must(await session.raw({ kind: 'create-session', projectPath: path, engine: 'codex', model: 'char-model' }), label).session?.id;
      assert.equal(typeof id, 'string', label);
      return id;
    };
    const ids = {
      normal: await make('create-normal', projectPath),
      retired: await make('create-retired', projectPath),
      unknownEngine: await make('create-unknown-engine', projectPath),
      unknownResult: await make('create-unknown-result', projectPath),
      resolved: await make('create-resolved', projectPath),
      retiredUnknown: await make('create-retired-unknown', projectPath),
      folderGone: await make('create-folder-gone', gonePath),
    };

    // 2. Stop the backend and adjust engine fields, a request with unknown outcome and a missing project directory.
    const turnOf = (n, extra = {}) => ({ id: uid(n), prompt: '결과 불명 요청', status: 'unknown', reply: '', progress: '', usage: null,
      createdAt: iso(n), completedAt: iso(n + 1), attachments: [], ...extra });
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      const edit = (id, fields) => {
        const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(id);
        assert.ok(row, '대화 행이 있어야 해');
        db.prepare('UPDATE sessions SET record=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(String(row.record)), ...fields }), id);
      };
      const addTurn = (id, turn) => db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)').run(id, 0, turn.id, JSON.stringify(turn));
      edit(ids.retired, { engine: 'gemini' });
      edit(ids.unknownEngine, { engine: 'char-unknown-engine' });
      addTurn(ids.unknownResult, turnOf(1));
      addTurn(ids.resolved, turnOf(3, { unknownResolvedAt: iso(5) }));
      edit(ids.retiredUnknown, { engine: 'gemini' });
      addTurn(ids.retiredUnknown, turnOf(6));
    } finally { db.close(); }
    rmSync(gonePath, { recursive: true, force: true });
    await session.start();

    const order = [
      ['normal', false], ['retired', true], ['unknown-engine', true], ['unknown-result', false], ['resolved', false], ['retired-unknown', true], ['folder-gone', true],
    ];
    const idOf = { normal: ids.normal, retired: ids.retired, 'unknown-engine': ids.unknownEngine, 'unknown-result': ids.unknownResult,
      resolved: ids.resolved, 'retired-unknown': ids.retiredUnknown, 'folder-gone': ids.folderGone };

    // 3. Record each session with no restart pending.
    for (const [name, locked] of order) {
      await snap(`state-${name}`, idOf[name]);
      if (locked) await send(`send-${name}`, idOf[name]);
    }

    // 4. Switch to the second workspace and check that the restart requirement takes precedence over other locks.
    mkdirSync(join(session.root, 'work2'));
    const work2 = realpathSync(join(session.root, 'work2'));
    must(await session.raw({ kind: 'set-workspace', path: work2 }), 'set-workspace-second');
    await snap('global-restart-required');
    for (const [name, locked] of order) {
      await snap(`restart-required-${name}`, idOf[name]);
      if (locked) await send(`restart-required-send-${name}`, idOf[name]);
    }

    await session.close();
    session.assertTimes();
    checkBaseline('I2-run-blocks', { steps: session.steps });
  });
});
