import { app, BaseWindow } from 'electron';
import { createHash } from 'node:crypto';
import { statSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { TASK_FRAME_VIEW_HEIGHT, TASK_FRAME_VIEW_MAX, TASK_FRAME_VIEW_WIDTH, type TaskFrameError } from '../../shared/automation-frame';
import { newView } from './new-view';
import { STAGE_OPACITY } from './stage';
import { TASK_TAB_EVENTS_MAX, type TaskOpCall, type TaskTabEvent } from '../../shared/automation-ops';
import type { CaptureTab } from './capture';
import { reserveFile, segmentOf } from './download-file';
import { taskContents } from './task-contents';

/** Reuse preview-browser.ts partition calculation to share cookie scope with user tabs. */
export function previewPartitionOf(projectKey: string, mode: string, hostId?: string): string {
  const subject = mode === 'shared' ? '\u0000shared' : projectKey;
  return `persist:lair-preview-${createHash('sha256').update(hostId ? `${hostId}\n${subject}` : subject).digest('hex').slice(0, 16)}`;
}
export class TaskFrameFailure extends Error {
  constructor(readonly code: TaskFrameError) { super(code); }
}
export interface TaskLease extends CaptureTab {
  key: string;
  host: BaseWindow;
  ready: Promise<void>;
  humanWindow?: BaseWindow;
  /** Task workspace. Only conversations in this folder can use browser_list, read and screenshot on this tab (task-tab-view.ts). */
  folder: string;
  /** Queue tab events for the next operation result. task-ops.ts drains them. */
  events: TaskTabEvent[];
  /** release calls this to detach the shared session download listener. */
  unwatch?: () => void;
}

function noteEvent(lease: TaskLease, event: TaskTabEvent): void {
  lease.events.push(event);
  if (lease.events.length > TASK_TAB_EVENTS_MAX) lease.events.splice(0, lease.events.length - TASK_TAB_EVENTS_MAX);
}

/**
 * Save only downloads started by this task tab on the shared user session. Task tabs have no session runtime owner.
 * The runtime recognizes taskContents and allows downloads. Set the destination synchronously in will-download to suppress the OS dialog.
 * Keep done outside acquire to avoid retaining the lease and window. Disposal clears the event sink but still allows partial file cleanup.
 */
function watchTaskDownloads(wc: Electron.WebContents, taskFolder: string, lease: TaskLease): () => void {
  const sink: { lease?: TaskLease } = { lease };
  const note = (event: TaskTabEvent): void => { if (sink.lease) noteEvent(sink.lease, event); };
  const onDownload = (_event: Electron.Event, item: Electron.DownloadItem, from: Electron.WebContents): void => {
    if (from !== wc) return;
    let target: string;
    try { target = reserveFile(join(app.getPath('userData'), 'browser-downloads', 'tasks', taskFolder), item.getFilename()); } catch {
      item.cancel();
      note({ kind: 'download', name: item.getFilename().slice(0, 500).replace(/[\uD800-\uDBFF]$/, ''), state: 'failed', reason: 'reserve-failed' });
      return;
    }
    item.setSavePath(target);
    const name = basename(target);
    note({ kind: 'download', name, state: 'started', path: target });
    // On disconnect Chromium waits in interrupted without done. No one can resume task downloads, so end immediately and report failure.
    let interrupted = false;
    const onUpdated = (_updated: Electron.Event, state: 'progressing' | 'interrupted'): void => {
      if (state !== 'interrupted' || interrupted) return;
      interrupted = true;
      item.cancel();
    };
    item.on('updated', onUpdated);
    item.once('done', (_done, state) => {
      item.off('updated', onUpdated);
      if (state === 'completed') {
        note({ kind: 'download', name, state: 'done', path: target, bytes: item.getReceivedBytes() });
        return;
      }
      // Remove empty reservation files as for user downloads.
      try { if (statSync(target).size === 0) unlinkSync(target); } catch { /* Already gone. */ }
      note({ kind: 'download', name, state: 'failed', reason: interrupted ? 'interrupted' : state });
    });
  };
  taskContents.add(wc);
  const ses = wc.session;
  ses.on('will-download', onDownload);
  return () => {
    ses.off('will-download', onDownload);
    taskContents.delete(wc);
    delete sink.lease;
  };
}

export function createTaskLeases() {
  const leases = new Map<string, TaskLease>();
  function release(scheduleId?: string): void {
    for (const [id, lease] of leases) {
      if (scheduleId !== undefined && id !== scheduleId) continue;
      leases.delete(id);
      lease.closed = true;
      lease.unwatch?.();
      lease.humanWindow?.destroy();
      const wc = lease.view.webContents;
      if (!wc.isDestroyed()) {
        try { if (wc.debugger.isAttached()) wc.debugger.detach(); } catch { /* Already detached during shutdown. */ }
        try { wc.close({ waitForBeforeUnload: false }); } catch { /* Renderer exited first. */ }
      }
      if (!lease.host.isDestroyed()) lease.host.destroy();
    }
  }
  function share(lease: TaskLease, title: string, closed: () => void): boolean {
    check(lease);
    if (lease.humanWindow) {
      if (lease.humanWindow.isMinimized()) lease.humanWindow.restore();
      lease.humanWindow.show();
      return lease.humanWindow.isVisible();
    }
    const window = new BaseWindow({ show: false, title, width: TASK_FRAME_VIEW_WIDTH, height: TASK_FRAME_VIEW_HEIGHT, useContentSize: true });
    lease.humanWindow = window;
    // Remove the default app menu bar from new handoff windows on Windows and Linux.
    if (process.platform !== 'darwin') window.removeMenu();
    // Use contentView for visible bounds as in main-window.ts fitView. Linux window managers can shrink the window independently of getContentSize.
    const fit = (): void => {
      if (window.isDestroyed()) return;
      const { width, height } = window.contentView.getBounds();
      lease.view.setBounds({ x: 0, y: 0, width, height });
    };
    window.on('resize', fit);
    // Handle content changes without window resize events. The listener shares contentView's lifetime.
    window.contentView.on('bounds-changed', fit);
    window.on('close', () => { if (!lease.closed) closed(); });
    window.once('closed', () => {
      delete lease.humanWindow;
      if (lease.closed) return;
      lease.host.contentView.addChildView(lease.view);
      lease.view.setBounds({ x: 0, y: 0, width: TASK_FRAME_VIEW_WIDTH, height: TASK_FRAME_VIEW_HEIGHT });
    });
    let shown = false;
    try {
      lease.host.contentView.removeChildView(lease.view);
      window.contentView.addChildView(lease.view);
      fit();
      window.show();
      lease.view.webContents.focus();
      shown = window.isVisible();
    } finally {
      if (!shown && !window.isDestroyed()) window.destroy();
    }
    return shown;
  }
  function check(lease: TaskLease): void {
    if (lease.closed || lease.view.webContents.isDestroyed()) throw new TaskFrameFailure('closing');
  }
  async function acquire(call: Pick<TaskOpCall, 'scheduleId' | 'url' | 'profile' | 'folder' | 'deadline'>, mode: string): Promise<TaskLease> {
    if (Date.now() >= call.deadline) throw new TaskFrameFailure('timeout');
    let target: URL;
    try { target = new URL(call.url); } catch { throw new TaskFrameFailure('load-failed'); }
    if (!['http:', 'https:'].includes(target.protocol)) throw new TaskFrameFailure('load-failed');
    const partition = previewPartitionOf(call.profile || call.folder, mode);
    const key = JSON.stringify([call.url, partition]);
    let lease = leases.get(call.scheduleId);
    if (lease && lease.key !== key) { release(call.scheduleId); lease = undefined; }
    // Profile and shared storage keys survive folder changes. Refresh the folder for task-tab-view.ts access checks.
    if (lease) lease.folder = call.folder;
    if (!lease) {
      if (leases.size >= TASK_FRAME_VIEW_MAX) throw new TaskFrameFailure('limit');
      // Use an inactive transparent window as in stage.ts to keep compositing and rAF active.
      if ((process.platform === 'darwin' && app.isHidden()) || (process.platform === 'linux' && (process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland'))) throw new TaskFrameFailure('capture-failed');
      const host = new BaseWindow({ show: false, frame: false, focusable: false, skipTaskbar: true, hasShadow: false,
        x: -32000, y: -32000, width: TASK_FRAME_VIEW_WIDTH, height: TASK_FRAME_VIEW_HEIGHT, useContentSize: true });
      try {
        const view = newView(partition);
        lease = { key, host, view, folder: call.folder, ready: Promise.resolve(), closed: false, capturing: 0,
          parked: true, shown: false, emulated: false, emuSize: null, events: [] };
        leases.set(call.scheduleId, lease);
        host.contentView.addChildView(view);
        view.setBounds({ x: 0, y: 0, width: TASK_FRAME_VIEW_WIDTH, height: TASK_FRAME_VIEW_HEIGHT });
        host.setOpacity(STAGE_OPACITY);
        host.setIgnoreMouseEvents(true);
        host.showInactive();
        const wc = view.webContents;
        const owned = lease;
        // Keep blocking new windows and report blocked URLs in the next operation result.
        wc.setWindowOpenHandler(({ url }) => { noteEvent(owned, { kind: 'popup', url: url.slice(0, 2000) }); return { action: 'deny' }; });
        wc.on('render-process-gone', (_event, details) => noteEvent(owned, { kind: 'crashed', reason: details.reason }));
        lease.unwatch = watchTaskDownloads(wc, segmentOf(call.scheduleId).replace(/^\.+$/, '_'), owned);
        wc.debugger.attach('1.3');
        const current = lease;
        lease.ready = (async () => {
          await wc.loadURL(call.url);
          await wc.debugger.sendCommand('Page.enable');
          check(current);
        })();
      } catch (error) {
        release(call.scheduleId);
        if (!host.isDestroyed()) host.destroy();
        throw error;
      }
    }
    try { await lease.ready; } catch (error) {
      if (leases.get(call.scheduleId) === lease) release(call.scheduleId);
      throw error instanceof TaskFrameFailure ? error : new TaskFrameFailure('load-failed');
    }
    check(lease);
    return lease;
  }
  return { acquire, release, check, share, all: (): ReadonlyMap<string, TaskLease> => leases, hide: (scheduleId: string) => leases.get(scheduleId)?.humanWindow?.destroy() };
}
