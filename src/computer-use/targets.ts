import type { Node, Point } from './bridge';
import type { Found, Line } from './judge';
import { num, short } from './time';
import { center, enabled, type View } from './view';

type Matches = { nodes: Node[]; found: Found[]; origin: Point };

const alike = (a: Node, b: Node) =>
  a.role === b.role && a.name === b.name && a.value === b.value && enabled(a) === enabled(b);
const several = (q: string, n: number) =>
  `${n} things read "${short(q, 60)}", so none was used; pick one with near(target, text beside it) or from all()`;

export class Targets {
  readonly v: View;

  constructor(view: View) {
    this.v = view;
  }

  matches(query: string, press = false, limit?: number, budget?: number) {
    const { nodes, origin, whole } = this.v.scan(limit, budget);
    return { nodes, origin, whole, found: this.findIn(nodes, query, press) };
  }

  findIn(nodes: Node[], query: string, press: boolean) {
    const entered = nodes.flatMap((e, i) => this.v.entered.has(e.key) ? [i] : []);
    return this.v.j.find(nodes, query, press, entered);
  }

  rivals(q: string, nodes: Node[], found: Found[], fill = false, off = false) {
    const dialogs = nodes.flatMap((e, i) => ['Dialog', 'Sheet'].includes(e.role) ? [i] : []);
    return this.v.j.rivals(nodes, q, found, fill, off, dialogs);
  }

  choose(q: string, { nodes, found }: Matches, fill = false, log = false) {
    const options = this.rivals(q, nodes, found, fill);
    const best = this.v.j.best(nodes, options);
    const i = best < 0 ? found[0].index : best;
    if (log) {
      const line = this.v.j.took(nodes, q, i, options.length, false);
      if (line) this.v.log.push(line);
    }
    return nodes[i];
  }

  lines(): Line[] {
    try {
      const frame = this.v.frame();
      const d = this.v.offset(frame);
      return this.v.reader.read(frame, null).map(l => ({ ...l, x: l.x + d.x, y: l.y + d.y }));
    } catch {
      this.v.clock.check();
      return [];
    }
  }

  find(q: string) {
    const m = this.matches(q);
    if (m.found.length) return this.v.hold(this.choose(q, m), m.origin);
    return m.nodes.length < 9 ? this.v.j.written(q, this.lines())[0] ?? null : null;
  }

  all(q: string) {
    // A list of everything is counted and added up, so it gets the whole window rather than what fits the usual short read.
    const { nodes, origin, whole, found } = this.matches(q, false, 6000, 6000);
    if (!whole) {
      this.v.log.push('all(): the window is too long to read at once, so this is only part of it; scroll down and read again before you count or add up');
    }
    return found.map(f => this.v.hold(nodes[f.index], origin));
  }

  /**
   * set() replaces what a field holds, so the words have to name the field. Standing somewhere inside what it
   * holds is not enough: "File folder" in a file list's type column is not the folder box.
   */
  private named(q: string, nodes: Node[], found: Found[]) {
    const { j } = this.v;
    // "role:x" asks for no name at all.
    const words = [q, q.replace(/^(ax)?role:.*/i, '').replace(/^\w+:/, '')].map(word => j.norm(word));
    return found.filter(({ index }) => words.some(word => !word
      || j.norm(nodes[index].name).includes(word) || j.norm(nodes[index].value) === word
      || j.norm(nodes[index].autoId ?? '') === word
      // A role alone, such as "TextArea", finds by the role.
      || nodes[index].role.toLowerCase() === word.replace(/^ax/, '')));
  }

  private awaitMatch(q: string, ms: number, press: boolean, ink: boolean, fill = false): Matches | Line {
    const { clock, j } = this.v;
    const start = clock.now();
    while (true) {
      clock.check();
      const match = this.matches(q, press);
      const elapsed = clock.now() - start;
      const painted = ink && match.nodes.length < 9 && !match.found.length;
      if (painted) {
        if (this.v.drawn === this.v.pid || elapsed > 400) {
          const lines = this.lines();
          const words = j.written(q, lines);
          if (words.length) {
            const first = words[0];
            if (ms === 1500 && (words.length > 1 || j.norm(first.text) !== j.norm(q))) {
              const places = words.length > 1 ? ` (${words.length} places)` : '';
              this.v.log.push(`"${q}" took "${short(first.text, 60)}" @${Math.trunc(first.x)},${Math.trunc(first.y)}${places}`);
            }
            return first;
          }
          if (clock.now() - start > ms) {
            const text = short(lines.map(l => l.text).join(' | '), 400);
            throw Error(`not found after ${Math.trunc(ms)} ms: ${q}. The window has no elements; its picture says: ${text}`);
          }
        }
      } else {
        match.found = match.found.filter(f => enabled(match.nodes[f.index]));
        if (fill) match.found = this.named(q, match.nodes, match.found);
        if (match.found.length) return match;
        if (elapsed > ms) throw Error(`not found after ${Math.trunc(ms)} ms: ${q}`);
      }
      this.v.release();
      clock.pause(elapsed > 5000 && !painted ? 250 : 30);
    }
  }

