// Computer use on this Mac: one conversation at a time, others wait their turn; one helper process for as long as it is in use.
import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { COMPUTER_PERMISSION_WAIT_MS, type ComputerCall, type ComputerCancel, type ComputerPermission, type ComputerResult } from '../../shared/computer-use';
import type { BrowserCancel } from '../../shared/preview-agent';
import { startHelper, type HelperCommand, type ComputerHelper, type HelperRun } from './helper';
import { createIndicator } from './indicator';
import { waitForPermissions } from './permission';

/** Free the helper and its screen reading after this long without a call. Another conversation can then use it. */
const IDLE_MS = 60_000;

type Reply = Omit<ComputerResult, 'kind' | 'callId'>;
interface Use {
  attemptId: string;
  helper: ComputerHelper | null;
  /** Aborted when the user presses Stop, the request ends or the app quits. */
  over: AbortController;
  /** Calls of one request run one after another. */
  queue: Promise<unknown>;
  /** Calls received and not answered yet. */
  open: number;
  running: string | null;
  /** Calls the engine withdrew before they finished. */
  withdrawn: Set<string>;
  /** Goes up when a call fails or is cut: calls that came in before its reply were written without it. */
  round: number;
  /** The app the helper last worked in. */
  app?: string;
  idle?: NodeJS.Timeout;
}

export interface ComputerCallDeps {
  post(result: ComputerResult): void;
  openPermission(which: ComputerPermission): void;
  log(line: string): void;
}

