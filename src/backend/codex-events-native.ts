import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { wire, WireError } from '../shared/i18n/wire';

/** Opaque connection state owned by the native module. */
type State = object;
interface CodexEvents {
  start(prefix: string, thread: string): State;
  begin(state: State, prefix: string, thread: string): void;
  finish(state: State): void;
  setThread(state: State, id: string): void;
  setTurn(state: State, id: string): void;
  takeDiff(state: State): Uint8Array;
  takeLine(state: State, out: Uint8Array): void;
  markAsync(state: State, id: string, out: Float64Array): string;
  feed(state: State, bytes: Uint8Array, end: boolean, out: Float64Array): string;
}
const EXPORTS: (keyof CodexEvents)[] = ['start', 'begin', 'finish', 'setThread', 'setTurn', 'takeDiff', 'takeLine', 'markAsync', 'feed'];

let loaded: CodexEvents | undefined;
/** Native Codex event module (native/codex-events). Throw if missing or incompatible. No TypeScript fallback. */
export function codexEvents(): CodexEvents {
  if (loaded) return loaded;
  const file = join(__dirname, '../documents/native', `codex-events-${process.platform}-${process.arch}.node`);
  const api: CodexEvents = require(file);
  if (EXPORTS.some(name => typeof api[name] !== 'function')) throw new Error(`Invalid codex-events module ${file}`);
  return loaded = api;
}

/** Fields of one item event. The same object is reused for every fragment of a record, so handlers must not keep it. */
export type CodexDelta = {
  itemId: string; delta: string; summaryIndex: number; threadId?: string; turnId?: string; startedAtMs?: number; completedAtMs?: number;
};
export interface CodexMessage { id: string; phase?: string; text: string; startedAtMs?: number; completedAtMs?: number }
export interface CodexEventHandlers {
  /** The connection stopped reading. Remaining records are dropped. */
  retired(): boolean;
  /** A line this module does not interpret. large marks lines allowed above the normal limit for image or tool results. */
  line(text: string, large: boolean, cuts?: CodexCuts): void;
  /** An oversized supplemental read response was discarded. */
  oversized(id: string): void;
  bound(kind: 'thread' | 'turn' | 'completed' | 'interrupted', id: string): void;
  /** Check the item count before the reply changes. */
  item(id: string): void;
  message(method: 'item/started' | 'item/completed', message: CodexMessage): void;
  reply(text: string): void;
  delta(kind: 'message' | 'command' | 'reason', params: CodexDelta): void;
}

const CUT = `cut-${randomUUID()}-`;
const CUT_MARK = new RegExp(`${CUT}(\\d+);`);
/** Long plain pieces inside strings of one line. The line has marks in their place, so parsing does not copy them. */
export class CodexCuts {
  bytes = 0;
  private readonly runs: string[][] = [];
  private left = 0;

  /** Start a run and return its mark. */
  open(): string { this.left++; return `${CUT}${this.runs.push([]) - 1};`; }
  add(piece: Buffer): void { this.bytes += piece.length; this.runs[this.runs.length - 1].push(piece.toString('latin1')); }
  private fill(text: string): string {
    const all: string[] = [];
    text.split(CUT_MARK).forEach((part, i) => {
      if (i % 2 === 0) all.push(part);
      else { this.left--; for (const piece of this.runs[Number(part)]) all.push(piece); }
    });
    return all.join('');
  }
  /** Count the marks of a value that is thrown away. */
  drop(value: unknown): void { if (typeof value === 'string') this.left -= (value.split(CUT_MARK).length - 1) / 2; }
  parse(line: string): unknown {
    try { return JSON.parse(line); } catch { return JSON.parse(this.fill(line)); }
  }
  /** Put the pieces back. A mark lost to a repeated key or used as a key needs the whole line. */
  restore<T extends object>(message: T, line: string): T {
    // A list instead of recursion: tool results can be nested deeper than the call stack.
    const open: object[] = this.left ? [message] : [];
    for (let value = open.pop(); value; value = open.pop()) {
      for (const [key, child] of Object.entries(value)) {
        if (typeof child === 'string') { if (child.includes(CUT)) (value as Record<string, unknown>)[key] = this.fill(child); }
        else if (child && typeof child === 'object') open.push(child);
      }
    }
    return this.left ? JSON.parse(this.fill(line)) as T : message;
  }
}

