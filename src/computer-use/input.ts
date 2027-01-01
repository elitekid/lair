import { NODE, NOT_THE_TARGET, type Button, type Mod, type Node, type Point, type WindowInfo } from './bridge';
import { Halt } from './time';
import { center, grow, inside, noApp, type View } from './view';

const cannotRaise = 'the app could not be brought to the front, so the real pointer was not used';
const covered = 'that point is covered by another app or the task bar, so nothing was clicked';
const gone = 'that element is gone, so nothing was clicked; look at the window';
const overlaid = 'something else on the page lies over that element, or it cannot be scrolled into view, so nothing was sent; look at the window';
const newCover = 'something on the page lies over what is at that point and may be new since your last read, so nothing was sent; look at the window, then click again if you mean what is on top';
const unshown = 'that row is scrolled past the edge of its list, so nothing was sent; scroll to it first';
const moved = 'another app came to the front while input was being sent, so the rest was not done; look before doing that step again';
const back = 'stopped: the user came back to the keyboard or mouse, so the rest was not done; look before doing that step again';
/** How long the user's hands must be off the keyboard and the mouse before the front is taken from them. */
const HANDS_OFF = 1500;
/** How long they must be off before a window that came to the front by our doing is given back. */
const GIVE_BACK = 2500;
const aliases: Record<string, string> = { enter: 'return', backspace: 'delete', esc: 'escape' };
const modifiers: Record<string, Mod> = {
  cmd: 'ctrl', command: 'ctrl', meta: 'ctrl', ctrl: 'ctrl', control: 'ctrl',
  shift: 'shift', alt: 'alt', opt: 'alt', option: 'alt',
};
const names = ['return', 'tab', 'space', 'delete', 'escape', 'left', 'right', 'up', 'down',
  'home', 'end', 'pageup', 'pagedown', 'forwarddelete'];

/** keyDown() and keyUp() also take a modifier by itself. */
function held(s: string) {
  const parts = s.toLowerCase().split('+');
  return parts.every(part => Object.hasOwn(modifiers, part))
    ? { key: '', mods: [...new Set(parts.map(part => modifiers[part]))] } : chord(s);
}

export function chord(s: string) {
  let key = '';
  const mods = new Set<Mod>();
  for (const part of s.toLowerCase().split('+')) {
    if (Object.hasOwn(modifiers, part)) mods.add(modifiers[part]);
    else key = Object.hasOwn(aliases, part) ? aliases[part] : part.replace(/^arrow/, '');
  }
  if (!names.includes(key) && !/^(?:[a-z0-9]|f(?:[1-9]|1[012]))$/.test(key) &&
      !(key.length === 1 && "-=[];',./\\`".includes(key))) throw Error('unknown key ' + s);
  return { key, mods: [...mods] };
}

/** The `mods` option of click() and drag(). A name left unread would turn a copy into a move. */
export function modifierList(value: unknown): Mod[] {
  if (value === undefined || value === null || value === '') return [];
  const parts = typeof value === 'string' ? value.toLowerCase().split('+') : [];
  if (!parts.length || !parts.every(part => Object.hasOwn(modifiers, part))) {
    throw Error('mods takes modifier names joined by +, such as "ctrl+shift"');
  }
  return [...new Set(parts.map(part => modifiers[part]))];
}

const fields = ['TextArea', 'TextField', 'SearchField', 'ComboBox', 'SecureTextField'];
// Pressing one of these by itself is the same wherever it was clicked. Anything else, such as a canvas, is told
// where, so a click given as numbers is not turned into a press of it.
const controls = ['Button', 'Link', 'MenuItem', 'CheckBox', 'RadioButton', 'Tab', 'Switch', 'PopUpButton', 'MenuButton'];

export class Input {
  readonly v: View;
  private user = { pid: 0, window: '' };
  private taken = false;
  private checking = false;
  /** While the window is only read, nothing is waited for or moved. */
  quiet = false;
  private seen = -Infinity;
  /** When input that can close our window or bring another program forward was last sent. */
  private opened = -Infinity;
  /** Where the last real click went, while the focus can be taken to be there still. */
  private clicked?: Point;
  /** A Tab was sent since the last click: the box of a PDF form it left can be reported a while longer. */
  private tabbed = false;
  /** The other window a drag is carrying something into. */
  private into?: WindowInfo;
  /** The last window found to be somebody else's, so that the windows are not listed again on every look. */
  private foreign = '';
  private lost = '';
  private held = new Map<string, Mod[]>();
  private down = new Set<string>();
  private pressed?: Button;
  /** The windows that real keys and the real pointer are meant for. */
  private keyWindow?: string;
  private pointerWindow?: string;
  up = false;
  /** The program called front(): it counts on real input until it ends. */
  private fronted = false;
  spot?: Point;
  coming = 0;
  picked: Node[] = [];

