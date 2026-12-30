// Manage main process and backend communication, pending requests, readiness, timed calls, responses and shutdown checks.
// Read the backend process and failure message from main.ts dependencies.
import { randomUUID } from 'node:crypto';
import type { UtilityProcess } from 'electron';
import { BACKEND_CLOSE_RESPONSE_LIMIT_MS } from '../shared/close-budget';
import type { SentFrom } from '../shared/contracts';
import { t } from '../shared/i18n/desktop';
import { wireOf } from '../shared/i18n/wire';
import { REQUEST_POLICY } from '../shared/request-policy';

export const CLOSE_TIMEOUT_CODE = 'LAIR_CLOSE_TIMEOUT';
/** Error code for dispatched saves with unknown outcomes. Use this code to retain busy state regardless of wording. */
export const EXPORT_PENDING_CODE = 'LAIR_EXPORT_PENDING';
/** Four potentially uncertain saves cover copies, conversations, notes and diagnostics. */
const EXPORT_KINDS = new Set(['export-file', 'export-session', 'export-delegation', 'export-note', 'save-diagnostics']);
/** `unconfirmed` tells the AI action bridge the work may still finish, so it must not be repeated. Screens read `code`. */
const exportPending = (text: string): Error => Object.assign(new Error(text), { code: EXPORT_PENDING_CODE, unconfirmed: true });
/** A missing backend reply by the deadline triggers forced termination during shutdown preflight.
 * Tag mutations with code 'timeout' so local, remote and web clients recognize uncertain outcomes independently of text.
 * Omit it on reads. The remote file body route rethrows coded errors and would return timeout with HTTP 200. */
export class BackendTimeoutError extends Error {
  /** Set on reads too: some changing requests are not in REQUEST_POLICY. The action runner knows which actions only read. */
  readonly unconfirmed = true;
  constructor(message: string, readonly code?: 'timeout') { super(message); }
}
/** Collect change kinds from the request classification table once at module load. */
const CHANGE_KINDS: ReadonlySet<string> = new Set(Object.entries(REQUEST_POLICY).filter(([, policy]) => policy.access === 'change').map(([kind]) => kind));
/** Backend exit or disconnection rejected pending calls without an explicit reply. Verify exit and terminate if needed. */
export class BackendLostError extends Error {}

// Derive tempVisible solely from gateway origin and include it only with remote for temporary chat access.
// sentFrom and appAction belong in the envelope. Use trusted gateway origin and strip body values. appAction requests compact results instead of a full Snapshot.
export type CallBackendOptions = { onFinished?: () => void; remoteBeforePost?: () => void; remote?: true; tempVisible?: true; insideOnly?: true; sentFrom?: SentFrom; appAction?: true };

// Allow up to 5 seconds for final checkpoints and saves to leave the active list before counting them in quit, restart and remote checks.
const ENDING_POLL_MS = 100;
const ENDING_WAIT_MS = 5000;

/** Backend status includes active requests, those finishing, running delegations, save error text and temporary chats. Default counts to zero and text to empty. */
export type BackendStatus = { active: number; ending: number; delegations: number; storageError: string; temporary: number };

export type BackendLinkDependencies = {
  /** Current backend process (main.ts backend). */
  backend: () => UtilityProcess | undefined;
  /** Backend failure message (main.ts backendFailure). Empty means no failure. */
  failure: () => string;
  /** Notify the window of calls to a failed backend. */
  showFailure: (text: string) => void;
  /** Read and set main.ts backendClosing. */
  closing: () => boolean;
  setClosing: (on: boolean) => void;
  /** Normal shutdown acknowledged (main.ts backendClosedNormally = true). */
  markClosedNormally: () => void;
  log: (line: string) => void;
};

