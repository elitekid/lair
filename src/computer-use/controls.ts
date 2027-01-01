import { NODE, type Node, type WindowInfo } from './bridge';
import { modifierList, type Input } from './input';
import type { Targets } from './targets';
import { Halt, num, short, UNSURE } from './time';
import { center, enabled, grow, inside } from './view';

function like(pattern: string, text: string) {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, ch => {
    if (ch === '*') return '.*';
    if (ch === '?') return '.';
    return '\\' + ch;
  });
  return new RegExp('^' + escaped + '$', 'isu').test(text);
}

export class Controls {
  private i: Input;
  private t: Targets;

  constructor(input: Input, targets: Targets) {
    this.i = input;
    this.t = targets;
  }

  click(args: unknown[]) {
    const last = args.at(-1);
    const opts = last && typeof last === 'object' && !Array.isArray(last) && args.length > 1
      ? last as Record<string, unknown> : undefined;
    const mods = modifierList(opts?.mods);
    const { p, node } = this.t.position(args[0], args[1], !opts);
    this.i.v.turnTo(opts ? undefined : node);
    // A button that is not understood would otherwise press the left one.
    if (opts?.button != null && opts.button !== 'left' && opts.button !== 'right') throw Error('click takes button "left" or "right"');
    if (!node && typeof args[0] !== 'string') this.i.unseen(p);
    this.i.click(p, Math.max(1, Math.trunc(num(opts?.count, 1))), opts?.button === 'right' ? 'right' : 'left', mods, node);
  }

  drag(points: unknown, ...rest: unknown[]) {
    if (!Array.isArray(points)) throw Error('drag([[x,y],...], ms?, {button, mods})');
    // An option that is not understood may name another target: dropping here instead would be a wrong drop.
    const given = rest.filter(a => a !== undefined && a !== null);
    const opts = given.find(a => typeof a === 'object' && !Array.isArray(a)) as Record<string, unknown> | undefined;
    const ms = given.find(a => typeof a === 'number');
    // Nothing is dropped from the call either, such as a window title given without `to`.
    if (given.length !== Number(opts !== undefined) + Number(ms !== undefined)) {
      throw Error('drag([[x,y],...], ms?, {button, mods, to}) takes nothing else');
    }
    const unknown = Object.keys(opts ?? {}).filter(key => !['button', 'mods', 'to'].includes(key));
    if (unknown.length) throw Error(`drag has no option ${unknown.join(', ')}; it takes button, mods and to`);
    const mods = modifierList(opts?.mods);
    if (opts?.button != null && opts.button !== 'left' && opts.button !== 'right') throw Error('drag takes button "left" or "right"');
    let into: WindowInfo | undefined;
    if (opts && 'to' in opts && typeof opts.to !== 'string') throw Error('to takes a window title');
    if (typeof opts?.to === 'string') {
      const source = this.i.v.target().id;
      const { open, found } = this.i.v.titled(opts.to);
      const others = found.filter(w => w.id !== source);
      into = others[0];
      if (!into) {
        const own = open.filter(w => w.pid === this.i.v.pid && w.id !== source).map(w => `"${w.title}"`);
        const apps = [...new Set(open.filter(w => w.pid !== this.i.v.pid).map(w => w.app))];
        throw Error(`no other window "${opts.to}"; other windows of this app: ${own.join(', ') || 'none'}; other apps: ${apps.join(', ') || 'none'}`);
      }
      if (into.minimized) throw Error(`"${into.title}" is minimized, so nothing can be dropped into it`);
      if (!points.slice(1).every(p => Array.isArray(p))) throw Error('with to, give the points after the first as [x,y] in that window');
      if (others.length > 1) this.i.v.log.push(`to: "${opts.to}" took "${into.title}"`);
    }
    const places = points.map((p, i) => this.t.position(p, undefined, false, i ? into?.rect : undefined));
    const path = places.map(place => place.p);
    const rect = into?.rect;
    // A point beyond that window would drop into whatever lies there.
    if (rect && path.slice(1).some(p => !inside(rect, p))) throw Error(`that point is outside "${into!.title}" (${rect.w}x${rect.h})`);
    this.i.drag(path, num(ms, 0), opts?.button === 'right' ? 'right' : 'left', mods, into, places.map(place => place.node));
  }