  constructor(view: View) {
    this.v = view;
    view.clock.inspect = () => {
      if (this.quiet || view.clock.now() - this.seen < 80) return;
      this.giveBack();
      this.guard(false);
    };
  }

  turn(pid: number) {
    if (this.v.pid === pid) return;
    this.finish();
    this.v.pid = pid;
    this.v.chosen = undefined;
    this.v.held.clear();
    this.v.entered.clear();
    this.v.asked = undefined;
    this.foreign = '';
    this.picked = [];
    this.spot = undefined;
    this.coming = 0;
  }

  /** A window of the program, also a dialog it runs in another process, as Edge does its file dialogs. */
  private ours({ pid, window }: { pid: number; window: string }) {
    // While a drag carries something into another window, that window's program is expected to come forward.
    if (pid === this.v.pid || !!window && !!this.into && (window === this.into.id || pid === this.into.pid)) return true;
    if (!window || window === this.foreign) return false;
    if (this.v.b.windows(this.v.pid).some(w => w.id === window)) return true;
    this.foreign = window;
    return false;
  }

  guard(wait: boolean) {
    if (this.checking) return;
    const { b, clock, pid } = this.v;
    if (this.lost) throw new Halt('user', this.lost);
    this.checking = true;
    this.seen = clock.now();
    try {
      const front = b.front();
      if (this.up) {
        // No window has the front while a dialog opens or a window closes: that is nobody else.
        if (front.window && !this.ours(front)) {
          // A click, Return or a shortcut of ours can close a window or open another program, and the system moves
          // the front with it. The next input that needs the front takes it back.
          const since = clock.now() - this.opened;
          if (since < 1500 && b.userIdle() >= since && !this.pressed && !this.down.size) {
            this.up = false;
            b.lower(pid);
            return;
          }
          const other = b.windows(front.pid)[0]?.app ?? '?';
          const app = this.v.window()?.app ?? '?';
          this.lost = `stopped: another app (${other}) came to the front of ${app}, so someone else may be using the screen`;
          this.release();
          throw new Halt('user', this.lost);
        }
        return;
      }
      if (!front.pid) return;
      if (!this.ours(front)) {
        this.user = front;
        if (this.taken) this.used();
        return;
      }
      // Nobody to wait for while the user's hands are off: give the front back when it can be given, and go on either way.
      if (!this.taken && b.userIdle() >= GIVE_BACK) {
        // A window that cannot be given the front, most often because it is gone, is not tried again.
        if (this.user.window && this.user.pid !== pid && !b.activate(this.user.window, true)) this.user = { pid: 0, window: '' };
        return;
      }
      this.taken = true;
      if (wait) {
        const app = this.v.window()?.app ?? 'the app';
        clock.user('the user is using ' + app, () => !this.ours(b.front()));
        this.user = b.front();
        this.used();
      }
    } finally {
      this.checking = false;
    }
  }

  /** The user was in the program's app and has left it: what was planned before may no longer fit. */
  private used(): never {
    this.taken = false;
    this.lost = `stopped: the user used ${this.v.window()?.app ?? 'the app'} while you were working in it, so the rest was not done`;
    throw new Halt('user', this.lost);
  }

  /** The window has just been read for the model: what the user did and has left is in what it got. */
  looked() {
    if (!this.ours(this.v.b.front())) this.taken = false;
    this.lost = '';
  }

  /** Real keys and the real pointer are shared with the user: the front is ours only while their hands are off. */
  private handsOn(off = HANDS_OFF) {
    return !this.down.size && !this.pressed && this.v.b.userIdle() < off;
  }

  /** Wait until the user's hands have been off for that long. True when it had to. */
  private stillness(off: number) {
    if (!this.handsOn(off)) return false;
    const { b, clock } = this.v;
    const from = clock.now();
    const behind = b.platform === 'x11' ? 'press(), select() and menu()' : 'set(), press(), select() and menu()';
    clock.user(`the user is typing or using the mouse, and the front stays theirs (${behind} work behind)`,
      () => !this.handsOn(off));
    // What was timed from before the wait counts from its end.
    const idle = clock.now() - from;
    this.opened += idle;
    this.coming += idle;
    this.v.lastInput += idle;
    this.v.stale += idle;
    this.v.handed += idle;
    this.mine();
    return true;
  }

  /** The user is back while we are in front: what they type must not go to our app. */
  private giveBack() {
    // A drag into another window gives the front back by itself when it is done.
    if (!this.up || this.into || !this.handsOn()) return;
    this.up = false;
    const { b, pid } = this.v;
    const at = b.pointer();
    // The pointer goes back only from where we left it: one the user has since moved stays with them.
    const ours = this.spot && Math.abs(at.x - this.spot.x) < 2 && Math.abs(at.y - this.spot.y) < 2;
    b.lower(pid, !ours);
    // Behind, a posted key or click can vanish unnoticed and a later one land on something else.
    if (this.fronted) this.lost = back;
  }

