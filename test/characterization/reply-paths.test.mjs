// A written path is drawn as a link only when reply-paths-check says a click opens something. Covers each way links used to open nothing:
// short paths under another folder the chat worked in, grouped spellings, missing files, ambiguous names, refused files and files removed later.
// A fake engine writes the replies. No engine runs or external connections.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pause, withChat } from './harness/talking-engines.mjs';

test('답의 경로 링크는 열리는 것만 링크가 된다', async () => {
  await withChat('claude', async chat => {
    const project = realpathSync(chat.projectPath);
    mkdirSync(join(chat.session.root, 'other', 'notes'), { recursive: true });
    const other = realpathSync(join(chat.session.root, 'other'));
    const file = (base, path) => { mkdirSync(join(base, path, '..'), { recursive: true }); writeFileSync(join(base, path), `${path}\n`); return join(base, path); };
    const full = file(project, 'src/util/helper.ts');
    const gone = file(project, 'out/report.md');
    file(project, 'docs/ko-guide.md');
    file(project, 'docs/en-guide.md');
    file(project, 'a/pair/same.md');
    file(project, 'b/pair/same.md');
    // The app data folder's secrets are a refused location.
    const secret = file(chat.session.directory, 'secrets/key.pem');
    const plan = file(other, 'docs/plan.md');
    file(other, 'notes/week.md');
    // The same written path exists deeper in the working folder and directly under the mentioned folder.
    const nested = file(project, 'packages/app/src/index.ts');
    file(other, 'src/index.ts');
    symlinkSync(full, join(project, 'src', 'link.ts'));

    const sessionId = await chat.create();
    // An earlier answer names the other folder with a full path.
    await chat.send(sessionId, `<say>계획은 ${plan} 에 적었어.</say>`);
    await chat.settled(sessionId);
    // A message sent while the first answer is still being saved is held.
    await pause(1000);
    const written = {
      full,
      short: 'util/helper.ts',
      elsewhere: 'notes/week.md',
      group: 'docs/{ko,en}-guide.md',
      partGroup: 'docs/{ko,ja}-guide.md',
      noGroup: 'docs/{fr,ja}-guide.md',
      missing: join(project, 'out', 'never.md'),
      missingShort: 'out/never.md',
      twice: 'pair/same.md',
      secret,
      link: join(project, 'src', 'link.ts'),
      removed: 'out/report.md',
      nested: 'src/index.ts',
    };
    await chat.send(sessionId, `<say>${Object.values(written).map(path => `\`${path}\``).join('\n')}</say>`);
    const state = await chat.settled(sessionId);
    const turnId = state.turns.at(-1).id;
    const items = [...Object.values(written), 'src/unwritten.ts'].map(path => ({ turnId, path }));
    const { states } = await chat.must({ kind: 'reply-paths-check', sessionId, items });
    assert.deepStrictEqual(Object.fromEntries([...Object.keys(written), 'unwritten'].map((name, index) => [name, states[index]])), {
      full: true, short: true, elsewhere: true,
      group: ['docs/ko-guide.md', 'docs/en-guide.md'], partGroup: ['docs/ko-guide.md'], noGroup: false,
      missing: false, missingShort: false, twice: false, secret: false, link: false, removed: true, nested: true, unwritten: false,
    });

    const preview = path => chat.must({ kind: 'preview-file', target: { sessionId, turnId, replyPath: path } });
    assert.equal((await preview(written.elsewhere)).path, join(other, 'notes', 'week.md'));
    assert.equal((await preview('docs/en-guide.md')).name, 'en-guide.md');
    assert.equal((await preview(written.nested)).path, nested);
    // A connected computer that may not open files outside the workspace gets no link for them.
    const refused = await chat.must({ kind: 'reply-paths-check', sessionId, remoteOutsideOk: false,
      items: [written.elsewhere, written.full].map(path => ({ turnId, path })) }, { remote: true });
    assert.deepStrictEqual(refused.states, [false, true]);
    rmSync(gone);
    writeFileSync(join(project, 'out', 'left.txt'), 'x\n');
    const left = await preview(written.removed);
    assert.deepStrictEqual([left.kind, left.path, left.folderEntries], ['unsupported', gone, ['left.txt']]);
    assert.equal(left.noticeI18n.key, 'wireWork.preview.replyFileGone');
  });
});
