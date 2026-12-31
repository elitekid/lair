// Coordinate shared browser use by humans and agents, including handoffs, manual takeovers and risky action approvals.
// Handoffs and takeovers record a pending return in browser-wait.ts without blocking.
// Accept only required functions, values and maps. Avoid service and runner imports.
import { randomUUID } from 'node:crypto';
import { BROWSER_ACTION_RISKS, BROWSER_APPROVAL_OPS, BROWSER_FILL_LIMITS, BROWSER_FILL_SECTIONS, BROWSER_PROFILE_KINDS, BROWSER_RISK_MODE_DEFAULTS, type BrowserActionRisk, type BrowserApprovalFill, type BrowserApprovalOp, type BrowserOriginScope } from '../shared/browser-origins';
import type { Approval, Session, Turn } from '../shared/contracts';
import { chatRefPlain } from '../shared/chat-ref';
import { engineText, type EngineLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import { wire, type WireText } from '../shared/i18n/wire';
import type { BrowserAction, BrowserResult, BrowserRisk, TurnBrowser, TurnBrowserStep } from '../shared/preview-agent';
import { createBrowserWait } from './browser-wait';
import { BROWSER_STEP_IMAGE_LIMIT, BROWSER_STEP_LIMIT, writeStepImage } from './browser-tools';
import type { ApprovalDecision } from './engine-contract';
import { message } from './requests/common';
import { setProgress } from './run-end';

/** Single tool result with engine text, error flag and images. */
export type BrowserToolReturn = { text: string; isError?: boolean; images?: Array<{ data: string; mimeType: string }> };
/** One handed-off tab. This module updates the service-owned map read by tool checks. */
export type BrowserHandoffEntry = { sessionId: string; turnId: string; attemptId: string; tabId: string };
type Find = () => { session: Session; turn: Turn } | undefined;

/** Strip username, password, query and fragment from step URLs and limit them to 4096 characters. */
export function safeStepUrl(value: string | undefined): string {
  if (!value) return '';
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString().slice(0, 4096);
  } catch { return ''; }
}

/**
 * Append a request-wide numbered step. The caller saves and notifies. At 200 steps only increment stepsDropped.
 * After 60 saved images omit the image and record 'limit'. Return the added step or undefined if dropped.
 */
export function pushBrowserStep(record: TurnBrowser, step: Omit<TurnBrowserStep, 'n' | 'at'>): TurnBrowserStep | undefined {
  const steps = (record.steps ??= []);
  if (steps.length >= BROWSER_STEP_LIMIT) { record.stepsDropped = (record.stepsDropped ?? 0) + 1; return undefined; }
  const next: TurnBrowserStep = { n: steps.length + (record.stepsDropped ?? 0) + 1, at: new Date().toISOString(), ...step };
  if (next.image && steps.filter(item => item.image).length >= BROWSER_STEP_IMAGE_LIMIT) { delete next.image; next.noImage = 'limit'; }
  steps.push(next);
  return next;
}