export function createComputerCalls(deps: ComputerCallDeps) {
  const folder = join(__dirname, '../computer-use');
  // macOS has its own helper and asks for permissions. Elsewhere the app's own executable runs the runner as Node.
  const mac = process.platform === 'darwin';
  const command: HelperCommand = mac ? { file: join(folder, 'helper'), args: [], env: {} }
    : { file: process.execPath, args: [join(folder, 'runner.cjs')], env: { ELECTRON_RUN_AS_NODE: '1' } };
  let use: Use | null = null;
  /** Requests whose user pressed Stop. Cleared when the request ends. */
  const off = new Set<string>();
  /** Calls of other requests, answered once the tool is free. */
  let waiting: ComputerCall[] = [];
  /**
   * Requests whose last look no longer holds, until they end. view: what the next call with app or code has to
   * pass back. closed: whether an input arrived is not known, so there is no such call any more.
   */
  const doubts = new Map<string, { view?: string; closed?: boolean; app?: string }>();
  function doubt(attemptId: string, closed: boolean, app?: string): void {
    // An ended request has no next call to hold back.
    if (finished.has(attemptId)) return;
    const held = doubts.get(attemptId);
    doubts.set(attemptId, { closed: closed || !!held?.closed, app: app ?? held?.app });
  }
  /** Ended requests. An engine can still send a call while it shuts down. */
  const finished = new Set<string>();
  /** The last helper gives apps their settings back while it exits. The next one starts after that. */
  let leaving: Promise<void> = Promise.resolve();

  const indicator = createIndicator({
    stop: () => {
      if (!use) return;
      off.add(use.attemptId);
      // Stop means stop operating this Mac, so the calls in line end too.
      for (const message of waiting.splice(0)) { off.add(message.attemptId); deps.post({ kind: 'computer-result', callId: message.callId, outcome: 'stopped' }); }
      release(use);
    },
    openSettings: deps.openPermission, log: deps.log });

  function release(target: Use): void {
    if (use !== target) return;
    use = null;
    clearTimeout(target.idle);
    target.over.abort();
    target.helper?.close();
    indicator.hide();
    waiting.splice(0).forEach(call);
  }

  async function run(target: Use, call: ComputerCall, round: number): Promise<Reply> {
    const ended = (): Reply => ({ outcome: off.has(call.attemptId) ? 'stopped' : 'ended' });
    const over = (): boolean => target.over.signal.aborted || target.withdrawn.has(call.callId);
    const closed = (): Pick<Reply, 'closed'> => doubts.get(call.attemptId)?.closed ? { closed: true } : {};
    const look = call.observe === true;
    let log = '';
    let result: HelperRun | undefined;
    let sent = false;
    /** Calls in line were written without this one's reply. */
    let spoils = false;
    /** The next call with app or code has to show that it was written from this reply. */
    const marked = (reply: Reply): Reply => {
      const held = doubts.get(call.attemptId);
      if (held && !held.closed) held.view = randomUUID().slice(0, 8);
      return { ...reply, ...(held?.view ? { view: held.view } : {}), ...closed() };
    };
    try {
      // A Stop, the request's end or a withdrawal answers first.
      if (off.has(call.attemptId) || finished.has(call.attemptId) || target.withdrawn.has(call.callId)) return ended();
      // A look only reads, so it is run however old it is.
      if (!look && round !== target.round) return { outcome: 'discarded', ...closed() };
      if (over()) return ended();
      const held = doubts.get(call.attemptId);
      if (held && !look) {
        if (held.closed || !call.view || call.view !== held.view) return { outcome: 'discarded', ...closed() };
        delete held.view;
      }
      target.running = call.callId;
      clearTimeout(target.idle);
      if (!target.helper) {
        const missing = !mac ? [] : await waitForPermissions(join(folder, 'permission'), COMPUTER_PERMISSION_WAIT_MS, target.over.signal, names => {
          if (!target.over.signal.aborted) indicator.show({ kind: 'permission', missing: names });
        });
        if (over()) return ended();
        if (missing.length) { release(target); return { outcome: 'permission', missing }; }
        indicator.show({ kind: 'working', app: call.app ?? '' });
        await leaving;
        if (over()) return ended();
        const helper = startHelper(command, () => { if (target.helper === helper) target.helper = null; });
        target.helper = helper;
        leaving = helper.exited;
        await helper.ready;
        if (over()) return ended();
      } else if (call.app) indicator.show({ kind: 'working', app: call.app });
      const helper = target.helper;
      if (!look) {
        if (call.app) target.app = call.app;
        sent = true;
        result = await helper.run(`${call.app ? `open(${JSON.stringify(call.app)});\n` : ''}${call.code ?? ''}`);
        log = result.log;
        if (over()) {
          // Withdrawn after it may have acted: whether the input arrived is not known.
          if (target.withdrawn.has(call.callId)) doubt(call.attemptId, result.acted, target.app);
          return { ...ended(), log };
        }
        spoils = !!(result.halted || result.failed);
        if (result.halted) doubt(call.attemptId, result.halted === 'uncertain', target.app);
      }
      const language = new Intl.DisplayNames(['en'], { type: 'language' }).of(app.getPreferredSystemLanguages()[0] ?? 'en');
      const reply: Reply = { outcome: 'ran', log, ...(language ? { systemLanguage: language } : {}) };
      if (result?.done !== undefined) return marked({ ...reply, done: result.done });
      if (result?.unfinished !== undefined) return marked({ ...reply, unfinished: result.unfinished });
      // A look always carries the picture: without it the next call is often only a see().
      const state = await helper.state(look || result?.see || log.includes('ERROR') ? 'yes' : 'auto', look || !!result?.halted, look ? doubts.get(call.attemptId)?.app : undefined);
      if (over()) {
        // The model does not get this look, so it has not seen what the program did.
        if (target.withdrawn.has(call.callId)) doubt(call.attemptId, false, target.app);
        return { ...ended(), log };
      }
      // The helper answers with a size of 0x0 when it has no app to work in.
      if (state.size !== '0x0') target.app = state.app;
      indicator.show({ kind: 'working', app: state.size === '0x0' ? '' : state.app,
        ...(result?.halted === 'uncertain' ? { shared: 'checking' } : state.size === '0x0' ? {} : { shared: state.image ? 'image' : 'text' }) });
      return marked({ ...reply, state });
    } catch (error) {
      // Without the program's result, whether its input arrived is not known. With it, only the look is missing.
      if (sent && !target.over.signal.aborted) doubt(call.attemptId, !result && !!call.code, target.app);
      if (over()) return { ...ended(), log };
      spoils = sent;
      // Start over with a new helper on the next call.
      release(target);
      const reason = error instanceof Error ? error.message : String(error);
      deps.log(`computer use failed · ${reason}`);
      return { outcome: 'failed', log, error: reason, ...closed() };
    } finally {
      // Only now: a call that came in while the window was read was written without this reply too.
      if (spoils) target.round += 1;
      target.running = null;
      target.withdrawn.delete(call.callId);
      target.open -= 1;
      clearTimeout(target.idle);
      if (use === target) target.idle = setTimeout(() => { if (!target.open) release(target); }, IDLE_MS);
    }
  }

  function call(message: ComputerCall): void {
    const post = (reply: Reply): void => deps.post({ kind: 'computer-result', callId: message.callId, ...reply });
    if (off.has(message.attemptId)) { post({ outcome: 'stopped' }); return; }
    if (finished.has(message.attemptId)) { post({ outcome: 'ended' }); return; }
    if (use && use.attemptId !== message.attemptId) { waiting.push(message); return; }
    const target = use ??= { attemptId: message.attemptId, helper: null, over: new AbortController(), queue: Promise.resolve(), open: 0, running: null, withdrawn: new Set(), round: 0 };
    target.open += 1;
    const round = target.round;
    target.queue = target.queue.then(() => run(target, message, round)).then(post).catch(error => deps.log(`computer use reply failed · ${String(error)}`));
  }

  /** The engine withdrew one call. */
  function cancel(message: ComputerCancel): void {
    waiting = waiting.filter(item => item.callId !== message.callId);
    if (!use) return;
    use.withdrawn.add(message.callId);
    if (use.running !== message.callId) return;
    // A wait for permissions has no helper to stop.
    if (use.helper) use.helper.abort(); else release(use);
  }

  /** browser-cancel without a call ID marks the stop or end of a whole request. 'user' stops only the preview browser. */
  function requestEnded(message: BrowserCancel): void {
    if (message.callId || message.reason === 'user') return;
    off.delete(message.attemptId);
    doubts.delete(message.attemptId);
    finished.add(message.attemptId);
    waiting = waiting.filter(item => item.attemptId !== message.attemptId);
    if (finished.size > 500) finished.delete(finished.values().next().value!);
    if (use?.attemptId === message.attemptId) release(use);
  }

  return {
    /** Route backend messages. Return false for messages other features also need. */
    handle(message: { kind?: unknown }): boolean {
      if (message.kind === 'browser-cancel') requestEnded(message as BrowserCancel);
      if (message.kind === 'computer-call') call(message as ComputerCall);
      else if (message.kind === 'computer-cancel') cancel(message as ComputerCancel);
      else return false;
      return true;
    },
    /** The app quits, or the backend that asked for the work is gone. */
    dispose(): void { off.clear(); doubts.clear(); waiting = []; if (use) release(use); },
  };
}
