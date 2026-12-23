import type { Origin } from '../host/request-gate';
import type { Draft } from '../shared/contracts';
import { t } from '../shared/i18n/desktop';
import { WireError, wire } from '../shared/i18n/wire';
import type { CallBackendOptions } from './backend-link';
import type { IpcEventChannel } from '../shared/ipc-channels';
import type { IpcRegister } from './ipc-register';
import type { PageContext, WindowRegistry } from './targets/window-registry';
import type { ComputerEntry } from '../shared/window-bridge';
import { computerListForAi } from './targets/ai-computer-route';

const SESSION_ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
/** Prefix of backend store.saveDraft version conflict errors, followed by the current draft JSON. */
const DRAFT_CONFLICT = 'LAIR_DRAFT_CONFLICT:';

interface SessionHistoryDependencies {
  handle: IpcRegister['handle'];
  callBackend(request: unknown, options?: CallBackendOptions): Promise<unknown>;
  /** Build origin options with remote metadata. Return undefined for local windows. */
  remoteOptions(origin: Origin): CallBackendOptions | undefined;
  /** Is the app exiting? */
  isQuitting(): boolean;
  /** Is the backend closing or already closed normally? Only draft saves check this. */
  isBackendClosing(): boolean;
  /** Resolve the sending IPC page through the registry or return null. */
  fromSender: WindowRegistry['fromSender'];
  /** Send to pages targeting 'local', excluding except. */
  toLocal(channel: IpcEventChannel, args: unknown[], options?: { except?: PageContext }): unknown;
  /** Notify remote connections of draft changes, excluding exceptDeviceId if supplied. Limit temporary drafts to authorized viewers. */
  sendDraftChanged(sessionId: string, draft: unknown, exceptDeviceId: string | undefined, temporary: boolean): void;
  /** Window header computer list from targets/computers-ipc.ts list. AI history.list-computers returns this directly without a backend call. */
  computers(): ComputerEntry[];
}

export interface SessionHistoryChannels {
  /** Shared draft save for windows, remote requests and AI actions. Callers recheck the registry immediately before remote delivery. */
  saveDraftFrom(origin: Origin, sessionId: unknown, text: unknown, expectedRevision: unknown): Promise<unknown>;
  /** Named history.<kind> actions shorten only the AI draft reply after notifications. Send other forAi requests unchanged to the backend. */
  request(origin: Origin, request: Record<string, unknown>): Promise<unknown>;
}

/**
 * Session history covers handoffs, compaction, delegation, results, search, session state, file lists and unused copy removal, plus draft saves.
 * The backend validates values. This layer handles shutdown checks and notifications.
 */
