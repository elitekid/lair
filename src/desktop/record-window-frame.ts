import { BrowserWindow, screen, type Rectangle } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { processes } from '../backend/process-native';
import type { CaptureNative } from '../backend/process-native-capture';

// Overlay a matching transparent window with a 3px inset red border to identify the recorded window.
// Track Lair windows via BrowserWindow events and external changes via one OS-specific child (macOS JXA, Windows PowerShell, X11 xwininfo+xev).
// On X11 refresh xwininfo only on xev structure events to avoid 0.25-second polling. Without xev use the initial fixed position.
// Hide the border for unknown positions without affecting the bar or recording. One close call cleans up the window, process and listeners.

const FRAME_PAGE = '<!doctype html><meta charset="utf-8"><style>html{box-sizing:border-box;height:100%;border:3px solid #ff3b30;background:transparent;overflow:hidden}body{margin:0;background:transparent}</style>';
const POLL_SECONDS = 0.25;
const native = (): CaptureNative => processes() as unknown as CaptureNative;

// Each macOS and Windows watcher line is one window state, in DIP on macOS and physical pixels on Windows.
// Wait with NSThread because the standard additions delay command fails in osascript with -1708.
const MAC_SCRIPT = `ObjC.import('CoreGraphics');
ObjC.import('Foundation');
function run(argv) {
  var id = parseInt(argv[0], 10);
  var out = $.NSFileHandle.fileHandleWithStandardOutput;
  function write(line) {
    out.writeData($.NSString.stringWithString(line + '\\n').dataUsingEncoding($.NSUTF8StringEncoding));
  }
  var last = '';
  while (true) {
    var list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionIncludingWindow, id)));
    var info = null;
    if (list) {
      for (var i = 0; i < list.length; i++) {
        if (list[i].kCGWindowNumber === id) { info = list[i]; break; }
      }
    }
    if (!info) { write('gone'); return; }
    var b = info.kCGWindowBounds;
    var line = JSON.stringify({ x: b.X, y: b.Y, w: b.Width, h: b.Height, on: info.kCGWindowIsOnscreen === true || info.kCGWindowIsOnscreen === 1 });
    if (line !== last) { last = line; write(line); }
    $.NSThread.sleepForTimeInterval(${POLL_SECONDS});
  }
}`;

function windowsScript(hwnd: string): string {
  return `$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential)] public struct LairRect { public int L; public int T; public int R; public int B; }
public static class LairWin {
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out LairRect r);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out LairRect r, int s);
}
'@
$h = [IntPtr]::new([long]${hwnd})
$last = ''
while ($true) {
  if (-not [LairWin]::IsWindow($h)) { [Console]::Out.WriteLine('gone'); [Console]::Out.Flush(); break }
  $r = New-Object LairRect
  if ([LairWin]::DwmGetWindowAttribute($h, 9, [ref]$r, 16) -ne 0) { [void][LairWin]::GetWindowRect($h, [ref]$r) }
  $on = ([LairWin]::IsWindowVisible($h)) -and (-not [LairWin]::IsIconic($h))
  $line = '{{"x":{0},"y":{1},"w":{2},"h":{3},"on":{4}}}' -f $r.L, $r.T, ($r.R - $r.L), ($r.B - $r.T), $(if ($on) { 'true' } else { 'false' })
  if ($line -ne $last) { $last = $line; [Console]::Out.WriteLine($line); [Console]::Out.Flush() }
  Start-Sleep -Milliseconds ${Math.round(POLL_SECONDS * 1000)}
}`;
}

// On X11 read xwininfo once and refresh on xev move, resize, show or hide events. Stop when the window disappears.
const X11_EVENTS = `xwininfo -id "$1" || exit 0; xev -id "$1" -event structure | while read -r l; do case "$l" in ConfigureNotify*|MapNotify*|UnmapNotify*) xwininfo -id "$1" || exit 0;; DestroyNotify*) exit 0;; esac; done`;

const sameRect = (a: Rectangle | null, b: Rectangle | null): boolean =>
  !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** Show a click-through red border and return a close function. Window-only recording excludes the separate overlay. */
