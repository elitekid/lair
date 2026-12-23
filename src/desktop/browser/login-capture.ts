import { randomUUID } from 'node:crypto';
import type { PreviewLoginState } from '../../shared/preview-tab';
import { PICK_LOGIN_USER } from './login-fields';
import { isPlainHttpOrigin, isStorableOrigin, type Vault, type VaultSaveFailure } from './vault';

/**
 * Detect when to offer login saving.
 * On debugger attachment, install per-document detection and __lairLogin only in the isolated 'lair-login' world, inaccessible to the page's main world.
 * Evaluate notifications here and offer saving only after submitted login fields disappear.
 * Keep one candidate per tab in memory until decision, dismissal, expiry or close. Never write files or logs.
 */

const WORLD = 'lair-login';
const BINDING = '__lairLogin';
const USERNAME_LIMIT = 256;
const PASSWORD_LIMIT = 1024;
const PAYLOAD_LIMIT = 4096;
/** Notification limit per tab per second. */
const RATE_LIMIT = 5;
/** Retention period for standard submission candidates. */
const CANDIDATE_MS = 60_000;
/** Allow up to 5 minutes each for disabled submitted fields awaiting confirmation and for a decision after an offer. */
const OFFER_MS = 300_000;
/** Delays between checks for disappearing login fields to allow UI transitions. */
const PROBE_STEPS_MS = [400, 1500, 4000, 10000];
/** Recheck after this delay to avoid counting a transient disappearance as success. */
const RECHECK_MS = 1500;
/** Maximum frames tracked per tab. */
const FRAME_LIMIT = 256;
/** Retention period for usernames submitted on a passwordless first step. */
const PENDING_USER_MS = 300_000;

type Params = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Isolated-world detection script. Keep Korean out of script comments for the build's Korean literal check.
 * Track trusted password input per field in a WeakSet. On trusted submit, button click or Enter in a password field,
 * report credentials for filled visible user-edited fields, including lastPw revealed as text. Avoid polling and document-wide MutationObserver.
 * Set s:true only for actual submits, password Enter or clicks on form submit controls. Other clicks such as cancel and close are weak signals.
 */
export const LOGIN_CAPTURE_SCRIPT = String.raw`(() => {
  if (globalThis.__lairLoginInstalled) return;
  globalThis.__lairLoginInstalled = true;
  const post = (value) => { try { globalThis.__lairLogin(JSON.stringify(value)); } catch (error) { /* binding missing */ } };
  const typed = new WeakSet();
  let lastPw = null;
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const box = el.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  };
  const isCode = (el) => (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).includes('one-time-code');
  const passwords = () => Array.from(document.querySelectorAll('input[type=password]')).filter(el => !isCode(el) && visible(el));
  globalThis.__lairVisiblePw = () => passwords().length > 0 || Boolean(lastPw && !isCode(lastPw) && visible(lastPw));
  globalThis.__lairWaitingPw = () => Boolean(lastPw && visible(lastPw) && lastPw.matches(':disabled, [inert], [inert] *'));
  const userOf = (pw) => {
    const pool = pw.form ? Array.from(pw.form.elements) : Array.from(document.querySelectorAll('input'));
    const el = ${PICK_LOGIN_USER}(pool, pw, (el) => visible(el) && Boolean(el.value));
    return el ? el.value.slice(0, 300) : '';
  };
  const userOnly = () => {
    if (passwords().length > 0) return '';
    const filled = Array.from(document.querySelectorAll('input')).filter((el) => {
      if (!visible(el) || !el.value || isCode(el)) return false;
      const kind = (el.type || 'text').toLowerCase();
      const words = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
      return kind === 'text' || kind === 'email' || words.includes('username') || words.includes('email');
    });
    return filled.length === 1 ? filled[0].value.slice(0, 300) : '';
  };
  const report = (strong) => {
    let field = passwords().find((el) => typed.has(el) && el.value);
    if (!field && lastPw && !isCode(lastPw) && visible(lastPw) && lastPw.value) field = lastPw;
    if (field) {
      const note = { k: 'submit', u: userOf(field), p: field.value.slice(0, 1100) };
      if (field === lastPw) note.last = true;
      if (strong) note.s = true;
      post(note);
      return;
    }
    const user = userOnly();
    if (user) post({ k: 'user', u: user });
  };
  addEventListener('input', (event) => {
    if (!event.isTrusted) return;
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.type !== 'password' || isCode(target)) return;
    typed.add(target);
    lastPw = target;
    post({ k: 'edit' });
  }, true);
  addEventListener('submit', (event) => { if (event.isTrusted) report(true); }, true);
  addEventListener('click', (event) => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    if (!event.target.closest('button, input[type=submit], input[type=button], input[type=image], [role=button]')) return;
    const control = event.target.closest('button, input[type=submit], input[type=image]');
    const strong = (control instanceof HTMLButtonElement || control instanceof HTMLInputElement) && (control.type === 'submit' || control.type === 'image') && Boolean(control.form);
    report(strong);
  }, true);
  addEventListener('keydown', (event) => {
    if (!event.isTrusted || event.key !== 'Enter') return;
    if (event.target instanceof HTMLInputElement && (event.target.type === 'password' || event.target === lastPw)) report(true);
  }, true);
  const doc = () => post({ k: 'doc', pw: passwords().length > 0 });
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', doc, { once: true }); else doc();
})();`;

