// Runtime approval policies for external origins and risky browser actions.
import type { BrowserCall } from '../shared/preview-agent';
import { autoApproves } from './session-approval';
import { BROWSER_ACTION_RISKS, BROWSER_RISK_MODE_DEFAULTS, type BrowserActionRisk, type BrowserOriginScope } from '../shared/browser-origins';
import type { Approval, Session, Turn } from '../shared/contracts';
import type { ApprovalDecision } from './engine-contract';
import { wire, wireLocal, type WireText } from '../shared/i18n/wire';
import type { InstructionLanguage } from '../shared/engine-text';
import { samePath } from './path-compare';
import { message } from './requests/common';

/** Service dependencies supplied at construction and called on demand. */
export interface BrowserOriginDeps {
  /** Open an approval card via openApproval and return a promise for the answer. */
  openApproval(session: Session, turn: Turn, signal: AbortSignal, fields: Pick<Approval, 'kind' | 'cwd' | 'origin' | 'url'>, body: string, bodyI18n?: WireText): { approval: Approval; decision: Promise<ApprovalDecision> };
  /** Read, add and remove persistent origin grants by project key in the store. */
  readOrigins(projectKey: string): string[];
  addOrigin(projectKey: string, origin: string): void;
  removeOrigin(projectKey: string, origin: string): void;
  /** Read and remove remembered risky action grants by project key for permission list requests. */
  readGrants(projectKey: string): Array<{ origin: string; risk: BrowserActionRisk }>;
  removeGrant(projectKey: string, origin: string, risk: BrowserActionRisk): void;
  /** Reuse browserProjectKey to derive the chat workspace key. */
  projectKey(folder: string): string;
  /** Allowlist management covers registered project paths, chat workspaces and worktrees. */
  knownFolders(): string[];
  /** Log one error line via reportError. */
  reportError(text: string, i18n?: WireText): void;
  /** Check browserStopped for a browser-only stop on this request. */
  stopped(sessionId: string, turnId: string): boolean;
  consented(): boolean;
  /** One-time origin grants by attemptId. The service reads and clears the same map. */
  attemptOrigins: Map<string, Set<string>>;
}

export function createBrowserOrigins(deps: BrowserOriginDeps) {
  /** Await external origin approval and add allowed origins to the project or attempt set. */
  async function ask(session: Session, turn: Turn, signal: AbortSignal, origin: string, url: string, language: InstructionLanguage): Promise<{ refused: boolean; notice?: string }> {
    if (signal.aborted || deps.stopped(session.id, turn.id) || !turn.attemptId) return { refused: true };
    if (autoApproves(session, turn.execution?.approval, deps.consented())) {
      grant(session.projectPath, turn.attemptId, origin, 'once');
      return { refused: false };
    }
    let opened: { approval: Approval; decision: Promise<ApprovalDecision> };
    try {
      // Send Korean fallback text and a wire key for UI localization. Fix the engine notice below to the chat's reply language.
      opened = deps.openApproval(session, turn, signal, { kind: 'browser-origin', cwd: session.projectPath, origin, url },
        /* i18n-keep: legacy fallback localized via bodyI18n */ `에이전트가 외부 주소를 열려고 해 · ${origin}`, wire('wireExtra.browser.originNotice', { origin }));
    } catch { return { refused: true }; }
    const decision = await opened.decision;
    if (signal.aborted || decision !== 'accept' || opened.approval.status !== 'accepted') return { refused: true };
    // Skip persistence and retries if browser operations stopped during approval.
    if (deps.stopped(session.id, turn.id)) return { refused: true, notice: wireLocal(wire('wireExtra.browser.stoppedNotice'), '사용자가 이 요청의 브라우저 조작을 멈췄어.', language) };
    const granted = grant(session.projectPath, turn.attemptId, origin, opened.approval.scope);
    const notice = granted.failure === undefined ? undefined
      : wireLocal(wire('wireExtra.browser.saveFailedNotice', { error: granted.failure }), `프로젝트 허용으로 저장하지 못해 이번만 허용했어. ${granted.failure}`, language);
    return { refused: false, ...(notice ? { notice } : {}) };
  }

  /**
   * Record origins from cards and blocked navigation approvals. Persist project grants and use the attempt set for one-time grants or save failures.
   * saved indicates successful project persistence. failure holds any save error text.
   */
  function grant(folder: string, attemptId: string, origin: string, scope: BrowserOriginScope | undefined): { saved: boolean; failure?: string } {
    let failure: string | undefined;
    if (scope === 'project' || scope === 'project-all') {
      try { deps.addOrigin(deps.projectKey(folder), origin); return { saved: true }; }
      catch (error) { failure = message(error); deps.reportError('허용한 출처를 저장하지 못해 이번만 허용했어.', wire('wireExtra.browser.originSaveFailed')); }
    }
    const set = deps.attemptOrigins.get(attemptId) ?? new Set<string>();
    set.add(origin);
    deps.attemptOrigins.set(attemptId, set);
    return failure === undefined ? { saved: false } : { saved: false, failure };
  }

  /** One-time origins for this attempt in creation order. */
  const attemptOriginsOf = (attemptId: string): string[] => [...deps.attemptOrigins.get(attemptId) ?? []];

  /** Require an exact known folder path for allowlist management. Prefix matches are insufficient. */
  function folderKnown(folder: string): boolean {
    return deps.knownFolders().some(known => samePath(known, folder));
  }

  return { ask, grant, attemptOriginsOf, stopped: deps.stopped, folderKnown, projectKey: deps.projectKey, readOrigins: deps.readOrigins, addOrigin: deps.addOrigin, removeOrigin: deps.removeOrigin,
    readGrants: deps.readGrants, removeGrant: deps.removeGrant };
}

export type BrowserOrigins = ReturnType<typeof createBrowserOrigins>;

/** Per-action risk approval modes and automatic web origin approval for browser calls. */
export function riskModes(auto: boolean): NonNullable<BrowserCall['riskModes']> {
  // The shared default passes payments, so ask for them here unless approval is automatic.
  const modes: NonNullable<BrowserCall['riskModes']> = { ...BROWSER_RISK_MODE_DEFAULTS, payment: 'ask', autoApproveOrigins: auto };
  if (auto) {
    for (const risk of BROWSER_ACTION_RISKS) modes[risk] = 'allow';
  }
  return modes;
}
