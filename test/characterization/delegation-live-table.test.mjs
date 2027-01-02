import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const native = createRequire(import.meta.url)(
  '../../dist/documents/native/checkpoints-' + process.platform + '-' + process.arch + '.node'
);
const a = '{ "id" : "a", "value":1.00, "text":"\\uD55C" }';
const b = '{"id":"b","text":"둘"}';
const c = '{"id":"c"}';
const a2 = '{"id":"a","value":2}';
const b2 = '{"id":"b","text":"수정"}';
const rows = (...records) => records.map(raw => ({ id: JSON.parse(raw).id, raw }));
const writes = (records = [], removed = []) => ({ code: 0, rows: rows(...records), removed });
const absent = { code: 0, rev: 0, set: false, order: [], rows: [] };

function open(t) {
  const db = native.storeOpen(':memory:', true, new Date().toISOString(), '{}');
  t.after(() => native.storeClose(db));
  const result = native.storeOpenResult(db);
  assert.equal(result.code, 0, result.message);
  return db;
}

test('위임 속성이 없는 상태와 빈 목록을 구별하고 확정한 값만 읽는다', t => {
  const db = open(t);
  assert.deepEqual(native.dlRead(db, 's', 0), absent);
  assert.equal(native.dlPut(db, 's', [], [], [], 1), 0);
  assert.deepEqual(native.dlRead(db, 's', 0), absent);
  assert.equal(native.dlSettle(db, 's', false), 0);
  assert.deepEqual(native.dlRead(db, 's', 0), absent);
  assert.equal(native.dlPut(db, 's', [], [], [], 1), 0);
  assert.equal(native.dlSettle(db, 's', true), 0);
  const empty = native.dlRead(db, 's', 0);
  assert.ok(empty.rev > 0);
  assert.deepEqual(empty, { ...absent, set: true, rev: empty.rev });
  assert.equal(native.dlPut(db, 's', [], [], [], 0), 0);
  assert.deepEqual(native.dlRead(db, 's', 0), empty);
  assert.equal(native.dlSettle(db, 's', true), 0);
  const unset = native.dlRead(db, 's', empty.rev);
  assert.ok(unset.rev > empty.rev);
  assert.deepEqual(unset, { ...absent, rev: unset.rev });
});