  focus(e: Node) {
    if (!this.i.ask(e)) this.i.click(center(e.rect), 1, 'left', [], e, false);
  }

  set(target: unknown, value: unknown) {
    const { v } = this.i, before = v.scrolls;
    // The looks taken while a value is put in are not the program's: numbers read before a scroll stay stale.
    try {
      this.enter(target, value);
    } finally {
      if (v.scrolls !== before) v.scrolled();
    }
  }

  private enter(target: unknown, value: unknown) {
    const { b, clock, j } = this.i.v;
    let e = this.t.element(target, false, true);
    if (typeof target === 'string' && ['Button', 'Link', 'Image', 'StaticText', 'Heading'].includes(e.role)) {
      for (const kind of ['input:', 'select:', 'checkbox:', 'slider:']) {
        const { nodes, found } = this.t.matches(kind + target);
        const input = found.map(f => nodes[f.index]).find(enabled);
        if (input) {
          e = input;
          break;
        }
      }
    }
    // A group of radio buttons goes by the words over it: the option is the button beside them.
    if (typeof target === 'string' && typeof value === 'string' && ['Group', 'StaticText', 'Heading', 'List', 'Unknown'].includes(e.role)
      && this.t.matches('radio:' + value).found.length) {
      e = this.t.element(this.t.near('radio:' + value, target));
      value = true;
    }
    // Pressing a menu item to type into it would choose it, and what is then typed has nowhere to go.
    if (e.role === 'MenuItem' && !(e.flags & NODE.settable)) {
      throw Error('a menu item takes no value; click it, or set() the control it belongs to');
    }
    this.i.mine();
    this.i.reachable(e);
    this.i.v.filled.push(grow(e.rect, 24));
    // Chromium on Windows shows a date or time field as a group of its parts, or in newer versions as a text field
    // that holds them; set as text there, it takes the digits of "2027-01-05" one part after another.
    const when = ['DateField', 'Group', 'TextField'].includes(e.role)
      && /^(?:(\d{4})-(\d\d?)(?:-(\d\d?))?)?(?:[T ]?(\d\d?):(\d\d))?$/.exec(String(value));
    if (when && when[0] && this.date(e, when)) return;
    if (['CheckBox', 'RadioButton', 'Switch'].includes(e.role)) {
      const want = typeof value === 'boolean' ? value : String(value) !== '0';
      const matches = () => {
        const current = b.node(e.id) ?? this.redrawn(e);
        return !!current && (current.value === '1' || !!(current.flags & NODE.checked)) === want;
      };
      if (!matches()) {
        this.i.press(e);
        if (!clock.until(800, matches, 15)) throw Error('it did not change');
      }
    } else if (['PopUpButton', 'MenuButton'].includes(e.role)) {
      // A page can build its own list: the options are then rows that were not there before the press.
      const before = new Set(this.i.v.scan().nodes.map(n => n.key));
      // A Windows drop-down list does not open for a click sent behind, and Escape with no list open closes the
      // dialog it is in: on Windows the list is closed through accessibility where it can be.
      const windows = b.platform === 'windows';
      const close = () => { if (!windows || !b.expand(e.id, false)) this.i.tap('esc'); };
      this.i.press(e);
      const want = j.norm(String(value));
      let items: Node[] = [];
      const options = () => {
        const { nodes } = this.i.v.scan();
        const rows = nodes.filter(n => n.role === 'MenuItem' || n.role === 'Row' && !before.has(n.key));
        // Other drop-downs can list theirs all along, so where this one holds any, those are meant.
        const byId = new Map(nodes.map(n => [n.id, n]));
        const own = rows.filter(n => {
          for (let p = byId.get(n.parent); p; p = byId.get(p.parent)) if (p.key === e.key) return true;
          return false;
        });
        return own.length ? own : rows;
      };
      if (!clock.until(2000, () => {
        items = options();
        return items.some(item => j.norm(item.name) === want);
      }, 20)) {
        close();
        throw Error(`no option ${value}; has: ` + items.map(n => n.name).filter(Boolean).slice(0, 40).join(', ') +
          (windows && !this.i.up ? '. A list that does not stay open behind needs front() first' : ''));
      }
      const item = items.find(n => j.norm(n.name) === want)!;
      if (!enabled(item)) throw Error('the option ' + value + ' cannot be chosen');
      this.i.press(item);
      // Closed menus stay in some trees without a size.
      const open = () => options().some(n => n.key === item.key && n.rect.w > 0 && !(n.flags & NODE.offscreen));
      const stayed = !clock.until(900, () => !open(), 8);
      // A list left open would take the next click, and another option with it.
      if (stayed) close();
      if (e.role === 'PopUpButton' && e.value && !/…$|\.\.\.$/.test(item.name)) {
        const others = items.map(n => j.norm(n.name)).filter(name => name !== want);
        let now = e.value;
        // It must show the option, in the list's words or its own, and never another option. A control that is
        // gone, because the choice changed the page, cannot be read.
        if (!clock.until(800, () => {
          const node = b.node(e.id);
          if (!node) return true;
          now = node.value;
          const shown = j.norm(now);
          return shown === want || !stayed && now !== e.value && !others.includes(shown);
        }, 15)) throw Error('the option was not taken; it shows ' + now);
      } else if (stayed) {
        throw Error('the list stayed open; look at the window before going on');
      }
    } else if (['Slider', 'ScrollBar', 'ValueIndicator', 'Incrementor'].includes(e.role)) {
      this.i.v.input();
      if (!b.setRange(e.id, Number(value))) throw Error('cannot set ' + e.role);
    } else {
      this.fill(e, String(value));
    }
  }