const replyOverLimit = () => new WireError(wire('wireEngine.codex.replyOverLimit'), 'Codex 답변이 처리 한도를 넘었어.');
/** Error codes of index.pruv. Other codes mean an unreadable response. */
function feedError(code: number): WireError {
  if (code === 1) return replyOverLimit();
  if (code === 2) return new WireError(wire('wireEngine.codex.lineOverLimit'), 'Codex 응답 한 줄이 처리 한도를 넘었어.');
  if (code === 3) return new WireError(wire('wireEngine.codex.configOverLimit'), 'Codex 설정 응답이 처리 한도를 넘었어.');
  return new WireError(wire('wireEngine.codex.responseFormat'), 'Codex 응답 형식이 올바르지 않아.');
}

const CELLS = 4096;
const KEPT_CELLS = 65536;
/** Record buffers shared by all connections. A nested feed takes another one. A larger one stays for replies with thousands of messages. */
const pool: Float64Array[] = [];
const NOTHING = Buffer.alloc(0);

export interface CodexEventReader {
  begin(threadId: string): void;
  finish(): void;
  setThread(id: string): void;
  setTurn(id: string): void;
  /** Read stdout bytes. With end, also read a last line without a newline. */
  feed(bytes: Buffer, end?: boolean): void;
  flush(): void;
  /** Exclude an async question from the reply. Return whether a draft was removed. */
  markAsync(id: string): boolean;
  /** The last diff notification line of this turn, empty without one. */
  takeDiff(): Uint8Array;
  reply(): string;
}

