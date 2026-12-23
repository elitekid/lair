// Exercise schedule-save, schedule-action and schedule-precheck-get. Register a workspace, schedule a distant one-time run and retry with the same request ID.
// Edit the name and prompt, pause, resume, pause again and add recurrence and a precheck while paused. Compare regular and temporary-view remote access.
// Switch to GitHub events while paused, then check seen, rejected runs, repeated deletion and invalid inputs.
// Only the distant one-time schedule is active. Save recurring and event schedules only while paused and send only rejected run requests.
// Keep deterministic fields from snapshot schedule lists and items requiring attention.
// Convert createdAt, updatedAt, nextAt, armedAt and checkedAt to booleans because future nextAt exceeds the normalizer's time range.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, untilClockMoves, withSession } from './harness/scenario.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TIME_KEY = /(At|_at|Time)$/;
// Use fixed UUID-shaped request IDs aliased in encounter order.
const rid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// Replace timestamps in every response with placeholders for a stable baseline.
const stripTimes = (value) => Array.isArray(value)
  ? value.map(stripTimes)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, TIME_KEY.test(key) && item !== undefined ? '<time>' : stripTimes(item)]))
    : value;

test('R1 예약 저장·동작·사전 검사 조회', async () => {
  await withSession(async session => {
    // Schedule once at 09:00 local time on June 15 two years from the current year. Mask the year-dependent string.
    const year = new Date().getFullYear() + 2;
    const onceAt = `${year}-06-15T09:00`;
    const onceMs = new Date(year, 5, 15, 9, 0).getTime();
    session.normalizer.addLiteral(onceAt, '<once-at>');

    // Track first and previous timestamps per schedule to record equality and changes as booleans.
    const clocks = new Map();
    const view = (item) => {
      const created = Date.parse(item.createdAt);
      const updated = Date.parse(item.updatedAt);
      const next = item.nextAt === undefined ? null : Date.parse(item.nextAt);
      const first = clocks.get(item.id) ?? { created, next, updated };
      const last = clocks.get(item.id) ?? first;
      clocks.set(item.id, { created: first.created, next: first.next ?? next, updated });
      const github = item.github;
      return {
        id: item.id,
        name: item.name,
        prompt: item.prompt,
        repeat: item.repeat,
        engine: item.engine,
        model: item.model,
        projectPath: item.projectPath,
        paused: item.paused === true,
        done: item.done === true,
        hasNext: next !== null,
        nextIsOnce: next === onceMs,
        nextSameAsFirst: next !== null && next === first.next,
        createdSameAsFirst: created === first.created,
        updatedAfterCreated: updated > created,
        updatedSincePrevious: updated !== last.updated,
        precheck: item.precheck ?? null,
        precheckGen: item.precheckGen ?? 0,
        runs: (item.runs ?? []).length,
        running: item.running === true,
        saveRequestId: item.saveRequestId ?? null,
        failSeq: item.failSeq ?? 0,
        github: github === undefined ? null : {
          // On switching from time to event scheduling, the generation starts at the current time in ms plus one and varies per run.
          gen: typeof github.gen === 'number' && github.gen > 1e12 ? '<clock>' : github.gen,
          hasArmed: github.armedAt !== undefined,
          hasChecked: github.checkedAt !== undefined,
          primed: github.primed === true,
          repo: github.repo ?? null,
          errorCode: github.errorCode ?? null,
          error: github.error ?? null,
          pending: (github.pending ?? []).length,
          hasLatest: github.latest !== undefined,
          partial: github.partial === true,
        },
      };
    };
    const project = (value) => {
      if (!value || typeof value !== 'object' || value.rejected || !Array.isArray(value.schedules)) return stripTimes(value);
      return {
        schedules: value.schedules.map(view),
        attention: (value.attention ?? []).filter(item => item.kind === 'schedule')
          .map(item => ({ key: item.key, scheduleId: item.scheduleId, detail: item.detail, count: item.count })),
      };
    };

    // Record like session.call after projecting responses as above. Include value keys because remote response shapes may differ.
    const call = async (label, request, options) => {
      const response = await session.raw(request, options);
      const shown = 'value' in response
        ? { value: project(response.value), ...(options?.remote ? { valueKeys: Object.keys(response.value ?? {}).sort() } : {}) }
        : stripTimes(response);
      session.steps.push({
        step: label,
        request: session.normalizer.normalize(request, `${label}.request`),
        response: session.normalizer.normalize(shown, label),
      });
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const rejected = (response, label) => assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
    const only = (snapshot) => {
      assert.equal(snapshot.schedules.length, 1, '예약은 하나여야 해');
      return snapshot.schedules[0];
    };
    // Wait for Date.now to advance between saves so updatedAt comparisons are meaningful.
    const mutate = async (label, request, options) => { await untilClockMoves(); return call(label, request, options); };

    // 1. Register a workspace containing the schedule directory.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));

    const base = {
      name: '아침 점검',
      prompt: '어제 바뀐 파일을 훑어 줘.',
      engine: 'codex',
      model: 'gpt-char-model',
      projectPath,
    };
    const onceRepeat = { kind: 'once', at: onceAt };

    // 2. Create a distant one-time schedule with nextAt equal to the supplied time.
    const created = only(must(await call('save-once-create', { kind: 'schedule-save', requestId: rid(1), schedule: { ...base, repeat: onceRepeat } }), 'save-once-create'));
    assert.equal(Date.parse(created.nextAt), onceMs);
    assert.equal(created.paused, undefined);
    const id = created.id;

    // 3. Repeating the request ID returns current state without creating a duplicate.
    const again = only(must(await call('save-once-resend', { kind: 'schedule-save', requestId: rid(1), schedule: { ...base, repeat: onceRepeat } }), 'save-once-resend'));
    assert.equal(again.id, id);

    // 4. Editing the name and prompt preserves the interval and avoids recalculating nextAt.
    const edited = only(must(await mutate('save-once-edit', { kind: 'schedule-save', requestId: rid(2), id, schedule: { ...base, name: '아침 점검(고침)', prompt: '어제 바뀐 파일을 훑고 요약해 줘.', repeat: onceRepeat } }), 'save-once-edit'));
    assert.equal(edited.createdAt, created.createdAt);
    assert.equal(edited.nextAt, created.nextAt);
    assert.equal(edited.name, '아침 점검(고침)');

    // 5. Pause clears nextAt, resume restores the future time, then pause again and repeat pause while paused.
    const paused = only(must(await mutate('pause', { kind: 'schedule-action', id, action: 'pause' }), 'pause'));
    assert.equal(paused.paused, true);
    assert.equal(paused.nextAt, undefined);
    const resumed = only(must(await mutate('resume', { kind: 'schedule-action', id, action: 'resume' }), 'resume'));
    assert.equal(resumed.paused, undefined);
    assert.equal(Date.parse(resumed.nextAt), onceMs);
    only(must(await mutate('pause-again', { kind: 'schedule-action', id, action: 'pause' }), 'pause-again'));
    only(must(await call('pause-twice', { kind: 'schedule-action', id, action: 'pause' }), 'pause-twice'));

    // 6. Add daily recurrence and a precheck while paused. No next run is set. Snapshots summarize the command and local reads return it verbatim.
    const daily = { kind: 'daily', time: '09:30' };
    const command = 'test -f ./ready.flag';
    const toDaily = only(must(await mutate('save-daily-precheck', { kind: 'schedule-save', requestId: rid(3), id, schedule: { ...base, name: '아침 점검(고침)', repeat: daily, precheck: { command, attachOutput: true } } }), 'save-daily-precheck'));
    assert.equal(toDaily.paused, true);
    assert.equal(toDaily.nextAt, undefined);
    assert.deepStrictEqual(toDaily.precheck, { set: true, attachOutput: true });
    const got = must(await call('precheck-get-local', { kind: 'schedule-precheck-get', id }), 'precheck-get-local');
    assert.deepStrictEqual(got, { precheck: { command, attachOutput: true } });

    // 7. Remote access
    // 7-1. Full-access remote devices can read the raw command without temporary viewing permission.
    must(await call('remote-precheck-get', { kind: 'schedule-precheck-get', id }, { remote: true }), 'remote-precheck-get');
    // 7-2. Regular remote saves retain the command just like local saves.
    //      Only AI saves via app actions ignore command input in scheduleHandlers. Remote saves allow new commands, one-time schedules and directory changes.
    //      Those cases would create active schedules or affect later checks without distinguishing remote behavior.
    await mutate('remote-save-other-precheck', { kind: 'schedule-save', requestId: rid(4), id, schedule: { ...base, name: '원격에서 고침', repeat: daily, precheck: { command: 'echo remote', attachOutput: false } } }, { remote: true });
    // 7-6. Remote devices with temporary viewing permission can read, edit and save like local clients.
    const temp = { remote: true, tempVisible: true };
    await call('temp-precheck-get', { kind: 'schedule-precheck-get', id }, temp);
    await mutate('temp-save-precheck-edit', { kind: 'schedule-save', requestId: rid(8), id, schedule: { ...base, name: '임시 보기에서 고침', repeat: daily, precheck: { command: 'test -d ./build' } } }, temp);
    await call('temp-precheck-get-after-edit', { kind: 'schedule-precheck-get', id }, temp);
    // Verify stored values locally because remote responses may expose only selected fields.
    must(await call('precheck-get-local-after-remote', { kind: 'schedule-precheck-get', id }), 'precheck-get-local-after-remote');

    // 9a. A time-based run with eventKey fails before creating a run record. The schedule stays paused.
    rejected(await call('run-event-key-on-time', { kind: 'schedule-action', id, action: 'run', requestId: rid(9), eventKey: 'pr-opened:1' }), 'run-event-key-on-time');

    // 8. Switch to GitHub events while paused. Omitting the unsupported precheck clears it. Pausing prevents lookups and external calls.
    const github = { kind: 'github', event: 'pr-opened', branch: 'main' };
    const toGithub = only(must(await mutate('save-github', { kind: 'schedule-save', requestId: rid(10), id, schedule: { ...base, name: '이벤트 점검', repeat: github } }), 'save-github'));
    assert.equal(toGithub.paused, true);
    assert.equal(toGithub.nextAt, undefined);
    assert.ok(toGithub.github, '이벤트 상태가 있어야 해');

    // 9b. With no failures, seen changes nothing. Reject run for a missing ID.
    only(must(await call('seen-no-failure', { kind: 'schedule-action', id, action: 'seen' }), 'seen-no-failure'));
    rejected(await call('run-missing-id', { kind: 'schedule-action', id: MISSING, action: 'run', requestId: rid(11) }), 'run-missing-id');

    // 9-r. Restart with the same data directory and check the paused event schedule through loading, recovery, initial check and listing.
    const beforeRestart = only(must(await call('snapshot-before-restart', { kind: 'snapshot' }), 'snapshot-before-restart'));
    await session.close();
    await session.start();
    const afterRestart = only(must(await call('snapshot-after-restart', { kind: 'snapshot' }), 'snapshot-after-restart'));
    assert.deepStrictEqual(afterRestart, beforeRestart);

    // 10. Test invalid inputs while the schedule exists so the next snapshot can confirm the list is unchanged.
    const refused = [
      ['save-bad-repeat', { kind: 'schedule-save', requestId: rid(20), schedule: { ...base, repeat: { kind: 'yearly' } } }],
      ['save-bad-time', { kind: 'schedule-save', requestId: rid(21), schedule: { ...base, repeat: { kind: 'daily', time: '25:00' } } }],
      ['save-past-once', { kind: 'schedule-save', requestId: rid(22), schedule: { ...base, repeat: { kind: 'once', at: '2000-01-01T00:00' } } }],
      ['save-empty-prompt', { kind: 'schedule-save', requestId: rid(23), schedule: { ...base, prompt: '   ', repeat: onceRepeat } }],
      ['save-empty-name', { kind: 'schedule-save', requestId: rid(24), schedule: { ...base, name: '  ', repeat: onceRepeat } }],
      ['save-bad-engine', { kind: 'schedule-save', requestId: rid(25), schedule: { ...base, engine: 'no-such-engine', repeat: onceRepeat } }],
      // Gemini is supported but disabled by default, so selecting it returns engine-off.
      ['save-engine-off', { kind: 'schedule-save', requestId: rid(26), schedule: { ...base, engine: 'gemini', repeat: onceRepeat } }],
      ['save-missing-id', { kind: 'schedule-save', requestId: rid(27), id: MISSING, schedule: { ...base, repeat: onceRepeat } }],
      ['save-precheck-multiline', { kind: 'schedule-save', requestId: rid(29), schedule: { ...base, repeat: daily, precheck: { command: 'echo a\necho b' } } }],
      ['action-bad-action', { kind: 'schedule-action', id, action: 'explode' }],
      ['action-missing-pause', { kind: 'schedule-action', id: MISSING, action: 'pause' }],
      ['precheck-get-missing', { kind: 'schedule-precheck-get', id: MISSING }],
    ];
    for (const [label, request] of refused) rejected(await call(label, request), label);

    // 10b. One-time schedules now accept prechecks. Use a distant time to avoid execution and delete immediately to preserve later lists.
    const savedOnce = must(await mutate('save-precheck-on-once', { kind: 'schedule-save', requestId: rid(28), schedule: { ...base, repeat: onceRepeat, precheck: { command: 'true' } } }), 'save-precheck-on-once');
    const onceCheck = savedOnce.schedules.find(item => item.id !== id);
    assert.ok(onceCheck?.precheck, '한 번짜리에도 사전 검사가 남아야 해');
    must(await mutate('delete-precheck-on-once', { kind: 'schedule-action', id: onceCheck.id, action: 'delete' }), 'delete-precheck-on-once');

    // 9c. Delete twice with the same ID. Deleting a missing schedule returns a snapshot.
    const deleted = must(await mutate('delete', { kind: 'schedule-action', id, action: 'delete' }), 'delete');
    assert.deepStrictEqual(deleted.schedules, []);
    must(await call('delete-again', { kind: 'schedule-action', id, action: 'delete' }), 'delete-again');

    // 11. Check the empty schedule list and snapshot for deletion of a missing ID.
    const last = must(await call('final-empty', { kind: 'schedule-action', id: MISSING, action: 'delete' }), 'final-empty');
    assert.deepStrictEqual(last.schedules, []);

    await session.close();
    session.assertTimes();
    checkBaseline('R1-schedules', { steps: session.steps });
  });
});
