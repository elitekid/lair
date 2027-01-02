import type { Device } from './channel';
import { Controls } from './controls';
import { Documents } from './documents';
import { Input } from './input';
import { jpeg } from './jpeg';
import type { Judge, Reader } from './judge';
import { Stream } from './stream';
import { Targets } from './targets';
import { Halt, num, RAN, short, UNSURE, type Clock } from './time';
import { from, hidden, local, noApp, View } from './view';
import { Vision, type Options } from './vision';

const bare = new Set(['open', 'app', 'newDocument', 'say', 'now', 'sleep', 'see', 'done']);
const still = new Set(['near', 'say', 'now', 'sleep', 'see', 'done', 'wait', 'gone', 'settled',
  'find', 'all', 'text', 'ocr', 'color', 'frame', 'moving', 'blobs']);
const waiting = new Set(['sleep', 'wait', 'gone', 'settled', 'frame']);
const opening = new Set(['open', 'app', 'newDocument']);
// A missing argument would be taken as the word "undefined": type() would type it.
const needs: Record<string, number> = { open: 1, newDocument: 1, save: 1, app: 1, key: 1, keyDown: 1, keyUp: 1, type: 1,
  paste: 1, click: 1, select: 1, move: 1, drag: 1, scroll: 1, find: 1, all: 1, wait: 1, gone: 1, selectText: 1, press: 1,
  focus: 1, color: 1, seekColor: 1, chase: 1, blobs: 1, set: 2, near: 1 };
// A second word would be dropped, and the first alone names far more: find("button", "Save") is any button.
const oneString = new Set(['find', 'all', 'wait', 'gone']);
const review = 'not finished yet: this is the window after your last step. Hold it against the task: the right item, the names and values, how many things changed, and that it was saved or sent if that was asked. If all of it is there, end with done(); if not, put it right, and what cannot be done goes into done() as such';

export class Program {
  private v: View;
  private input: Input;
  private targets: Targets;
  private vision: Vision;
  private stream: Stream;
  private words = new Map<number, { text: string; whole: boolean; window?: string }>();
  private acted = true;
  private finished?: string;
  private see = false;
  private talk = 0;
  private busy = false;
  private waits = false;
  private said?: string;
  private before = '';
  private shown = '';
  private fresh = true;