  mine() {
    this.v.clock.check();
    this.giveBack();
    this.guard(true);
    if (!this.v.alive()) throw this.v.pid ? new Halt('target', noApp) : Error(noApp);
  }

  /** The dialog that a press of a button at this point may close. */
  private closes(p: Point, node?: Node) {
    const windows = this.v.windows();
    const w = windows.find(w => inside(w.rect, p));
    // A program that is one dialog has none to close onto another window.
    if (!w?.dialog || windows.filter(w => !w.popup).length < 2) return;
    return (node ?? this.v.b.at(w.id, p))?.role === 'Button' ? w.id : undefined;
  }

  /**
   * A program may still be closing a dialog when the press returns: what is read then is the dialog, and a click sent
   * then is dropped. One that stays open is not waited for long.
   */
  private closed(window?: string) {
    if (!window) return;
    const { v } = this;
    try {
      v.clock.until(500, () => !v.windows().some(w => w.id === window), 10);
      v.settle();
    } catch (error) {
      v.log.push('the button had been pressed when this stopped; look before pressing it again');
      throw error;
    }
  }

  /** front() of a program. */
  front() {
    this.rise();
    this.fronted = true;
  }

  /** True when it had to wait for the user: what was looked up before may have moved since. */
  rise(): boolean {
    this.mine();
    if (this.up) return false;
    const waited = this.stillness(HANDS_OFF);
    const w = this.v.target();
    this.checking = true;
    try {
      if (!this.v.b.raise(w)) throw Error(cannotRaise);
      this.up = true;
      this.v.clock.pause(150);
      this.giveBack();
      if (this.up && this.v.b.front().pid !== w.pid) throw Error(cannotRaise);
    } finally {
      this.checking = false;
    }
    if (this.up) return waited;
    // The user was back before the app had settled in front, and has it again.
    this.rise();
    return true;
  }

  private release() {
    const { b } = this.v;
    // The button first: a drop that loses its Control is a move instead of a copy. It goes up where the pointer is,
    // which may be in someone else's hand by now.
    if (this.pressed && this.spot) b.mouse('release', this.spot, this.pressed, 1);
    this.pressed = undefined;
    for (const key of [...this.down].reverse()) b.key(key, false);
    this.down.clear();
    this.held.clear();
  }

  finish() {
    if (!this.v.clock.stopped) {
      this.release();
      if (this.up) this.v.b.lower(this.v.pid);
    }
    this.down.clear();
    this.held.clear();
    this.pressed = undefined;
    this.up = false;
    this.fronted = false;
    this.lost = '';
    this.into = undefined;
    this.clicked = undefined;
    this.tabbed = false;
    this.foreign = '';
    this.opened = -Infinity;
    this.v.asked = undefined;
  }

  focused() {
    const e = this.v.b.focused(this.v.target().id);
    // An element asked earlier does not stand in for a PDF form, where the focus may be in any field.
    if ((!e || ['Window', 'Application'].includes(e.role)) && this.v.asked && !this.pdf()) {
      return this.v.b.node(this.v.asked.id);
    }
    return e;
  }

  /** Whether the last look showed a PDF page of Edge in the window. */
  private pdf() {
    return this.v.pressables.some(e => e.flags & NODE.pdf && e.window === this.v.target().id);
  }

  /**
   * A page can lay a box over an element that accessibility would still press, focus or fill. Nothing is sent then.
   * Where the element stands is read again, as the look may have scrolled it.
   */
  reachable(e: Node) {
    const { b } = this.v;
    if (!b.covered) return;
    const over = b.covered(e.id);
    const now = b.node(e.id)?.rect;
    // Numbers read before the look scrolled the page no longer mean the same, also when it then refused.
    if (now && (now.x !== e.rect.x || now.y !== e.rect.y)) this.v.scrolled();
    if (over) throw Error(overlaid);
    if (now) e.rect = now;
  }

  /** A click the program gave in numbers, where something new may lie over what was read there. */
  unseen(p: Point) {
    if (this.v.doubt(p, this.covers(this.at(p).id, p))) throw Error(newCover);
  }

  /** Whether all that was read at a point and still stands there lies under something else. */
  private covers(window: string, p: Point) {
    const { b, pressables } = this.v;
    if (!b.covered) return false;
    let there = false;
    // The inner and later ones first. A field of a few pixels is an editor's, under its own drawing.
    for (const e of pressables.filter(e => e.window === window && inside(e.rect, p)).reverse()) {
      const now = b.node(e.id);
      if (!now || !inside(now.rect, p) || now.rect.w < 8 || now.rect.h < 8) continue;
      if (!b.covered(now.id, p)) return false;
      there = true;
    }
    return there;
  }

  /** The box lying over the field of a PDF form that the last click went to. */
  boxed(p = this.clicked) {
    return p && this.v.scan().nodes.find(n => n.flags & NODE.overlay && inside(n.rect, p));
  }

