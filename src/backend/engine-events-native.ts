import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { wire, WireError } from '../shared/i18n/wire';

/** Opaque reader state owned by the native module. */
type State = object;
interface EngineEvents {
  start(limit: number, total: number, mode: number): State;
  configure(state: State, id: string, ignore: boolean, skipThought: boolean): void;
  resetThought(state: State): void;
  begin(state: State): void;
  finish(state: State): void;
  markStarted(state: State): void;
  feed(state: State, bytes: Uint8Array, from: number, fresh: number, end: boolean, out: Float64Array): string;
  streamLine(state: State, bytes: Uint8Array, out: Float64Array): string;
  message(state: State, id: string): void;
  addText(state: State, id: string, text: string, out: Float64Array): string;
  markTool(state: State, id: string, out: Float64Array): string;
  settle(state: State, text: string, out: Float64Array): string;
  latest(state: State): string;
  complete(state: State, last: string, out: Float64Array): string;
}
const EXPORTS: (keyof EngineEvents)[] = ['start', 'configure', 'resetThought', 'begin', 'finish', 'markStarted', 'feed', 'streamLine', 'message', 'addText', 'markTool', 'settle', 'latest', 'complete'];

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
  /** A tool call began. lead is the text of its message so far. */
  toolStart(messageId: string, block: { id: string; name: string }, lead: string): void;
  thinking(messageId: string, index: number, done: boolean): void;
  /** A model call began. usage is undefined when the message has none. */
  callStart(model: string, usage: ClaudeCallUsage | undefined): void;
  callUsage(usage: ClaudeCallUsage): void;
}
export interface ClaudeEventReader {
  begin(handlers: ClaudeStreamHandlers): void;
  finish(): void;
  /** Read stdout bytes. */
  feed(bytes: Buffer): void;
  /** Read a last line without a newline. */
  flush(): void;
  /** Read a stream event that came back as a raw line because of a repeated type key. */
  stream(line: string): void;
  /** Claude started this request. Earlier stream events belong to other turns. */
  markStarted(): void;
  /** Know a complete message that has neither text nor a tool call. */
  message(id: string): void;
  /** Know a complete message and add its text unless stream events supply it. */
  addText(id: string, text: string): void;
  /** Know a complete message with a tool call. Return its text. */
  markTool(id: string): string;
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
export function claudeEventReader(limit: number, line: (text: string) => void, retired: () => boolean): ClaudeEventReader {
  const api = engineEvents();
  const state = api.start(limit, 0, 0);
  let on: ClaudeStreamHandlers | undefined;
  /** The visible reply. Fragments extend it. */
  let shown = '';
  const long = longLine();
  /** Where to read on when a raw line changed the request. */
  let resume = 0;

  function usageAt(out: Float64Array, at: number): ClaudeCallUsage {
    return { input_tokens: out[at + 8], cache_creation_input_tokens: out[at + 9], cache_read_input_tokens: out[at + 10], output_tokens: out[at + 11] };
  }

  /** Report the records and return the text after them. given is the text of this call. */
  function deliver(all: string, out: Float64Array, bytes = NOTHING, given = ''): string {
    const used = out[0], error = out[2], extra = out[3];
    const to = on;
    let from = 0;
    const next = (width: number) => all.slice(from, from += width);
    for (let at = 4; at < used;) {
      const kind = out[at], index = out[at + 1], count = out[at + 6], mask = out[at + 7];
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
      const first = next(out[at + 2]);
      const id = next(out[at + 3]), name = next(out[at + 4]), lead = next(out[at + 5]);
      const usage = mask & 16 ? usageAt(out, at) : undefined;
      at += 12;
      if (on !== to) continue;
      if (kind === 3) { shown = mask ? given : first; to?.reply(shown); }
      else if (kind === 4) to?.toolStart(first, { id, name }, lead);
      else if (kind === 5 || kind === 6) to?.thinking(first, index, kind === 6);
      else if (kind === 7) to?.callStart(first, usage);
      else if (kind === 8 && usage) to?.callUsage(usage);
    }
    if (error && !retired()) throw claudeError(error);
    return extra ? next(extra) : '';
  }

  function read(bytes: Buffer, end: boolean): void {
    withRecords(out => {
      let from = 0;
      do {
        const all = api.feed(state, bytes, from, 0, end, out);
        from = out[1];
        resume = 0;
        deliver(all, out, bytes);
        if (resume) from = resume;
      } while (from && !retired());
    });
  }

  return {
    begin: handlers => { on = handlers; shown = ''; api.begin(state); },
    finish: () => { if (on) api.finish(state); on = undefined; shown = ''; },
    feed: bytes => read(bytes, false),
    flush: () => read(NOTHING, true),
    stream: text => withRecords(out => { deliver(api.streamLine(state, Buffer.from(text), out), out); }),
    markStarted: () => api.markStarted(state),
    message: id => api.message(state, id),
    addText: (id, text) => withRecords(out => { deliver(api.addText(state, id, text, out), out, NOTHING, text); }),
    markTool: id => withRecords(out => deliver(api.markTool(state, id, out), out)),
    settle: text => withRecords(out => { deliver(api.settle(state, text, out), out); }),
    latest: () => api.latest(state),
    complete: last => withRecords(out => {
      const reply = api.complete(state, last, out);
      if (out[2]) throw claudeError(out[2]);
      return reply;
    }),
  };
}
