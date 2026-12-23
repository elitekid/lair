import type { BrowserCall } from '../../shared/preview-agent';
import type { Attempt } from './agent-attempts';

// preview-browser.ts execute creates one context per agent command for cancellation, waiting and tab attachment.
// Use only selected tab fields and changed without Electron or tab dependencies.

/** One running agent command per tab through per-tab queues. */
export interface Run { startErrors: number; startBlocked: number; blockedUrls: string[]; downloads: string[]; started: string[]; startedIds: string[] }

/** user means human takeover interrupted the running action. */
export class AgentAbort extends Error {
  constructor(readonly why: 'cancelled' | 'timeout' | 'handed' | 'user') { super(why); }
}

/** Only fields read or written on the attached tab. */
export interface ContextTab { active: number; run: Run | null; errorTotal: number; blocked: number; info: { agentRemote?: true } }

export interface AgentContextOf<T, N> {
  /** Use this call's instruction language (BrowserCall.language) for engine responses. */
  language: BrowserCall['language'];
  controller: AbortController;
  abortion: Promise<never>;
  acted: boolean;
  tab: T | null;
  run: Run | null;
  check(): void;
  sleep(ms: number): Promise<void>;
  /** Identify the active tab to show agent activity and block navigation. */
  attach(tab: T): void;
  /** Hold the tab queue through cleanup (stop command or mouse release). Call the returned function when done. */
  hold(): () => void;
  holds: Promise<void>[];
  /** Record only names and coordinates actually sent for action history steps. */
  note: N;
  /** True only if automatic screenshot state matched before and after shoot's actual grab, allowing reuse for the step image. */
  captureOk?: boolean;
  /** execute updates this timestamp when arming the timer. Open and annotation waits use it for deadlines. */
  armedAt: number;
}

/** BrowserCall.remote identifies requests from connected windows, web or phone. Copy to agentRemote on attachment for UI tab events. */
export function createAgentContext<T extends ContextTab, N>(attempt: Attempt, language: BrowserCall['language'], remote: boolean, note: N, changed: (tab: T) => void): AgentContextOf<T, N> {
  const controller = new AbortController();
  attempt.controllers.add(controller);
  if (attempt.aborted) controller.abort('cancelled');
  const reason = (): AgentAbort => new AgentAbort(controller.signal.reason === 'timeout' ? 'timeout' : controller.signal.reason === 'handed' ? 'handed' : controller.signal.reason === 'user' ? 'user' : 'cancelled');
  const abortion = new Promise<never>((_done, fail) => {
    if (controller.signal.aborted) fail(reason());
    else controller.signal.addEventListener('abort', () => fail(reason()), { once: true });
  });
  abortion.catch(() => undefined);
  const ctx: AgentContextOf<T, N> = {
    language, controller, abortion, armedAt: Date.now(), acted: false, tab: null, run: null, holds: [], note,
    hold() {
      let open: () => void = () => undefined;
      ctx.holds.push(new Promise<void>(done => { open = done; }));
      return open;
    },
    check() { if (controller.signal.aborted) throw reason(); },
    sleep(ms) { ctx.check(); return Promise.race([new Promise<void>(done => setTimeout(done, ms)), abortion]); },
    attach(tab) {
      ctx.tab = tab;
      tab.active++;
      if (remote) tab.info.agentRemote = true; else delete tab.info.agentRemote;
      ctx.run = tab.run = { startErrors: tab.errorTotal, startBlocked: tab.blocked, blockedUrls: [], downloads: [], started: [], startedIds: [] };
      changed(tab);
    },
  };
  return ctx;
}
