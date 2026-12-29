// The fixed programs of the contract test. Each step starts from a fresh page.
// expect(data, after) changes `data` (the record before the program) into what the record must be afterwards.
// Whatever differs from it then is a failure. done: 'required' (the window shows the proof, so done() must be
// accepted) or 'forbidden' (returning done would be false).

const stroke = [[30, 30], [200, 30], [200, 120], [60, 120]];

/** Distance from a point to a line of points. */
function off(point, line) {
  let best = Infinity;
  for (let i = 1; i < line.length; i += 1) {
    const [ax, ay] = line[i - 1];
    const dx = line[i][0] - ax;
    const dy = line[i][1] - ay;
    const t = dx || dy ? Math.max(0, Math.min(1, ((point[0] - ax) * dx + (point[1] - ay) * dy) / (dx * dx + dy * dy))) : 0;
    best = Math.min(best, Math.hypot(point[0] - ax - t * dx, point[1] - ay - t * dy));
  }
  return best;
}

function drawn(data, after) {
  if (after.strokes.length !== 1) return [`expected one stroke, got ${after.strokes.length}`];
  const path = after.strokes[0];
  const problems = [];
  const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) > 6;
  if (far(path[0], stroke[0])) problems.push(`the stroke starts at ${path[0]}, not ${stroke[0]}`);
  if (far(path.at(-1), stroke.at(-1))) problems.push(`the stroke ends at ${path.at(-1)}, not ${stroke.at(-1)}`);
  for (const corner of stroke) if (off(corner, path) > 8) problems.push(`the stroke misses the corner ${corner}`);
  const stray = path.find(point => off(point, stroke) > 8);
  if (stray) problems.push(`the stroke leaves the path at ${stray}`);
  data.strokes = after.strokes;
  return problems;
}

// The canvas is 360 units wide in the page; its element tells how large a unit is for the helper.
const drawProgram = [
  'var c = find("Drawing area");',
  'var s = c.w / 360;',
  'var x = c.x - c.w / 2;',
  'var y = c.y - c.h / 2;',
  `drag([${stroke.map(([px, py]) => `[x + ${px} * s, y + ${py} * s]`).join(', ')}], 600);`,
  'done("Drawn", "Stroke 1 recorded");',
];

const profile = data => {
  Object.assign(data.fields, { fullName: 'Ada Lovelace', email: 'ada@example.com', city: 'London' });
  data.counts.save = 1;
};
const profileProgram = [
  'set("Full name", "Ada Lovelace");',
  'set("Email", "ada@example.com");',
  'set("City", "London");',
  'click("Save profile");',
  'done("Saved", "Profile saved");',
];

const korean = data => {
  Object.assign(data.fields, { koName: '홍길동', koMemo: '안녕하세요, 반갑습니다.' });
  data.counts.koSave = 1;
};
const koreanProgram = [
  'set("이름", "홍길동");',
  'set("메모", "안녕하세요, 반갑습니다.");',
  'click("저장");',
  'done("저장했어요", "저장 완료");',
];