  constructor(device: Device, clock: Clock, judge: Judge, reader: Reader) {
    const v = this.v = new View(device, clock, judge, reader);
    const input = this.input = new Input(v);
    const t = this.targets = new Targets(v);
    const c = new Controls(input, t);
    const d = new Documents(input, c);
    const pixels = this.vision = new Vision(input);
    const options = (o: unknown) => (o ?? {}) as Options;
    const api: Record<string, (...args: unknown[]) => unknown> = {
      open: (name, path) => d.open(String(name), typeof path === 'string' ? path : undefined),
      app: name => d.app(String(name)),
      newDocument: name => d.newDocument(String(name)),
      save: path => d.save(String(path)),
      front: () => input.front(),
      key: (key, times) => {
        const count = Math.trunc(num(times, 1));
        let sent = 0;
        try {
          for (; sent < count; sent++) input.command(String(key));
        } catch (error) {
          // A stop or the user taking over is still said as such.
          if (sent && !v.clock.stopped && error instanceof Halt && error.kind === 'user') {
            throw new Halt('user', `only ${sent} of ${count} "${String(key)}" were sent, so send only the rest. ${error.message}`);
          }
          if (!sent || v.clock.stopped || error instanceof Halt && error.kind !== 'target') throw error;
          throw new Halt('uncertain', `only ${sent} of ${count} "${String(key)}" were sent, so nothing more was done; look before sending it again`);
        }
      },
      keyDown: key => input.hold(String(key), true),
      keyUp: key => input.hold(String(key), false),
      type: value => input.type(String(value)),
      paste: value => input.type(String(value), true),
      click: (...args) => c.click(args),
      press: value => input.press(t.element(value, true)),
      focus: value => c.focus(t.element(value)),
      set: (target, value) => c.set(target, value),
      select: value => c.select(value),
      selectText: (text, passage) => c.selectText(String(text), typeof passage === 'string' ? passage : undefined),
      menu: (...parts) => c.menu(parts.map(String)),
      move: (x, y) => {
        const place = t.position(x, y);
        input.move(place.p, place.node);
      },
      drag: (points, ...rest) => c.drag(points, ...rest),
      scroll: value => input.scroll(Math.trunc(num(value, 0))),
      find: q => t.find(String(q)),
      all: q => t.all(String(q)),
      near: (q, by) => t.near(String(q), by === undefined ? undefined : String(by)),
      wait: (q, ms) => t.wait(String(q), num(ms, 5000)),
      gone: (q, ms) => t.gone(String(q), num(ms, 5000)),
      text: () => {
        v.settle();
        return v.outline(300);
      },
      ocr: r => pixels.ocr(r),
      color: (x, y) => pixels.color(t.position(x, y).p),
      blobs: (color, opts) => pixels.blobs(String(color), options(opts)),
      moving: gap => pixels.moving(num(gap, 70)),
      frame: ms => pixels.frame(num(ms, 200)),
      settled: ms => pixels.settled(num(ms, 10000)),
      seek: f => pixels.seek(num(f, 0)),
      seekColor: (color, opts) => pixels.seekColor(String(color), options(opts)),
      chase: (value, opts) => pixels.chase(value, options(opts)),
      sleep: ms => clock.patient(() => clock.pause(num(ms, 0))),
      now: () => this.stream.now(),
      say: (...args) => {
        this.said = args.map(arg => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' ');
        v.log.push(short(this.said, 3000));
      },
      see: () => {
        this.stream.dead = true;
        this.see = true;
      },
      done: (message = '', shows) => this.done(String(message), shows),
    };
    const cut = (error: unknown) => {
      if (!(error instanceof Halt)) return;
      this.stream.halt ??= error;
      if (error.kind === 'uncertain') Atomics.store(clock.flags, UNSURE, 1);
    };
    this.stream = new Stream(clock, v.log, Object.keys(api), (name, args) => {
      // Once cut, every call throws again, which also ends a loop that caught the first one.
      if (this.stream.halt) throw Error(this.stream.halt.message);
      if (this.stream.dead) return;
      const alive = !!v.pid && v.alive();
      // An app that quits under a wait or a failing step ends the program: an empty window is not "gone".
      // One that quits right after the program's own input was asked to.
      const quit = () => {
        if (alive && !clock.stopped && v.lastInput < clock.now() - 3000 && !v.alive()) throw new Halt('target', 'the app you work in has quit, so the rest was not done');
      };
      try {
        clock.check();
        if (!bare.has(name) && !v.alive()) throw v.pid ? new Halt('target', noApp) : Error(noApp);
        const need = needs[name] ?? 0;
        // An undefined value would be typed as the word "undefined".
        if (args.slice(0, need).filter(a => a != null).length < need) throw Error(`${name}() takes at least ${need} argument${need > 1 ? 's' : ''}, none of them undefined or null`);
        if (oneString.has(name) && typeof args[1] === 'string') {
          throw Error(`${name}() takes the role and the name as one string, such as ${name}("button:Save")`);
        }
        // With the option dropped, a drop-down given first would only be pressed open.
        if (name === 'select' && args.length > 1) throw Error('select() takes one name or a list of names; to choose an option in a drop-down use set(field, option)');
        if (name !== 'say' && name !== 'see') {
          this.busy = true;
          this.stream.streak = 0;
        }
        if (waiting.has(name)) this.waits = true;
        const acts = !still.has(name);
        const was = v.pid;
        if (acts) input.guard(!['open', 'app'].includes(name));
        try {
          const result = api[name](...args);
          if (acts) input.guard(false);
          else quit();
          return result;
        } catch (error) {
          cut(error);
          if (!this.stream.halt) quit();
          throw error;
        } finally {
          const same = (name === 'app' || name === 'open') && was && was === v.pid && args.length < 2;
          if (acts && !same) this.acted = true;
          if (!clock.stopped && v.pid && !this.stream.halt) {
            if (opening.has(name) && !same && (!this.words.has(v.pid) || name === 'newDocument' || args.length > 1)) {
              this.note(v.scan(1500, 300));
            }
            // After the look above, which starts the record of this program anew.
            if (v.launched) {
              v.launched = false;
              v.handOn();
            }
            if (!bare.has(name) || opening.has(name) || name === 'done') v.release();
          }
        }
      } catch (error) {
        cut(error);
        throw error;
      }
    });
  }

  guard() {
    if (!this.v.pid || this.v.clock.stopped) return;
    try {
      this.input.guard(false);
    } catch {
      // The next input reports a front-window change to the program.
    }
  }

  start() {
    this.v.clock.start();
    this.v.held.clear();
    this.stream.start();
    this.v.log.length = 0;
    this.see = false;
    this.vision.open = [];
    this.finished = undefined;
    this.v.sent = false;
    this.busy = false;
    this.waits = false;
    this.said = undefined;
  }

  feed(text: string) {
    this.stream.feed(text);
  }

  private note({ title, nodes, whole }: ReturnType<View['scan']>) {
    const text = this.v.j.norm([title, ...nodes.flatMap(n => [n.name, n.value])].join('\n'));
    this.words.set(this.v.pid, { text, whole, window: this.v.window()?.id });
    return text;
  }

  private done(message: string, shows: unknown) {
    const { j, clock, log } = this.v;
    let proof = false;
    if (typeof shows === 'string' && shows) {
      const n = j.norm(shows);
      const seen = clock.until(2000, () => {
        const { title, nodes } = this.v.scan();
        const present = j.norm(title).includes(n) || nodes.some(e =>
          j.norm(e.name).includes(n) || j.norm(e.value).includes(n));
        if (!present) return nodes.length < 9 && !!this.v.pid && j.written(shows, this.targets.lines()).length > 0;
        const was = this.words.get(this.v.pid);
        // Words are new only against the same window: another window of the program may have shown them all along.
        proof = !!was?.whole && was.window === this.v.window()?.id && !was.text.includes(n) && !this.v.wrote.some(w => j.norm(w).includes(n));
        return true;
      }, 25);
      if (!seen) {
        log.push(`not finished: the window does not show "${shows}"`);
        this.see = this.stream.dead = this.stream.failed = true;
        return;
      }
    }
    this.v.settle();
    this.stream.dead = true;
    if (this.vision.open.length) {
      log.push(...this.vision.open.map(s => 'not finished: ' + s));
      this.see = this.stream.failed = true;
    } else if (this.acted && !proof) {
      log.push(review);
      this.stream.failed = true;
    } else this.finished = message;
  }