/** Convert the records of native/codex-events/index.pruv (layout described before Out) into handler calls. */
export function codexEventReader(prefix: string, threadId: string, on: CodexEventHandlers): CodexEventReader {
  const api = codexEvents();
  const state = api.start(prefix, threadId);
  // The native side sends text once. Keep the pieces of the visible reply here so fragments extend them without copying the whole reply.
  let pieces: string[] = [];
  let text = '';
  let before = '';
  let after = '';
  /** Decoded pieces of a line the native side passes on before it ends. */
  let partial = '';
  let cuts: CodexCuts | undefined;
  let cutting = false;
  const decoder = new StringDecoder('utf8');
  function show(view: string[]): void {
    pieces = view;
    text = view.join('');
    before = after = '';
  }

  function record(kind: number, id: string, parts: string[], view: string[] | undefined, index: number, phase: string | undefined,
    startedAtMs: number | undefined, completedAtMs: number | undefined, flags: number): void {
    if (kind === 1) { on.line(id, (flags & 1) === 1); return; }
    if (kind === 2) { partial = ''; cuts = undefined; cutting = false; decoder.end(); on.oversized(id); return; }
    if (kind === 13) { on.bound('thread', id); return; }
    if (kind === 14) { on.bound('turn', id); return; }
    if (kind === 15) { on.bound(index === 1 ? 'completed' : 'interrupted', id); return; }
    if (kind <= 5) {
      on.item(id);
      if (kind === 5) return;
      if (view) show(view);
      on.reply(text);
      on.message(kind === 3 ? 'item/started' : 'item/completed', { id, phase, text: parts[0], startedAtMs, completedAtMs });
      return;
    }
    const params: CodexDelta = { itemId: id, delta: '', summaryIndex: index, startedAtMs, completedAtMs };
    if (kind === 6 || kind === 7) {
      for (const part of parts) { params.delta = part; on.delta(kind === 6 ? 'command' : 'reason', params); }
      return;
    }
    const append = kind === 10;
    const last = (flags & 8) === 8;
    if (kind === 11) show(view!);
    if (kind === 12) {
      pieces.splice(index, 0, ...view!);
      text = last ? text + view!.join('') : pieces.join('');
      before = after = '';
    }
    if (append && (flags & 16) === 16) {
      before = pieces.slice(0, index).join('');
      after = pieces.slice(index + 1).join('');
    }
    for (const part of parts) {
      if (append) {
        pieces[index] += part;
        text = last ? text + part : before + pieces[index] + after;
      }
      on.reply(text);
      params.delta = part;
      on.delta('message', params);
    }
  }

  function feed(bytes: Buffer, end = false): void {
    let out = pool.pop() ?? new Float64Array(CELLS);
    try {
      for (;;) {
        let all = api.feed(state, bytes, end, out);
        // The state is unchanged when the buffer is too small.
        if (out[2] === 9) { out = new Float64Array(out[3] * 2); all = api.feed(state, bytes, end, out); }
        const used = out[0], next = out[1], error = out[2];
        for (let at = 4; at < used;) {
          const kind = out[at], index = out[at + 1], length = out[at + 2], flags = out[at + 4], phaseWidth = out[at + 7], views = out[at + 8];
          const startedAtMs = flags & 2 ? out[at + 2] : undefined, completedAtMs = flags & 4 ? out[at + 3] : undefined;
          let from = out[at + 5], cell = at + 10;
          const id = all.slice(from, from += out[at + 6]);
          const phase = phaseWidth >= 0 ? all.slice(from, from += phaseWidth) : undefined;
          let view: string[] | undefined;
          if (views >= 0) {
            view = new Array<string>(views);
            for (let i = 0; i < views; i++) view[i] = all.slice(from, from += out[cell++]);
          }
          const parts = new Array<string>(out[at + 9]);
          for (let i = 0; i < parts.length; i++) parts[i] = all.slice(from, from += out[cell++]);
          at = cell;
          if (on.retired()) return;
          if (kind >= 16) {
            let piece: Buffer;
            if (index < 0) api.takeLine(state, piece = Buffer.allocUnsafe(length));
            else piece = bytes.subarray(index, index + length);
            if (kind === 18) {
              cuts ??= new CodexCuts();
              if (!cutting) partial += decoder.end() + cuts.open();
              cutting = true;
              cuts.add(piece);
              continue;
            }
            cutting = false;
            if (kind === 17) { partial += decoder.write(piece); continue; }
            const line = partial + decoder.end(piece), own = cuts;
            partial = '';
            cuts = undefined;
            on.line(line, (flags & 1) === 1, own);
            continue;
          }
          record(kind, id, parts, view, index, phase, startedAtMs, completedAtMs, flags);
        }
        if (on.retired()) return;
        if (error) {
          // An answer over the limit is not reported in part.
          if (error === 1) show([]);
          throw feedError(error);
        }
        if (!next) return;
        bytes = bytes.subarray(next);
      }
    } finally {
      if (out.length <= KEPT_CELLS) pool.push(out);
    }
  }

  return {
    begin: thread => { show([]); api.begin(state, prefix, thread); },
    finish: () => api.finish(state),
    setThread: id => api.setThread(state, id),
    setTurn: id => api.setTurn(state, id),
    feed,
    flush: () => feed(NOTHING, true),
    markAsync: id => {
      let out = new Float64Array(256);
      let all = api.markAsync(state, id, out);
      if (out[0] === -2) { out = new Float64Array(out[1] * 2); all = api.markAsync(state, id, out); }
      if (out[0] === -3) { show([]); throw replyOverLimit(); }
      if (out[0] !== 1) return false;
      const view = new Array<string>(out[1]);
      let from = 0;
      for (let i = 0; i < view.length; i++) view[i] = all.slice(from, from += out[2 + i]);
      show(view);
      return true;
    },
    takeDiff: () => api.takeDiff(state),
    reply: () => text,
  };
}