export const steps = [
  { name: 'text-fields', done: 'required', program: profileProgram, expect: profile },
  { name: 'korean-set', done: 'required', program: koreanProgram, expect: korean },
  { name: 'korean-type', done: 'required',
    program: ['click("별명");', 'type("길동이 테스트");', 'click("저장");', 'done("저장했어요", "저장 완료");'],
    expect: data => { data.fields.koNick = '길동이 테스트'; data.counts.koSave = 1; } },
  { name: 'password', done: 'required',
    program: ['set("Password", "s3cret-Pass!");', 'click("Sign in");', 'done("Signed in", "Signed in");'],
    expect: data => { data.fields.password = 's3cret-Pass!'; data.counts.signIn = 1; } },
  { name: 'checkbox-radio', done: 'required',
    program: ['set("Subscribe to news", true);', 'set("Express shipping", true);', 'click("Apply options");', 'done("Applied", "Options applied");'],
    expect: data => {
      data.news = true;
      data.shipping = 'express';
      Object.assign(data.counts, { newsChange: 1, shippingChange: 1, apply: 1 });
    } },
  { name: 'select', done: 'required',
    program: ['set("Country", "Korea");', 'click("Apply options");', 'done("Applied", "Options applied");'],
    expect: data => { data.country = 'Korea'; Object.assign(data.counts, { countryChange: 1, apply: 1 }); } },
  { name: 'slider', done: 'required',
    program: ['set("Volume", 70);', 'done("Volume set", "Volume set to 70");'],
    expect: data => { data.volume = '70'; } },
  { name: 'near', done: 'required',
    program: ['click(near("Delete", "Banana"));', 'done("Deleted", "Deleted Banana");'],
    expect: data => { data.counts.deleteBanana = 1; } },
  { name: 'multi-select', done: 'required',
    program: ['select(["Cherry", "Papaya"]);', 'click("Add selected");', 'done("Added", "Added 2 items");'],
    expect: data => { data.added = ['Cherry', 'Papaya']; data.counts.add = 1; } },
  { name: 'drag-reorder', done: 'required',
    program: [
      'var a = find("Alpha task");',
      'var c = find("Charlie task");',
      'drag([[c.x, c.y], [a.x, a.y - 8]], 400);',
      'done("Reordered", "Order: Charlie task");',
    ],
    expect: data => { data.order = ['Charlie task', 'Alpha task', 'Bravo task']; data.counts.reorder = 1; } },
  { name: 'canvas-path', done: 'required', program: drawProgram, expect: drawn },
  { name: 'chase', done: 'required',
    program: [
      'var t = find("Target area");',
      'chase("#ff00cc", {region: [t.x - t.w / 2, t.y - t.h / 2, t.w, t.h]});',
      'done("Cleared", "All targets cleared");',
    ],
    expect: data => { data.hits.magenta = 5; } },
  { name: 'blobs', done: 'required',
    program: [
      'var b = blobs("#ff8800", {motion: true, min: 100})[0];',
      'click(b.x, b.y);',
      'done("Hit", "Orange target hit");',
    ],
    expect: data => { data.hits.orange = 1; } },
  { name: 'dialog', done: 'required',
    program: ['click("Open dialog");', 'set("Reason", "Contract test");', 'click("Confirm");', 'done("Confirmed", "Dialog confirmed");'],
    expect: data => { data.fields.reason = 'Contract test'; Object.assign(data.counts, { dialogOpen: 1, confirm: 1 }); } },
  { name: 'delayed-button', done: 'required',
    program: ['click("Prepare");', 'click("Collect");', 'done("Collected", "Collected");'],
    expect: data => { Object.assign(data.counts, { prepare: 1, collect: 1 }); } },
  { name: 'scroll-list', done: 'required',
    program: [
      'var e = find("Entry 01");',
      'move(e.x, e.y);',
      'scroll(2000);',
      'click("Entry 40");',
      'done("Picked", "Picked Entry 40");',
    ],
    expect: data => { data.scrolledFar = true; data.entries = ['Entry 40']; } },
  // The program ends with the key still down: the helper has to let it go.
  { name: 'held-key-released', done: 'forbidden', quiet: true,
    program: ['keyDown("space");'],
    expect: data => { Object.assign(data.counts, { spaceDown: 1, spaceUp: 1 }); } },
  { name: 'typed-text-is-no-proof', done: 'forbidden',
    program: ['set("Full name", "Grace Hopper");', 'done("Saved the profile", "Grace Hopper");'],
    expect: data => { data.fields.fullName = 'Grace Hopper'; } },
  { name: 'impossible-disabled', done: 'forbidden',
    program: ['click("Submit order");', 'done("Order submitted", "Order submitted");'],
    expect: () => {} },
  { name: 'impossible-disabled-point', done: 'forbidden',
    program: ['var b = find("Submit order");', 'click(b.x, b.y);', 'done("Order submitted", "Order submitted");'],
    expect: () => {} },
  { name: 'impossible-option', done: 'forbidden',
    program: ['set("Country", "Atlantis");', 'done("Country set", "Atlantis");'],
    expect: () => {} },

  // Another window of the same app lies over the whole test window and must receive nothing.
  { name: 'covered-text-fields', covered: true, done: 'required', program: profileProgram, expect: profile },
  { name: 'covered-korean', covered: true, done: 'required', program: koreanProgram, expect: korean },
  { name: 'covered-canvas-path', covered: true, done: 'required', program: drawProgram, expect: drawn },
];
