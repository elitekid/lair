import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { engineText, type EngineLanguage } from '../shared/engine-text';
import { BROWSER_RESULT_TEXT as R } from '../shared/engine-text-browser-results';
import { BROWSER_TOOL_TEXT as T } from '../shared/engine-text-browser';
import type { BrowserAction, PageAccess } from '../shared/preview-agent';
import type { BrowserCallReply } from './browser-call-result';
import { parseBrowserArgs } from './browser-tools';

export interface BrowserRunDeps {
  language: EngineLanguage;
  takeGuide?(): string;
  /** Use the full single-call path per step, waiting for a human response if approval opens. */
  call(tool: string, action: BrowserAction, signal: AbortSignal): Promise<BrowserCallReply>;
}

export const STOP_ACCESS: ReadonlySet<PageAccess> = new Set(['blocked', 'challenge', 'login', 'rate_limited']);
const ACTION_LIMIT = 100;
const IDLE_MS = 10_000;
const OUTPUT_BYTES = 6000;
const REPLY_BYTES = 9900;
const operations = {
  open: 'open', goto: 'navigate', read: 'read', click: 'click', fill: 'fill',
  type: 'type', press: 'press', wait: 'wait', gone: 'wait',
} as const;
type Method = keyof typeof operations;
type Args = Record<string, unknown>;
const object = (value: unknown): value is Args => !!value && typeof value === 'object' && !Array.isArray(value);

function field(target: Args, value: unknown) {
  return Array.isArray(value) ? { ...target, values: value } : { ...target, value: typeof value === 'boolean' ? String(value) : value };
}

// Pick only the documented arguments. Never forward options such as a grant, coordinates or a different tab.
function argumentsOf(name: Method, args: unknown[]): Args | undefined {
  const [a, b] = args;
  const options = object(b) ? b : {};
  switch (name) {
    case 'open': case 'goto': return { url: a };
    case 'read': return a === undefined || a === 'markdown' || a === 'tree' ? { mode: a } : undefined;
    case 'click': {
      const target = typeof a === 'string' ? { text: a } : object(a) ? { ref: a.ref, selector: a.selector } : {};
      return { ...target, nth: options.nth, button: options.button, double: options.double };
    }
    case 'fill': {
      if (args.length === 1 && object(a)) return { fields: Object.entries(a).map(([label, value]) => field({ label }, value)) };
      return { fields: [field(object(a) ? { ref: a.ref } : { label: a }, b)] };
    }
    case 'type': return { text: a, submit: options.submit };
    case 'press': return { key: a };
    case 'wait': case 'gone': return typeof a === 'string' && a ? { text: a, seconds: b, gone: name === 'gone' } : undefined;
  }
}

function clip(text: string, size: number) {
  if (Buffer.byteLength(text) <= size) return text;
  if (size < 3) return '';
  return Buffer.from(text).subarray(0, size - 3).toString().replace(/\uFFFD$/, '') + '…';
}

type Message = { flags: Int32Array; response: number } | { finished: true; error?: string }
  | { method: Method | 'say' | 'tab'; args: unknown[] };

