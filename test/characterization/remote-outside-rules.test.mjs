// A connected device with "view files outside the work folder" turned off (insideOnly) must not get instruction or memory
// file text from outside the workspace and registered projects. Local requests and the setting left on stay unchanged.
// Fake claude and codex only answer installation, version and login checks, so this needs shebang support.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { makeSandbox, withSession } from './harness/scenario.mjs';
import { enginesReady, installStubs } from './harness/stub-engines.mjs';

const TURN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const BARE_TURN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const REFUSED = 'wireRemote.refuse.outsideFilesOff';

test('원격에서 작업 폴더 밖 보기를 끄면 지시·기억 파일도 거절', { skip: process.platform === 'win32' && '가짜 엔진이 셔뱅 스크립트라 win32 에서는 돌지 않는다' }, async () => {
  const sandbox = await makeSandbox();
  installStubs(sandbox.root);
  try { await withSession(scenario, { sandbox }); }
  finally { await sandbox.remove(); }
});

async function scenario(session) {
  await enginesReady(session);
  const must = async request => { const response = await session.raw(request); assert.equal(response.error, undefined, response.error); return response.value; };
  const folder = name => { mkdirSync(join(session.root, name), { recursive: true }); return realpathSync(join(session.root, name)); };
  const write = (path, text) => { writeFileSync(path, text); return path; };
  const work = folder('work');
  await must({ kind: 'set-workspace', path: work });
  const projectPath = folder('work/proj');
  const added = await must({ kind: 'add-project', path: projectPath });
  const projectId = added.projects.find(item => item.path === projectPath).id;
  const external = folder('external');
  await must({ kind: 'add-project', path: external, trust: true, broad: true });
  const sessionId = (await must({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' })).session.id;
  // A folderless chat runs in a neutral folder under the app data folder, which is outside the work folder.
  const bare = (await must({ kind: 'create-session', noFolder: true, engine: 'codex', model: 'char-model' })).session;
  const bareRule = write(join(bare.projectPath, 'CLAUDE.md'), 'folderless\n');

  const elsewhere = folder('elsewhere');
  const memoryDir = folder('memory');
  write(join(memoryDir, 'MEMORY.md'), 'memory\n');
  const inside = write(join(projectPath, 'CLAUDE.md'), 'inside\n');
  const registered = write(join(external, 'CLAUDE.md'), 'registered\n');
  const outside = write(join(elsewhere, 'CLAUDE.md'), 'outside\n');
  const linked = join(projectPath, 'AGENTS.md');
  symlinkSync(outside, linked);
  const files = [inside, registered, outside, linked].map(path => ({ path, kind: 'project' }));

  // Engine-reported rule history exists only in stored turns.
  await session.close();
  const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
  try {
    const insert = db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)');
    for (const [owner, id, rules] of [[sessionId, TURN, { files, memoryDir }], [bare.id, BARE_TURN, { files: [{ path: bareRule, kind: 'project' }] }]]) {
      insert.run(owner, 0, id, JSON.stringify({
        id, prompt: 'p', status: 'completed', reply: '', progress: '', usage: null, attachments: [],
        createdAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:00:01.000Z',
        rules: { app: { version: '0123456789ab', chars: 10 }, ...rules },
      }));
    }
  } finally { db.close(); }
  await session.start();
  await enginesReady(session);

  const rule = path => ({ kind: 'read-rule-file', sessionId, turnId: TURN, path });
  const memory = action => ({ kind: 'memory', action: { sessionId, turnId: TURN, ...action } });
  const instructions = name => ({ kind: 'project-rules', action: { kind: 'read', projectId, name } });
  // A stale version answers with the current text instead of writing, so it reads the file too.
  const save = (owner, turnId, path) => ({ kind: 'write-rule-file', sessionId: owner, turnId, path, version: '0'.repeat(64), text: 'changed\n' });
  const allowed = [rule(inside), rule(registered), instructions('CLAUDE.md'), save(sessionId, TURN, inside)];
  const limited = [rule(outside), rule(linked), instructions('AGENTS.md'), memory({ kind: 'list' }), memory({ kind: 'read', name: 'MEMORY.md' }),
    memory({ kind: 'read', name: 'MEMORY.md', forAi: true }), { ...rule(bareRule), sessionId: bare.id, turnId: BARE_TURN }, save(bare.id, BARE_TURN, bareRule)];
  for (const [options, refused] of [[{}, []], [{ remote: true }, []], [{ remote: true, insideOnly: true }, limited]]) {
    for (const request of [...allowed, ...limited]) {
      const response = await session.raw(structuredClone(request), options);
      const label = `${JSON.stringify(options)} ${JSON.stringify(request)}`;
      if (refused.includes(request)) assert.equal(response.i18n?.key, REFUSED, label);
      else assert.equal(response.error, undefined, `${label}: ${response.error}`);
    }
  }
}
