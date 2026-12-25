// Capture TypeScript Intl.Collator and localeCompare name ordering before migrating to Pruv collate.
// Use the real backend and SQLite without engines or external access. Record with LC_ALL=en_US.UTF-8 LAIR_CHAR_RECORD=1 to pin the system locale to English.
//
// All files contain 'needle' and share an mtime to exercise tie breaking.
//   1. tree-root and tree-sub check project-files list-dir with directories first and numeric, base sorting (project-files.ts nameOrder).
//   2. quick-open and quick-open-dirs use localeCompare for equal scores and lengths (project-files.ts quickResults).
//   3. replace-preview checks localeCompare file order in project-files.ts replacePreview.
//   4. workspace-query and workspace-recent check list-workspace-files ties in pickCandidates and finishListing.
//   5. folder-root and folder-sub check one list-folder level (workspace-files.ts listOne).
// Exclude Han character pairs such as 丗 and 世 because Node and Electron ICU sort them differently, making baselines runtime-dependent.
// Skip listBroadDir because it needs a directory such as home and uses the same nameOrder comparator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const AT = new Date(Date.UTC(2026, 4, 1, 0, 0, 0));
// No two names may differ only by case or by ß and ss: macOS and Windows disks keep one file for some of these, so the baseline would depend on the disk.
const NAMES = ['file10.txt', 'file2.txt', 'File1.txt', 'é.txt', 'e.txt', 'f.txt', '한글.txt', '가나.txt',
  '_under.txt', '-dash.txt', 'a b.txt', 'a-b.txt', 'Ab.txt', 'x01.txt', 'x1.txt', 'x001.txt', 'Ä.txt',
  'ß.txt', '😀.txt', 'z.txt', 'Zeta.txt', 'item 9.txt', 'item 10.txt'];
const DIRS = ['Dir2', 'dir10', 'dir1', 'Ébc', 'ebd'];

test('S1 이름 정렬 순서', async () => {
  await withSession(async session => {
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const step = async (label, request) => {
      const response = await session.raw(request);
      session.steps.push({ step: label, request: session.normalizer.normalize(request, `${label}.request`), response: session.normalizer.normalize(response, label) });
      return response;
    };

    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    const put = relative => {
      writeFileSync(join(work, relative), 'needle\n');
      utimesSync(join(work, relative), AT, AT);
    };
    for (const dir of DIRS) {
      mkdirSync(join(work, dir));
      put(`${dir}/needle.txt`);
    }
    mkdirSync(join(work, 'sub'));
    for (const name of NAMES) { put(name); put(`sub/${name}`); }
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    const sessionId = must(await session.raw({ kind: 'create-session', projectPath: work, engine: 'codex', model: 'char-model' }), 'create-session').session?.id;
    assert.equal(typeof sessionId, 'string', 'create-session');
    session.normalizer.text(sessionId);

    const files = action => ({ kind: 'project-files', action: { folder: work, ...action } });
    await step('tree-root', files({ kind: 'list-dir', path: '' }));
    await step('tree-sub', files({ kind: 'list-dir', path: 'sub' }));
    await step('quick-open', files({ kind: 'quick-open', query: 'txt' }));
    await step('quick-open-dirs', files({ kind: 'quick-open', query: 'd', folders: true }));
    await step('replace-preview', files({ kind: 'replace', mode: 'preview', query: 'needle', replacement: 'pin' }));
    await step('workspace-query', { kind: 'list-workspace-files', scope: { sessionId }, query: 'txt' });
    await step('workspace-recent', { kind: 'list-workspace-files', scope: { sessionId }, query: '' });
    await step('folder-root', { kind: 'list-folder', root: work });
    await step('folder-sub', { kind: 'list-folder', root: work, path: join(work, 'sub') });

    checkBaseline('S1-sort-order', { steps: session.steps });
  });
});
