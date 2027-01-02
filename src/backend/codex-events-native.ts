import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { wire, WireError } from '../shared/i18n/wire';
import type { Activity, NativeAgent } from '../shared/contracts';
import { ACTIVITY_LIMIT, type EngineWebEvent } from './engine-contract';

/** Opaque connection state owned by the native module. */
type State = object;
export interface CodexSend { code: number; head: string; tail: string }
interface CodexEvents {
  cxSetup(state: State, words: string[], readOnly: boolean, worker: boolean): boolean;
  cxBegin(state: State, prefix: string, thread: string, room: number, names: string[], full: boolean): number;
  cxDispatch(state: State, g: number): boolean;
  cxState(state: State, g: number): number;
  cxEnd(state: State, g: number): number;
  cxRefuse(state: State, g: number, key: string, reason: number, full: boolean): CodexSend;
  cxDecide(state: State, g: number, key: string, decision: number): CodexSend;
  cxToolDone(state: State, g: number, key: string, ticket: number, success: boolean, threw: boolean): CodexSend;
  cxSteerCheck(state: State, g: number, blank: boolean, attached: boolean, bytes: number): number;
  cxSteer(state: State, g: number, control: string, id: string): CodexSend;
  cxSteerDone(state: State, g: number, ticket: number): number;
  cxComplete(state: State, g: number, status: number, finalError: boolean, running: boolean): number;
  cxExpire(state: State, g: number, finalError: boolean, running: boolean): number;
  cxStop(state: State, g: number): number;
  cxInterrupt(state: State, g: number, control: string): CodexSend;
  start(prefix: string, thread: string, room: number): State;
  begin(state: State, prefix: string, thread: string, room: number): void;
  finish(state: State): void;
  setThread(state: State, id: string): void;
  setTurn(state: State, id: string): void;
  takeDiff(state: State): Uint8Array;
  takeLine(state: State, out: Uint8Array): void;
  markAsync(state: State, id: string, out: Float64Array): string;
  feed(state: State, bytes: Uint8Array, end: boolean, now: number, out: Float64Array): string;
  item(state: State, line: Uint8Array, now: number, out: Float64Array): string;
  due(state: State, row: number, now: number, out: Float64Array): string;
  endTexts(state: State, now: number, out: Float64Array): string;
  claim(state: State, id: string): number;
  child(state: State, id: string, parent: string, model: string, effort: string, now: number, out: Float64Array): string;
  answer(state: State, id: string, text: string, now: number, out: Float64Array): string;
  full(state: State, id: string): boolean;
  edit(state: State, id: string): string;
  edited(state: State, out: Float64Array): string;
}
const EXPORTS: (keyof CodexEvents)[] = ['start', 'begin', 'finish', 'setThread', 'setTurn', 'takeDiff', 'takeLine', 'markAsync', 'feed', 'item', 'due', 'endTexts', 'claim', 'child', 'answer', 'full', 'edit', 'edited',
  'cxSetup', 'cxBegin', 'cxDispatch', 'cxState', 'cxEnd', 'cxRefuse', 'cxDecide', 'cxToolDone', 'cxSteerCheck', 'cxSteer', 'cxSteerDone', 'cxComplete', 'cxExpire', 'cxStop', 'cxInterrupt'];

let loaded: CodexEvents | undefined;
/** Native Codex event module (native/codex-events). Throw if missing or incompatible. No TypeScript fallback. */
export function codexEvents(): CodexEvents {
  if (loaded) return loaded;
  const file = join(__dirname, '../documents/native', `codex-events-${process.platform}-${process.arch}.node`);
  const api: CodexEvents = require(file);
  if (EXPORTS.some(name => typeof api[name] !== 'function')) throw new Error(`Invalid codex-events module ${file}`);
  return loaded = api;
}

/** An activity that native code read, by record kind of index.pruv. */
export interface CodexProgress {
  what: 'command' | 'output' | 'note' | 'reasoning' | 'web-search' | 'image' | 'file-change';
  id: string;
  /** Place of the activity in the turn. */
  row: number;
  status: Activity['status'];
  /** Milliseconds. */
  startedAt: number;
  completedAt?: number;
  /** All but output. */
  title?: string;
  detail?: string;
  truncated: boolean;
  /** Commands: whether the title leaves something out, the shown command and the whole one when it is a single search. */
  titleCut: boolean;
  action?: Activity['action'];
  shown?: string;
  search?: string;
  exitCode?: number;
  duration?: number;
  /** Read files of a command, the file of an image. */
  paths: string[];
  lines?: { added: number; removed: number };
}
const WHAT: CodexProgress['what'][] = ['command', 'output', 'note', 'reasoning', 'web-search', 'image', 'file-change'];
const STATES: Activity['status'][] = ['running', 'completed', 'failed', 'declined'];
const COMMAND_ACTIONS: Activity['action'][] = [undefined, 'read', 'search', 'list'];
const CHILD_STATES: NativeAgent['state'][] = ['starting', 'running', 'completed', 'failed', 'interrupted', 'closed', 'unconfirmed'];
const WEB_STATUS = ['unknown', 'ok', 'empty', 'failed'] as const;
const WEB_ACTION = ['search', 'open', 'find'] as const;

