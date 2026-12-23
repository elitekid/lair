// Register a workspace root and project, create two sessions, close the backend, edit SQLite sessions and turns directly and restart without engines.
// Reject non-array, unknown and excessive build-diagnostics items. Check session-export-info names and refusals for missing or temporary sessions and invalid IDs.
// Test build-diagnostics without 'log', sorting and empty lists. Check export-session results, files and refusals for relative, empty, NUL, oversized or unsafe paths, missing directories and missing or temporary sessions.
// Cover existing files without overwriting, remote requests and simultaneous export-session and export-note calls. Only the first writes because the lock blocks the second.
// Check save-diagnostics exact text and refusals for unknown IDs, invalid locations and existing files. Six more builds evict the first ID from the latest five.
// Finally check filenames and exported text with UI language en after earlier steps in ko.
// No engine runs, external connections or real logins. All files stay under the temporary root.
// Normalize temporary paths to <root> and <dir>, turn UUIDs to <id-N> in discovery order and Windows separators to /.
// Replace variable export and creation times (YYYY-MM-DD HH:MM), filename date suffixes, sizes and sha256 values with <time>, <date>, <bytes> and <sha256>.
// Keep only app line labels for version, OS and uptime and engine names because status depends on check completion.
// Replace data and workspace paths with <dir> and <workspace> and log sizes with <size>. User path redaction counts depend on temporary locations such as C:\Users.
// Exclude app, engine, storage and workspace redactions. Keep seeded fake keys, emails and user paths from errors plus failure and status counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { injectDelegations } from './harness/delegations.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const LOCK_MESSAGE = '진행 중인 저장이나 앱 종료가 끝난 뒤 다시 시도하세요.';
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (day, minute = 0) => new Date(Date.UTC(2026, 4, day, 0, minute)).toISOString();
const NO_LOG = ['app', 'engines', 'storage', 'failures', 'errors', 'settings', 'workspace'];
// Sections where temporary paths may trigger user directory redaction (labels from DIAGNOSTICS_SECTIONS).
const SANDBOX_SECTIONS = new Set(['앱과 운영체제', '엔진 상태', '기록 저장 상태', '작업 폴더 경로']);
const APP_LINES = ['- <Lair 버전·설치 종류 줄>', '- <Electron·Chromium·Node 버전 줄>', '- <운영체제 줄>', '- <실행부 가동 시간 줄>'];
const TIME_TEXT = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g;
const NAME_DATE = /-\d{4}-\d{2}-\d{2}\.md/g;

/** Normalize variable diagnostic lines across runs and platforms. sandboxPaths counts user directory redactions from temporary paths. */
function maskDiagnosticsText(text) {
  let section = '';
  let appIndex = 0;
  let sandboxPaths = 0;
  const lines = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) { section = line.slice(3).trim(); appIndex = 0; lines.push(line); continue; }
    if (SANDBOX_SECTIONS.has(section)) sandboxPaths += (line.match(/<사용자 폴더>|<home>|~/g) ?? []).length;
    if (section === '' && line.startsWith('- 만든 시각:')) { lines.push('- 만든 시각: <time>'); continue; }
    if (section === '앱과 운영체제' && line.startsWith('- ')) { lines.push(APP_LINES[appIndex++] ?? '- <앱 줄>'); continue; }
    if (section === '엔진 상태') {
      if (line.startsWith('  ')) continue;
      const colon = line.indexOf(':');
      lines.push(line.startsWith('- ') && colon > 0 ? `${line.slice(0, colon)}: <상태>` : line);
      continue;
    }
    if (section === '기록 저장 상태') {
      if (line.startsWith('- 데이터 폴더:')) { lines.push('- 데이터 폴더: <dir>'); continue; }
      if (line.startsWith('- 저장 형식')) { lines.push(line.replace(/기록 파일 [^(]+\(쓰기 기록 [^)]+\)/, '기록 파일 <size>(쓰기 기록 <size>)')); continue; }
    }
    if (section === '작업 폴더 경로' && line.startsWith('- 지금 작업 폴더:')) { lines.push('- 지금 작업 폴더: <workspace>'); continue; }
    if (section === '작업 폴더 경로' && line.startsWith('- 다음 시작에 적용할 폴더:')) { lines.push('- 다음 시작에 적용할 폴더: <pending-workspace>'); continue; }
    lines.push(line);
  }
  const masked = lines.join('\n').replace(/사용자 폴더 경로 (\d+)곳/, (_all, count) => `사용자 폴더 경로 ${Number(count) - sandboxPaths}곳`);
  return { text: masked, sandboxPaths };
}