  ask(e: Node): boolean {
    this.mine();
    // Asking a field of a PDF form leaves a mark of focus on it without giving it the focus.
    if (e.flags & NODE.pdf) return false;
    this.reachable(e);
    // On Linux GTK and Chromium bring their window to the front when asked for focus, and it is given back only
    // once the user has been still for a while. What was looked at before such a wait may have changed since.
    const comes = this.v.b.platform === 'x11' && !this.up;
    if (comes && this.stillness(GIVE_BACK)) return this.ask(e);
    this.v.asked = e;
    const took = this.v.b.focus(e.id);
    // The window comes a moment later: it is given back as soon as it does, before anything typed lands in it.
    if (comes && this.v.clock.until(100, () => this.ours(this.v.b.front()), 2)) this.guard(false);
    return took;
  }

  /** The last look before real input, which goes to whatever is in front. */
  private real() {
    this.guard(true);
    if (!this.up) throw new Halt('user', moved);
  }

  /** The window keys are meant for. One that came up by itself since the last read is not taken for it. */
  private keyed() {
    const w = this.v.target();
    const why = this.v.strayed(w, true);
    if (why) throw new Halt('target', why);
    return w.id;
  }

  /** A press that was refused has not gone down. */
  private send(input: () => void, refused: () => void) {
    try {
      input();
    } catch (error) {
      if (error instanceof Error && error.message.includes(NOT_THE_TARGET)) refused();
      throw error;
    }
  }

  private key(name: string, down: boolean) {
    if (down) {
      this.real();
      this.down.add(name);
    } else this.down.delete(name);
    this.send(() => this.v.b.key(name, down, down ? this.keyWindow : undefined), () => this.down.delete(name));
  }

  private withMods(mods: Mod[], action: () => void) {
    const added = mods.filter(m => !this.down.has(m));
    for (const m of added) this.key(m, true);
    try {
      action();
    } finally {
      // A button still down here was cut off; it goes up while the modifiers are held.
      if (this.pressed && this.spot && !this.v.clock.stopped) {
        this.v.b.mouse('release', this.spot, this.pressed, 1);
        this.pressed = undefined;
      }
      for (const m of added.reverse()) this.key(m, false);
    }
  }

  hold(value: string, down: boolean) {
    const { key, mods } = held(value);
    this.mine();
    // Letting a key go is owed whatever came up in between.
    if (down) this.keyWindow = this.keyed();
    this.rise();
    this.v.input();
    this.clicked = undefined;
    if (key === 'tab') this.tabbed = true;
    // Modifiers held by themselves are each let go on their own, in any order.
    const names = key ? [key] : mods;
    if (down) {
      for (const name of names) this.held.set(name, key ? mods : [name as Mod]);
      for (const m of mods) if (!this.down.has(m)) this.key(m, true);
      if (key) this.key(key, true);
    } else {
      for (const name of names) this.held.delete(name);
      if (key) this.key(key, false);
      for (const m of ['ctrl', 'alt', 'shift', 'meta'] as const) {
        if (this.down.has(m) && ![...this.held.values()].some(l => l.includes(m))) this.key(m, false);
      }
    }
  }

  /**
   * key() of a program. A shortcut acts on what the last action set off, and is dropped when it comes sooner, as a
   * save right after a rotation is.
   */
  command(value: string) {
    const { mods } = chord(value);
    if ((mods.includes('ctrl') || mods.includes('alt')) && !this.v.byText) this.v.settle();
    this.tap(value);
  }

  tap(value: string) {
    this.mine();
    // A key sent before the dialog has applied what was entered acts on what was there before.
    this.v.reacted();
    const { b, clock } = this.v;
    const { key, mods } = chord(value);
    const to = this.keyed();
    this.v.input();
    // Selecting and deleting leave the focus where the click put it; another key may move it.
    if (!(key === 'a' && mods.join() === 'ctrl' || !mods.length && (key === 'delete' || key === 'backspace'))) {
      this.clicked = undefined;
    }
    if (key === 'tab') this.tabbed = true;
    if (key === 'return' || mods.includes('ctrl') || mods.includes('alt')) this.opened = clock.now();
    if (!this.up) {
      if (key === 'a' && mods.length === 1 && mods[0] === 'ctrl') {
        const field = this.focused();
        const text = field && b.text(field.id);
        if (field && text != null && b.selectText(field.id, 0, text.length)) return;
      }
      if (b.postKey(this.v.windows()[0]?.id ?? this.v.target().id, key, mods)) {
        clock.pause(25);
        return;
      }
    }
    this.rise();
    this.keyWindow = to;
    this.withMods(mods, () => {
      this.key(key, true);
      clock.pause(6);
      this.key(key, false);
    });
    clock.pause(mods.length ? 25 : 4);
  }

