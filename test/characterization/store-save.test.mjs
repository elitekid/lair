// Record session persistence in src/backend/store.ts across save, writeSession, saveTurn, the written cache and load.
// Preserve this baseline when skipping turn serialization for header-only changes or switching the cache to hashes. Record observed behavior without assuming outcomes.
//
// Seed turns directly in SQLite because creating them normally requires an engine.
//   Large session with 34 turns of varying length, 33 completed (positions 0–32) and one unknown (33). Above TURN_WINDOW (30), the UI gets the last 30 and olderTurns.
//   Small session with three completed turns. Add turns rows to both create-session headers without embedding turns in sessions.record.
//   Minimal seeded requests pass readSession validation. Any rejection appears in the step log.
//
// Request scenarios
//   1. Call set-workspace, add-project, create-session twice and create-session-folder. Stop, seed SQLite and restart. Record UI state and SQLite rows at boot.
//   2. Change headers with rename-session, set-session-pinned on and off and move-session-folder into a folder and back out.
//   3. Change one turn with resolve-unknown, setting unknownResolvedAt and advancing the read time through full-session save(next).
//   4. Check rollback on save failure as described below.
//   5. With the backend stopped, delete the large session's last row, edit a middle row and append to the small session directly in SQLite. Restart and read.
//      Check how subsequent header-only requests (set-session-pinned and rename-session) write rows.
// Creating requests (send, repeat-turn or queue-send) and saving active results with saveTurn require an engine. No fake engine or send requests are used.
//   Turn deletion lacks an AppRequest. Rewind, pin and note changes may require engine or workspace restore paths (restore-*, branch-create), hence direct edits.
//   Single-row saveTurn runs only during engine execution and is outside this scenario.
//   Diverging in-memory and cached turn counts and deleting the last row through save also require an engine. Step 5 covers restart reads only.
//
// Additional cases
//   Equal-length edits with steering in sending state on the last small-session turn. Load saves it as unknown (also seven characters, shown as :steer=).
//   The service rejects temporary session header changes (rename, pin and move) before SQLite receives any row.
//   Block only turn writes after clearing the cache to check atomic rollback including the header.
//   Mark the last completed row (32) too. Restart loads existing markers into the cache, so replace all markers in step 7.
//
// Probe the written cache by adding i8Probe:1 to a turn through another connection while the backend runs. The backend never rereads it.
//   A rewrite due to changed serialization or a cleared cache removes the marker. Otherwise the step log retains the :probe suffix.
// Use a separate DatabaseSync on lair.sqlite to create a persistent BEFORE UPDATE ON sessions trigger with RAISE(ABORT), failing the next rename-session.
//   Record error, code and i18n keys, UI state, SQLite markers and rows written by rename-session after removing the trigger. Lost markers indicate a full rewrite.
//   rename-session saves a clone before updating memory, so failure should preserve the title. Record it and mark exceptions from backend shutdown as 'threw'.
// Read committed WAL changes through another read-only DatabaseSync while running. Omit variable values and record only presence for fields such as read times.
// No external HTTP, engine runs or login.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { syncTurnDetails } from './harness/tables.mjs';

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const BIG_COUNT = 34;
const UNKNOWN_POSITION = BIG_COUNT - 1;
const BIG_TURN = (position) => uid(1000 + position);
const SMALL_TURN = (position) => uid(2000 + position);
const UNKNOWN_TURN = BIG_TURN(UNKNOWN_POSITION);

