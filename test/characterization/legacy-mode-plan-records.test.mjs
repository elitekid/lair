// Construct and open format 39 records predating removal of request modes (research, plan and execute) and plan approval.
// Check that session header mode, turn plan, planOf, reviseOf, execution.mode and modeLimits and queued planOf and reviseOf load without errors.
// Record how opening pauses the queue and what remains stored. Check again after reopening without running engines.
// Exclude resuming paused items (requires an engine and workspace lock), phone and remote paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { checkBaseline, makeSandbox, withSession } from './harness/scenario.mjs';
import { sortDumpRows } from './harness/tables.mjs';

const uid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const createdAt = '2026-05-01T00:00:00.000Z';
const sessionId = uid(1);
const projectId = uid(2);

function createOldFile(box) {
  const projectPath = join(box.root, 'old');
  mkdirSync(projectPath);
  const db = new DatabaseSync(join(box.directory, 'lair.sqlite'));
  try {
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, record TEXT NOT NULL);'
      + ' CREATE TABLE projects (id TEXT PRIMARY KEY, record TEXT NOT NULL);'
      + ' CREATE TABLE turns (session_id TEXT NOT NULL, position INTEGER NOT NULL, id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(session_id, position));'
      + ' PRAGMA user_version=39');
    const base = { reply: '옛 답', status: 'completed', progress: '', usage: null, createdAt, completedAt: createdAt, attachments: [], activity: [], approvals: [] };
    const planTurn = {
      ...base, id: uid(3), prompt: '계획 세워 줘', reply: '계획 본문',
      execution: { engine: 'codex', model: 'char-model', mode: 'plan', modeLimits: '계획 모드: 파일을 고치지 않음' },
      plan: { text: '계획 본문', hash: 'a'.repeat(64), status: 'pending', source: 'answer', createdAt },
    };
    const runTurn = {
      ...base, id: uid(4), prompt: '계획대로 해 줘', planOf: uid(3),
      execution: { engine: 'codex', model: 'char-model', mode: 'execute' },
    };
    const reviseTurn = { ...base, id: uid(5), prompt: '계획 고쳐 줘', reviseOf: uid(3), execution: { engine: 'codex', model: 'char-model', mode: 'plan' } };
    const head = {
      id: sessionId, projectPath, projectId, engine: 'codex', model: 'char-model', title: '옛 계획 대화', mode: 'plan',
      createdAt, updatedAt: createdAt, pendingAttachments: [],
      queue: [
        { id: uid(6), text: '계획 승인', createdAt, state: 'pending', planOf: uid(3) },
        { id: uid(7), text: '계획 고치기', createdAt, state: 'held', heldReason: '옛 보류', reviseOf: uid(3) },
        { id: uid(8), text: '폴더 대기 계획', createdAt, state: 'waiting', planOf: uid(3), folderWait: true, waitingFor: { sessionId: uid(9), title: '다른 대화' } },
      ],
    };
    const insert = db.prepare('INSERT INTO turns VALUES (?,?,?,?)');
    [planTurn, runTurn, reviseTurn].forEach((turn, at) => insert.run(sessionId, at, turn.id, JSON.stringify(turn)));
    db.prepare('INSERT INTO sessions VALUES (?,?)').run(sessionId, JSON.stringify(head));
    db.prepare('INSERT INTO projects VALUES (?,?)').run(projectId, JSON.stringify({ id: projectId, name: 'old', path: projectPath, createdAt }));
  } finally { db.close(); }
}

test('S7 옛 요청 모드·계획 기록 열기', async () => {
  const sandbox = await makeSandbox();
  try {
    createOldFile(sandbox);
    await withSession(async session => {
      const read = async () => {
        const { value, error } = await session.raw({ kind: 'snapshot', sessionId });
        assert.equal(error, undefined);
        const current = value.session;
        const view = session.normalizer.normalize({
          mode: current.mode ?? null,
          turns: current.turns.map(turn => ({ id: turn.id, status: turn.status, plan: turn.plan ?? null, planOf: turn.planOf ?? null,
            reviseOf: turn.reviseOf ?? null, execution: turn.execution ?? null })),
          queue: current.queue ?? [],
        });
        const dump = session.rawDump(['sessions', 'turns']);
        for (const items of Object.values(dump)) for (const row of items) if (row.record) row.record = JSON.parse(row.record);
        return { view, rows: sortDumpRows(session.normalizer.normalize(dump)) };
      };
      const boot = await read();
      await session.close();
      await session.start();
      checkBaseline('S7-legacy-mode-plan', { boot, reopened: await read() });
    }, { sandbox });
  } finally { await sandbox.remove(); }
});
