import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { wire, WireError } from '../shared/i18n/wire';
import type { FileChangeSummary } from '../shared/contracts';
import { ACTIVITY_LIMIT, type EngineWebEvent } from './engine-contract';

/** Opaque reader state owned by the native module. */
type State = object;
interface EngineEvents {
  start(limit: number, total: number, mode: number): State;
  configure(state: State, id: string, ignore: boolean, skipThought: boolean): void;
  resetThought(state: State): void;
  begin(state: State, room: number): void;
  finish(state: State): void;
  markStarted(state: State): void;
  feed(state: State, bytes: Uint8Array, from: number, fresh: number, end: boolean, out: Float64Array): string;
  streamLine(state: State, bytes: Uint8Array, out: Float64Array): string;
  decline(state: State, id: string): void;
  mask(state: State, form: string, first: boolean): void;
  notice(state: State): number;
  changes(state: State, out: Float64Array): string;
  settle(state: State, text: string, out: Float64Array): string;
  latest(state: State): string;
  complete(state: State, last: string, out: Float64Array): string;
}
const EXPORTS: (keyof EngineEvents)[] = ['start', 'configure', 'resetThought', 'begin', 'finish', 'markStarted', 'feed', 'streamLine', 'decline', 'mask', 'notice', 'changes', 'settle', 'latest', 'complete'];

let loaded: EngineEvents | undefined;
/** Native engine output module (native/engine-events). Throw if missing or incompatible. No TypeScript fallback. */
export function engineEvents(): EngineEvents {
  if (loaded) return loaded;
  const file = join(__dirname, '../documents/native', `engine-events-${process.platform}-${process.arch}.node`);
  const api: EngineEvents = require(file);
  if (EXPORTS.some(name => typeof api[name] !== 'function')) throw new Error(`Invalid engine-events module ${file}`);
  return loaded = api;
}

/** Record buffers shared by all readers. A nested call takes another one. */
const pool: Float64Array[] = [];
const CELLS = 4096;
const NOTHING: Buffer = Buffer.alloc(0);
export function withRecords<T>(use: (out: Float64Array) => T): T {
  const out = pool.pop() ?? new Float64Array(CELLS);
  try { return use(out); } finally { pool.push(out); }
}

/** Raw line records as text. A line can come in pieces. */
export function longLine() {
  let text = '';
  let decoder: StringDecoder | undefined;
  function cut(): string {
    const whole = decoder ? text + decoder.end() : '';
    text = '';
    decoder = undefined;
    return whole;
  }
  return {
    /** The line that ends in the record at a cell, undefined while it goes on. given is text that began in an earlier call. */
    read(bytes: Buffer, out: Float64Array, at: number, given: string): string | undefined {
      const index = out[at + 1], end = index + out[at + 8];
      if (out[at] === 1 && !decoder) return index >= 0 ? bytes.toString('utf8', index, end) : given;
      if (index < 0) text = given;
      decoder ??= new StringDecoder('utf8');
      if (index >= 0) text += decoder.write(bytes.subarray(index, end));
      return out[at] === 1 ? cut() : undefined;
    },
    /** What came of a line so far. */
    cut,
    /** UTF-16 units of the pieces so far. */
    units: () => text.length,
  };
}

export interface EngineLineOptions {
  /** Byte limit of a line. */
  limit: number;
  /** Byte limit of all output. */
  total?: number;
  /** Limit only an unfinished line, in UTF-16 units. */
  unfinishedOnly?: boolean;
  /** One line that is not blank. */
  line(text: string): void;
  /** A limit was passed. A chunk over the total is not read. */
  over(what: 'line' | 'output'): void;
}
export interface EngineLineReader {
  feed(chunk: Buffer): void;
  /** Read what is left as the last line. */
  flush(): void;
}