/** An MCP tool or a tool of this app. A call without a place in the turn (row -1 when it is full, -2 when that was said before) has no texts. */
export interface CodexToolCall {
  id: string;
  row: number;
  dynamic: boolean;
  /** A completed tool of this app that reported no success. */
  refused: boolean;
  status: Activity['status'];
  /** Milliseconds. */
  startedAt: number;
  completedAt?: number;
  duration?: number;
  /** Server of an MCP tool, namespace of another one. */
  server?: string;
  tool?: string;
  /** JSON text. */
  input?: string;
  /** Error or result. Only a browser tool of this app has all of it. */
  output: string;
}
/** An image that Codex made. path is empty when it is not saved. */
export interface CodexPicture extends Pick<CodexToolCall, 'id' | 'row' | 'status' | 'startedAt' | 'completedAt'> {
  title: string;
  path: string;
  prompt: string;
}

/** An item about children: a call that handles them (action, prompt, model, effort) or what one reports (action, path, model). Texts are empty when missing. */
export interface CodexCrewItem extends Pick<CodexToolCall, 'id' | 'row' | 'status' | 'startedAt' | 'completedAt'> {
  report: boolean;
  action: string;
  /** First line of the prompt and one unit more of it than a detail holds. */
  title: string;
  prompt: string;
  path: string;
  model: string;
  effort: string;
}

export interface CodexEventHandlers {
  /** Only readers using setup receive the control records of codex-run.pruv. */
  request?(kind: number, key: string, params: Record<string, unknown>, child: boolean, ticket: number, guard: number): void;
  write?(line: string): void;
  resolved?(kind: number, key: string): void;
  notice?(code: number, text: string): void;
  /** The connection stopped reading. Remaining records are dropped. */
  retired(): boolean;
  /** A line this module does not interpret. large marks lines allowed above the normal limit for image or tool results. */
  line(text: string, large: boolean): void;
  /** An oversized supplemental read response was discarded. */
  oversized(id: string): void;
  bound(kind: 'thread' | 'turn' | 'completed' | 'interrupted', id: string): void;
  reply(text: string): void;
  progress(progress: CodexProgress): void;
  tool(call: CodexToolCall): void;
  picture(picture: CodexPicture): void;
  crew(item: CodexCrewItem): void;
  /** What is known about a child changed. phase marks the first record and the one where a run ended. */
  agent(agent: NativeAgent, phase: { start: boolean; end: boolean }): void;
  /** The thread of a child began. */
  childStarted(id: string): void;
  web(event: EngineWebEvent): void;
  /** File tools changed these files. */
  files(paths: string[]): void;
  /** The turn is full and an activity was left out. */
  dropped(): void;
  /** Call due with this row after the wait. A progress event for the row comes first when it is no longer needed. */
  later(row: number, wait: number): void;
}

const replyOverLimit = () => new WireError(wire('wireEngine.codex.replyOverLimit'), 'Codex 답변이 처리 한도를 넘었어.');
const itemsOverLimit = () => new WireError(wire('wireEngine.codex.itemOverLimit'), 'Codex 항목 수가 처리 한도를 넘었어.');
/** Error codes of index.pruv. Other codes mean an unreadable response. */
function feedError(code: number): WireError {
  if (code === 1) return replyOverLimit();
  if (code === 2) return new WireError(wire('wireEngine.codex.lineOverLimit'), 'Codex 응답 한 줄이 처리 한도를 넘었어.');
  if (code === 7) return itemsOverLimit();
  if (code === 3) return new WireError(wire('wireEngine.codex.configOverLimit'), 'Codex 설정 응답이 처리 한도를 넘었어.');
  return new WireError(wire('wireEngine.codex.responseFormat'), 'Codex 응답 형식이 올바르지 않아.');
}

const CELLS = 4096;
const KEPT_CELLS = 65536;
/** Record buffers shared by all connections. A nested feed takes another one. A larger one stays for replies with thousands of messages. */
const pool: Float64Array[] = [];
const NOTHING = Buffer.alloc(0);

