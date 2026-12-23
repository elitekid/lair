// Renderer terminal bridge types (window.lair.terminal).
import type { TerminalColors, TerminalInfo, TerminalShell, TerminalStatus } from './terminal-protocol';

export interface TerminalScreen { seq: number; cols: number; rows: number; data: string; title: string; label: string; ended?: { code: number; signal: number } }

export interface TerminalBridge {
  shells(): Promise<{ shells: TerminalShell[]; defaultId: string }>;
  /**
   * Open with a renderer-assigned ID, then attach for a snapshot and output. Supply sessionId to launch the engine terminal
   * session's CLI or return its existing terminal ID if already running.
   * resumed indicates a continued CLI session. Default dimensions are 80×24.
   */
  create(id: string, request: { shellId: string; cwd: string; cols?: number; rows?: number } | { sessionId: string; cols?: number; rows?: number }):
    Promise<{ id: string; pid: number; shell: TerminalShell; resumed?: boolean }>;
  /** Shell-specific command for renderer input. Use the adjacent .cmd when Windows PowerShell policy blocks .ps1. */
  command(shellId: string, command: string): Promise<string>;
  /** Attach for onScreen then onData, or onGone for a missing terminal. Reattach on window reload. */
  attach(id: string, visible: boolean): void;
  detach(id: string): void;
  /** Pane visibility for size ownership and resting engine CLIs. */
  visible(id: string, visible: boolean): void;
  write(id: string, data: string): void;
  /** Pane dimensions. The size owner resizes the shell and receives onSize. */
  resize(id: string, cols: number, rows: number): void;
  /** Output characters processed by this view. The helper uses this to disconnect and resynchronize its stream. */
  ack(id: string, count: number): void;
  /** Terminal colors for this view. The screen model answers program queries using the size owner's colors. */
  colors(colors: TerminalColors): void;
  /** App window visibility. The helper pauses the shell when a visible host window lags so it receives all output. */
  shown(shown: boolean): void;
  kill(id: string): Promise<void>;
  status(): Promise<TerminalStatus[]>;
  /** Terminals retained by the bridge including exited terminals and those viewed by other windows or devices. */
  list(): Promise<TerminalInfo[]>;
  onScreen(listener: (id: string, screen: TerminalScreen) => void): () => void;
  onData(listener: (id: string, data: string) => void): () => void;
  onSize(listener: (id: string, cols: number, rows: number) => void): () => void;
  /** rested means an unseen engine CLI waiting for input was suspended. Resume when visible. */
  onExit(listener: (id: string, code: number, signal: number, rested: boolean) => void): () => void;
  onGone(listener: (id: string) => void): () => void;
  /** Remote window input rejected by the host for a view-only device. */
  onRefused(listener: (id: string, message: string) => void): () => void;
  /** Helper exited and all open terminals disappeared. */
  onReset(listener: () => void): () => void;
  /** Disk path of a dropped file. */
  filePaths(files: File[]): string[];
  /** Remote window upload of a local file as a host terminal copy. Return the host path or null on user cancellation. */
  copyToHost(paths: string[]): Promise<string[] | null>;
  openLink(url: string): Promise<void>;
}
