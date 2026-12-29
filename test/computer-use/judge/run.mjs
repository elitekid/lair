import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NODE } from '../../../src/computer-use/bridge.ts';
import { nativeJudge } from '../../../src/computer-use/judge-native.ts';

if (!process.argv[2]) throw new Error('Usage: node test/computer-use/judge/run.mjs <path-to-.node>');
const judge = nativeJudge(process.argv[2]);

function node(id, role, name, x, y, props = {}) {
  return {
    id, key: 'key-' + id, role, name, depth: 1, parent: -1, autoId: '', value: '',
    rect: { x, y, w: 40, h: 20 }, flags: NODE.enabled, ...props,
  };
}
const hit = (index, echo = false) => ({ index, echo });
const find = (nodes, query, press = false, entered = []) => judge.find(nodes, query, press, entered);

test('normalization, recognized role prefixes, literal colons and bare roles', () => {
  assert.equal(judge.norm('\t사…용자... A.B...\n'), '사용자 a.b');
  const nodes = [
    node(42, 'StaticText', '저장', 10, 10),
    node(55, 'Button', '저장…', 100, 10),
    node(67, 'Button', '다른 이름으로 저장', 25, 45),
    node(86, 'Group', '문서:편집', 25, 90, { autoId: 'saveBOX' }),
    node(98, 'Link', '연결', 0, 140),
  ];
  assert.deepEqual(find(nodes, '저장'), [hit(1), hit(0)]);
  assert.deepEqual(find(nodes, 'AXbutton: 저장...'), [hit(1)]);
  assert.deepEqual(find(nodes, '문서:편집'), [hit(3)]);
  assert.deepEqual(find(nodes, 'savebox'), [hit(3)]);
  assert.deepEqual(find(nodes, 'savebo'), []);
  assert.deepEqual(find(nodes, 'AXlink'), [hit(4)]);
  assert.deepEqual(find(nodes, 'role: AXButton '), [hit(1), hit(2)]);
  assert.deepEqual(find(nodes, 'link:Button'), []);
  assert.deepEqual(find(nodes, ''), nodes.map((_, i) => hit(i)));
});

test('anonymous controls take left, above and right labels using the Swift distance limits', () => {
  const nodes = [
    node(10, 'StaticText', '이름', 20, 40),
    node(11, 'StaticText', '상단', 65, 17),
    node(12, 'TextField', '', 65, 40),
    node(13, 'StaticText', '주소', 160, 10),
    node(14, 'SecureTextField', '', 165, 40),
    node(15, 'Switch', '', 10, 90),
    node(16, 'StaticText', '알림', 90, 90),
    node(17, 'CheckBox', '', 10, 130),
    node(18, 'StaticText', '경계 밖', 91, 130),
    node(19, 'ComboBox', '지역', 80, 170),
    node(20, 'MenuButton', '선택', 80, 210),
    node(21, 'RadioButton', '옵션', 80, 250),
  ];
  // A left label 105 px away loses to a label 10 px above.
  assert.deepEqual(judge.label(nodes), ['이름', '상단', '이름', '주소', '주소', '알림', '알림', '', '경계 밖', '지역', '선택', '옵션']);
  assert.deepEqual(find(nodes, 'input:이름'), [hit(2)]);
  assert.deepEqual(find(nodes, 'role:textfield'), [hit(2), hit(4), hit(9)]);
  assert.deepEqual(find(nodes, 'checkbox:알림'), [hit(5)]);
  assert.deepEqual(find(nodes, 'dropdown:'), [hit(9), hit(10)]);
  assert.deepEqual(find(nodes, 'tab:옵션'), [hit(11)]);
  assert.equal(nodes[2].name, '');
});

test('exact and partial matches, echo by focus and by previously entered index', () => {
  const nodes = [
    node(40, 'SearchField', '검색', 0, 0, { value: '서울', flags: NODE.enabled | NODE.focused }),
    node(57, 'StaticText', '서울', 0, 80),
    node(82, 'Row', '서울역', 0, 120),
    node(92, 'TextArea', '도시', 0, 160, { value: '서울' }),
  ];
  assert.deepEqual(find(nodes, '서울', false, [3]), [hit(1), hit(0, true), hit(3, true)]);
  assert.deepEqual(find(nodes, '서울', true, [3]), [hit(1)]);
  assert.deepEqual(find(nodes, '서', false, [3]), [hit(2), hit(1), hit(0, true), hit(3, true)]);
  assert.deepEqual(find(nodes, 'field:서울', true, [3]), [hit(0), hit(3)]);
  assert.deepEqual(find([nodes[0], nodes[2]], '서울'), [hit(0, true)]);
  assert.deepEqual(find([nodes[0], nodes[2]], '서울', true), [hit(1)]);
  assert.deepEqual(find([{ ...nodes[0], autoId: '서울' }], '서울', true), [hit(0)]);
});

