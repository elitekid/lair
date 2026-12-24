// Browser panel AI bar and elapsed timer, moved unchanged from browser-panel.ts.
// The panel retains placement (paintAgent and paintAgentFrame), the tab list and selection. This module renders a single bar and tracks timers.
// Access panel state (current tab, repaint and takeover) only through callbacks injected once via setAgentBarDeps at module load because agentWork runs before the panel opens.
import { ENGINE_LABELS, type PreviewTab, type Turn } from '../shared/contracts.js';
import type { ChromeActivity, ChromeBridgeTab } from '../shared/browser-chrome.js';
import { giveBackCountdown } from './browser-give-back.js';
import { engineIdOf } from './engine-label.js';
import { engineBrand, engineMarkColor } from './brand.js';
import { active, sessionPanes, app, isNoFolderPathShape, paneSession } from './state.js';
import { basename, messageOf, node } from './util.js';
import { t } from '../shared/i18n/browser.js';
import { t as commonText } from '../shared/i18n/common.js';

/** Pass panel queries and actions as late-bound lambdas to read current values. */
export interface AgentBarDeps {
  /** Whether the timer has lost its view (panel closed or inactive and no bar to paint). */
  panelGone: () => boolean;
  currentTab: () => PreviewTab | undefined;
  paint: () => void;
  button: (label: string, className?: string) => HTMLButtonElement;
  takeoverAction: (tab: PreviewTab) => ((tabId: string, on: boolean) => Promise<void>) | undefined;
  setTabTakeover: (tab: PreviewTab, on: boolean) => Promise<void>;
  toast: (message: string, duration?: number) => void;
}

let barDeps: AgentBarDeps | null = null;

export function setAgentBarDeps(deps: AgentBarDeps): void {
  barDeps = deps;
}

function bar(): AgentBarDeps {
  if (!barDeps) throw new Error('agent bar deps not set');
  return barDeps;
}

const currentTab = () => bar().currentTab();
const paint = () => bar().paint();
const button = (label: string, className?: string) => bar().button(label, className);
const takeoverAction = (tab: PreviewTab) => bar().takeoverAction(tab);
const setTabTakeover = (tab: PreviewTab, on: boolean) => bar().setTabTakeover(tab, on);
const toast = (message: string, duration?: number) => bar().toast(message, duration);

/** Short label for this chat's last agent action on this tab. Localize by action type because the supplied label uses the sender's language. Omit actions from other chats. */
export function opLabelFor(tab: PreviewTab, sessionId: string): string | undefined {
  const op = tab.agentOp;
  if (!op || op.sessionId !== sessionId) return undefined;
  return doneOpText(op.op);
}

function doneOpText(op: string): string {
  switch (op) {
    case 'read': case 'screenshot': case 'console': case 'network': return t('browser.panel.opChecking');
    case 'click': return t('browser.panel.doneOp.click');
    case 'type': return t('browser.panel.doneOp.type');
    case 'fill': return t('browser.panel.doneOp.fill');
    case 'press': return t('browser.panel.doneOp.press');
    case 'hover': return t('browser.panel.doneOp.hover');
    case 'scroll': return t('browser.panel.doneOp.scroll');
    case 'drag': return t('browser.panel.doneOp.drag');
    case 'upload': return t('browser.panel.doneOp.upload');
    case 'navigate': case 'open': return t('browser.panel.doneOp.navigate');
    case 'evaluate': return t('browser.panel.doneOp.evaluate');
    case 'resize': return t('browser.panel.doneOp.resize');
    case 'dialog': return t('browser.panel.doneOp.dialog');
    default: return t('browser.panel.doneOp.other');
  }
}

export function runningTurn(sessionId: string): Turn | undefined {
  for (const pane of sessionPanes()) {
    const session = paneSession(pane);
    if (session?.id === sessionId) return [...session.turns].reverse().find(turn => active(turn.status));
  }
  return undefined;
}

/** Stop blocks only browser tools for the running request in that chat. */
export function stopBrowserAgent(sessionId: string, turnId = runningTurn(sessionId)?.id) {
  if (!turnId) { toast(t('browser.panel.stopNoTurn'), 4000); return; }
  void window.lair.request({ kind: 'browser-stop', sessionId, turnId })
    .catch((reason: unknown) => toast(t('browser.panel.stopFailed', { reason: messageOf(reason) }), 4000));
}

/** Folder name for display. The neutral directory of a folderless chat is named after an internal ID, so say there is no folder. */
export const folderLabel = (folder: string): string => (isNoFolderPathShape(folder) ? commonText('common.noWorkFolder') : basename(folder));