  type(s: string, paste = false) {
    this.mine();
    this.v.reacted();
    // Before the looks below: one of them would take a dialog that came by itself for read.
    this.keyed();
    const { b, clock } = this.v;
    let field = this.focused();
    const editable = () => field && (field.flags & NODE.pdf ||
      !['Window', 'WebArea', 'Application', 'List', 'Outline', 'Browser'].includes(field.role));
    const start = clock.now();
    // A program that shows no elements at all (xterm, a game) takes keys as they come.
    let blind = false;
    while (!editable() && !blind && clock.now() < start + 1200) {
      clock.pause(10);
      field = this.focused();
      blind = !field && clock.now() >= start + 200 && !b.snapshot(this.v.target().id, 2, 200).nodes.length;
    }
    // The window itself holding the focus says no more about where keys go than no focus at all (the cells of
    // LibreOffice Calc on Windows).
    const bare = field?.role === 'Window';
    if (bare) field = null;
    // Which field of a PDF form has the focus shows only in front, and only once text is in it.
    if (field && field.flags & NODE.pdf) {
      this.rise();
      field = this.focused();
    }
    // A read of a PDF page that ran out of time says nothing about where keys would go.
    if (!field && this.pdf()) {
      throw Error('no field has the focus; click a field or use set() first');
    }
    const form = field && field.flags & NODE.pdf ? this.box(field, s) : undefined;
    let unseen = !!form && form !== field;
    if (form) field = form;
    // Some entries are not shown to accessibility at all (the name box of LibreOffice Calc): once the real pointer
    // and keyboard are in use, nothing reporting the focus does not mean that the keys would go nowhere.
    if (!editable() && !blind && (field || !this.up) && s.length > 2) {
      throw Error('no field has the focus; click a field or use set() first' + (bare ? ', or front() and then click the place and type' : ''));
    }
    let to = this.keyed();
    this.v.input();
    this.v.byText = true;
    this.v.wrote.push(s);
    this.v.typed = true;
    if (field) this.v.filled.push(grow(field.rect, 24));
    if (!this.up && field && !s.includes('\t') && (paste || !s.includes('\n') || field.role === 'TextArea')) {
      const before = b.text(field.id);
      if (b.insertText(field.id, s)) {
        // Taken: from here on it is only read, never entered again.
        if (before == null || before.includes(s) || clock.until(1000, () => b.text(field!.id) !== before, 8)) return;
        throw new Halt('uncertain', 'the field did not show the text it took, so nothing more was done; look before entering it again');
      }
      if (before !== null && ['TextField', 'ComboBox'].includes(field.role) &&
          (!before || before === b.selectedText(field.id)) && b.setValue(field.id, s)) {
        if (clock.until(1000, () => b.text(field!.id) === s, 8)) return;
        if (b.text(field.id) !== before) throw Error('the field does not show what was entered; look before typing again');
        throw new Halt('uncertain', 'the field did not show the text it took, so nothing more was done; look before entering it again');
      }
    }
    // Once a part is in the field, a failure is not "nothing was typed": typing it all again would double that part.
    let sent = false;
    let into: string | undefined = to;
    try {
      for (const part of s.split(/([\t\n])/)) {
        if (part === '\n' || part === '\t') {
          this.tap(part === '\n' ? 'return' : 'tab');
          sent = true;
          // What the Return or Tab of ours brought up takes the rest.
          into = undefined;
        } else if (part) {
          this.mine();
          const to = into ??= this.keyed();
          if (!this.up && b.postText(to, part)) {
            sent = true;
            continue;
          }
          this.rise();
          const chars = Array.from(part);
          // Windows apps that read typed characters late (the Windows 11 Notepad) take the newest one for every
          // waiting key, so there the next character goes only after the field has changed.
          let seen = b.platform === 'windows' && field ? b.text(field.id) : null;
          const size = b.platform === 'windows' ? 1 : 18;
          for (let i = 0; i < chars.length; i += size) {
            this.rise();
            b.typeText(chars.slice(i, i + size).join(''), to);
            sent = true;
            // The box of a PDF form reports the focus once text is in it: the rest goes only then.
            if (unseen) {
              // The viewer can lay a new box over the same field, so it is told by where it lies.
              const there = () => !!((field = this.focused())?.flags! & NODE.overlay) && inside(field!.rect, center(form!.rect));
              if (!clock.until(1000, there, 20)) {
                throw new Halt('uncertain', 'the field did not show the text it took, so nothing more was done; look before entering it again');
              }
              unseen = false;
            }
            const was = seen;
            // A field whose text cannot be followed gets a fixed pause instead.
            if (was !== null && !clock.until(250, () => (seen = b.text(field!.id)) !== was, 1)) seen = null;
            if (was === null) clock.pause(b.platform === 'windows' ? 15 : 3);
          }
        }
      }
    } catch (error) {
      if (!sent) throw error;
      // That the user took over is still said as such.
      if (error instanceof Halt && error.kind === 'user') {
        throw new Halt('user', 'only a part of the text was entered, so look at it and send only the rest. ' + error.message);
      }
      if (error instanceof Halt && error.kind !== 'target') throw error;
      throw new Halt('uncertain', 'only a part of the text was entered, so nothing more was done; look before typing again');
    }
  }