test('rivals narrow in order, de-duplicate by key, overlap or cell, then consult the front dialog', () => {
  const nodes = [
    node(400, 'Window', '', 0, 0),
    node(500, 'Dialog', '', 0, 0, { parent: 400 }),
    node(600, 'Button', '확인', 0, 0, { parent: 400 }),
    node(601, 'Button', '확인', 16, 0, { parent: 400 }),
    node(602, 'Button', '확인', 1, 0, { parent: 400 }),
    node(603, 'Button', '확인', 100, 0, { parent: 500 }),
    node(604, 'Button', '확인', 200, 0, { parent: 500, key: 'key-603' }),
    node(605, 'MenuItem', '확인', 0, 100, { flags: 0 }),
    node(606, 'TextField', '확인', 0, 200),
    node(607, 'MenuItem', '확인하기', 0, 300),
    node(608, 'Cell', '', 10, 310),
    node(609, 'Image', '사진', 20, 320, { parent: 608 }),
    node(610, 'Link', '사진', 95, 320, { parent: 608 }),
  ];
  const found = find(nodes, '확인');
  const narrow = (fill, off, dialogs) => judge.rivals(nodes, '확인', found, fill, off, dialogs);
  assert.deepEqual(narrow(false, false, []), [2, 3, 5, 8]); // Exactly 60% does not merge.
  assert.deepEqual(narrow(false, false, [0, 1]), [5]);
  assert.deepEqual(narrow(true, true, []), [8]);
  assert.deepEqual(narrow(false, true, []), [7]);
  assert.deepEqual(judge.rivals(nodes, '확인', [hit(2), hit(9), hit(7, true)], false, true, []), [2]);
  assert.deepEqual(judge.rivals(nodes, '사진', find(nodes, '사진'), false, false, []), [11]);
});

test('near prefers shared ancestry, then the row, then enabled and shortest', () => {
  const nodes = [
    node(10, 'Window', '', 0, 0),
    node(22, 'Group', '', 0, 0, { parent: 10 }),
    node(31, 'Button', '삭제', 110, 0, { parent: 22 }),
    node(32, 'Button', '삭제', 110, 50, { parent: 22, flags: 0 }),
    node(37, 'StaticText', '두 번째', 10, 50, { parent: 22 }),
    node(41, 'Group', '', 0, 50, { parent: 10 }),
    node(48, 'StaticText', '다른 그룹', 0, 0, { parent: 41 }),
    node(59, 'Button', '삭제하기', 110, 100, { parent: 41 }),
  ];
  assert.deepEqual(judge.near(nodes, [2, 3], [4]), { index: 3, count: 1 });
  assert.deepEqual(judge.near(nodes, [2, 7], [6]), { index: 7, count: 1 });
  assert.deepEqual(judge.near(nodes, [3, 2], []), { index: 2, count: 2 });
  assert.equal(judge.best(nodes, [3, 7]), 7);
  assert.equal(judge.best(nodes, [7, 2]), 2);
  assert.equal(judge.best(nodes, []), -1);
  assert.equal(judge.took(nodes, 'button:삭제', 3, 1, false), null);
  assert.equal(judge.took(nodes, '삭제', 3, 2, false), '"삭제" took Button "삭제" beside "두 번째" (2 things fit)');
  assert.equal(judge.took(nodes, '삭제', 3, 1, true), '"삭제" took Button "삭제" beside "두 번째"');
  assert.equal(judge.took(nodes, '삭제', 7, 1, false), '"삭제" took Button "삭제하기" beside "다른 그룹"');
});

test('outline uses relative center, truncation, depth limit, short text and state order', () => {
  const e = node(81, 'TextField', '', 0, 0, {
    flags: NODE.focused | NODE.selected, depth: 10, value: '두\n줄', rect: { x: -20, y: 7, w: 11, h: 13 },
  });
  assert.equal(judge.line(e, '이름', { x: 5, y: 1 }), '        TextField "이름" =두⏎줄 @-19,12 11x13 disabled focused selected');
  assert.equal(judge.line(node(9, 'Button', '', 0, 0), '가'.repeat(121), { x: 0, y: 0 }),
    ' Button "' + '가'.repeat(120) + '…" @20,10 40x20');
});

