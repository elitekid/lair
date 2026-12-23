// Annotate agent results with downloads, visibility, events, viewport changes and secret redaction.
// Accept only required functions without the tab store or full service.
import type { BrowserCall, BrowserResult, PageAccess } from '../../shared/preview-agent';
import type { PreviewTab } from '../../shared/preview-tab';
import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { pageAccessOf, type PageAccessRecords } from './page-access';
import type { AgentContextOf, ContextTab } from './agent-context';
import { redactAgentText } from './net-redact';
import { READ_OUTPUT_BYTES } from './read-limits';
import { RESTORED_SECRET_DOCUMENT, redactSecretText, unknownSecretNodes } from './secret-guard';
import { waitOpenShown, type OpenWaitTab } from './shown-text';

/** Maximum wait for AI downloads started by this action before reporting results. */
export const DOWNLOAD_RESULT_WAIT_MS = 1000;

/** doc increments on did-navigate. Discard assessments if the generation changed since evaluation began. */
type AnnotateTab = OpenWaitTab & ContextTab & PageAccessRecords & { doc: number };

export interface AnnotateDeps<T extends AnnotateTab, N> {
  /** Accept only fields read here. */
  ctx: Pick<AgentContextOf<T, N>, 'language' | 'controller' | 'tab' | 'run' | 'armedAt'>;
  call: Pick<BrowserCall, 'action' | 'sessionId' | 'projectKey' | 'language' | 'remote'>;
  limit: number;
  pollMs: number;
  /** Look up one tab by ID (tabs.get). */
  tabOf(id: string): T | undefined;
  /** All open tabs (tabs.values()). */
  allTabs(): Iterable<T>;
  remoteShown(tab: T): boolean;
  isVisible(tab: T): boolean;
  anyRunning(ids: string[]): boolean;
  drainEvents(sessionId: string, projectKey: string, language: BrowserCall['language'], maxBytes: number): string[];
  viewportNotice(tab: T, sessionId: string, language: BrowserCall['language'], resizing: boolean, room: number): string | null;
  shownText(tab: T, language: BrowserCall['language']): string;
  text8k(value: string): string;
  /** Evaluate an isolated-world expression for brief page-access.ts DOM checks. */
  evalIso(tab: T, expression: string): Promise<unknown>;
  /** Update pageAccess and notify the UI only on changes. */
  setAccess?(tab: T, access: PageAccess | undefined): void;
}

/** Clear blocked navigation history, access assessment and open errors on new document commit (did-navigate). */
export function clearDocumentState(info: Pick<PreviewTab, 'blocked' | 'pageAccess' | 'loadError'>): void {
  delete info.blocked;
  delete info.pageAccess;
  delete info.loadError;
}

