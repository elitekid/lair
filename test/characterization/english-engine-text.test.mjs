// Record localized source labels for Lair operations and discontinued Gemini CLI in engine handoffs and delegation results for ko and en instructions.
// Use baseline Z6-english-engine-text. Removing request modes also removed the backend path for mode refusal text.
//
// Call pure functions buildHandoff and writeDeliveryBlock from dist/char/write-fixture.cjs with language 'ko' and 'en'.
//   Call buildHandoff(turns, 'full', language) with three completed turns containing prompt, reply, execution.engine (lair, gemini, claude) and fixed ISO times. Capture text, from, turns, omitted and chars.
//   Include the restart field (lair source) and compaction summary header (gemini source, only source label lines) after four long replies displace earlier turns.
//   Pass the body from writeResultBody(item, empty diff, false, language) to writeDeliveryBlock(item, task, body, 1, language). Record both for a completed single-attempt gemini write using gemini-2.5-pro.
//   Fix delegation IDs and timestamps to keep random and time-dependent values out of the text. Record without normalization.
// No engine, external connection, git or backend calls.
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { checkBaseline } from './harness/scenario.mjs';

const { buildHandoff, writeDeliveryBlock, writeResultBody } =createRequire(import.meta.url)('../../dist/char/write-fixture.cjs');

const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const uid = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

test('Z6 엔진용 글의 출처 이름', () => {
  const turn = (n, engine) => ({
    id: uid(n), prompt: `질문 ${n} question ${n}`, status: 'completed', reply: `답 ${n} answer ${n}`, progress: '', usage: null,
    createdAt: iso(n), completedAt: iso(n + 1), attachments: [], execution: { engine, model: 'char-model', projectPath: '/z6', approvalPolicy: 'on-request', sandbox: 'read-only' },
  });
  const turns = [turn(1, 'lair'), turn(2, 'gemini'), turn(3, 'claude')];
  const handoffShown = (language) => {
    const handoff = buildHandoff(turns, 'full', language);
    return handoff ? { text: handoff.text, from: handoff.from, turns: handoff.turns, omitted: handoff.omitted, chars: handoff.chars } : null;
  };
  // Isolate the source label in restartSummaryHead by including only the restart field with no subsequent turns.
  const restartShown = (language) => buildHandoff([], 'full', language, false, undefined, 'codex',
    { compactionId: 'z6-restart', engine: 'lair', text: 'z6 새로 시작 요약 restart summary', documents: [], collapsed: 3 })?.text ?? null;
  // Force earlier turns out with replies exceeding 80,000 characters. Keep only source label lines from summaryBlockHead and omittedAllSummary.
  const longTurns = [1, 2, 3, 4].map(n => ({ ...turn(n, 'claude'), reply: `${'긴 답 long reply '.repeat(1800)}${n}` }));
  const summaryShown = (language) => {
    const handoff = buildHandoff(longTurns, 'full', language, false, { compactionId: 'z6-summary', engine: 'gemini', afterIndex: 1, text: 'z6 압축 요약 summary' });
    return handoff ? { lines: handoff.text.split('\n').filter(line => /Lair|Gemini|지원 끝|retired/.test(line)), summary: handoff.summary ?? null, omitted: handoff.omitted ?? null } : null;
  };
  const item = {
    id: 'abcdef01-2345-4678-8abc-def012345678', turnId: uid(1), engine: 'gemini', model: 'gemini-2.5-pro', mode: 'write', directory: '/z6', task: '파일을 고쳐 줘',
    status: 'completed', createdAt: iso(1), completedAt: iso(2), result: 'z6 result',
    write: { attempts: [{ id: 'z6-attempt-1', index: 1, status: 'completed', engine: 'gemini', model: 'gemini-2.5-pro', files: [] }] },
  };
  // Build the actual writeResultBody header and attempt lines for the delivery block.
  const writeShown = (language) => {
    const body = writeResultBody(item, new Map(), false, language);
    return { body, block: writeDeliveryBlock(item, 'Fix the files\nsecond line', body, 1, language) };
  };
  const pure = {
    handoffKo: handoffShown('ko'),
    handoffEn: handoffShown('en'),
    restartKo: restartShown('ko'),
    restartEn: restartShown('en'),
    summaryKo: summaryShown('ko'),
    summaryEn: summaryShown('en'),
    writeKo: writeShown('ko'),
    writeEn: writeShown('en'),
  };

  checkBaseline('Z6-english-engine-text', { pure });
});