test('written prefers whole lines, ignores Korean spacing and rejects Latin word fragments', () => {
  const lines = ['전체 결제내역 확인', '결제 내역', '결제-내역!', '다시 결제내역', 'undo', 'Do it', 'C++', 'C'].map(
    (text, i) => ({ text, x: i * 10, y: 8, w: 50, h: 14 }));
  assert.deepEqual(judge.written('button: 결제 내역', lines), [lines[1], lines[2]]);
  assert.deepEqual(judge.written('결제 내역', [lines[0], lines[3]]), [lines[0], lines[3]]);
  assert.deepEqual(judge.written('결제', lines), lines.slice(0, 4));
  assert.deepEqual(judge.written('DO', lines), [lines[5]]);
  assert.deepEqual(judge.written('C++', lines), [lines[6]]);
  assert.deepEqual(judge.written('…', lines), []);
  assert.deepEqual(judge.written('AXbutton:결제 내역', lines), []);
});

function frame(width, height, at = 0) {
  // Exercise byte offsets and distinguish frame coordinates from desktop coordinates.
  const data = new Uint8Array(4 * width * height + 16).subarray(8, -8);
  return { width, height, at, origin: { x: 100, y: -50 }, data };
}

function paint(f, x, y, w, h, rgb) {
  for (let j = y; j < y + h; j++) {
    for (let i = x; i < x + w; i++) {
      f.data.set([rgb & 255, (rgb >> 8) & 255, rgb >> 16, 255], 4 * (j * f.width + i));
    }
  }
  return f;
}

const blob = (x, y, w, h, n) => ({ x, y, w, h, n, vx: 0, vy: 0 });

test('all quantized Tint families, alias, tolerance and invalid colors', () => {
  const colors = [
    ['red', 0xff0000], ['orange', 0xff8800], ['yellow', 0xffff00], ['green', 0x22cc00],
    ['cyan', 0x00ffff], ['blue', 0x0000ff], ['purple', 0x7700ff], ['pink', 0xff99aa],
    ['black', 0x2f2f2f], ['white', 0xffffff], ['gray', 0x888888],
  ];
  const strip = frame(22, 2);
  colors.forEach(([, rgb], i) => paint(strip, 2 * i, 0, 2, 2, rgb));
  colors.forEach(([color], i) => {
    assert.deepEqual(judge.blobs(strip, null, color, 255, 4), [blob(2 * i + 1, 1, 2, 2, 4)], color);
  });
  assert.deepEqual(judge.blobs(strip, null, 'GREY', 0, 1), [blob(21, 1, 2, 2, 4)]);
  assert.deepEqual(judge.blobs(strip, null, '#FF8000', 8, 4), [blob(3, 1, 2, 2, 4)]);
  assert.deepEqual(judge.blobs(strip, null, 'ff8000', 7, 4), []);
  assert.equal(judge.blobs(strip, null, '#f00', 0, 1), null);
  assert.equal(judge.blobs(strip, null, 'unknown', 0, 1), null);
});

test('four-connected components use sample centroids, cropped offsets, area and stable order', () => {
  const f = frame(16, 12);
  paint(f, 0, 0, 2, 2, 0xff0000);
  paint(f, 2, 2, 4, 2, 0xff0000);
  paint(f, 2, 4, 2, 2, 0xff0000);
  paint(f, 12, 8, 2, 2, 0xff0000);
  const l = blob(11 / 3, 11 / 3, 4, 4, 12);
  const result = judge.blobs(f, null, 'red', 0, 4);
  assert.deepEqual(result, [l, blob(1, 1, 2, 2, 4), blob(13, 9, 2, 2, 4)]);
  assert.deepEqual(judge.blobs(f, { x: 2, y: 2, w: 4, h: 2 }, 'red', 0, 8), [blob(4, 3, 4, 2, 8)]);
  assert.deepEqual(judge.blobs(f, { x: -2, y: -2, w: 4, h: 4 }, 'red', 0, 5), []);
  assert.deepEqual(judge.blobs(f, { x: 17, y: 0, w: 8, h: 10 }, 'blue', 0, 1), []);
});

