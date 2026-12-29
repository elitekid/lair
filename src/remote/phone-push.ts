/** Node adapter for the notification state machine in native/processes/push.pruv. */
import { randomUUID } from 'node:crypto';
import { processes } from '../backend/process-native';
import type { PushState } from '../backend/process-native-remote';
import type { AttentionEvent, AttentionItem } from '../shared/contracts';
import { wire, wireLocal } from '../shared/i18n/wire';
import type { PushPrefs } from './phone-contract';
import type { RegistryAuthContext } from './shared';

/** Fields from the last remote-open turn used for progress pushes. */
export interface ProgressTurn { id: string; status: string; createdAt: string; completedAt?: string; activity?: Array<{ title: string; titleI18n?: unknown; status: string }>; activityDropped?: number }
/** Main process PC status. Treat unavailable status (null) as inactive. */
export interface PcState { windowInFront: boolean; locked: boolean; idleSeconds: number; observedAt: number }

export interface PushTarget { sessionId: string; turnId?: string; queueItemId?: string; approvalId?: string; delegationId?: string; terminal?: boolean; checksNumber?: number }

export interface PushHost {
  log(line: string): void;
  dataDir(): string;
  hostId(): string;
  enabled(): boolean;
  /** Current registry generation for in-flight checks only. */
  registryEpoch(): number;
  /** True during registry recreation. */
  registryReset(): boolean;
  /** Currently registered, unrevoked phone IDs. */
  phones(): string[];
  /** Skip notifications for devices with live event connections. */
  activeDevices(): Set<string>;
  /** Current attention items for checking what remains on disconnect. */
  attention(): Promise<AttentionItem[]>;
  /** Validate registry context against the current registry. */
  assertRegistryContext(ctx: RegistryAuthContext): void;
  /** Current device key and revocation status. */
  deviceBinding(deviceId: string): { keyHash: string; revoked: boolean } | null;
  /** Query the main process for window, lock and input state. Return null on failure or after one second. */
  pcState(): Promise<PcState | null>;
  /** Check the backend source for pending status. Return null on read failure and pending false for missing sources. */
  pending(target: PushTarget & { stateAt?: string }, kind: string): Promise<{ pending: boolean; stateAt?: string } | null>;
  /** Reply and error text for turn previews, or null on read failure. */
  turnText(sessionId: string, turnId: string): Promise<{ reply?: string; error?: string; errorI18n?: unknown } | null>;
  /** Use one remote-open read of the last turn for progress status and delivery. A missing session yields null session. Read failures throw. */
  progressOpen(sessionId: string): Promise<{ state: { session: { turns: ProgressTurn[] } | null } }>;
}

function texts(language: 'ko' | 'en') {
  const keys = [
    'wireRemote.push.approval', 'wireRemote.push.question', 'wireRemote.push.failed', 'wireRemote.push.unknown',
    'wireRemote.push.result', 'wireRemote.push.held', 'wireRemote.push.delegationApproval', 'wireRemote.push.ended',
    'wireRemote.push.budget', 'wireRemote.push.checksFail', 'wireRemote.push.other', 'wireRemote.push.testTitle',
  ] as const;
  return Object.fromEntries(keys.map(key => [key, wireLocal(wire(key), '', language)]));
}

type Request = ['pc', number] | ['pending', number, PushTarget & { stateAt?: string }, string]
  | ['turnText', number, string, string] | ['open', number, string] | ['post', number, string, string];
type Effect = Request | ['timer', string, number] | ['clear', string] | ['log', string];
type Output = { ops: Effect[]; done: Array<[number, boolean, unknown]>; ids: string[]; progress: boolean; error?: string };
type Input = { t: string; deviceId?: string; [key: string]: unknown };

