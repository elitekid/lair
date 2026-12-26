// Execute browser tool calls with only the required service functions.
import type { Session, Turn } from '../shared/contracts';
import { engineText, type InstructionLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import { READ_ONLY_OPS, type BrowserAction, type BrowserResult } from '../shared/preview-agent';
import type { EffectIntent } from './automation/action-types';
import { createUploadAttachmentFinder } from './browser-attachments';
import type { BrowserCallReply } from './browser-call-result';
import type { BrowserCowork, BrowserHandoffEntry } from './browser-cowork';
import type { BrowserOrigins } from './browser-origins';
import { discardUploads, prepareCallUploads, type BrowserPrepareJob } from './browser-upload';
import { BROWSER_CAPTURE_LIMIT, BROWSER_STEP_IMAGE_LIMIT, BROWSER_STEP_LIMIT } from './browser-tools';
import type { FileAccess } from './files';

export interface BrowserToolCallDeps {
  isTemporary(sessionId: string): boolean;
  dataDirectory(): string;
  workspacePath(): string | null;
  sessions(): ReadonlyMap<string, Session>;
  closing(): boolean;
  hasBrowserBridge(): boolean;
  browserStopped: ReadonlySet<string>;
  browserHandoffs: ReadonlyMap<string, BrowserHandoffEntry>;
  browserShotsPending: Map<string, number>;
  browserStepPending: Map<string, number>;
  browserPrepares: Map<string, Set<BrowserPrepareJob>>;
  engineLanguageOf(session: Pick<Session, 'instructionLanguage'> | undefined): InstructionLanguage;
  isCurrent(session: Session, turn: Turn): boolean;
  filesFor(sessionId: string | null | undefined): Pick<FileAccess, 'resolve'>;
  copyHome(sessionId: string): string | undefined;
  browserExchange(session: Session, turn: Turn, action: BrowserAction, signal?: AbortSignal, unlimited?: boolean, stepImage?: boolean): Promise<BrowserResult | 'ended' | 'timeout'>;
  finishBrowserCall(session: Session, turn: Turn, action: BrowserAction, result: BrowserResult): Promise<BrowserCallReply>;
  askOrigin: BrowserOrigins['ask'];
  coworkHandoff: BrowserCowork['handoff'];
  coworkApproveAction: BrowserCowork['approveAction'];
  coworkTakeover: BrowserCowork['takeover'];
  /** Record effects of mutations via createEffectIntent in automation/effect-gate.ts. Recording failures never throw. */
  effectIntent: EffectIntent;
}

/**
 * Derive the effect outcome from the final desktop reply. Missing replies (request end, timeout or exception) and uncertain dispatch yield unknown.
 * Dialogs and blocked navigation count as success if acted. Other incomplete dispatched actions are unknown. Pre-dispatch blocks are failed.
 */
function effectResult(result: BrowserResult | 'ended' | 'timeout' | undefined): 'done' | 'failed' | 'unknown' {
  if (result === undefined || result === 'ended' || result === 'timeout') return 'unknown';
  if (result.outcome === 'done' || result.outcome === 'navigated') return 'done';
  if (result.acted) return result.outcome === 'dialog' || result.outcome === 'blocked' ? 'done' : 'unknown';
  return result.outcome === 'timeout' || result.outcome === 'cancelled' ? 'unknown' : 'failed';
}

/** Record only tab IDs, omitting URLs and input. Use 'tab' for malformed IDs and 'new-tab' for actions such as open without a tab. */
function effectTarget(action: BrowserAction): string {
  if (!('tabId' in action)) return 'new-tab';
  return /^[A-Za-z0-9_-]{1,64}$/.test(action.tabId) ? action.tabId : 'tab';
}

/** Allow images below 200 total steps including drops and 60 total images including reservations. */
function stepImageAllowed(deps: Pick<BrowserToolCallDeps, 'browserStepPending'>, turn: Turn): boolean {
  const steps = turn.browser?.steps ?? [];
  if (steps.length + (turn.browser?.stepsDropped ?? 0) >= BROWSER_STEP_LIMIT) return false;
  return steps.filter(item => item.image).length + (deps.browserStepPending.get(turn.id) ?? 0) < BROWSER_STEP_IMAGE_LIMIT;
}

/** finishBrowserCall adds state only for desktop results. Rejections, request ends, unconfirmed outcomes and human control lack state. */
export async function browserToolCallInner(deps: BrowserToolCallDeps, sessionId: string, turnId: string, tool: string, action: BrowserAction, signal: AbortSignal): Promise<BrowserCallReply> {
  const refuse = (text: string) => ({ text, isError: true });
  if (deps.isTemporary(sessionId)) return refuse(engineText(SERVICE_ENGINE_TEXT.toolTemporary, deps.engineLanguageOf(deps.sessions().get(sessionId))));
  const ended = engineText(SERVICE_ENGINE_TEXT.browserEnded, deps.engineLanguageOf(deps.sessions().get(sessionId)));
  const find = () => {
    const session = deps.sessions().get(sessionId);
    const turn = session?.turns.find(item => item.id === turnId);
    return session && turn && !deps.closing() && !signal.aborted && deps.isCurrent(session, turn) ? { session, turn } : undefined;
  };
  let live = find();
  if (!live) return refuse(ended);
  if (!deps.hasBrowserBridge()) return refuse(engineText(SERVICE_ENGINE_TEXT.browserNone, deps.engineLanguageOf(deps.sessions().get(sessionId))));
  if (deps.browserStopped.has(`${sessionId}:${turnId}`)) return refuse(engineText(SERVICE_ENGINE_TEXT.browserStopped, deps.engineLanguageOf(deps.sessions().get(sessionId))));
  // Reject other browser tools in this chat while a handoff approval gives the human control.
  // Human control starts at browser_handoff invocation, even before pending approval. Reject overlapping handoffs with the same message.
  if (live.turn.approvals?.some(item => item.kind === 'browser-handoff' && item.status === 'pending')
    || [...deps.browserHandoffs.values()].some(item => item.attemptId === live!.turn.attemptId)) return refuse(engineText(SERVICE_ENGINE_TEXT.browserHumanTurn, deps.engineLanguageOf(deps.sessions().get(sessionId))));
  // Grok cannot read images to obtain coordinates. Reject before desktop dispatch.
  if (live.turn.execution?.engine === 'grok'
    && ((action.op === 'click' && (action.x !== undefined || action.y !== undefined))
      || (action.op === 'drag' && [action.from, action.to].some(end => end.x !== undefined || end.y !== undefined)))) {
    return refuse(engineText(SERVICE_ENGINE_TEXT.browserNoImage, deps.engineLanguageOf(deps.sessions().get(sessionId))));
  }
  if (action.op === 'handoff-start') return deps.coworkHandoff(live.session, live.turn, action, signal, find);
  if (action.op === 'upload') {
    const prepared = await prepareCallUploads({
      dataDir: deps.dataDirectory(),
      turnId,
      workFolder: live.turn.execution?.projectPath ?? live.session.projectPath,
      files: action.files,
      attachments: createUploadAttachmentFinder(live.session, file => deps.filesFor(sessionId).resolve(deps.workspacePath()!, sessionId, file), deps.copyHome(sessionId)),
      language: deps.engineLanguageOf(live.session),
      signal,
      jobs: deps.browserPrepares,
      state: () => !find() ? 'gone' : deps.browserStopped.has(`${sessionId}:${turnId}`) ? 'stopped' : 'live',
    });
    live = find();
    if (!live) return refuse(ended);
    if ('refused' in prepared) return refuse(engineText(SERVICE_ENGINE_TEXT.browserStopped, deps.engineLanguageOf(deps.sessions().get(sessionId))));
    if ('error' in prepared) return refuse(prepared.error);
    action = { ...action, files: prepared.files, meta: prepared.meta };
  }
  const shot = action.op === 'screenshot';
  const pending = deps.browserShotsPending.get(turnId) ?? 0;
  if (shot) {
    if ((live.turn.browser?.captures.length ?? 0) + pending >= BROWSER_CAPTURE_LIMIT) return refuse(engineText(SERVICE_ENGINE_TEXT.browserCaptureLimit, deps.engineLanguageOf(deps.sessions().get(sessionId)))(BROWSER_CAPTURE_LIMIT));
    deps.browserShotsPending.set(turnId, pending + 1);
  }
  // Count dropped steps toward the 200-step limit and reservations toward the 60-image limit.
  const stepImage = stepImageAllowed(deps, live.turn);
  if (stepImage) deps.browserStepPending.set(turnId, (deps.browserStepPending.get(turnId) ?? 0) + 1);
  // Record unknown before dispatch. Clear sent during retries and use the last desktop reply in finally to update the effect.
  let settleEffect: ReturnType<EffectIntent> | undefined;
  let sent: BrowserResult | 'ended' | 'timeout' | undefined;
  try {
    if (!READ_ONLY_OPS.has(action.op)) settleEffect = deps.effectIntent({ actor: { kind: 'ai', sessionId }, action: `browser-${action.op}`, target: effectTarget(action) });
    let result = await deps.browserExchange(live.session, live.turn, action, signal, false, stepImage);
    sent = result;
    if (result !== 'ended' && result !== 'timeout' && result.outcome === 'needs-origin' && !result.acted
      && (action.op === 'open' || action.op === 'navigate' || ('tabId' in action && result.tabId === action.tabId))) {
      const origin = result.origin;
      if (!origin) return refuse(result.text);
      live = find();
      if (!live) return refuse(ended);
      if (deps.browserStopped.has(`${sessionId}:${turnId}`)) return refuse(engineText(SERVICE_ENGINE_TEXT.browserStopped, deps.engineLanguageOf(live.session)));
      const asked = await deps.askOrigin(live.session, live.turn, signal, origin, result.url ?? origin, deps.engineLanguageOf(live.session));
      live = find();
      if (!live) return refuse(ended);
      if (deps.browserStopped.has(`${sessionId}:${turnId}`)) return refuse(engineText(SERVICE_ENGINE_TEXT.browserStopped, deps.engineLanguageOf(deps.sessions().get(sessionId))));
      if (asked.refused) return refuse(engineText(SERVICE_ENGINE_TEXT.browserOriginDenied, deps.engineLanguageOf(deps.sessions().get(sessionId))));
      sent = undefined;
      const again = await deps.browserExchange(live.session, live.turn, action, signal, false, stepImage);
      sent = again;
      result = again;
      if (again !== 'ended' && again !== 'timeout' && again.outcome === 'needs-origin') return refuse(engineText(SERVICE_ENGINE_TEXT.browserOriginDenied, deps.engineLanguageOf(deps.sessions().get(sessionId))));
      if (asked.notice && again !== 'ended' && again !== 'timeout') again.text = `${again.text}\n${asked.notice}`;
    }
    // The desktop withheld a risky action. After human approval, retry once with a grant via browser-cowork.ts.
    if (result !== 'ended' && result !== 'timeout' && result.outcome === 'needs-approval' && result.risk) {
      live = find();
      if (!live) return refuse(ended);
      if (deps.browserStopped.has(`${sessionId}:${turnId}`)) return refuse(engineText(SERVICE_ENGINE_TEXT.browserStopped, deps.engineLanguageOf(deps.sessions().get(sessionId))));
      sent = undefined;
      const approved = await deps.coworkApproveAction(live.session, live.turn, action, result.tabId ?? ('tabId' in action ? action.tabId : ''), result.risk, signal, stepImage, find, result);
      // A refusal means the action never ran. Use the initial needs-approval reply.
      if ('refuse' in approved) {
        sent = result;
        if (action.op === 'upload') await discardUploads(action.files);
        return refuse(approved.refuse);
      }
      result = approved.result;
      sent = result;
    }
    live = find();
    // On early return after a stop or request end, retain a text-only step if the action was already dispatched (acted).
    const keepText = async () => {
      if (result === 'ended' || result === 'timeout' || !result.acted || !result.step || deps.closing()) return;
      const owner = deps.sessions().get(sessionId);
      const turn = owner?.turns.find(item => item.id === turnId);
      if (owner && turn) await deps.finishBrowserCall(owner, turn, action, { ...result, image: undefined, step: { ...result.step, image: undefined, useCapture: false, noImage: 'failed' } });
    };
    // Check the stop flag first because stopped waits also resolve to 'ended'.
    if (deps.browserStopped.has(`${sessionId}:${turnId}`)) { await keepText(); return refuse(engineText(SERVICE_ENGINE_TEXT.browserStopped, deps.engineLanguageOf(deps.sessions().get(sessionId)))); }
    if (!live) { await keepText(); return refuse(ended); }
    if (result === 'ended') return refuse(ended);
    if (result === 'timeout') return refuse(engineText(SERVICE_ENGINE_TEXT.browserNoAnswer, deps.engineLanguageOf(deps.sessions().get(sessionId))));
    // Human takeover prevented execution. Record it and let the request finish without waiting or retrying.
    const takenTab = result.outcome === 'user' && result.takeover === 'active' ? result.tabId ?? ('tabId' in action ? action.tabId : undefined) : undefined;
    if (takenTab) return deps.coworkTakeover(live.session, live.turn, takenTab, result);
    return await deps.finishBrowserCall(live.session, live.turn, action, result);
  } finally {
    settleEffect?.(effectResult(sent));
    if (shot) {
      const left = (deps.browserShotsPending.get(turnId) ?? 1) - 1;
      if (left > 0) deps.browserShotsPending.set(turnId, left); else deps.browserShotsPending.delete(turnId);
    }
    if (stepImage) {
      const left = (deps.browserStepPending.get(turnId) ?? 1) - 1;
      if (left > 0) deps.browserStepPending.set(turnId, left); else deps.browserStepPending.delete(turnId);
    }
  }
}
