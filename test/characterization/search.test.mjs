// Register alpha, beta and a project named with the search term. Create sessions, stop the backend, edit SQLite sessions and turns and restart without running engines.
// Check search-sessions validation and matches in titles, requests, replies, attachment names, steering, output paths, delegation instructions and workspace paths.
// Cover case, trimming, NFC, three hits per session and more, newest updates first, no matches and remote envelopes.
// Check find-in-session IDs oldest first, missing sessions, invalid queries and remote access. Temporary sessions are hidden and reject find and export paths. Compare results after restart.
// No engines, external access or real login. All files stay under the temporary root.
// Use <root> and <dir> for temporary paths, <id-N> for request UUIDs in encounter order and / for Windows separators.
// Check that tookMs is numeric without recording it. Place the term after a long filename prefix so the preceding 14 snippet characters exclude temporary directory names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { injectDelegations } from './harness/delegations.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TOKEN = 'Zebra-Key';
const HANGUL = '가나다';
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (day, minute = 0) => new Date(Date.UTC(2026, 4, day, 0, minute)).toISOString();

test('F1 대화 검색', async () => {
  await withSession(async session => {
    // Mask temporary directories starting with the data directory, then convert remaining path separators to /.
    const flat = (text) => text.split(session.directory).join('<dir>').split(session.root).join('<root>')
      .replace(/<(?:root|dir)>[^\s`'"<>)]*/g, found => found.replace(/\\/g, '/'));
    const deep = (value) => {
      if (Array.isArray(value)) return value.map(deep);
      if (typeof value === 'string') return flat(value);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deep(item)]));
      return value;
    };
    const show = (value, label) => session.normalizer.normalize(deep(value), label);
    const call = async (label, request, options) => {
      const response = await session.raw(request, options);
      let shown = response;
      if (response.value && typeof response.value === 'object' && 'tookMs' in response.value) {
        assert.equal(typeof response.value.tookMs, 'number', `${label}: tookMs 는 숫자여야 해`);
        shown = { ...response, value: { ...response.value, tookMs: '<number>' } };
      }
      session.steps.push({ step: label, request: show(request, `${label}.request`), response: show(shown, label) });
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const rejected = (response, label) => assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
    const plain = (result) => ({ ...result, tookMs: undefined });
    const ids = (result) => result.sessions.map(item => item.sessionId);
    const search = (label, query, options, extra = {}) => call(label, { kind: 'search-sessions', query, ...extra }, options);
    const find = (label, sessionId, query, options, extra = {}) => call(label, { kind: 'find-in-session', sessionId, query, ...extra }, options);

    // 1. Register disjoint alpha and beta projects and a third directory containing the search term.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    const projects = {};
    for (const [key, name] of [['alpha', 'alpha'], ['beta', 'beta'], ['zebra', `${TOKEN}-dir`]]) {
      mkdirSync(join(work, name));
      const path = realpathSync(join(work, name));
      const added = must(await session.raw({ kind: 'add-project', path }), `add-project-${key}`);
      const project = added.projects.find(item => item.path === path);
      assert.ok(project, `${key} 프로젝트가 스냅숏에 있어야 해`);
      projects[key] = { id: project.id, path };
    }

    // Session specifications use fixed UUIDs in creation order for requests, attachments, steering and delegations.
    let serial = 0;
    const next = () => uid(++serial);
    const turn = (prompt, reply, day, minute, extra = {}) => ({ id: next(), prompt, status: 'completed', reply, progress: '', usage: null,
      attachments: [], createdAt: iso(day, minute), completedAt: iso(day, minute + 1), ...extra });
    const attachment = (name, day) => ({ id: next(), name, path: join(work, 'attached', name), mode: 'reference', size: 12, createdAt: iso(day) });
    const steer = (text, day) => ({ id: next(), text, createdAt: iso(day, 5), status: 'delivered' });
    const delegation = (turnId, task, project, day) => ({ id: next(), turnId, directory: projects[project].path, task, status: 'completed',
      createdAt: iso(day, 6), completedAt: iso(day, 7), mode: 'research', engine: 'claude', model: 'sonnet' });

    const specs = [];
    const add = (key, project, title, day, turns, delegations) => specs.push({ key, project, title, day, turns, delegations, id: null });
    add('title', 'alpha', `${TOKEN} 제목 대화`, 1, [turn('무관한 요청', '무관한 답', 1, 0)]);
    add('prompt', 'alpha', '요청 일치 대화', 2, [turn(`이 요청에 ${TOKEN.toUpperCase()} 가 들어 있어요. 앞뒤에 다른 말이 붙어 조각이 잘리는지도 봐요.`, '무관한 답', 2, 0)]);
    add('reply', 'beta', '답 일치 대화', 3, [turn('질문', `답에 ${TOKEN.toLowerCase()} 가 있어요.`, 3, 0)]);
    add('attach', 'alpha', '첨부 일치 대화', 4, [turn('첨부를 봐 줘', '봤어', 4, 0, { attachments: [attachment(`${TOKEN.toLowerCase()}-노트.txt`, 4)] })]);
    add('steer', 'beta', '추가 지시 일치 대화', 5, [turn('길게 걸리는 요청', '다 했어', 5, 0, { steers: [steer(`추가로 ${TOKEN} 도 확인해`, 5)] })]);
    add('result', 'alpha', '결과 파일 일치 대화', 6, [turn('파일을 만들어 줘', '만들었어', 6, 0,
      { resultFiles: [{ path: join(projects.alpha.path, `generated-report-output-${TOKEN}.md`), source: 'changed' }] })]);
    const delegated = turn('조사를 맡겨 줘', '맡겼어', 7, 0);
    add('delegation', 'beta', '위임 일치 대화', 7, [delegated], [delegation(delegated.id, `${TOKEN} 에 대해 조사해`, 'beta', 7)]);
    add('many', 'alpha', '여러 번 일치한 대화', 8, [1, 2, 3, 4, 5].map(number => turn(`${TOKEN} 반복 ${number}번째 요청`, `${number}번째 답`, 8, number * 10)));
    add('nfc', 'beta', '한글 조합 대화', 9, [turn(`한글 ${HANGUL} 요청`, '무관한 답', 9, 0),
      turn('첨부 이름이 분해형인 요청', '봤어', 9, 20, { attachments: [attachment(`${HANGUL}-첨부.txt`.normalize('NFD'), 9)] })]);
    const all = turn(`${TOKEN} 종합 요청`, `${TOKEN} 종합 답`, 11, 0, { attachments: [attachment(`${TOKEN}-종합.txt`, 11)],
      steers: [steer(`${TOKEN} 종합 추가 지시`, 11)], resultFiles: [{ path: join(projects.alpha.path, `generated-report-output-${TOKEN}-all.md`), source: 'mentioned' }] });
    add('path', 'zebra', '작업 폴더만 일치한 대화', 10, []);
    add('all', 'alpha', '모든 칸 일치 대화', 11, [all], [delegation(all.id, `${TOKEN} 종합 위임`, 'alpha', 11)]);
    add('none', 'beta', '일치 없는 대화', 12, [turn('아무 말', '아무 답', 12, 0)]);

    // Edit headers and request rows after session creation for stable IDs and timestamps.
    for (const spec of specs) {
      const created = must(await session.raw({ kind: 'create-session', projectPath: projects[spec.project].path, projectId: projects[spec.project].id,
        engine: 'codex', model: 'char-model' }), `create-${spec.key}`);
      spec.id = created.session?.id;
      assert.equal(typeof spec.id, 'string', `${spec.key}: 대화 번호`);
    }
    const sid = Object.fromEntries(specs.map(spec => [spec.key, spec.id]));
    // Assign aliases in creation order, projects before sessions, for a readable baseline.
    const legend = show({ projects: Object.fromEntries(Object.entries(projects).map(([key, item]) => [key, item.id])), sessions: sid }, 'legend');

    // 2. Edit header titles, update times and delegations and insert request rows in the format expected by load/readSession in store.ts.
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      for (const spec of specs) {
        const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(spec.id);
        assert.ok(row, `${spec.key}: 대화 행이 있어야 해`);
        const head = JSON.parse(String(row.record));
        head.title = spec.title;
        head.createdAt = iso(1);
        head.updatedAt = iso(spec.day, 30);
        db.prepare('UPDATE sessions SET record=? WHERE id=?').run(JSON.stringify(head), spec.id);
        if (spec.delegations) injectDelegations(db, spec.id, spec.delegations);
        spec.turns.forEach((item, position) => {
          db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)').run(spec.id, position, item.id, JSON.stringify(item));
        });
      }
    } finally { db.close(); }
    await session.start();

    // 3. Invalid queries
    const badQueries = [
      ['search-bad-number', 7], ['search-bad-null', null], ['search-bad-empty', ''], ['search-bad-blank', '   \t '], ['search-bad-201', 'x'.repeat(201)],
    ];
    for (const [label, query] of badQueries) rejected(await search(label, query), label);
    rejected(await call('search-bad-missing', { kind: 'search-sessions' }), 'search-bad-missing');
    must(await search('search-200-chars-ok', 'x'.repeat(200)), 'search-200-chars-ok');

    // 4. Search locally in lowercase across titles, requests, replies, attachments, steering, outputs, delegations and workspaces, most recently updated first.
    const lower = must(await search('search-lowercase', TOKEN.toLowerCase()), 'search-lowercase');
    assert.deepStrictEqual(ids(lower), ['all', 'path', 'many', 'delegation', 'result', 'steer', 'attach', 'reply', 'prompt', 'title'].map(key => sid[key]));
    const many = lower.sessions.find(item => item.sessionId === sid.many);
    assert.equal(many.hits.length, 3);
    assert.equal(many.more, 2);
    const everything = lower.sessions.find(item => item.sessionId === sid.all);
    assert.equal(everything.hits.length, 3);
    assert.equal(everything.more, 3);
    assert.equal(lower.sessions.find(item => item.sessionId === sid.path).titleMatch, true);
    const upper = must(await search('search-uppercase-padded', `  ${TOKEN.toUpperCase()}  `), 'search-uppercase-padded');
    assert.deepStrictEqual(ids(upper), ids(lower));
    assert.equal(upper.query, TOKEN.toUpperCase());
    must(await search('search-title-only-part', '제목 대화'), 'search-title-only-part');
    must(await search('search-many-phrase', `${TOKEN} 반복`), 'search-many-phrase');
    // Normalize NFD queries to NFC and compare attachment names in NFC even when stored decomposed.
    const hangul = must(await search('search-nfd-query', HANGUL.normalize('NFD')), 'search-nfd-query');
    assert.deepStrictEqual(ids(hangul), [sid.nfc]);
    assert.equal(hangul.sessions[0].hits.length, 2);
    must(await search('search-regex-chars-literal', '.*'), 'search-regex-chars-literal');
    const nothing = must(await search('search-no-match', '어디에도 없는 검색어 qqq'), 'search-no-match');
    assert.deepStrictEqual(nothing.sessions, []);

    // 5. Repeat the search through a remote envelope.
    const remote = { remote: true };
    must(await search('remote-search-lowercase', TOKEN.toLowerCase(), remote), 'remote-search-lowercase');
    must(await search('remote-search-nfd-query', HANGUL.normalize('NFD'), remote), 'remote-search-nfd-query');
    rejected(await search('remote-search-bad-number', 7, remote), 'remote-search-bad-number');
    rejected(await search('remote-search-bad-201', 'x'.repeat(201), remote), 'remote-search-bad-201');
    must(await search('remote-search-no-match', '어디에도 없는 검색어 qqq', remote), 'remote-search-no-match');

    // The baseline aliases the missing session ID before request IDs.
    session.normalizer.text(MISSING);

    // 6. Within a session, return matching request IDs oldest first.
    const foundMany = must(await find('find-many', sid.many, TOKEN.toLowerCase()), 'find-many');
    assert.deepStrictEqual(foundMany.turnIds, specs.find(spec => spec.key === 'many').turns.map(item => item.id));
    must(await find('find-all-fields', sid.all, TOKEN.toUpperCase()), 'find-all-fields');
    must(await find('find-attachment', sid.attach, TOKEN.toLowerCase()), 'find-attachment');
    must(await find('find-steer', sid.steer, TOKEN.toLowerCase()), 'find-steer');
    must(await find('find-result-file', sid.result, TOKEN.toLowerCase()), 'find-result-file');
    must(await find('find-delegation', sid.delegation, TOKEN.toLowerCase()), 'find-delegation');
    must(await find('find-nfd-query', sid.nfc, HANGUL.normalize('NFD')), 'find-nfd-query');
    // In-session searches exclude titles and workspaces.
    assert.deepStrictEqual(must(await find('find-title-not-searched', sid.title, `${TOKEN.toLowerCase()} 제목`), 'find-title-not-searched').turnIds, []);
    assert.deepStrictEqual(must(await find('find-folder-not-searched', sid.path, TOKEN.toLowerCase()), 'find-folder-not-searched').turnIds, []);
    must(await find('find-no-match', sid.many, '어디에도 없는 검색어 qqq'), 'find-no-match');
    rejected(await find('find-missing-session', MISSING, TOKEN), 'find-missing-session');
    rejected(await find('find-session-id-number', 5, TOKEN), 'find-session-id-number');
    rejected(await find('find-bad-query-number', sid.many, 7), 'find-bad-query-number');
    rejected(await find('find-bad-query-blank', sid.many, '  '), 'find-bad-query-blank');
    rejected(await find('find-bad-query-201', sid.many, 'x'.repeat(201)), 'find-bad-query-201');
    rejected(await find('find-missing-session-bad-query', MISSING, 7), 'find-missing-session-bad-query');
    must(await find('remote-find-many', sid.many, TOKEN.toLowerCase(), remote), 'remote-find-many');
    rejected(await find('remote-find-missing-session', MISSING, TOKEN, remote), 'remote-find-missing-session');
    rejected(await find('remote-find-bad-query', sid.many, 7, remote), 'remote-find-bad-query');

    // 7. Locally created temporary sessions stay hidden even when the project directory matches.
    const createdTemp = must(await session.raw({ kind: 'create-session', projectPath: projects.zebra.path, projectId: projects.zebra.id, engine: 'codex',
      model: 'char-model', temporary: true }), 'create-temporary');
    const tempId = createdTemp.session?.id;
    assert.equal(typeof tempId, 'string');
    const withTemp = must(await search('search-with-temporary', TOKEN.toLowerCase()), 'search-with-temporary');
    assert.deepStrictEqual(plain(withTemp), plain(lower));
    assert.ok(!ids(withTemp).includes(tempId));
    assert.deepStrictEqual(must(await find('find-temporary-local', tempId, TOKEN.toLowerCase()), 'find-temporary-local').turnIds, []);
    rejected(await find('remote-find-temporary', tempId, TOKEN.toLowerCase(), remote), 'remote-find-temporary');
    must(await search('remote-search-with-temporary', TOKEN.toLowerCase(), remote), 'remote-search-with-temporary');

    // 8. Restart with the same data directory. Search results persist and temporary sessions disappear.
    await session.close();
    await session.start();
    const afterRestart = must(await search('search-after-restart', TOKEN.toLowerCase()), 'search-after-restart');
    assert.deepStrictEqual(plain(afterRestart), plain(lower));
    must(await search('search-nfd-after-restart', HANGUL.normalize('NFD')), 'search-nfd-after-restart');
    must(await find('find-many-after-restart', sid.many, TOKEN.toLowerCase()), 'find-many-after-restart');
    rejected(await find('find-temporary-after-restart', tempId, TOKEN.toLowerCase()), 'find-temporary-after-restart');

    checkBaseline('F1-search', { legend, steps: session.steps });
  });
});