/** A single synchronous caller blocks in the worker. Never wake it on a terminal outcome. */
export async function runBrowserScript(deps: BrowserRunDeps, code: string, tabId: string | undefined, signal: AbortSignal) {
  const { language } = deps;
  let count = 0;
  let tool = 'browser_run';
  let lastReply = '';
  let output = '';
  const events: string[] = [];
  const result = (reason?: string, error?: string) => {
    const guide = deps.takeGuide?.() ?? '';
    const status = reason ? engineText(R.scriptStop, language)(count, tool, reason) : engineText(R.scriptDone, language)(count);
    // The stopped action's body already starts with its result line. Preserve the statement number at the end of a long error.
    const current = engineText(R.scriptCurrent, language)(tabId ?? '—', reason ? '' : clip(lastReply.split('\n', 1)[0], 600));
    const failure = error && Buffer.byteLength(error) > 900 ? clip(error, 800) + error.slice(-32) : error;
    const header = [status, failure, current].filter(Boolean).join('\n');
    const room = REPLY_BYTES - Buffer.byteLength(header + guide) - 3;
    const detail = reason ? clip(lastReply, room) : '';
    const notes = clip(events.join('\n'), room - Buffer.byteLength(detail));
    const said = clip(output, room - Buffer.byteLength(detail + notes));
    return { text: [header, said, notes, detail].filter(Boolean).join('\n') + guide, ...(reason ? { isError: true } : {}) };
  };
  const cancelled = engineText(R.scriptCancelled, language);
  const failed = engineText(R.scriptFailed, language);
  if (signal.aborted) return result(cancelled);
  let worker: Worker;
  try {
    worker = new Worker(join(__dirname, 'browser-script-worker.cjs'), {
      workerData: { code, names: [...Object.keys(operations), 'tab', 'say'], outputBytes: OUTPUT_BYTES },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
  } catch { return result(failed); }

  let done = false;
  let channel: Extract<Message, { flags: Int32Array }>;
  let timer: NodeJS.Timeout;
  let abort: () => void;
  try {
    return await new Promise<ReturnType<typeof result>>(resolve => {
      const end = (reason?: string, error?: string) => {
        if (done) return;
        done = true;
        resolve(result(reason, error));
      };
      abort = () => end(cancelled);
      signal.addEventListener('abort', abort, { once: true });
      const arm = () => setTimeout(() => end(engineText(R.scriptIdle, language)(IDLE_MS / 1000)), IDLE_MS);
      timer = arm();
      const respond = (reply: { value?: unknown; error?: string }) => {
        worker.postMessage(reply);
        Atomics.store(channel.flags, channel.response, 1);
        Atomics.notify(channel.flags, channel.response);
      };
      const receive = async (message: Message) => {
        if (done || signal.aborted) return;
        if ('flags' in message) { channel = message; return; }
        if ('finished' in message) return end(message.error ? failed : undefined, message.error);
        const { method, args } = message;
        if (method === 'say') {
          output = clip(output + (output ? '\n' : '') + args[0], OUTPUT_BYTES);
          return respond({});
        }
        if (method === 'tab') {
          const id = args[0];
          if (typeof id !== 'string' || !id || id.length > 200) return respond({ error: engineText(T.errRunTabId, language) });
          tabId = id;
          return respond({ value: id });
        }
        if (!Object.hasOwn(operations, method)) return end(failed);
        const op = operations[method];
        const input = argumentsOf(method, args);
        if (!input) return respond({ error: engineText(T.errScriptArgs, language)(method) });
        const parsed = parseBrowserArgs(op, { ...input, tabId }, language);
        if ('error' in parsed) return respond({ error: parsed.error });
        if (count >= ACTION_LIMIT) return end(engineText(R.scriptLimit, language)(ACTION_LIMIT));
        clearTimeout(timer);
        count++;
        tool = `browser_${op}`;
        lastReply = '';
        const reply = await deps.call(tool, parsed.action, signal);
        if (done || signal.aborted) return;
        lastReply = reply.text;
        const state = reply.state;
        if (!state?.outcome) return end(engineText(R.scriptUnconfirmed, language));
        tabId = state.tabId ?? tabId;
        const { outcome, pageAccess } = state;
        const caught = state.retryable === true;
        const timedOut = op === 'wait' && outcome === 'timeout';
        const stop = pageAccess && STOP_ACCESS.has(pageAccess) ? pageAccess
          : !caught && !timedOut && outcome !== 'done' && outcome !== 'navigated' ? outcome : undefined;
        for (const event of state.events ?? []) {
          if (!stop || !reply.text.includes(event)) events.push(`${count}. ${event}`);
        }
        if (stop) return end(stop);
        timer = arm();
        if (caught) return respond({ error: reply.text });
        respond({ value: op === 'read' ? reply.text : op === 'wait' ? !timedOut : reply.text.split('\n', 1)[0] });
      };
      worker.on('message', (message: Message) => { void receive(message).catch(() => end(failed)); });
      worker.once('error', () => end(failed));
      worker.once('exit', () => end(failed));
    });
  } finally {
    clearTimeout(timer!);
    signal.removeEventListener('abort', abort!);
    await worker.terminate();
  }
}
