// Manage debugger (CDP) domain lifetimes for one tab.
// Track reasons per domain and send enable or disable only when the set changes between empty and nonempty.
// On reconnect, resync from current reasons. Track active intervals per domain to report collection gaps.
// Inject functions such as command dispatch to avoid dependencies on Electron or tab types.

export type DebuggerDomain = 'Runtime' | 'Log' | 'Page' | 'Network' | 'Accessibility';

/** Ignore shorter gaps such as the delay between tab creation and initial enablement. */
const MIN_GAP_MS = 1000;
/** Number of recent inactive intervals retained per domain. */
const GAPS_KEPT = 5;

export interface DomainTarget {
  /** Send Domain.enable or Domain.disable and throw on failure. The caller sets timeouts. */
  send(method: string): Promise<unknown>;
  attached(): boolean;
  /** Debugger connection generation. Ignore results if it changes during dispatch. */
  round(): number;
  log(message: string): void;
  /** Domain state changed, including disabling on debugger detach. */
  changed?(domain: DebuggerDomain): void;
}

export interface OffSpan { from: number; to: number }

interface DomainState {
  reasons: Set<string>;
  on: boolean;
  pending: Promise<boolean> | null;
  /** First enable time or null if never enabled. */
  since: number | null;
  /** Completed inactive intervals. */
  gaps: OffSpan[];
  /** Start of the current inactive interval or null while enabled. */
  offFrom: number | null;
}

export function createDomainLeases(target: DomainTarget, born: number = Date.now()) {
  const states = new Map<DebuggerDomain, DomainState>();
  const stateOf = (domain: DebuggerDomain): DomainState => {
    let state = states.get(domain);
    if (!state) { state = { reasons: new Set(), on: false, pending: null, since: null, gaps: [], offFrom: born }; states.set(domain, state); }
    return state;
  };
  function mark(domain: DebuggerDomain, state: DomainState, on: boolean): void {
    if (state.on === on) return;
    const now = Date.now();
    state.on = on;
    if (on) {
      if (state.offFrom !== null && now - state.offFrom >= MIN_GAP_MS) { state.gaps.push({ from: state.offFrom, to: now }); if (state.gaps.length > GAPS_KEPT) state.gaps.shift(); }
      state.offFrom = null;
      state.since ??= now;
    } else state.offFrom = now;
    target.changed?.(domain);
  }
  /** Serialize commands per domain and reconcile with the reason set again before returning if it changed in flight. */
  function settle(domain: DebuggerDomain): Promise<boolean> {
    const state = stateOf(domain);
    if (state.pending) return state.pending;
    const run = (async () => {
      await Promise.resolve(); // Register pending before running so even immediate completion cannot clean up first.
      let ok = true;
      for (;;) {
        const want = state.reasons.size > 0;
        if (state.on === want || !target.attached()) break;
        const round = target.round();
        try { await target.send(`${domain}.${want ? 'enable' : 'disable'}`); } catch (error) {
          ok = false;
          target.log(`미리보기 디버거 ${domain} ${want ? '켜기' : '끄기'} 실패 · ${(error as Error)?.message ?? error}`);
          break;
        }
        if (target.round() !== round) continue; // Reconnected during dispatch. Reconcile again with current reasons.
        mark(domain, state, want);
      }
      state.pending = null;
      return ok && state.on === (state.reasons.size > 0);
    })();
    state.pending = run;
    return run;
  }

  return {
    /** Record only the reason. resync or acquire sends commands. */
    hold(domain: DebuggerDomain, reason: string): void { stateOf(domain).reasons.add(reason); },
    /** Add a reason and wait for enablement. Skip dispatch if already enabled and return false on failure. */
    acquire(domain: DebuggerDomain, reason: string): Promise<boolean> { stateOf(domain).reasons.add(reason); return settle(domain); },
    /** Remove a reason and disable if none remain. */
    release(domain: DebuggerDomain, reason: string): Promise<boolean> { stateOf(domain).reasons.delete(reason); return settle(domain); },
    /** Debugger detached. All domains are off but their reasons persist. */
    detached(): void { for (const [domain, state] of states) mark(domain, state, false); },
    /** On debugger attachment or reattachment, enable domains with reasons in sequence. */
    async resync(): Promise<void> { for (const [domain, state] of [...states]) if (state.reasons.size > 0 || state.on) await settle(domain); },
    /** On tab close, clear all reasons without sending commands. */
    clear(): void { for (const [domain, state] of states) { state.reasons.clear(); mark(domain, state, false); } },
    isOn(domain: DebuggerDomain): boolean { return states.get(domain)?.on === true; },
    /** Inactive intervals so far and first enable time. gaps is empty for uninterrupted collection. */
    coverage(domain: DebuggerDomain): { since: number | null; gaps: OffSpan[] } {
      const state = stateOf(domain);
      const now = Date.now();
      const open = state.offFrom !== null && now - state.offFrom >= MIN_GAP_MS ? [{ from: state.offFrom, to: now }] : [];
      return { since: state.since, gaps: [...state.gaps, ...open] };
    },
  };
}

export type DomainLeases = ReturnType<typeof createDomainLeases>;

const clock = (ms: number): string => {
  const date = new Date(ms);
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
};

/** Collection interval for output. Omit the line via null for continuous collection from the start. since is null if never enabled. */
export function collectionNote(leases: DomainLeases, domain: DebuggerDomain): { since: string | null; gaps: string } | null {
  const { since, gaps } = leases.coverage(domain);
  if (!gaps.length) return null;
  return { since: since === null ? null : clock(since), gaps: gaps.map(gap => `${clock(gap.from)}~${clock(gap.to)}`).join(', ') };
}
