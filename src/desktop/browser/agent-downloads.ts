import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { t } from '../../shared/i18n/desktop-browser';
import type { BrowserCall, BrowserOutcome, BrowserResult } from '../../shared/preview-agent';
import type { PreviewTab } from '../../shared/preview-tab';
import type { AgentEvents } from './agent-events';
import { formatBytes, safeDownloadName, shownDownloadName } from './format';
import { segmentOf } from './download-file';
import { redactAgentText } from './net-redact';
import { redactSecretText } from './secret-guard';

// AI downloads use only required fields and functions without tab or Electron dependencies.

const DL_FILE_MAX = 100 * 1024 * 1024;
const DL_REQUEST_MAX = 200 * 1024 * 1024;
const DL_REQUEST_FILES = 20;

/** One agent download, listed per request (sessionId+turnId). */
export interface AgentDownload {
  id: string; sessionId: string; turnId: string; attemptId: string; name: string; path: string;
  /** Redacted then truncated name for completion events and lists. */
  shown: string;
  /** Downloading tab. */
  tabId: string;
  state: 'progress' | 'done' | 'failed' | 'cancelled' | 'limit'; received: number; total?: number; at: number;
  item?: Electron.DownloadItem; limitHit?: boolean;
  /** Downloading tab's project pinned at start. */
  projectKey: string;
  /** Suppress completion events for cancelAgentDownloads cleanup. */
  quiet?: boolean;
}

/** Tab fields read and written by downloads. */
export interface AgentDownloadTab {
  info: { id: string; projectKey: string; download?: PreviewTab['download'] };
  closed: boolean;
  dls: Set<{ id: string; item: Electron.DownloadItem; path: string }>;
  run: { started: string[]; startedIds: string[] } | null;
  guard: { key: string } | null;
}

/** Active attempt fields used by downloads. */
export interface AgentDownloadLive { sessionId: string; turnId: string; attemptId: string }

/** Call context fields used for listing. */
export interface AgentDownloadContext {
  language: BrowserCall['language'];
  sleep(ms: number): Promise<unknown>;
}

export interface AgentDownloadsDeps {
  /** App data directory. */
  dataDirectory: string;
  /** Reserve an empty file in the download directory and return its path. Throw on failure. */
  reserveFile(directory: string, rawName: string): string;
  log(text: string): void;
  notice(tab: AgentDownloadTab, text: string): void;
  changed(tab: AgentDownloadTab): void;
  suspender: { request(): void };
  requestKeyOf(value: { sessionId: string; turnId: string }): string;
  attemptKeyOf(value: { sessionId: string; turnId: string; attemptId: string }): string;
  result(call: BrowserCall, outcome: BrowserOutcome, body: string): BrowserResult;
  /**
   * Queue conversation events in agent-events.ts for completion, failure, cancellation or limits including early refusals. Report starts outside actions too. Active actions report starts in their results.
   * Pin entry.sessionId at startup.
   */
  events: Pick<AgentEvents, 'note'>;
  /** UI refresh interval in ms. */
  DOWNLOAD_MS: number;
  /** Agent download directory name. */
  DL_DIRECTORY: string;
}

export interface AgentDownloads {
  startAgentDownload(tab: AgentDownloadTab, item: Electron.DownloadItem, rawName: string, live: AgentDownloadLive): void;
  cancelAgentDownloads(match: (entry: AgentDownload) => boolean): void;
  retireLists(match: (key: string) => boolean): void;
  /** Whether any specified download IDs are still active. */
  anyRunning(ids: string[]): boolean;
  downloadsForAgent(call: BrowserCall, ctx: AgentDownloadContext, wait: number): Promise<BrowserResult>;
}

