// Capture current list-workspace-files behavior for the workspace file view.
// Use the real backend without engines or external connections. Record baselines with LAIR_CHAR_RECORD=1.
//
// Scenarios
//   1. Set the workspace, create a session and populate the workspace.
//      Add docs/readme.md, docs/guide/intro.md, docs/guide/deep/advanced/topic.md, src/app/main.js, src/app/util/helpers.js, notes.txt and report-final.txt.
//      Include .hidden.txt, .config/settings.json, node_modules/pkg/index.js, __pycache__/mod.pyc and a symlink from link-to-notes.txt to notes.txt.
//      Use utimesSync to space modification times one minute apart in creation order.
//   2. recent-session and recent-project use an empty query scoped by sessionId and projectPath respectively.
//   3. query-one, query-two and query-none search names for 'readme', 'app util' and an absent word.
//   4. recent-after-create lists recent files after adding docs/new-file.md with the newest mtime.
//   5. recent-after-remove lists recent files after deleting notes.txt and breaking the symlink.
//   6. query-after-rename renames report-final.txt to report-v2.txt and searches for 'report'.
//   7. recent-after-rmdir lists recent files after removing the entire docs/guide directory.
//
// Coverage limits
//   - Excludes watch-workspace.
//   - Limits of 100 recent files, 200 search hits, depth 12, 20,000 entries and time-based truncation require larger fixtures.
//   - Broad directory skips require a location such as home outside this fixture.
//   - Only a file symlink is covered, excluding directory links.
// Normalize session IDs and temporary paths. Keep fixed mtime values separately because the normalizer replaces modifiedAt with '<t>'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const BASE = Date.UTC(2026, 4, 1, 0, 0, 0);

test('K2 파일함 작업 폴더 파일 목록', async () => {
  await withSession(async session => {
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const list = async (label, scope, query) => {
      const request = { kind: 'list-workspace-files', scope, query };
      const response = await session.raw(request);
      let shown = response;
      if (response.value && Array.isArray(response.value.items)) {
        // Preserve fixed times in mtime because normalization replaces modifiedAt with '<t>'.
        shown = { ...response, value: { ...response.value, items: response.value.items.map(item => ({ ...item, mtime: item.modifiedAt })) } };
      }
      session.steps.push({ step: label, request: session.normalizer.normalize(request, `${label}.request`), response: session.normalizer.normalize(shown, label) });
      return response;
    };

    // 1. Set up files.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    const sessionId = must(await session.raw({ kind: 'create-session', projectPath: work, engine: 'codex', model: 'char-model' }), 'create-session').session?.id;
    assert.equal(typeof sessionId, 'string', 'create-session');
    session.normalizer.text(sessionId);

    let minute = 0;
    const stamp = (relative) => {
      minute += 1;
      const at = new Date(BASE + minute * 60000);
      utimesSync(join(work, relative), at, at);
    };
    const put = (relative, text, { fix = true } = {}) => {
      mkdirSync(dirname(join(work, relative)), { recursive: true });
      writeFileSync(join(work, relative), text);
      if (fix) stamp(relative);
    };
    put('docs/readme.md', '# readme\n');
    put('docs/guide/intro.md', '# intro\n');
    put('docs/guide/deep/advanced/topic.md', '# topic\n');
    put('src/app/main.js', 'export {};\n');
    put('src/app/util/helpers.js', 'export {};\n');
    put('notes.txt', '메모\n');
    put('report-final.txt', '보고서\n');
    put('.hidden.txt', '숨김\n');
    put('.config/settings.json', '{}\n');
    put('node_modules/pkg/index.js', 'module.exports = {};\n');
    put('__pycache__/mod.pyc', 'x');
    symlinkSync('notes.txt', join(work, 'link-to-notes.txt'));

    // 2. Recent files
    await list('recent-session', { sessionId }, '');
    await list('recent-project', { projectPath: work }, '');

    // 3. Search by name.
    await list('query-one', { sessionId }, 'readme');
    await list('query-two', { sessionId }, 'app util');
    await list('query-none', { sessionId }, 'zzzmissing');

    // 4. Add a file with the newest mtime.
    put('docs/new-file.md', '# new\n');
    await list('recent-after-create', { sessionId }, '');

    // 5. Delete the symlink target.
    rmSync(join(work, 'notes.txt'));
    await list('recent-after-remove', { sessionId }, '');

    // 6. Search after renaming.
    renameSync(join(work, 'report-final.txt'), join(work, 'report-v2.txt'));
    await list('query-after-rename', { sessionId }, 'report');

    // 7. Delete an entire subdirectory.
    rmSync(join(work, 'docs', 'guide'), { recursive: true });
    await list('recent-after-rmdir', { sessionId }, '');

    checkBaseline('K2-workspace-files-list', { steps: session.steps });
  });
});
