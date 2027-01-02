// Attach, detach and list child sessions and report to parents using injected functions without importing the service or runtime.
// The service forwards requests after storage error and workspace restart checks, outside appRequests.
import { engineText } from '../../shared/engine-text';
import { wire, WireError } from '../../shared/i18n/wire';
import { assertLocalModelsPublic } from '../engine-switch';
import type { EngineAccount, SentFrom, Session, Snapshot, SubSessionChild } from '../../shared/contracts';
import type { LocalHandoffDraft, ReportToParentResult, SessionParentRequest } from '../../shared/requests/session-parent';
import { steerLive } from '../delivery-queue';
import { clearNoParentReport } from '../turn-state';
import { attachToParent, childrenView, detachFromParent, type RelationDeps, type SubSessionDeps } from '../sub-sessions';
import { localHandoffDraft } from './local-handoff';

/** Single result line visible only to the model. */
const REPORT_TEXT = {
  done: {
    ko: /* i18n-keep: model-only AI action result */ '이 답이 끝나면 부모 대화에 결과가 전달됩니다.',
    en: 'When this answer ends, the result is delivered to the parent conversation.',
  },
  notRunning: {
    ko: /* i18n-keep: model-only AI action result */ '이 대화에서 지금 도는 요청에서만 부를 수 있어 표시하지 않았습니다.',
    en: 'This can only be called from the request currently running in this conversation, so nothing was marked.',
  },
};

export interface SessionParentDeps {
  /** Service dependencies for child session results and relationships (sub-sessions.ts). */
  sub: RelationDeps & Pick<SubSessionDeps, 'textLanguageOf' | 'engineLanguageOf'>;
  /** Look up accounts so local handoff drafts can recheck the connection used at failure. */
  account(id: string): EngineAccount | undefined;
  /** User auto-compaction token threshold, also the local handoff budget cap. */
  autoCompact(session: Session): number | undefined;
  /** Release a concurrency slot and return true if released. */
  release(childId: string): boolean;
  /** Wake items waiting for a slot. */
  wake(): void;
  changed(): void;
  snapshot(sessionId: string): Snapshot;
  /** Name of the other computer owning the session or undefined. */
  folderExists(folderId: string): boolean;
  /** Whether the session is preparing to send, planning or accepting direct delegation. */
  busy(sessionId: string): boolean;
}

export function createSessionParentRequests(deps: SessionParentDeps) {
  /** Clear only the active caller's parent-report suppression flag. Preserve other requests and sessions. */
  function reportToParent(sessionId: string, caller: SentFrom | undefined): ReportToParentResult {
    const session = deps.sub.session(sessionId);
    if (!session) throw new WireError(wire('wireWork.request.sessionMissing'));
    if (!session.parent) throw new WireError(wire('wireWork.request.parentMissing'), '부모 대화가 없어 결과를 전달할 수 없어.');
    const language = deps.sub.engineLanguageOf(session);
    const turn = caller?.via === 'ai' && caller.sessionId === session.id ? session.turns.find(item => item.id === caller.turnId) : undefined;
    if (!turn || !steerLive(turn)) return { reported: false, message: engineText(REPORT_TEXT.notRunning, language) };
    // Clear the flag on the running request object shared by progress and final saves, as for clearing insertion flags.
    if (turn.noParentReport) { clearNoParentReport(turn); deps.changed(); }
    return { reported: true, message: engineText(REPORT_TEXT.done, language) };
  }

  return {
    handle(request: SessionParentRequest, caller?: SentFrom): Snapshot | SubSessionChild[] | ReportToParentResult | Promise<LocalHandoffDraft> {
      if (request.kind === 'local-handoff-draft') return (assertLocalModelsPublic(), localHandoffDraft(request.sessionId, request.turnId, { session: deps.sub.session, account: deps.account, textLanguageOf: deps.sub.textLanguageOf, autoCompact: deps.autoCompact }));
      if (request.kind === 'session-children') return childrenView(request.sessionId, deps.sub);
      if (request.kind === 'report-to-parent') return reportToParent(request.sessionId, caller);
      if (request.kind === 'session-detach-parent') {
        const session = deps.sub.session(request.sessionId);
        if (session && detachFromParent(session, deps.sub)) {
          deps.release(session.id);
          deps.wake();
          deps.changed();
        }
        return deps.snapshot(request.sessionId);
      }
      const place = {
        assertOwned: (session: Session): void => {
        },
        folderExists: deps.folderExists,
        busy: deps.busy,
      };
      const child = attachToParent(request.sessionId, request.parentSessionId, caller, place, deps.sub);
      deps.changed();
      return deps.snapshot(child.id);
    },
  };
}

export type SessionParentRequests = ReturnType<typeof createSessionParentRequests>;
