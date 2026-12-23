// Record what opening each restore-plan adds to app history. In src/backend/file-restore.ts, plan takes a snapshot for comparison
//   (opId 'judge-<uuid>', stage 'op', owner 'outside'), writes a SQLite checkpoints row and hidden repository ref, and consumes checkpoint_gaps.
//   Record these effects without asserting them so changes remain visible. No fake engine.
// Create a workspace, non-Git proj directory and session. Stop the backend and use SessionStore and CheckpointVault to capture service-compatible checkpoints.
//   Start with a.txt, b.txt and keep.txt. Change a.txt and b.txt, save the completed request with key, dir, before and after, then restart.
// Compare item decisions and version hash shapes and equality for plan-1 and plan-2. Edit b.txt externally, create plan-3 and run with its hash without overwrite. Check files.
//   Stop the backend, add a gap, restart and create plan-4 and plan-5. Count checkpoint_gaps read-only while running.
//   After shutdown, record checkpoints by seq (stage, operation, owner, gaps, interference, previous row, changes and session/request matches), gap count, masked refs and final files.
// Mask IDs, UUIDs and ref suffixes. Keep only { type, length, hex } for version hashes and omit timestamps and commit hashes.
// Cover item decisions, comparison rows and refs per plan, gap consumption and before/after rows and refs from execution.
// Exclude hidden commit contents, refs/lair-view names (count only), concurrent edits, overlapping sessions, phone and remote paths.
// Record response error and code. Assert only setup failures in checkpoint change lists or session persistence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const { SessionStore, CheckpointVault } = createRequire(import.meta.url)('../../dist/char/write-fixture.cjs');

const TURN = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = 'z10-restore-run-0001';
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

