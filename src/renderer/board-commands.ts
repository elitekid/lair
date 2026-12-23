// Dependency-free capture board command registry. Importing board-panel.ts from command-handlers.ts would create a cycle,
// so wireBoardPanel registers the runner on setup and removes it on teardown.
export type BoardCommand = 'capture-area' | 'capture-window' | 'capture-display' | 'record-area' | 'record-window' | 'record-display' | 'new' | 'add-text'
  | 'lair-area' | 'lair-screen' | 'record-web' | 'browser' | 'browser-area';

let runner: ((command: BoardCommand) => Promise<void>) | null = null;

let recording: (() => boolean) | undefined;
export const boardRecordingActive = () => recording?.() ?? false;

export function setBoardCommandRunner(run: ((command: BoardCommand) => Promise<void>) | null, active?: () => boolean): void {
  runner = run;
  recording = active;
}

export function runBoardCommand(command: BoardCommand): void {
  if (runner) void runner(command);
}

/** command-handlers.ts registers the settings view check to avoid a circular import of settings-view.ts from the panel. */
let settingsGate: { open(): boolean; leave(run: () => void): void } | null = null;

export function setBoardSettingsGate(gate: { open(): boolean; leave(run: () => void): void }): void {
  settingsGate = gate;
}

export function boardSettingsOpen(): boolean { return settingsGate?.open() ?? false; }

/** If settings are open, call only after the leave check passes. Otherwise call immediately. */
export function runAfterLeavingSettings(run: () => void): void {
  if (settingsGate?.open()) settingsGate.leave(run); else run();
}