/** Split engine output into lines with content. When a handler throws, the next chunk goes on after that line. */
export function engineLineReader(options: EngineLineOptions): EngineLineReader {
  const api = engineEvents();
  const state = api.start(options.limit, options.total ?? 0, options.unfinishedOnly ? 2 : 1);
  const long = longLine();
  /** Lines not handled yet. */
  let waiting: string[] = [];
  /** Bytes after them that were not read because a handler threw. */
  let unread: Buffer = NOTHING;

  function drain(): void {
    let at = 0;
    try { while (at < waiting.length) options.line(waiting[at++]); } finally { waiting = at < waiting.length ? waiting.slice(at) : []; }
  }
  function read(chunk: Buffer, end: boolean): void {
    let bytes = unread.length ? Buffer.concat([unread, chunk]) : chunk;
    let fresh = chunk.length;
    do {
      const error = withRecords(out => {
        const all = api.feed(state, bytes, 0, fresh, end, out);
        if (out[2] === 3) return 3;
        for (let at = 4; at < out[0]; at += 12) { const line = long.read(bytes, out, at, all); if (line !== undefined) waiting.push(line); }
        bytes = unread = out[1] ? bytes.subarray(out[1]) : NOTHING;
        fresh = 0;
        return out[2];
      });
      if (error === 3) { options.over('output'); return; }
      const passed = error === 2 && (options.unfinishedOnly ? long.units() > options.limit : true);
      // The rest of a line over the limit is not given to the handler.
      if (passed && !options.unfinishedOnly) long.cut();
      drain();
      if (passed) options.over('line');
      else if (error && error !== 2) throw new Error(`engine-events failed with code ${error}`);
    } while (unread.length);
  }

  return {
    feed: chunk => read(chunk, false),
    flush: () => {
      if (!waiting.length && !unread.length) { read(NOTHING, true); return; }
      const last = [...waiting, long.cut() + unread.toString()].join('\n');
      waiting = [];
      unread = NOTHING;
      if (options.unfinishedOnly || Buffer.byteLength(last) <= options.limit) options.line(last);
    },
  };
}

/** Token counts of one model call. Fields that were not reported are 0. */
export type ClaudeCallUsage = Record<'input_tokens' | 'cache_creation_input_tokens' | 'cache_read_input_tokens' | 'output_tokens', number>;
/** What stream events of the active request mean, in line order. */
export interface ClaudeStreamHandlers {
  /** The whole visible reply, once per text fragment. */
  reply(text: string): void;
  /** Text of a message before its tool call. row as in ClaudeToolCall. */
  note(messageId: string, note: { title: string; detail: string; truncated: boolean }, row: number): void;
  /** A tool call began, got its input or ended. */
  tool(call: ClaudeToolCall): void;
  web(event: EngineWebEvent): void;
  /** A message of the main chain. error is the kind of an error message. */
  chain(uuid: string, error: string | undefined): void;
  /** Claude repeats a message that was sent to it. */
  echo(uuid: string): void;
  thinking(messageId: string, index: number, done: boolean, row: number): void;
  /** A model call began. usage is undefined when the message has none. */
  callStart(model: string, usage: ClaudeCallUsage | undefined): void;
  callUsage(usage: ClaudeCallUsage): void;
}
/** States of a tool call by number. preparing has no input yet. */
const CLAUDE_TOOL_STATES = ['preparing', 'running', 'completed', 'failed', 'declined'] as const;
/** One state of a tool call. Tools of the shape label get their title and detail from name and input. */
export interface ClaudeToolCall {
  id: string;
  state: typeof CLAUDE_TOOL_STATES[number];
  /** Place of its activity in the turn, -1 when the turn is full and -2 when that was said before. Such a call has no title, detail or input. */
  row: number;
  shape: 'command' | 'read' | 'search' | 'list' | 'file' | 'web' | 'agent' | 'label';
  /** Message that made the call. */
  messageId: string;
  /** Native code waits for the result of this call. */
  known: boolean;
  title: string;
  titleCut: boolean;
  detail: string;
  truncated: boolean;
  /** Tools of the shape label. */
  name?: string;
  input?: string;
  /** Result text: all of it for browser tools, otherwise enough for a detail with keys masked. */
  output?: string;
  command?: string;
  path?: string;
  image: boolean;
  change?: { path: string; added: number; removed: number; counted: boolean };
}
/** Shape numbers of index.pruv. */
const SHAPES: ClaudeToolCall['shape'][] = ['label', 'command', 'read', 'search', 'list', 'file', 'web', 'web', 'agent', 'label', 'file'];
const WEB_STATUS = ['unknown', 'ok', 'empty', 'failed'] as const;