export function registerSessionHistory(deps: SessionHistoryDependencies): SessionHistoryChannels {
  const guard = (): void => { if (deps.isQuitting()) throw new Error(t('desktop.quitting')); };
  // Attach the sending page to a fresh origin for each window request. The save path returns that origin unchanged before notification.
  const pageOf = new WeakMap<Origin, PageContext>();
  // AI saves notify all local windows and the requesting device (notifyAll). Preserve normal rules for window and remote saves.
  const saveDraft = async (origin: Origin, sessionId: unknown, text: unknown, expectedRevision: unknown, notifyAll: boolean): Promise<unknown> => {
    if (deps.isBackendClosing()) throw new Error(t('desktop.backend.closingDraft'));
    // Distinguish excessive length from malformed input.
    if (typeof text === 'string' && text.length > 50000) {
      const max = (50_000).toLocaleString('en-US');
      throw new WireError(wire('wireWork.draft.tooLong', { max }), t('desktop.draft.tooLong', { max }));
    }
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)
      || typeof text !== 'string' || typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new WireError(wire('wireWork.draft.unknown'), t('desktop.draft.unknown'));
    }
    const draft = await deps.callBackend({ kind: 'save-draft', sessionId, text, expectedRevision }, deps.remoteOptions(origin));
    // Use only dedicated draft notifications for saves from other devices to avoid redundant change events.
    // The saving page renders its own result. Notify other pages on the same target or all windows for remote origins or notifyAll.
    const from = !notifyAll && origin.kind === 'window' ? pageOf.get(origin) : undefined;
    deps.toLocal('lair:draft-changed', [sessionId, draft], from ? { except: from } : undefined);
    // Send temporary session drafts only to connections allowed to view temporary sessions.
    deps.sendDraftChanged(sessionId, draft, !notifyAll && origin.kind === 'remote' ? origin.deviceId : undefined, (draft as { temporary?: true } | null)?.temporary === true);
    return draft;
  };

  /** For AI saves, notify with the full result and return a short reply. Include the current version in concise conflict errors. */
  const saveDraftForAi = async (origin: Origin, request: Record<string, unknown>): Promise<unknown> => {
    try {
      const draft = await saveDraft(origin, request.sessionId, request.text, request.expectedRevision, true) as Draft;
      return { sessionId: request.sessionId, revision: draft.revision, length: draft.text.length };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (!message.startsWith(DRAFT_CONFLICT)) throw error;
      let revision: unknown;
      try { revision = (JSON.parse(message.slice(DRAFT_CONFLICT.length)) as { revision?: unknown }).revision; } catch { revision = undefined; }
      if (typeof revision === 'number') {
        throw new WireError(wire('wireWork.aiResult.draftConflictAt', { revision }), `초안이 다른 곳에서 바뀌었습니다. 지금 버전 ${revision} 입니다. history.session-state 로 다시 읽고 그 버전으로 저장하세요.`);
      }
      throw new WireError(wire('wireWork.aiResult.draftConflict'), '초안이 다른 곳에서 바뀌었습니다. history.session-state 로 다시 읽고 그 버전으로 저장하세요.');
    }
  };

  // Full handoff text prepended to the request. The backend validates IDs.
  deps.handle('lair:read-handoff', async (_event, sessionId: unknown, turnId: unknown) => {
    guard();
    return deps.callBackend({ kind: 'read-handoff', sessionId, turnId });
  });
  // Full summary the engine resumes from after compaction. The backend validates IDs.
  deps.handle('lair:read-compaction', async (_event, sessionId: unknown, compactionId: unknown) => {
    guard();
    return deps.callBackend({ kind: 'read-compaction', sessionId, compactionId });
  });
  // Full delegation instructions and results plus result text prepended to the request. The backend validates IDs.
  deps.handle('lair:read-delegation', async (_event, sessionId: unknown, delegationId: unknown) => {
    guard();
    return deps.callBackend({ kind: 'read-delegation', sessionId, delegationId });
  });
  deps.handle('lair:read-delivery', async (_event, sessionId: unknown, turnId: unknown) => {
    guard();
    return deps.callBackend({ kind: 'read-delivery', sessionId, turnId });
  });
  // Check requests outside the current window of search results in the open session.
  deps.handle('lair:find-in-session', async (_event, sessionId: unknown, query: unknown) => {
    guard();
    return deps.callBackend({ kind: 'find-in-session', sessionId, query });
  });
  // State of one session in the pane receiving reply fragments. The backend validates values.
  deps.handle('lair:session-state', async (_event, sessionId: unknown, turnLimit: unknown, known?: unknown, records?: unknown, recordScope?: unknown, localKnown?: unknown) => {
    guard();
    return deps.callBackend({ kind: 'session-state', sessionId, turnLimit, known, records, ...(localKnown ? { localKnown } : {}), ...(recordScope === 'view' || (typeof recordScope === 'object' && recordScope !== null) ? { recordScope } : {}) });
  });
  deps.handle('lair:list-session-files', async (_event, sessionId: unknown, filter: unknown) => {
    guard();
    return deps.callBackend({ kind: 'list-session-files', sessionId, filter });
  });
  // Remove selected unused copies. The renderer prompts for confirmation and the backend rechecks targets.
  deps.handle('lair:remove-unused-files', async (_event, targets: unknown) => {
    guard();
    return deps.callBackend({ kind: 'remove-unused-files', targets });
  });
  deps.handle('lair:list-file-sessions', async () => {
    guard();
    return deps.callBackend({ kind: 'list-file-sessions' });
  });
  deps.handle('lair:save-draft', async (event, sessionId: unknown, text: unknown, expectedRevision: unknown) => {
    const origin: Origin = { kind: 'window' };
    const ctx = deps.fromSender(event);
    if (ctx) pageOf.set(origin, ctx);
    return saveDraft(origin, sessionId, text, expectedRevision, false);
  });

  return {
    saveDraftFrom: (origin, sessionId, text, expectedRevision) => saveDraft(origin, sessionId, text, expectedRevision, false),
    request: (origin, request) => {
      guard();
      // Return the main process computer list directly without calling the backend.
      if (request.kind === 'list-computers') return Promise.resolve(computerListForAi(deps.computers()));
      return request.kind === 'save-draft' ? saveDraftForAi(origin, request) : deps.callBackend(request, deps.remoteOptions(origin));
    },
  };
}
