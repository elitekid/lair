// Send paired invalid AppRequest inputs and adjacent valid boundary values directly to the backend. Record errors, codes and i18n fields.
// An empty directory can cause downstream errors even for valid inputs. Compare messages with the paired rejection to identify validation success.
// Summarize object response values over 2000 JSON characters by sorted top-level keys. Preserve errors and smaller values.
// Record error messages verbatim so changes during migration to localization keys remain visible.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const TURN = '22222222-2222-4222-8222-222222222222';
const OP = '33333333-3333-4333-8333-333333333333';

const CASES = [
  ['request-null', null],
  ['kind-missing', {}],
  ['kind-number', { kind: 5 }],
  ['kind-unknown', { kind: 'no-such-kind' }],
  ['snapshot-bad-session-id', { kind: 'snapshot', sessionId: 'not-a-uuid' }],
  ['snapshot-turn-limit-zero', { kind: 'snapshot', turnLimit: 0 }],
  ['snapshot-turn-limit-fraction', { kind: 'snapshot', turnLimit: 1.5 }],
  ['restore-plan-two-ids', { kind: 'restore-plan', sessionId: SESSION, turnId: TURN, opId: OP }],
  ['restore-plan-no-id', { kind: 'restore-plan', sessionId: SESSION }],
  ['restore-plan-bad-session-id', { kind: 'restore-plan', sessionId: 'abc', turnId: TURN }],
  ['restore-plan-bad-turn-id', { kind: 'restore-plan', sessionId: SESSION, turnId: 'abc' }],
  ['list-chat-folder-projects-extra-field', { kind: 'list-chat-folder-projects', extra: 1 }],
  ['inspect-imported-folders-extra-field', { kind: 'inspect-imported-folders', extra: 1 }],
  ['rename-session-empty-title', { kind: 'rename-session', sessionId: SESSION, title: '   ' }],
  ['rename-session-control-char', { kind: 'rename-session', sessionId: SESSION, title: '줄\n바꿈' }],
  ['rename-session-81-chars', { kind: 'rename-session', sessionId: SESSION, title: '가'.repeat(81) }],
  ['stop-bad-session-id', { kind: 'stop', sessionId: 'abc' }],
  ['set-session-pinned-not-boolean', { kind: 'set-session-pinned', sessionId: SESSION, pinned: 'yes' }],
  ['folder-status-relative-path', { kind: 'folder-status', path: 'relative/path' }],
];

// For valid boundary values, rejected names the adjacent invalid case in CASES.
const VALID = (directory) => [
  ['snapshot-turn-limit-one', { kind: 'snapshot', turnLimit: 1 }, 'snapshot-turn-limit-zero'],
  ['snapshot-turn-limit-one-vs-fraction', { kind: 'snapshot', turnLimit: 1 }, 'snapshot-turn-limit-fraction'],
  ['restore-plan-turn-id-only', { kind: 'restore-plan', sessionId: SESSION, turnId: TURN }, 'restore-plan-no-id'],
  ['restore-plan-op-id-only', { kind: 'restore-plan', sessionId: SESSION, opId: OP }, 'restore-plan-two-ids'],
  ['rename-session-80-chars', { kind: 'rename-session', sessionId: SESSION, title: '가'.repeat(80) }, 'rename-session-81-chars'],
  ['rename-session-1-char', { kind: 'rename-session', sessionId: SESSION, title: '가' }, 'rename-session-empty-title'],
  ['set-session-pinned-true', { kind: 'set-session-pinned', sessionId: SESSION, pinned: true }, 'set-session-pinned-not-boolean'],
  ['stop-valid-uuid', { kind: 'stop', sessionId: SESSION }, 'stop-bad-session-id'],
  ['folder-status-absolute-path', { kind: 'folder-status', path: directory }, 'folder-status-relative-path'],
];

test('V1 입력 검사', async () => {
  await withSession(async session => {
    const rejected = new Map();
    for (const [label, request] of CASES) rejected.set(label, await session.call(label, request));
    assert.ok(CASES.length >= 15);

    for (const [label, request, pairedWith] of VALID(session.directory)) {
      const answer = await session.call(label, request);
      const paired = rejected.get(pairedWith);
      assert.ok('error' in paired, `${pairedWith} 는 거절돼야 해`);
      // A value or an error message distinct from the validation rejection indicates validation passed.
      assert.ok(!('error' in answer) || answer.error !== paired.error || answer.code !== paired.code,
        `${label} 이(가) ${pairedWith} 와 같은 입력 검사 거절로 보여`);
    }

    // Malformed requests return errors. Accepted entries appear as values in the baseline.
    assert.ok('error' in await session.raw({ kind: 'no-such-kind' }));
    await session.close();
    // Keep validation results and summarize state over 2000 JSON characters by top-level keys.
    const steps = session.steps.map(step => {
      const value = step.response?.value;
      if (value && typeof value === 'object' && JSON.stringify(value).length > 2000) {
        return { ...step, response: { ...step.response, value: { '<큰 값 요약>': Object.keys(value).sort() } } };
      }
      return step;
    });
    checkBaseline('V1-validate', { steps });
  });
});