  private talked() {
    if (this.finished !== undefined || this.v.clock.stopped) return;
    const log = this.v.log.join('\n');
    const idle = this.said !== undefined && !this.waits && (!this.busy || log === this.before && !this.acted);
    this.before = log;
    if (this.stream.streak >= 8) this.talk += 3;
    else if (idle) {
      if (!this.see || !this.fresh) this.talk++;
    } else if (this.busy) this.talk = 0;
    if (this.talk >= 6) {
      this.v.log.push('ended as not finished: ' + short(this.said ?? '', 1000));
      return this.said;
    }
    if (this.talk >= 3) {
      this.v.log.push('You are only talking: say() does not end the task, and nobody answers it. If something could not be done or only the user can decide it, end now with done("what is done, what is not, and why"). Otherwise take the next step');
    }
  }

  end() {
    if (!this.v.clock.stopped) this.stream.feed('', true);
    const unfinished = this.stream.halt ? undefined : this.talked();
    this.v.clock.finish();
    this.input.finish();
    this.v.typed = false;
    this.v.filled = [];
    this.v.held.clear();
    if (!this.v.clock.stopped) {
      this.guard();
      this.v.release();
    }
    this.v.clock.emit({
      ev: 'result', log: this.v.log.join('\n'), see: this.see, done: this.finished, unfinished,
      ran: Atomics.load(this.v.clock.flags, RAN), halted: this.stream.halt?.kind ?? (Atomics.load(this.v.clock.flags, UNSURE) ? 'uncertain' : undefined), failed: this.stream.failed, acted: this.v.sent,
    });
  }

  /** With readonly, the look moves nothing: the front stays as it is. */
  state(image: string, readonly = false, app?: string) {
    const v = this.v;
    // A helper that replaced a lost one takes up the app the request worked in, without opening anything.
    if (app && !v.alive()) {
      const pid = v.b.running(app);
      if (pid) this.input.turn(pid);
    }
    if (!readonly) this.guard();
    // Reading neither waits for the user nor moves the front, also not from the checks inside the reading.
    this.input.quiet = true;
    try {
      this.look(image);
    } finally {
      this.input.quiet = false;
    }
  }

  private look(image: string) {
    const v = this.v;
    v.settle();
    this.input.looked();
    this.acted = false;
    this.words.clear();
    if (!v.alive()) {
      v.clock.emit({
        ev: 'state', app: '(none)', title: '', size: '0x0', count: 0,
        tree: 'No app to work in: none was opened yet, or it has quit. Start with app(name) or open(name).',
      });
      return;
    }
    if (!v.windows().length) {
      v.clock.emit({
        ev: 'state', app: '(none)', title: '', size: '0x0', count: 0,
        tree: 'No window: the app is running but has no window open, so there is nothing to see. Open one with open(name) or open(path), or go to another app with app(name).',
      });
      return;
    }
    v.wrote = [];
    const scan = v.listing(160, 400);
    const { listed, title, origin } = scan;
    const count = listed.length;
    v.drawn = count < 9 ? v.pid : 0;
    const shown = this.note(scan);
    this.fresh = shown !== this.shown;
    this.shown = shown;
    // Without a word about it a long list looks complete, and an answer about it is made from its start.
    // Nothing read in this short look is either a slow window or one that is not on the accessibility tree (a GTK file dialog of an
    // Electron app): "cut off" alone sends the model to all() for good.
    const tree = !count && !scan.whole ? 'No element was read here: try all(role) once, which reads longer; if it finds nothing, see() and go by the picture, with click(x, y) and keys'
      : listed.slice(0, 160).map(e => v.j.line(e, e.name, origin)).join('\n') +
        (count > 160 || !scan.whole ? '\n… more: the list is cut off here; all(role) reads the whole window' : '');
    let shot;
    if (image === 'yes' || image === 'auto' && count < 9) {
      const w = v.window();
      const frame = w && (v.b.capture(w.id) ?? v.b.nextFrame(w.id, 0, 400));
      // Numbers read from the picture count from the window, so it starts there too.
      if (frame) shot = jpeg(from(hidden(frame, scan.nodes), local(frame.origin, w.rect)));
    }
    v.clock.emit({
      ev: 'state', app: v.window()?.app ?? '?', title, tree, count, image: shot,
      size: `${Math.trunc(origin.w)}x${Math.trunc(origin.h)}`,
    });
    if (!scan.whole && !v.clock.stopped) this.note(v.scan(1500, 700));
    v.release();
  }
}