export interface LoginCaptureDeps {
  /** Send CDP commands to the top session with caller-managed timeouts. */
  send(tabId: string, method: string, params?: Params): Promise<Params>;
  /** Vault scope by cookie store name or null for closed tabs or tabs without vault access such as guest windows. */
  partitionOf(tabId: string): string | null;
  /** Is app input being processed (dispatching > 0 in preview-browser.ts)? */
  inputBusy(tabId: string): boolean;
  /** Snapshot agentInputs from preview-browser.ts on document changes to detect app input within the document for save eligibility only. */
  agentInputs(tabId: string): number;
  /** Vault offer or notice changed. */
  changed(tabId: string): void;
  vault: Vault;
  log(line: string): void;
}

export type LoginAnswerResult = 'saved' | 'skipped' | 'never' | 'gone' | 'failed' | VaultSaveFailure;

export interface LoginCapture {
  /** Register bindings and detection script and reset tab state once per debugger attachment, including reconnects. */
  install(tabId: string): Promise<void>;
  /** Relevant top-session CDP events cover execution contexts, binding calls and main frame navigation. */
  onMessage(tabId: string, method: string, params: Params): void;
  /**
   * UI offers and notices plus origins, the sorted unique concrete storable origins of frames with main-session detection contexts, including the top frame.
   * origins supplies manual login choices in memory. Notify changes via deps.changed. Out-of-process frames lack contexts in this session.
   */
  stateOf(tabId: string): Pick<PreviewLoginState, 'offer' | 'unavailable'> & { origins: string[] };
  answer(tabId: string, offerId: string, answer: 'save' | 'skip' | 'never'): Promise<LoginAnswerResult>;
  /** Clear candidates and timers on tab close. */
  drop(tabId: string): void;
}

interface Candidate {
  id: string; origin: string; username: string; password: string;
  /** Track navigation, document notifications and field disappearance in the submitting frame. Switch to the main frame when it navigates. */
  frameId: string;
  /** submitted waits for navigation or, with awaitDoc, a new document notification. offer is visible to the user. */
  phase: 'submitted' | 'offer';
  awaitDoc: boolean;
  update: boolean;
}

interface TabState {
  /** Map 'lair-login' execution context IDs to frames. */
  contexts: Map<number, { frameId: string; humanEdit?: number }>;
  /** Map frame IDs to parent frames and CDP securityOrigin (empty if unknown). Use only this origin for frame decisions. */
  frames: Map<string, { origin: string; parentId: string | null }>;
  rate: { at: number; count: number };
  /** App input generation at document start. */
  baseline: number;
  candidate: Candidate | null;
  timer: NodeJS.Timeout | null;
  probe: NodeJS.Timeout | null;
  unavailable: 'no-keyring' | undefined;
  /** Keep one first-step username per tab and origin. Discard on offer, cross-origin navigation, 5-minute expiry or tab close. */
  pendingUser: { origin: string; username: string; timer: NodeJS.Timeout } | null;
  /** Last reported origin set as stateOf origins joined with '\n'. Notify only on changes. */
  originsKey: string;
  /** Cache the frame origin array alongside originsKey for direct reuse by stateOf. */
  origins: string[];
}