  wait(q: string, ms: number) {
    return this.v.clock.patient(() => {
      const match = this.awaitMatch(q, ms, true, true);
      if ('text' in match) return match;
      return this.v.hold(this.choose(q, match), match.origin);
    });
  }

  gone(q: string, ms: number) {
    const { clock, j } = this.v;
    return clock.patient(() => {
      const start = clock.now();
      let clear = 0;
      while (true) {
        clock.check();
        const m = this.matches(q, true);
        if (m.found.length) clear = 0;
        else if (m.nodes.length >= 9) return true;
        else if (j.written(q, this.lines()).length) clear = 0;
        else if (++clear > 1) return true;
        if (clock.now() - start > ms) throw Error('still there: ' + q);
        this.v.release();
        clock.pause(clock.now() - start > 5000 ? 250 : 30);
      }
    });
  }

  near(q: string, by?: string) {
    if (by === undefined) throw Error('near(target, text beside it)');
    const { j, clock } = this.v;
    let end = clock.now() + 1500;
    let anchored = false;
    while (true) {
      clock.check();
      // One read for both. The target's 1500 ms start once the text beside it is there.
      const { nodes, origin, found } = this.matches(q);
      const anchors = this.findIn(nodes, by, false).map(f => f.index);
      if (!anchored && anchors.length) {
        anchored = true;
        end = clock.now() + 1500;
      }
      const rivals = this.rivals(q, nodes, found, false, true);
      if (rivals.length && anchors.length) {
        const { index, count } = j.near(nodes, rivals, anchors);
        if (index < 0) throw Error('not found: ' + q);
        const same = count > 1 ? rivals.filter(i => alike(nodes[i], nodes[index])) : [];
        if (same.length > 1 && j.near(nodes, same, anchors).count > 1) throw Error(several(q, same.length));
        if (enabled(nodes[index])) {
          const log = j.took(nodes, q, index, count, true);
          if (log) this.v.log.push(log);
          return this.v.hold(nodes[index], origin);
        }
        if (clock.now() >= end) throw Error(`"${q}" beside "${by}" is disabled, so it cannot be used now`);
      } else if (clock.now() >= end) throw Error('not found after 1500 ms: ' + (anchored ? q : by));
      this.v.release();
      clock.pause(30);
    }
  }

  /** Of two that read the same, an input by name means neither. */
  only(q: string, { nodes, found }: Pick<Matches, 'nodes' | 'found'>, node: Node, fill = false) {
    const same = this.rivals(q, nodes, found, fill).filter(i => alike(nodes[i], node));
    if (same.length > 1) throw Error(several(q, same.length));
    return node;
  }

  element(value: unknown, press = false, fill = false): Node {
    if (typeof value === 'string') {
      const match = this.awaitMatch(value, 1500, press, false, fill);
      if ('nodes' in match) return this.only(value, match, this.choose(value, match, fill, true), fill);
    }
    const id = (value as { _e?: number } | null)?._e;
    const node = id && this.v.held.get(id);
    if (!node) throw Error('bad target');
    // Where it was held is not where it is after the program moved it.
    if (this.v.stale > this.v.clock.now()) this.v.clock.pause(this.v.stale - this.v.clock.now());
    const now = this.v.b.node(node.id);
    if (!now) throw Error('bad target');
    node.rect = now.rect;
    node.flags = now.flags;
    node.value = now.value;
    return node;
  }

  /** Coordinates count from the front window, or from the window at \`from\`. */
  position(value: unknown, y?: unknown, press = false, from?: Point): { p: Point; node?: Node } {
    let node: Node | undefined;
    let point: Point;
    if (typeof value === 'string') {
      const match = this.awaitMatch(value, 1500, press, true);
      if ('nodes' in match) {
        node = this.only(value, match, this.choose(value, match, false, true));
        return { p: center(node.rect), node };
      }
      point = match;
    } else if (typeof value === 'number') point = { x: value, y: num(y, 0) };
    else if (Array.isArray(value)) point = { x: Number(value[0]), y: Number(value[1]) };
    else if (value && typeof value === 'object' && '_e' in value) {
      node = this.element(value);
      return { p: center(node.rect), node };
    } else {
      point = value as Point;
      if (typeof point?.x !== 'number' || typeof point?.y !== 'number') throw Error('bad point');
    }
    const origin = from ?? this.v.target().rect;
    const p = { x: origin.x + point.x, y: origin.y + point.y };
    if (!(Math.abs(p.x) < 1e6 && Math.abs(p.y) < 1e6)) throw Error('that point is not a number');
    return { p };
  }
}