test('D1 대화 내보내기·진단', async () => {
  await withSession(async session => {
    const flat = (text) => text.split(session.directory).join('<dir>').split(session.root).join('<root>')
      .replace(/<(?:root|dir)>[^\s`'"<>)]*/g, found => found.replace(/\\/g, '/'))
      .replace(TIME_TEXT, '<time>').replace(NAME_DATE, '-<date>.md');
    const deep = (value) => {
      if (Array.isArray(value)) return value.map(deep);
      if (typeof value === 'string') return flat(value);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deep(item)]));
      return value;
    };
    const show = (value, label) => session.normalizer.normalize(deep(value), label);
    // Normalize diagnostic text and redactions as described above. Omit text in brief mode.
    const diagnosticsView = (value, brief = false) => {
      const { text, sandboxPaths } = maskDiagnosticsText(value.text);
      return { id: value.id, ...(brief ? { chars: '<n>' } : { text }), sections: value.sections,
        redactions: { ...value.redactions, paths: value.redactions.paths - sandboxPaths } };
    };
    // Export and save sizes and sha256 vary with timestamps and paths. Check against files and omit from recordings.
    const exportedView = (value, file) => {
      const bytes = readFileSync(file);
      assert.equal(value.size, bytes.length, '내보낸 크기가 파일과 같아야 해');
      assert.equal(value.sha256, createHash('sha256').update(bytes).digest('hex'), '내보낸 sha256 이 파일과 같아야 해');
      return { ...value, size: '<bytes>', sha256: '<sha256>' };
    };
    // Keep only lengths for very long request paths. Preserve response file text.
    // Measure after substituting temporary path placeholders because path lengths vary across platforms and runs.
    const clip = (value) => {
      if (Array.isArray(value)) return value.map(clip);
      if (typeof value === 'string') return value.length > 300 ? `<${flat(value).length} chars>` : value;
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clip(item)]));
      return value;
    };
    const record = (label, request, response, shown = response) => {
      session.steps.push({ step: label, request: show(clip(request), `${label}.request`), response: show(shown, label) });
    };
    const call = async (label, request, options) => {
      const response = await session.raw(request, options);
      record(label, request, response);
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const rejected = (response, label) => assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
    const disk = (label, path, mask = (text) => text) => {
      const exists = existsSync(path);
      session.steps.push({ step: label, disk: { exists, text: exists ? show(mask(readFileSync(path, 'utf8')), label) : null } });
    };
    const build = async (label, sections, brief = false) => {
      const request = { kind: 'build-diagnostics', sections };
      const response = await session.raw(request);
      record(label, request, response, response.value ? { value: diagnosticsView(response.value, brief) } : response);
      return response;
    };

    // 1. Set up an app workspace root, a project and two sessions, one titled and one untitled.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    const main = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-main').session?.id;
    const blank = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-blank').session?.id;
    assert.equal(typeof main, 'string');
    assert.equal(typeof blank, 'string');

    // Seed a completed turn with attachments, steers, output files and delegations, a limit failure with a fake key, email and user path and an unclassified failure.
    let serial = 0;
    const next = () => uid(++serial);
    const resultPath = join(work, 'out', 'report.md');
    const first = { id: next(), prompt: '첫 요청: 보고서를 만들어 줘\n```js\nconsole.log(1)', status: 'completed',
      reply: `완료했어.\n결과는 \`${resultPath}\` 에 있어.`, progress: '', createdAt: iso(1, 0), completedAt: iso(1, 3),
      attachments: [{ id: next(), name: '자료.txt', path: join(work, 'attached', '자료.txt'), mode: 'reference', size: 12, createdAt: iso(1) }],
      steers: [{ id: next(), text: '표도 넣어 줘', createdAt: iso(1, 1), status: 'delivered' }],
      resultFiles: [{ path: resultPath, source: 'changed' }, { path: join(work, 'out', 'notes.md'), source: 'mentioned' }],
      report: { verified: ['표를 넣었다'], unverified: ['다른 운영체제'], remaining: ['검토'] }, usage: { inputTokens: 12345, outputTokens: 678 } };
    const limited = { id: next(), prompt: '둘째 요청', status: 'failed', reply: '', progress: '', usage: null, createdAt: iso(2, 0), completedAt: iso(2, 1),
      attachments: [], failure: 'usage-limit',
      error: 'API 키 sk-ant-api03-ABCDEFGHIJKLMNOP1234 가 거절됐어. 담당자 user@example.com 확인: /Users/someone/work 에서 실패' };
    const other = { id: next(), prompt: '셋째 요청', status: 'failed', reply: '', progress: '', usage: null, createdAt: iso(3, 0), completedAt: iso(3, 1),
      attachments: [], error: '분류 없는 실패' };
    const delegations = [{ id: next(), turnId: first.id, directory: projectPath, task: '하위 조사\n둘째 줄', status: 'failed', createdAt: iso(1, 2),
      completedAt: iso(1, 3), mode: 'research', engine: 'claude', model: 'sonnet', error: '위임 실패 이유' },
    // Check distinct labels for delegation kinds beyond research. Completed delegations stay out of diagnostic failures.
    { id: next(), turnId: first.id, directory: projectPath, task: '실제 확인', status: 'completed', createdAt: iso(1, 4), completedAt: iso(1, 5), mode: 'check', engine: 'claude', model: 'sonnet' },
    { id: next(), turnId: first.id, directory: projectPath, task: '글 만들기', status: 'completed', createdAt: iso(1, 6), completedAt: iso(1, 7), mode: 'generate', engine: 'codex', model: 'gpt-6-astra' }];
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      const edit = (id, fields) => {
        const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(id);
        assert.ok(row, '대화 행이 있어야 해');
        db.prepare('UPDATE sessions SET record=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(String(row.record)), ...fields }), id);
      };
      edit(main, { title: '내보낼 대화: 1/2 "초안"', createdAt: iso(1), updatedAt: iso(3, 30) });
      injectDelegations(db, main, delegations);
      edit(blank, { title: '', createdAt: iso(1), updatedAt: iso(1, 30) });
      [first, limited, other].forEach((item, position) => {
        db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)').run(main, position, item.id, JSON.stringify(item));
      });
    } finally { db.close(); }
    await session.start();
    // Run in ko and switch to en before step 9 for another export.
    session.post({ kind: 'ui-locale', locale: 'ko-KR', uiLanguage: 'ko' });
    const temporary =must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model', temporary: true }), 'create-temporary').session?.id;
    assert.equal(typeof temporary, 'string');

    // 2. Check build-diagnostics refusals.
    rejected(await build('diag-bad-not-array', 'app'), 'diag-bad-not-array');
    rejected(await build('diag-bad-object', { app: true }), 'diag-bad-object');
    rejected(await build('diag-bad-missing', undefined), 'diag-bad-missing');
    rejected(await build('diag-bad-unknown-item', ['app', 'nope']), 'diag-bad-unknown-item');
    rejected(await build('diag-bad-item-not-string', ['app', 7]), 'diag-bad-item-not-string');
    rejected(await build('diag-bad-too-many', ['app', 'app', 'app', 'app', 'app', 'app', 'app', 'app', 'app']), 'diag-bad-too-many');

    // 3. Check session-export-info.
    const info = must(await call('info-main', { kind: 'session-export-info', sessionId: main }), 'info-main');
    assert.match(info.name, /^내보낼 대화_ 1_2 _초안_-\d{4}-\d{2}-\d{2}\.md$/);
    const blankInfo = must(await call('info-blank-title', { kind: 'session-export-info', sessionId: blank }), 'info-blank-title');
    assert.match(blankInfo.name, /^대화-\d{4}-\d{2}-\d{2}\.md$/);
    for (const [label, sessionId] of [['info-missing-session', MISSING], ['info-bad-id-string', 'not-a-uuid'], ['info-bad-id-number', 7], ['info-temporary', temporary]]) {
      rejected(await call(label, { kind: 'session-export-info', sessionId }), label);
    }
    rejected(await call('info-missing-field', { kind: 'session-export-info' }), 'info-missing-field');
    rejected(await call('remote-info-temporary', { kind: 'session-export-info', sessionId: temporary }, { remote: true }), 'remote-info-temporary');
    must(await call('remote-info-main', { kind: 'session-export-info', sessionId: main }, { remote: true }), 'remote-info-main');

    // 4. Test build-diagnostics without 'log', section sorting and an empty list.
    const built = must(await build('diag-build-no-log', NO_LOG), 'diag-build-no-log');
    assert.deepStrictEqual(built.sections, NO_LOG);
    assert.equal(typeof built.id, 'string');
    assert.match(built.text, /^# Lair 진단 자료\n/);
    assert.equal(built.redactions.secrets >= 1 && built.redactions.emails >= 1, true);
    const shuffled = must(await build('diag-build-reordered-two', ['workspace', 'app']), 'diag-build-reordered-two');
    assert.deepStrictEqual(shuffled.sections, ['app', 'workspace']);
    const empty = must(await build('diag-build-empty', []), 'diag-build-empty');
    assert.deepStrictEqual(empty.sections, []);

    // 5. Test export-session.
    mkdirSync(join(session.root, 'exports'));
    const folder = realpathSync(join(session.root, 'exports'));
    const destination = join(folder, info.name);
    const exported = must(await session.raw({ kind: 'export-session', sessionId: main, destination }), 'export-main');
    record('export-main', { kind: 'export-session', sessionId: main, destination }, { value: exported }, { value: exportedView(exported, destination) });
    assert.equal(exported.path, destination);
    disk('disk-export-main', destination, text => text);
    const blankDestination = join(folder, blankInfo.name);
    const blankExported = must(await session.raw({ kind: 'export-session', sessionId: blank, destination: blankDestination }), 'export-blank');
    record('export-blank', { kind: 'export-session', sessionId: blank, destination: blankDestination }, { value: blankExported },
      { value: exportedView(blankExported, blankDestination) });
    disk('disk-export-blank', blankDestination);
    // Reject existing files and leave their contents intact.
    const before = readFileSync(destination, 'utf8');
    rejected(await call('export-existing-destination', { kind: 'export-session', sessionId: blank, destination }), 'export-existing-destination');
    assert.equal(readFileSync(destination, 'utf8'), before);
    disk('disk-export-existing-unchanged', destination);
    const refused = [
      ['export-relative-destination', { kind: 'export-session', sessionId: main, destination: 'exports/relative.md' }],
      ['export-empty-destination', { kind: 'export-session', sessionId: main, destination: '' }],
      ['export-number-destination', { kind: 'export-session', sessionId: main, destination: 5 }],
      ['export-missing-destination', { kind: 'export-session', sessionId: main }],
      ['export-nul-destination', { kind: 'export-session', sessionId: main, destination: join(folder, 'with\0nul.md') }],
      ['export-too-long-destination', { kind: 'export-session', sessionId: main, destination: join(folder, 'a'.repeat(33000)) }],
      ['export-unsafe-name', { kind: 'export-session', sessionId: main, destination: join(folder, 'con.md') }],
      ['export-missing-folder', { kind: 'export-session', sessionId: main, destination: join(session.root, 'no-such-folder', 'chat.md') }],
      ['export-missing-session', { kind: 'export-session', sessionId: MISSING, destination: join(folder, 'missing.md') }],
      ['export-bad-session-number', { kind: 'export-session', sessionId: 7, destination: join(folder, 'number.md') }],
      ['export-temporary-session', { kind: 'export-session', sessionId: temporary, destination: join(folder, 'temporary.md') }],
    ];
    for (const [label, request] of refused) rejected(await call(label, request), label);
    assert.equal(existsSync(join(folder, 'temporary.md')), false);
    assert.equal(existsSync(join(folder, 'missing.md')), false);
    // Remote requests treat temporary sessions as missing and regular sessions like local requests.
    rejected(await call('remote-export-temporary', { kind: 'export-session', sessionId: temporary, destination: join(folder, 'remote-temporary.md') }, { remote: true }),
      'remote-export-temporary');
    const remoteDestination = join(folder, 'remote-export.md');
    const remoteRequest = { kind: 'export-session', sessionId: blank, destination: remoteDestination };
    const remoteResponse = await session.raw(remoteRequest, { remote: true });
    // Remote responses pass through filtering. Mask size and sha256 when present without asserting them.
    const remoteValue = remoteResponse.value && typeof remoteResponse.value === 'object'
      ? { ...remoteResponse.value, ...('size' in remoteResponse.value ? { size: '<bytes>' } : {}), ...('sha256' in remoteResponse.value ? { sha256: '<sha256>' } : {}) } : remoteResponse.value;
    record('remote-export-blank', remoteRequest, remoteResponse, remoteResponse.error === undefined ? { value: remoteValue } : remoteResponse);
    disk('disk-remote-export-blank', remoteDestination);

    // 6. Send export-session and export-note simultaneously. Only the first writes and the second hits the lock. Repeat in reverse order.
    const noteId = must(await session.raw({ kind: 'note-save', id: null, body: '잠금 시험 메모\n', expectedRevision: 0 }), 'note-save').id;
    const lockSession = { kind: 'export-session', sessionId: main, destination: join(folder, 'lock-session.md') };
    const lockNote = { kind: 'export-note', id: noteId, destination: join(folder, 'lock-note.md') };
    const [sessionFirst, noteSecond] = await Promise.all([session.raw(lockSession), session.raw(lockNote)]);
    assert.equal(sessionFirst.error, undefined, '먼저 보낸 내보내기는 써야 해');
    assert.equal(noteSecond.error, LOCK_MESSAGE);
    record('lock-session-then-note', { first: lockSession, second: lockNote },
      { first: sessionFirst, second: noteSecond }, { first: { value: exportedView(sessionFirst.value, lockSession.destination) }, second: noteSecond });
    assert.equal(existsSync(lockNote.destination), false);
    const lockNote2 = { kind: 'export-note', id: noteId, destination: join(folder, 'lock-note-first.md') };
    const lockSession2 = { kind: 'export-session', sessionId: blank, destination: join(folder, 'lock-session-second.md') };
    const [noteFirst, sessionSecond] = await Promise.all([session.raw(lockNote2), session.raw(lockSession2)]);
    assert.equal(noteFirst.error, undefined, '먼저 보낸 메모 내보내기는 써야 해');
    assert.equal(sessionSecond.error, LOCK_MESSAGE);
    record('lock-note-then-session', { first: lockNote2, second: lockSession2 },
      { first: noteFirst, second: sessionSecond }, { first: { value: exportedView(noteFirst.value, lockNote2.destination) }, second: sessionSecond });
    assert.equal(existsSync(lockSession2.destination), false);
    // Release the lock on completion.
    const releasedRequest = { kind: 'export-session', sessionId: blank, destination: join(folder, 'after-lock.md') };
    const released = must(await session.raw(releasedRequest), 'lock-released-export');
    record('lock-released-export', releasedRequest, { value: released }, { value: exportedView(released, releasedRequest.destination) });

    // 7. Check save-diagnostics preserves generated text, allows ID reuse and rejects existing files.
    mkdirSync(join(session.root, 'diag'));
    const diagFolder = realpathSync(join(session.root, 'diag'));
    const savePath = join(diagFolder, 'diagnostics.md');
    const saveRequest = { kind: 'save-diagnostics', diagnosticsId: built.id, destination: savePath };
    const saved = must(await session.raw(saveRequest), 'save-diagnostics');
    assert.equal(readFileSync(savePath, 'utf8'), built.text, '저장한 파일은 만든 글과 같아야 해');
    record('save-diagnostics', saveRequest, { value: saved }, { value: exportedView(saved, savePath) });
    rejected(await call('save-existing-destination', saveRequest), 'save-existing-destination');
    assert.equal(readFileSync(savePath, 'utf8'), built.text);
    const secondPath = join(diagFolder, 'diagnostics-again.md');
    const savedAgain = must(await session.raw({ kind: 'save-diagnostics', diagnosticsId: built.id, destination: secondPath }), 'save-again');
    record('save-diagnostics-again', { kind: 'save-diagnostics', diagnosticsId: built.id, destination: secondPath }, { value: savedAgain },
      { value: exportedView(savedAgain, secondPath) });
    assert.equal(readFileSync(secondPath, 'utf8'), built.text);
    const saveRefused = [
      ['save-unknown-id', { kind: 'save-diagnostics', diagnosticsId: MISSING, destination: join(diagFolder, 'unknown.md') }],
      ['save-id-number', { kind: 'save-diagnostics', diagnosticsId: 7, destination: join(diagFolder, 'number.md') }],
      ['save-id-missing', { kind: 'save-diagnostics', destination: join(diagFolder, 'no-id.md') }],
      ['save-relative-destination', { kind: 'save-diagnostics', diagnosticsId: shuffled.id, destination: 'diag/relative.md' }],
      ['save-empty-destination', { kind: 'save-diagnostics', diagnosticsId: shuffled.id, destination: '' }],
      ['save-number-destination', { kind: 'save-diagnostics', diagnosticsId: shuffled.id, destination: 5 }],
      ['save-nul-destination', { kind: 'save-diagnostics', diagnosticsId: shuffled.id, destination: join(diagFolder, 'with\0nul.md') }],
      ['save-unsafe-name', { kind: 'save-diagnostics', diagnosticsId: shuffled.id, destination: join(diagFolder, 'con.md') }],
      ['save-missing-folder', { kind: 'save-diagnostics', diagnosticsId: shuffled.id, destination: join(session.root, 'no-such-folder', 'diag.md') }],
    ];
    for (const [label, request] of saveRefused) rejected(await call(label, request), label);
    assert.equal(existsSync(join(diagFolder, 'unknown.md')), false);

    // 8. Only the latest five diagnostics remain. After six more builds, saving the first ID fails.
    const later = [];
    for (let index = 1; index <= 6; index++) later.push(must(await build(`diag-build-more-${index}`, ['app'], true), `diag-build-more-${index}`).id);
    const savedLatest = join(diagFolder, 'latest.md');
    const latestRequest = { kind: 'save-diagnostics', diagnosticsId: later[5], destination: savedLatest };
    record('save-newest-after-more', latestRequest, { value: exportedView(must(await session.raw(latestRequest), 'save-newest'), savedLatest) });
    const oldestKept = join(diagFolder, 'oldest-kept.md');
    const keptRequest = { kind: 'save-diagnostics', diagnosticsId: later[1], destination: oldestKept };
    record('save-oldest-kept-after-more', keptRequest, { value: exportedView(must(await session.raw(keptRequest), 'save-oldest-kept'), oldestKept) });
    rejected(await call('save-evicted-sixth-from-last', { kind: 'save-diagnostics', diagnosticsId: later[0], destination: join(diagFolder, 'evicted-1.md') }), 'save-evicted-sixth-from-last');
    rejected(await call('save-evicted-first-built', { kind: 'save-diagnostics', diagnosticsId: built.id, destination: join(diagFolder, 'evicted-built.md') }), 'save-evicted-first-built');
    rejected(await call('save-evicted-shuffled', { kind: 'save-diagnostics', diagnosticsId: shuffled.id, destination: join(diagFolder, 'evicted-shuffled.md') }), 'save-evicted-shuffled');
    assert.equal(existsSync(join(diagFolder, 'evicted-built.md')), false);

    // Check exported filename and contents with UI language en.
    session.post({ kind: 'ui-locale', locale: 'en-US', uiLanguage: 'en' });
    const enInfo = must(await call('en-info-main', { kind: 'session-export-info', sessionId: main }), 'en-info-main');
    const enBlankInfo = must(await call('en-info-blank-title', { kind: 'session-export-info', sessionId: blank }), 'en-info-blank-title');
    mkdirSync(join(session.root, 'exports-en'));
    const enFolder = realpathSync(join(session.root, 'exports-en'));
    for (const [label, sessionId, name] of [['en-export-main', main, enInfo.name], ['en-export-blank', blank, enBlankInfo.name]]) {
      const request = { kind: 'export-session', sessionId, destination: join(enFolder, name) };
      const value = must(await session.raw(request), label);
      record(label, request, { value }, { value: exportedView(value, request.destination) });
      disk(`disk-${label}`, request.destination);
    }

    // 9. Export and diagnostics leave session rows unchanged.
    await session.close();
    const turnRows = session.rawDump(['turns']).turns ?? [];
    assert.equal(turnRows.length, 3, '내보내기·진단은 요청 행을 늘리거나 줄이지 않는다');
    checkBaseline('D1-export-diagnostics', { steps: session.steps });
  });
});
