// The terminal helper's main thread forwards shell output to one @xterm/headless 6.0.0 model per terminal.
// Each model uses Unicode 11 like the UI and retains the current screen and last 1,000 lines.
// Parsing on the main thread blocked reads and stalled shell writes, slowing a three-million-line run by 17%.
// Only the model answers device, cursor, mode, settings and color queries. It returns snapshots, titles and Codex status signals to the main thread.
import { parentPort } from 'node:worker_threads';
import { SerializeAddon } from '@xterm/addon-serialize';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { Terminal as Model, type ITerminalAddon } from '@xterm/headless';
import type { ModelInbound, ModelOutbound, Palette, Rgb } from './model-protocol';

if (!parentPort) throw new Error('화면 모형은 터미널 보조 프로세스 안에서만 돈다.');
const port = parentPort;
const send = (message: ModelOutbound) => port.postMessage(message);

/** Bound model history for mobile memory limits. Resyncing a lagging window from a snapshot also limits its scrollback to this size. */
const SCROLLBACK = 1_000;

interface ModelCore {
  /** Finish writes synchronously in arrival order to preserve snapshot and resize ordering. Async write uses a timer. */
  writeSync?: (data: string) => void;
  buffer?: { scrollTop?: number; scrollBottom?: number };
  coreMouseService?: { activeEncoding?: string };
  coreService?: { isCursorHidden?: boolean; decPrivateModes?: { cursorStyle?: 'block' | 'underline' | 'bar'; cursorBlink?: boolean } };
}

interface Entry {
  model: Model; core: ModelCore; serializer: SerializeAddon; palette: Palette; parsed: number;
  /** Append any incomplete control sequence to the snapshot so new viewers can finish parsing it with the next output. */
  tail: string;
}

/** Discard incomplete control sequences beyond this limit, including long OSC payloads. */
const TAIL_MAX = 65_536;

/** Map 8-bit C1 introducers to equivalent ESC forms. Match xterm's support for 8-bit forms such as CSI 0x9B. */
const C1_KIND: Record<number, string> = { 0x9b: '[', 0x9d: ']', 0x90: 'P', 0x9f: '_', 0x9e: '^', 0x98: 'X' };

/** Offset of the last ESC or 8-bit C1 introducer, or -1 if absent. */
function lastIntroducer(data: string): number {
  for (let index = data.length - 1; index >= 0; index--) {
    const code = data.charCodeAt(index);
    if (code === 0x1b || C1_KIND[code] !== undefined) return index;
  }
  return -1;
}

/** Check ECMA-48 completion from the last ESC or 8-bit C1 introducer. This excludes embedded ESC \ terminators. */
function sequenceDone(text: string): boolean {
  const eight = C1_KIND[text.charCodeAt(0)];
  if (!eight && text.length < 2) return false;
  const kind = eight ?? text[1];
  const body = eight ? 1 : 2;
  if (kind === '[') {
    for (let index = body; index < text.length; index++) { const code = text.charCodeAt(index); if (code >= 0x40 && code <= 0x7e) return true; }
    return false;
  }
  // Control strings end in BEL (OSC only) or 8-bit ST (0x9C). ESC \ counts as complete because its ESC is the last introducer.
  if (kind === ']') return text.includes('\x07', body) || text.includes('\x9c', body);
  if (kind === 'P' || kind === '_' || kind === '^' || kind === 'X') return text.includes('\x9c', body);
  if ('()*+-./#% '.includes(kind)) return text.length >= 3;
  return true;
}

/** Incomplete control sequence through this output, or '' if complete. */
function nextTail(previous: string, data: string): string {
  const at = lastIntroducer(data);
  const rest = at >= 0 ? data.slice(at) : previous ? previous + data : '';
  if (!rest || sequenceDone(rest) || rest.length > TAIL_MAX) return '';
  return rest;
}
const models = new Map<string, Entry>();

/** Palette entry among 256 colors. Entries 0–15 use window colors, followed by xterm's standard color cube and grayscale ramp. */
function indexedColor(palette: Palette, index: number): Rgb {
  if (index < 16) return palette.ansi[index];
  if (index < 232) {
    const steps = [0, 95, 135, 175, 215, 255];
    const value = index - 16;
    return [steps[Math.floor(value / 36) % 6], steps[Math.floor(value / 6) % 6], steps[value % 6]];
  }
  const level = 8 + (index - 232) * 10;
  return [level, level, level];
}

/** Match the xterm.js 16-bit reply format (rgb:rrrr/gggg/bbbb). */
const rgbText = (color: Rgb) => `rgb:${color.map(part => { const hex = part.toString(16).padStart(2, '0'); return hex + hex; }).join('/')}`;

function answerColor(id: string, entry: Entry, ident: number, data: string): boolean {
  const parts = data.split(';');
  if (!parts.includes('?')) return false;
  parts.forEach((part, index) => {
    const slot = ident + index;
    if (part !== '?' || slot > 12) return;
    const color = slot === 10 ? entry.palette.foreground : slot === 11 ? entry.palette.background : entry.palette.cursor;
    send({ t: 'reply', id, d: `\x1b]${slot};${rgbText(color)}\x1b\\` });
  });
  return true;
}