  /**
   * A page can draw itself again after a change and leave the pressed element behind. This is the one in its place:
   * the only one of its kind with that label, or else the one that stands where it stood.
   */
  redrawn(e: Node) {
    const same = this.i.v.scan().nodes.filter(n => n.role === e.role && n.name === e.name);
    return e.name && same.length === 1 ? same[0] : same.find(n => inside(e.rect, center(n.rect)));
  }

  /**
   * A date or time field made of segments takes digits one segment at a time, in an order that follows the user's
   * region, so each segment is told by the largest number it holds. False when the field has no such segments.
   */
  date(e: Node, [, year, month, day, hour, minute]: RegExpExecArray) {
    const { b, clock } = this.i.v;
    const { nodes } = this.i.v.scan();
    const within = (node: Node) => {
      for (let p = nodes.find(n => n.id === node.parent); p; p = nodes.find(n => n.id === p!.parent)) {
        if (p.key === e.key) return true;
      }
      return false;
    };
    const segments = nodes.flatMap(n => {
      const range = n.role === 'Incrementor' && within(n) ? b.range(n.id) : null;
      return range ? [{ node: n, max: range.max }] : [];
    });
    if (!segments.length) return false;
    // A year and month alone are for a month field: on a date field they would leave the day as it was.
    const dayLeft = year && !day && segments.some(s => s.max >= 28 && s.max <= 31);
    let monthSet = !year;
    let minuteSet = false;
    const hours = hour === undefined ? undefined : Number(hour);
    const entries: [Node, string][] = [];
    let half: Node | undefined;
    for (const { node, max } of segments) {
      if (max >= 1000) {
        if (year) entries.push([node, year]);
      } else if (max >= 28 && max <= 31) {
        if (day) entries.push([node, day.padStart(2, '0')]);
      } else if (max === 59) {
        // A second segment with this maximum holds the seconds.
        if (minute !== undefined && !minuteSet) entries.push([node, minute]);
        minuteSet = true;
      } else if (!monthSet && max === 12) {
        entries.push([node, month!.padStart(2, '0')]);
        monthSet = true;
      } else if (max >= 11 && max <= 24) {
        if (hours !== undefined) entries.push([node, String(max <= 12 ? (hours + 11) % 12 + 1 : hours).padStart(2, '0')]);
      } else half = node;
    }
    if (dayLeft) throw Error('this date field also takes a day; give it as year-month-day');
    if (entries.length !== [year, month, day, hour, minute].filter(x => x !== undefined).length) {
      throw Error('this date field does not have the parts of ' + [year, month, day].filter(Boolean).join('-') + '; click it and use its picker');
    }
    // A page can move the parts once one is filled in, as when it starts to say that there are unsaved changes.
    const press = (node: Node) => this.i.click(center(b.node(node.id)?.rect ?? node.rect), 1, 'left', [], node, false);
    for (const [node, text] of entries) {
      press(node);
      this.i.type(text);
      clock.until(300, () => b.range(node.id)?.value === Number(text), 10);
    }
    if (half && hours !== undefined) {
      press(half);
      this.i.tap(hours < 12 ? 'a' : 'p');
    }
    const wrong = () => entries.filter(([node, text]) => b.range(node.id)?.value !== Number(text));
    if (!clock.until(600, () => !wrong().length, 15)) {
      throw Error('the date was not taken; it shows ' + entries.map(([node]) => b.range(node.id)?.value).join(' '));
    }
    return true;
  }

