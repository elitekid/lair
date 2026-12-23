// Seed SQLite with a completed turn containing tool elicitations (form, URL and unsupported schema) and question approvals. Restart without running engines.
// Check session lists and snapshots, then respond-approval retries (including reordered keys and arrays), changed responses, decline, cancel, invalid decision and extra answers/noElicitation.
// Test expired forms with missing or unknown fields, types, lengths, ranges, dates, time zones, choices, duplicates, counts, arrays and over three errors. Even valid content fails after execution ends.
// Exercise URL and unsupported requests, question approvals (repeated, changed, missing, empty and unknown answers) and malformed records (__proto__, mismatched content, five questions, wrong answer count).
// Isolate each malformed record in its own session, check other sessions remain readable and verify persistence on restart. Recover archived outcomes, checking startup stops for invalid approvals
// and applies valid ones, then inspect turns. Only archived outcome reads validate approval shapes. Session history loads malformed records unchanged.
// Capture behavior before moving validQuestions, validAnswers, parseElicitationSchema, validElicitation, checkElicitationContent, checkElicitationResponse and sameElicitationContent
// out of src/shared/contracts.ts. Record actual backend successes and failures without asserting outcomes.
// No engine runs, external connections or real logins. All files stay under the temporary root.
// Normalize temporary paths to <root> and <dir>, turn UUIDs to <id-N> in discovery order and timestamps to <t>.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();

// Eleven fields cover required text with length bounds, email, date, date-time, bounded number, integer, boolean, single choice, 1–2 choices, optional text
// and at least two choices. Storage validation treats uri as unsupported and omits it from stored form fields (approval-shapes.ts:128).
const formFields = () => [
  { name: 'title', label: '제목', required: true, type: 'string', minLength: 2, maxLength: 20 },
  { name: 'email', label: '이메일', required: false, type: 'string', format: 'email' },
  { name: 'birthday', label: '날짜', required: false, type: 'string', format: 'date' },
  { name: 'meeting', label: '날짜와 시각', required: false, type: 'string', format: 'date-time' },
  { name: 'score', label: '점수', required: false, type: 'number', minimum: 0, maximum: 100 },
  { name: 'count', label: '개수', required: false, type: 'integer' },
  { name: 'agree', label: '동의', required: false, type: 'boolean' },
  { name: 'color', label: '색', required: false, type: 'select', options: [{ value: 'red', label: '빨강' }, { value: 'green', label: '초록' }, { value: 'blue', label: '파랑' }] },
  { name: 'tags', label: '꼬리표', required: true, type: 'multiselect', minItems: 1, maxItems: 2, options: [{ value: 'a', label: '가' }, { value: 'b', label: '나' }, { value: 'c', label: '다' }] },
  { name: 'note', label: '메모', required: false, type: 'string' },
  { name: 'pair', label: '둘 고르기', required: false, type: 'multiselect', minItems: 2, options: [{ value: 'a', label: '가' }, { value: 'b', label: '나' }, { value: 'c', label: '다' }] },
];
const goodContent = () => ({ title: '가나다라', email: 'a.b@example.com', birthday: '2026-02-28', meeting: '2026-10-01T09:00:00Z', score: 50.5, count: 3,
  agree: false, color: 'green', tags: ['a', 'b'], note: '메모' });
// Identical content with reordered keys and array elements.
const reorderedContent = () => ({ note: '메모', tags: ['b', 'a'], color: 'green', agree: false, count: 3, score: 50.5, meeting: '2026-10-01T09:00:00Z',
  birthday: '2026-02-28', email: 'a.b@example.com', title: '가나다라' });
const questions = () => [
  { question: '어느 쪽으로 갈까?', header: '방향', multiSelect: false, options: [{ label: '왼쪽', description: '왼쪽으로' }, { label: '오른쪽', description: '오른쪽으로' }] },
  { question: '무엇을 만들까?', header: '만들 것', multiSelect: true, options: [{ label: '표', description: '표를 만든다' }, { label: '글', description: '글을 쓴다' }, { label: '그림', description: '그림을 그린다' }] },
];
const fiveQuestions = () => [1, 2, 3, 4, 5].map(number => ({ question: `질문 ${number}`, header: `머리말 ${number}`, multiSelect: false,
  options: [{ label: '예', description: '' }, { label: '아니오', description: '' }] }));