export function sessionInfo(sessionId: string | undefined): { title: string; engine: ReturnType<typeof engineIdOf> } {
  const summary = sessionId ? app.snapshot?.sessions.find(item => item.id === sessionId) : undefined;
  return { title: summary?.title || t('browser.panel.untitledChat'), engine: engineIdOf(summary?.engine) };
}

/** Action sequence numbers observed on this tab during one request. Use the Turn start time when available, otherwise the first observation. */
interface AgentRun { turnId: string; start: number; seqs: Set<number> }
const agentRuns = new Map<string, AgentRun>();
/** Shared working state for the bar and border. */
export interface AgentWork { sessionId: string; start: number; steps: number; now?: NonNullable<PreviewTab['agentNow']> }

/**
 * Treat this tab as busy when it has an assigned chat, the user neither has the turn nor controls the tab directly, and a tool is active (agentActive)
 * or the chat has a running request with observed or current tab activity or a previous busy indication. Keep it lit between calls to avoid flicker.
 * Look up requests in open panes, falling back to chat list status and first observation time for unmounted chats. The desktop counts steps per request.
 */
export function agentWork(tab: PreviewTab | undefined): AgentWork | undefined {
  if (!tab) return undefined;
  // For handoff, direct interaction (userTurn) or takeover, hide AI activity and show only the corresponding notice.
  const sessionId = tab.handoff || tab.userTurn || tab.takeover ? undefined : tab.ownerSessionId ?? tab.sharedSessionId;
  if (!sessionId) { agentRuns.delete(tab.id); return undefined; }
  const turn = runningTurn(sessionId);
  // Chat list status reveals running requests even outside panes.
  const status = app.snapshot?.sessions.find(item => item.id === sessionId)?.status;
  const running = Boolean(turn) || (status !== undefined && status !== 'idle' && active(status));
  const op = tab.agentOp?.sessionId === sessionId ? tab.agentOp : undefined;
  const now = tab.agentNow?.sessionId === sessionId ? tab.agentNow : undefined;
  const turnId = turn?.id ?? (running ? 'listed' : '');
  const prev = agentRuns.get(tab.id);
  const same = running && prev && prev.turnId === turnId ? prev : undefined;
  const turnStart = turn ? Date.parse(turn.dispatchedAt ?? turn.createdAt) : NaN;
  const start = same?.start ?? (Number.isFinite(turnStart) ? turnStart : Date.now());
  const sinceStart = Boolean(op && op.at >= start);
  if (!tab.agentActive && !(running && (sinceStart || now || same))) { agentRuns.delete(tab.id); return undefined; }
  const run = same ?? { turnId, start, seqs: new Set<number>() };
  if (op && sinceStart) run.seqs.add(op.seq);
  agentRuns.set(tab.id, run);
  // Use the desktop's per-request action count for this tab even when opened late. Fall back to observed actions for older peers.
  const steps = now?.step ?? (op?.step !== undefined && (sinceStart || same) ? op.step : run.seqs.size + (now ? 1 : 0));
  return { sessionId, start, steps, now };
}

/** Clear request and action sequence records for closed tabs because agentWork will no longer run for them. */
export function forgetAgentRun(tabId: string): void {
  agentRuns.delete(tabId);
}

/** Current action name. Exclude entered text. */
function nowOpText(op: string): string {
  switch (op) {
    case 'click': return t('browser.panel.nowOp.click');
    case 'type': return t('browser.panel.nowOp.type');
    case 'fill': return t('browser.panel.nowOp.fill');
    case 'press': return t('browser.panel.nowOp.press');
    case 'hover': return t('browser.panel.nowOp.hover');
    case 'scroll': return t('browser.panel.nowOp.scroll');
    case 'drag': return t('browser.panel.nowOp.drag');
    case 'upload': return t('browser.panel.nowOp.upload');
    case 'navigate': case 'open': return t('browser.panel.nowOp.navigate');
    case 'read': case 'screenshot': return t('browser.panel.nowOp.read');
    case 'console': case 'network': return t('browser.panel.nowOp.console');
    case 'evaluate': return t('browser.panel.nowOp.evaluate');
    case 'resize': return t('browser.panel.nowOp.resize');
    case 'dialog': return t('browser.panel.nowOp.dialog');
    default: return t('browser.panel.nowOp.other');
  }
}

/** Show step count and time elapsed since the request started. */
function clockText(steps: number, start: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
  const elapsed = seconds > 60 ? t('browser.panel.nowMinutes', { m: Math.floor(seconds / 60), s: seconds % 60 }) : t('browser.panel.nowSeconds', { s: seconds });
  return `${t('browser.panel.nowSteps', { n: steps })} · ${elapsed}`;
}

