import type { Frame, Node, Point, Rect } from './bridge';
import type { Input } from './input';
import type { Blob, Line } from './judge';
import { num } from './time';
import { center, frameArea, grow, inside, local } from './view';

export type Options = Record<string, unknown>;
const badColor = 'color must be #rrggbb or one of red, orange, yellow, green, cyan, blue, purple, pink, black, white, gray';
const predict = <T extends Blob>(b: T, ms: number) =>
  ({ ...b, x: b.x + b.vx * ms / 1000, y: b.y + b.vy * ms / 1000 });

function region(r: unknown): Rect | null {
  if (!Array.isArray(r)) return null;
  return { x: Number(r[0]), y: Number(r[1]), w: Number(r[2]), h: Number(r[3]) };
}

export class Vision {
  private i: Input;
  open: string[] = [];

  constructor(input: Input) {
    this.i = input;
  }

  private get v() {
    return this.i.v;
  }

  color(p: Point) {
    const f = this.v.frame();
    const point = local(p, f.origin);
    if (!inside(frameArea(f), point)) throw Error('that point is not on the display of the window');
    const at = 4 * (Math.trunc(point.y) * f.width + Math.trunc(point.x));
    return '#' + [2, 1, 0].map(i => f.data[at + i].toString(16).padStart(2, '0')).join('');
  }

  // A program counts from the window; the judge and the reader count from the frame.
  private area(f: Frame, r: unknown) {
    const a = region(r);
    if (!a) return a;
    const d = this.v.offset(f);
    return { ...a, x: a.x - d.x, y: a.y - d.y };
  }

  private placed<T extends Point>(f: Frame, found: T[]) {
    const d = this.v.offset(f);
    return found.map(p => ({ ...p, x: p.x + d.x, y: p.y + d.y }));
  }

  ocr(r: unknown) {
    const f = this.v.frame();
    return this.placed(f, this.v.reader.read(f, this.area(f, r)));
  }

  private next(after: number, ms: number) {
    const { b, clock } = this.v;
    const end = clock.now() + ms;
    const w = this.v.target();
    do {
      clock.check();
      const f = b.nextFrame(w.id, after, Math.max(0, Math.min(100, end - clock.now())));
      if (f) return f;
    } while (clock.now() < end);
    return null;
  }

  frame(ms: number) {
    return !!this.next(this.v.b.capture(this.v.target().id)?.at ?? 0, ms);
  }

  settled(limit: number) {
    const { clock, j } = this.v;
    return clock.patient(() => {
      const start = clock.now();
      const state = j.settleStart(start);
      try {
        do {
          const f = this.v.b.capture(this.v.target().id);
          const tiles = f ? j.tiles(f, frameArea(f)) : new Uint8Array();
          if (j.settleStep(state, tiles, clock.now(), this.v.lastInput)) return true;
          clock.pause(60);
        } while (clock.now() - start < Math.min(limit, 600000));
        return false;
      } finally {
        j.settleEnd(state);
      }
    });
  }

  private later(first: Frame, gap: number, wait: number) {
    let frame = first;
    const end = this.v.clock.now() + gap * 3;
    while (frame.at - first.at < gap && this.v.clock.now() < end) {
      const next = this.next(frame.at, wait);
      if (!next) break;
      frame = next;
    }
    return frame;
  }

  // Where input can only go to the front window (X11), the window is raised before things in motion are
  // looked for: raising it for the click would take longer than they stay where they were seen.
  private ahead() {
    if (this.v.b.platform === 'x11') this.i.rise();
  }

  moving(gap: number) {
    this.ahead();
    const a = this.v.frame();
    const b = this.later(a, gap, gap);
    const c = this.later(b, gap, gap);
    if (a.width !== b.width || a.height !== b.height || b.width !== c.width || b.height !== c.height) return [];
    return this.placed(c, this.v.j.moving(a, b, c, this.v.clock.now() - c.at));
  }

  private areas(frame: Frame, color: string, opts: Options, min = 60, tol = 40) {
    const tint = color.toLowerCase();
    const token = tint === 'grey' ? 'gray' : /^[a-f0-9]{6}$/.test(tint) ? '#' + tint : tint;
    const found = this.v.j.blobs(frame, this.area(frame, opts.region), token, Math.trunc(num(opts.tol, tol)), Math.trunc(num(opts.min, min)));
    if (!found) throw Error(badColor);
    return found;
  }