test('Z1 저장 양식 응답·재전송', async () => {
  await withSession(async session => {
    // Substitute temporary path placeholders, data directory first, then normalize backslashes in path suffixes to /.
    const flat = (text) => text.split(session.directory).join('<dir>').split(session.root).join('<root>')
      .replace(/<(?:root|dir)>[^\s`'"<>)]*/g, found => found.replace(/\\/g, '/'));
    const deep = (value) => {
      if (Array.isArray(value)) return value.map(deep);
      if (typeof value === 'string') return flat(value);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deep(item)]));
      return value;
    };
    const show = (value, label) => session.normalizer.normalize(deep(value), label);
    // Keep session list IDs and titles plus turn status, progress text and approvals. The validation under test determines approvals and errors.
    // Exclude unrelated fields such as rolePolicyRevision, a hash containing IDs that vary between runs.
    const shape = (response) => {
      const value = response?.value;
      if (!value || typeof value !== 'object' || !Array.isArray(value.sessions)) return response;
      return { value: {
        sessions: value.sessions.map(item => ({ id: item.id, title: item.title })),
        ...(value.session ? { session: { id: value.session.id, turns: (value.session.turns ?? []).map(turn => ({ id: turn.id, attemptId: turn.attemptId, status: turn.status,
          progress: turn.progress, progressI18n: turn.progressI18n, approvals: turn.approvals })) } } : {}),
        ...(value.storageError !== undefined ? { storageError: value.storageError } : {}),
      } };
    };
    const call = async (label, request, options) => {
      const response = await session.raw(request, options);
      session.steps.push({ step: label, request: show(request, `${label}.request`), response: show(shape(response), label) });
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };

    // 1. Set up one app workspace root, one project and six sessions (main, four malformed and one untouched).
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    const added = must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    const project = added.projects.find(item => item.path === projectPath);
    assert.ok(project, '프로젝트가 스냅숏에 있어야 해');

    // Assign fixed UUIDs by approval position within each session. Fix turn and execution IDs per session too.
    let serial = 0;
    const next = () => uid(++serial);
    const base = (kind, extra) => ({ id: next(), kind, cwd: projectPath, createdAt: iso(1), ...extra });
    const tool = (elicitation, extra) => base('elicitation', { elicitation, ...extra });
    const ask = (list, extra) => base('question', { questions: list, ...extra });
    const resolved = { resolvedAt: iso(2) };
    const specs = [];
    const add = (key, title, approvals) => specs.push({ key, title, approvals, attemptId: next(), turnId: next(), id: null });

    add('main', 'Z1 본 대화', [
      tool({ serverName: '양식 도구', mode: 'form', message: '양식을 채워 줘.', fields: formFields() }, { status: 'accepted', action: 'accept', content: goodContent(), ...resolved }),
      tool({ serverName: '주소 도구', mode: 'url', message: '주소를 열어 줘.', url: 'https://example.com/auth', elicitationId: 'el-1' }, { status: 'accepted', action: 'accept', ...resolved }),
      tool({ serverName: '모양 도구', mode: 'unsupported', message: '그릴 수 없는 모양.' }, { status: 'declined', action: 'decline', ...resolved }),
      tool({ serverName: '양식 도구', mode: 'form', message: '양식을 채워 줘.', fields: formFields() }, { status: 'expired', ...resolved }),
      ask(questions(), { status: 'accepted', answers: { '어느 쪽으로 갈까?': '왼쪽', '무엇을 만들까?': '표' }, ...resolved }),
      ask(questions(), { status: 'expired', ...resolved }),
    ]);
    add('proto', 'Z1 __proto__ 칸', [
      tool({ serverName: '양식 도구', mode: 'form', message: '이름이 위험한 칸.', fields: [{ name: '__proto__', label: '칸', required: false, type: 'string' }] }, { status: 'expired', ...resolved }),
    ]);
    add('badcontent', 'Z1 칸 형식에 안 맞는 content', [
      tool({ serverName: '양식 도구', mode: 'form', message: '정수 칸.', fields: [{ name: 'count', label: '개수', required: true, type: 'integer' }] },
        { status: 'accepted', action: 'accept', content: { count: 1.5 }, ...resolved }),
    ]);
    add('five', 'Z1 질문 다섯', [ask(fiveQuestions(), { status: 'expired', ...resolved })]);
    add('mismatch', 'Z1 답 수가 안 맞음', [ask(questions(), { status: 'accepted', answers: { '어느 쪽으로 갈까?': '왼쪽' }, ...resolved })]);
    add('plain', 'Z1 승인 없는 대화', []);

    for (const spec of specs) {
      const created = must(await session.raw({ kind: 'create-session', projectPath, projectId: project.id, engine: 'codex', model: 'char-model' }), `create-${spec.key}`);
      spec.id = created.session?.id;
      assert.equal(typeof spec.id, 'string', `${spec.key}: 대화 번호`);
    }
    const sid = Object.fromEntries(specs.map(spec => [spec.key, spec.id]));
    const legend = show({ project: project.id, sessions: sid }, 'legend');

    // 2. Update session header titles and timestamps and insert completed turns directly in the shape read by store.ts load/readSession.
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      specs.forEach((spec, index) => {
        const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(spec.id);
        assert.ok(row, `${spec.key}: 대화 행이 있어야 해`);
        const head = JSON.parse(String(row.record));
        head.title = spec.title;
        head.createdAt = iso(0);
        head.updatedAt = iso(10 + index);
        db.prepare('UPDATE sessions SET record=? WHERE id=?').run(JSON.stringify(head), spec.id);
        if (!spec.approvals.length) return;
        const turn = { id: spec.turnId, attemptId: spec.attemptId, prompt: '도구가 물었던 요청', status: 'completed', reply: '끝났어', progress: '', usage: null,
          attachments: [], createdAt: iso(1), completedAt: iso(3), approvals: spec.approvals.map(item => ({ ...item, attemptId: spec.attemptId })) };
        db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)').run(spec.id, 0, turn.id, JSON.stringify(turn));
      });
    } finally { db.close(); }
    await session.start();

    const main = specs.find(spec => spec.key === 'main');
    // Respond to approval n (one-based) and record successes and failures alike.
    const respond = (label, key, number, decision, extra = {}) => {
      const spec = specs.find(item => item.key === key);
      return call(label, { kind: 'respond-approval', sessionId: spec.id, turnId: spec.turnId, attemptId: spec.attemptId, approvalId: spec.approvals[number - 1].id, decision, ...extra });
    };
    const snapshot = (label, key) => call(label, key ? { kind: 'snapshot', sessionId: sid[key] } : { kind: 'snapshot' });

    // 3. After restart inspect the session list and snapshots for seeded approvals and readability despite malformed records.
    await snapshot('snapshot-list');
    for (const spec of specs) await snapshot(`snapshot-${spec.key}`, spec.key);

    // 4. Approval 1 (accepted form) covers retries, changes, decline, cancel, invalid decision and unrelated fields.
    await respond('a1-resend-same', 'main', 1, 'accept', { content: goodContent() });
    await respond('a1-resend-reordered', 'main', 1, 'accept', { content: reorderedContent() });
    await respond('a1-accept-different-content', 'main', 1, 'accept', { content: { ...goodContent(), title: '다른제목' } });
    await respond('a1-accept-no-content', 'main', 1, 'accept');
    await respond('a1-decline', 'main', 1, 'decline');
    await respond('a1-cancel', 'main', 1, 'cancel');
    await respond('a1-decision-maybe', 'main', 1, 'maybe', { content: goodContent() });
    await respond('a1-with-answers', 'main', 1, 'accept', { content: goodContent(), answers: { 가: '나' } });
    await respond('a1-no-elicitation', 'main', 1, 'accept', { content: goodContent(), noElicitation: true });

    // 5. Approval 4 (expired form) tests accept with invalid content one field at a time.
    const bad = (label, patch, remove) => {
      const content = { ...goodContent(), ...patch };
      for (const name of remove ?? []) delete content[name];
      return respond(`a4-${label}`, 'main', 4, 'accept', { content });
    };
    await bad('required-missing', {}, ['title']);
    await bad('unknown-field', { nope: 1 });
    await bad('string-given-number', { title: 5 });
    await bad('under-min-length', { title: 'x' });
    await bad('over-max-length', { title: 'x'.repeat(21) });
    await bad('over-4000-chars', { note: 'x'.repeat(4001) });
    await bad('email-not-email', { email: 'not-an-email' });
    await bad('date-not-real', { birthday: '2026-02-30' });
    await bad('date-time-without-zone', { meeting: '2026-10-01T09:00:00' });
    await bad('number-out-of-range', { score: 101 });
    await bad('integer-fraction', { count: 1.5 });
    await bad('boolean-given-string', { agree: 'yes' });
    await bad('select-unknown-value', { color: 'purple' });
    await bad('multiselect-duplicate', { tags: ['a', 'a'] });
    await bad('multiselect-over-max-items', { tags: ['a', 'b', 'c'] });
    await bad('multiselect-empty-required', { tags: [] });
    await bad('under-min-items', { pair: ['a'] });
    await bad('below-minimum', { score: -1 });
    await bad('number-given-string', { score: 'x' });
    await respond('a4-input-array', 'main', 4, 'accept', { content: [goodContent()] });
    await respond('a4-input-string', 'main', 4, 'accept', { content: 'text' });
    await bad('many-errors', { title: 5, email: 5, birthday: 5, meeting: 5, score: 'x', count: 'x' });
    await respond('a4-accept-good-content', 'main', 4, 'accept', { content: goodContent() });
    await respond('a4-accept-no-content', 'main', 4, 'accept');
    await respond('a4-decline-with-content', 'main', 4, 'decline', { content: goodContent() });
    await respond('a4-decline-no-content', 'main', 4, 'decline');
    await respond('a4-cancel-no-content', 'main', 4, 'cancel');

    // 6. Approvals 2 (accepted URL) and 3 (declined unsupported request).
    await respond('a2-resend-no-content', 'main', 2, 'accept');
    await respond('a2-accept-with-content', 'main', 2, 'accept', { content: { a: 'b' } });
    await respond('a2-decline', 'main', 2, 'decline');
    await respond('a3-accept', 'main', 3, 'accept');
    await respond('a3-accept-with-content', 'main', 3, 'accept', { content: { a: 'b' } });
    await respond('a3-resend-decline', 'main', 3, 'decline');
    await respond('a3-cancel', 'main', 3, 'cancel');

    // 7. Approvals 5 (accepted questions) and 6 (expired questions).
    const answers = { '어느 쪽으로 갈까?': '왼쪽', '무엇을 만들까?': '표' };
    await respond('a5-resend-same-answers', 'main', 5, 'accept', { answers });
    await respond('a5-different-answers', 'main', 5, 'accept', { answers: { ...answers, '무엇을 만들까?': '글' } });
    await respond('a5-missing-answer', 'main', 5, 'accept', { answers: { '어느 쪽으로 갈까?': '왼쪽' } });
    await respond('a5-no-answers', 'main', 5, 'accept');
    await respond('a5-decline', 'main', 5, 'decline');
    await respond('a5-cancel', 'main', 5, 'cancel');
    await respond('a5-accept-with-content', 'main', 5, 'accept', { answers, content: { a: 'b' } });
    await respond('a6-accept-missing-answer', 'main', 6, 'accept', { answers: { '어느 쪽으로 갈까?': '왼쪽' } });
    await respond('a6-accept-empty-answer', 'main', 6, 'accept', { answers: { '어느 쪽으로 갈까?': '왼쪽', '무엇을 만들까?': '  ' } });
    await respond('a6-accept-4001-chars', 'main', 6, 'accept', { answers: { '어느 쪽으로 갈까?': '왼쪽', '무엇을 만들까?': 'x'.repeat(4001) } });
    await respond('a6-accept-4000-chars', 'main', 6, 'accept', { answers: { '어느 쪽으로 갈까?': '왼쪽', '무엇을 만들까?': 'x'.repeat(4000) } });
    await respond('a6-accept-extra-question-key', 'main', 6, 'accept', { answers: { ...answers, '없는 질문': '답' } });
    await respond('a6-accept-swapped-key', 'main', 6, 'accept', { answers: { '어느 쪽으로 갈까?': '왼쪽', '없는 질문': '답' } });
    await respond('a6-accept-good-answers', 'main', 6, 'accept', { answers });
    await respond('a6-decline', 'main', 6, 'decline');
    await respond('a6-cancel', 'main', 6, 'cancel');

    // 8. Mismatched execution ID and missing approval.
    {
      const spec = main;
      const request = { kind: 'respond-approval', sessionId: spec.id, turnId: spec.turnId, attemptId: spec.approvals[0].id, approvalId: spec.approvals[0].id, decision: 'accept', content: goodContent() };
      await call('a1-wrong-attempt-id', request);
      await call('a1-unknown-approval-id', { ...request, attemptId: spec.attemptId, approvalId: uid(9000) });
    }

    // 9. Restart and check that rejected responses preserved action, content, answers and status for approvals 1, 2, 3 and 5.
    await session.close();
    await session.start();
    await snapshot('snapshot-list-after-restart');
    await snapshot('snapshot-main-after-restart', 'main');
    for (const key of ['proto', 'badcontent', 'five', 'mismatch', 'plain']) await snapshot(`snapshot-${key}-after-restart`, key);
    await respond('a1-resend-reordered-after-restart', 'main', 1, 'accept', { content: reorderedContent() });
    await respond('a5-resend-same-answers-after-restart', 'main', 5, 'accept', { answers });

    // 9-2. Test store.ts readOutcome question and form validation. Seed an unknown-outcome turn in a session without approvals
    // and restart with its file in outcomes. Invalid approvals halt startup. Record the first error line and delete that file before proceeding.
    // The final valid outcome should apply and expose approvals in the session.
    await session.close();
    const plainSpec = specs.find(spec => spec.key === 'plain');
    const unknownTurn = { id: plainSpec.turnId, attemptId: plainSpec.attemptId, prompt: '결과를 보관한 요청', status: 'unknown', reply: '', progress: '', usage: null,
      attachments: [], createdAt: iso(4) };
    {
      const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
      try { db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)').run(plainSpec.id, 0, unknownTurn.id, JSON.stringify(unknownTurn)); }
      finally { db.close(); }
    }
    const outcomeFile = join(session.directory, 'outcomes', `${plainSpec.id}-${unknownTurn.id}.json`);
    const outcomeStart = async (label, approvals) => {
      const turn = { ...unknownTurn, status: 'completed', reply: '끝났어', completedAt: iso(5), approvals: approvals.map(item => ({ ...item, attemptId: plainSpec.attemptId })) };
      writeFileSync(outcomeFile, JSON.stringify({ sessionId: plainSpec.id, turn }));
      try {
        await session.start();
        session.steps.push({ step: label, response: show({ started: true }, label) });
      } catch (error) {
        session.steps.push({ step: label, response: show({ startError: String(error?.message ?? error).split('\n')[0] }, label) });
        rmSync(outcomeFile, { force: true });
      }
    };
    await outcomeStart('outcome-proto-field', [tool({ serverName: '양식 도구', mode: 'form', message: '이름이 위험한 칸.', fields: [{ name: '__proto__', label: '칸', required: false, type: 'string' }] }, { status: 'expired', ...resolved })]);
    await outcomeStart('outcome-bad-content', [tool({ serverName: '양식 도구', mode: 'form', message: '정수 칸.', fields: [{ name: 'count', label: '개수', required: true, type: 'integer' }] },
      { status: 'accepted', action: 'accept', content: { count: 1.5 }, ...resolved })]);
    await outcomeStart('outcome-url-with-content', [tool({ serverName: '주소 도구', mode: 'url', message: '주소를 열어 줘.', url: 'https://example.com/auth', elicitationId: 'el-2' },
      { status: 'accepted', action: 'accept', content: { a: 'b' }, ...resolved })]);
    await outcomeStart('outcome-bad-action', [tool({ serverName: '모양 도구', mode: 'unsupported', message: '그릴 수 없는 모양.' }, { status: 'declined', action: 'maybe', ...resolved })]);
    await outcomeStart('outcome-five-questions', [ask(fiveQuestions(), { status: 'expired', ...resolved })]);
    await outcomeStart('outcome-answer-mismatch', [ask(questions(), { status: 'accepted', answers: { '어느 쪽으로 갈까?': '왼쪽' }, ...resolved })]);
    await outcomeStart('outcome-valid', [
      tool({ serverName: '양식 도구', mode: 'form', message: '양식을 채워 줘.', fields: formFields() }, { status: 'accepted', action: 'accept', content: goodContent(), ...resolved }),
      tool({ serverName: '주소 도구', mode: 'url', message: '주소를 열어 줘.', url: 'https://example.com/auth', elicitationId: 'el-3' }, { status: 'accepted', action: 'accept', ...resolved }),
      tool({ serverName: '모양 도구', mode: 'unsupported', message: '그릴 수 없는 모양.' }, { status: 'declined', action: 'decline', ...resolved }),
      ask(questions(), { status: 'accepted', answers, ...resolved }),
      ask(questions(), { status: 'expired', ...resolved }),
    ]);
    await snapshot('snapshot-plain-after-outcome', 'plain');

    // 10. Parse turns row JSON and record in session key and position order for stable results.
    await session.close();
    const rows = session.rawDump(['turns']).turns;
    const byKey = Object.fromEntries(specs.map(spec => [spec.id, spec.key]));
    const turns = rows.map(row => ({ session: byKey[row.session_id] ?? '<other>', position: row.position, record: JSON.parse(String(row.record)) }))
      .sort((a, b) => (a.session < b.session ? -1 : a.session > b.session ? 1 : a.position - b.position));
    const dump = show({ turns }, 'turns-table');

    checkBaseline('Z1-elicitation-response', { legend, steps: session.steps, dump });
  });
});
