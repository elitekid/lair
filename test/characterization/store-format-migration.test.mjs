// Construct version 1, the first positive version triggering a pre-upgrade backup (turns in header), and 39 (separate turns, delegations in header).
// Create only migrated tables. Check store-migrate import ledger creation and migrations for onboarding, membership, delegation, compaction, turn details and colors.
// Seed only completed turns and delegations without engines. A separate scenario covers interrupted runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { checkBaseline, makeSandbox, withSession } from './harness/scenario.mjs';
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { sortDumpRows } from './harness/tables.mjs';

const uid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const createdAt = '2026-05-01T00:00:00.000Z';
const sessionId = uid(1);
const projectId = uid(2);

function createOldFile(box, version) {
  const projectPath = join(box.root, 'old');
  mkdirSync(projectPath);
  const db = new DatabaseSync(join(box.directory, 'lair.sqlite'));
  try {
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, record TEXT NOT NULL);'
      + ' CREATE TABLE projects (id TEXT PRIMARY KEY, record TEXT NOT NULL);'
      + ' PRAGMA user_version=' + version);
    const turn = {
      id: uid(3), prompt: '옛 요청', reply: '옛 답', status: 'completed', progress: '', usage: null,
      createdAt, completedAt: createdAt, attachments: [], activity: [], approvals: [],
    };
    const head = {
      id: sessionId, projectPath, engine: 'codex', model: 'char-model', title: '옛 대화',
      createdAt, updatedAt: createdAt, pendingAttachments: [],
    };
    const project = { id: projectId, name: 'old', path: projectPath, createdAt };
    if (version === 1) head.turns = [turn];
    else {
      head.projectId = projectId;
      head.color = 'moss';
      project.color = 'sand';
      head.compactions = [{
        id: uid(5), engine: 'codex', model: 'char-model', threadId: 'thread-old', afterTurnId: turn.id,
        status: 'completed', createdAt, completedAt: createdAt, summary: '옛 압축 기록',
      }];
      head.delegations = [{
        id: uid(4), turnId: turn.id, mode: 'research', engine: 'codex', model: 'char-model',
        directory: projectPath, task: '조사', status: 'completed', createdAt, completedAt: createdAt,
        timeoutMinutes: 30, result: '완료', deliveredTurnId: turn.id,
      }];
      db.exec('CREATE TABLE turns (session_id TEXT NOT NULL, position INTEGER NOT NULL, id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(session_id, position));'
        + ' CREATE TABLE app_settings (id INTEGER PRIMARY KEY CHECK(id=1), record TEXT NOT NULL)');
      db.prepare('INSERT INTO turns VALUES (?,0,?,?)').run(sessionId, turn.id, JSON.stringify(turn));
      db.prepare('INSERT INTO app_settings VALUES (1,?)').run(JSON.stringify({
        colorNames: { moss: ' 조사 ' }, osNotifications: false, toolAsk: true, autoRestart: true,
      }));
    }
    db.prepare('INSERT INTO sessions VALUES (?,?)').run(sessionId, JSON.stringify(head));
    db.prepare('INSERT INTO projects VALUES (?,?)').run(projectId, JSON.stringify(project));
  } finally { db.close(); }
}

for (const version of [1, 39]) {
  test('S3 저장 형식 ' + version + ' 이전', async () => {
    const sandbox = await makeSandbox();
    try {
      createOldFile(sandbox, version);
      await withSession(async session => {
        const read = async () => {
          const { value, error } = await session.raw({ kind: 'snapshot', sessionId });
          assert.equal(error, undefined);
          const { session: current, sessions, projects, tags, notifications, firstRun } = value;
          const view = session.normalizer.normalize({
            current, sessions, projects, tags, notifications,
            firstRun: { step: firstRun.step, finished: firstRun.finished, later: firstRun.later },
          });
          const db = new DatabaseSync(join(session.directory, 'lair.sqlite'), { readOnly: true });
          try {
            const dump = session.rawDump(['sessions', 'projects', 'turns', 'turn_details', 'delegations',
              'session_compactions', 'first_run', 'app_settings', 'migrate_runs', 'migrate_items']);
            for (const items of Object.values(dump)) {
              for (const row of items) if (row.record) row.record = JSON.parse(row.record);
            }
            return { version: db.prepare('PRAGMA user_version').get().user_version, view,
              rows: sortDumpRows(session.normalizer.normalize(dump)) };
          } finally { db.close(); }
        };
        const boot = await read();
        await session.close();
        await session.start();
        // The delegation archive marker's at field holds the migration time and falls outside common timestamp keys.
        const stamped = value => JSON.parse(JSON.stringify(value, (key, item) => (key === 'archived' && item?.at ? { ...item, at: '<t>' } : item)));
        checkBaseline('S3-format-' + version, stamped({ boot, reopened: await read() }));
      }, { sandbox });
    } finally { await sandbox.remove(); }
  });
}
