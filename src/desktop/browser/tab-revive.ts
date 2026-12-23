import type { WebContents, WebContentsView } from 'electron';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { t } from '../../shared/i18n/desktop-browser';
import { WireError, wire } from '../../shared/i18n/wire';
import type { IpcEventChannel } from '../../shared/ipc-channels';
import type { PreviewTab } from '../../shared/preview-tab';
import { RENDERER_START_MS } from './debugger-timeout';
import type { HumanBasis, PageMenuRecord } from './page-menu';

/**
 * Suspension and revival form a tab lifecycle distinct from closing and parking.
 * tab-store retains the logical tab while its view is discarded. tab-suspend.ts handles selection and budgets. This module checks eligibility and performs transitions.
 * Structural types expose only required fields. Access mutable switching, disposed, lastShow and read counters through deps.
 */

/** Maximum wait for old webContents destruction when reopening a suspended tab. */
const RETIRE_WAIT_MS = 3000;

/** Fields needed for suspension and revival. Pass Tab from preview-browser.ts directly. */
export interface ReviveTab {
  closed: boolean;
  suspended: boolean;
  shown: boolean;
  starting: boolean;
  reviving: Promise<void> | null;
  opening?: string;
  calls: number;
  active: number;
  running: { size: number };
  run: object | null;
  guard: object | null;
  human: object | null;
  userTurn: boolean;
  dialogCallback: unknown;
  picking: boolean;
  pickBusy: boolean;
  pickTimer: NodeJS.Timeout | null;
  remoteLease: object | null;
  parked: boolean;
  capturing: number;
  dls: { size: number };
  media: boolean;
  dispatching: number;
  typedDoc: number | null;
  doc: number;
  menu: PageMenuRecord | null;
  humanRight: HumanBasis | null;
  domains: { clear(): void };
  frames: { reset(): void };
  timer: NodeJS.Timeout | null;
  refs: { clear(): void };
  readBase: unknown;
  mdCopy: unknown;
  shots: { clear(): void };
  contexts: { clear(): void };
  net: unknown[];
  netById: { clear(): void };
  netBytes: number;
  netEpoch: number;
  requests: { clear(): void };
  mainFrameId: string | null;
  docLoaderId: string | null;
  attachRound: number;
  pageEnabled: boolean;
  overlayRound: number;
  emulated: boolean;
  emuSize: { width: number; height: number } | null;
  emuRetry: boolean;
  viewVisible: boolean;
  covered: boolean;
  blankPending: boolean;
  partition: string;
  restoreGen: number;
  readSeq: number;
  view: WebContentsView;
  info: Pick<PreviewTab, 'id' | 'url' | 'muted' | 'suspended' | 'loading' | 'canGoBack' | 'canGoForward' | 'audible' | 'takeover' | 'handoff' | 'dialog' | 'certificate'>;
}

export interface TabReviveDeps<T extends ReviveTab> {
  /** Read the current browser disposal state. */
  disposed(): boolean;
  /** Is the partition switch lock active? */
  switching(): boolean;
  /** Read the latest show() request. */
  lastShow(): { tabId: string | null };
  /** Increment and return the global read ID to keep refs unique across tabs. */
  nextReadSeq(): number;
  /** Share the pending tab creation promises so partition switches can await them. */
  creating: Set<Promise<unknown>>;
  /** Is a move to a separate window underway? */
  windowMoving(): boolean;
  /** Read the parking table lazily because it is declared later. */
  parking: { has(tab: T): boolean };
  /** Read the later-declared board region selection table lazily. */
  boardAreas: { has(tab: T): boolean };
  permissions: { reset(tabId: string): void };
  /** Request a suspension check (suspender.request). */
  suspender: { request(): void };
  windowWaitMs: number;
  pollMs: number;
  agentOpMs: number;
  isVisible(tab: T): boolean;
  isWebUrl(url: string): boolean;
  snapshot(tab: T): PreviewTab;
  stopFinding(tab: T, reset: boolean): void;
  glowOff(tab: T): void;
  dropView(tab: T): void;
  /** Close, notify and save when the page closes its own view (e.g. window.close during revival). */
  gone(tab: T): void;
  newView(partition: string): WebContentsView;
  mountView(tab: T): void;
  configureSession(partition: string): Promise<void>;
  attachDebugger(tab: T): Promise<void>;
  syncAgentNetwork(tab: T): Promise<boolean>;
  withTimeout<V>(work: Promise<V>, label: typeof RT.labelBlankRead, ms: number): Promise<V>;
  send(channel: IpcEventChannel, payload: unknown): void;
  touch(tab: T): void;
  revived(tab: T): void;
  notice(tab: T, text: string, loadFailed?: boolean): void;
  log(message: string): void;
}

