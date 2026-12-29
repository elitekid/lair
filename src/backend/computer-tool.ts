// The computer tool: one call to the desktop per tool call, and the text the model reads.
import { randomUUID } from 'node:crypto';
import { engineText, type EngineLanguage } from '../shared/engine-text';
import { COMPUTER_TOOL_TEXT as T } from '../shared/engine-text-computer';
import { COMPUTER_USE_DEFAULTS, COMPUTER_USE_ENGINES, type ComputerCall, type ComputerCancel, type ComputerResult, type ComputerState, type ComputerUseChoice, type ComputerUseChoices, type ComputerUseEngine, type ComputerUseView } from '../shared/computer-use';
import { computerGuide } from './computer-guide';
import type { AppTool } from './engine-contract';

type Send = (message: ComputerCall | ComputerCancel) => void;
type Request = Pick<ComputerCall, 'sessionId' | 'turnId' | 'attemptId'>;
type Reply = Awaited<ReturnType<AppTool['call']>>;

let sender: Send | null = null;
const waits = new Map<string, (result: ComputerResult) => void>();

/** Bound by runtime.ts on a desktop with a helper (macOS, Windows, Linux on X11). Without it the tool is not offered. */
export function bindComputer(send: Send | null): void { sender = send; }

type ComputerSettings = { readonly computerUse?: ComputerUseChoices };
/** The saved choice with the default applied, whether or not this computer has Lair's tool. */
export function savedComputerChoice(settings: ComputerSettings, engine: ComputerUseEngine): ComputerUseChoice {
  return settings.computerUse?.[engine] ?? COMPUTER_USE_DEFAULTS[process.platform]?.[engine] ?? 'engine';
}
/** The choice in effect for one engine. Without Lair's tool a saved 'lair' behaves as 'engine'. */
export function computerChoice(settings: ComputerSettings, engine: string): ComputerUseChoice {
  if (!(COMPUTER_USE_ENGINES as readonly string[]).includes(engine)) return 'engine';
  const choice = savedComputerChoice(settings, engine as ComputerUseEngine);
  return choice === 'lair' && !sender ? 'engine' : choice;
}
export function computerUseView(settings: ComputerSettings): ComputerUseView {
  return { lair: sender !== null, choices: Object.fromEntries(COMPUTER_USE_ENGINES.map(engine => [engine, computerChoice(settings, engine)])) as ComputerUseView['choices'] };
}

let current: () => ComputerSettings = () => ({});
/** Bound once by the app settings requests so that engine launches read the saved choice. */
export function bindComputerSettings(read: () => ComputerSettings): void { current = read; }
const CODEX_BUNDLED = 'openai-bundled';
/** Codex start arguments that turn off its own desktop computer use for 'lair' and 'off'. The user's config stays untouched. */
export function codexComputerOffArgs(): string[] {
  if (computerChoice(current(), 'codex') === 'engine') return [];
  // Codex plugin ids are name@marketplace.
  return ['computer-use', 'unified-computer-use'].flatMap(name => ['-c', `plugins.${name}@${CODEX_BUNDLED}.enabled=false`]);
}

export function receiveComputerResult(data: unknown): void {
  const result = data as Partial<ComputerResult> | null;
  if (typeof result?.callId === 'string' && typeof result.outcome === 'string') waits.get(result.callId)?.(result as ComputerResult);
}

function exchange(request: Request, input: Pick<ComputerCall, 'app' | 'code' | 'observe' | 'view'>, signal: AbortSignal): Promise<ComputerResult> {
  const callId = randomUUID();
  const ended: ComputerResult = { kind: 'computer-result', callId, outcome: 'ended' };
  const send = sender;
  if (!send || signal.aborted) return Promise.resolve(ended);
  return new Promise(resolve => {
    // No time limit here: a call can stand in line behind another conversation, and the desktop limits each run.
    const onAbort = (): void => {
      finish(ended);
      try { send({ kind: 'computer-cancel', callId }); } catch { /* The desktop frees an unused helper by itself. */ }
    };
    const finish = (result: ComputerResult): void => {
      waits.delete(callId);
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    waits.set(callId, finish);
    signal.addEventListener('abort', onAbort, { once: true });
    try { send({ kind: 'computer-call', callId, ...request, ...input }); } catch { finish(ended); }
  });
}

function stateText(state: ComputerState, language: EngineLanguage): string {
  const scale = state.image && state.image.scale < 1 ? engineText(T.scale, language)(state.image.scale.toFixed(3)) : '';
  return `${engineText(T.state, language)(state.app, state.title, state.size)}${scale}\n${state.tree || engineText(T.noTree, language)}`;
}

/** Antigravity moves a tool reply over 10 KiB into a file, which its model mostly does not open. */
const REPLY_BYTES: Partial<Record<string, number>> = { agy: 10_000 };
const bytes = (text: string) => Buffer.byteLength(text);

/** The whole lines of a text in pieces of at most this many bytes. */
function pieces(text: string, size: number): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const joined = out.length ? `${out[out.length - 1]}\n${line}` : line;
    if (out.length && bytes(joined) <= size) out[out.length - 1] = joined;
    else out.push(line);
  }
  return out;
}