  /**
   * Edge's PDF viewer does not tell which field of its form has the focus until text is in it. Text goes only into
   * the box that reports the focus already, or the one lying where the last click went.
   */
  private box(focus: Node, s: string) {
    // A box reported away from the last click, or one a Tab has left, may be read a moment early.
    const trusted = (n: Node | null) => n && n.flags & NODE.overlay && !this.tabbed &&
      (!this.clicked || inside(n.rect, this.clicked)) ? n : undefined;
    // The report can also come a moment late, as after the window has just been raised.
    let box = trusted(focus);
    if (!box) this.v.clock.until(500, () => !!(box = this.boxed() ?? trusted(this.focused())), 20);
    if (!box) throw Error('no field has the focus; click a field or use set() first');
    // What a Tab or an Enter moves on to is not told.
    if (s.includes('\t') || s.includes('\n') && box.role !== 'TextArea') {
      throw Error('the fields of this PDF form are entered one at a time, without Tab or Enter');
    }
    return box;
  }

  press(e: Node) {
    this.v.turnTo(e);
    this.mine();
    this.reachable(e);
    if (/…$|\.\.\.$/.test(e.name)) this.coming = this.v.clock.now() + 2000;
    this.v.input();
    this.opened = this.v.clock.now();
    const closing = this.closes(center(e.rect), e);
    if (!this.pointerOnly(e) && this.v.b.invoke(e.id)) return this.closed(closing);
    const now = this.v.b.node(e.id);
    if (!now) throw Error(gone);
    this.click(center(now.rect), 1, 'left', [], e, false);
  }

  private mouse(kind: 'move' | 'down' | 'up', p: Point, button: Button = 'left', count = 1) {
    this.real();
    this.spot = p;
    this.v.moved = true;
    if (kind === 'down') this.pressed = button;
    if (kind === 'up') this.pressed = undefined;
    this.send(() => this.v.b.mouse(kind, p, button, count, kind === 'down' ? this.pointerWindow : undefined),
      () => this.pressed = undefined);
  }

  private at(p: Point) {
    const w = this.v.windows().find(w => inside(w.rect, p));
    if (!w) throw Error('that point is not on the display of the window');
    return w;
  }

  /** The window at a point given in numbers, which still has to mean what it meant where it was read. */
  private meant(p: Point) {
    const w = this.at(p);
    const why = this.v.strayed(w);
    if (why) throw Error(why);
    return w;
  }

  click(p: Point, count = 1, button: Button = 'left', mods: Mod[] = [], node?: Node, invoke = true) {
    this.mine();
    // A click that must not look first (at a thing that moves) does not ask what is there.
    const closing = button === 'left' && (invoke || node) ? this.closes(p, node) : undefined;
    this.deliver(p, count, button, mods, node, invoke);
    this.closed(closing);
  }

  /**
   * Chromium on Windows can press what a table cell holds and still answer that the cell took nothing, and the
   * pointer then presses it a second time. GTK answers that it activated a cell of a list and the row is not even
   * selected. A cell gets the pointer alone. This runner is Windows and Linux only.
   */
  private pointerOnly(e: Node) {
    return e.role === 'Cell';
  }

  /** A list also reports a row past its edge where it would stand, and the pointer would press what lies there. */
  private pastList(cell: Node, p: Point) {
    if (cell.list === undefined) return false;
    const list = this.v.b.node(cell.list);
    return !list || !inside(list.rect, p);
  }

  /** A click that waited for the user, with nothing sent yet: where things are is read again. */
  private again(p: Point, count: number, button: Button, mods: Mod[], node: Node | undefined, invoke: boolean): void {
    if (node && !this.v.b.node(node.id)) throw Error(gone);
    this.deliver(p, count, button, mods, node, invoke);
  }

