// Send one command to the desktop browser and await its result.
// Accept only required functions, values and maps without importing the service.
import { randomUUID } from 'node:crypto';
import { riskModes } from './browser-origins';
import { autoApproves } from './session-approval';
import type { Session, Turn } from '../shared/contracts';
import type { InstructionLanguage } from '../shared/engine-text';
import type { BrowserAction, BrowserCall, BrowserCancel, BrowserForget, BrowserResult } from '../shared/preview-agent';
import type { BrowserCoworkDeps, BrowserToolReturn } from './browser-cowork';
import { browserCallExtras } from './browser-target';
import { BROWSER_WAIT_MS } from './browser-tools';
import { discardUploads } from './browser-upload';

/** Retention time and count limit for browser calls ended by stops or request completion. */
const BROWSER_ENDED_MEMORY_MS = 60_000;
const BROWSER_ENDED_MEMORY_MAX = 200;
/** Limit attempts tracked for actual AI tab use. Evict the oldest first. */
const USED_TABS_ATTEMPT_MAX = 200;

/** One browser call awaiting a result. */
export type BrowserWait = { sessionId: string; turnId: string; attemptId: string; finish(result: BrowserResult | 'ended' | 'timeout'): void };

/** Service dependencies invoked on demand. */
export interface BrowserExchangeDeps {
  /** Pending browser calls by call ID, shared with the service. */
  waits: Map<string, BrowserWait>;
  /** External origins opened this attempt (browserAttemptOrigins). */
  attemptOrigins: Map<string, Set<string>>;
  /** Desktop transport or null if unavailable. */
  bridge(): ((message: BrowserCall | BrowserCancel | BrowserForget) => void) | null;
  generation: string;
  closing(): boolean;
  sessions(): Map<string, Session>;
  engineLanguageOf(session: Session): InstructionLanguage;
  legacyBrowserTools(session: Session, turn: Turn): boolean;
  /** Folder's browser project key and port from browserTarget. */
  target(folder: string): { key: string; port?: number };
  readOrigins(projectKey: string): string[];
  readActionGrants(projectKey: string): Array<{ origin: string; risk: string }>;
  /** App action consent (settings.approvalConsent) also permits credential filling without a card. */
  consented(): boolean;
  /** Record results and build model text via finishBrowserCall. */
  finish(session: Session, turn: Turn, action: BrowserAction, result: BrowserResult): Promise<BrowserToolReturn>;
}

export interface BrowserExchange {
  receive(data: unknown): void;
  /** Track tabs returning results separately because capped step history omits reads. humanSent in browser-wait releases takeovers on these tabs when a human sends a message. */
  usedTabs(attemptId: string): string[];
  /** Notify the desktop via handoff-end without waiting. receive discards the reply because no call is pending. */
  endTabs: BrowserCoworkDeps['sendHandoffEnd'];
  exchange(session: Session, turn: Turn, action: BrowserAction, signal?: AbortSignal, unlimited?: boolean, stepImage?: boolean): Promise<BrowserResult | 'ended' | 'timeout'>;
}

