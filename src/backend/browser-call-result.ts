// Assemble browser call results with only the required service functions.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Session, Turn, TurnBrowserStep } from '../shared/contracts';
import { engineText, type InstructionLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import { BROWSER_TOOL_TEXT } from '../shared/engine-text-browser';
import type { BrowserAction, BrowserOutcome, BrowserResult, PageAccess } from '../shared/preview-agent';
import { pushBrowserStep, safeStepUrl } from './browser-cowork';
import { BROWSER_STEP_IMAGE_LIMIT, BROWSER_STEP_LIMIT, evidenceFolder, writeCapture, writeStepImage } from './browser-tools';
import { message } from './requests/common';
import { appendCapture, browserRecord, countBlocked, countBrowserAction } from './turn-state';

/**
 * Structured single-call outcome for the internal browser_run executor, separate from model text.
 * Available only after a desktop result. Early rejection, request termination, unconfirmed results and human control leave the outcome unknown.
 */
export interface BrowserCallState { outcome: BrowserOutcome; tabId?: string; acted?: boolean; events?: string[]; pageAccess?: PageAccess; retryable?: boolean }

/** Single-call reply. browserAppTools in service.ts strips internal state before returning an app tool result. */
export interface BrowserCallReply { text: string; isError?: boolean; images?: Array<{ data: string; mimeType: string }>; state?: BrowserCallState }

export interface BrowserCallResultDeps {
  dataDirectory(): string;
  engineLanguageOf(session: Pick<Session, 'instructionLanguage'> | undefined): InstructionLanguage;
  saveSession(session: Session): void;
  storageSet(error: unknown): void;
  changed(sessionId: string): void;
  pruneEvidenceSoon(): void;
}

/** Record interaction counts, blocked navigation and captures. Build text and images for the model. */
export async function finishBrowserCall(deps: BrowserCallResultDeps, session: Session, turn: Turn, action: BrowserAction, result: BrowserResult): Promise<BrowserCallReply> {
  // Prefix the text with the tab ID so the model cannot mistake the title for an ID available only in structured fields.
  const language = deps.engineLanguageOf(session);
  let text = result.tabId && !result.text.includes(result.tabId) ? engineText(SERVICE_ENGINE_TEXT.browserTabPrefix, language)(result.tabId, result.text) : result.text;
  // Put any site access decision on the first line before the tab ID.
  if (result.pageAccess) text = `${engineText(BROWSER_TOOL_TEXT.pageAccessLine, language)(result.pageAccess)}\n${text}`;
  let images: Array<{ data: string; mimeType: string }> | undefined;
  const record = browserRecord(turn);
  if (result.acted) countBrowserAction(record);
  if (typeof result.blocked === 'number' && result.blocked > 0) countBlocked(record, Math.floor(result.blocked));
  let capture: { id: string; width: number; height: number } | undefined;
  let captureFailed = false;
  let pruneNeeded = false;
  if (action.op === 'screenshot' && result.image) {
    images = [{ data: result.image.data, mimeType: 'image/jpeg' }];
    const id = randomUUID();
    try {
      await writeCapture(deps.dataDirectory(), session.id, turn.id, id, result.image);
      appendCapture(record, { id, at: new Date().toISOString(), url: (result.page?.url ?? '').slice(0, 4096), width: result.image.width, height: result.image.height });
      capture = { id, width: result.image.width, height: result.image.height };
      pruneNeeded = true;
    } catch (error) { captureFailed = true; text = `${text}\n${engineText(SERVICE_ENGINE_TEXT.browserCaptureSaveFailed, language)(message(error))}`; }
  }
  const report = result.step;
  if (report && typeof report.label === 'string') {
    const ratio = (value: unknown): { x: number; y: number } | undefined => {
      const point = value as { x?: unknown; y?: unknown } | null | undefined;
      return point && typeof point.x === 'number' && typeof point.y === 'number' && point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1 ? { x: point.x, y: point.y } : undefined;
    };
    const size = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100_000, Math.round(value))) : 0;
    const reasons = ['external', 'user-tab', 'human', 'limit', 'dialog', 'closed', 'changed', 'failed'] as const;
    let noImage: TurnBrowserStep['noImage'] = reasons.find(item => item === report.noImage);
    let image: TurnBrowserStep['image'];
    let written: string | undefined;
    const imageCount = () => (record.steps ?? []).filter(item => item.image).length;
    if (report.image && typeof report.image.data === 'string') {
      if ((record.steps?.length ?? 0) >= BROWSER_STEP_LIMIT || imageCount() >= BROWSER_STEP_IMAGE_LIMIT) noImage = 'limit';
      else {
        const id = randomUUID();
        try {
          await writeStepImage(deps.dataDirectory(), session.id, turn.id, id, report.image.data);
          image = { id, width: size(report.image.width), height: size(report.image.height) };
          written = id;
          noImage = undefined;
          pruneNeeded = true;
        } catch { noImage = 'failed'; }
      }
    } else if (action.op === 'screenshot' && report.useCapture) {
      if (capture) { image = capture; noImage = undefined; }
      else if (captureFailed) noImage = 'failed';
    }
    const point = ratio(report.point);
    const to = ratio(report.to);
    const pushed = pushBrowserStep(record, { op: action.op, label: report.label.slice(0, 500).replace(/[\uD800-\uDBFF]$/, ''), outcome: result.outcome, url: safeStepUrl(result.page?.url),
      ...(result.tabId ? { tabId: result.tabId } : {}), callId: result.callId, ...(turn.attemptId ? { attemptId: turn.attemptId } : {}),
      ...(image ? { image } : {}), ...(!image && noImage ? { noImage } : {}),
      ...(point ? { point } : {}), ...(to ? { to } : {}), ...(report.moved === true ? { moved: true } : {}) });
    // Delete the newly written file if step or image limits discard its image.
    if (written && !pushed?.image) await rm(join(evidenceFolder(deps.dataDirectory(), session.id, turn.id), `${written}.jpg`), { force: true }).catch(() => undefined);
  }
  if (pruneNeeded) deps.pruneEvidenceSoon();
  if (record.actions || record.blocked || record.captures.length || record.steps?.length || record.stepsDropped) {
    try { deps.saveSession(session); }
    catch (error) { deps.storageSet(error); }
    deps.changed(session.id);
  }
  const failed = result.outcome === 'refused' || result.outcome === 'stale' || result.outcome === 'user' || result.outcome === 'timeout'
    || result.outcome === 'cancelled' || result.outcome === 'needs-origin' || result.outcome === 'needs-approval';
  // Only browser_run sees structured state. Keep the model result shape (text, isError, images).
  const state: BrowserCallState = { outcome: result.outcome, ...(result.tabId ? { tabId: result.tabId } : {}), ...(result.acted ? { acted: true } : {}),
    ...(result.events?.length ? { events: result.events } : {}), ...(result.pageAccess ? { pageAccess: result.pageAccess } : {}),
    ...(result.retryable ?? result.outcome === 'stale' ? { retryable: true } : {}) };
  return { text, ...(failed ? { isError: true } : {}), ...(images ? { images } : {}), state };
}