  fill(e: Node, text: string) {
    const { b, clock } = this.i.v;
    this.i.v.wrote.push(text);
    this.i.v.entered.add(e.key);
    this.i.v.typed = true;
    // A field of a PDF form takes neither the focus nor text through accessibility: it is clicked and typed into.
    if (e.flags & NODE.pdf) return this.form(e, text);
    const held = b.focused(this.i.v.target().id);
    this.i.ask(e);
    this.i.v.input();
    const read = () => b.text(e.id) ?? b.node(e.id)?.value;
    const before = read();
    // A value the field took is typed over only when nothing of it has arrived.
    if (b.setValue(e.id, text) && (clock.until(500, () => read() === text, 10) || read() !== before)) return;
    if (this.i.focused()?.key !== e.key) {
      const now = b.node(e.id);
      if (!now) throw Error('the field is gone; look at the window');
      this.i.click(center(now.rect), 1, 'left', [], e, false);
      clock.pause(30);
    }
    // Selecting all and typing into whatever else kept the focus would change or delete that. Focus that moved did
    // so for the field: a label hands it on to what it labels.
    const at = b.focused(this.i.v.target().id);
    if (at && at.key !== e.key && at.key === held?.key && !['Window', 'Application'].includes(at.role) &&
        !inside(b.node(e.id)?.rect ?? e.rect, center(at.rect))) {
      throw Error('the field did not take the focus, so nothing was typed; click it or look at the window');
    }
    // Keys sent for a field that is gone, with nothing reporting the focus, would land anywhere.
    if (read() == null && !this.i.focused()) throw Error('the field is gone; look at the window');
    this.i.tap('cmd+a');
    if (!text) this.i.tap('delete');
    else {
      const doubted = Atomics.load(clock.flags, UNSURE);
      try {
        this.i.type(text);
      } catch (error) {
        // A program busy for a moment takes a paste late; the field itself then tells that it arrived. A field
        // that already held the text tells nothing.
        if (!(error instanceof Halt && error.kind === 'uncertain') || before === text || !clock.until(3000, () => read() === text, 30)) throw error;
        Atomics.store(clock.flags, UNSURE, doubted);
      }
    }
    if (!clock.until(600, () => read() === text, 10) && text && read() === '' && !clock.until(2400, () => !!read(), 30)) {
      throw Error('the field stayed empty');
    }
  }

  private form(e: Node, value: string) {
    const { clock } = this.i.v;
    const text = value.replace(/\r\n?/g, '\n');
    const old = new Set(this.i.v.scan().nodes.filter(n => n.flags & NODE.overlay).map(n => n.key));
    this.i.click(center(e.rect), 1, 'left', [], e, false);
    let box: Node | undefined;
    if (!clock.until(500, () => !!(box = this.i.boxed()), 20)) {
      throw Error('the field did not take the focus, so nothing was typed; click it or look at the window');
    }
    // A box that was there before the click can be one left behind, with the focus in another field. There one
    // character goes first, which tells, before anything is selected and typed over.
    if (old.has(box!.key) && this.i.focused()?.key !== box!.key) this.i.type(/\S/u.exec(text)?.[0] ?? '0');
    this.i.tap('cmd+a');
    if (!text) this.i.tap('delete');
    else this.i.type(text);
    // The viewer keeps the text in its box until the focus leaves the field. A Return typed into it forgets
    // the click, so the box is looked for where it was.
    const at = center(box!.rect);
    if (!clock.until(600, () => this.i.boxed(at)?.value.replace(/\r\n?/g, '\n') === text, 20)) {
      throw Error('the field does not show what was entered; look before typing again');
    }
    // It puts the text into the form only then: until it does, the field reads empty and a save leaves it out.
    this.i.tap('tab');
  }