test('motion compares both other frames, tracks by RGB, and extrapolates using age', () => {
  const a = paint(frame(48, 16, 10), 0, 0, 8, 6, 0x0270ef);
  const b = paint(frame(48, 16, 110), 10, 2, 8, 6, 0x0270ef);
  const c = paint(frame(48, 16, 210), 20, 4, 8, 6, 0x0270ef);
  paint(c, 30, 0, 4, 4, 0xffffff); // Below 12 samples.
  paint(c, 40, 0, 8, 6, 0xff0000);
  assert.deepEqual(judge.moving(a, b, c, 50), [
    // Both are 48 pixels, so they stay in the order found, top row first.
    { ...blob(44, 3, 8, 6, 48), color: '#ff0000' },
    { ...blob(29, 8, 8, 6, 48), color: '#0270ef', vx: 100, vy: 20 },
  ]);
  assert.deepEqual(judge.moving(a, b, a, 0), []);
  assert.deepEqual(judge.moving(a, b, frame(46, 16), 0), []);
  const blank = frame(8, 6);
  assert.deepEqual(judge.moving(blank, blank, paint(frame(8, 6), 0, 0, 8, 6, 0x181818), 0), []);
});

test('sample uses green, a staggered stride, strict dimensions and a difference above 12', () => {
  const f = frame(12, 10);
  for (let i = 0; i < 120; i++) f.data[4 * i + 1] = i;
  assert.deepEqual([...judge.sample(f, { x: 1, y: 1, w: 10, h: 9 })], [14, 19, 53, 58, 87, 92]);
  assert.deepEqual([...judge.sample(f, { x: 4, y: 0, w: 100, h: 10 })], []);
  assert.equal(judge.differ(Uint8Array.of(0, 13, 100), Uint8Array.of(12, 0, 100)), 1 / 3);
  assert.equal(judge.differ(new Uint8Array(), new Uint8Array()), 0);
  assert.equal(judge.differ(new Uint8Array(), Uint8Array.of(1)), 1);
});

test('tiles use 36 luma samples per tile in row-major tile order', () => {
  const f = frame(288, 168);
  paint(f, 1, 1, 1, 1, 0x102030);
  paint(f, 11, 11, 1, 1, 0x00ff00);
  paint(f, 13, 1, 1, 1, 0xff0000);
  paint(f, 1, 13, 1, 1, 0x0000ff);
  const expected = new Uint8Array(12096);
  expected[0] = 32;
  expected[35] = 127;
  expected[36] = expected[24 * 36] = 63;
  const area = { x: 0, y: 0, w: 288, h: 168 };
  assert.deepEqual([...judge.tiles(f, area)], [...expected]);
  assert.equal(judge.tiles(f, { ...area, h: 96 }).length, 0);
  assert.equal(judge.tiles(f, { ...area, w: 160 }).length, 0);
});

function sequence(start, run) {
  const id = judge.settleStart(start);
  try {
    run((now, data, last = start) => judge.settleStep(id, data, now, last));
  } finally {
    judge.settleEnd(id);
  }
}

test('settled compares with the oldest of four pictures and respects the quiet interval', () => {
  const blank = new Uint8Array(12096);
  sequence(0, step => {
    assert.equal(step(0, blank), false);
    assert.equal(step(700, blank), false);
    assert.equal(step(701, blank, 1), false);
    assert.equal(step(702, blank, 1), true);
  });
  sequence(0, step => {
    const changed = blank.slice();
    for (let i = 0; i < 7; i++) changed.fill(8, i * 36, i * 36 + 6);
    assert.equal(step(0, blank), false);
    for (const now of [60, 120, 180, 240, 300, 360, 401]) assert.equal(step(now, changed), false);
    assert.equal(step(410, changed), true);
  });
  sequence(0, step => {
    assert.equal(step(0, blank), false);
    assert.equal(step(800, new Uint8Array()), false);
  });
});

test('settled ignores persistent local motion but waits for wide motion to age out', () => {
  // Eight young tiles stop counting at 960 ms. The last high sample (900 ms)
  // still affects the peak at 2400 ms. 85 tiles exceed the separate wide limit.
  for (const [count, ready] of [[6, 1740], [8, 2460], [85, 3060]]) {
    sequence(0, step => {
      const blank = new Uint8Array(12096);
      const active = blank.slice().fill(255, 0, count * 36);
      for (let t = 0; t <= ready; t += 60) {
        const current = (t / 60) % 2 === 0 ? blank : active;
        assert.equal(step(t, current, t), t === ready, count + ' tiles at ' + t);
      }
    });
  }
});
