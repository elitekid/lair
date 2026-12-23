// Save tags, pane sets, summary models, approvals, notifications, memory expiry, schedule effects and note overwrites via requests. Reopen and read them.
// Copy a real export bundle to the isolated receiving directory, apply without transfer and undo after restart.
// Exclude engine-dependent summaries, memory candidates and scheduled AI runs. Seed completed turns and summaries offline, check cache reads and deletion, future schedules and effects.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { copyFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { sortDumpRows, syncTurnDetails } from './harness/tables.mjs';

test('S5 옆 표 저장과 재기동', async () => {
  await withSession(async session => {
    const ask = async request => {
      const result = await session.raw(request);
      assert.equal(result.error, undefined, request.kind + ' ' + result.error);
      return result.value;
    };
    const work = join(session.root, 'work');
    const projectPath = join(work, 'proj');
    mkdirSync(projectPath, { recursive: true });
    await ask({ kind: 'set-workspace', path: work });
    await ask({ kind: 'add-project', path: projectPath });
    const { session: chat } = await ask({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' });
    const sessionId = chat.id;
    session.normalizer.text(sessionId);
    const turnId = '22222222-2222-4222-8222-222222222222';
    const summaryId = '33333333-3333-4333-8333-333333333333';
    const createdAt = '2026-05-01T00:00:00.000Z';
    const reply = '저장된 답의 본문입니다.'.repeat(40);
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      const turn = { id: turnId, prompt: '요청', status: 'completed', reply, progress: '', usage: null,
        createdAt, completedAt: createdAt, attachments: [] };
      db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?,0,?,?)').run(sessionId, turnId, JSON.stringify(turn));
      syncTurnDetails(db);
      db.prepare('INSERT INTO reply_summaries (id, session_id, turn_id, scope, target_hash, text, engine, model, created_at)'
        + ' VALUES (?,?,?,?,?,?,?,?,?)').run(summaryId, sessionId, turnId, 'reply',
          createHash('sha256').update(reply).digest('hex'), '저장된 요약', 'codex', 'char-model', createdAt);
    } finally { db.close(); }
    await session.start();

    // Pane set revision starts from the clock. Log at and list now also fall outside common timestamp keys.
    const show = value => session.normalizer.normalize(JSON.parse(JSON.stringify(value, (key, item) => {
      if (key === 'now' || key === 'at') return '<t>';
      if (key === 'revision' && item > 1e12) return '<revision>';
      return item;
    })));
    const settings = value => ({
      tags: value.tags, tagId: value.session?.tagId, approvalOverride: value.session?.approvalOverride,
      notifications: value.notifications, consent: value.approvalConsented, defaults: value.newChatDefault,
    });
    const step = async (request, project = value => value) => {
      const value = await ask(request);
      session.steps.push(show({ request, response: project(value) }));
      return value;
    };
    const stored = () => {
      const dump = session.rawDump(['app_settings', 'sessions', 'pane_sets', 'reply_summary_settings', 'reply_summaries',
        'common_memories', 'common_memory_log', 'schedules', 'effects', 'auto_runs', 'auto_gaps',
        'notes', 'transfer_origins', 'transfer_undo']);
      for (const items of Object.values(dump)) {
        for (const row of items) if (row.record) row.record = JSON.parse(row.record);
      }
      return sortDumpRows(show(dump));
    };
    await step({ kind: 'create-tag', name: '조사', color: 'moss', sessionId }, settings);
    const layout = { tree: { type: 'leaf', paneId: 'one' }, panes: { one: { id: 'one', sessionId } }, focusedPaneId: 'one' };
    await step({ kind: 'pane-sets-save', upsert: [{ id: 'set-1', name: '첫 배치', layout, manual: true }] });
    await step({ kind: 'reply-summary-settings-set', models: { codex: 'char-model' } });
    await step({ kind: 'set-new-chat-approval', approval: 'workspace' }, settings);
    await step({ kind: 'set-session-approval', sessionId, approval: 'ask' }, settings);
    await step({ kind: 'set-notifications', os: false }, settings);
    const memory = action => step({ kind: 'common-memory', action });
    const added = await memory({ kind: 'add', scope: 'global', text: '짧은 문장으로 답해 줘' });
    await memory({ kind: 'expire', id: added.memory.id, rev: added.memory.rev });
    await step({
      kind: 'schedule-save', requestId: '11111111-1111-4111-8111-111111111111',
      schedule: { name: '점검', prompt: '점검해 줘', engine: 'codex', model: 'gpt-char-model', projectPath,
        repeat: { kind: 'once', at: (new Date().getFullYear() + 2) + '-06-15T09:00' } },
    }, value => value.schedules);

    const note = await step({ kind: 'note-save', id: null, body: '같은 제목\n수신할 본문', expectedRevision: 0 });
    const { packageId } = await ask({ kind: 'transfer-export', selection: { kind: 'notes', ids: [note.id] } });
    const root = join(session.directory, 'transfer');
    mkdirSync(join(root, 'in'), { recursive: true });
    copyFileSync(join(root, 'out', packageId), join(root, 'in', packageId));
    await step({ kind: 'note-save', id: note.id, body: '같은 제목\n되살릴 본문', expectedRevision: 1 });
    const preview = await step({ kind: 'transfer-inspect', packageId }, value =>
      value.items.map(({ key, state, choices }) => ({ key, state, choices })));
    const { undoId } = await step({ kind: 'transfer-apply', packageId, confirmed: true,
      choices: [{ key: preview.items[0].key, choice: 'overwrite' }] });
    assert.ok(undoId);
    checkBaseline('S5-side-tables', { steps: session.steps.splice(0), rows: stored() });

    await session.close();
    await session.start();
    await step({ kind: 'snapshot', sessionId }, settings);
    await step({ kind: 'list-tags', sessionId, forAi: true });
    await step({ kind: 'pane-sets-read' });
    await step({ kind: 'reply-summary-settings' });
    await step({ kind: 'reply-summary-list', sessionId });
    await step({ kind: 'reply-summary-get', sessionId, turnId });
    await step({ kind: 'reply-summary-run', sessionId, turnId });
    await memory({ kind: 'list', sessionId });
    await memory({ kind: 'list-log' });
    await step({ kind: 'schedule-list' });
    await step({ kind: 'list-effects', action: 'schedule-save' });
    await step({ kind: 'note-read', id: note.id });
    const reopened = stored();
    await step({ kind: 'reply-summary-delete', sessionId, turnId, id: summaryId });
    await step({ kind: 'reply-summary-list', sessionId });
    await step({ kind: 'transfer-undo', undoId });
    await step({ kind: 'note-read', id: note.id });
    checkBaseline('S5-reopened', { steps: session.steps, reopened, undone: stored() });
  });
});