export interface ClaudeEventReader {
  begin(handlers: ClaudeStreamHandlers): void;
  finish(): void;
  /** Read stdout bytes. */
  feed(bytes: Buffer): void;
  /** Read a last line without a newline. */
  flush(): void;
  /** Read a stream event or a message that came back as a raw line because of a repeated type key. */
  stream(line: string): void;
  /** Claude started this request. Earlier stream events belong to other turns. */
  markStarted(): void;
  /** The user refused this tool call. */
  decline(id: string): void;
  /** Number of a new notice, 0 when the turn is full. */
  notice(): number;
  /** Files modified by file tools this turn (up to 100) and the number of changes to others. */
  changes(): { changes: FileChangeSummary[]; dropped: number };
  /** Keep an answer before the ones of later results. */
  settle(text: string): void;
  /** Latest text since the last kept answer. */
  latest(): string;
  /** The whole answer with the text of the last result, or the latest text when that is empty. */
  complete(last: string): string;
}

/** Error codes of index.pruv. */
function claudeError(code: number): Error {
  if (code === 1) return new WireError(wire('wireEngine.claude.replyOverLimit'), 'Claude 답변이 처리 한도를 넘었어.');
  if (code === 2) return new WireError(wire('wireEngine.claude.lineOverLimit'), 'Claude 응답 한 줄이 처리 한도를 넘었어.');
  return new Error(`engine-events failed with code ${code}`);
}

/**
 * Read Claude output. Native code owns the reply state and turns stream events into records (layout described before Out in
 * native/engine-events/index.pruv). Other lines go to line as text. retired stops reading.
 */