/** Service dependencies supplied at construction and called on demand. */
export interface BrowserCoworkDeps {
  /** Tabs handed off in this attempt, shared with the service's browserHandoffs map. */
  handoffs: Map<string, BrowserHandoffEntry>;
  /** Send one desktop command and await its result via browserExchange. */
  exchange(session: Session, turn: Turn, action: BrowserAction, signal?: AbortSignal, unlimited?: boolean, stepImage?: boolean): Promise<BrowserResult | 'ended' | 'timeout'>;
  /** Record the outcome and build model text via finishBrowserCall. */
  finish(session: Session, turn: Turn, action: BrowserAction, result: BrowserResult): Promise<BrowserToolReturn>;
  /** Open an approval card with openApproval and return a promise for the answer. */
  openApproval(session: Session, turn: Turn, signal: AbortSignal, fields: Pick<Approval, 'kind' | 'cwd' | 'reason' | 'url' | 'tabId' | 'browserAction'>, body: string, bodyI18n?: WireText): { approval: Approval; decision: Promise<ApprovalDecision> };
  /** Find a chat by ID in sessions when handling a pending return. */
  session(sessionId: string): Session | undefined;
  /** Use finishSend to submit a human message as a follow-up during a run or a new request otherwise. Resolve on acceptance and reject on failure. */
  resume(session: Session, text: string, requestId: string): Promise<void>;
  /** Save one request via saveRunTurn. The service records save errors without throwing. */
  saveTurn(session: Session, turn: Turn): void;
  /** Report one error line through the service. */
  reportError(text: string, i18n?: WireText): void;
  /** Notify the desktop when human control ends via endTabs in browser-exchange. */
  sendHandoffEnd(entry: Omit<BrowserHandoffEntry, 'tabId'>, tabs: ReadonlySet<string> | readonly string[], result: 'done' | 'cancel'): void;
  /** Tabs the AI used this attempt (usedTabs in browser-exchange). */
  usedTabs(attemptId: string): string[];
  /** Save the chat. The service records save errors without throwing. */
  save(session: Session): void;
  /** Notify the UI of changes. */
  changed(sessionId?: string): void;
  /** Language for browser-wait.ts chat messages after a tab returns. */
  textLanguageOf(session: Session): EngineLanguage;
  /** Language for tool results sent to the model. */
  engineLanguageOf(session: Session): EngineLanguage;
  /** Check browserStopped for a browser-only stop on this request. */
  stopped(sessionId: string, turnId: string): boolean;
  /** Append an action step with pushBrowserStep. */
  pushStep(record: TurnBrowser, step: Omit<TurnBrowserStep, 'n' | 'at'>): TurnBrowserStep | undefined;
  /** URL to record via safeStepUrl. */
  safeUrl(value: string | undefined): string;
  /** Browser project key for the chat workspace from browserTarget. */
  projectKey(folder: string): string;
  /** Persist a grant via addBrowserActionGrant. The store rejects kinds requiring approval every time. */
  addGrant(projectKey: string, origin: string, risk: BrowserActionRisk): void;
  /** Use store.directory for risky action evidence images and schedule cleanup with pruneEvidenceSoon after writing. */
  directory: string;
  pruneEvidenceSoon(): void;
}

/**
 * Risk kinds eligible for site-specific grants. Any overlapping ask kind limits permission to one use.
 */
function siteRisks(risks: readonly BrowserActionRisk[]): BrowserActionRisk[] {
  if (risks.some(risk => risk === 'payment' || BROWSER_RISK_MODE_DEFAULTS[risk] === 'ask')) return [];
  return risks.filter(risk => BROWSER_RISK_MODE_DEFAULTS[risk] === 'site');
}

/** Include up to 5 uploads with basenames limited to 200 characters and nonnegative integer sizes. Skip malformed entries and omit full paths. */
function cleanFiles(value: BrowserRisk['files']): Array<{ name: string; size: number }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const files: Array<{ name: string; size: number }> = [];
  for (const item of value) {
    if (files.length >= 5) break;
    const name = typeof item?.name === 'string' ? item.name.split(/[\\/]/).pop()?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : undefined;
    if (!name) continue;
    files.push({ name, size: typeof item.size === 'number' && Number.isFinite(item.size) ? Math.max(0, Math.round(item.size)) : 0 });
  }
  return files.length ? files : undefined;
}

/** Truncate long strings and omit non-strings from cards and storage. */
const clip = (value: unknown, max: number): string | undefined => typeof value === 'string' && value ? value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : undefined;
const ratio = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const size = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100_000, Math.round(value))) : 0;
/** Keep only recognized desktop fill fields following validBrowserFill in store.ts. Omit malformed data. */
function cleanFill(value: BrowserRisk['fill']): BrowserApprovalFill | undefined {
  if (!value || (value.part !== 'login' && value.part !== 'code' && value.part !== 'profile') || !Array.isArray(value.kinds)) return undefined;
  const kinds = [...new Set(value.kinds.filter(kind => (BROWSER_PROFILE_KINDS as readonly string[]).includes(kind)))].slice(0, BROWSER_PROFILE_KINDS.length);
  const count = typeof value.count === 'number' && Number.isInteger(value.count) ? Math.max(0, Math.min(BROWSER_FILL_LIMITS.fields, value.count)) : 0;
  const section = value.section !== undefined && (BROWSER_FILL_SECTIONS as readonly string[]).includes(value.section) ? value.section : undefined;
  const index = typeof value.index === 'number' && Number.isInteger(value.index) && value.index >= 1 && value.index <= BROWSER_FILL_LIMITS.profiles ? value.index : undefined;
  return { part: value.part, kinds, count, ...(section ? { section } : {}), ...(index !== undefined ? { index } : {}) };
}

