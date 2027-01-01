import { basename } from 'node:path';
import type { NativeImage } from 'electron';
import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import type { BrowserActionRisk } from '../../shared/browser-origins';
import type { PreviewTab } from '../../shared/contracts';
import type { BrowserAction, BrowserCall, BrowserOutcome, BrowserPoint, BrowserResult } from '../../shared/preview-agent';
import { assessRisk, buildAssessedRisk, pressKind, riskFocusExpression, riskPointExpression, riskSelectorExpression, RISK_INSPECT_FUNCTION, type RiskTokenRecord, type RiskTokens } from './action-risk';
import { frameKey, type FrameRef } from './frames';
import { isCaptchaUrl } from './captcha';

const CAPTCHA_TARGET = `function () {
  return {
    url: this.ownerDocument?.location?.href,
    frameUrl: this instanceof HTMLIFrameElement || this instanceof HTMLFrameElement
      ? this.contentDocument?.URL : undefined,
    src: this instanceof HTMLIFrameElement || this instanceof HTMLFrameElement ? this.src : undefined,
  };
}`;

/**
 * Risk gate for actions performed in preview-browser.ts.
 * Structural types expose only the tab, call context and ref fields used here.
 */

/** Tab fields read by the gate. Pass Tab from preview-browser.ts directly. */
export interface RiskTab {
  closed: boolean;
  suspended: boolean;
  capturing: number;
  doc: number;
  shareGen: number;
  humanGen: number;
  userTurn: boolean;
  human: object | null;
  mainFrameId: string | null;
  view: { webContents: { getURL(): string; mainFrame: { framesInSubtree: ReadonlyArray<{ url: string }> } } };
  info: { id: string; dialog?: PreviewTab['dialog']; takeover?: unknown };
}

/** Agent call context fields used by the gate. */
export interface RiskContext {
  language: BrowserCall['language'];
  controller: { signal: { aborted: boolean } };
}

/** Ref fields used by the gate. Elements inside frames have a frame. */
export interface RiskRef { backendNodeId: number; frame?: FrameRef }

export interface RiskGateDeps<T extends RiskTab, C extends RiskContext, R extends RiskRef> {
  riskTokens: RiskTokens;
  /** Whether the URL uses HTTP or HTTPS (isWebUrl in preview-browser.ts). */
  isWebUrl(url: string): boolean;
  isLocalUrl(url: string): boolean;
  redactUrl(url: string): string;
  /** URL origin (originOf in preview-browser.ts). */
  originOf(url: string): string;
  attemptKeyOf(value: { sessionId: string; turnId: string; attemptId: string }): string;
  fitImage(image: NativeImage, side: number): NativeImage;
  /** Approval cards use the same image limits as steps. */
  stepImageSide: number;
  stepImageBytes: number;
  stepImageMs: number;
  evalIso(tab: T, ctx: C, expression: string): Promise<unknown>;
  callOnRef(tab: T, ctx: C, target: R, fn: string, args?: unknown[]): Promise<Record<string, any> | null>; // eslint-disable-line @typescript-eslint/no-explicit-any
  refEntry(tab: T, ref: string): R | null;
  frameWhere(tab: T, ctx: C, entry: R): Promise<{ origin: string | null; url: string }>;
  shotPoint(call: BrowserCall, tab: T, ctx: C, x: unknown, y: unknown): Promise<{ x: number; y: number } | BrowserResult>;
  rethrowAbort(error: unknown): void;
  grab(tab: T): Promise<NativeImage>;
  /** Request a suspension check (suspender.request). */
  requestSuspend(): void;
  within<V>(work: Promise<V>, ms: number, stop: () => boolean): Promise<{ value: V } | null>;
  pageResult(call: BrowserCall, tab: T, ctx: C, outcome: BrowserOutcome, body: string): BrowserResult;
  pageOf(tab: T, ctx: C): NonNullable<BrowserResult['page']>;
  result(call: BrowserCall, outcome: BrowserOutcome, body: string, extra?: Partial<BrowserResult>): BrowserResult;
}