export interface CodexEventReader {
  setup(words: string[], readOnly: boolean, worker: boolean): boolean;
  beginRun(thread: string, names: string[], full: boolean): number;
  dispatch(g: number): boolean;
  state(g: number): number;
  end(g: number): number;
  refuse(g: number, key: string, reason: number, full: boolean): CodexSend;
  decide(g: number, key: string, decision: number): CodexSend;
  toolDone(g: number, key: string, ticket: number, success: boolean, threw: boolean): CodexSend;
  steerCheck(g: number, blank: boolean, attached: boolean, bytes: number): number;
  steer(g: number, control: string, id: string): CodexSend;
  steerDone(g: number, ticket: number): number;
  complete(g: number, status: number, finalError: boolean, running: boolean): number;
  expire(g: number, finalError: boolean, running: boolean): number;
  stop(g: number): number;
  interrupt(g: number, control: string): CodexSend;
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
  /** Read an item event of this turn that came back as a raw line. */
  item(method: string, params: object): void;
  /** The wait of a row ended. */
  due(row: number): void;
  /** At the end of a turn, complete the texts that still run and mark children without an end as unconfirmed. */
  endTexts(): void;
  /** Add what reading the thread of a child gave. */
  child(id: string, parent: string, model: string, effort: string): void;
  /** Fill the answer of a child when none came as an event. */
  answer(id: string, text: string): void;
  /** Row of an activity made outside native code, -1 when the turn is full and -2 when that was said before. */
  claim(id: string): number;
  /** Throw when the turn has too many file items for another one. */
  checkItem(id: string): void;
  /** Changes of a file item, undefined when they are not known. */
  fileChanges(id: string): unknown;
  /** Path of each change of file items, the new one of a moved file. */
  editedPaths(): string[];
}

