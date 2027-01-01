import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { withChat } from './harness/talking-engines.mjs';

const fields = ({ projectPath, projectId, noFolder, worktreeId, relocations }) =>
  ({ projectPath, projectId, noFolder, worktreeId, relocations });

async function refuse(chat, sessionId, args, key) {
  const before = fields(await chat.state(sessionId));
  const result = await chat.session.raw({ kind: 'relocate-session', sessionId, ...args });
  assert.ok(result.error, key);
  assert.equal(result.i18n?.key, key);
  assert.deepEqual(fields(await chat.state(sessionId)), before, key);
  return result.i18n.args;
}

test('대화 작업 폴더 이동과 되돌리기, 거절 순서와 폴더 없음', async () => {
  await withChat('codex', async chat => {
    const sessionId = await chat.create();
    const from = chat.projectPath, to = join(from, 'sub');
    const outside = join(chat.session.root, 'outside'), missing = join(from, 'missing');
    mkdirSync(to);
    mkdirSync(outside);
    const { projects } = await chat.must({ kind: 'snapshot', sessionId });
    const projectId = projects.find(item => item.path === from).id;
    const move = async args => (await chat.must({ kind: 'relocate-session', sessionId, ...args })).session;
    const reject = (args, reason) => refuse(chat, sessionId, args, 'wireDoor.relocate.' + reason);
    const unknown = randomUUID();

    await reject({ projectPath: to, undoOf: unknown }, 'undoMismatch');
    const moved = await move({ projectPath: to, expectFrom: from });
    assert.equal(moved.projectPath, to);
    assert.equal(moved.projectId, projectId);
    const undoOf = moved.relocations[0].id;
    assert.deepEqual(moved.relocations.map(r => [r.from, r.to]), [[from, to]]);

    await refuse(chat, sessionId, { projectPath: missing, expectFrom: from }, 'wireWork.folder.project.missing');
    await reject({ projectPath: to, expectFrom: from }, 'same');
    await reject({ projectPath: from, expectFrom: from, undoOf: unknown }, 'changed');
    await reject({ projectPath: from, undoOf: unknown }, 'undoMismatch');
    await reject({ projectPath: outside, undoOf }, 'undoMismatch');
    assert.deepEqual(await reject({ projectPath: outside, projectId: unknown }, 'outside'),
      { path: outside, root: join(chat.session.root, 'work') });
    await reject({ projectPath: from, projectId: unknown }, 'noProject');
    await reject({ noFolder: true, projectId: unknown }, 'noProject');

    const undone = await move({ projectPath: from, expectFrom: to, undoOf, projectId: null });
    assert.equal(undone.projectPath, from);
    assert.equal(undone.projectId, undefined);
    assert.deepEqual(undone.relocations.map(r => [r.from, r.to]), [[from, to], [to, from]]);
    await reject({ noFolder: true, undoOf: undone.relocations.at(-1).id }, 'undoMismatch');
    const neutral = await move({ noFolder: true });
    assert.equal(neutral.noFolder, true);
    assert.equal(neutral.projectPath, join(chat.session.directory, 'no-folder-chats', sessionId));
    await reject({ projectPath: join(chat.session.directory, 'no-folder-cwd') }, 'same');
    const back = await move({ projectPath: from, undoOf: neutral.relocations.at(-1).id });
    assert.equal(back.noFolder, undefined);
    assert.equal(back.projectPath, from);
    assert.equal(back.projectId, projectId);
    assert.deepEqual(back.relocations.slice(2).map(r => [r.from, r.to]), [[from, neutral.projectPath], [neutral.projectPath, from]]);
  });
});

test('실행 중인 위임이 있으면 대상 폴더 오류보다 먼저 거절한다', async () => {
  await withChat('codex', async chat => {
    const sessionId = await chat.create();
    await chat.must({ kind: 'set-delegation', enabled: true });
    const { session } = await chat.must({ kind: 'delegate-direct', sessionId, clientRequestId: randomUUID(),
      mode: 'generate', target: { engine: 'codex' }, task: '<d1> [steps=200] [ms=60]' });
    const [worker] = session.delegations;
    assert.equal(worker.status, 'running');
    try {
      await refuse(chat, sessionId, { projectPath: join(chat.projectPath, 'missing') }, 'wireDoor.relocate.busyDelegation');
    } finally { await chat.must({ kind: 'stop-delegation', sessionId, delegationId: worker.id }); }
  });
});

test('작업트리 대화는 현재 폴더가 사라져 잠겼을 때만 옮길 수 있다', async () => {
  await withChat('codex', async chat => {
    const sessionId = await chat.create(), worktreeId = randomUUID();
    const projectPath = join(chat.session.root, 'work', 'other');
    // Seed only the session link used by relocation while the backend is stopped.
    await chat.session.close();
    const db = new DatabaseSync(join(chat.session.directory, 'lair.sqlite'));
    try {
      db.prepare("UPDATE sessions SET record=json_set(record,'$.worktreeId',?) WHERE id=?").run(worktreeId, sessionId);
    } finally { db.close(); }
    await chat.session.start();
    assert.equal((await chat.state(sessionId)).worktreeId, worktreeId);
    await refuse(chat, sessionId, { projectPath }, 'wireDoor.relocate.worktree');
    renameSync(chat.projectPath, projectPath);
    const { session } = await chat.must({ kind: 'relocate-session', sessionId, projectPath });
    assert.equal(session.projectPath, projectPath);
    assert.equal(session.worktreeId, worktreeId);
  });
});