export function createLoginCapture(deps: LoginCaptureDeps): LoginCapture {
  const states = new Map<string, TabState>();

  const fresh = (tabId: string): TabState => ({ contexts: new Map(), frames: new Map(), rate: { at: 0, count: 0 }, baseline: deps.agentInputs(tabId), candidate: null, timer: null, probe: null, unavailable: undefined, pendingUser: null, originsKey: '', origins: [] });

  function clearPendingUser(state: TabState): void {
    if (state.pendingUser) {
      clearTimeout(state.pendingUser.timer);
      state.pendingUser = null;
    }
  }
  function clearCandidate(state: TabState): void {
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    if (state.probe) { clearTimeout(state.probe); state.probe = null; }
    if (state.candidate) state.candidate.password = '';
    state.candidate = null;
  }
  /** Replace the candidate or offer timer. On expiry discard it and notify the UI. */
  function arm(tabId: string, state: TabState, ms: number, submittedContext?: number): void {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(async () => {
      state.timer = null;
      if (states.get(tabId) !== state || !state.candidate) return;
      const candidate = state.candidate;
      // Avoid extending failed forms ready for retry. Check once at expiry in the original submission context.
      if (submittedContext !== undefined && state.contexts.has(submittedContext) && !candidate.awaitDoc) {
        const result = await deps.send(tabId, 'Runtime.evaluate', {
          expression: 'globalThis.__lairWaitingPw?.()', contextId: submittedContext, returnByValue: true,
        }).catch(() => null);
        if (states.get(tabId) !== state || state.candidate !== candidate || state.timer) return;
        if (result?.result?.value === true && !candidate.awaitDoc) {
          arm(tabId, state, OFFER_MS - CANDIDATE_MS);
          return;
        }
      }
      const wasOffer = candidate.phase === 'offer';
      clearCandidate(state);
      if (wasOffer) deps.changed(tabId);
    }, ms);
  }

  const alive = (tabId: string, state: TabState): boolean => states.get(tabId) === state;
  /** Ignore username-only steps from documents with app input. */
  const agentTouched = (tabId: string, state: TabState): boolean => deps.inputBusy(tabId) || deps.agentInputs(tabId) !== state.baseline;
  /** Require a concrete origin, excluding opaque, empty and 'null' values. */
  const concrete = (origin: string): boolean => {
    if (!origin || origin === 'null') return false;
    try { return new URL(origin).origin === origin; } catch { return false; }
  };
  /**
   * Use the notifying frame's own concrete securityOrigin. Return '' for opaque or unverifiable origins to prevent saving.
   * Cross-origin child logins belong to their own origin regardless of parent or top origin. Never substitute the context origin or URL.
   */
  function ownOrigin(state: TabState, frameId: string): string {
    const origin = state.frames.get(frameId)?.origin ?? '';
    return concrete(origin) ? origin : '';
  }
  /** Sorted unique storable concrete origins for frames with contexts, including the top when available. */
  function originsIn(state: TabState): string[] {
    const found = new Set<string>();
    for (const { frameId } of state.contexts.values()) {
      const origin = ownOrigin(state, frameId);
      if (isStorableOrigin(origin)) found.add(origin);
    }
    return [...found].sort();
  }
  /** On context creation or destruction and frame navigation or removal, notify only if the reported origin set changed. */
  function syncOrigins(tabId: string, state: TabState): void {
    const origins = originsIn(state);
    const key = origins.join('\n');
    if (key === state.originsKey) return;
    state.originsKey = key;
    state.origins = origins;
    deps.changed(tabId);
  }
  const allowedRate = (state: TabState): boolean => {
    const now = Date.now();
    if (now - state.rate.at >= 1000) state.rate = { at: now, count: 0 };
    state.rate.count++;
    return state.rate.count <= RATE_LIMIT;
  };

  /** Promote a candidate to a visible offer unless suppressed for this origin or the vault is unavailable. Use only known vault state without starting checks here. */
  async function promote(tabId: string, state: TabState): Promise<void> {
    clearPendingUser(state);
    const candidate = state.candidate;
    const partition = deps.partitionOf(tabId);
    if (!candidate || !partition) { clearCandidate(state); return; }
    await deps.vault.load(partition);
    if (!alive(tabId, state) || state.candidate !== candidate) return;
    if (deps.vault.isNever(partition, candidate.origin)) { clearCandidate(state); return; }
    if (deps.vault.knownState() === 'no-keyring') {
      clearCandidate(state);
      state.unavailable = 'no-keyring';
      deps.changed(tabId);
      return;
    }
    const matches = deps.vault.matches(partition, candidate.origin);
    let same = matches.find(match => match.username === candidate.username);
    // Prefer exact usernames. For spelling differences, offer an existing username only for a unique same-origin candidate.
    if (!same && candidate.username.trim()) {
      const name = candidate.username.trim().toLowerCase();
      const folded = matches.filter(match => match.username.trim().toLowerCase() === name);
      if (folded.length === 1) same = folded[0];
      else if (!folded.length && matches.length === 1) {
        const saved = matches[0].username.trim().toLowerCase();
        if ((!name.includes('@') && saved.startsWith(name + '@')) ||
            (saved && !saved.includes('@') && name.startsWith(saved + '@'))) same = matches[0];
      }
    }
    if (same) {
      candidate.username = same.username;
      // For existing usernames, skip unchanged passwords and offer an update if comparison fails because the saved password cannot be decoded.
      const stored = await deps.vault.reveal(partition, same.id, same.rev);
      if (!alive(tabId, state) || state.candidate !== candidate) return;
      if (stored.ok && stored.secret === candidate.password) { clearCandidate(state); return; }
    }
    candidate.update = same !== undefined;
    candidate.phase = 'offer';
    candidate.awaitDoc = false;
    arm(tabId, state, OFFER_MS);
    deps.changed(tabId);
  }

  /**
   * Check for visible login fields at each PROBE_STEPS_MS interval. Continue while present.
   * Confirm absence again after 1.5 seconds before offering to exclude transient changes. Resume remaining steps if fields reappear.
   * If fields persist through the last step, discard only on settle. Otherwise defer to a cross-document 'doc' event or expiry.
   * On failure or missing context stop checking but retain the candidate. Cancel any previous checks before starting.
   * Immediate post-submit checks (settle=false) require the strong submission flag s.
   */
  function scheduleProbe(tabId: string, state: TabState, settle: boolean): void {
    const candidate = state.candidate;
    if (!candidate || candidate.phase !== 'submitted' || candidate.awaitDoc) return;
    if (state.probe) { clearTimeout(state.probe); state.probe = null; }
    const step = (index: number, delay: number, recheck: boolean): void => {
      const handle: NodeJS.Timeout = setTimeout(() => {
        // Retain probe on firing. A new chain, clearCandidate or frameNavigated changes the handle and invalidates this chain.
        if (state.probe !== handle) return;
        if (!alive(tabId, state) || state.candidate !== candidate || candidate.phase !== 'submitted' || candidate.awaitDoc) return;
        const context = [...state.contexts.entries()].find(([, value]) => value.frameId === candidate.frameId);
        if (!context) return;
        deps.send(tabId, 'Runtime.evaluate', { expression: 'globalThis.__lairVisiblePw ? globalThis.__lairVisiblePw() : true', contextId: context[0], returnByValue: true }).then(done => {
          // Discard late replies when a new chain, candidate cleanup or navigation changed the handle.
          if (state.probe !== handle) return;
          if (!alive(tabId, state) || state.candidate !== candidate || candidate.phase !== 'submitted' || candidate.awaitDoc || done.exceptionDetails) return;
          const value = done.result?.value;
          if (value === false) {
            if (recheck) void promote(tabId, state);
            else step(index, RECHECK_MS, true);
          } else if (value !== true) return;
          else if (index + 1 < PROBE_STEPS_MS.length) step(index + 1, PROBE_STEPS_MS[index + 1], false);
          else if (settle) clearCandidate(state);
        }, () => undefined);
      }, delay);
      state.probe = handle;
    };
    step(0, PROBE_STEPS_MS[0], false);
  }

  function onBinding(tabId: string, state: TabState, params: Params): void {
    const context = typeof params.executionContextId === 'number' ? state.contexts.get(params.executionContextId) : undefined;
    if (params.name !== BINDING || !context || typeof params.payload !== 'string' || params.payload.length > PAYLOAD_LIMIT) return;
    let message: { k?: unknown; u?: unknown; p?: unknown; pw?: unknown; s?: unknown; last?: unknown };
    try { message = JSON.parse(params.payload) as typeof message; } catch { return; }
    // Track only context and app input generation for the last password edit. Typing does not count as a submission.
    if (message.k === 'edit') {
      context.humanEdit = deps.inputBusy(tabId) ? undefined : deps.agentInputs(tabId);
      return;
    }
    const origin = ownOrigin(state, context.frameId);
    if (!allowedRate(state)) return;
    if (message.k === 'user') {
      // Retain a username-only submission briefly without making an offer.
      const name = typeof message.u === 'string' ? message.u : '';
      if (agentTouched(tabId, state) || !isStorableOrigin(origin) || !deps.partitionOf(tabId)) return;
      if (!name || name.length > USERNAME_LIMIT) return;
      clearPendingUser(state);
      const timer = setTimeout(() => { if (alive(tabId, state) && state.pendingUser?.timer === timer) state.pendingUser = null; }, PENDING_USER_MS);
      state.pendingUser = { origin, username: name, timer };
      return;
    }
    if (message.k === 'submit') {
      if (!isStorableOrigin(origin) || deps.inputBusy(tabId)) return;
      const generation = deps.agentInputs(tabId);
      if (generation !== state.baseline && !(message.last === true && context.humanEdit === generation)) return;
      const notified = typeof message.u === 'string' ? message.u : '';
      const password = typeof message.p === 'string' ? message.p : '';
      if (!password || password.length > PASSWORD_LIMIT || notified.length > USERNAME_LIMIT) return;
      const partition = deps.partitionOf(tabId);
      if (!partition) return;
      void deps.vault.load(partition).then(() => {
        if (!alive(tabId, state) || deps.vault.isNever(partition, origin)) return;
        // Resolve usernames consistently across duplicate click and submit notifications and retries after an incorrect password.
        // Prefer the reported username, then the retained same-origin username until login completes, then a matching origin and password candidate.
        let username = notified;
        if (!username && state.pendingUser?.origin === origin) username = state.pendingUser.username;
        const previous = state.candidate;
        if (!username && previous && previous.origin === origin && previous.phase === 'submitted' && previous.password === password) username = previous.username;
        if (username.length > USERNAME_LIMIT) return;
        clearCandidate(state);
        state.unavailable = undefined;
        state.candidate = { id: randomUUID(), origin, username, password, frameId: context.frameId, phase: 'submitted', awaitDoc: false, update: false };
        arm(tabId, state, CANDIDATE_MS, message.s === true && message.last === true ? params.executionContextId : undefined);
        // Weak signals such as cancel or close skip immediate checks. Resolve via same-document navigation, 'doc' notification or 60-second expiry.
        if (message.s === true) scheduleProbe(tabId, state, false);
      });
    } else if (message.k === 'doc') {
      const candidate = state.candidate;
      if (!candidate || candidate.phase !== 'submitted' || !candidate.awaitDoc || context.frameId !== candidate.frameId) return;
      // Offer only when the new document lacks visible login fields. Reappearing fields on any origin indicate incomplete login, so discard.
      if (message.pw === false) void promote(tabId, state); else clearCandidate(state);
    }
  }

  return {
    async install(tabId) {
      const previous = states.get(tabId);
      if (previous) {
        clearCandidate(previous);
        clearPendingUser(previous);
      }
      const state = fresh(tabId);
      states.set(tabId, state);
      try {
        // Seed existing frame origins before subsequent Page.frameNavigated updates.
        const tree = await deps.send(tabId, 'Page.getFrameTree');
        const walk = (node: Params, parentId: string | null): void => {
          const frame = (node.frame ?? {}) as Params;
          if (typeof frame.id !== 'string' || state.frames.size >= FRAME_LIMIT) return;
          state.frames.set(frame.id, { origin: typeof frame.securityOrigin === 'string' ? frame.securityOrigin : '', parentId });
          for (const child of Array.isArray(node.childFrames) ? node.childFrames as Params[] : []) walk(child, frame.id);
        };
        walk((tree.frameTree ?? {}) as Params, null);
      } catch { /* Origin checks reject unknown frame origins. */ }
      try {
        await deps.send(tabId, 'Runtime.addBinding', { name: BINDING, executionContextName: WORLD });
        await deps.send(tabId, 'Page.addScriptToEvaluateOnNewDocument', { source: LOGIN_CAPTURE_SCRIPT, worldName: WORLD, runImmediately: true });
      } catch (error) { deps.log(`로그인 감지 스크립트를 등록하지 못했어 · ${(error as Error)?.message ?? error}`); }
    },

    onMessage(tabId, method, params) {
      const state = states.get(tabId);
      if (!state) return;
      if (method === 'Runtime.executionContextCreated') {
        const context = (params.context ?? {}) as Params;
        if (context.name === WORLD && typeof context.id === 'number' && typeof context.auxData?.frameId === 'string') {
          state.contexts.set(context.id, { frameId: context.auxData.frameId });
          syncOrigins(tabId, state);
        }
      } else if (method === 'Runtime.executionContextDestroyed') {
        if (typeof params.executionContextId === 'number') { state.contexts.delete(params.executionContextId); syncOrigins(tabId, state); }
      } else if (method === 'Runtime.executionContextsCleared') {
        state.contexts.clear();
        syncOrigins(tabId, state);
      } else if (method === 'Runtime.bindingCalled') {
        onBinding(tabId, state, params);
      } else if (method === 'Page.frameNavigated') {
        const frame = (params.frame ?? {}) as Params;
        if (typeof frame.id === 'string' && (state.frames.has(frame.id) || state.frames.size < FRAME_LIMIT)) {
          state.frames.set(frame.id, { origin: typeof frame.securityOrigin === 'string' ? frame.securityOrigin : '', parentId: typeof frame.parentId === 'string' ? frame.parentId : null });
        }
        syncOrigins(tabId, state);
        // After cross-document navigation in a submitting child frame, await its new document notification.
        const pending = state.candidate;
        if (frame.parentId) {
          if (pending?.phase === 'submitted' && frame.id === pending.frameId) {
            if (state.probe) { clearTimeout(state.probe); state.probe = null; }
            pending.awaitDoc = true;
          }
          return;
        }
        // On committed main-frame document change reset the app input baseline and wait for the new document notification for pending submissions.
        state.baseline = deps.agentInputs(tabId);
        state.unavailable = undefined;
        if (state.pendingUser && state.pendingUser.origin !== (typeof frame.securityOrigin === 'string' ? frame.securityOrigin : '')) clearPendingUser(state);
        const candidate = state.candidate;
        if (candidate?.phase === 'submitted') {
          if (state.probe) { clearTimeout(state.probe); state.probe = null; }
          candidate.awaitDoc = true;
          // Main navigation removes child frames, so evaluate their submissions against the new main document.
          if (typeof frame.id === 'string') candidate.frameId = frame.id;
        }
      } else if (method === 'Page.frameDetached') {
        if (typeof params.frameId === 'string') { state.frames.delete(params.frameId); syncOrigins(tabId, state); }
      } else if (method === 'Page.navigatedWithinDocument') {
        if (typeof params.frameId === 'string' && params.frameId === state.candidate?.frameId) scheduleProbe(tabId, state, true);
      }
    },

    stateOf(tabId) {
      const state = states.get(tabId);
      const candidate = state?.candidate;
      return {
        offer: candidate?.phase === 'offer' ? { id: candidate.id, origin: candidate.origin, username: candidate.username, update: candidate.update, ...(isPlainHttpOrigin(candidate.origin) ? { insecure: true } : {}) } : null,
        ...(state?.unavailable ? { unavailable: state.unavailable } : {}),
        origins: state ? state.origins : [],
      };
    },

    async answer(tabId, offerId, answer) {
      const state = states.get(tabId);
      const candidate = state?.candidate;
      if (!state || !candidate || candidate.phase !== 'offer' || candidate.id !== offerId) return 'gone';
      const partition = deps.partitionOf(tabId);
      if (!partition) { clearCandidate(state); deps.changed(tabId); return 'gone'; }
      if (answer === 'skip') { clearCandidate(state); deps.changed(tabId); return 'skipped'; }
      if (answer === 'never') {
        const done = await deps.vault.never(partition, candidate.origin);
        if (alive(tabId, state) && state.candidate === candidate) { clearCandidate(state); deps.changed(tabId); }
        return done ? 'never' : 'failed';
      }
      const saved = await deps.vault.save(partition, { origin: candidate.origin, username: candidate.username, password: candidate.password });
      if (alive(tabId, state) && state.candidate === candidate) {
        // Replace the offer with a notice if the vault is unavailable. Preserve it for retry on transient failures.
        if (saved.ok || saved.reason === 'no-keyring') clearCandidate(state);
        if (!saved.ok && saved.reason === 'no-keyring') state.unavailable = 'no-keyring';
        deps.changed(tabId);
      }
      return saved.ok ? 'saved' : saved.reason;
    },

    drop(tabId) {
      const state = states.get(tabId);
      if (!state) return;
      clearCandidate(state);
      clearPendingUser(state);
      states.delete(tabId);
    },
  };
}