  menu(parts: string[]) {
    const { j, b, clock } = this.i.v;
    let parent: Node | undefined;
    for (const [index, part] of parts.entries()) {
      let list: Node[] = [];
      // Until the parent has been opened, only what it lists is its own: another menu has the same names.
      let open = !parent;
      const lookup = () => {
        const { nodes } = this.i.v.scan();
        // Ids are new in every snapshot; the key tells the parent of an earlier one again.
        const root = nodes.find(e => (parent ? e.key === parent.key : e.role === 'MenuBar'));
        const children = nodes.filter(e => root && e.parent === root.id);
        const item = (e: Node) => ['MenuItem', 'Menu', 'Button'].includes(e.role);
        const named = (e: Node) => j.norm(e.name) === j.norm(part);
        // Some trees put the items in a menu between the parent and them. A submenu has a name of its own.
        const holders = children.filter(e => e.role === 'Menu' &&
          (children.length === 1 || !e.name || j.norm(e.name) === j.norm(parent?.name ?? '')));
        // What such a menu holds comes first: it can carry the parent's name itself.
        list = [...nodes.filter(e => parent && item(e) && holders.some(m => e.parent === m.id)), ...children.filter(item)];
        // Items in a popup window, or deeper than that, are found by name once the parent is open.
        if (open && (!list.length || parent && !list.some(named))) {
          // Not the menu bar or the parent, which carry names of their own, and by name only what is on screen:
          // a closed menu can list an item of that name too.
          const bar = parent && nodes.find(e => e.role === 'MenuBar');
          const others = nodes.filter(e => (e.role === 'MenuItem' || e.role === 'Menu') &&
            e.key !== parent?.key && !(bar && e.parent === bar.id));
          const shown = others.filter(e => e.rect.w > 0 && e.rect.h > 0);
          if (shown.some(named)) list = shown;
          else if (!list.length) list = others;
        }
        return list.find(named);
      };
      let current = lookup();
      const hidden = () => !current || current.rect.w <= 0 || current.rect.h <= 0;
      // Some trees list the items of closed menus. A program brings them up to date when the menu opens,
      // and pressing one in a menu that stayed closed can leave the program in front without a focused field.
      if (parent && hidden() && (!current || !enabled(current) || b.front().pid === this.i.v.target().pid)) {
        this.i.mine();
        this.i.reachable(parent);
        open = true;
        if (!b.expand(parent.id, true)) this.i.press(parent);
        clock.until(1500, () => {
          current = lookup();
          return !hidden();
        }, 20);
      }
      if (!current) throw Error(`no menu ${part}; has: ` + list.map(e => e.name).filter(Boolean).join(', '));
      if (!enabled(current)) throw Error('that menu item cannot be used now');
      parent = current;
      if (index === parts.length - 1) this.i.press(current);
    }
    clock.pause(60);
  }

  selectText(text: string, passage?: string) {
    const { b, clock, log } = this.i.v;
    const eligible = (e: Node) => e.role === 'TextArea' || e.role === 'TextField';
    let e = this.i.focused();
    if (e && !eligible(e)) e = null;
    if (!e || !b.text(e.id)?.includes(text)) {
      const matches = this.i.v.scan().nodes.filter(n => eligible(n) && b.text(n.id)?.includes(text));
      if (matches.length > 1) log.push(`${matches.length} texts contain "${text}"; took the first`);
      e = matches[0] ?? e;
    }
    const value = e && b.text(e.id);
    if (!e || value == null) throw Error('no text to select in; click into the text first');
    if (!text || !value.includes(text)) throw Error(`the text does not contain "${text}"`);
    const start = passage === undefined ? 0 : value.indexOf(passage);
    if (start < 0 || passage === '') throw Error('the text does not contain that passage');
    const scope = passage ?? value;
    const pos = scope.indexOf(text);
    if (pos < 0) throw Error(`that passage does not contain "${text}"`);
    const at = start + pos;
    const count = scope.split(text, 51).length - 1;
    if (count > 1) {
      const around = short(value.slice(Math.max(0, at - 25), at + text.length + 25), 90);
      log.push(`"${text}" is there ${count} times; took the one in "${around}"; for another give a longer passage around it`);
    }
    this.i.ask(e);
    b.selectText(e.id, at, text.length);
    if (!clock.until(400, () => b.selectedText(e.id) === text, 15)) {
      throw Error('this app does not let its text be selected this way');
    }
  }

