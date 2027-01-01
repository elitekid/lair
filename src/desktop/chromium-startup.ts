// Configure Chromium once before app readiness.
import { app } from 'electron';
import { join } from 'node:path';
import { DESKTOP_FILE } from './capture-overlay';

export function applyChromiumStartup(): void {
  // Cap each preview browser partition's HTTP cache at 256 MB to prevent growth to 1 GB.
  app.commandLine.appendSwitch('disk-cache-size', String(256 * 1024 * 1024));
  // On Windows, Chromium lowers renderers without visible surfaces to Idle priority. Normal-priority work such as builds can starve them,
  // causing initial load timeouts for hidden new tabs and capture pickers. Keep renderers at foreground priority.
  // This also disables background memory cleanup. backgroundThrottling: false cannot protect tabs that have never been visible.
  if (process.platform === 'win32') app.commandLine.appendSwitch('disable-renderer-backgrounding');
  // Suspected cause of the whole window flashing black while a video plays on some Windows computers: the video hardware overlay
  // (Chromium issue 40281472). Compose video with the page instead. Not confirmed on an affected computer.
  if (process.platform === 'win32') app.commandLine.appendSwitch('disable_direct_composition_video_overlays');
  // Before app readiness set the reverse-domain ID matching the installed .desktop filename for GNOME's Wayland global shortcut portal.
  if (process.platform === 'linux') app.setDesktopName(DESKTOP_FILE);
  // Without this switch Chromium lists no system voices on Linux even with speech-dispatcher installed.
  if (process.platform === 'linux') {
    app.commandLine.appendSwitch('enable-speech-dispatcher');
    releaseDeadSpeechConnections();
  }
}

/** A dead speech-dispatcher otherwise keeps one CPU core busy and can block the quit (native/computer-linux speech.rs). */
function releaseDeadSpeechConnections(): void {
  const file = join(__dirname, '../documents/native', `computer-linux-${process.platform}-${process.arch}.node`);
  const native = require(file) as { releaseDeadSpeechSockets(): void };
  const timer = setInterval(native.releaseDeadSpeechSockets, 2000);
  // A daemon that died since the last tick must not block this quit. app.exit emits quit without before-quit.
  app.once('quit', () => {
    clearInterval(timer);
    native.releaseDeadSpeechSockets();
  });
}