// Report blocked downloads and agent downloads started during this action.
// Include panel visibility. Newly opened tabs may still be transitioning. waitOpenShown considers connected window requests,
// connected visibility and local panels to wait 0–6000 ms within started+limit. A plain timer avoids ctx.sleep timeout overriding the result.
export async function annotateResult<T extends AnnotateTab, N>(deps: AnnotateDeps<T, N>, value: BrowserResult): Promise<BrowserResult> {
  const { ctx, call, limit, pollMs, tabOf, allTabs, remoteShown, isVisible, anyRunning, drainEvents, viewportNotice, shownText, text8k, evalIso, setAccess } = deps;
  const names = ctx.run?.downloads ?? [];
  const started = ctx.run?.started ?? [];
  const startedIds = ctx.run?.startedIds ?? [];
  let text = value.text;
  if (names.length) text = `${text}${redactAgentText(engineText(RT.downloadsBlocked, ctx.language)(names.join(', ')))}`; // Redact appended text before text8k truncation.
  // Wait up to 1 second for downloads started here, respecting cancellation and action deadlines. Release plain timers after each wait.
  const waitUntil = Math.min(Date.now() + DOWNLOAD_RESULT_WAIT_MS, ctx.armedAt + limit);
  while (startedIds.length > 0 && anyRunning(startedIds) && !ctx.controller.signal.aborted && Date.now() < waitUntil) {
    await new Promise<void>(done => setTimeout(done, Math.max(1, Math.min(pollMs, waitUntil - Date.now()))));
  }
  // Replace start lines with completion events for finished downloads. Keep start lines for active ones.
  for (const [index, name] of started.entries()) {
    const id = startedIds[index];
    if (id === undefined || anyRunning([id])) text = `${text}${redactAgentText(engineText(RT.downloadStarted, ctx.language)(name))}`;
  }
  if (text !== value.text) text = text8k(text);
  const shownTab = value.tabId && value.outcome !== 'cancelled' ? tabOf(value.tabId) : undefined;
  if (shownTab && !shownTab.closed) {
    // Wait only for newly opened tabs with a local panel or connected window (shown-text.ts). Measure from timeout timer setup.
    if (call.action.op === 'open') await waitOpenShown({ tab: shownTab, allTabs: allTabs(), remoteShown, remote: call.remote, isVisible, limitAt: ctx.armedAt + limit, signal: ctx.controller.signal, pollMs });
    // Assess surface and visibility at the end of the wait.
    text = `${text}${shownText(shownTab, ctx.language)}`;
  }
  // Drain chat and project events (new tabs, completed downloads, closed tabs) within the remaining 8KB. Preserve body text and pending approval queues.
  const events = value.outcome === 'needs-origin' || value.outcome === 'needs-approval' ? [] : drainEvents(call.sessionId, call.projectKey, ctx.language, READ_OUTPUT_BYTES - Buffer.byteLength(text) - 1);
  if (events.length) text = `${text}\n${events.join('\n')}`;
  // Report tab size changes since the last result for this conversation. Skip needs-* results and silently track AI resize.
  const sized = ctx.tab && !ctx.tab.closed && !(value.outcome === 'needs-origin' || value.outcome === 'needs-approval')
    ? viewportNotice(ctx.tab, call.sessionId, ctx.language, call.action.op === 'resize', READ_OUTPUT_BYTES - Buffer.byteLength(text) - 1) : null;
  if (sized) text = `${text}\n${sized}`;
  if (shownTab) {
    text = unknownSecretNodes(shownTab) ? engineText(RESTORED_SECRET_DOCUMENT, call.language) : redactSecretText(shownTab, text);
    for (const [index, entry] of events.entries()) events[index] = redactSecretText(shownTab, entry);
  }
  // Redact account keys across the full text again since new keys registered during download waits may appear in the body.
  text = redactAgentText(text);
  for (const [index, entry] of events.entries()) events[index] = redactAgentText(entry);
  // Add access assessment once per result for live readable tabs (done or navigated). Preserve existing fields.
  const judge = !value.pageAccess && shownTab && !shownTab.closed && !ctx.controller.signal.aborted && (value.outcome === 'done' || value.outcome === 'navigated');
  const docAtStart = shownTab?.doc;
  const judged = judge ? await pageAccessOf({ records: shownTab, evaluate: expression => evalIso(shownTab, expression) }) : undefined;
  // If did-navigate committed a new document during assessment, discard stale results from tab and tool to avoid stopping browser_run.
  const stale = judge && shownTab.doc !== docAtStart;
  const access = value.pageAccess ?? (stale ? undefined : judged);
  // Sync or clear the assessed tab field used by the UI blocking card.
  if (judge && !stale) setAccess?.(shownTab, access);
  if (text === value.text && !events.length && !sized && access === value.pageAccess) return value;
  // Append resize notices to events so browser_run step lines include them too.
  return { ...value, text, ...(events.length || sized ? { events: sized ? [...events, sized] : events } : {}), ...(access ? { pageAccess: access } : {}) };
}