export function createBackendLink(deps: BackendLinkDependencies) {
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer?: NodeJS.Timeout; closing: boolean; onFinished?: () => void }>();
  let readyResolve: () => void;
  let readyReject: (error: Error) => void;
  function waitForReady(): Promise<void> {
    const promise = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    // Prevent an unhandled rejection from exiting the app if initialization fails before renderer requests.
    void promise.catch(() => {});
    return promise;
  }
  let ready = waitForReady();

  // Track readiness separately because the promise rejects on failure and otherwise stays pending until ready. Shutdown cannot wait indefinitely.
  let isReady = false;

  function markReady(): void {
    isReady = true;
    readyResolve();
  }

  function failPending(text: string, stopped = false, restarting = false): void {
    // Calls before initial readiness remain unsent. Keep waiting on the same promise across restarts.
    if (!restarting) readyReject(new Error(text));
    else if (isReady) ready = waitForReady();
    isReady = false;
    for (const [id, request] of pending) {
      clearTimeout(request.timer);
      // Confirm copy completion only on actual response or process exit. Connection errors are inconclusive.
      if (request.onFinished && !stopped) {
        request.reject(exportPending(t('desktop.backend.exportStopped', { text })));
        continue;
      }
      request.onFinished?.();
      request.reject(new BackendLostError(text));
      pending.delete(id);
    }
  }

  async function call(request: unknown, options?: CallBackendOptions | (() => void)): Promise<unknown> {
    const onFinished = typeof options === 'function' ? options : options?.onFinished;
    const remoteBeforePost = typeof options === 'function' ? undefined : options?.remoteBeforePost;
    // Only the main process sets the remote envelope flag. The backend ignores body values.
    const remote = typeof options === 'function' ? undefined : options?.remote;
    const tempVisible = remote === true && typeof options !== 'function' && options?.tempVisible === true;
    const insideOnly = remote === true && typeof options !== 'function' && options?.insideOnly === true;
    const sentFrom = typeof options === 'function' ? undefined : options?.sentFrom;
    const appAction = typeof options !== 'function' && options?.appAction === true;
    const failure = deps.failure();
    if (failure) {
      // Keep stopped backend connections offline after reopening a window.
      deps.showFailure(failure);
      throw new Error(failure);
    }
    if (!isReady) {
      // Route close before readiness directly to forced termination. Normal requests including status wait for readiness.
      const earlyKind = (request as { kind?: string })?.kind;
      if (earlyKind === 'close') throw Object.assign(new Error(t('desktop.backend.closeTimeout')), { code: CLOSE_TIMEOUT_CODE });
    }
    const generation = ready;
    await generation;
    if (generation !== ready || !isReady) throw new BackendLostError(deps.failure() || t('desktop.backend.errorGeneric'));
    if (!deps.backend()) throw new Error(t('desktop.backend.notReady'));
    if (deps.closing() && (request as { kind?: string })?.kind === 'save-draft') throw new Error(t('desktop.backend.closingDraft'));
    // Reject note saves and deletions during close so the renderer sees failure instead of losing accepted changes.
    if (deps.closing() && ((request as { kind?: string })?.kind === 'note-save' || (request as { kind?: string })?.kind === 'note-delete')) throw new Error(t('desktop.quitting'));
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const closing = (request as { kind?: string })?.kind === 'close';
      const kind = (request as { kind?: string })?.kind;
      // After host acceptance of remote upload commits, wait without a timer for import-files and source-add-upload replies.
      const releaseBackendTimerOnRemoteUpload = (kind === 'import-files' || kind === 'source-add-upload')
        && typeof (request as { uploadId?: unknown }).uploadId === 'string' && !!remoteBeforePost;
      // Allow close the combined phase budget (BACKEND_CLOSE_RESPONSE_LIMIT_MS). The caller terminates on timeout. Terminal and gateway cleanup follow separately.
      let timer: NodeJS.Timeout | undefined = setTimeout(() => {
        if (EXPORT_KINDS.has(kind ?? '')) {
          reject(exportPending(t('desktop.backend.exportPending')));
          return;
        }
        pending.delete(id);
        onFinished?.();
        if (closing) {
          // On missing shutdown acknowledgment the caller forces termination without returning to an error dialog.
          reject(Object.assign(new Error(t('desktop.backend.closeTimeout')), { code: CLOSE_TIMEOUT_CODE }));
          return;
        }
        reject(new BackendTimeoutError(t('desktop.backend.slow'), CHANGE_KINDS.has(kind ?? '') ? 'timeout' : undefined));
      // Skill description translation makes multiple engine calls (5 minutes per chunk) before one reply. Allow a long wait with progress and cancellation in the UI.
      // Cancelling a finished turn replies after its closing steps (apply to main, checkpoint).
      // Response and chat summaries wait for engine completion (5 minutes per call). agy takes about 20 seconds, so 15 seconds would report saved summaries as timed out.
      }, closing ? BACKEND_CLOSE_RESPONSE_LIMIT_MS : kind === 'import-lair' || kind === 'backup-records' ? 3_600_000 : kind === 'skill-translate-run' ? 1_800_000 : kind === 'inspect-lair-import' ? 300000
        : ['import-files', 'import-image', 'stage-files', 'multi-send', 'preview-file', 'file-info', 'export-file', 'send', 'send-cancel', 'repeat-turn', 'reply-summary-run', 'conversation-summary-run'].includes(kind ?? '') ? 300000
          : kind === 'check-engine' || kind === 'engine-path' || kind === 'engine-install' || kind === 'engine-update' || kind === 'engine-update-cancel' || kind === 'first-run' || kind === 'compact' || kind === 'secret-store' || kind === 'mcp-login-finish' || kind === 'account-login' ? 60000 : 15000);
      pending.set(id, { resolve, reject, timer, closing, onFinished });
      try {
        if (closing) deps.setClosing(true);
        remoteBeforePost?.();
        if (releaseBackendTimerOnRemoteUpload && timer) {
          clearTimeout(timer);
          timer = undefined;
          const item = pending.get(id);
          if (item) item.timer = undefined;
        }
        deps.backend()!.postMessage({ id, request, ...(remote ? { remote: true, ...(tempVisible ? { tempVisible: true } : {}), ...(insideOnly ? { insideOnly: true } : {}) } : {}),
          ...(sentFrom ? { sentFrom } : {}), ...(appAction ? { appAction: true } : {}) });
      }
      catch (error) {
        if (closing) deps.setClosing(false);
        clearTimeout(timer);
        pending.delete(id);
        onFinished?.();
        reject(error);
      }
    });
  }

  function respond(id: string, message: { value?: unknown; error?: string; code?: string; rejectedSend?: boolean; i18n?: unknown }): void {
    const request = pending.get(id);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(id);
    request.onFinished?.();
    if (message.error) {
      if (request.closing) deps.setClosing(false);
      // Preserve backend error codes. The remote gateway maps OS codes to protocol codes.
      const failure = new Error((message.rejectedSend ? 'LAIR_SEND_REJECTED:' : '') + message.error);
      if (typeof message.code === 'string') Object.assign(failure, { code: message.code });
      // Forward backend wire text to renderer errors (ipc-errors.ts) and remote responses.
      const i18n = wireOf(message);
      request.reject(i18n ? Object.assign(failure, { i18n }) : failure);
    }
    else {
      if (request.closing) deps.markClosedNormally();
      request.resolve(message.value);
    }
  }

  async function readStatus(): Promise<BackendStatus> {
    const value = await call({ kind: 'status' });
    const raw = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
    const count = (field: unknown): number => typeof field === 'number' ? field : 0;
    return { active: count(raw.active), ending: count(raw.ending), delegations: count(raw.delegations), storageError: typeof raw.storageError === 'string' ? raw.storageError : '', temporary: count(raw.temporary) };
  }

  async function status(): Promise<BackendStatus> {
    let last = await readStatus();
    const deadline = Date.now() + ENDING_WAIT_MS;
    // Poll briefly only while ending > 0 with no other requests or delegations.
    // Wait only for the remaining time per poll. On timeout use the last status for prompts or blockers and discard late replies and errors.
    while (last.ending > 0 && last.active - last.ending + last.delegations === 0) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(ENDING_POLL_MS, left)));
      const next = readStatus();
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); });
      const got = await Promise.race([next, expired]).finally(() => clearTimeout(timer));
      if (!got) { next.catch(() => undefined); break; }
      last = got;
    }
    return last;
  }

  /**
   * Quit and restart preflight reports not-ready before readiness or unresponsive on subsequent timeout or exit to trigger forced termination.
   * Propagate explicit backend errors unchanged.
   */
  async function statusForClose(): Promise<BackendStatus | 'unresponsive' | 'not-ready'> {
    if (!isReady) {
      deps.log('종료 사전 확인에 실행부가 답하지 않았어 · 아직 준비 전');
      return 'not-ready';
    }
    try {
      return await status();
    } catch (error) {
      if (error instanceof BackendTimeoutError || error instanceof BackendLostError) {
        deps.log(`종료 사전 확인에 실행부가 답하지 않았어 · ${error.message}`);
        return 'unresponsive';
      }
      throw error;
    }
  }

  return { get ready() { return ready; }, isReady: () => isReady, markReady, failPending, call, respond, status, statusForClose };
}
