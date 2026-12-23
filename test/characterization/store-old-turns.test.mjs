// Check that a long session with intact 0.43.0 request history accepts new text. Access storage in-process without engines or login.
// Two issues combined to reject every submission in 0.44.0.
//   1. Reading older requests with answer languages reordered fields, marking unchanged requests as changed and loading all details together.
//   2. Detail loading passed all raw requests in one batch, causing a format error above 32 MB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { SessionStore } = createRequire(import.meta.url)(resolve(process.env.LAIR_CHAR_STORE_BUNDLE ?? 'dist/char/write-fixture.cjs'));
const uid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = minute => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const SESSION = uid(1);
const LANGUAGES = [
  { code: 'ko', name: '한국어', reason: 'setting' },
  { code: 'en', name: 'English', reason: 'written', changedFrom: 'ko' },
];
const turn = (n, extra) => ({
  id: uid(1000 + n), prompt: `질문 ${n}`, reply: `답 ${n}`, status: 'completed', progress: '', usage: null, attachments: [],
  dispatch: 'sent', dispatchedAt: iso(n % 50), createdAt: iso(n % 50), completedAt: iso(n % 50), ...extra,
});

function withStore(turns, run) {
  const directory = mkdtempSync(join(tmpdir(), 'lair-old-turns-'));
  const open = fn => {
    const store = new SessionStore(directory);
    try { return fn(store, store.load().get(SESSION)); } finally { store.close(); }
  };
  const rows = () => {
    const db = new DatabaseSync(join(directory, 'lair.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT record FROM turns WHERE session_id=? ORDER BY position').all(SESSION).map(row => String(row.record)); } finally { db.close(); }
  };
  try {
    const store = new SessionStore(directory);
    store.save({
      id: SESSION, title: '긴 대화', projectPath: directory, engine: 'claude', model: 'default', effort: 'medium', permission: 'full', status: 'idle',
      draft: '', draftRevision: 0, createdAt: iso(0), updatedAt: iso(0), turns,
    });
    store.close();
    run({ open, rows });
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

const accept = (store, session, n) => {
  const next = store.copyForSave(session);
  next.turns.push(turn(n));
  store.accept(next);
  return next;
};

test('답변 언어가 있는 옛 요청은 새 글 접수 때 다시 채우거나 쓰지 않는다', () => {
  withStore(Array.from({ length: 60 }, (_, n) => turn(n, { answerLanguage: LANGUAGES[n % 2] })), ({ open, rows }) => {
    const before = rows();
    open((store, session) => {
      assert.deepEqual(session.turns.slice(0, 2).map(item => JSON.stringify(item.answerLanguage)), LANGUAGES.map(item => JSON.stringify(item)));
      const waiting = session.turns.filter(item => item.deferredDetail).length;
      assert.ok(waiting > 0, '상세를 미룬 요청이 있어야 이 시험이 뜻이 있다');
      assert.equal(accept(store, session, 900).turns.filter(item => item.deferredDetail).length, waiting);
    });
    assert.deepEqual(rows().slice(0, 60), before);
  });
});

test('요청 원문의 합이 32MB 를 넘어도 상세를 채우고 새 글을 접수한다', () => {
  // Each Hangul character takes 3 bytes. 60 times about 0.7 MB gives roughly 42 MB.
  const prompt = '가'.repeat(240_000);
  // Different field order (the 0.44.0 layout) causes submission to load and rewrite every request.
  const { code, name, reason } = LANGUAGES[0];
  withStore(Array.from({ length: 60 }, (_, n) => turn(n, { prompt, answerLanguage: { code, reason, name } })), ({ open, rows }) => {
    open((store, session) => {
      store.fillDetails(session);
      assert.deepEqual(session.turns.map(item => item.reply), Array.from({ length: 60 }, (_, n) => `답 ${n}`));
      assert.ok(session.turns.every(item => item.prompt === prompt && !item.deferredDetail));
    });
    open((store, session) => { accept(store, session, 900); });
    assert.equal(rows().length, 61);
    assert.deepEqual(JSON.parse(rows()[0]).answerLanguage, LANGUAGES[0]);
    open((store, session) => {
      accept(store, session, 901);
      assert.deepEqual(store.withDetails(session).turns.slice(0, 60).map(item => item.reply), Array.from({ length: 60 }, (_, n) => `답 ${n}`));
    });
    assert.equal(rows().length, 62);
  });
});