/** Build the tool for one attempt. Undefined where no desktop with a helper is connected. */
export function createComputerTool(request: Request, language: EngineLanguage, engine: string): AppTool | undefined {
  if (!sender) return undefined;
  const limit = REPLY_BYTES[engine] ?? Infinity;
  /** What of the guide has not gone to the model yet. */
  let guide: string[] | undefined;
  /** The user stopped the tool. It stays off until the next request. */
  let off = false;
  const refuse = (text: string): Reply => ({ text, isError: true });
  const mac = process.platform === 'darwin';
  return {
    name: 'computer', description: engineText(mac ? T.description : T.descriptionElsewhere, language),
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      app: { type: 'string', maxLength: 200, description: engineText(mac ? T.app : T.appElsewhere, language) },
      code: { type: 'string', maxLength: 100_000, description: engineText(T.code, language) },
      observe: { type: 'boolean', description: engineText(T.observe, language) },
      view: { type: 'string', maxLength: 64, description: engineText(T.view, language) } } },
    call: async (args, signal) => {
      const app = typeof args.app === 'string' ? args.app.trim() : '';
      const code = typeof args.code === 'string' ? args.code.trim() : '';
      const observe = args.observe === true;
      const view = typeof args.view === 'string' ? args.view.trim() : '';
      if (observe && (app || code)) return refuse(engineText(T.observeAlone, language));
      if (!app && !code && !observe) return refuse(engineText(T.needArgument, language));
      if (off) return refuse(engineText(T.stopped, language));
      const result = await exchange(request, observe ? { observe } : { ...(app ? { app } : {}), ...(code ? { code } : {}), ...(view ? { view } : {}) }, signal);
      if (result.outcome === 'stopped') off = true;
      // Keep what the program reported before it was cut short.
      const before = result.log ? `${result.log}\n\n` : '';
      const closed = result.closed ? engineText(T.closed, language) : '';
      switch (result.outcome) {
        // What was read before the user's stop is not handed on: the stop ends the use of the screen.
        case 'stopped': return refuse(engineText(T.stopped, language));
        case 'ended': return refuse(before + engineText(T.ended, language));
        case 'permission': return refuse(engineText(T.permission, language)(result.missing ?? []));
        case 'failed': return refuse(before + engineText(T.failed, language)(result.error ?? '') + (closed && `\n\n${closed}`));
        case 'discarded': return refuse(closed || engineText(T.discarded, language));
        case 'ran': break;
      }
      if (result.unfinished !== undefined) return refuse(before + engineText(T.unfinished, language));
      // Room is left beside a piece of the guide for the window and what the program said.
      guide ??= pieces(computerGuide(result.systemLanguage ?? 'English', process.platform), limit - 1500);
      const parts: string[] = [];
      const piece = guide.shift();
      if (piece !== undefined) parts.push(piece);
      if (result.log) parts.push(result.log);
      if (result.done !== undefined) parts.push(`done: ${result.done}`);
      else if (code && !result.log) parts.push(engineText(T.noDone, language));
      const after: string[] = [];
      if (result.view) after.push(engineText(T.next, language)(result.view));
      if (closed) after.push(closed);
      // The window comes with the last piece of the guide, cut to what is left.
      const state = guide.length ? undefined : result.state;
      if (guide.length) after.unshift(engineText(T.moreGuide, language));
      if (state) {
        const text = stateText(state, language);
        const room = limit - bytes([...parts, ...after].join('\n\n')) - 200;
        parts.push(bytes(text) <= room ? text : `${pieces(text, Math.max(room, 0))[0]}\n… more: the list is cut off here; all(role) reads the whole window`);
      }
      parts.push(...after);
      const image = state?.image;
      return { text: parts.join('\n\n'), ...(image ? { images: [{ data: image.data, mimeType: image.type }] } : {}) };
    },
  };
}
