import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { type BrowserCall, type BrowserCancel, type BrowserForget, type BrowserResult } from '../../shared/preview-agent';
import type { BrowserHumanNote } from '../../shared/browser-wait';
import type { BoardShotSink, PreviewBrowser } from '../preview-browser';
import { READ_OUTPUT_BYTES } from './read-limits';
import { answerChromeTab, chromeDownloads, chromeTabLines, forgetChromeSessions, forgottenChromeScope, isChromeTabId, openChromeTab, setChromeBoardSink, setChromeHumanNote, trackChromeCall } from './chrome/tabs';
import { answerTaskTab, isTaskTabId, taskTabLines } from './task-tab-view';
import { uploadCopies } from './upload-copies';

/** Select a per-window browser for each call. */
export type BrowserAgent = Pick<PreviewBrowser, 'agent' | 'hasUsableTab' | 'cancelAll' | 'cancel' | 'forget'>;

/** AI browser resolver supplied by main-window.ts. */
export interface BrowserRoutes {
  /** All local window browsers. */
  all(): BrowserAgent[];
  /** Find the tab owner with one Map lookup per instance or return undefined. */
  ownerOf(tabId: string): BrowserAgent | undefined;
  /** Route calls without tab IDs (open and downloads) to the last focused local window's browser. */
  local(): BrowserAgent | undefined;
  humanNote(note: BrowserHumanNote): void;
  /** Save browser_screenshot to boardId through the same path for Lair and Chrome tabs. */
  boardShot: BoardShotSink;
}