export function claudeEventReader(limit: number, line: (text: string) => void, retired: () => boolean, keys: { count(): number; forms(): string[] }): ClaudeEventReader {
  const api = engineEvents();
  const state = api.start(limit, 0, 0);
  let on: ClaudeStreamHandlers | undefined;
  /** The visible reply. Fragments extend it. */
  let shown = '';
  const long = longLine();
  /** Registered keys that native code knows. */
  let masked = 0;
  /** Where to read on when a raw line changed the request. */
  let resume = 0;

  function usageAt(out: Float64Array, at: number): ClaudeCallUsage {
    return { input_tokens: out[at + 8], cache_creation_input_tokens: out[at + 9], cache_read_input_tokens: out[at + 10], output_tokens: out[at + 11] };
  }

  /** Give native code the keys to mask. They only grow in number. */
  function mask(): void {
    masked = keys.count();
    keys.forms().forEach((form, index) => api.mask(state, form, index === 0));
  }

  function toolAt(out: Float64Array, at: number, id: string, messageId: string, title: string, detail: string, parts: string[]): ClaudeToolCall {
    const mask = out[at + 7], state = CLAUDE_TOOL_STATES[out[at + 1]], shape = SHAPES[out[at + 8]];
    return { id, state, row: out[at + 11], shape, messageId, known: Boolean(mask & 4), title, titleCut: Boolean(mask & 2), detail, truncated: Boolean(mask & 1), image: Boolean(mask & 8),
      ...(shape !== 'label' ? {} : state === 'preparing' || state === 'running' ? { name: parts[0], input: parts[1] } : { output: parts[0] }),
      ...(mask & 64 ? { command: parts[0] } : {}), ...(mask & 16 ? { path: parts[0] } : {}),
      ...(mask & 128 ? { change: { path: parts[0], added: out[at + 9], removed: out[at + 10], counted: Boolean(mask & 32) } } : {}) };
  }

  function webAt(out: Float64Array, at: number, itemId: string, target: string, finalUrl: string, error: string, parts: string[]): EngineWebEvent {
    const status = WEB_STATUS[out[at + 1]], mask = out[at + 7];
    const failure = status === 'failed' ? { error: error || '도구 오류' } : {};
    if (mask & 1) return { kind: 'web', itemId, action: 'open', url: target, ...(finalUrl ? { finalUrl } : {}), ...(mask & 2 ? { code: out[at + 8] } : {}), status, ...failure };
    const results: Array<{ url: string; title?: string }> = [];
    for (let i = 0; i < parts.length; i += 2) results.push({ url: parts[i], ...(parts[i + 1] ? { title: parts[i + 1] } : {}) });
    return { kind: 'web', itemId, action: 'search', ...(target ? { query: target } : {}), ...(results.length ? { results } : {}), status, ...failure };
  }

  /** Report one record that is neither a raw line nor a fragment. Its texts start at from. */
  function report(to: ClaudeStreamHandlers, all: string, from: number, out: Float64Array, at: number): void {
    const next = (width: number) => all.slice(from, from += width);
    const kind = out[at], index = out[at + 1], count = out[at + 6], mask = out[at + 7];
    const first = next(out[at + 2]), second = next(out[at + 3]), third = next(out[at + 4]), fourth = next(out[at + 5]);
    const parts: string[] = [];
    if (kind >= 20) for (let i = 0; i < count; i++) parts.push(next(out[at + 12 + i]));
    if (kind === 3) { shown = first; to.reply(shown); }
    else if (kind === 5 || kind === 6) to.thinking(first, index, kind === 6, out[at + 8]);
    else if (kind === 7) to.callStart(first, mask & 16 ? usageAt(out, at) : undefined);
    else if (kind === 8 && mask & 16) to.callUsage(usageAt(out, at));
    else if (kind === 20) to.tool(toolAt(out, at, first, second, third, fourth, parts));
    else if (kind === 21) to.note(first, { title: second, detail: third, truncated: Boolean(mask) }, out[at + 8]);
    else if (kind === 22) to.web(webAt(out, at, first, second, third, fourth, parts));
    else if (kind === 24) to.chain(first, mask ? second : undefined);
    else if (kind === 25) to.echo(first);
  }

  /** Report the records and return the text after them. */
  function deliver(all: string, out: Float64Array, bytes = NOTHING): string {
    const used = out[0], error = out[2], extra = out[3];
    const to = on;
    let from = 0;
    const next = (width: number) => all.slice(from, from += width);
    for (let at = 4; at < used;) {
      const kind = out[at], count = out[at + 6];
      if (retired()) return '';
      if (kind === 1 || kind === 9) {
        const text = long.read(bytes, out, at, next(out[at + 2]));
        const after = out[at + 9];
        at += 12;
        if (text !== undefined) line(text);
        // The lines after this one were chosen for the earlier request.
        if (on !== to && after) { resume = after; return ''; }
        continue;
      }
      // A handler can end the request. Its remaining records are dropped.
      if (kind === 2) {
        at += 12;
        for (let i = 0; i < count; i++) {
          const part = next(out[at++]);
          if (on !== to || retired()) continue;
          shown += part;
          to?.reply(shown);
        }
        continue;
      }
      if (on === to && to) report(to, all, from, out, at);
      for (let k = 2; k < 6; k++) from += out[at + k];
      at += 12;
      if (kind >= 20) for (let i = 0; i < count; i++) from += out[at++];
    }
    if (error && !retired()) throw claudeError(error);
    return extra ? next(extra) : '';
  }

  function read(bytes: Buffer, end: boolean): void {
    if (keys.count() !== masked) mask();
    withRecords(records => {
      let out = records, from = 0, again = false;
      do {
        const all = api.feed(state, bytes, from, 0, end, out);
        from = out[1];
        again = out[2] === 10;
        if (again) { out = new Float64Array(out[3]); continue; }
        resume = 0;
        deliver(all, out, bytes);
        if (resume) from = resume;
      } while ((from || again) && !retired());
    });
  }

  return {
    begin: handlers => { on = handlers; shown = ''; api.begin(state, ACTIVITY_LIMIT); },
    finish: () => { if (on) api.finish(state); on = undefined; shown = ''; },
    feed: bytes => read(bytes, false),
    flush: () => read(NOTHING, true),
    stream: text => withRecords(records => {
      const bytes = Buffer.from(text);
      let out = records, all = api.streamLine(state, bytes, out);
      if (out[2] === 10) { out = new Float64Array(out[3]); all = api.streamLine(state, bytes, out); }
      deliver(all, out);
    }),
    markStarted: () => api.markStarted(state),
    decline: id => api.decline(state, id),
    notice: () => api.notice(state),
    changes: () => withRecords(out => {
      const all = api.changes(state, out);
      const changes: FileChangeSummary[] = [];
      let from = 0;
      for (let at = 4; at < out[0]; at += 12) changes.push({ path: all.slice(from, from += out[at + 2]), kind: out[at + 1] ? 'added' : 'modified', added: out[at + 8], removed: out[at + 9] });
      return { changes, dropped: out[3] };
    }),
    settle: text => withRecords(out => { deliver(api.settle(state, text, out), out); }),
    latest: () => api.latest(state),
    complete: last => withRecords(out => {
      const reply = api.complete(state, last, out);
      if (out[2]) throw claudeError(out[2]);
      return reply;
    }),
  };
}
