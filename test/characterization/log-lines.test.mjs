// Check request error prefixes in backend stdout and stderr, which the main process copies to logs/lair.log.
// Check diagnostics for this run and log entries when saves stall and resume. No engines or external connections.
//
// Cases by request name
//   1. Expected rejections include thumbnail-source without a workspace (no-workspace) and stale note-save (LAIR_NOTE_CONFLICT).
//   2. Uncoded rejections remain errors for rename-session on a missing session and thumbnail-source on a missing workspace file (previously logged on every startup).
//   3. After set-workspace, add-project and create-session, hold BEGIN EXCLUSIVE on another SQLite connection and call retry-save.
//      Release the lock, check snapshot.storage, retry-save again and recheck snapshot.storage.
//   4. Record errors from build-diagnostics for this run with timestamps replaced by <time>.
//   5. Sort backend lines matching HEADS because stdout and stderr may arrive in either order.
// Keep only the LAIR_ prefix or the first error line since conflicts include current note JSON and timestamps. Use <root> and <dir> for temporary paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const HEADS = /^(요청 처리 오류|요청 거절|기록 저장 막힘|실행부 알림)/;
const TIME_TEXT = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g;
// The minute timer of schedules may land in the blocked window of step 3, so its line depends on the clock.
const TICK = '예약 확인 시각을 저장하지 못했습니다';

test('Z5 로그 줄', async () => {
  await withSession(async session => {
    const paths = text => {
      let value = text;
      for (const [path, label] of [[session.root, '<root>'], [session.directory, '<dir>']]) {
        for (const form of new Set([path, (() => { try { return realpathSync(path); } catch { return path; } })()])) value = value.split(form).join(label);
      }
      return value.split('\\').join('/');
    };
    const errorText = error => typeof error !== 'string' ? null : /^LAIR_[A-Z_]+/.test(error) ? error.match(/^LAIR_[A-Z_]+/)[0] : paths(error.split('\n')[0]);
    const record = (step, response) => {
      session.steps.push({ step, error: errorText(response.error), code: response.code ?? null, ok: response.error === undefined });
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };

    // 1. Expected rejections
    const noWorkspace = record('thumbnail-no-workspace', await session.raw({ kind: 'thumbnail-source', target: { workspacePath: join(session.root, 'none.png') } }));
    assert.equal(noWorkspace.code, 'no-workspace');
    const created = must(await session.raw({ kind: 'note-save', id: null, body: 'Z5 메모', expectedRevision: 0 }), 'note-create');
    must(await session.raw({ kind: 'note-save', id: created.id, body: 'Z5 메모 고침', expectedRevision: 1 }), 'note-update');
    const conflict = record('note-stale', await session.raw({ kind: 'note-save', id: created.id, body: '늦게 온 글', expectedRevision: 1 }));
    assert.ok(conflict.error?.startsWith('LAIR_NOTE_CONFLICT:'));

    // 2. Rejections without codes
    record('rename-missing', await session.raw({ kind: 'rename-session', sessionId: MISSING, title: 'Z5' }));
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    const sessionId = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-session').session?.id;
    assert.equal(typeof sessionId, 'string', 'create-session');
    record('thumbnail-missing-file', await session.raw({ kind: 'thumbnail-source', target: { workspacePath: join(projectPath, 'none.png') } }));

    // 3. Block and resume saves
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    db.exec('BEGIN EXCLUSIVE');
    // Trigger the same failure twice. Expect two request errors and a blocked-save line only on state change.
    let blocked;
    let blockedAgain;
    try {
      blocked = await session.raw({ kind: 'retry-save' });
      blockedAgain = await session.raw({ kind: 'retry-save' });
    } finally { db.exec('ROLLBACK'); db.close(); }
    record('retry-save-blocked', blocked);
    record('retry-save-blocked-again', blockedAgain);
    const storageOf = async label => {
      const value = must(await session.raw({ kind: 'snapshot', sessionId }), label);
      return value.storage ? { error: paths(value.storage.error ?? ''), pendingResults: value.storage.pendingResults } : null;
    };
    session.steps.push({ step: 'storage-after-block', storage: await storageOf('snapshot-blocked') });
    record('retry-save-clear', await session.raw({ kind: 'retry-save' }));
    session.steps.push({ step: 'storage-after-clear', storage: await storageOf('snapshot-clear') });

    // 4. Diagnostics for this run follow the UI language. Select Korean to match the heading below.
    session.post({ kind: 'ui-locale', locale: 'ko-KR', uiLanguage: 'ko' });
    const built = must(await session.raw({ kind: 'build-diagnostics', sections: ['errors'] }), 'build-diagnostics');
    // Keep only list entries in this section, excluding headers such as creation time and time zone.
    const section = paths(built.text).split('\n## ').find(part => part.startsWith('이번 실행의 앱 오류')) ?? '';
    const appErrors = section.split('\n').filter(line => line.startsWith('- ') && !line.includes(TICK)).map(line => line.replace(TIME_TEXT, '<time>'));

    // 5. Output may lag responses. Make another round trip and wait for two consecutive 100 ms intervals with a stable line count, up to 3 seconds.
    must(await session.raw({ kind: 'status' }), 'status');
    const logLines = () => paths(session.output()).split(/\r?\n/).map(line => line.trimEnd()).filter(line => HEADS.test(line) && !line.includes(TICK)).sort();
    let lines = logLines();
    for (let stable = 0, waited = 0; stable < 2 && waited < 3000; waited += 100) {
      await new Promise(resolve => setTimeout(resolve, 100));
      const next = logLines();
      stable = next.length === lines.length ? stable + 1 : 0;
      lines = next;
    }

    checkBaseline('Z5-log-lines', { steps: session.steps, appErrors, lines });
  });
});