  private deliver(p: Point, count: number, button: Button, mods: Mod[], node: Node | undefined, invoke: boolean): void {
    const { b, clock } = this.v;
    this.mine();
    this.clicked = undefined;
    this.tabbed = false;
    if (node) {
      const was = node.rect;
      this.reachable(node);
      if (node.rect !== was) p = center(node.rect);
    }
    if (node && !this.v.windows().some(w => inside(w.rect, p))) {
      // A button takes a press wherever it has been scrolled to; anything else is brought into view first.
      if (!this.up && invoke && !mods.length && count === 1 && button === 'left' &&
        ['Button', 'CheckBox', 'RadioButton'].includes(node.role)) {
        // It counts as input also when the press itself is all that is done.
        this.v.input();
        if (b.invoke(node.id)) return;
      }
      b.scrollIntoView(node.id);
      clock.pause(120);
      p = center(b.node(node.id)?.rect ?? node.rect);
    }
    let w = node ? this.at(p) : this.meant(p);
    // Something else of the app lies over the element: it can still be pressed by itself, but no pointer goes there.
    let over = !!node?.window && node.window !== w.id;
    // A tooltip of the program's own goes once the pointer is where it is wanted.
    if (over && w.popup && this.up) {
      this.mouse('move', p);
      clock.pause(150);
      w = this.at(p);
      over = node!.window !== w.id;
    }
    this.v.input();
    this.opened = clock.now();
    const plain = invoke && !mods.length && count === 1 && button === 'left';
    const e = !this.up ? node ?? (plain ? b.at(w.id, p) : undefined) : undefined;
    // A field of a PDF form takes the focus only from a real click.
    if (e && e.flags & NODE.pdf && fields.includes(e.role) && this.rise()) return this.again(p, count, button, mods, node, invoke);
    if (!this.up) {
      if (plain) {
        if (node && fields.includes(node.role)) {
          const was = node.rect;
          if (this.ask(node)) return;
          // Asking can wait for the user on Linux: a field that has moved meanwhile is clicked where it now is.
          const now = b.node(node.id)?.rect;
          if (b.platform === 'x11' && now && (now.x !== was.x || now.y !== was.y)) {
            return this.again(p, count, button, mods, node, invoke);
          }
        }
        if (e && !this.pointerOnly(e) && !fields.includes(e.role) && (node && e.flags & NODE.invoke || controls.includes(e.role))) {
          // What lies at a point is first told from where things are, which a box over them does not change.
          if ((node || !b.covered?.(e.id, p)) && b.invoke(e.id)) return;
        }
      }
      // The program may have dropped the element while it was asked.
      if (node && !b.node(node.id)) throw Error(gone);
      if (over) throw Error(covered);
      this.v.moved = true;
      this.spot = p;
      if (b.postClick(w.id, p, button, count, mods)) return;
    }
    if (this.rise()) return this.again(p, count, button, mods, node, invoke);
    // Something lying over the window (a task bar, a window that stays on top) would take a real press. A button can still be pressed by itself.
    if (over || !b.reaches(w.id, p)) {
      const e = node ?? b.at(w.id, p);
      if (invoke && !mods.length && count === 1 && button === 'left' && e && !this.pointerOnly(e) && !fields.includes(e.role) &&
        (node || controls.includes(e.role) && !b.covered?.(e.id, p)) && b.invoke(e.id)) return;
      // What lay there cannot be told afterwards: a notice, a tooltip and a task bar all refuse alike.
      throw Error(b.platform === 'windows' ? `${covered} (on top there: ${b.cover(p)})` : covered);
    }
    if (node && node.flags & NODE.invoke && this.pointerOnly(node) && b.platform !== 'windows' && this.pastList(node, p)) {
      throw Error(unshown);
    }
    this.pointerWindow = w.id;
    this.keyWindow = this.v.target().id;
    this.withMods(mods, () => {
      this.mouse('move', p);
      let sent = 0;
      try {
        for (; sent < count; sent++) {
          this.mouse('down', p, button, sent + 1);
          clock.pause(8);
          this.mouse('up', p, button, sent + 1);
          if (count > 1) clock.pause(12);
        }
      } catch (error) {
        // A stop or the user taking over is still said as such.
        if (!sent || clock.stopped || error instanceof Halt && error.kind !== 'target') throw error;
        throw new Halt('uncertain', `only ${sent} of ${count} clicks were sent, so nothing more was done; look before clicking again`);
      }
    });
    if (button === 'left') this.clicked = p;
  }

  /** The other window may lie over ours now: give the front back, so the next real input raises ours again. */
  private leave(into: WindowInfo) {
    const { b, clock } = this.v;
    this.into = undefined;
    // After a stop the front is not ours to move.
    if (clock.stopped || this.lost) return;
    this.up = false;
    b.lower(b.front().window === into.id ? into.pid : this.v.pid);
  }

  /** A drag starts once the pointer has moved a little; only then is the other window brought forward. */
  private cross(own: string, points: Point[], into: WindowInfo, button: Button) {
    const { b, clock } = this.v;
    const start = points[0];
    for (let i = 1; i <= 4; i++) {
      this.mouse('move', { x: start.x + i * 4, y: start.y }, button);
      clock.pause(8);
    }
    this.into = into;
    const bring = (id: string) => b.platform === 'windows' ? b.lift(id) : b.activate(id);
    let there = false;
    try {
      there = bring(into.id) && b.reaches(into.id, points.at(-1)!);
    } finally {
      if (!there) {
        this.real();
        // Cancel, also when a window does not answer. The other window may be under the pointer already, and an
        // Escape is not always taken: our window and the pointer go back first, so that letting go leaves
        // everything where it was. The modifiers go up before Escape, or Ctrl+Escape would open the Start menu.
        for (const m of [...this.down]) this.key(m, false);
        bring(own);
        clock.pause(150);
        this.mouse('move', start, button);
        clock.pause(50);
        this.key('escape', true);
        this.key('escape', false);
        clock.pause(50);
      }
    }
    if (!there) throw Error('the drop point is not reachable in that window, so the drag was cancelled');
    clock.pause(150);
  }