test('I8 저장 왕복', async () => {
  await withSession(async session => {
    const dbFile = () => join(session.directory, 'lair.sqlite');
    const writer = (fn) => {
      const db = new DatabaseSync(dbFile());
      try { db.exec('PRAGMA busy_timeout=3000;'); const value = fn(db); syncTurnDetails(db); return value; } finally { db.close(); }
    };
    const reader = (fn) => {
      const db = new DatabaseSync(dbFile(), { readOnly: true });
      try { return fn(db); } finally { db.close(); }
    };
    const record = (label, request, shown) => session.steps.push({
      step: label,
      request: session.normalizer.normalize(request, `${label}.request`),
      response: session.normalizer.normalize(shown, label),
    });
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };

    // Selected session fields sent to the UI, recording only timestamp presence.
    const shownView = (value, sessionId) => {
      const current = value?.session ?? null;
      const summary = (value?.sessions ?? []).find(item => item.id === sessionId);
      const last = current?.turns?.at(-1);
      return {
        session: current ? {
          id: current.id, title: current.title ?? null, customTitle: current.customTitle ?? null, pinned: current.pinned ?? null,
          folderId: current.folderId ?? null, turnCount: current.turns?.length ?? null, firstTurn: current.turns?.[0]?.id ?? null,
          lastTurn: last?.id ?? null, lastStatus: last?.status ?? null, lastReplyLength: (last?.reply ?? '').length,
          lastResolved: last?.unknownResolvedAt !== undefined, seen: current.seenAt !== undefined,
        } : null,
        olderTurns: value?.olderTurns ? { count: value.olderTurns.ids.length, files: value.olderTurns.files } : null,
        sessionLockReason: value?.sessionLockReason ?? null,
        summary: summary ? {
          title: summary.title ?? null, pinned: summary.pinned ?? null, folderId: summary.folderId ?? null, unread: summary.unread ?? null,
          status: summary.status ?? null, lockedReason: summary.lockedReason ?? null,
        } : null,
      };
    };
    const outcome = (response, sessionId) => ('error' in response
      ? { error: response.error, code: response.code ?? null, i18n: response.i18n ? { key: response.i18n.key ?? null } : null }
      : { ok: true, view: shownView(response.value, sessionId) });
    // Send a request and record selected fields. Record exceptions such as backend shutdown and return null.
    const step = async (label, request) => {
      let response;
      try { response = await session.raw(request); } catch (error) {
        record(label, request, { threw: String(error?.message ?? error).split('\n')[0] });
        return null;
      }
      record(label, request, outcome(response, request.sessionId));
      return response;
    };

    // Read selected session header fields and turn rows from SQLite (position:ID:text length:status[:probe][:resolved]).
    const stored = (sessionId) => reader(db => {
      const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId);
      const head = row ? JSON.parse(String(row.record)) : null;
      const turns = db.prepare('SELECT position, id, record FROM turns WHERE session_id=? ORDER BY position').all(sessionId).map(item => {
        const text = String(item.record);
        const turn = JSON.parse(text);
        return `${item.position}:${item.id}:${text.length}:${turn.status ?? '-'}:${turn.id === item.id ? 'same' : 'other'}`
          + `${turn.i8Probe === 1 ? ':probe' : ''}${turn.unknownResolvedAt !== undefined ? ':resolved' : ''}`
          + `${turn.steers ? ':steer=' + turn.steers.map(steer => steer.status).join('/') : ''}`;
      });
      return {
        head: head ? {
          title: head.title ?? null, customTitle: head.customTitle ?? null, pinned: head.pinned ?? null, folderId: head.folderId ?? null,
          seen: head.seenAt !== undefined, hasTurnsKey: 'turns' in head,
        } : null,
        turns,
      };
    });
    const after = (label, ids) => {
      for (const [name, id] of Object.entries(ids)) record(`${label}.stored-${name}`, { table: 'sessions,turns', sessionId: id }, stored(id));
    };
    // Mark one turn. The backend never rereads it, so rewriting the row removes the marker.
    const probe = (sessionId, position) => writer(db => {
      const row = db.prepare('SELECT record FROM turns WHERE session_id=? AND position=?').get(sessionId, position);
      assert.ok(row, `표지를 심을 요청 행이 있어야 해: ${position}`);
      db.prepare('UPDATE turns SET record=? WHERE session_id=? AND position=?').run(JSON.stringify({ ...JSON.parse(String(row.record)), i8Probe: 1 }), sessionId, position);
    });

    // Preassign aliases in a fixed order independent of response order.
    for (let position = 0; position < BIG_COUNT; position += 1) session.normalizer.text(BIG_TURN(position));
    for (let position = 0; position < 4; position += 1) session.normalizer.text(SMALL_TURN(position));

    // 1. Set up sessions.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    const bigId = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-session-big').session?.id;
    const smallId = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-session-small').session?.id;
    assert.equal(typeof bigId, 'string', 'create-session big');
    assert.equal(typeof smallId, 'string', 'create-session small');
    session.normalizer.text(bigId);
    session.normalizer.text(smallId);
    const folderValue = must(await session.raw({ kind: 'create-session-folder', name: 'I8 폴더' }), 'create-session-folder');
    const folderId = (folderValue.folders ?? []).find(item => item.name === 'I8 폴더')?.id;
    assert.equal(typeof folderId, 'string', 'create-session-folder');
    session.normalizer.text(folderId);
    const ids = { big: bigId, small: smallId };

    // 2. Stop the backend and seed turn rows.
    await session.close();
    const turn = (id, position, status, extra = {}) => ({
      id, prompt: `요청 ${position}`, status, reply: '가'.repeat(10 + position * 40), progress: '', usage: null, createdAt: iso(1 + position % 50),
      attachments: [], dispatch: 'sent', dispatchedAt: iso(2 + position % 50), completedAt: iso(3 + position % 50), ...extra,
    });
    writer(db => {
      const insert = db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)');
      for (let position = 0; position < BIG_COUNT; position += 1) {
        const item = position === UNKNOWN_POSITION
          ? turn(BIG_TURN(position), position, 'unknown', { progress: '이전 실행의 완료 여부를 확인할 수 없어.', error: '앱이 실행 도중 종료됐어.' })
          : turn(BIG_TURN(position), position, 'completed');
        insert.run(bigId, position, item.id, JSON.stringify(item));
      }
      for (let position = 0; position < 3; position += 1) {
        // Add sending steering to the last small-session turn. Loading changes it to unknown, also seven characters,
        // so the cache comparison catches changes that a length-only comparison would miss.
        const extra = position === 2 ? { steers: [{ id: uid(3000), text: '', createdAt: iso(5), status: 'sending' }] } : {};
        const item = turn(SMALL_TURN(position), position, 'completed', extra);
        insert.run(smallId, position, item.id, JSON.stringify(item));
      }
    });
    await session.start();
    for (const [name, id] of Object.entries(ids)) record(`boot-${name}`, { kind: 'snapshot', sessionId: id }, shownView(must(await session.raw({ kind: 'snapshot', sessionId: id }), `snapshot-${name}`), id));
    after('boot', ids);

    // 3. Change headers only. Mark the last completed row (32) to detect extra writes.
    probe(bigId, 3);
    probe(bigId, UNKNOWN_POSITION - 1);
    await step('rename-big', { kind: 'rename-session', sessionId: bigId, title: '이름 바꾼 큰 대화' });
    after('rename-big', ids);
    probe(bigId, 10);
    await step('pin-big-on', { kind: 'set-session-pinned', sessionId: bigId, pinned: true });
    after('pin-big-on', ids);
    await step('pin-small-on', { kind: 'set-session-pinned', sessionId: smallId, pinned: true });
    await step('pin-small-off', { kind: 'set-session-pinned', sessionId: smallId, pinned: false });
    after('pin-small', ids);
    await step('move-big-to-folder', { kind: 'move-session-folder', sessionId: bigId, folderId });
    after('move-big-to-folder', ids);
    await step('move-big-to-none', { kind: 'move-session-folder', sessionId: bigId, folderId: null });
    after('move-big-to-none', ids);
    // Temporary header requests leave no SQLite rows due to isTemporary at the start of save. Bypassing it on header-only saves would create rows.
    const temporaryId = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model', temporary: true }), 'create-session-temporary').session?.id;
    assert.equal(typeof temporaryId, 'string', 'create-session temporary');
    session.normalizer.text(temporaryId);
    const temporaryRows = () => reader(db => ({
      sessions: Number(db.prepare('SELECT count(*) AS n FROM sessions WHERE id=?').get(temporaryId).n),
      turns: Number(db.prepare('SELECT count(*) AS n FROM turns WHERE session_id=?').get(temporaryId).n),
    }));
    await step('rename-temporary', { kind: 'rename-session', sessionId: temporaryId, title: '임시 대화 이름' });
    await step('pin-temporary', { kind: 'set-session-pinned', sessionId: temporaryId, pinned: true });
    await step('move-temporary-to-folder', { kind: 'move-session-folder', sessionId: temporaryId, folderId });
    record('temporary.stored', { table: 'sessions,turns', sessionId: temporaryId }, temporaryRows());

    // 4. Change one turn.
    await step('resolve-unknown-big', { kind: 'resolve-unknown', sessionId: bigId, turnId: UNKNOWN_TURN });
    after('resolve-unknown-big', ids);
    await step('resolve-unknown-big-again', { kind: 'resolve-unknown', sessionId: bigId, turnId: UNKNOWN_TURN });
    after('resolve-unknown-big-again', ids);

    // 5. Roll back after a save failure.
    probe(bigId, 3);
    probe(smallId, 1);
    after('failure-armed', ids);
    writer(db => db.exec("CREATE TRIGGER i8_block BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'i8 저장 막힘'); END;"));
    await step('rename-big-blocked', { kind: 'rename-session', sessionId: bigId, title: '막힌 이름' });
    await step('snapshot-after-blocked', { kind: 'snapshot', sessionId: bigId });
    after('rename-big-blocked', ids);
    writer(db => db.exec('DROP TRIGGER i8_block;'));
    // With the cache cleared, block only turn writes and check that the full save rolls back header and turns together, preserving the title.
    writer(db => db.exec("CREATE TRIGGER i8_block_turns_insert BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT, 'i8 요청 행 막힘'); END;"
      + " CREATE TRIGGER i8_block_turns_update BEFORE UPDATE ON turns BEGIN SELECT RAISE(ABORT, 'i8 요청 행 막힘'); END;"));
    await step('rename-big-turns-blocked', { kind: 'rename-session', sessionId: bigId, title: '요청 행이 막힌 이름' });
    after('rename-big-turns-blocked', ids);
    writer(db => db.exec('DROP TRIGGER i8_block_turns_insert; DROP TRIGGER i8_block_turns_update;'));
    await step('rename-big-after-trigger', { kind: 'rename-session', sessionId: bigId, title: '트리거를 지운 뒤 이름' });
    after('rename-big-after-trigger', ids);
    await step('pin-small-after-trigger', { kind: 'set-session-pinned', sessionId: smallId, pinned: true });
    after('pin-small-after-trigger', ids);

    // 6. Read after restarting with changes intact.
    await session.close();
    after('closed-1', ids);
    await session.start();
    for (const [name, id] of Object.entries(ids)) record(`reopen-${name}`, { kind: 'snapshot', sessionId: id }, shownView(must(await session.raw({ kind: 'snapshot', sessionId: id }), `snapshot-${name}`), id));

    // 7. Add, delete and edit turns directly in SQLite while stopped, then restart and read because requests cannot exercise these paths.
    await session.close();
    writer(db => {
      // Clear markers cached during restart because they no longer reveal rewrites. Add fresh ones below.
      for (const row of db.prepare('SELECT session_id, position, record FROM turns').all()) {
        const value = JSON.parse(String(row.record));
        if (value.i8Probe === undefined) continue;
        delete value.i8Probe;
        db.prepare('UPDATE turns SET record=? WHERE session_id=? AND position=?').run(JSON.stringify(value), row.session_id, row.position);
      }
      db.prepare('DELETE FROM turns WHERE session_id=? AND position=?').run(bigId, UNKNOWN_POSITION);
      const middle = db.prepare('SELECT record FROM turns WHERE session_id=? AND position=?').get(bigId, 5);
      db.prepare('UPDATE turns SET record=? WHERE session_id=? AND position=?').run(JSON.stringify({ ...JSON.parse(String(middle.record)), reply: '고친 글' }), bigId, 5);
      const added = turn(SMALL_TURN(3), 3, 'completed');
      db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)').run(smallId, 3, added.id, JSON.stringify(added));
    });
    after('edited', ids);
    await session.start();
    for (const [name, id] of Object.entries(ids)) record(`edited-${name}`, { kind: 'snapshot', sessionId: id }, shownView(must(await session.raw({ kind: 'snapshot', sessionId: id }), `snapshot-${name}`), id));
    probe(bigId, 20);
    probe(smallId, 0);
    await step('pin-big-off-after-edit', { kind: 'set-session-pinned', sessionId: bigId, pinned: false });
    after('pin-big-off-after-edit', ids);
    await step('rename-small-after-edit', { kind: 'rename-session', sessionId: smallId, title: '고친 뒤 작은 대화' });
    after('rename-small-after-edit', ids);

    // 8. Check SQLite after shutdown.
    await session.close();
    after('closed-2', ids);

    // 9. Check timestamps and baseline.
    session.assertTimes();
    checkBaseline('I8-store-save', { steps: session.steps });
  });
});
