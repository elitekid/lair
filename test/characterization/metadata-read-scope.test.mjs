import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, rename, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { windowsHide: true });
const must = ({ value, error }) => {
  assert.equal(error, undefined);
  assert.ok(value);
  return value;
};

test('목록과 변경 패널은 다음 요청에서 변경된 폴더를 다시 확인한다', async () => {
  await withSession(async session => {
    const work = join(session.root, 'work');
    const main = join(work, 'main');
    const project = join(main, 'project');
    const sibling = join(main, 'sibling');
    const linkedWorktree = join(work, 'worktree');
    const outside = join(session.root, 'outside');
    for (const path of [project, sibling, outside]) await mkdir(path, { recursive: true });
    git(main, 'init', '-q', '-b', 'main');
    await writeFile(join(project, 'file.txt'), 'original\n');
    git(main, 'add', '.');
    git(main, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
    git(main, 'worktree', 'add', '-qb', 'linked', linkedWorktree);

    must(await session.raw({ kind: 'set-workspace', path: work }));
    for (const path of [project, sibling, linkedWorktree]) must(await session.raw({ kind: 'add-project', path }));
    const id = must(await session.raw({ kind: 'create-session', projectPath: project, engine: 'codex', model: 'char-model' })).session.id;
    const states = {};
    const changes = folder => session.raw({ kind: 'changes', action: { kind: 'list', folder } });
    async function observe(label, worktreePath = linkedWorktree) {
      const snapshot = must(await session.raw({ kind: 'snapshot', sessionId: id }));
      const change = await changes(project);
      states[label] = {
        locked: snapshot.sessions.find(item => item.id === id)?.lockedReasonI18n?.key ?? null,
        folders: [project, sibling, worktreePath].map(path => snapshot.folderStatus[path]),
        changes: change.error ? { code: change.code ?? null, key: change.i18n?.key } : 'ok',
      };
    }
    await observe('ready');
    assert.equal(states.ready.changes, 'ok');
    assert.equal(states.ready.folders[2].worktree, true);

    const parked = join(main, 'parked');
    await rename(project, parked);
    await observe('moved');
    await symlink(outside, project, 'junction');
    await observe('outside-link');
    await (process.platform === 'win32' ? rmdir(project) : unlink(project));
    await rename(parked, project);
    assert.notEqual(states.moved.changes, 'ok');
    assert.notEqual(states['outside-link'].changes, 'ok');

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await chmod(main, 0o600);
      try {
        await observe('permission-denied');
        assert.notEqual(states['permission-denied'].changes, 'ok');
      } finally {
        await chmod(main, 0o700);
      }
    }
    await observe('restored');
    assert.equal(states.restored.changes, 'ok');

    // The next listing on the same backend sees the updated pointer when reading the new subdirectory.
    const nextGit = join(main, '.git', 'worktrees', 'replacement');
    await mkdir(nextGit, { recursive: true });
    await writeFile(join(nextGit, 'HEAD'), 'ref: refs/heads/replacement\n');
    const newPointer = join(linkedWorktree, 'git-pointer');
    await writeFile(newPointer, `gitdir: ${nextGit}\n`);
    await rename(newPointer, join(linkedWorktree, '.git'));
    const added = join(linkedWorktree, 'added');
    await mkdir(added);
    must(await session.raw({ kind: 'add-project', path: added }));
    await observe('pointer-replaced', added);
    assert.equal(states['pointer-replaced'].folders[2].branch, 'replacement');

    if (states['permission-denied']) {
      checkBaseline('metadata-read-permission', states['permission-denied']);
      delete states['permission-denied'];
    }
    checkBaseline('metadata-read-scope', states);
  });
});
