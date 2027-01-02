import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { NODE, type Node } from './bridge';
import type { Controls } from './controls';
import type { Input } from './input';
import { enabled } from './view';

function expand(path: string) {
  return path.replace(/^~(?=$|[/\\])/, () => homedir());
}

function chooser(nodes: Node[], windows: boolean) {
  const fields = nodes.filter(n => ['TextField', 'ComboBox'].includes(n.role));
  const buttons = nodes.filter(n => n.role === 'Button');
  if (windows) {
    const combo = nodes.find(n => ['FileNameControlHost', '1148'].includes(n.autoId));
    const field = fields.find(n => combo && n.parent === combo.id) ??
      fields.find(n => ['1001', 'FileNameControlHost', '1148'].includes(n.autoId));
    const ok = buttons.find(n => n.autoId === '1');
    if (combo || field) return { field, ok };
    return null;
  }
  const entry = fields.find(n => /^(?:GtkFileChooserEntry|location_entry|name_entry|filename_entry)$/.test(n.autoId));
  const list = nodes.some(n => ['Table', 'Outline', 'List'].includes(n.role));
  const chooser = nodes.some(n => /^(?:GtkFileChooser(?:Widget|Dialog)|file_chooser|file_list)$/.test(n.autoId));
  const ok = buttons.find(n => /^(?:accept_button|action_button|gtk-accept|-3|-5)$/.test(n.autoId));
  if (!entry && !chooser && !(list && buttons.length >= 2)) return null;
  const field = entry ?? fields.find(n => n.flags & NODE.focused) ?? (fields.length === 1 ? fields[0] : undefined);
  return { field, ok };
}

export class Documents {
  /** The window newDocument() made and nothing has saved yet: there is no file a plain save could overwrite. */
  private blank?: string;
  private i: Input;
  private controls: Controls;

  constructor(input: Input, controls: Controls) {
    this.i = input;
    this.controls = controls;
  }

  /** A program by its name, or else one window by its title. */
  app(name: string) {
    const { v } = this.i;
    const pid = v.b.running(name);
    const { open, found } = v.titled(name);
    const titles = (list: typeof open) => list.slice(0, 12).map(w => `${w.app} "${w.title}"`).join(', ');
    let others: typeof open;
    if (pid) {
      this.i.turn(pid);
      v.chosen = undefined;
      this.named(name);
      const taken = v.window();
      others = taken ? open.filter(w => w.app === taken.app && w.id !== taken.id) : [];
    } else {
      const [window, ...rest] = found;
      // Titles of other programs can name what is none of this task's business: their names are enough to ask again.
      if (!window) throw Error(`not running; open apps: ${[...new Set(open.map(w => w.app))].slice(0, 12).join(', ') || 'none'}`);
      this.i.turn(window.pid);
      v.chosen = { id: window.id, old: new Set(v.b.windows(window.pid).map(w => w.id)) };
      v.handOn(window.id);
      others = rest;
    }
    const title = v.window()?.title;
    if (others.length) v.log.push(`app("${name}") took "${title}"; app(title) takes another: ${titles(others)}`);
  }

  /** One process can show several programs, as LibreOffice does: the window whose title ends with the name is the one meant. */
  private named(name: string) {
    const { v } = this.i;
    const want = name.toLowerCase();
    const has = (title: string) => title.toLowerCase().endsWith(want);
    const front = v.window();
    if (!front || has(front.title)) return;
    const windows = v.b.windows(v.pid);
    const window = windows.find(w => !w.popup && has(w.title));
    if (!window) return;
    v.chosen = { id: window.id, old: new Set(windows.map(w => w.id)) };
    v.handOn(window.id);
  }

  open(name: string, file?: string) {
    const { b, clock } = this.i.v;
    const path = file === undefined ? null : expand(file);
    if (path !== null && !existsSync(path)) throw Error('there is no ' + file);
    const running = !!b.running(name);
    const pid = b.open(name, path);
    if (!pid) throw Error('no app ' + name);
    this.i.turn(pid);
    this.i.v.chosen = undefined;
    // With a file, the window is the one the file comes up in.
    if (running && path === null) this.named(name);
    this.i.v.launched = !running;
    const want = path && basename(path, extname(path));
    let submitted = false;
    let looked = clock.now();
    const ready = clock.until(12000, () => {
      const w = this.i.v.window();
      if (!w) {
        // A launcher may hand the work to another process; find the app by its name again.
        if (clock.now() - looked > 500) {
          looked = clock.now();
          const found = b.running(name);
          if (found) this.i.turn(found);
        }
        return false;
      }
      if (w.minimized) b.restore(w.id);
      if (path && !submitted && w.dialog && this.panel()) {
        this.submit(path, false);
        submitted = true;
        return false;
      }
      return !want || w.title.includes(want);
    }, 15);
    if (!ready && !this.i.v.window()) throw Error('open timed out');
  }

