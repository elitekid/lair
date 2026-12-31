import { appendFileSync, existsSync, writeFileSync } from 'node:fs';

const trace = line => appendFileSync(process.env.EVENTS, line + '\n');
const main = { pid: 1, window: 'user' };
const target = { pid: 2, window: 'test' };
const other = { pid: 3, window: 'other' };
const rect = { x: 25, y: 45, w: 180, h: 110 };

function node(id, role, name, flags = 1) {
  return {
    id, key: 'id' + id, role, name, flags, parent: 0, value: '', depth: 1, autoId: '',
    rect: { ...rect, w: 40, h: 20 },
  };
}

export function createBridge() {
  // open() starts apps from this process, so they must not inherit the variable that runs it as Node.
  if (process.env.ELECTRON_RUN_AS_NODE) throw new Error('the runner kept ELECTRON_RUN_AS_NODE');
  let front = main;
  let title = 'Old';
  const field = node(1, 'TextField', 'Name', 3);
  const save = node(11, 'TextField', 'File', 3);
  const gtk = process.env.GTK === '1';
  save.autoId = gtk ? 'GtkFileChooserEntry' : '1001';
  const ok = node(12, 'Button', 'Accept', 17);
  ok.autoId = gtk ? 'accept_button' : '1';
  let dialog = false;
  let until = 0;
  let taken = false;
  let selection;
  let button = false;
  // A new-document chooser that stays up, a second window of the program, a field that takes values and keeps its own.
  let choosing = false;
  let second = false;
  const stuck = node(8, 'TextField', 'Stuck');
  stuck.value = 'old';
  let focusedId = 1;
  const keys = new Set();
  // A button scrolled out of the window, and the app going away: a moment after ctrl+q, or when the test says so.
  const far = node(9, 'Button', 'Far', 17);
  far.rect = { ...far.rect, x: 400 };
  let goneAt = Infinity;
  const nodes = [field, node(2, 'Button', 'Send', 17), node(3, 'Button', 'Post', 17),
    node(4, 'Button', 'Take', 17), node(5, 'Button', 'Raise', 17),
    node(6, 'Button', 'Hang', 17), node(7, 'Button', 'Other window', 17), stuck];
  const choice = node(20, 'Row', 'Blank', 5);
  // Changes the test makes under the runner's feet: a second button of one name, a button that moved, a dialog of the
  // program's own that nobody asked for, and a window that comes over the target between the look and the press.
  const flag = name => existsSync(process.env.EVENTS + '.' + name);
  const twin = node(10, 'Button', 'Send', 17);
  twin.rect = { ...twin.rect, y: 100 };
  stuck.rect = { ...stuck.rect, x: 120, y: 120 };
  const moved = n => flag('moved') && n.id === 2 ? { ...n, rect: { ...n.rect, y: 100 } } : { ...n, rect: { ...n.rect } };
  // Two rows that read the same, a tooltip of the program's own that goes away when the pointer moves, and a cover
  // that comes over once a part has been typed.
  const rows = [30, 31].map((id, i) => ({ ...node(id, 'Row', 'Doc', 5), rect: { ...rect, y: 60 + 30 * i, w: 40, h: 20 } }));
  let tipGone = false;
  let covered = false;
  const all = () => dialog ? [save, ok] : choosing ? [choice] : second ? [field] :
    [...nodes, ...flag('far') ? [far] : [], ...flag('twin') ? [twin] : [], ...flag('rows') ? rows : [],
      ...flag('secret') ? [{ ...node(40, 'SecureTextField', 'Password', 16385), rect: { ...rect, w: 90, h: 60 } }] : []];
  const list = () => flag('tip') ? all().map(n => ({ ...n, window: 'test' })) : all();
  const aimed = to => {
    if (!to) throw Error('real input without its window');
    // As X11 words it, with the library's own prefix.
    if (flag('cover') || covered) throw Error('X11: another window would receive it, so nothing was sent');
  };
  const find = id => list().find(n => n.id === id);
  const capture = () => {
    const data = new Uint8Array(rect.w * rect.h * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i + 2] = 255;
      data[i + 3] = 255;
    }
    return { width: rect.w, height: rect.h, data, origin: rect, at: performance.now() };
  };
  return {
    platform: gtk ? 'x11' : 'windows',
    clock: () => performance.now(),
    running: name => name === 'Test' && !flag('cold') ? 2 : null,
    pids: () => [2, 4],
    open(name) {
      trace('open ' + name);
      goneAt = Infinity;
      return name === 'Test' ? 2 : null;
    },
    alive: pid => pid === 4 || pid === 2 && performance.now() < goneAt && !existsSync(process.env.EVENTS + '.quit'),
    // A second process of the same program, behind.
    windows: pid => pid === 4 ? [{ id: 'build', title: 'Build log', app: 'Test', pid, rect, popup: false }] : pid === 2 ? [
      ...flag('tip') && !tipGone ? [{ id: 'tip', title: '', app: 'Test', pid, rect, popup: true, minimized: false }] : [], ...flag('modal') ? [{ id: 'modal', title: 'Surprise', app: 'Test', pid, rect, dialog: true, popup: false, minimized: false }] : [], {
      id: dialog ? 'dialog' : choosing ? 'choose' : second ? 'second' : 'test', title: second ? 'All sent' : title, app: 'Test', pid, rect,
      dialog: dialog || choosing, popup: false, minimized: false,
    }, ...flag('two') ? [{ id: 'docb', title: 'Doc B', app: 'Test', pid, rect, popup: false, minimized: false }] : []] : [{ id: front.window, app: 'Other', pid }],
    // At this point someone else takes the screen and the window cannot be reached.
    reaches(id, p) {
      if (p?.x !== 63) return true;
      front = other;
      return false;
    },
    cover: () => 'Other Popup',
    born: () => flag('reborn') ? 2 : 1,
    letGo() { trace('let go'); },
    forgetRaise() { trace('forget raise'); },
    front() {
      if (taken && performance.now() >= until) {
        trace('left');
        taken = false;
        front = main;
      }
      return front;
    },
    userIdle: () => taken ? 0 : 5000,
    lift(id) {
      trace('lift ' + id);
      return true;
    },
    pointer: () => ({ x: 99, y: 123 }),
    movePointer: p => trace(`restore ${p.x},${p.y}`),
    activate(id) {
      trace('activate ' + id);
      front = id === 'test' ? target : id === 'docb' || id === 'modal' ? { pid: 2, window: id } : id === 'build' ? { pid: 4, window: id } : main;
      return true;
    },
    snapshot: window => ({ nodes: window === 'tip' ? [] : list().map(moved), whole: true }),
    node: id => find(id) ? moved(find(id)) : null,
    // A box of the page over its elements, or only over the point a click is meant for.
    covered: (id, point) => flag('boxed') || !!point && flag('edge'),
    focused: () => flag('blur') ? null : dialog ? save : focusedId === 8 ? stuck : field,
    focus(id) { if (flag('deaf')) return false; focusedId = id; return true; },
    postScroll: () => false,
    wheel(point, dx, dy, to) { aimed(to); trace('wheel ' + dy); },
    text: id => find(id)?.value ?? null,
    setValue(id, value) {
      if (flag('deaf')) return false;
      trace('set ' + value);
      if (id === 8) return true;
      find(id).value = value;
      return true;
    },
    selectText(id, start, length) {
      selection = { id, start, length };
      return true;
    },
    selectedText(id) {
      if (selection?.id !== id) return null;
      const { start, length } = selection;
      return find(id).value.slice(start, start + length);
    },
    postText: () => false,
    typeText(text, to) {
      aimed(to);
      trace('type ' + text);
      if (text === 'z') covered = true;
      if (text.includes('!')) throw Error('input timed out');
    },
    insertText(id, value) {
      if (id === 8) { trace('insert ' + value); return true; }
      const text = find(id).value;
      if (selection?.id === id) {
        const { start, length } = selection;
        find(id).value = text.slice(0, start) + value + text.slice(start + length);
      } else find(id).value += value;
      selection = undefined;
      return true;
    },
    invoke(id) {
      trace('invoke ' + id);
      if (id === 10) title = 'Sent';
      if (id === 2) title = 'Sent';
      if (id === 4) {
        front = target;
        until = performance.now() + 320;
        taken = true;
      }
      if (id === 5) front = target;
      if (id === 6) throw Error('unconfirmed: Invoke did not confirm delivery');
      if (id === 7) second = true;
      if (id === 12) {
        if (!save.value.includes('stale')) writeFileSync(save.value, 'saved');
        dialog = false;
      }
      return id !== 3;
    },
    // Under a box, accessibility still names the button at the point.
    at: () => flag('boxed') || flag('edge') ? find(2) : null,
    postClick(w, p) {
      trace('post click ' + p.x);
      return p.x === 45;
    },
    postKey(w, key, mods) {
      trace('post key ' + [...mods, key].join('+'));
      if (key === 'q' && mods.includes('ctrl')) goneAt = performance.now() + 100;
      if (key === 's' && mods.includes('ctrl')) dialog = true;
      if (key === 'n' && mods.includes('ctrl')) choosing = true;
      if (key === 'escape') choosing = second = false;
      return key !== 'f1';
    },
    postDrag: () => false,
    mouse(kind, point, _button, _count, to) {
      if (kind === 'down') aimed(to);
      if (kind === 'move') tipGone = true;
      // Something comes over once the first press of a double click has gone.
      if (kind === 'up' && flag('once')) covered = true;
      trace('mouse ' + kind + ' ' + point.x + (flag('moved') ? ' ' + point.y : ''));
      if (kind !== 'move') button = kind === 'down';
      // The user takes the screen while the button is held.
      if (kind === 'down' && point.x === 32) front = other;
    },
    key(key, down, to) {
      if (down) aimed(to);
      if (down) keys.add(key);
      else keys.delete(key);
      // Something comes over once the first of several has gone.
      if (down && key === 'f3') covered = true;
      trace((down ? 'down ' : 'up ') + key);
      if (key === 'f2' && !down) front = other;
    },
    release() {},
    capture,
    nextFrame: capture,
    close() {
      for (const key of keys) trace('close up ' + key);
      if (button) trace('close mouse up');
      trace('close');
    },
  };
}

export function createVision() {
  const norm = s => s.toLowerCase().trim();
  return {
    judge: {
      norm,
      line: e => e.role + ' ' + e.name + ' ' + e.value,
      label: nodes => nodes.map(n => n.name),
      find: (nodes, q) => nodes.flatMap((n, index) =>
        norm(n.name) === norm(q) ? [{ index, echo: false }] : []),
      rivals: (_nodes, _q, matches) => matches.map(m => m.index),
      best: (_nodes, indexes) => indexes[0] ?? -1,
      near: (_nodes, indexes) => ({ index: indexes[0], count: 1 }),
      took: (_nodes, q, _i, _n, always) => always ? 'near ' + q : null,
      written: (q, lines) => lines.filter(l => l.text === q),
      sample: () => new Uint8Array([0]),
      differ: () => 0,
      settleStart: () => 0,
      tiles: () => new Uint8Array([1]),
      settleStep: () => true,
      settleEnd: () => {},
      blobs: () => [],
      moving: () => [],
    },
    reader: { read: () => [{ text: 'Paint', x: 10, y: 10, w: 20, h: 10 }] },
  };
}