export function openWindowFrame(sourceId: string, log: (m: string) => void): () => void {
  const cleanups: Array<() => void> = [];
  let closed = false;
  let frame: BrowserWindow | null = null;
  let ready = false;
  let want: Rectangle | null = null;
  let applied: Rectangle | null = null;

  const alive = (): BrowserWindow | null => (frame && !frame.isDestroyed() ? frame : null);

  /** Create the border window only after the first valid position arrives. */
  const create = (rect: Rectangle): void => {
    try {
      const made = new BrowserWindow({
        show: false, frame: false, transparent: true, hasShadow: false, resizable: false, movable: false, minimizable: false, maximizable: false,
        fullscreenable: false, focusable: false, skipTaskbar: true, alwaysOnTop: true, roundedCorners: false,
        x: rect.x, y: rect.y, width: rect.width, height: rect.height,
        ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
        webPreferences: { sandbox: true, contextIsolation: true, javascript: false, spellcheck: false },
      });
      frame = made;
      applied = rect;
      made.setIgnoreMouseEvents(true);
      made.setAlwaysOnTop(true, 'screen-saver');
      // Changing process type can permanently hide the Dock icon. Use a panel above full-screen windows.
      if (process.platform === 'darwin') made.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      // On macOS capture exclusion hides the border from screen sharing and remote views while window recording already excludes it. Keep exclusion on Windows for screen cropping.
      if (process.platform === 'win32') made.setContentProtection(true);
      void made.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(FRAME_PAGE)}`).then(
        () => {
          if (closed || made.isDestroyed()) return;
          ready = true;
          if (want) { move(want); made.showInactive(); }
        },
        error => log(`record window frame failed to load · ${(error as Error)?.message ?? error}`),
      );
    } catch (error) {
      log(`record window frame failed · ${(error as Error)?.message ?? error}`);
    }
  };

  const move = (rect: Rectangle): void => {
    const win = alive();
    if (!win || sameRect(applied, rect)) return;
    applied = rect;
    win.setBounds(rect);
  };

  /** Apply window bounds in DIP. Hide for null, offscreen or empty bounds. */
  const update = (rect: Rectangle | null): void => {
    if (closed) return;
    const shown = rect && native().capFrameRect([rect.x, rect.y, rect.width, rect.height],
      screen.getAllDisplays().flatMap(({ bounds: b }) => [b.x, b.y, b.width, b.height]));
    if (!shown || !shown.length) {
      want = null;
      const win = alive();
      if (win && win.isVisible()) win.hide();
      return;
    }
    const next = { x: shown[0]!, y: shown[1]!, width: shown[2]!, height: shown[3]! };
    if (sameRect(want, next)) return;
    want = next;
    if (!frame) { create(next); return; }
    const win = alive();
    if (!win || !ready) return;
    move(next);
    if (!win.isVisible()) win.showInactive();
  };

  /** Hide and stop updating after child error or exit. */
  const giveUp = (): void => { update(null); };

  const watchLair = (target: BrowserWindow): void => {
    const read = (): void => {
      if (target.isDestroyed()) { update(null); return; }
      update(target.isMinimized() || !target.isVisible() ? null : target.getBounds());
    };
    const events = ['move', 'resize', 'minimize', 'restore', 'hide', 'show', 'closed'] as const;
    for (const name of events) target.on(name as 'move', read);
    cleanups.push(() => {
      if (target.isDestroyed()) return;
      for (const name of events) target.removeListener(name as 'move', read);
    });
    read();
  };

  /** Read line-by-line window state from one child. Hide without respawning on error or exit. */
  const watchChild = (command: string, args: string[], onLine: (line: string) => void, holdOnCleanExit = false): void => {
    let child: ChildProcess;
    try {
      // Start and stop the Linux sh and xev pipeline as a process group. Killing sh alone leaves xev until the next event.
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true, detached: process.platform === 'linux' });
    } catch (error) {
      log(`record window watcher failed to start · ${(error as Error)?.message ?? error}`);
      return;
    }
    let buffer = '';
    let errText = '';
    const onData = (chunk: Buffer): void => {
      if (closed) return;
      buffer += chunk.toString('utf8');
      if (buffer.length > 65_536) buffer = buffer.slice(-8192);
      let at = buffer.indexOf('\n');
      while (at >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (line) { try { onLine(line); } catch (error) { log(`record window watcher line failed · ${(error as Error)?.message ?? error}`); } }
        at = buffer.indexOf('\n');
      }
    };
    const onErr = (chunk: Buffer): void => { if (errText.length < 400) errText += chunk.toString('utf8'); };
    const onError = (error: Error): void => { log(`record window watcher error · ${error.message}`); giveUp(); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (closed) return;
      // Preserve the last border position after successful one-shot process exit.
      if (holdOnCleanExit && code === 0) return;
      log(`record window watcher ended · code ${code ?? 'null'} signal ${signal ?? 'none'}${errText ? ` · ${errText.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')}` : ''}`);
      giveUp();
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onErr);
    child.on('error', onError);
    child.on('exit', onExit);
    cleanups.push(() => {
      child.stdout?.removeListener('data', onData);
      child.stderr?.removeListener('data', onErr);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
      child.stderr?.on('data', () => undefined);
      child.on('error', () => undefined);
      try { if (process.platform === 'linux' && child.pid) process.kill(-child.pid); else child.kill(); } catch { /* Already finished. */ }
    });
  };

  /** Apply one JSON line or gone. toDip converts received bounds to DIP. */
  const handleLine = (toDip: (rect: Rectangle) => Rectangle) => (line: string): void => {
    const state = native().capWatcherLine(line);
    if (state.code === 0) { giveUp(); return; }
    if (state.code === 3) {
      // Parsed again only so the log says why the line was refused.
      void (JSON.parse(line) as { x?: unknown }).x;
      throw new Error('unreadable window state line');
    }
    if (state.code === 1) { update(null); return; }
    update(toDip({ x: state.x, y: state.y, width: state.w, height: state.h }));
  };

  /** Digits of a window source ID, empty when it is not one. */
  const idPart = native().capWindowId(sourceId);
  const lair = BrowserWindow.getAllWindows().find(w => {
    try { return !w.isDestroyed() && w.getMediaSourceId() === sourceId; } catch { return false; }
  });

  if (lair) {
    watchLair(lair);
  } else if (!idPart) {
    log('record window frame skipped · unknown window id');
  } else if (process.platform === 'darwin') {
    watchChild('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_SCRIPT, idPart], handleLine(rect => rect));
  } else if (process.platform === 'win32') {
    // Pass UTF-16LE base64 to avoid quoting problems.
    const encoded = Buffer.from(windowsScript(idPart), 'utf16le').toString('base64');
    watchChild('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], handleLine(rect => screen.screenToDipRect(null, rect)));
  } else if (process.platform === 'linux' && !process.env.WAYLAND_DISPLAY && process.env.DISPLAY) {
    // Skip launch if closed during asynchronous PATH lookup.
    void native().capPathTools(process.env.PATH ?? '').then(({ info: found, events: hasXev }) => {
      if (closed) return;
      if (!found) { log('record window frame skipped · xwininfo not found'); return; }
      // x, y, width and height collected across xwininfo lines.
      const fields = new Float64Array(4).fill(NaN);
      // Convert X11 pixels to DIP using the primary display scale because Electron uses one scale on Linux. screenToDipRect is Windows-only.
      const toDip = (rect: Float64Array): Rectangle => {
        const out = native().capPixelsToDip(rect, screen.getPrimaryDisplay().scaleFactor || 1);
        return { x: out[0]!, y: out[1]!, width: out[2]!, height: out[3]! };
      };
      // Without xev read once and keep a fixed border. The parser ignores xev output lines.
      const args = hasXev ? ['sh', ['-c', X11_EVENTS, 'sh', idPart]] as const : ['xwininfo', ['-id', idPart]] as const;
      if (!hasXev) log('record window frame · xev not found, border stays at first position');
      watchChild(args[0], [...args[1]], line => {
        // Map State is the last relevant line in each xwininfo result.
        const state = native().capXwinLine(line, fields);
        if (state === 1) update(null);
        else if (state === 2) update(toDip(fields));
      }, !hasXev);
    }).catch(error => log(`record window frame failed · ${(error as Error)?.message ?? error}`));
  } else {
    log('record window frame skipped · unsupported session');
  }

  return () => {
    if (closed) return;
    closed = true;
    for (const undo of cleanups.splice(0)) {
      try { undo(); } catch (error) { log(`record window frame cleanup failed · ${(error as Error)?.message ?? error}`); }
    }
    try { const win = alive(); if (win) win.destroy(); } catch (error) { log(`record window frame cleanup failed · ${(error as Error)?.message ?? error}`); }
    frame = null;
  };
}