function answerIndexed(id: string, entry: Entry, data: string): boolean {
  const parts = data.split(';');
  if (!parts.some((part, index) => index % 2 === 1 && part === '?')) return false;
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const slot = Number(parts[index]);
    if (parts[index + 1] === '?' && Number.isInteger(slot) && slot >= 0 && slot <= 255) send({ t: 'reply', id, d: `\x1b]4;${slot};${rgbText(indexedColor(entry.palette, slot))}\x1b\\` });
  }
  return true;
}

const MOUSE_ENCODING: Record<string, string> = { SGR: '?1006h', SGR_PIXELS: '?1016h', URXVT: '?1015h', UTF8: '?1005h' };
const CURSOR_SHAPE = { block: 1, underline: 3, bar: 5 } as const;

/**
 * Redraw the screen and recent history. Read omitted scroll regions, mouse reporting mode, cursor visibility and shape
 * from model internals. Recheck these private names when upgrading from @xterm/headless 6.0.0.
 */
function snapshotText(entry: Entry): string {
  const { model, core } = entry;
  const text = entry.serializer.serialize();
  const extra: string[] = [];
  const top = core.buffer?.scrollTop, bottom = core.buffer?.scrollBottom;
  if (Number.isInteger(top) && Number.isInteger(bottom) && (top !== 0 || bottom !== model.rows - 1)) {
    const cursor = model.buffer.active;
    extra.push(`\x1b[${top! + 1};${bottom! + 1}r`, `\x1b[${cursor.cursorY - (model.modes.originMode ? top! : 0) + 1};${cursor.cursorX + 1}H`);
  }
  const encoding = MOUSE_ENCODING[core.coreMouseService?.activeEncoding ?? ''];
  if (encoding) extra.push(`\x1b[${encoding}`);
  if (core.coreService?.isCursorHidden) extra.push('\x1b[?25l');
  const shape = core.coreService?.decPrivateModes?.cursorStyle;
  if (shape && CURSOR_SHAPE[shape]) extra.push(`\x1b[${CURSOR_SHAPE[shape] + (core.coreService?.decPrivateModes?.cursorBlink === false ? 1 : 0)} q`);
  return text + extra.join('');
}

function open(message: Extract<ModelInbound, { t: 'open' }>) {
  models.get(message.id)?.model.dispose();
  const model = new Model({ cols: message.cols, rows: message.rows, scrollback: SCROLLBACK, allowProposedApi: true, logLevel: 'off' });
  const serializer = new SerializeAddon();
  model.loadAddon(serializer as unknown as ITerminalAddon);
  model.loadAddon(new Unicode11Addon() as unknown as ITerminalAddon);
  model.unicode.activeVersion = '11';
  const core = (model as unknown as { _core: ModelCore })._core;
  if (typeof core.writeSync !== 'function') send({ t: 'log', text: '화면 모형에 동기 쓰기가 없어(버전 확인 필요). 출력이 모형에 들어가지 않아.' });
  const entry: Entry = { model, core, serializer, palette: message.palette, parsed: 0, tail: '' };
  const id = message.id;
  // Only model replies to device, cursor, mode and settings queries reach the shell. Windows suppress their own replies.
  model.onData(data => send({ t: 'reply', id, d: data }));
  model.onTitleChange(title => send({ t: 'title', id, title: title.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') }));
  for (const ident of [10, 11, 12]) model.parser.registerOscHandler(ident, data => answerColor(id, entry, ident, data));
  model.parser.registerOscHandler(4, data => answerIndexed(id, entry, data));
  // Codex signals turn completion and approval requests via terminal notifications without hooks. Skip progress messages starting with 9; and a digit.
  if (message.codex) {
    model.parser.registerOscHandler(9, data => {
      if (/^\d+;/.test(data)) return false;
      send({ t: 'signal', id, signal: /approv|permission|승인/i.test(data) ? 'asking' : 'done' });
      return true;
    });
  }
  models.set(id, entry);
}

port.on('message', (message: ModelInbound) => {
  if (message.t === 'open') { open(message); return; }
  const entry = models.get(message.id);
  if (message.t === 'data') {
    if (entry) { try { entry.core.writeSync?.(message.d); } catch (error) { send({ t: 'log', text: `화면 모형이 출력을 읽지 못했어 · ${error instanceof Error ? error.message : String(error)}` }); } }
    if (entry) { entry.parsed = message.seq; entry.tail = nextTail(entry.tail, message.d); }
    send({ t: 'parsed', id: message.id, seq: message.seq, n: message.d.length });
  } else if (message.t === 'snapshot') {
    // If a worker restart left no model, return a blank screen. The window draws from the next output onward.
    send({ t: 'snapshot', id: message.id, req: message.req, seq: entry?.parsed ?? 0, cols: entry?.model.cols ?? 80, rows: entry?.model.rows ?? 24,
      d: entry ? snapshotText(entry) + entry.tail : '' });
  } else if (message.t === 'resize') {
    if (entry) { try { entry.model.resize(message.cols, message.rows); } catch { /* Invalid dimensions. */ } }
  } else if (message.t === 'palette') {
    if (entry) entry.palette = message.palette;
  } else if (message.t === 'close') {
    if (entry) { entry.model.dispose(); models.delete(message.id); }
  }
});