export function createBrowserCowork(deps: BrowserCoworkDeps) {
  /** Handoffs and takeovers record pending returns in browser-wait.ts. The service processes them on human messages, app requests and desktop notifications. */
  const waits = createBrowserWait({
    session: deps.session,
    saveTurn: deps.saveTurn,
    reportError: deps.reportError,
    attentionChanged: () => deps.changed(),
    textLanguageOf: deps.textLanguageOf,
    pushStep: deps.pushStep,
    endTabs: (session, turn, tabs) => deps.sendHandoffEnd({ sessionId: session.id, turnId: turn.id, attemptId: turn.attemptId! }, tabs, 'done'),
    usedTabs: turn => turn.attemptId ? deps.usedTabs(turn.attemptId) : [],
    resume: deps.resume,
  });

  /** Release all tabs handed off this attempt on stop or request end. Pending calls also release them in finally. */
  function cancelHandoffs(attemptId: string): void {
    for (const [key, entry] of [...deps.handoffs]) {
      if (entry.attemptId !== attemptId) continue;
      deps.handoffs.delete(key);
      deps.sendHandoffEnd(entry, [entry.tabId], 'cancel');
    }
  }

  /** For the human control label, replace first-line references with names, mask digits and limit to 80 characters. */
  function handoffReasonLabel(reason: string): string {
    const line = reason.split('\n', 1)[0];
    return chatRefPlain(line).replace(/\d{4,}/g, '••••').slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
  }

  /**
   * browser_handoff transfers control via handoff-start, records a pending return and immediately tells the agent
   * to leave the tab alone and end the request. browser-wait.ts records the end step when the wait closes.
   * If the request ends or stops after transfer but before recording, finally sends handoff-end cancel to release desktop control.
   */
  async function handoff(session: Session, turn: Turn, action: Extract<BrowserAction, { op: 'handoff-start' }>, signal: AbortSignal, find: Find): Promise<BrowserToolReturn> {
    const refuse = (text: string) => ({ text, isError: true });
    const ended = engineText(SERVICE_ENGINE_TEXT.browserEnded, deps.engineLanguageOf(session));
    const key = randomUUID();
    const entry = { sessionId: session.id, turnId: turn.id, attemptId: turn.attemptId!, tabId: action.tabId };
    // Mark human control immediately for tool rejection checks. Register cleanup before sending handoff-start.
    // Clear the marker after recording the wait so cancelHandoffs leaves the tab alone. On earlier exit, finally clears it and sends handoff-end cancel once.
    deps.handoffs.set(key, entry);
    let startRefused = false;
    try {
      const start = await deps.exchange(session, turn, action, signal);
      if (!find()) return refuse(ended);
      if (deps.stopped(session.id, turn.id)) return refuse(engineText(SERVICE_ENGINE_TEXT.browserStopped, deps.engineLanguageOf(session)));
      if (start === 'ended') return refuse(ended);
      if (start === 'timeout') return refuse(engineText(SERVICE_ENGINE_TEXT.browserNoAnswerHandoff, deps.engineLanguageOf(session)));
      if (start.outcome !== 'done') { startRefused = true; return deps.finish(session, turn, action, start); }
      const stepUrl = deps.safeUrl(start.page?.url ?? start.url);
      // If no wait slots remain, return the tab by sending cancel in finally.
      if (!waits.add(session, turn, { kind: 'handoff', tabId: action.tabId, reason: action.reason.split('\n')[0].slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''), url: stepUrl })) return refuse(engineText(SERVICE_ENGINE_TEXT.handoffCreateFailed, deps.engineLanguageOf(session)));
      const record = (turn.browser ??= { actions: 0, blocked: 0, captures: [] });
      record.handoffs = (record.handoffs ?? 0) + 1;
      // Keep label for older clients. stepLabel in browser-evidence.ts localizes op and reason.
      const reasonLabel = handoffReasonLabel(action.reason);
      deps.pushStep(record, { op: 'handoff-start', label: /* i18n-keep: legacy label localized via op and reason */ `사람 차례 시작 · ${reasonLabel}`, ...(reasonLabel ? { reason: reasonLabel } : {}), outcome: 'handoff', url: stepUrl, tabId: action.tabId, ...(turn.attemptId ? { attemptId: turn.attemptId } : {}), noImage: 'human' });
      deps.handoffs.delete(key);
      deps.save(session);
      deps.changed(session.id);
      return { text: engineText(SERVICE_ENGINE_TEXT.handoffGiven, deps.engineLanguageOf(session)) };
    } finally {
      // Release human control if cancellation, request end or stop interrupted the handoff.
      if (deps.handoffs.delete(key) && !startRefused) deps.sendHandoffEnd(entry, [entry.tabId], 'cancel');
    }
  }

  /**
   * Human takeover prevented execution (outcome 'user', takeover 'active').
   * Skip retries and waiting. Record a step and progress line and add a wait only if this request lacks one for this tab.
   * Return a non-error instruction to leave the tab and finish. browser-wait.ts records the end step when the wait closes.
   */
  function takeover(session: Session, turn: Turn, tabId: string, first: BrowserResult): BrowserToolReturn {
    const stepUrl = deps.safeUrl(first.page?.url ?? first.url);
    const record = (turn.browser ??= { actions: 0, blocked: 0, captures: [] });
    // src/renderer/browser-evidence.ts localizes the takeover label and end reason from op and outcome. Keep op in label.
    deps.pushStep(record, { op: 'takeover-start', label: 'takeover-start', outcome: 'user', url: stepUrl, tabId, ...(turn.attemptId ? { attemptId: turn.attemptId } : {}), noImage: 'human' });
    setProgress(turn, '사용자가 브라우저 탭을 넘겨받았어 — 돌려주면 이어 가.', wire('wireWork.progress.browserTakeoverWait'));
    waits.add(session, turn, { kind: 'takeover', tabId, url: stepUrl });
    deps.save(session);
    deps.changed(session.id);
    return { text: engineText(SERVICE_ENGINE_TEXT.takeoverGiven, deps.engineLanguageOf(session)) };
  }

  /** Operations in BROWSER_APPROVAL_OPS can be retried with a grant after approval. */
  const grantable = (value: BrowserAction): value is Extract<BrowserAction, { op: BrowserApprovalOp }> => (BROWSER_APPROVAL_OPS as readonly string[]).includes(value.op);

  /**
   * Use project scope only when the card offered remember and a site kind qualifies for persistence under its defaults.
   * As in approval response handling, default unknown values and older records without remember to one use.
   */
  function actionScope(approval: Pick<Approval, 'browserAction' | 'cwd'>, requested: BrowserOriginScope | undefined): 'once' | 'project' {
    const action = approval.browserAction;
    if (requested !== 'project' || !action?.remember || !approval.cwd) return 'once';
    return siteRisks(action.risks).length > 0 ? 'project' : 'once';
  }

  /**
   * The desktop returned needs-approval without dispatching the risky action. Await the card outside the 30-second exchange.
   * On acceptance retry the same action once with a grant. Return error text on denial, expiry or repeated needs-approval without prompting again.
   * The caller rechecks stops and request completion before finishBrowserCall and converts 'ended' to text there.
   */
  async function approveAction(session: Session, turn: Turn, action: BrowserAction, tabId: string, risk: BrowserRisk, signal: AbortSignal, stepImage: boolean, find: Find,
    original: BrowserResult): Promise<{ result: BrowserResult | 'ended' | 'timeout' } | { refuse: string }> {
    const language = deps.engineLanguageOf(session);
    if (!grantable(action) || typeof risk.token !== 'string' || !risk.token || risk.token.length > 200) {
      return { result: { ...original, outcome: 'refused' } };
    }
    // Save screenshots alongside action evidence. Open the card without an image if writing fails.
    let image: { id: string; width: number; height: number } | undefined;
    if (risk.image && typeof risk.image.data === 'string' && risk.image.data.length <= 400_000) {
      const id = randomUUID();
      try {
        await writeStepImage(deps.directory, session.id, turn.id, id, risk.image.data);
        image = { id, width: size(risk.image.width), height: size(risk.image.height) };
        deps.pruneEvidenceSoon();
      } catch { image = undefined; }
    }
    if (!find()) return { result: 'ended' };
    const risks = [...new Set(risk.risks.filter(item => (BROWSER_ACTION_RISKS as readonly string[]).includes(item)))];
    if (!risks.length) risks.push('unknown');
    const origin = clip(risk.origin, 300) ?? '';
    // Omit target fields from fill profiles to keep raw page field names off the card.
    const target = risk.target && risk.op !== 'fill-profile' ? { role: clip(risk.target.role, 200) ?? '', name: clip(risk.target.name, 500) ?? '' } : undefined;
    const fill = cleanFill(risk.fill);
    const destination = clip(risk.destination, 4096);
    const text = clip(risk.text, 500);
    const dialog = clip(risk.dialog, 1000);
    const rect = risk.rect && [risk.rect.x, risk.rect.y, risk.rect.width, risk.rect.height].every(value => ratio(value) !== undefined)
      ? { x: risk.rect.x, y: risk.rect.y, width: risk.rect.width, height: risk.rect.height } : undefined;
    const files = risk.op === 'upload' ? cleanFiles(risk.files) : undefined;
    const remember = siteRisks(risks).length > 0;
    let opened: { approval: Approval; decision: Promise<ApprovalDecision> };
    try {
      // Exclude tokens and image data from cards and storage.
      opened = deps.openApproval(session, turn, signal, { kind: 'browser-action', cwd: session.projectPath, tabId,
        browserAction: { risks, op: risk.op, origin, url: clip(risk.url, 4096) ?? '', ...(target ? { target } : {}), ...(fill ? { fill } : {}), ...(risk.insecure === true ? { insecure: true } : {}), ...(destination ? { destination } : {}),
          ...(text ? { text } : {}), ...(dialog ? { dialog } : {}), ...(image ? { image } : {}), ...(rect ? { rect } : {}), ...(files ? { files } : {}), ...(remember ? { remember: true as const } : {}) } },
        // Send only kind and origin in the notification body. The UI localizes the card explanation.
        `${risks.join('·')} · ${origin.slice(0, 200)}`);
    } catch { return { refuse: engineText(SERVICE_ENGINE_TEXT.browserActionCreateFailed, language) }; }
    const decision = await opened.decision;
    // Skip resubmission if the request ended or browser operations stopped during approval.
    const live = find();
    if (!live || deps.stopped(session.id, turn.id)) return { result: 'ended' };
    if (decision !== 'accept' || opened.approval.status !== 'accepted') return { refuse: engineText(SERVICE_ENGINE_TEXT.browserActionDenied, language) };
    let notice: string | undefined;
    if (actionScope(opened.approval, opened.approval.scope) === 'project') {
      try {
        const key = deps.projectKey(session.projectPath);
        for (const item of siteRisks(risks)) deps.addGrant(key, origin, item);
      } catch (error) { notice = engineText(SERVICE_ENGINE_TEXT.browserActionSaveFailed, language)(message(error)); }
    }
    const again = await deps.exchange(live.session, live.turn, { ...action, grant: risk.token }, signal, false, stepImage);
    if (again !== 'ended' && again !== 'timeout') {
      if (again.outcome === 'needs-approval') return { refuse: engineText(SERVICE_ENGINE_TEXT.browserActionAgain, language) };
      if (notice) again.text = `${again.text}\n${notice}`;
      // An approved action that then failed, for whatever reason, ends a browser_run program.
      again.retryable = false;
    }
    return { result: again };
  }

  return { cancelHandoffs, handoff, takeover, actionScope, approveAction, waits };
}

export type BrowserCowork = ReturnType<typeof createBrowserCowork>;
