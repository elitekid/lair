import { isAbsolute, join, relative } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { wire, WireError } from '../shared/i18n/wire';
import type { Activity, FileChangeSummary, DelegationToolFailure, WorkerActivityKind } from '../shared/contracts';
import { DELEGATION_ACTIVITY_OUTPUT_MAX, DELEGATION_ACTIVITY_TARGET_MAX } from '../shared/delegation-types';
import { ACTIVITY_LIMIT, WORKER_PARTIAL_REPLY_MAX, type WorkerInput, type EngineWebEvent } from './engine-contract';

/** Opaque reader state owned by the native module. */
type State = object;
export interface AgyOutcomeRecord {
  found: boolean; failed: boolean; resume: boolean; conversation: string; model: string; changed: boolean; reply: string;
  status: string; error: string; object: boolean; denied: { action: string; displayName: string }[];
  input: number; output: number; cached: number;
  checkpoint: { input: number; output: number; thinking: number; cached: number };
}
export interface AcpTool {
  id: string; name: string; kind: string; title: string; status: string; raw: string; locations: string; content: string;
  kiro: string; identity: string; metaTool: string; metaSnake: string; metaName: string; path: string; diff: string; hunks: string;
  output: string; mcp: string; exitCode: string; grep: string; variant: string; url: string; fallback: string; action: string;
  landed: string; http: string; named: boolean; titled: boolean; asks: boolean; search: boolean; web: boolean; fetch: boolean;
  declined: boolean; started: number;
}
export type AcpBatch = {
  row: AcpTool; actions: ('activity' | 'drop' | 'stop' | 'notice' | 'web' | 'files')[]; fresh: boolean;
  kind: Activity['kind']; action: '' | 'read' | 'search' | 'list'; status: Activity['status'];
};
type AcpPatch = Omit<AcpTool, 'declined' | 'started' | 'grep' | 'path' | 'diff' | 'hunks'> & {
  idWidth: number; hasKind: boolean; hasStatus: boolean; hasTitle: boolean; located: string; actionUrl: string; actionCode: string;
  parts: { path: string; diff: string; hunks: string; output: string }[];
};
type AcpEdit = { before: string; after: string };
type AcpWorkerInput = {
  id: string; idWidth: number; kind: string; action: string; title: string; titled: boolean; name: string; unapproved: string; status: string;
  target: string; output: string; badExit: boolean; activity: boolean; issue: string; launch: boolean; problem: boolean; unknown: string;
};
type AcpWorkerEvent = {
  state: 'started' | 'ok' | 'error' | 'launch' | 'unapproved'; kind: WorkerActivityKind; title: string; tool: string;
  target: string; output: string; truncated: boolean;
};
type GkPermission = {
  request: string; session: string; tool: string; width: number; commandWidth: number; name: string; app: string; kind: string;
  server: string; identity: string; priorServer: string; priorName: string;
};
export type GkOutcome = 'success' | 'interrupted' | 'violation' | 'length' | 'refused' | 'cancelled' | 'declined';
export type ClaudeSend = { code: number; head: string; tail: string };
interface EngineEvents {
  gkDispatch(s: State, session: string, mode: string, shell: string, names: string[], relays: string[]): void;
  gkEnd(s: State): void;
  gkDispatched(s: State): boolean;
  gkStopping(s: State): boolean;
  gkStop(s: State, session: string, violation: boolean): { action: 'ignore' | 'unsent' | 'cancel'; line: string };
  gkJudge(s: State, answered: boolean, reason: string): GkOutcome;
  gkUnsupported(request: string, message: string): string;
  gkPermission(s: State, p: GkPermission, options: { kind: string; id: string }[], candidates: string[]): {
    action: 'reply' | 'ask' | 'file' | 'shell' | 'read' | 'write'; ticket: number; line: string;
  };
  gkDecide(s: State, request: string, ticket: number, decision: string): string;
  acpStart(grok: boolean, worker: boolean, room: number, limit: number, target: number, tail: number): State;
  acpStream(s: State, kind: number, body: string, title: string, trimmed: string, now: number): {
    end: number; delta: string; row: number; id: string; title: string; detail: string; started: number; done: boolean; truncated: boolean;
  };
  acpUpdate(s: State, patch: AcpPatch, fresh: boolean, now: number, issue: string, launch: boolean): AcpBatch;
  acpTool(s: State, id: string): AcpTool | null;
  acpActivity(s: State, id: string, fresh: boolean): number;
  acpWorker(s: State, event: AcpWorkerInput, now: number, forms: string[]): AcpWorkerEvent[];
  acpFailure(s: State, tool: string, stage: string, kind: string, message: string, now: number, forms: string[]): void;
  acpFailures(s: State): (Omit<DelegationToolFailure, 'at'> & { at: number })[];
  acpReply(s: State, end: number): string;
  acpPartial(s: State, limit: number, forms: string[]): string;
  acpDecision(s: State, id: string): number;
  acpDecide(s: State, id: string, decision: number): void;
  acpRejected(s: State): boolean;
  acpNotice(s: State): boolean;
  acpDisplay(raw: string, policy: { name: string; key: string }[]): string;
  acpMask(body: string, forms: string[]): string;
  acpStat(edits: AcpEdit[], trim: boolean): { added: number; removed: number };
  acpFile(s: State, path: string, kind: string, created: boolean, edits: AcpEdit[]): void;
  acpChanges(s: State): { changes: FileChangeSummary[]; dropped: number };
  acpContext(s: State, used: number, size: number): void;
  acpUsage(s: State): { tokens: number; max: number } | null;
  agyFeed(state: State, bytes: Uint8Array, from: number, now: number, end: boolean, out: Float64Array): string;
  agyBegin(state: State, worker: boolean, files: boolean, thread: string, limit: number, partial: number): void;
  agyOutcome(state: State, partial: boolean, advance: boolean, compact: boolean): AgyOutcomeRecord;
  agyDecline(state: State, out: Float64Array): string;
  agyEmpty(state: State): boolean;
  agyOverflow(state: State): boolean;
  replyPrefix(state: State, end: number): string;
  start(limit: number, total: number, mode: number): State;
  auxBegin(state: State, request: string, init: string, report: boolean, channel: boolean, activities: boolean, answers: boolean, partial: number, target: number, output: number): void;
  auxPhase(state: State): number;
  auxPath(state: State, lead: string, path: string, rel: string, absolute: boolean): string;
  auxDefer(state: State, bytes: Uint8Array, from: number): void;
  auxStop(state: State, child: boolean): void;
  auxFinish(state: State, out: Float64Array): string;
  configure(state: State, id: string, ignore: boolean, skipThought: boolean): void;
  resetThought(state: State): void;
  crSetup(state: State, tools: string, words: string[]): void;
  crBegin(state: State, request: string, relays: string[], names: string[], room: number, scoped: boolean): number;
  crState(state: State, generation: number): number;
  crEnd(state: State, generation: number): number;
  crPrompt(state: State, generation: number, thread: string, text: string): ClaudeSend;
  crUnsent(state: State, generation: number): void;
  crSteerCheck(state: State, generation: number, id: string, text: string, attached: boolean): number;
  crSteer(state: State, generation: number, id: string, thread: string, text: string, attached: boolean, notice: string, extra: number): ClaudeSend;
  crSteerSent(state: State, generation: number, id: string): void;
  crDecide(state: State, generation: number, id: string, decision: number, answers: string, message: string, full: boolean): ClaudeSend;
  crToolDone(state: State, generation: number, id: string, ticket: number): ClaudeSend;
  crStop(state: State, generation: number): number;
  crJudge(state: State, generation: number, success: boolean, completed: boolean): number;
  crInterrupt(state: State, generation: number, control: string, expired: boolean): ClaudeSend;
  markStarted(state: State): void;
  feed(state: State, bytes: Uint8Array, from: number, fresh: number, end: boolean, out: Float64Array): string;
  streamLine(state: State, bytes: Uint8Array, out: Float64Array): string;
  mask(state: State, form: string, first: boolean): void;
  notice(state: State): number;
  changes(state: State, out: Float64Array): string;
  settle(state: State, text: string, out: Float64Array): string;
  latest(state: State): string;
  complete(state: State, last: string, out: Float64Array): string;
}
const EXPORTS: (keyof EngineEvents)[] = [
  'gkDispatch', 'gkEnd', 'gkDispatched', 'gkStopping', 'gkStop', 'gkJudge', 'gkUnsupported', 'gkPermission', 'gkDecide',
  'acpStart', 'acpStream', 'acpUpdate', 'acpTool', 'acpActivity', 'acpWorker', 'acpFailure', 'acpFailures',
  'acpReply', 'acpPartial', 'acpDecision', 'acpDecide', 'acpRejected', 'acpNotice', 'acpMask', 'acpDisplay',
  'acpStat', 'acpFile', 'acpChanges', 'acpContext', 'acpUsage',
  'start', 'agyFeed', 'agyBegin', 'agyOutcome', 'agyDecline', 'agyEmpty', 'agyOverflow', 'replyPrefix', 'auxBegin', 'auxPhase', 'auxPath', 'auxDefer', 'auxStop', 'auxFinish', 'configure', 'resetThought',
  'crSetup', 'crBegin', 'crState', 'crEnd', 'crPrompt', 'crUnsent', 'crSteerCheck', 'crSteer', 'crSteerSent', 'crDecide', 'crToolDone', 'crStop', 'crInterrupt', 'crJudge',
  'markStarted', 'feed', 'streamLine', 'mask', 'notice', 'changes', 'settle', 'latest', 'complete'];