async function perform(host: PushHost, op: Request): Promise<unknown> {
  switch (op[0]) {
    case 'pc': return host.pcState();
    case 'pending': return host.pending(op[2], op[3]);
    case 'turnText': {
      const text = await host.turnText(op[2], op[3]);
      return text && { reply: text.reply, error: text.error,
        errorKo: wireLocal(text.errorI18n, text.error ?? '', 'ko'), errorEn: wireLocal(text.errorI18n, text.error ?? '', 'en') };
    }
    case 'open': {
      const { session } = (await host.progressOpen(op[2])).state;
      const turn = session?.turns.at(-1);
      if (!turn) return { found: !!session, turn: null };
      const list = turn.activity;
      let current = list?.at(-1);
      if (list) for (let i = list.length - 1; i >= 0; i--) {
        if (list[i]!.status === 'running') { current = list[i]; break; }
      }
      return { found: true, turn: { id: turn.id, status: turn.status, createdAt: turn.createdAt, completedAt: turn.completedAt,
        steps: list && list.length + (turn.activityDropped ?? 0),
        ...(current?.title ? { step: current.title, stepKo: wireLocal(current.titleI18n, current.title, 'ko'),
          stepEn: wireLocal(current.titleI18n, current.title, 'en') } : {}) } };
    }
    case 'post': {
      const response = await fetch(op[2], { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: op[3], signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`Expo 응답 ${response.status}`);
      return response.json();
    }
  }
}

export function createPush(host: PushHost) {
  let state: PushState | undefined;
  let serial = 0;
  const calls = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const timers = new Map<string, NodeJS.Timeout>();
  /** Devices with a stored token or preferences, as of the last step. */
  let registered: string[] = [];
  /** False once the native side knows that no device takes progress pushes. */
  let progressWanted = true;

  function step(ev: Input): void {
    // The runtime sets dataDir during initialization, after constructing the host.
    state ??= processes().pushNew(host.dataDir(), JSON.stringify({ ko: texts('ko'), en: texts('en') }));
    const phones = new Set(host.phones());
    const active = [...host.activeDevices()];
    const ids = new Set([...phones, ...active, ...registered]);
    if (ev.deviceId !== undefined) ids.add(ev.deviceId);
    const devices: Array<[string, string, boolean, boolean]> = [];
    for (const id of ids) {
      const binding = host.deviceBinding(id);
      if (binding) devices.push([id, binding.keyHash, binding.revoked, phones.has(id)]);
    }
    const now = Date.now();
    const world = { enabled: host.enabled(), reset: host.registryReset(), epoch: host.registryEpoch(), hostId: host.hostId(), devices, active };
    const input = JSON.stringify({ now, iso: new Date(now).toISOString(), uuid: randomUUID(), world, ev });
    const output: Output = JSON.parse(processes().pushStep(state, input));
    if (output.error) throw new Error(output.error);
    registered = output.ids;
    progressWanted = output.progress;
    for (const op of output.ops) {
      if (op[0] === 'log') host.log(op[1]);
      else if (op[0] === 'clear') { clearTimeout(timers.get(op[1])); timers.delete(op[1]); }
      else if (op[0] === 'timer') {
        const key = op[1];
        const timer = setTimeout(() => { timers.delete(key); resume({ t: 'timer', key }); }, op[2]);
        timer.unref();
        timers.set(key, timer);
      } else {
        const id = op[1];
        void perform(host, op).then(
          value => resume({ t: 'result', op: id, ok: true, value }),
          error => resume({ t: 'result', op: id, ok: false, message: error instanceof Error ? error.message : String(error) }),
        );
      }
    }
    for (const [id, ok, value] of output.done) {
      const call = calls.get(id);
      calls.delete(id);
      if (ok) call?.resolve(value ?? undefined);
      else {
        // Native file errors read like Node's. Callers tell them apart from other failures by `syscall`.
        const file = /^(E[A-Z0-9]+|UNKNOWN): [^,]*, (\w+)/.exec(String(value));
        call?.reject(Object.assign(new Error(String(value)), file && { code: file[1], syscall: file[2] }));
      }
    }
  }

  // A failed native resume has no done list. Never strand callers if the
  // bridge itself fails. Ordinary host failures go back to Pruv as results.
  function resume(ev: Input): void {
    try { step(ev); }
    catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      for (const pending of calls.values()) pending.reject(error);
      calls.clear();
      host.log(error.message);
    }
  }

  function call<T = void>(ev: Input, ctx?: RegistryAuthContext): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (ctx) {
        if (host.registryReset()) throw new Error('registry-reset');
        host.assertRegistryContext(ctx);
      }
      const id = ++serial;
      calls.set(id, { resolve: value => resolve(value as T), reject });
      try { step({ ...ev, call: id }); }
      catch (error) { calls.delete(id); reject(error); }
    });
  }

  return {
    set: (deviceId: string, keyHash: string, token: string | null, includeTitle: boolean, security: boolean, ctx: RegistryAuthContext, rawPrefs?: unknown, rawLanguage?: unknown) =>
      call({ t: 'set', deviceId, keyHash, token, includeTitle, security, prefs: rawPrefs, language: rawLanguage }, ctx),
    registered: (deviceId: string, ctx: RegistryAuthContext) => call<boolean>({ t: 'registered', deviceId, keyHash: ctx.keyHash }, ctx),
    prefsOf: (deviceId: string, ctx: RegistryAuthContext) => call<PushPrefs | undefined>({ t: 'prefsOf', deviceId, keyHash: ctx.keyHash }, ctx),
    forget: (deviceId: string) => call({ t: 'forget', deviceId }),
    participate: (deviceId: string, keyHash: string, sessionId: string) => call({ t: 'participate', deviceId, keyHash, sessionId }),
    forgetParticipation: (deviceId?: string) => call({ t: 'forgetParticipation', deviceId }),
    forgetSession: (sessionId: string) => call({ t: 'forgetSession', sessionId }),
    attention: (event: AttentionEvent, terminal: boolean) => call({ t: 'attention', event, terminal }),
    notify: (kind: string, target: PushTarget, title: string, extra: { auto?: true; outcome?: 'pass' | 'fail' } = {}) =>
      call({ t: 'notify', kind, target, title, ...extra }),
    // Runs on every change signal, so skip what the native side would ignore: no subscriber, or a read already scheduled.
    progress: (sessionId: string) => { if (progressWanted && !timers.has(`progress:${sessionId}`)) step({ t: 'progress', sessionId }); },
    // Before the first step there is nothing to clear, and the host may not be ready.
    clearProgress: () => { if (state) step({ t: 'clearProgress' }); },
    connectionClosed: (deviceId: string) => call({ t: 'connectionClosed', deviceId }),
    pcAway: () => { if (state) step({ t: 'pcAway' }); },
    clearDeferred: () => { if (state) step({ t: 'clearDeferred' }); },
    test: (deviceId: string, ctx: RegistryAuthContext) => call<boolean>({ t: 'test', deviceId, keyHash: ctx.keyHash }, ctx),
  };
}