export function createBrowserExchange(deps: BrowserExchangeDeps): BrowserExchange {
  /** Keep up to 200 ended call IDs for 60 seconds after stops or completion to record a late acted result's text step once. */
  const browserEndedCalls = new Map<string, { sessionId: string; turnId: string; action: BrowserAction; at: number }>();
  const usedTabsByAttempt = new Map<string, Set<string>>();

  function rememberUsedTab(attemptId: string, tabId: string): void {
    let tabs = usedTabsByAttempt.get(attemptId);
    if (!tabs) {
      while (usedTabsByAttempt.size >= USED_TABS_ATTEMPT_MAX) usedTabsByAttempt.delete(usedTabsByAttempt.keys().next().value as string);
      usedTabsByAttempt.set(attemptId, tabs = new Set());
    }
    tabs.add(tabId);
  }

  /** Forward main process results to pending calls. Drop late results without a waiting call. */
  function receive(data: unknown): void {
    const result = data as Partial<BrowserResult> | null;
    if (!result || result.kind !== 'browser-result' || typeof result.callId !== 'string' || typeof result.outcome !== 'string' || typeof result.text !== 'string') return;
    const wait = deps.waits.get(result.callId);
    if (wait) {
      if (typeof result.tabId === 'string') rememberUsedTab(wait.attemptId, result.tabId);
      wait.finish(result as BrowserResult);
      return;
    }
    keepEndedBrowserStep(result as BrowserResult);
  }

  function rememberEndedBrowserCall(callId: string, sessionId: string, turnId: string, action: BrowserAction): void {
    const now = Date.now();
    for (const [id, entry] of browserEndedCalls) if (now - entry.at > BROWSER_ENDED_MEMORY_MS) browserEndedCalls.delete(id);
    while (browserEndedCalls.size >= BROWSER_ENDED_MEMORY_MAX) browserEndedCalls.delete(browserEndedCalls.keys().next().value as string);
    browserEndedCalls.set(callId, { sessionId, turnId, action, at: now });
  }

  /** Record a late acted step for an ended call only once, omitting images and captures. */
  function keepEndedBrowserStep(result: BrowserResult): void {
    const entry = browserEndedCalls.get(result.callId);
    if (!entry) return;
    browserEndedCalls.delete(result.callId);
    if (Date.now() - entry.at > BROWSER_ENDED_MEMORY_MS || deps.closing() || !result.acted || !result.step) return;
    const owner = deps.sessions().get(entry.sessionId);
    const turn = owner?.turns.find(item => item.id === entry.turnId);
    if (!owner || !turn) return;
    void deps.finish(owner, turn, entry.action, { ...result, image: undefined, step: { ...result.step, image: undefined, useCapture: false, noImage: 'failed' } }).catch(() => undefined);
  }

  /** Await one desktop command. Return 'ended' on stop or completion and 'timeout' after 30 seconds without retrying. */
  function exchange(session: Session, turn: Turn, action: BrowserAction, signal?: AbortSignal, unlimited = false, stepImage = false): Promise<BrowserResult | 'ended' | 'timeout'> {
    const bridge = deps.bridge();
    // Remove temporary upload copies here if the desktop was unreachable. After dispatch, desktop upload-copies handles cleanup.
    const unsent = (): void => { if (action.op === 'upload') void discardUploads(action.files); };
    if (!bridge || !turn.attemptId) { unsent(); return Promise.resolve('ended'); }
    const attemptId = turn.attemptId;
    const callId = randomUUID();
    return new Promise(resolve => {
      // handoff-wait may wait for the request's entire lifetime without the 30-second limit.
      const timer = unlimited ? undefined : setTimeout(() => {
        if (!deps.waits.has(callId)) return;
        finish('timeout');
        // Cancel the queued start call to prevent a delayed transfer of control. The caller then sends handoff-end cancel.
        if (action.op === 'handoff-start') {
          try { bridge({ kind: 'browser-cancel', sessionId: session.id, turnId: turn.id, attemptId, reason: 'call', callId }); } catch { /* Desktop generation checks guard against stale calls. */ }
        }
      }, BROWSER_WAIT_MS);
      timer?.unref?.();
      // On engine cancellation of a single tool call, release its wait and stop only that desktop call.
      const onAbort = () => {
        if (!deps.waits.has(callId)) return;
        finish('ended');
        try { bridge({ kind: 'browser-cancel', sessionId: session.id, turnId: turn.id, attemptId, reason: 'call', callId }); } catch { /* Desktop generation checks guard against stale calls. */ }
      };
      const finish = (result: BrowserResult | 'ended' | 'timeout') => {
        if (!deps.waits.delete(callId)) return;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (result === 'ended') rememberEndedBrowserCall(callId, session.id, turn.id, action);
        resolve(result);
      };
      deps.waits.set(callId, { sessionId: session.id, turnId: turn.id, attemptId, finish });
      if (signal?.aborted) { onAbort(); unsent(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      const folder = session.projectPath;
      try {
        const { key: projectKey, port } = deps.target(folder);
        const reserve = session.chatFolder;
        const modes = riskModes(autoApproves(session, turn.execution?.approval, deps.consented()));
        bridge({ kind: 'browser-call', callId, generation: deps.generation, sessionId: session.id, turnId: turn.id, attemptId, language: deps.engineLanguageOf(session),
          projectKey, folder, ...(turn.execution?.outputFolder ? { outputFolder: turn.execution.outputFolder } : {}), projectOrigins: deps.readOrigins(projectKey),
          ...(reserve?.made && reserve.path === folder && projectKey === folder ? { chatFolderRoot: reserve.root } : {}),
          actionGrants: deps.readActionGrants(projectKey).map(grant => `${grant.origin}|${grant.risk}`),
          riskModes: modes,
          attemptOrigins: [...(deps.attemptOrigins.get(attemptId) ?? [])],
          agentDownloads: !deps.legacyBrowserTools(session, turn), ...(stepImage ? { stepImage: true } : {}),
          ...browserCallExtras(action, turn.sentFrom, port), action });
      } catch { unsent(); finish('ended'); }
    });
  }

  const endTabs: BrowserExchange['endTabs'] = (entry, tabs, result) => {
    const bridge = deps.bridge();
    const session = deps.sessions().get(entry.sessionId);
    if (!bridge || !session?.turns.some(item => item.id === entry.turnId)) return;
    try {
      const projectKey = deps.target(session.projectPath).key;
      const language = deps.engineLanguageOf(session);
      for (const tabId of tabs) {
        bridge({ kind: 'browser-call', callId: randomUUID(), generation: deps.generation, sessionId: entry.sessionId, turnId: entry.turnId, attemptId: entry.attemptId, language,
          projectKey, folder: session.projectPath, projectOrigins: [], attemptOrigins: [], action: { op: 'handoff-end', tabId, result } });
      }
    } catch { /* No desktop means no tab state to release. */ }
  };

  return { receive, exchange, usedTabs: attemptId => [...(usedTabsByAttempt.get(attemptId) ?? [])], endTabs };
}