test('읽기가 항목을 만들지 않으며 DB에만 행이 있으면 읽기와 변경을 거부한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lair-dl-test-'));
  const file = join(dir, 'lair.sqlite');
  try {
    const db = native.storeOpen(file, true, new Date().toISOString(), '{}');
    try {
      assert.equal(native.storeOpenResult(db).code, 0);
      assert.deepEqual(native.dlRead(db, 's', 0), absent);
      const sql = new DatabaseSync(file);
      try {
        sql.prepare('INSERT INTO delegations(session_id,id,seq,record) VALUES (?,?,?,?)').run('s', 'a', 0, a);
        assert.equal(native.dlRead(db, 's', 0).code, 25);
        assert.equal(native.dlPut(db, 's', [b], [], [], -1), 25);
        assert.equal(native.dlSave(db, 's').code, 25);
        assert.deepEqual(native.dlRead(db, 'temp', 0), absent);
        assert.equal(native.dlPut(db, 'temp', [b], [], [], -1), 0);
        assert.equal(native.dlSettle(db, 'temp', true), 0);
        assert.deepEqual(native.dlRead(db, 'temp', 0).rows, rows(b));
        assert.equal(native.dlLoad(db, 's', true, [a], [false], false), 0);
        assert.deepEqual(native.dlRead(db, 's', 0).rows, rows(a));
        assert.equal(native.dlPut(db, 's', [a2], [], [], -1), 0);
        assert.equal(native.dlSettle(db, 's', true), 0);
        assert.deepEqual(sql.prepare('SELECT record FROM delegations').all().map(row => row.record), [a]);
        native.dlForget(db, 's');
        assert.equal(native.dlRead(db, 's', 0).code, 25);
      } finally { sql.close(); }
    } finally { native.storeClose(db); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('여러 변경을 모아 원문과 순서를 보존하고 마지막으로 읽은 뒤 바뀐 행만 돌려준다', t => {
  const db = open(t);
  assert.equal(native.dlLoad(db, 's', true, [a, b], [false, false], false), 0);
  const before = native.dlRead(db, 's', 0);
  assert.ok(before.rev > 0);
  assert.deepEqual(before, { code: 0, rev: before.rev, set: true, order: ['a', 'b'], rows: rows(a, b) });
  assert.deepEqual(native.dlRead(db, 's', before.rev), { ...before, order: [], rows: [] });
  assert.equal(native.dlPut(db, 's', [a2], [], [], -1), 0);
  assert.equal(native.dlPut(db, 's', [c], [], ['b', 'c', 'a'], -1), 0);
  assert.deepEqual(native.dlRead(db, 's', 0), before);
  assert.deepEqual(native.dlSave(db, 's'), writes([c, a2]));
  assert.equal(native.dlSettle(db, 's', true), 0);
  const first = native.dlRead(db, 's', before.rev);
  assert.ok(first.rev > before.rev);
  assert.deepEqual(first, { ...before, rev: first.rev, order: ['b', 'c', 'a'], rows: rows(c, a2) });
  assert.equal(native.dlPut(db, 's', [], ['a'], [], -1), 0);
  assert.equal(native.dlPut(db, 's', [b2], [], [], -1), 0);
  assert.deepEqual(native.dlSave(db, 's'), writes([b2, c], ['a']));
  assert.equal(native.dlSettle(db, 's', true), 0);
  const second = native.dlRead(db, 's', first.rev);
  assert.ok(second.rev > first.rev);
  assert.deepEqual(second, { ...before, rev: second.rev, order: ['b', 'c'], rows: rows(b2) });
  assert.deepEqual(native.dlRead(db, 's', before.rev).rows, rows(b2, c));
  assert.deepEqual(native.dlSave(db, 's'), writes([b2, c], ['a']));
  assert.equal(native.dlPut(db, 's', [], [], ['c', 'b'], -1), 0);
  assert.equal(native.dlCommit(db, 's'), 0);
  const reordered = native.dlRead(db, 's', second.rev);
  assert.ok(reordered.rev > second.rev);
  assert.deepEqual(reordered, { ...before, rev: reordered.rev, order: ['c', 'b'], rows: [] });
  assert.deepEqual(native.dlSave(db, 's'), writes());
});

test('먼저 예약한 변경을 나중에 공개해도 중간에 발급한 리비전으로 읽을 수 있다', t => {
  const db = open(t);
  assert.equal(native.dlLoad(db, 's', true, [a, b], [false, false], false), 0);
  assert.equal(native.dlPut(db, 's', [a2], [], [], -1), 0);
  assert.equal(native.dlPut(db, 'other', [c], [], [], -1), 0);
  assert.equal(native.dlSettle(db, 'other', true), 0);
  const known = native.dlRead(db, 'other', 0).rev;
  assert.ok(known > 0);
  assert.equal(native.dlCommit(db, 's'), 0);
  const delta = native.dlRead(db, 's', known);
  assert.ok(delta.rev > known);
  assert.deepEqual(delta, { code: 0, rev: delta.rev, set: true, order: ['a', 'b'], rows: rows(a2) });
  assert.deepEqual(native.dlSave(db, 's'), writes());
});

test('저장이 실패하면 보정된 행과 이전 삭제를 유지하고 새 변경만 버리거나 다음 저장으로 넘긴다', t => {
  const db = open(t);
  assert.equal(native.dlLoad(db, 's', true, [a, b, c], [true, false, true], false), 0);
  assert.deepEqual(native.dlSave(db, 's'), writes([a, c]));
  assert.equal(native.dlPut(db, 's', [], ['c'], [], -1), 0);
  assert.equal(native.dlSettle(db, 's', true), 0);
  const prior = native.dlRead(db, 's', 0);
  assert.deepEqual(native.dlSave(db, 's'), writes([a], ['c']));
  assert.equal(native.dlPut(db, 's', [c, b2], ['a'], [], -1), 0);
  assert.deepEqual(native.dlSave(db, 's'), writes([b2, c], ['a']));
  assert.equal(native.dlSettle(db, 's', false), 0);
  assert.deepEqual(native.dlRead(db, 's', 0), prior);
  assert.deepEqual(native.dlSave(db, 's'), writes([a], ['c']));
  assert.equal(native.dlPut(db, 's', [b2], [], [], -1), 0);
  assert.equal(native.dlSettle(db, 's', true), 0);
  assert.deepEqual(native.dlSave(db, 's'), writes([a, b2], ['c']));
  assert.equal(native.dlPut(db, 's', [a2], [], [], -1), 0);
  assert.deepEqual(native.dlSave(db, 's'), writes([a2, b2], ['c']));
  assert.equal(native.slSnapshot(db, true).code, 0);
  try {
    assert.equal(native.dlCommit(db, 's'), 21);
    assert.equal(native.dlSettle(db, 's', false), 21);
    assert.equal(native.dlPut(db, 's', [a], [], [], -1), 21);
    assert.deepEqual(native.dlSave(db, 's'), writes([a2, b2], ['c']));
    assert.deepEqual(native.dlRead(db, 's', 0).rows, rows(a, b2));
  } finally { assert.equal(native.slSnapshot(db, false).code, 0); }
  assert.equal(native.dlCommit(db, 's'), 0);
  assert.deepEqual(native.dlRead(db, 's', prior.rev).rows, rows(a2, b2));
  assert.deepEqual(native.dlSave(db, 's'), writes());
});

test('거부된 요청은 기존 값과 후보를 보존하고 원래대로 되돌린 수정은 저장하지 않는다', t => {
  const db = open(t);
  assert.equal(native.dlLoad(db, 's', true, [a, b], [false, false], false), 0);
  const before = native.dlRead(db, 's', 0);
  assert.equal(native.dlPut(db, 's', [a2, c], [], [], -1), 0);
  assert.equal(native.dlPut(db, 's', [b2], [], ['b', 'c'], -1), 25);
  assert.equal(native.dlPut(db, 's', [b2], [], ['a', 'a', 'c'], -1), 25);
  assert.equal(native.dlPut(db, 's', [b2], ['b'], [], -1), 25);
  assert.equal(native.dlPut(db, 's', [], [], [], 0), 25);
  assert.equal(native.dlPut(db, 's', [b2, '{}'], [], [], -1), 25);
  assert.equal(native.dlLoad(db, 's', true, [c], [], false), 25);
  assert.equal(native.dlLoad(db, 's', true, [a, a2], [false, true], false), 25);
  assert.deepEqual(native.dlRead(db, 's', 0), before);
  assert.deepEqual(native.dlSave(db, 's'), writes([a2, c]));
  assert.equal(native.dlPut(db, 's', [a], ['c'], [], -1), 0);
  assert.equal(native.dlSettle(db, 's', true), 0);
  assert.deepEqual(native.dlRead(db, 's', 0), before);
  assert.deepEqual(native.dlSave(db, 's'), writes());
});

test('휴지통 보호 항목은 읽기만 허용하고 다시 불러오면 기존 후보까지 교체한다', t => {
  const db = open(t);
  assert.equal(native.dlPut(db, 's', [b], [], [], -1), 0);
  assert.equal(native.dlLoad(db, 's', true, [a], [true], true), 0);
  const packed = native.dlRead(db, 's', 0);
  assert.deepEqual(packed.rows, rows(a));
  assert.equal(native.dlPut(db, 's', [b2], ['a'], [], -1), 8);
  assert.deepEqual(native.dlSave(db, 's'), writes());
  assert.equal(native.dlCommit(db, 's'), 0);
  assert.deepEqual(native.dlRead(db, 's', 0), packed);
  native.dlRestore(db, 's');
  assert.deepEqual(native.dlRead(db, 's', 0), absent);
});

test('복원은 미저장 변경을 보호하고 명시적으로 잊은 뒤에도 리비전이 증가한다', t => {
  const db = open(t);
  assert.equal(native.dlPut(db, 's', [a], [], [], -1), 0);
  native.dlRestore(db, 's');
  assert.deepEqual(native.dlSave(db, 's'), writes([a]));
  assert.equal(native.dlSettle(db, 's', true), 0);
  native.dlRestore(db, 's');
  const kept = native.dlRead(db, 's', 0);
  assert.deepEqual(kept.rows, rows(a));
  assert.equal(native.dlPut(db, 's', [], ['a'], [], -1), 0);
  assert.equal(native.dlSettle(db, 's', true), 0);
  native.dlRestore(db, 's');
  assert.deepEqual(native.dlSave(db, 's'), writes([], ['a']));
  assert.equal(native.dlCommit(db, 's'), 0);
  native.dlRestore(db, 's');
  assert.deepEqual(native.dlRead(db, 's', 0), absent);
  assert.equal(native.dlLoad(db, 's', true, [b], [true], false), 0);
  const prior = native.dlRead(db, 's', 0);
  assert.ok(prior.rev > kept.rev);
  assert.equal(native.dlPut(db, 's', [c], [], [], -1), 0);
  native.dlForget(db, 's');
  assert.deepEqual(native.dlRead(db, 's', 0), absent);
  assert.equal(native.dlLoad(db, 's', true, [a], [false], false), 0);
  const reloaded = native.dlRead(db, 's', prior.rev);
  assert.ok(reloaded.rev > prior.rev);
  assert.deepEqual(reloaded.rows, rows(a));
});