  track(color: string, opts: Options) {
    const first = this.v.frame();
    const before = this.areas(first, color, opts);
    const frame = this.later(first, 28, 60);
    if (frame.at <= first.at) return { frame, blobs: before };
    const blobs = this.areas(frame, color, opts);
    for (const blob of blobs) {
      let distance = 80;
      for (const prev of before) {
        const d = Math.hypot(prev.x - blob.x, prev.y - blob.y);
        if (d >= distance) continue;
        distance = d;
        blob.vx = (blob.x - prev.x) * 1000 / (frame.at - first.at);
        blob.vy = (blob.y - prev.y) * 1000 / (frame.at - first.at);
      }
    }
    return { frame, blobs };
  }

  blobs(color: string, opts: Options) {
    if (!opts.motion) {
      const f = this.v.frame();
      return this.placed(f, this.areas(f, color, opts).slice(0, 100));
    }
    this.ahead();
    const { frame, blobs } = this.track(color, opts);
    return this.placed(frame, blobs.slice(0, 100).map(b => predict(b, this.v.clock.now() - frame.at)));
  }

  // Give the judge one 2x2 cell per requested pixel. Its connected components
  // account for four pixels per sample, including isolated matches.
  private share(f: Frame, points: Point[], color: string, tolerance: number) {
    const width = 2 * points.length;
    const data = new Uint8Array(width * 8);
    for (const [i, p] of points.entries()) {
      if (!inside(frameArea(f), p)) return 0;
      const offset = (Math.trunc(p.y) * f.width + Math.trunc(p.x)) * 4;
      for (const at of [i * 8, i * 8 + width * 4]) {
        data.set(f.data.subarray(offset, offset + 4), at);
        data.set(f.data.subarray(offset, offset + 4), at + 4);
      }
    }
    const hits = this.areas({ ...f, data, width, height: 2 }, color, {}, 1, tolerance);
    return hits.reduce((sum, b) => sum + b.n, 0) / (4 * points.length);
  }

  private bar() {
    const look = () => this.v.scan().nodes.filter(n => n.role === 'Slider' && n.rect.w > n.rect.h * 3)
      .sort((a, b) => b.rect.w - a.rect.w)[0];
    let bar = look();
    if (!bar) {
      const r = this.v.target().rect;
      this.i.move(center(r));
      this.v.clock.pause(30);
      this.i.move({ x: center(r).x + 6, y: r.y + r.h - 60 });
      this.v.clock.until(1200, () => {
        bar = look();
        return !!bar;
      }, 30);
    }
    if (!bar) throw Error('no time slider in front');
    return bar;
  }

  seek(fraction: number, bar: Node = this.bar()) {
    const { b, clock } = this.v;
    this.i.mine();
    const f = Math.min(1, Math.max(0, fraction));
    const { min, max } = b.range(bar.id) ?? { min: 0, max: 1 };
    const value = min + (max - min) * f;
    const read = () => b.range(bar.id)?.value ?? -1e9;
    this.v.input();
    if (!b.setRange(bar.id, value) || !clock.until(250, () => Math.abs(read() - value) <= (max - min) * 0.03, 8)) {
      this.i.click({ x: bar.rect.x + bar.rect.w * f, y: center(bar.rect).y }, 1, 'left', [], bar, false);
    }
    this.frame(250);
    return read();
  }

  seekColor(color: string, opts: Options) {
    const need = Math.min(0.8, num(opts.share, 0.6));
    const share = () => {
      const f = this.v.frame();
      const grid = Array.from({ length: 960 }, (_, i) => ({
        x: f.width * (i % 40 + 0.5) / 40, y: f.height * (Math.floor(i / 40) + 0.5) / 24,
      }));
      return this.share(f, grid, color, num(opts.tol, 60));
    };
    share();
    const bar = this.bar();
    for (const off of [0, 0.01, 0.005, 0.015]) {
      for (let f = off; f <= 1; f += 0.02) {
        this.seek(f, bar);
        if (share() < need) continue;
        for (const g of [f, f - 0.02, f]) {
          if (g < 0) continue;
          if (g !== f || share() < need) this.seek(g, bar);
          this.v.clock.pause(120);
          if (share() >= need) return g;
        }
      }
    }
    throw Error(`that colour never fills ${need} of the picture`);
  }