/** Convert the records of native/codex-events/index.pruv (layout described before Out) into handler calls. */
export function codexEventReader(prefix: string, threadId: string, on: CodexEventHandlers): CodexEventReader {
  const api = codexEvents();
  const state = api.start(prefix, threadId, ACTIVITY_LIMIT);
  // The native side sends text once. Keep the pieces of the visible reply here so fragments extend them without copying the whole reply.
  let pieces: string[] = [];
  let text = '';
  let before = '';
  let after = '';
  /** Decoded pieces of a line the native side passes on before it ends. */
  let partial = '';
  /** Children of this turn. Records repeat their long texts only when those change. */
  let agents: NativeAgent[] = [];
  const decoder = new StringDecoder('utf8');
  function show(view: string[]): void {
    pieces = view;
    text = view.join('');
    before = after = '';
  }

  function record(kind: number, id: string, parts: string[], view: string[] | undefined, index: number, flags: number): void {
    if (kind === 1) { on.line(id, (flags & 1) === 1); return; }
    if (kind === 2) { partial = ''; decoder.end(); on.oversized(id); return; }
    if (kind === 13) { on.bound('thread', id); return; }
    if (kind === 14) { on.bound('turn', id); return; }
    if (kind === 15) { on.bound(index === 1 ? 'completed' : 'interrupted', id); return; }
    if (kind === 8) { for (let i = 0; i < index; i++) on.reply(text); return; }
    if (kind === 3) {
      if (view) show(view);
      on.reply(text);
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
    }
  }

  function web(out: Float64Array, at: number, itemId: string, [target, pattern, ...found]: string[]): void {
    const status = WEB_STATUS[out[at + 7]], action = WEB_ACTION[out[at + 8] - 1];
    const results: Array<{ url: string; title?: string; snippet?: string }> = [];
    for (let i = 0; i < found.length; i += 3) results.push({ url: found[i], ...(found[i + 1] ? { title: found[i + 1] } : {}), ...(found[i + 2] ? { snippet: found[i + 2] } : {}) });
    const rest = { ...(results.length ? { results } : {}), status };
    on.web(action === 'search' ? { kind: 'web', itemId, action, ...(target ? { query: target } : {}), ...rest }
      : { kind: 'web', itemId, action, url: target, ...(pattern ? { query: pattern } : {}), ...rest });
  }

  function child(out: Float64Array, at: number, id: string, [parentThreadId, callId, path, requestedModel, requestedEffort, model, configuredModel, configuredEffort, error, newTask, newResult]: string[]): void {
    const row = out[at + 1], flags = out[at + 4], before = agents[row];
    const task = flags & 1 ? newTask : before?.task, result = flags & 2 ? newResult : before?.result;
    agents[row] = { id, ...(parentThreadId ? { parentThreadId } : {}), ...(callId ? { callId } : {}), ...(path ? { path } : {}), ...(task ? { task } : {}),
      ...(requestedModel ? { requestedModel } : {}), ...(requestedEffort ? { requestedEffort } : {}), ...(model ? { model } : {}), ...(configuredModel ? { configuredModel } : {}), ...(configuredEffort ? { configuredEffort } : {}),
      state: CHILD_STATES[out[at + 7]], ...(error ? { error } : {}), ...(result ? { result } : {}), ...(flags & 8 ? { resultTruncated: true } : {}),
      startedAt: new Date(out[at + 2]).toISOString(), ...(flags & 4 ? { completedAt: new Date(out[at + 3]).toISOString() } : {}) };
    on.agent({ ...agents[row] }, { start: Boolean(flags & 16), end: Boolean(flags & 32) });
  }

  /** Report a record of kind 20 or more and return the cell after it. */
  function activity(all: string, out: Float64Array, at: number): number {
    const kind = out[at], row = out[at + 1], flags = out[at + 4], count = out[at + 9];
    let from = out[at + 5];
    const id = all.slice(from, from += out[at + 6]);
    const parts = new Array<string>(count);
    for (let i = 0; i < count; i++) parts[i] = all.slice(from, from += out[at + 14 + i]);
    if (kind === 27) on.later(row, out[at + 2]);
    else if (kind === 28) web(out, at, id, parts);
    else if (kind === 29) on.files(parts);
    else if (kind === 30) on.dropped();
    else if (kind === 33) child(out, at, id, parts);
    else if (kind === 35) on.childStarted(id);
    else if (kind >= 31) {
      const base = { id, row, status: STATES[out[at + 7]], startedAt: out[at + 2], ...(flags & 4 ? { completedAt: out[at + 3] } : {}) };
      if (kind === 34) {
        const report = out[at + 8] === 2, [action] = parts, [title, prompt, model, effort] = report ? ['', '', parts[2], ''] : parts.slice(1);
        on.crew({ ...base, report, action, title, prompt, path: report ? parts[1] : '', model, effort });
      } else if (kind === 32) on.picture({ ...base, title: parts[0], path: parts[1], prompt: parts[2] });
      else {
        const [server, tool, input, output = ''] = parts;
        on.tool({ ...base, dynamic: out[at + 8] === 2, refused: (flags & 36) === 36, ...(flags & 1 ? { server } : {}), ...(flags & 2 ? { tool } : {}), ...(flags & 16 ? { duration: out[at + 11] } : {}), input, output });
      }
    } else {
      const what = WHAT[kind - 20], text = what === 'output' ? 0 : 1;
      on.progress({ what, id, row, status: STATES[out[at + 7]], startedAt: out[at + 2], ...(flags & 4 ? { completedAt: out[at + 3] } : {}),
        ...(text ? { title: parts[0] } : {}), detail: what === 'image' ? undefined : parts[text], truncated: Boolean(flags & 1), titleCut: Boolean(flags & 2),
        paths: what === 'command' ? parts.slice(4) : what === 'image' ? parts.slice(1) : [],
        ...(what === 'command' ? { action: COMMAND_ACTIONS[out[at + 8]], shown: parts[2], ...(flags & 32 ? { search: parts[3] } : {}) } : {}),
        ...(flags & 8 ? { exitCode: out[at + 10] } : {}), ...(flags & 16 ? { duration: out[at + 11] } : {}),
        ...(flags & 128 ? { lines: { added: out[at + 12], removed: out[at + 13] } } : {}) });
    }
    return at + 14 + count;
  }

  /** Call native code for activities only. */
  function acts(call: (out: Float64Array) => string): void {
    let out = pool.pop() ?? new Float64Array(CELLS);
    try {
      let all = call(out);
      if (out[2] === 9) { out = new Float64Array(out[3] * 2); all = call(out); }
      const used = out[0], error = out[2];
      for (let at = 4; at < used;) at = activity(all, out, at);
      if (error) throw feedError(error);
    } finally {
      if (out.length <= KEPT_CELLS) pool.push(out);
    }
  }

  function control(kind: number, all: string, out: Float64Array, at: number, bytes: Buffer): void {
    const code = out[at + 1], from = out[at + 5], text = all.slice(from, from + out[at + 6]);
    if (kind === 40) {
      const offset = out[at + 2], size = out[at + 3];
      let params = {};
      if (size) {
        let data: Buffer;
        if (offset < 0) api.takeLine(state, data = Buffer.allocUnsafe(size));
        else data = bytes.subarray(offset, offset + size);
        params = JSON.parse(data.toString('utf8'));
      }
      on.request!(code, text, params, Boolean(out[at + 4] & 1), out[at + 7], out[at + 8]);
    } else if (kind === 41) {
      try { on.write!(text); } catch (error) { if (code !== 1) throw error; }
    } else if (kind === 42) on.resolved!(code, text);
    else if (kind === 43) on.notice!(code, text);
    else if (code === 1) throw new WireError(wire('wireEngine.codex.duplicateApproval'), '같은 Codex 승인 요청이 다시 도착했어.');
    else if (code === 2) throw new WireError(wire('wireEngine.codex.eventUnlinked'), 'Codex 사건을 현재 대화와 실행에 연결할 수 없어.');
    else throw new WireError(wire('wireEngine.codex.approvalNoItem'), '승인 대상 항목 번호가 없어.');
  }

  function feed(bytes: Buffer, end = false): void {
    let out = pool.pop() ?? new Float64Array(CELLS);
    try {
      for (;;) {
        const now = Date.now();
        let all = api.feed(state, bytes, end, now, out);
        // The state is unchanged when the buffer is too small.
        while (out[2] === 9) { out = new Float64Array(out[3] * 2); all = api.feed(state, bytes, end, now, out); }
        const used = out[0], next = out[1], error = out[2];
        for (let at = 4; at < used;) {
          const kind = out[at], index = out[at + 1], length = out[at + 2], flags = out[at + 4], views = out[at + 8];
          if (kind >= 20) {
            if (on.retired()) return;
            if (kind >= 40 && kind <= 44) {
              control(kind, all, out, at, bytes);
              at += 14;
            } else at = activity(all, out, at);
            continue;
          }
          let from = out[at + 5], cell = at + 10;
          const id = all.slice(from, from += out[at + 6]);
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
            if (kind === 17) { partial += decoder.write(piece); continue; }
            const line = partial + decoder.end(piece);
            partial = '';
            on.line(line, (flags & 1) === 1);
            continue;
          }
          record(kind, id, parts, view, index, flags);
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
    setup: (words, readOnly, worker) => api.cxSetup(state, words, readOnly, worker),
    beginRun: (thread, names, full) => {
      const g = api.cxBegin(state, prefix, thread, ACTIVITY_LIMIT, names, full);
      if (g > 0) { show([]); agents = []; }
      return g;
    },
    dispatch: g => api.cxDispatch(state, g),
    state: g => api.cxState(state, g),
    end: g => api.cxEnd(state, g),
    refuse: (g, key, reason, full) => api.cxRefuse(state, g, key, reason, full),
    decide: (g, key, decision) => api.cxDecide(state, g, key, decision),
    toolDone: (g, key, ticket, success, threw) => api.cxToolDone(state, g, key, ticket, success, threw),
    steerCheck: (g, blank, attached, bytes) => api.cxSteerCheck(state, g, blank, attached, bytes),
    steer: (g, control, id) => api.cxSteer(state, g, control, id),
    steerDone: (g, ticket) => api.cxSteerDone(state, g, ticket),
    complete: (g, status, finalError, running) => api.cxComplete(state, g, status, finalError, running),
    expire: (g, finalError, running) => api.cxExpire(state, g, finalError, running),
    stop: g => api.cxStop(state, g),
    interrupt: (g, control) => api.cxInterrupt(state, g, control),
    begin: thread => { show([]); agents = []; api.begin(state, prefix, thread, ACTIVITY_LIMIT); },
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
    item: (method, params) => acts(out => api.item(state, Buffer.from(JSON.stringify({ method, params })), Date.now(), out)),
    due: row => acts(out => api.due(state, row, Date.now(), out)),
    endTexts: () => acts(out => api.endTexts(state, Date.now(), out)),
    child: (id, parent, model, effort) => acts(out => api.child(state, id, parent, model, effort, Date.now(), out)),
    answer: (id, text) => acts(out => api.answer(state, id, text, Date.now(), out)),
    claim: id => api.claim(state, id),
    checkItem: id => { if (api.full(state, id)) throw itemsOverLimit(); },
    fileChanges: id => { const changes = api.edit(state, id); return changes ? JSON.parse(changes) : undefined; },
    editedPaths: () => {
      let out = new Float64Array(256);
      let all = api.edited(state, out);
      if (out[2] === 9) { out = new Float64Array(out[3]); all = api.edited(state, out); }
      let from = 0;
      return Array.from({ length: out[4 + 9] }, (_, i) => all.slice(from, from += out[18 + i]));
    },
  };
}