test('Z10 되돌리기 계획 기록', async () => {
  await withSession(async session => {
    const record = (label, request, shown) => session.steps.push({
      step: label,
      request: session.normalizer.normalize(request, `${label}.request`),
      response: session.normalizer.normalize(shown, label),
    });
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const failure = (response) => ({ error: response.error, code: response.code ?? null, i18n: response.i18n ?? null });
    const hashShape = (hash) => ({ type: typeof hash, length: typeof hash === 'string' ? hash.length : null, hex: typeof hash === 'string' && /^[0-9a-f]+$/.test(hash) });
    const call = async (label, request, shownOf, shownRequest = request) => {
      const response = await session.raw(request);
      record(label, shownRequest, shownOf(response));
      return response;
    };
    // Plan response with all decision fields (sorted string and boolean keys) and version hash shape
    const planShown = (response) => {
      if (response.error !== undefined) return failure(response);
      const value = response.value ?? {};
      return {
        ok: value.ok, reason: value.reason ?? null, kind: value.kind, hasTurnId: value.turnId !== undefined, hash: hashShape(value.hash),
        items: (value.items ?? []).map(item => Object.fromEntries(Object.keys(item).sort()
          .filter(name => typeof item[name] === 'string' || typeof item[name] === 'boolean')
          .map(name => [name, item[name]]))),
        otherSessions: value.otherSessions ?? null,
      };
    };
    // Run response with stage, counts, per-file results and deletion list
    const runShown = (response) => {
      if (response.error !== undefined) return failure(response);
      const value = response.value ?? {};
      return {
        opId: value.opId, kind: value.kind, stage: value.stage, wrote: value.wrote, trashed: value.trashed, skipped: value.skipped, unknown: value.unknown ?? null,
        error: value.error ?? null, results: (value.results ?? []).map(item => ({ path: item.path, action: item.action, outcome: item.outcome, reason: item.reason ?? null })),
        pendingTrash: value.pendingTrash ?? null,
      };
    };

    // 1. Create the workspace, non-Git proj directory and session.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const proj = realpathSync(join(work, 'proj'));
    writeFileSync(join(proj, 'a.txt'), 'a-before\n');
    writeFileSync(join(proj, 'b.txt'), 'b-before\n');
    writeFileSync(join(proj, 'keep.txt'), 'keep\n');
    must(await session.raw({ kind: 'add-project', path: proj }), 'add-project');
    const sessionId = must(await session.raw({ kind: 'create-session', projectPath: proj, engine: 'codex', model: 'char-model' }), 'create-session').session?.id;
    assert.equal(typeof sessionId, 'string', 'create-session');
    // Aliases follow encounter order. Assign session and request aliases first in a consistent order.
    for (const id of [sessionId, TURN]) session.normalizer.text(id);
    await session.close();

    // 2. With the backend stopped, capture service-compatible before and after checkpoints and save the request in the session.
    const store = new SessionStore(session.directory, { upgrade: false });
    const vault = new CheckpointVault(session.directory, store);
    try {
      const before = await vault.snapshot({ key: proj, dir: proj, sessionId, turnId: TURN, stage: 'before' });
      assert.equal(before.ok, true, `앞 스냅숏: ${before.reason}`);
      writeFileSync(join(proj, 'a.txt'), 'a-after\n');
      writeFileSync(join(proj, 'b.txt'), 'b-after\n');
      const after = await vault.snapshot({ key: proj, dir: proj, sessionId, turnId: TURN, stage: 'after' });
      assert.equal(after.ok, true, `뒤 스냅숏: ${after.reason}`);
      assert.deepEqual(after.record.changes.map(change => `${change.status[0]}:${change.path}`).sort(), ['M:a.txt', 'M:b.txt'], '요청이 바꾼 파일');
      const sessions = store.load();
      const target = sessions.get(sessionId);
      assert.ok(target, '대화가 있어야 해');
      target.turns.push({
        id: TURN, prompt: '파일 둘을 바꿔 줘', status: 'completed', reply: '', progress: '', usage: null, createdAt: iso(1), completedAt: iso(2), attachments: [],
        checkpoint: { key: proj, dir: proj, before: before.record.id, after: after.record.id },
      });
      store.save(target);
    } finally { store.close(); }

    // 3. Restart the backend and record each step.
    await session.start();
    const filesNow = () => Object.fromEntries(['a.txt', 'b.txt', 'keep.txt'].map(name => {
      try { return [name, readFileSync(join(proj, name), 'utf8')]; } catch { return [name, null]; }
    }));
    const planRequest = { kind: 'restore-plan', sessionId, turnId: TURN };

    // a. Compare decisions and version hashes across two identical plans, each with a fresh comparison snapshot.
    const plan1 = await call('plan-1', planRequest, planShown);
    const plan2 = await call('plan-2', planRequest, response => ({ ...planShown(response), sameHashAsPlan1: response.value?.hash === plan1.value?.hash }));

    // b. Change b.txt outside the request and plan again.
    writeFileSync(join(proj, 'b.txt'), 'b-outside\n');
    const plan3 = await call('plan-3', planRequest, planShown);

    // c. Run with the plan-3 version hash and no overwrite.
    const runRequest = { kind: 'restore-run', sessionId, turnId: TURN, requestId: REQUEST_ID, planHash: plan3.value?.hash, overwrite: [] };
    await call('run', runRequest, runShown, { ...runRequest, planHash: '<계획 판 해시>' });
    record('files-after-run', { kind: 'fs', path: '<proj>' }, filesNow());

    // d. Stop the backend, add a gap, restart and repeat the same plan twice.
    await session.close();
    {
      const gapStore = new SessionStore(session.directory, { upgrade: false });
      try { gapStore.markCheckpointGap(proj); } finally { gapStore.close(); }
    }
    await session.start();
    await call('plan-4', planRequest, planShown);
    await call('plan-5', planRequest, planShown);
    // Use a read-only connection to count gap rows while the backend runs.
    try {
      const db = new DatabaseSync(join(session.directory, 'lair.sqlite'), { readOnly: true });
      try {
        record('gaps-after-plans', { kind: 'sqlite', table: 'checkpoint_gaps', readOnly: true }, { count: Number(db.prepare('SELECT COUNT(*) AS n FROM checkpoint_gaps').get().n) });
      } finally { db.close(); }
    } catch (error) {
      record('gaps-after-plans', { kind: 'sqlite', table: 'checkpoint_gaps', readOnly: true }, { error: String(error instanceof Error ? error.message : error).split('\n')[0] });
    }

    // e. Stop the backend and read checkpoint rows and the gap count from SQLite.
    await session.close();
    {
      const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
      try {
        const rows = db.prepare('SELECT seq, id, record FROM checkpoints ORDER BY seq').all();
        const position = new Map(rows.map((row, index) => [String(row.id), index + 1]));
        record('stored-checkpoints', { kind: 'sqlite', table: 'checkpoints' }, rows.map((row, index) => {
          const stored = JSON.parse(String(row.record));
          const opId = typeof stored.opId === 'string' ? stored.opId : null;
          let prev = null;
          if (typeof stored.prev === 'string') {
            prev = index > 0 && stored.prev === String(rows[index - 1].id) ? 'previous-row' : position.has(stored.prev) ? `#${position.get(stored.prev)}` : '<unknown-row>';
          }
          return {
            stage: stored.stage,
            op: opId === null ? null : opId.startsWith('judge-') ? 'judge' : 'op',
            owner: stored.owner,
            broken: stored.broken === true,
            interleaved: stored.interleaved === true,
            prev,
            changes: (stored.changes ?? []).map(change => `${change.status}:${change.path}`).sort(),
            sessionIsChat: stored.sessionId === sessionId,
            turnIsTarget: stored.turnId === TURN,
          };
        }));
        record('stored-gaps', { kind: 'sqlite', table: 'checkpoint_gaps' }, { count: Number(db.prepare('SELECT COUNT(*) AS n FROM checkpoint_gaps').get().n) });
      } finally { db.close(); }
    }

    // f. Mask IDs and sort hidden repository ref names. Count view refs only.
    {
      const repo = join(session.directory, 'checkpoints', createHash('sha256').update(proj).digest('hex').slice(0, 16));
      const label = { kind: 'git', gitDir: '<dir>/checkpoints/<repo>', command: 'for-each-ref' };
      try {
        const names = execFileSync('git', ['--git-dir', repo, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).split('\n').filter(Boolean);
        const view = names.filter(name => name.startsWith('refs/lair-view/'));
        const shapeOf = (name) => name
          .split(sessionId).join('<chat>')
          .split(TURN).join('<turn>')
          .replace(new RegExp(`judge-${UUID_SOURCE}`, 'g'), 'judge-<uuid>')
          .replace(new RegExp(UUID_SOURCE, 'g'), '<uuid>')
          .replace(/-[0-9a-f]{8}$/, '-<8>');
        record('hidden-refs', label, { refs: names.filter(name => !name.startsWith('refs/lair-view/')).map(shapeOf).sort(), lairView: view.length });
      } catch (error) {
        record('hidden-refs', label, { error: String(error instanceof Error ? error.message : error).split('\n')[0] });
      }
    }

    // g. Final file state
    record('files-final', { kind: 'fs', path: '<proj>' }, filesNow());

    session.assertTimes();
    checkBaseline('Z10-restore-plan-records', { steps: session.steps });
  });
});