export function createRiskGate<T extends RiskTab, C extends RiskContext, R extends RiskRef>(deps: RiskGateDeps<T, C, R>) {
  const { riskTokens, isWebUrl, isLocalUrl, redactUrl, originOf, attemptKeyOf, fitImage, evalIso, callOnRef, refEntry, frameWhere, shotPoint, rethrowAbort, grab,
    requestSuspend, within, pageResult, pageOf, result, stepImageSide: STEP_IMAGE_SIDE, stepImageBytes: STEP_IMAGE_BYTES, stepImageMs: STEP_IMAGE_MS } = deps;

  /** Return the top-level URL only for nonlocal HTTP(S) pages, otherwise null. */
  function gatedUrl(tab: T): string | null {
    const url = tab.view.webContents.getURL();
    return isWebUrl(url) && !isLocalUrl(url) ? url : null;
  }
  /** Read the resolved ref, selector, elementFromPoint or focused element once. Return none for no target (execution rejects it), fail for read errors and rethrow aborts. */
  async function readRisk(call: BrowserCall, tab: T, ctx: C, action: Extract<BrowserAction, { op: 'click' | 'type' | 'press' }>): Promise<unknown> {
    const missing = { ok: false, why: 'none' };
    try {
      if (action.op === 'press') return await evalIso(tab, ctx, riskFocusExpression());
      if (action.op === 'type') {
        // Execution rejects submit for type without a ref, so treat it as having no target.
        const entry = action.ref ? refEntry(tab, action.ref) : null;
        return entry ? await callOnRef(tab, ctx, entry, RISK_INSPECT_FUNCTION, ['self']) : missing;
      }
      if (action.x !== undefined || action.y !== undefined) {
        if (action.ref || action.selector) return missing;
        const point = await shotPoint(call, tab, ctx, action.x, action.y);
        return 'kind' in point ? missing : await evalIso(tab, ctx, riskPointExpression(point.x, point.y));
      }
      if (action.ref) {
        const entry = refEntry(tab, action.ref);
        return entry ? await callOnRef(tab, ctx, entry, RISK_INSPECT_FUNCTION, ['self']) : missing;
      }
      if (action.selector) return await evalIso(tab, ctx, riskSelectorExpression(action.selector));
      return missing;
    } catch (error) {
      rethrowAbort(error);
      return null;
    }
  }
  /** Approval image with step limits (1280 px long edge, JPEG up to 250 KB), or null on failure. */
  function jpegUnder(captured: Electron.NativeImage): { data: string; width: number; height: number } | null {
    let current = fitImage(captured, STEP_IMAGE_SIDE);
    let jpeg = current.toJPEG(60);
    if (jpeg.length > STEP_IMAGE_BYTES) jpeg = current.toJPEG(40);
    for (let round = 0; round < 4 && jpeg.length > STEP_IMAGE_BYTES; round++) {
      const size = current.getSize();
      current = current.resize({ width: Math.max(1, Math.round(size.width * 0.75)), height: Math.max(1, Math.round(size.height * 0.75)), quality: 'good' });
      jpeg = current.toJPEG(40);
    }
    if (jpeg.length > STEP_IMAGE_BYTES) return null;
    const size = current.getSize();
    return { data: jpeg.toString('base64'), width: size.width, height: size.height };
  }
  /** Use grab for the current approval screenshot with a 1.5 s limit. tab.capturing prevents suspension. Omit the image on failure. */
  async function riskImage(tab: T, ctx: C): Promise<{ data: string; width: number; height: number } | undefined> {
    if (tab.closed || tab.suspended || tab.info.dialog) return undefined;
    tab.capturing++;
    const work = (async () => {
      const captured = await grab(tab);
      return captured.isEmpty() ? null : jpegUnder(captured);
    })();
    const release = (): void => { tab.capturing--; requestSuspend(); };
    void work.then(release, release);
    const shot = await within(work, STEP_IMAGE_MS, () => ctx.controller.signal.aborted || tab.closed || tab.info.dialog !== undefined);
    return shot?.value ?? undefined;
  }
  // A lost approval, often because a person stepped in, is never something a program may retry.
  const riskStale = (call: BrowserCall, tab: T, ctx: C): BrowserResult =>
    ({ ...pageResult(call, tab, ctx, 'stale', engineText(RT.riskStale, ctx.language)), retryable: false });

  /**
   * Hand CAPTCHAs to a human in every approval mode. Check the target document and iframe element before approval and origin checks.
   * Check tab and frame URLs in the main process without a page round trip. Read the target only if a URL indicates a CAPTCHA.
   * Allow passive hover and scroll.
   */
  async function captchaGate(call: BrowserCall, tab: T, ctx: C, refs: ReadonlyArray<string | undefined>): Promise<BrowserResult | null> {
    const action = call.action;
    let targets: ReadonlyArray<BrowserPoint | undefined>;
    switch (action.op) {
      case 'click': targets = [action]; break;
      case 'drag': targets = [action.from, action.to]; break;
      case 'type': case 'fill': case 'upload': targets = refs.map(ref => ({ ref })); break;
      case 'press': targets = [{}]; break;
      // Page scripts run in the top document and cannot reach cross-origin frames. Block only a top-level CAPTCHA.
      case 'evaluate': return isCaptchaUrl(tab.view.webContents.getURL()) ? captchaRefused(call, tab, ctx) : null;
      default: return null;
    }
    const contents = tab.view.webContents;
    let captcha = isCaptchaUrl(contents.getURL());
    if (!captcha) {
      let frames: ReadonlyArray<{ url: string }> = [];
      try { frames = contents.mainFrame.framesInSubtree; } catch { /* Execution below filters out closing tabs. */ }
      if (!frames.some(frame => isCaptchaUrl(frame.url))) return null;
    }
    // If a page contains a CAPTCHA frame and the target cannot be verified, assume it is a CAPTCHA.
    const seen = (where: { url?: string; frameUrl?: string; src?: string } | null | undefined): boolean =>
      !where || isCaptchaUrl(where.url) || isCaptchaUrl(where.frameUrl) || isCaptchaUrl(where.src);
    try {
      for (const target of targets) {
        if (captcha) break;
        if (target?.ref) {
          const entry = refEntry(tab, target.ref);
          captcha = seen(entry && await callOnRef(tab, ctx, entry, CAPTCHA_TARGET));
          continue;
        }
        let element: string;
        if (target?.x !== undefined || target?.y !== undefined) {
          const point = await shotPoint(call, tab, ctx, target.x, target.y);
          if ('kind' in point) { captcha = true; continue; }
          element = `document.elementFromPoint(${point.x}, ${point.y})`;
        } else if (target?.selector) {
          element = `document.querySelector(${JSON.stringify(target.selector)})`;
        } else if (action.op === 'type' || action.op === 'press') {
          element = 'document.activeElement';
        } else {
          continue;
        }
        captcha = seen(await evalIso(tab, ctx, `(${CAPTCHA_TARGET}).call(${element} ?? {})`) as { url?: string; frameUrl?: string; src?: string } | null);
      }
    } catch (error) {
      rethrowAbort(error);
      captcha = true;
    }
    return captcha ? captchaRefused(call, tab, ctx) : null;
  }

  function captchaRefused(call: BrowserCall, tab: T, ctx: C): BrowserResult {
    if ('grant' in call.action && call.action.grant !== undefined) riskTokens.drop(call.action.grant);
    return pageResult(call, tab, ctx, 'refused', engineText(RT.captchaHandoff, ctx.language));
  }

  /**
   * Gate external clicks, Enter/Space presses, submitting type actions and dialog accepts. Run on null, otherwise return needs-approval or stale without dispatch.
   * Inspect the resolved node once. Failure means unknown. Skip prompting only if origin grants cover all matching risks and none require a human.
   * Consume the grant token and match attempt, tab, document generation, frame, sharing and human generations, action and target signature. Return stale on mismatch without prompting again.
   */
  async function riskGate(call: BrowserCall, tab: T, ctx: C): Promise<BrowserResult | null> {
    const action = call.action;
    if (action.op !== 'click' && action.op !== 'press' && action.op !== 'type' && action.op !== 'dialog') return null;
    // If the page became local, the dialog closed or the target vanished, discard the token and skip execution.
    const granted = action.grant;
    const pass = (): BrowserResult | null => {
      if (granted === undefined) return null;
      riskTokens.drop(granted);
      return riskStale(call, tab, ctx);
    };
    if (action.op === 'type' && action.submit !== true) return pass();
    if (action.op === 'dialog' && (action.accept !== true || !tab.info.dialog)) return pass();
    const pressing = action.op === 'press' ? pressKind(String(action.key ?? '')) : null;
    if (action.op === 'press' && pressing === null) return pass();
    // Use the actual frame origin and URL for framed click/type refs, even on a local top-level page.
    // Prompt for unreadable or opaque origins. Recheck immediately before execution, including the first run after approval.
    const frameRef = action.op === 'type' ? action.ref : action.op === 'click' && action.x === undefined && action.y === undefined ? action.ref : undefined;
    const frameEntry = frameRef ? refEntry(tab, frameRef) : null;
    const frameAt = frameEntry?.frame ? await frameWhere(tab, ctx, frameEntry) : null;
    const framed = frameAt !== null && (frameAt.origin === null || !isLocalUrl(frameAt.origin));
    const url = framed ? (frameAt?.url || tab.view.webContents.getURL()) : gatedUrl(tab);
    if (!url) return pass();
    const pending = action.op === 'dialog' ? tab.info.dialog : undefined;
    const raw = action.op === 'dialog' ? null : await readRisk(call, tab, ctx, action);
    // Scope grants to the actual frame origin, separately from the top site.
    const origin = framed ? (frameAt?.origin ?? '') : originOf(url);
    const decision = assessRisk({ kind: action.op === 'press' ? pressing! : action.op, raw, dialog: pending, origin, call,
      text: action.op === 'type' && typeof action.text === 'string' ? action.text : undefined });
    const { risks } = decision;
    let signature = decision.signature;
    if (pending) {
      // Even an identical subsequent dialog needs its own approval.
      signature += `|#${pending.seq}`;
    } else {
      if (decision.state === 'none') return pass();
      // Recheck the node after inspection so approval cannot transfer to an identically named button.
      const nodeId = frameRef ? refEntry(tab, frameRef)?.backendNodeId : undefined;
      if (decision.state === 'ok' && nodeId !== undefined) signature += `|#${nodeId}`;
    }
    const tokenFrame = frameEntry?.frame ? `${frameEntry.frame.frameId}|${frameAt?.origin ?? '?'}|${frameKey(frameEntry.frame)}` : tab.mainFrameId ?? '';
    const expected: RiskTokenRecord = { attempt: attemptKeyOf(call), tabId: tab.info.id, doc: tab.doc, frame: tokenFrame, shareGen: tab.shareGen, humanGen: tab.humanGen,
      action: decision.action, target: signature, risks: risks.join(',') };
    if (action.grant !== undefined) {
      // Check the single-use token before saved grants on the first run after approval.
      // Reject human intervention (takeover, human turn or handoff) or any field mismatch. Discard the token either way.
      const matched = riskTokens.take(action.grant, expected);
      if (tab.info.takeover || tab.userTurn || tab.human || !matched) return riskStale(call, tab, ctx);
      return null;
    }
    if (!risks.length || decision.covered) return null;
    const token = riskTokens.issue(expected);
    const risk = buildAssessedRisk(decision, { op: action.op, token, origin, url: redactUrl(url), dialog: pending?.message }, tab);
    // Mark framed elements on the card. The origin above is the frame origin.
    if (frameEntry?.frame) risk.target = { role: `iframe › ${risk.target?.role || 'element'}`, name: risk.target?.name ?? '' };
    const image = await riskImage(tab, ctx);
    if (image) risk.image = image;
    return result(call, 'needs-approval', engineText(RT.riskNeedsApproval, ctx.language)(risks.join(', ')), { tabId: tab.info.id, page: pageOf(tab, ctx), risk });
  }

  /**
   * Gate browser_upload only for nonlocal top-level or target frame origins (otherwise null). Combine ['upload'] with click risks for button uploads.
   * Sign element facts, node ID and copy paths, sizes and SHA-256 hashes to prompt again on changes. Apply riskGate's token matching rules.
   */
  async function gateUpload(call: BrowserCall, tab: T, ctx: C, entry: R, files: readonly string[], meta: ReadonlyArray<{ size: number; sha256: string }> | undefined, button: boolean): Promise<BrowserResult | null> {
    const action = call.action;
    if (action.op !== 'upload') return null;
    const pass = (): BrowserResult | null => {
      if (action.grant === undefined) return null;
      riskTokens.drop(action.grant);
      return riskStale(call, tab, ctx);
    };
    const frameAt = entry.frame ? await frameWhere(tab, ctx, entry) : null;
    const framed = frameAt !== null && (frameAt.origin === null || !isLocalUrl(frameAt.origin));
    const url = framed ? (frameAt?.url || tab.view.webContents.getURL()) : gatedUrl(tab);
    if (!url) return pass();
    const raw = await readButton(tab, ctx, entry);
    const origin = framed ? (frameAt?.origin ?? '') : originOf(url);
    const decision = assessRisk({ kind: button ? 'uploadButton' : 'upload', raw, origin, call });
    const { risks } = decision;
    const copies = JSON.stringify(files.map((file, index) => [file, meta?.[index]?.size ?? 0, meta?.[index]?.sha256 ?? '']));
    const signature = `${decision.signature}|#${entry.backendNodeId}|${copies}`;
    const tokenFrame = entry.frame ? `${entry.frame.frameId}|${frameAt?.origin ?? '?'}|${frameKey(entry.frame)}` : tab.mainFrameId ?? '';
    const expected: RiskTokenRecord = { attempt: attemptKeyOf(call), tabId: tab.info.id, doc: tab.doc, frame: tokenFrame, shareGen: tab.shareGen, humanGen: tab.humanGen,
      action: decision.action, target: signature, risks: risks.join(',') };
    if (action.grant !== undefined) {
      const matched = riskTokens.take(action.grant, expected);
      if (tab.info.takeover || tab.userTurn || tab.human || !matched) return riskStale(call, tab, ctx);
      return null;
    }
    if (decision.covered) return null;
    const token = riskTokens.issue(expected);
    const risk = buildAssessedRisk(decision, { op: 'upload', token, origin, url: redactUrl(url) }, tab);
    risk.files = files.map((file, index) => ({ name: basename(file), size: meta?.[index]?.size ?? 0 }));
    if (entry.frame) risk.target = { role: `iframe › ${risk.target?.role || 'element'}`, name: risk.target?.name ?? '' };
    const image = await riskImage(tab, ctx);
    if (image) risk.image = image;
    return result(call, 'needs-approval', engineText(RT.riskNeedsApproval, ctx.language)(risks.join(', ')), { tabId: tab.info.id, page: pageOf(tab, ctx), risk });
  }

  /**
   * Before clicking an upload button, check only its click risks, excluding upload. Return null for a local top page or target frame.
   * Inspection failure includes unknown from judgeFacts(null). An empty list means an ordinary button that can be clicked before gating.
   */
  async function buttonClickRisks(tab: T, ctx: C, entry: R): Promise<BrowserActionRisk[] | null> {
    const frameAt = entry.frame ? await frameWhere(tab, ctx, entry) : null;
    const framed = frameAt !== null && (frameAt.origin === null || !isLocalUrl(frameAt.origin));
    const url = framed ? (frameAt?.url || tab.view.webContents.getURL()) : gatedUrl(tab);
    if (!url) return null;
    return assessRisk({ kind: 'click', raw: await readButton(tab, ctx, entry) }).risks;
  }

  async function readButton(tab: T, ctx: C, entry: R): Promise<unknown> {
    try { return await callOnRef(tab, ctx, entry, RISK_INSPECT_FUNCTION, ['self']); }
    catch (error) { rethrowAbort(error); return null; }
  }

  return { captchaGate, riskGate, gateUpload, buttonClickRisks };
}