  newDocument(name: string) {
    this.open(name);
    const { clock } = this.i.v;
    const old = this.i.v.windows();
    const tabs = () => this.i.v.scan().nodes.filter(n => n.role === 'Tab' && (n.flags & NODE.selected));
    const previous = tabs().map(n => n.key);
    this.i.tap('cmd+n');
    // A chooser is confirmed once: a second Return would act on whatever came after it.
    const confirmed = new Set<string>();
    if (!clock.until(8000, () => {
      const w = this.i.v.window();
      if (!w) return false;
      if (w.dialog) {
        if (this.panel() || old.some(item => item.id === w.id)) return false;
        const { nodes } = this.i.v.scan();
        const choices = nodes.some(n => ['Cell', 'Row', 'Image'].includes(n.role) && (n.flags & NODE.selected));
        if (choices && !confirmed.has(w.id)) {
          confirmed.add(w.id);
          this.i.tap('return');
        }
        return false;
      }
      if (!w.title) return false;
      return !old.some(item => item.id === w.id) || tabs().some(n => !previous.includes(n.key));
    })) throw Error('no new document window');
    this.blank = this.i.v.window()?.id;
    clock.pause(60);
  }

  private panel() {
    const v = this.i.v;
    const window = v.window();
    if (!window) return null;
    const { nodes } = v.scan();
    if (!window.dialog && !nodes.some(n => ['Dialog', 'Sheet'].includes(n.role))) return null;
    return chooser(nodes, v.b.platform === 'windows');
  }

  save(path: string) {
    const { clock } = this.i.v;
    if (!clock.until(Math.max(0, this.i.coming - clock.now()), () => !!this.panel())) {
      // Save As leaves the file a document has as it is. A plain save writes it, so only a new document takes one.
      this.i.tap('cmd+shift+s');
      // A panel that is slow to come must not get a second save key.
      if (!clock.until(3000, () => !!this.panel()) && this.blank && this.i.v.window()?.id === this.blank) {
        this.i.tap('cmd+s');
      }
    }
    if (!clock.until(8000, () => !!this.panel())) {
      throw Error('no save panel and nothing was saved; choose Save As in the menu, then save(path)');
    }
    this.submit(expand(path), true);
    this.blank = undefined;
  }

  private submit(path: string, saving: boolean) {
    const { clock, b } = this.i.v;
    const windows = b.platform === 'windows';
    const initial = this.i.v.target();
    if (!windows && !this.panel()?.field) this.i.tap('ctrl+l');
    if (!clock.until(2500, () => !!this.panel()?.field)) throw Error('no name field');
    const field = this.panel()?.field;
    if (!field) throw Error('no name field');
    const dir = dirname(path);
    const name = basename(path);
    // The files that could be taken for the saved one, as they are before anything is confirmed.
    // The folder can hold very many files: it is listed again only when it changed, or now and then for the
    // file systems whose folder time is coarse.
    let names: string[] = [];
    let listed = -1;
    let when = -Infinity;
    const files = (): Map<string, number> => {
      try {
        const changed = statSync(dir).mtimeMs;
        if (changed !== listed || clock.now() - when > 250) {
          names = readdirSync(dir).filter(file => file === name || file.startsWith(name + '.'));
          listed = changed;
          when = clock.now();
        }
        return new Map(names.map(file => [file, statSync(join(dir, file)).mtimeMs]));
      } catch {
        return new Map();
      }
    };
    const had = saving && path !== name ? files() : new Map<string, number>();
    this.controls.fill(field, path);
    const entered = () => (b.text(field.id) ?? b.node(field.id)?.value ?? '').startsWith(path);
    if (!clock.until(1500, entered)) throw Error('name not entered');
    if (windows && !clock.until(1500, () => !!this.panel()?.ok)) throw Error('no save button');
    const ok = this.panel()?.ok;
    if (ok) {
      if (!clock.until(1500, () => {
        const button = b.node(ok.id);
        return !!button && enabled(button);
      })) throw Error('save button disabled');
      this.i.press(ok);
    } else {
      if (this.i.focused()?.key !== field.key) throw Error('no save button');
      this.i.tap('return');
    }
    if (!clock.until(3000, () => {
      const w = this.i.v.window();
      return w?.id !== initial.id ? !w?.dialog : !this.panel();
    })) {
      throw Error(saving ? 'save panel stayed open (maybe asking to replace a file)' : 'open panel stayed open');
    }
    if (!saving || path === name) return;
    // A file that was there counts only when it has changed.
    if (!clock.until(3000, () => [...files()].some(([file, at]) => had.get(file) !== at))) {
      throw Error(`the panel closed but there is no new ${name} in ${dir}`);
    }
  }
}