let loaded: EngineEvents | undefined;
/** Engine output readers (native/engine-events), compiled into the checkpoints module. Throw if missing or incompatible. No TypeScript fallback. */
export function engineEvents(): EngineEvents {
  if (loaded) return loaded;
  const file = join(__dirname, '../documents/native', `checkpoints-${process.platform}-${process.arch}.node`);
  const api: EngineEvents = require(file);
  if (EXPORTS.some(name => typeof api[name] !== 'function')) throw new Error(`Invalid checkpoints module ${file}`);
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

type AuxOptions = {
  reportCost: boolean;
  end(): void;
} & ({
  mode: 'worker';
  channel: boolean;
  directory: string;
  onActivity: WorkerInput['onActivity'];
  onAnswer: WorkerInput['onAnswer'];
  control(id: string, request: Record<string, unknown>): void;
  over(error: Error): void;
} | {
  mode: 'summary' | 'compact';
  requestId: string;
  initId: string;
  dispatch(): void;
  control(id: string, tool: boolean): void;
});

const AUX_KINDS = ['other', 'command', 'read', 'search', 'list', 'edit', 'web', 'web', 'other', 'other', 'edit'] as const;

/** Convert the failure selected by aux_finish into the original localized error. */
function auxError(code: number, reason: string): Error | undefined {
  switch (code) {
    case 2: return new WireError(reason ? wire('wireEngine.worker.failed', { reason }) : wire('wireEngine.worker.failedNoReason'), `위임 작업이 실패했어. ${reason || '실패'}`);
    case 3: return new WireError(wire('wireEngine.claude.initRefused', { reason }), `Claude Code가 초기화를 거절했어. ${reason}`.trim());
    case 4: return new WireError(wire('wireEngine.compaction.errorPrefix', { reason }), `Claude 오류: ${reason}`);
    case 5: return new WireError(wire('wireEngine.compaction.summaryEmpty', { engine: 'Claude' }), 'Claude가 요약 글 없이 끝났습니다.');
    case 6: return new WireError(wire('wireEngine.compaction.notEnough'), '줄일 만큼 대화가 쌓이지 않았어.');
    case 7: return new WireError(wire('wireEngine.compaction.noReason'), 'Claude가 이유를 알리지 않았어.');
    case 8: {
      const suffix = reason ? ` ${reason}` : '';
      return new WireError(wire('wireEngine.compaction.noSignal', { reason: suffix }), `Claude가 줄였다는 신호 없이 끝났어.${suffix}`);
    }
    case 9: return new WireError(wire('wireEngine.compaction.summaryNoReason'), `Claude 오류: ${reason}`);
  }
}

/** A stats record is adjacent to an answer or final outcome. */
function auxStats(out: Float64Array, at: number, all: string, from: number) {
  const models: string[] = [];
  for (let i = 0; i < out[at + 6]; i++) models.push(all.slice(from, from += out[at + 12 + i]));
  const usage = out[at + 8] < 0 ? null : {
    inputTokens: out[at + 8], cachedInputTokens: out[at + 9] < 0 ? null : out[at + 9], outputTokens: out[at + 10],
    ...(out[at + 11] >= 0 ? { cacheWriteTokens: out[at + 11] } : {}),
  };
  return { usage, ...(models.length ? { models } : {}), ...(out[at + 1] >= 0 ? { costUsd: out[at + 1] } : {}) };
}

/** Feed the original buffer again at the returned offset after synchronous process actions. */
export function claudeAuxReader(options: AuxOptions) {
  const api = engineEvents();
  const worker = options.mode === 'worker';
  const state = api.start(8 * 1024 * 1024, worker ? 0 : 64 * 1024 * 1024, worker ? 6 : options.mode === 'summary' ? 7 : 8);
  api.auxBegin(state, worker ? '' : options.requestId, worker ? '' : options.initId, options.reportCost,
    !worker || options.channel, worker && Boolean(options.onActivity), worker && Boolean(options.onAnswer),
    WORKER_PARTIAL_REPLY_MAX, DELEGATION_ACTIVITY_TARGET_MAX, DELEGATION_ACTIVITY_OUTPUT_MAX);

  function deliver(all: string, out: Float64Array): void {
    let from = 0;
    const next = (width: number) => all.slice(from, from += width);
    for (let at = 4; at < out[0]; at += 12 + out[at + 6]) {
      const kind = out[at], index = out[at + 1];
      if (kind === 30 && !worker) options.dispatch();
      else if (kind === 31) {
        const id = next(out[at + 2]);
        // Only the opaque worker approval payload crosses as JSON. The stream envelope stays native.
        if (worker) options.control(id, JSON.parse(next(out[at + 3])));
        else options.control(id, Boolean(index));
      } else if (kind === 32) options.end();
      else if (worker && kind === 35) {
        const reply = next(out[at + 2]);
        at += 12;
        options.onAnswer?.({ reply, ...auxStats(out, at, all, from) });
      } else if (worker && (kind === 33 || kind === 34)) {
        const id = next(out[at + 2]), tool = next(out[at + 3]), text = next(out[at + 4]);
        const activity = { id, tool, kind: AUX_KINDS[index] };
        if (kind === 33) {
          const prefix = next(out[at + 5]);
          let target = prefix;
          if (out[at + 6]) {
            const path = next(out[at + 12]), rel = relative(options.directory, path);
            target = api.auxPath(state, prefix, path, rel, isAbsolute(rel));
          }
          options.onActivity?.({ ...activity, title: text, state: 'started', ...(target ? { target } : {}) });
        } else {
          const mask = out[at + 7];
          options.onActivity?.({ ...activity, title: tool, state: mask & 1 ? 'error' : 'ok',
            ...(text ? { outputTail: text } : {}), ...(mask & 2 ? { outputTruncated: true as const } : {}) });
        }
      }
    }
  }

  function read(bytes: Buffer, end: boolean): void {
    withRecords(records => {
      let out = records, from = 0, fresh = bytes.length;
      for (;;) {
        const all = api.feed(state, bytes, from, fresh, end, out);
        fresh = 0;
        from = out[1];
        const error = out[2];
        if (error === 10) {
          out = new Float64Array(out[3]);
          if (from === -1) { bytes = NOTHING; from = 0; }
          continue;
        }
        if (out[0] > 4) {
          try { deliver(all, out); }
          catch (cause) { if (from > 0) api.auxDefer(state, bytes, from); throw cause; }
        }
        if (error === 3) throw new WireError(wire('wireEngine.compaction.outputLimit'), 'Claude 출력이 처리 한도를 넘었어.');
        if (error === 2 && worker) return options.over(new WireError(wire('wireEngine.worker.lineOverLimit'), '위임 작업 응답 한 줄이 처리 한도를 넘었어.'));
        if (error === 2) {
          if (from > 0) api.auxDefer(state, bytes, from);
          throw new WireError(wire('wireEngine.compaction.lineLimit'), 'Claude 응답 한 줄이 처리 한도를 넘었어.');
        }
        if (error) throw new Error(`engine-events failed with code ${error}`);
        if (!from) return;
        if (from === -1) { bytes = NOTHING; from = 0; }
      }
    });
  }

  return {
    feed: (bytes: Buffer) => read(bytes, false),
    flush: () => read(NOTHING, true),
    phase: () => api.auxPhase(state),
    dispatched: () => api.markStarted(state),
    stop: (child = false) => api.auxStop(state, child),
    finish: () => withRecords(out => {
      const all = api.auxFinish(state, out);
      if (out[2]) throw new Error(`engine-events failed with code ${out[2]}`);
      const status = out[5], text = all.slice(0, out[6]), partialReply = all.slice(out[6], out[6] + out[7]);
      const stats = auxStats(out, 16, all, out[6] + out[7]);
      return {
        status, text, partialReply, error: auxError(status, text), stats,
        calls: out[23] >= 0 ? { modelCalls: out[23] } : {},
        totals: {
          ...(out[12] >= 0 ? { preTokens: out[12] } : {}), ...(out[13] >= 0 ? { postTokens: out[13] } : {}),
          ...(out[14] >= (options.mode === 'summary' ? 1 : 0) ? { durationMs: out[14] } : {}),
          ...(out[15] ? { summaryTail: { chars: out[15], i18n: wire('wireEngine.compaction.summaryTruncated') } } : {}),
          ...(stats.costUsd !== undefined ? { costTotalUsd: stats.costUsd } : {}),
        },
      };
    }),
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
  approval(kind: number, id: string, tool: string, itemId: string | undefined, request: Record<string, unknown>): void;
  appTool(ticket: number, id: string, name: string, args: Record<string, unknown>): void;
  cancel(id: string): void;
  message(kind: number, id: string, stopping: boolean): void;
  /** status 5 asks for judge after the steered events are delivered. */
  result(status: number, success: boolean, completed: boolean, message: Record<string, unknown> | undefined, steered: string[]): void;
  interrupt(): void;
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
  begin(handlers: ClaudeStreamHandlers, request: string, relays: string[], names: string[], scoped: boolean): number;
  state(generation: number): number;
  finish(generation: number): number;
  prompt(generation: number, thread: string, text: string): ClaudeSend;
  unsent(generation: number): void;
  steerCheck(generation: number, id: string, text: string): number;
  steer(generation: number, id: string, thread: string, text: string, attached: boolean, notice: string, extra: number): ClaudeSend;
  steerSent(generation: number, id: string): void;
  decide(generation: number, id: string, decision: number, answers?: string, message?: string, full?: boolean): ClaudeSend;
  toolDone(generation: number, id: string, ticket: number): ClaudeSend;
  stop(generation: number): number;
  judge(generation: number, success: boolean, completed: boolean): number;
  interrupt(generation: number, control: string, expired: boolean): ClaudeSend;
  /** Read stdout bytes. */
  feed(bytes: Buffer): void;
  /** Read a last line without a newline. */
  flush(): void;
  /** Read a stream event or a message that came back as a raw line because of a repeated type key. */
  stream(line: string): void;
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
export function claudeEventReader(limit: number, line: (text: string) => void, retired: () => boolean, keys: { count(): number; forms(): string[] },
  tools: string, words: string[], write: (text: string) => void): ClaudeEventReader {
  const api = engineEvents();
  const state = api.start(limit, 0, 0);
  api.crSetup(state, tools, words);
  let on: ClaudeStreamHandlers | undefined;
  /** The visible reply. Fragments extend it. */
  let shown = '';
  const long = longLine();
  /** Registered keys that native code knows. */
  let masked = 0;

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
  function report(to: ClaudeStreamHandlers, all: string, from: number, out: Float64Array, at: number, bytes: Buffer): void {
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
    else if (kind === 40) {
      if (index === -1) throw new WireError(wire('wireEngine.claude.duplicateApproval'), '같은 Claude 승인 요청이 다시 도착했어.');
      to.approval(index, first, second, third || undefined, JSON.parse(fourth));
    } else if (kind === 41) to.appTool(index, first, second, JSON.parse(third));
    else if (kind === 42) to.cancel(first);
    else if (kind === 43) to.message(index, first, Boolean(mask & 1));
    else if (kind === 45) {
      const offset = out[at + 8];
      const raw = offset < 0 ? first : bytes.toString('utf8', offset, offset + out[at + 9]);
      to.result(index, Boolean(mask & 1), Boolean(mask & 2), offset === -2 ? undefined : JSON.parse(raw), parts);
    } else if (kind === 46) to.interrupt();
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
        at += 12;
        if (text !== undefined) line(text);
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
      if (on === to) {
        if (kind === 44) write(all.slice(from, from + out[at + 2]));
        else if (to) report(to, all, from, out, at, bytes);
      }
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
        deliver(all, out, bytes);
      } while ((from || again) && !retired());
    });
  }

  return {
    begin: (handlers, request, relays, names, scoped) => {
      const generation = api.crBegin(state, request, relays, names, ACTIVITY_LIMIT, scoped);
      if (generation) { on = handlers; shown = ''; }
      return generation;
    },
    state: generation => api.crState(state, generation),
    finish: generation => {
      const flags = api.crEnd(state, generation);
      if (flags >= 0) { on = undefined; shown = ''; }
      return flags;
    },
    prompt: (generation, thread, text) => api.crPrompt(state, generation, thread, text),
    unsent: generation => api.crUnsent(state, generation),
    steerCheck: (generation, id, text) => api.crSteerCheck(state, generation, id, text, true),
    steer: (generation, id, thread, text, attached, notice, extra) => api.crSteer(state, generation, id, thread, text, attached, notice, extra),
    steerSent: (generation, id) => api.crSteerSent(state, generation, id),
    decide: (generation, id, decision, answers = '', message = '', full = false) => api.crDecide(state, generation, id, decision, answers, message, full),
    toolDone: (generation, id, ticket) => api.crToolDone(state, generation, id, ticket),
    stop: generation => api.crStop(state, generation),
    judge: (generation, success, completed) => api.crJudge(state, generation, success, completed),
    interrupt: (generation, control, expired) => api.crInterrupt(state, generation, control, expired),
    feed: bytes => read(bytes, false),
    flush: () => read(NOTHING, true),
    stream: text => withRecords(records => {
      const bytes = Buffer.from(text);
      let out = records, all = api.streamLine(state, bytes, out);
      if (out[2] === 10) { out = new Float64Array(out[3]); all = api.streamLine(state, bytes, out); }
      deliver(all, out);
    }),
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
