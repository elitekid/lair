// Tab suspension selection, budget and scheduling.
// Above the hidden live tab budget, discard only old unprotected views. tab-store retains logical tabs.
// Even within budget, release unprotected tabs hidden for 15 minutes to reclaim memory.
// Accept minimal inputs without Electron or tab dependencies. The caller supplies protection checks via blocked.

/** Defaults for missing or invalid settings: 5 hidden live tabs across projects, 5 minutes since last display or use over budget, 15 minutes otherwise. */
const DEFAULT_BUDGET = 5;
const DEFAULT_AFTER_MS = 5 * 60 * 1000;
const DEFAULT_IDLE_MS = 15 * 60 * 1000;
/** Delay for coalescing events into one check. */
const BATCH_MS = 250;
/** Retry interval when protection prevents meeting the budget, covering missed release events. */
const RETRY_MS = 30_000;

export interface SuspendConfig { budget: number; afterMs: number; idleMs: number }

/** Read test environment variables once at creation. Require nonnegative integers or use defaults. */
export function suspendConfig(env: Record<string, string | undefined>): SuspendConfig {
  const whole = (raw: string | undefined, fallback: number): number => raw !== undefined && /^\d{1,9}$/.test(raw.trim()) ? Number(raw.trim()) : fallback;
  return { budget: whole(env.LAIR_BROWSER_LIVE_BUDGET, DEFAULT_BUDGET), afterMs: whole(env.LAIR_BROWSER_SUSPEND_AFTER_MS, DEFAULT_AFTER_MS), idleMs: whole(env.LAIR_BROWSER_IDLE_SUSPEND_MS, DEFAULT_IDLE_MS) };
}

/** Hidden live tab. blocked indicates any protection. agent includes both agent-owned and shared tabs. */
export interface SuspendInput { id: string; lastUsed: number; agent: boolean; blocked: boolean }

export interface SuspendPlan {
  /** Tabs to suspend now in selection order. */
  suspend: string[];
  /** Earliest pending eligibility time, slow retry time for protected tabs, or null if neither applies. */
  recheckAt: number | null;
}

/**
 * Select excess tabs aged at least afterMs and all tabs hidden for idleMs. Prefer oldest unshared user tabs, then oldest agent tabs.
 * Protected tabs may temporarily exceed budget or idle limits. Retry slowly until eligible.
 */
export function planSuspend(idle: readonly SuspendInput[], config: SuspendConfig, now: number): SuspendPlan {
  const order = idle.filter(tab => !tab.blocked).sort((a, b) => Number(a.agent) - Number(b.agent) || a.lastUsed - b.lastUsed);
  let excess = idle.length - config.budget;
  const suspend: string[] = [];
  let recheckAt: number | null = null;
  const later = (at: number): void => { recheckAt = recheckAt === null ? at : Math.min(recheckAt, at); };
  for (const tab of order) {
    const idleDue = tab.lastUsed + config.idleMs;
    const due = excess > 0 ? Math.min(idleDue, tab.lastUsed + config.afterMs) : idleDue;
    if (due <= now) { suspend.push(tab.id); excess--; } else later(due);
  }
  // Retry slowly for protected tabs over budget or past idle limits in case a release event was missed.
  if (excess > 0 || idle.some(tab => tab.blocked && tab.lastUsed + config.idleMs <= now)) later(now + RETRY_MS);
  return { suspend, recheckAt };
}

export interface SuspenderDeps {
  config: SuspendConfig;
  now(): number;
  /** Skip checks during partition switches, window moves and saved tab restoration. Call request again on completion. */
  ready(): boolean;
  /** Scan all hidden live tabs including protected ones once per check. */
  idle(): SuspendInput[];
  suspend(id: string): void;
}

/** Coalesce events into one check and maintain a single timer for the earliest deadline. */
export function createSuspender(deps: SuspenderDeps) {
  let timer: NodeJS.Timeout | null = null;
  let timerAt = 0;
  let stopped = false;

  function arm(at: number): void {
    if (stopped) return;
    if (timer && timerAt <= at) return;
    if (timer) clearTimeout(timer);
    timerAt = at;
    timer = setTimeout(run, Math.max(0, at - deps.now()));
  }
  function run(): void {
    timer = null;
    if (stopped || !deps.ready()) return;
    const idle = deps.idle();
    const now = deps.now();
    const plan = planSuspend(idle, deps.config, now);
    for (const id of plan.suspend) deps.suspend(id);
    // Schedule the next eligibility deadline or slow retry. Leave the timer off without candidates.
    if (plan.recheckAt !== null) arm(plan.recheckAt);
  }

  return {
    /** Signal creation, show, hide or protection release. Repeated requests share one timer and check. */
    request(): void { arm(deps.now() + BATCH_MS); },
    /** Stop the timer when the last tab closes. A new request restarts it. */
    cancel(): void { if (timer) { clearTimeout(timer); timer = null; } },
    dispose(): void { stopped = true; if (timer) { clearTimeout(timer); timer = null; } },
  };
}

export type Suspender = ReturnType<typeof createSuspender>;
