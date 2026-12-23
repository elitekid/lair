// Manage terminal pane lifetimes. Report visibility, close panes for deleted conversations and resume suspended engines when visible.
// The main process suspends hidden CLIs waiting for input for ten minutes and limits live engine CLIs to four.
// The helper tracks visibility and the runtime tracks input waits. The view model monitors Codex centrally, so this view sends no status signals.
import { allPanes, app, checkMissingTerminal, paneVisible, peekPane, sessionPanes } from './state.js';
import { restartTerminal, setTerminalVisible } from './terminal.js';

/** Delay before retrying a resume blocked by capacity. */
const RETRY_MS = 15_000;

/**
 * On each render report visibility, close deleted conversations' panes and resume visible suspended engines. Leave them suspended for retry if full.
 */
export function syncEngineTerminals() {
  const snapshot = app.snapshot;
  for (const pane of peekPane?.terminal ? sessionPanes() : allPanes()) {
    const terminal = pane.terminal;
    if (!terminal) continue;
    const visible = paneVisible(pane);
    setTerminalVisible(terminal, visible);
    if (!terminal.sessionId || !snapshot) continue;
    if (!snapshot.sessions.some(item => item.id === terminal.sessionId)) {
      checkMissingTerminal(pane);
      continue;
    }
    if (visible && terminal.resting && terminal.term && terminal.status !== 'starting'
      && (!terminal.restBlocked || Date.now() - (terminal.restBlockedAt ?? 0) >= RETRY_MS)) restartTerminal(terminal);
  }
}

export function wireEngineTerminals() {
  // Retry panes suspended for lack of capacity even without a render.
  window.setInterval(() => { if (sessionPanes().some(pane => pane.terminal?.restBlocked)) syncEngineTerminals(); }, RETRY_MS);
}