  move(p: Point, node?: Node) {
    if (node) this.at(p);
    else this.meant(p);
    this.rise();
    this.v.input();
    this.mouse('move', p);
  }

  scroll(dy: number) {
    this.mine();
    this.clicked = undefined;
    const w = this.v.target();
    const p = this.spot && inside(w.rect, this.spot) ? this.spot : center(w.rect);
    this.keyed();
    // The wheel goes to what lies at the point, which may be a list of the window's own.
    const under = this.at(p).id;
    this.v.input();
    // Chromium, on Windows and on X11, reports the places of its elements up to 800 ms after the wheel.
    this.v.stale = this.v.clock.now() + 800;
    if (this.up || !this.v.b.postScroll(w.id, p, 0, dy)) {
      this.rise();
      if (this.v.b.reaches(w.id, p)) {
        this.mouse('move', p);
        this.v.b.wheel(p, 0, dy, under);
      } else if (!this.v.b.postScroll(w.id, p, 0, dy)) throw Error(covered);
    }
    this.v.scrolled();
    // What is read right after is where things were: wait until the picture stands still.
    this.v.settle();
  }

  /** With \`into\`, the points after the first lie in that window, which comes over ours while the button is held. */
  drag(points: Point[], ms: number, button: Button = 'left', mods: Mod[] = [], into?: WindowInfo, nodes: (Node | undefined)[] = []) {
    if (points.length < 2) throw Error('drag needs 2 points');
    this.mine();
    // The front is given back after such a drop, which a key held by keyDown() cannot live through.
    if (into && this.down.size) throw Error('keyUp() first: a drag into another window takes keys as mods');
    const w = nodes[0] ? this.at(points[0]) : this.meant(points[0]);
    if (nodes[0]?.window && nodes[0].window !== w.id) throw Error(covered);
    // A drag may end outside every window, as when an edge is pulled outwards.
    const end = points.at(-1)!;
    if (!into && !nodes[points.length - 1] && this.v.windows().some(w => inside(w.rect, end))) this.meant(end);
    this.v.input();
    this.clicked = undefined;
    const { b, clock } = this.v;
    // Another button or a held modifier is read only from the real pointer.
    if (into || this.up || button !== 'left' || mods.length || !b.postDrag(w.id, points, ms)) {
      this.rise();
      if (!b.reaches(w.id, points[0])) throw Error(covered);
      const steps = points.slice(1).map((p, i) => Math.max(1,
        Math.floor(Math.hypot(p.x - points[i].x, p.y - points[i].y) / 12)));
      const gap = Math.max(1.2, ms / steps.reduce((a, b) => a + b));
      this.pointerWindow = w.id;
      this.keyWindow = this.v.target().id;
      const carry = () => this.withMods(mods, () => {
        this.mouse('move', points[0]);
        clock.pause(8);
        this.mouse('down', points[0], button);
        clock.pause(8);
        if (into) this.cross(w.id, points, into, button);
        for (const [i, n] of steps.entries()) {
          const p = points[i];
          const q = points[i + 1];
          for (let j = 1; j <= n; j++) {
            this.mouse('move', { x: p.x + (q.x - p.x) * j / n, y: p.y + (q.y - p.y) * j / n }, button);
            clock.pause(gap);
          }
          if (n > 1 || i === steps.length - 1) {
            // A corner is held for more than a frame, or a busy program takes the moves together and cuts it.
            clock.pause(18);
            this.mouse('move', q, button);
            clock.pause(18);
          }
        }
        this.mouse('up', points.at(-1)!, button);
        // The other window takes the drop a moment later and reads the keys then: a Control let go at once
        // makes a copy a move.
        if (into) clock.pause(150);
      });
      try {
        carry();
      } finally {
        if (into) this.leave(into);
      }
    }
    const selected = this.picked;
    this.picked = [];
    if (selected.length < 2 || !selected.some(e => inside(e.rect, points[0]))) return;
    const start = clock.now();
    while (true) {
      const { nodes } = this.v.scan();
      const left = selected.filter(e => nodes.some(c => c.role === e.role && c.name === e.name && c.value === e.value));
      if (!left.length || (left.length === selected.length && clock.now() - start >= 700)) break;
      if (clock.now() - start > 1500) throw Error('only a part was dragged; still here: ' + left.map(e => e.name || e.value).join(', '));
      clock.pause(40);
    }
  }
}