// Always reply to backend browser commands.
// Select a browser per window. post sends to the backend and log writes main process entries.
export function createBrowserCalls(routes: BrowserRoutes) {
  setChromeHumanNote(routes.humanNote);
  setChromeBoardSink(routes.boardShot);
  /** Clear stale attempts across all browsers on backend generation changes since exit clears only the front window. */
  let seenGeneration: string | null = null;

  const running = new Map<BrowserCall, AbortController>();
  const stopped = new Set<string>();
  const attempt = (call: BrowserCancel | BrowserCall) => JSON.stringify([call.sessionId, call.turnId, call.attemptId]);

  function cancel(message: BrowserCancel): void {
    for (const browser of routes.all()) browser.cancel(message);
    if (!message.callId) uploadCopies.ended(message.turnId);
    const key = message.callId ?? attempt(message);
    stopped.add(key);
    if (stopped.size > 500) stopped.delete(stopped.values().next().value!);
    for (const [call, controller] of running) {
      if (attempt(call) === attempt(message) && (!message.callId || message.callId === call.callId)) controller.abort();
    }
  }

  function forget(message: BrowserForget): void {
    for (const browser of routes.all()) browser.forget(message);
    for (const [call, controller] of running) {
      if (forgottenChromeScope(message, call)) controller.abort();
    }
    forgetChromeSessions(message);
  }

  async function chromeCall(call: BrowserCall, run: (signal: AbortSignal) => Promise<BrowserResult>): Promise<BrowserResult> {
    const controller = new AbortController();
    const cancelled = { kind: 'browser-result' as const, callId: call.callId, outcome: 'cancelled' as const, text: engineText(RT.cancelledCommand, call.language) };
    // Apply handoff cleanup even for stopped attempts to avoid leaving tabs locked.
    if (call.action.op !== 'handoff-end' && (stopped.has(call.callId) || stopped.has(attempt(call)))) return cancelled;
    running.set(call, controller);
    const untrack = trackChromeCall(controller);
    try {
      const result = await run(controller.signal);
      return controller.signal.aborted ? { ...cancelled, tabId: result.tabId, acted: result.acted, step: result.step } : result;
    } finally {
      running.delete(call);
      untrack();
    }
  }

  /** Combine browser_list results from browsers with accessible tabs. Take candidate URLs only from the first browser. */
  async function listAll(call: BrowserCall, local: BrowserAgent): Promise<BrowserResult> {
    const [listed, chrome] = await Promise.all([listBrowsers(call, local), chromeTabLines(call)]);
    // Append Chrome extension connection and tab lines (opened or attached by Lair) like task tabs.
    const taskLines = taskTabLines(call);
    const tasks = [taskLines, chrome.text].filter(Boolean).join('\n');
    if (!tasks) return listed;
    // When ordinary tabs are absent replace listForAgent's first empty line with task tabs and retain candidate URLs.
    // Only replace successful empty results. Preserve cancellations and refusals. Keep the empty message for connection-only results with no tabs unless a Chrome list is unavailable.
    const hasTabs = listed.outcome !== 'done' || routes.all().some(browser => browser.hasUsableTab(call));
    const keepFirst = hasTabs || (!taskLines && chrome.onlyConnections);
    const text = keepFirst ? `${listed.text}\n${tasks}` : [tasks, ...listed.text.split('\n').slice(1)].join('\n');
    return { ...listed, text: Buffer.byteLength(text) <= READ_OUTPUT_BYTES ? text : Buffer.from(text).subarray(0, READ_OUTPUT_BYTES).toString('utf8').replace(/�+$/, '') };
  }

  async function listBrowsers(call: BrowserCall, local: BrowserAgent): Promise<BrowserResult> {
    const holders = routes.all().filter(browser => browser.hasUsableTab(call));
    if (holders.length <= 1) return (holders[0] ?? local).agent(call);
    const lead = holders.includes(local) ? local : holders[0]!;
    const results = await Promise.all([lead, ...holders.filter(browser => browser !== lead)].map((browser, index) =>
      browser.agent(index === 0 ? call : { ...call, action: { op: 'list' } })));
    const text = results.map(item => item.text).join('\n');
    const fits = Buffer.byteLength(text) <= READ_OUTPUT_BYTES ? text : Buffer.from(text).subarray(0, READ_OUTPUT_BYTES).toString('utf8').replace(/�+$/, '');
    return { ...results[0]!, outcome: results.find(item => item.outcome !== 'done')?.outcome ?? 'done', text: fits };
  }

  function answer(message: unknown, post: (result: BrowserResult) => void, log: (line: string) => void): void {
    const call = message as BrowserCall;
    const reply = (result: BrowserResult) => {
      // All upload replies pass here, including early refusals for missing windows or human control.
      uploadCopies.answered(call, result.outcome);
      try { post(result); } catch (error) { log(/* i18n-keep: Main process log entry. */ `브라우저 결과를 실행부에 보내지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
    };
    if (seenGeneration !== null && seenGeneration !== call.generation) {
      for (const browser of routes.all()) browser.cancelAll();
      for (const controller of running.values()) controller.abort();
      stopped.clear();
    }
    seenGeneration = call.generation;
    const action = call.action;
    // The read-only view handles script task tabs.
    if ('tabId' in action && isTaskTabId(action.tabId)) { void answerTaskTab(call, action.tabId).then(reply, () => reply({ kind: 'browser-result', callId: call.callId, outcome: 'refused', text: engineText(RT.taskTabGone, call.language) })); return; }
    // The extension view handles Chrome tabs and target 'chrome' opens (chrome/tabs.ts).
    const chrome = 'tabId' in action && isChromeTabId(action.tabId) ? chromeCall(call, signal => answerChromeTab(call, action.tabId, signal))
      : action.op === 'open' && action.target === 'chrome' ? chromeCall(call, signal => openChromeTab(call, action.url, signal)) : null;
    if (chrome) { void chrome.then(reply, error => reply({ kind: 'browser-result', callId: call.callId, outcome: 'refused', text: engineText(RT.commandFailed, call.language)(error instanceof Error ? error.message : String(error)) })); return; }
    // Use the tab owner when found. Otherwise use the front local window's browser.
    const browser = 'tabId' in action ? routes.ownerOf(action.tabId) ?? routes.local() : routes.local();
    if (!browser) { reply({ kind: 'browser-result', callId: call.callId, outcome: 'refused', text: engineText(RT.noBrowserWindow, call.language) }); return; }
    if (action.op === 'downloads') {
      void chromeCall(call, async signal => {
        const [local, extra] = await Promise.all([browser.agent(call), chromeDownloads(call, signal)]);
        if (!extra || local.outcome !== 'done') return local;
        const text = local.noDownloads ? extra : [local.text, extra].join('\n');
        return { ...local, noDownloads: false, text: Buffer.from(text).subarray(0, READ_OUTPUT_BYTES).toString('utf8').replace(/�+$/, '') };
      }).then(reply, error => reply({ kind: 'browser-result', callId: call.callId, outcome: 'refused', text: engineText(RT.commandFailed, call.language)(String(error)) }));
      return;
    }
    (action.op === 'list' ? listAll(call, browser) : browser.agent(call)).then(reply, error => reply({ kind: 'browser-result', callId: call.callId, outcome: 'refused',
      text: engineText(RT.commandFailed, call.language)(error instanceof Error ? error.message : String(error)) }));
  }

  /** Route backend messages for the AI browser. Return false for messages of other features. */
  function handle(message: { kind?: unknown }, post: (result: BrowserResult) => void, log: (line: string) => void): boolean {
    if (message.kind === 'browser-call') answer(message, post, log);
    else if (message.kind === 'browser-cancel') cancel(message as unknown as BrowserCancel);
    else if (message.kind === 'browser-forget') forget(message as unknown as BrowserForget);
    else return false;
    return true;
  }

  return { handle };
}