/**
 * Update elapsed text every second only while working and visible. Stop otherwise.
 * The separate window and app panel 1-b display the same state. Give each bar its own timer keyed by the step text element.
 */
const agentClocks = new Map<HTMLElement, { start: number; steps: number; checkChrome?: () => boolean }>();
let agentClockTimer = 0;

/** Stop only the specified element's bar timer, or all timers if omitted. */
export function stopAgentClock(el?: HTMLElement) {
  if (el) agentClocks.delete(el); else agentClocks.clear();
  if (!agentClocks.size && agentClockTimer) { window.clearInterval(agentClockTimer); agentClockTimer = 0; }
}

/** Stop only timers under root when clearing a bar or notice. */
export function stopAgentClocksIn(root: HTMLElement) {
  for (const element of Array.from(agentClocks.keys())) if (root.contains(element)) stopAgentClock(element);
}

function startAgentClock(el: HTMLElement, start: number, steps: number, checkChrome?: () => boolean) {
  agentClocks.set(el, { start, steps, checkChrome });
  el.textContent = clockText(steps, start);
  if (agentClockTimer) return;
  agentClockTimer = window.setInterval(() => {
    if (bar().panelGone()) { stopAgentClock(); return; }
    let redraw = false;
    for (const [element, clock] of Array.from(agentClocks)) {
      if (!element.isConnected) { agentClocks.delete(element); continue; }
      // Pause only the hidden document's timers when minimized or obscured.
      if (element.ownerDocument.hidden) continue;
      // Repaint the row to stop the timer if the request ended or the tab changed.
      if (clock.checkChrome) {
        if (!clock.checkChrome()) continue;
      } else if (!agentWork(currentTab())) { redraw = true; continue; }
      element.textContent = clockText(clock.steps, clock.start);
    }
    if (redraw) paint();
    if (!agentClocks.size) stopAgentClock();
  }, 1000);
}

/** Render shared state on one separate window, panel or app panel 1-b bar. Each has its own signature and timer. */
export function paintAgentBar(agent: HTMLElement, tab: PreviewTab | undefined) {
  const sessionId = tab?.takeover?.sessionId ?? tab?.ownerSessionId ?? tab?.sharedSessionId;
  const work = agentWork(tab);
  const label = tab && sessionId ? opLabelFor(tab, sessionId) : undefined;
  const takenOver = Boolean(tab?.userTurn);
  const takeover = tab?.takeover;
  const show = Boolean(sessionId && (work || label || takenOver || takeover));
  agent.hidden = !show;
  if (!show || !sessionId || !tab) {
    stopAgentClocksIn(agent);
    agent.classList.remove('is-live');
    agent.replaceChildren();
    agent.dataset.signature = '';
    return;
  }
  const info = sessionInfo(sessionId);
  let line: string;
  if (takeover) line = t(takeover.state === 'starting' ? 'browser.panel.takeoverStarting' : 'browser.panel.takeoverHeld');
  else if (takenOver) line = t('browser.panel.userTurn');
  else if (work?.now) {
    const host = barHostOf(tab.url);
    const op = nowOpText(work.now.op);
    line = host ? t('browser.panel.nowAt', { op, host }) : op;
  } else if (work) line = label ? t('browser.panel.nowChoosingLast', { label }) : t('browser.panel.nowChoosing');
  else {
    const outcome = tab.agentOp?.outcome;
    line = t('browser.panel.agentLast', { label: label ?? '', result: t(outcome === 'failed' ? 'browser.panel.opFailed' : outcome === 'refused' ? 'browser.panel.opRefused' : 'browser.panel.opDone') });
  }
  // Show takeover only when supported for this tab. Hide it on older versions or the web when unavailable.
  const shown: PreviewTab = tab;
  const canTakeover = Boolean(takeoverAction(shown));
  const signature = JSON.stringify([sessionId, shown.id, info.engine, Boolean(work), line, work?.steps ?? 0, work?.start ?? 0, takeover?.state ?? '', canTakeover, takenOver]);
  if (agent.dataset.signature === signature) return;
  agent.dataset.signature = signature;
  agent.style.setProperty('--ec', engineMarkColor(info.engine));
  agent.classList.toggle('is-live', Boolean(work));
  agent.classList.toggle('is-takeover', Boolean(takeover));
  const text = node('span', 'browser-agent-text', line);
  text.title = line;
  // Keep Start visible during automatic takeover triggered by a page click (userTurn).
  const startButton = (): HTMLButtonElement => {
    const take = button(t('browser.panel.takeoverStart'), 'browser-agent-stop browser-agent-takeover');
    take.title = t('browser.panel.takeoverStartHint');
    take.addEventListener('click', () => { take.disabled = true; void setTabTakeover(shown, true).finally(() => { take.disabled = false; }); });
    return take;
  };
  if (!work) {
    stopAgentClocksIn(agent);
    if (takeover?.state === 'held' && canTakeover) {
      const give = button(t('browser.panel.takeoverGive'), 'browser-agent-stop browser-agent-takeover');
      give.title = t('browser.panel.takeoverGiveHint');
      give.addEventListener('click', () => { give.disabled = true; void setTabTakeover(shown, false).finally(() => { give.disabled = false; }); });
      agent.replaceChildren(text, giveBackCountdown(shown.id), give);
    } else if (takenOver && !takeover && canTakeover) agent.replaceChildren(text, startButton());
    else agent.replaceChildren(text);
    return;
  }
  paintLive(agent, info.engine, text, work, canTakeover ? startButton() : undefined);
}