/** Create agent download state and handlers. */
export function createAgentDownloads(deps: AgentDownloadsDeps): AgentDownloads {
  const { dataDirectory, reserveFile, log, notice, changed, suspender, requestKeyOf, attemptKeyOf, result, events, DOWNLOAD_MS, DL_DIRECTORY } = deps;
  const finished = (entry: AgentDownload): void => events.note(entry.sessionId, { kind: 'download', projectKey: entry.projectKey, name: entry.shown,
    state: entry.state === 'progress' ? 'failed' : entry.state, bytes: entry.received, ...(entry.state === 'done' ? { path: entry.path } : {}) });
  /** Map sessionId|turnId to downloaded files across attempts. */
  const agentDls = new Map<string, AgentDownload[]>();

  const requestBytes = (list: AgentDownload[]): number => list.reduce((sum, entry) => sum + (entry.state === 'progress' || entry.state === 'done' ? Math.max(entry.received, entry.state === 'progress' ? entry.total ?? 0 : 0) : 0), 0);
  /** Cancel one download via item.cancel. The done event removes partial files and refreshes the list. */
  function cancelAgentDownload(entry: AgentDownload, limit = false): void {
    if (entry.state !== 'progress') return;
    if (limit) entry.limitHit = true;
    try { entry.item?.cancel(); } catch { /* Already finished. */ }
  }
  /** Quietly cancel all matching active downloads during cleanup without cancellation events. */
  function cancelAgentDownloads(match: (entry: AgentDownload) => boolean): void {
    for (const list of agentDls.values()) for (const entry of list) {
      if (entry.state !== 'progress' || !match(entry)) continue;
      entry.quiet = true;
      cancelAgentDownload(entry);
    }
  }
  /** Map active IDs to entries from start until done or refuse. */
  const running = new Map<string, AgentDownload>();
  /** Request keys marked for removal once all active downloads reach done. */
  const retiredLists = new Set<string>();
  function dropRetiredLists(): void {
    for (const key of [...retiredLists]) {
      const list = agentDls.get(key);
      if (!list) { retiredLists.delete(key); continue; }
      if (list.some(entry => entry.state === 'progress')) continue;
      agentDls.delete(key);
      retiredLists.delete(key);
    }
  }
  /** Discard request lists after active cancellations reach done. */
  function retireLists(match: (key: string) => boolean): void {
    for (const key of agentDls.keys()) if (match(key)) retiredLists.add(key);
    dropRetiredLists();
  }

  /** Save under app data browser-downloads/<conversation>/<request>/ within limits. Never open automatically. */
  function startAgentDownload(tab: AgentDownloadTab, item: Electron.DownloadItem, rawName: string, live: AgentDownloadLive): void {
    // Redact saved names before truncation to avoid partial keys in event and list paths.
    const redactName = (text: string): string => redactAgentText(redactSecretText(tab, text));
    const base = safeDownloadName(redactName(rawName));
    const key = requestKeyOf(live);
    const list = agentDls.get(key) ?? [];
    agentDls.set(key, list);
    const id = randomUUID();
    const total = (): number | undefined => item.getTotalBytes() > 0 ? item.getTotalBytes() : undefined;
    const entry: AgentDownload = { id, sessionId: live.sessionId, turnId: live.turnId, attemptId: live.attemptId, tabId: tab.info.id, projectKey: tab.info.projectKey, name: base, shown: shownDownloadName(rawName, redactName), path: '', state: 'progress', received: 0, total: total(), at: Date.now(), item };
    list.push(entry);
    running.set(id, entry);
    const show = (): void => {
      if (tab.closed) return;
      tab.info.download = { id, name: entry.name, received: entry.received, ...(entry.total ? { total: entry.total } : {}), state: entry.state,
        ...(entry.state === 'done' ? { path: entry.path } : {}), agent: true };
      changed(tab);
    };
    const refuse = (state: 'limit' | 'failed', why: string): void => {
      try { item.cancel(); } catch { /* Already finished. */ }
      entry.state = state;
      entry.item = undefined;
      show();
      notice(tab, `${why} · ${base}`);
      running.delete(id);
      if (!entry.quiet) finished(entry);
    };
    // Preflight limits per request are 20 files and 200MB total, with 100MB per file when known.
    const others = list.filter(other => other !== entry);
    const known = total();
    if (others.filter(other => other.state === 'progress' || other.state === 'done').length >= DL_REQUEST_FILES) { refuse('limit', t('desktopBrowser.download.fileCount', { max: DL_REQUEST_FILES })); return; }
    if (known !== undefined && (known > DL_FILE_MAX || requestBytes(others) + known > DL_REQUEST_MAX)) { refuse('limit', t('desktopBrowser.download.sizeLimit')); return; }
    let target = '';
    try { target = reserveFile(join(dataDirectory, DL_DIRECTORY, segmentOf(live.sessionId), segmentOf(live.turnId)), base); } catch (error) {
      log(`에이전트 내려받기 자리를 잡지 못했어 · ${(error as Error)?.message ?? error}`);
      refuse('failed', t('desktopBrowser.download.reserveFailed'));
      return;
    }
    entry.path = target;
    entry.name = basename(target);
    item.setSavePath(target);
    const mine = { id, item, path: target };
    tab.dls.add(mine);
    // Report starts in the action result if this attempt was active on this tab.
    if (tab.run && tab.guard?.key === attemptKeyOf(live)) {
      tab.run.started.push(entry.shown);
      tab.run.startedIds.push(id);
    } else events.note(entry.sessionId, { kind: 'download', projectKey: entry.projectKey, name: entry.shown, state: 'started', bytes: 0 });
    show();
    const overLimit = (): boolean => entry.received > DL_FILE_MAX || requestBytes(list) > DL_REQUEST_MAX;
    let last = 0;
    item.on('updated', () => {
      entry.received = item.getReceivedBytes();
      entry.total = total();
      // Check limits on every updated event independently of UI refresh.
      if (overLimit()) { cancelAgentDownload(entry, true); return; }
      const now = Date.now();
      if (now - last < DOWNLOAD_MS) return;
      last = now;
      show();
    });
    item.once('done', (_event, state) => {
      entry.received = item.getReceivedBytes();
      entry.total = total();
      let finalState: AgentDownload['state'] = state === 'completed' ? 'done' : state === 'cancelled' ? 'cancelled' : 'failed';
      if (finalState === 'done' && overLimit()) { entry.limitHit = true; }
      if (entry.limitHit && finalState !== 'failed') finalState = 'limit';
      // Cancellation triggers done, partial file removal and list refresh.
      if (finalState !== 'done') { try { unlinkSync(target); } catch { /* Already absent. */ } }
      tab.dls.delete(mine);
      suspender.request();
      entry.state = finalState;
      entry.item = undefined;
      if (finalState !== 'done') entry.path = '';
      if (tab.info.download?.id === id) show();
      running.delete(id);
      if (!entry.quiet) finished(entry);
      dropRetiredLists();
    });
  }

  function anyRunning(ids: string[]): boolean {
    return ids.some(id => running.get(id)?.state === 'progress');
  }

  const downloadState = (state: AgentDownload['state'], language: BrowserCall['language']): string => engineText(
    { progress: RT.dlProgress, done: RT.dlDone, failed: RT.dlFailed, cancelled: RT.dlCancelled, limit: RT.dlLimit }[state], language);
  /** List agent downloads for this sessionId+turnId without a tab. Wait up to wait seconds for active downloads. */
  async function downloadsForAgent(call: BrowserCall, ctx: AgentDownloadContext, wait: number): Promise<BrowserResult> {
    const key = requestKeyOf(call);
    const deadline = Date.now() + wait * 1000;
    const visible = (): AgentDownload[] => agentDls.get(key) ?? [];
    while (wait > 0 && visible().some(entry => entry.state === 'progress') && Date.now() < deadline) await ctx.sleep(Math.min(200, Math.max(0, deadline - Date.now())));
    const list = visible();
    if (!list.length) return { ...result(call, 'done', engineText(RT.dlNone, ctx.language)), noDownloads: true };
    const lines = list.map(entry => {
      const size = entry.total && entry.state === 'progress' ? `${formatBytes(entry.received)}/${formatBytes(entry.total)}` : formatBytes(entry.received);
      return `${entry.shown} · ${downloadState(entry.state, ctx.language)} · ${size}${entry.state === 'done' && entry.path ? ` · ${entry.path}` : ''}`;
    });
    if (list.some(entry => entry.state === 'progress')) lines.push(engineText(RT.dlStillRunning, ctx.language));
    return result(call, 'done', lines.join('\n'));
  }

  return { startAgentDownload, cancelAgentDownloads, retireLists, anyRunning, downloadsForAgent };
}