  select(value: unknown) {
    const { b, clock, j } = this.i.v;
    const given: unknown[] = Array.isArray(value) ? value : [value];
    const fixed = given.filter(v => typeof v !== 'string').map(v => this.t.element(v));
    const want = given.filter((v): v is string => typeof v === 'string');
    const got = new Map<string, Node>();
    let missing: string[] = [];
    if (!clock.until(1500, () => {
      got.clear();
      for (const e of fixed) got.set(e.name || e.value, e);
      const { nodes } = this.i.v.scan();
      for (const p of want) {
        const candidates: number[] = [];
        for (const [index, e] of nodes.entries()) {
          if (!['Image', 'Cell', 'Row', 'TextField', 'StaticText', 'Link'].includes(e.role)) continue;
          const name = [e.name, e.value].find(t => t && like(p, t));
          if (!name) continue;
          if (!got.has(name)) got.set(name, e);
          candidates.push(index);
        }
        if (!/[*?]/.test(p) && candidates.length) {
          const found = candidates.map(index => ({ index, echo: false }));
          const best = j.best(nodes, this.t.rivals(p, nodes, found));
          const name = [...got.keys()].find(t => like(p, t));
          if (name && best >= 0) got.set(name, this.t.only(p, { nodes, found }, nodes[best]));
        }
      }
      missing = want.filter(p => ![...got.keys()].some(t => like(p, t)));
      return !missing.length;
    }, 30)) throw Error('nothing here matches ' + missing.join(', '));
    const selected = [...got.values()];
    const off = () => {
      const { nodes } = this.i.v.scan();
      const byId = new Map(nodes.map(e => [e.id, e]));
      return [...got].filter(([, item]) => {
        let e = nodes.find(c => c.key === item.key);
        for (let n = 0; e && n < 4; n++) {
          if (e.flags & NODE.selected) return false;
          e = byId.get(e.parent);
        }
        return true;
      }).map(([name]) => name);
    };
    this.i.mine();
    this.i.reachable(selected[0]);
    this.i.v.input();
    const accepted = b.select(selected.map(e => e.id));
    if (!accepted || !clock.until(300, () => !off().length, 15)) {
      for (const [index, node] of selected.entries()) {
        let point = center(node.rect);
        if (!inside(this.i.v.target().rect, point)) {
          b.scrollIntoView(node.id);
          clock.pause(120);
          point = center(b.node(node.id)?.rect ?? node.rect);
          if (!inside(this.i.v.target().rect, point)) throw Error(`${node.name || node.value} is outside the window; scroll first`);
        }
        this.i.click(point, 1, 'left', index ? ['ctrl'] : [], node, false);
        clock.pause(15);
      }
    }
    let left: string[] = [];
    // Many apps never tell what is selected. One that shows something else of the same list selected does tell,
    // and then what was asked for is not what a key would act on.
    const tells = () => {
      const { nodes } = this.i.v.scan();
      const byId = new Map(nodes.map(n => [n.id, n]));
      const list = (n: Node | undefined) => {
        for (let p = n && byId.get(n.parent), up = 0; p && up < 4; p = byId.get(p.parent), up++) {
          if (['List', 'Table', 'Outline'].includes(p.role)) return p.key;
        }
      };
      const lists = new Set(selected.map(item => list(nodes.find(n => n.key === item.key))));
      return nodes.some(n => n.flags & NODE.selected && lists.has(list(n)) && list(n) !== undefined);
    };
    if (!clock.until(300, () => {
      left = off();
      return !left.length;
    }, 15) && (left.length < got.size || tells())) throw Error('not selected: ' + left.join(', '));
    this.i.picked = selected;
    return [...got.keys()];
  }
}