function paintLive(agent: HTMLElement, engine: ReturnType<typeof engineIdOf>, text: HTMLElement, work: AgentWork, take?: HTMLElement, chrome?: { turnId: string; check: () => boolean }) {
  const { sessionId } = work;
  stopAgentClocksIn(agent);
  const who = node('span', 'browser-agent-who');
  const mark = node('span', 'browser-agent-mark');
  mark.innerHTML = engineBrand(engine, 13);
  who.append(mark, ENGINE_LABELS[engine] ?? engine);
  const step = node('span', 'browser-agent-step');
  const stop = button(t('browser.panel.agentStop'), 'browser-agent-stop');
  stop.title = t('browser.panel.agentStopHint');
  stop.addEventListener('click', () => stopBrowserAgent(sessionId, chrome?.turnId));
  // Blink the engine mark without a leading dot to indicate activity.
  agent.replaceChildren(who, text, step, stop);
  if (take) stop.after(take);
  startAgentClock(step, work.start, work.steps, chrome?.check);
}

// Chrome tabs have a different assigned chat from the underlying Lair tab and lack direct takeover.
function chromeSummaryLive(activity: ChromeActivity, known: boolean): boolean {
  const session = app.snapshot?.sessions.find(item => item.id === activity.sessionId);
  if (!session || session.status === 'idle' || !active(session.status)) return false;
  // On returning to a chat outside the panes, keep old actions off new requests. Start times can overlap during compaction or delegation.
  if (!session.workingSince || session.compacting || session.delegating) return known;
  return Date.parse(session.workingSince) <= activity.start;
}

/** ended runs when the clock finds the request over and hides the bar by itself. */
export function paintChromeAgentBar(agent: HTMLElement, tab?: ChromeBridgeTab, fresh = false, ended?: () => void): void {
  const activity = tab?.activity;
  const turn = activity && runningTurn(activity.sessionId);
  const live = activity && (turn ? turn.id === activity.turnId : activity.phase === 'running'
    || chromeSummaryLive(activity, fresh || agent.dataset.turn === activity.turnId));
  if (!activity || !tab || !live) {
    if (agent.hidden) return;
    delete agent.dataset.turn;
    stopAgentClocksIn(agent);
    agent.hidden = true;
    agent.classList.remove('is-live');
    agent.replaceChildren();
    agent.dataset.signature = '';
    return;
  }
  const { sessionId, op, step, turnId } = activity;
  const { engine } = sessionInfo(sessionId);
  const host = barHostOf(tab.url);
  const line = activity.phase === 'running'
    ? (host ? t('browser.panel.nowAt', { op: nowOpText(op), host }) : nowOpText(op))
    : activity.phase === 'done' ? t('browser.panel.nowChoosingLast', { label: doneOpText(op) }) : t('browser.panel.nowChoosing');
  const start = turn ? Date.parse(turn.dispatchedAt ?? turn.createdAt) : activity.start;
  const signature = JSON.stringify([tab.id, sessionId, turnId, engine, line, step, start]);
  if (agent.dataset.signature === signature) return;
  agent.dataset.signature = signature;
  agent.hidden = false;
  agent.dataset.turn = turnId;
  agent.classList.add('is-live');
  agent.style.setProperty('--ec', engineMarkColor(engine));
  const text = node('span', 'browser-agent-text', line);
  text.title = line;
  paintLive(agent, engine, text, { sessionId, start, steps: step }, undefined, {
    turnId,
    check: () => {
      const current = runningTurn(sessionId);
      if (current ? current.id === turnId : chromeSummaryLive(activity, true)) return true;
      paintChromeAgentBar(agent);
      ended?.();
      return false;
    },
  });
}

/** Return the URL host for the bar or an empty string if missing or unreadable. The tab title helper hostOf falls back to the raw URL. */
function barHostOf(url: string): string {
  try { return new URL(url).host; } catch { return ''; }
}
