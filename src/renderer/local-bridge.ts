// Local-only bridge for UI commands and multi-folder selection outside contracts.ts LairBridge. Absent from remote windows and web workspaces.
// Mirror AppCommandBridge from src/desktop/preload.ts to avoid renderer imports from desktop.
import type { ScreenCommandCall, ScreenCommandResult } from '../shared/app-action-wire.js';

export interface AppCommandBridge {
  onAppCommand(listener: (call: ScreenCommandCall) => void): () => void;
  /** Local-only callId of a command nearing its response deadline. */
  onAppCommandHurry(listener: (callId: string) => void): () => void;
  replyAppCommand(callId: string, result: ScreenCommandResult): Promise<void>;
  editSessions(items: import('../shared/change-stamp').SessionEdit<import('../shared/contracts').AppRequest>[]): Promise<import('../shared/change-stamp').SessionEditResult>;
  chooseFolders(purpose: 'project'): Promise<string[]>;
}

/** Extract only this bridge from window.lair. Missing remote or web methods resolve to undefined as on an empty object. */
export function localBridge(): Partial<AppCommandBridge> {
  return (window.lair ?? {}) as unknown as Partial<AppCommandBridge>;
}

/** Check for UI command reception and replies in local windows, web workspaces and connected remote windows. */
export function hasScreenCommandBridge(): boolean {
  const bridge = localBridge();
  return typeof bridge.onAppCommand === 'function' && typeof bridge.replyAppCommand === 'function';
}

/** Local windows have command support outside remote mode. Show pane resize undo only here because history lives in this window's memory. */
export function isLocalWindow(): boolean {
  const bridge = localBridge();
  return typeof bridge.onAppCommand === 'function' && typeof bridge.replyAppCommand === 'function'
    && (window.lair as unknown as { remote?: { mode?: string } } | undefined)?.remote?.mode !== 'remote';
}

/** Whether this window supports the multi-folder picker. */
export function canChooseFolders(): boolean {
  return typeof localBridge().chooseFolders === 'function' && isLocalWindow();
}