  chase(value: unknown, opts: Options) {
    const { clock } = this.v;
    const start = clock.now();
    const end = start + num(opts.ms, 15000);
    const strict = typeof opts.ms !== 'number';
    const window = this.v.target();
    const stay = () => {
      this.i.mine();
      if (this.v.window()?.id !== window.id) throw Error('the window being worked in is gone, so nothing more was clicked');
    };
    if (Array.isArray(value)) return this.words(value.map(String), opts, end, strict, stay);
    const color = String(value);
    const goal = Math.trunc(num(opts.max, num(opts.count, Infinity)));
    const quiet = num(opts.quiet, 500);
    const rim = this.v.scan().nodes.filter(n => n.role === 'Button' &&
      /^(?:Close|Minimize|Maximize|Restore|FullScreen)(?:Button)?$/i.test(n.autoId)).map(e => grow(e.rect, 3));
    const safe = (f: Frame, p: Point) => inside(grow(frameArea(f), -2), p) &&
      !rim.some(r => inside(r, { x: p.x + f.origin.x, y: p.y + f.origin.y }));
    let clicks = 0;
    let most = 0;
    let left = 0;
    let last = start;
    let hits: { p: Blob; at: number }[] = [];
    while (clicks < goal && clock.now() < end) {
      stay();
      const { frame, blobs } = this.track(color, opts);
      const targets = blobs.filter(b => safe(frame, b));
      left = targets.length;
      most = Math.max(most, left);
      if (left) last = clock.now();
      else if (clock.now() - last > (most ? quiet : Math.max(quiet, 3000))) break;
      if (goal === Infinity && clicks >= Math.max(20, most * 4)) break;
      hits = hits.filter(h => clock.now() - h.at < 150);
      let batch = 0;
      for (const b of targets) {
        const { x, y } = b;
        const k = Math.min(b.w, b.h) * 0.2;
        const points = [b, { x: x - k, y }, { x: x + k, y }, { x, y: y - k }, { x, y: y + k }];
        if (this.share(frame, points, color, num(opts.tol, 40)) < 1) continue;
        if (hits.some(hit => {
          const h = predict(hit.p, frame.at - hit.at);
          return Math.hypot(x - h.x, y - h.y) < Math.max(16, k * 3);
        })) continue;
        const p = predict(b, clock.now() - frame.at + 6);
        if (!safe(frame, p)) continue;
        stay();
        hits.push({ p, at: clock.now() });
        // A moving thing is no element to look up, and looking would let it move on.
        this.i.click({ x: frame.origin.x + p.x, y: frame.origin.y + p.y }, 1, 'left', [], undefined, false);
        clicks++;
        if (++batch >= 3 || clicks >= goal) break;
      }
      if (!batch) this.next(frame.at, 40);
    }
    if (strict && !most) throw Error('nothing of that colour appeared');
    if (strict && goal === Infinity && left) throw Error(`${left} of them still there after ${clicks} clicks`);
    return { clicks, left };
  }

  private words(todo: string[], opts: Options, end: number, strict: boolean, stay: () => void) {
    const { clock, j, reader } = this.v;
    let last = clock.now();
    const clicked: string[] = [];
    const read = (area: (frame: Frame) => Rect | null) => {
      const frame = this.v.frame();
      return { frame, lines: reader.read(frame, area(frame)) };
    };
    const around = (b: Line, vx: number, vy: number, at: number) => ({
      x: b.x + vx * (clock.now() - at) - b.w / 2 - 90,
      y: b.y + vy * (clock.now() - at) - b.h / 2 - 70, w: b.w + 180, h: b.h + 140,
    });
    while (todo.length && clock.now() < end) {
      stay();
      const scene = read(f => this.area(f, opts.region));
      for (const word of [...todo]) {
        let from = j.written(word, scene.lines)[0];
        if (!from) continue;
        last = clock.now();
        let at = scene.frame.at;
        let vx = 0;
        let vy = 0;
        for (let i = 0; i < (opts.once ? 1 : 3); i++) {
          stay();
          const { frame, lines } = read(() => around(from!, vx, vy, at));
          const b = j.written(word, lines)[0];
          if (!b) break;
          if (frame.at - at > 20) {
            vx = (b.x - from.x) / (frame.at - at);
            vy = (b.y - from.y) / (frame.at - at);
          }
          const age = clock.now() - frame.at + 6;
          this.i.click({ x: frame.origin.x + b.x + vx * age, y: frame.origin.y + b.y + vy * age });
          if (!opts.once) {
            clock.pause(50);
            const after = read(() => around(b, vx, vy, frame.at));
            from = j.written(word, after.lines)[0];
            at = after.frame.at;
            if (from) continue;
          }
          clicked.push(word);
          todo = todo.filter(w => w !== word);
          break;
        }
      }
      if (clock.now() - last > num(opts.quiet, 4000)) break;
    }
    if (strict && todo.length) throw Error('not found or still there: ' + todo.join(', '));
    if (todo.length) this.open.push('chase did not find or clear ' + todo.join(', '));
    return { clicked, left: todo };
  }
}