export function createTabRevive<T extends ReviveTab>(deps: TabReviveDeps<T>) {
  const { disposed, switching, lastShow, nextReadSeq, creating, windowMoving, parking, boardAreas, permissions, suspender, isVisible, isWebUrl, snapshot, stopFinding, glowOff, dropView, gone, newView, mountView,
    configureSession, attachDebugger, syncAgentNetwork, withTimeout, send, touch, revived, notice, log, windowWaitMs: WINDOW_WAIT_MS, pollMs: POLL_MS, agentOpMs: AGENT_OP_MS } = deps;

  /** Return a reason to block suspension, or null if eligible. tab-suspend.ts handles selection and budgets. */
  function suspendBlock(tab: T): string | null {
    if (tab.closed || tab.suspended) return 'gone';
    // Destroyed views expose undefined webContents in Electron 44.
    const contents = tab.view.webContents as WebContents | undefined;
    if (!contents || contents.isDestroyed()) return 'gone';
    // Visible, being positioned or selected.
    if (tab.shown || isVisible(tab) || lastShow().tabId === tab.info.id) return 'visible';
    // Creating, reviving, pending URL with unknown restorability or non-web URL.
    if (tab.starting || tab.reviving || tab.opening || !isWebUrl(contents.getURL())) return 'opening';
    // Running or queued agent call, or continued use by the same run.
    if (tab.calls > 0 || tab.active > 0 || tab.running.size > 0 || tab.run || tab.guard) return 'agent-call';
    // Human turn, pending approval, dialog, certificate check, element or region selection.
    if (tab.human || tab.info.takeover || tab.userTurn || tab.info.handoff || tab.info.dialog || tab.dialogCallback || tab.info.certificate
      || tab.picking || tab.pickBusy || tab.pickTimer || boardAreas.has(tab)) return 'human-turn';
    // Remote viewing lease.
    if (tab.remoteLease) return 'remote-lease';
    // Capture, board capture or parking in progress.
    if (tab.parked || parking.has(tab) || tab.capturing > 0) return 'capture';
    // Downloads, loading, audio or media playback.
    if (tab.dls.size > 0 || tab.info.loading || contents.isLoading() || tab.info.audible || contents.isCurrentlyAudible() || tab.media) return 'page-busy';
    // Active input (app dispatch or page focus).
    if (tab.dispatching > 0 || contents.isFocused() || tab.typedDoc === tab.doc) return 'input';
    return null;
  }

  /** Discard a hidden tab's view and associated state. Follow removeTab cleanup but send a suspended snapshot in place of a close event. */
  function suspendTab(tab: T): void {
    if (disposed() || suspendBlock(tab) !== null) return;
    snapshot(tab); // Record URL and title before discarding the view.
    stopFinding(tab, true);
    permissions.reset(tab.info.id);
    tab.menu = null;
    tab.humanRight = null;
    tab.suspended = true;
    tab.info.suspended = true;
    tab.info.loading = false;
    tab.info.canGoBack = false;
    tab.info.canGoForward = false;
    delete tab.info.audible;
    tab.dialogCallback = null;
    tab.domains.clear();
    tab.frames.reset();
    glowOff(tab);
    if (tab.timer) { clearTimeout(tab.timer); tab.timer = null; }
    // Reset document generation, refs, capture baseline, execution contexts and request ring. Keep console lines.
    tab.doc++;
    tab.typedDoc = null;
    tab.refs.clear();
    tab.readBase = null;
    tab.mdCopy = null;
    tab.shots.clear();
    tab.contexts.clear();
    tab.net = [];
    tab.netById.clear();
    tab.netBytes = 0;
    tab.netEpoch++;
    tab.requests.clear();
    tab.mainFrameId = null;
    tab.docLoaderId = null;
    tab.attachRound++;
    tab.pageEnabled = false;
    tab.overlayRound = -1;
    tab.emulated = false;
    tab.emuSize = null;
    tab.emuRetry = false;
    tab.viewVisible = false;
    tab.covered = false;
    tab.media = false;
    tab.blankPending = true;
    retiring.set(tab, tab.view.webContents);
    dropView(tab);
    send('lair:browser-tab', snapshot(tab));
    log(`미리보기 탭 정지 · ${tab.info.id}`);
  }

  /** Old webContents closed on suspension. Revival awaits destruction. */
  const retiring = new WeakMap<T, WebContents>();
  /** Wait for old webContents destruction so late events cannot affect the new view. Proceed on timeout. */
  async function retired(tab: T): Promise<void> {
    // Use the reference saved at suspension because Electron 44 returns undefined after destruction.
    const old = retiring.get(tab);
    retiring.delete(tab);
    for (let waited = 0; old && !old.isDestroyed() && waited < RETIRE_WAIT_MS; waited += POLL_MS) await new Promise<void>(done => setTimeout(done, POLL_MS));
  }
  /** Wait for window transfers so the revived view attaches to the current browser window. */
  async function windowSettled(): Promise<void> {
    for (let waited = 0; windowMoving() && waited < WINDOW_WAIT_MS + 1000; waited += POLL_MS) await new Promise<void>(done => setTimeout(done, POLL_MS));
  }
  async function reviveNow(tab: T): Promise<void> {
    const started = Date.now();
    if (switching()) throw new WireError(wire('wireRemote.browser.storageSwitching'), t('desktopBrowser.error.storageSwitching'));
    try {
      await retired(tab);
      await windowSettled();
      await configureSession(tab.partition);
      if (tab.closed || disposed()) throw new WireError(wire('wireRemote.browser.tabMissing'), t('desktopBrowser.error.tabMissing'));
      tab.view = newView(tab.partition);
      mountView(tab);
      if (tab.info.muted) tab.view.webContents.setAudioMuted(true);
      await withTimeout(tab.view.webContents.loadURL('about:blank'), RT.labelBlankRead, RENDERER_START_MS);
      if (tab.closed) return;
      await attachDebugger(tab);
      if (!await syncAgentNetwork(tab)) throw new WireError(wire('wireRemote.browser.networkUnavailable'), t('desktopBrowser.error.networkUnavailable'));
      if (tab.closed) return;
      const address = tab.info.url;
      tab.opening = address;
      // Wait up to the deadline for the original URL. Load failure or timeout still allows revival. did-fail-load reports errors.
      const loading = tab.view.webContents.loadURL(address);
      loading.catch(() => undefined);
      // Limit the wait to AGENT_OP_MS. Treat slower pages like live tabs still loading.
      await new Promise<void>(done => { const timer = setTimeout(done, AGENT_OP_MS); const end = (): void => { clearTimeout(timer); done(); }; loading.then(end, end); });
      if (tab.closed) return;
      // If window.close ran during loading, suspended suppressed destruction handling. Close here and report the missing tab to the caller.
      const contents = tab.view.webContents as WebContents | undefined;
      if (!contents || contents.isDestroyed()) { gone(tab); throw new WireError(wire('wireRemote.browser.tabMissing'), t('desktopBrowser.error.tabMissing')); }
      tab.suspended = false;
      delete tab.info.suspended;
      tab.restoreGen++;
      tab.readSeq = nextReadSeq();
      touch(tab);
      revived(tab);
      log(`미리보기 탭 복원 ${Date.now() - started}ms · ${tab.info.id}`);
    } catch (error) {
      // On failure, keep the tab suspended and notify through tab updates. Retry on the next request.
      if (!tab.closed) {
        tab.domains.clear();
        dropView(tab);
        notice(tab, t('desktopBrowser.notice.reviveFailed', { reason: String((error as Error)?.message ?? error) }), true);
      }
      throw error;
    }
  }
  /** Reopen with the same tab ID. Concurrent requests and partition switches await one promise per tab. */
  function revive(tab: T): Promise<void> {
    if (!tab.suspended) return Promise.resolve();
    if (!tab.reviving) {
      const working = reviveNow(tab);
      creating.add(working);
      const done = (): void => { creating.delete(working); tab.reviving = null; suspender.request(); };
      void working.then(done, done);
      tab.reviving = working;
    }
    return tab.reviving;
  }

  return { block: suspendBlock, suspend: suspendTab, revive };
}
