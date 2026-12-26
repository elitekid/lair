// Shell terminals kept running outside the panes. Closing their preview parks them here until they are reopened or closed.
// Their IDs, and on unload those of every listed shell, are stored so a reloaded window can list the ones no pane shows.
// Stored IDs are dropped only when the terminal process no longer lists them.
import { disposeTerminal, newTerminalState, setTerminalVisible, type TerminalState } from './terminal.js';
import { hostScoped } from './storage-scope.js';

const STORAGE_KEY = 'lair-next.shellTerminals.v1';
const parked: TerminalState[] = [];

function storedShells(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(hostScoped(STORAGE_KEY)) ?? '[]');
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [];
  } catch { return []; }
}

function storeShells(ids: readonly string[]) {
  try { localStorage.setItem(hostScoped(STORAGE_KEY), JSON.stringify(ids)); } catch { /* Only reload recovery is lost. */ }
}

export function rememberShells(ids: readonly string[]) {
  storeShells([...new Set([...storedShells(), ...ids])]);
}

export const shellEnded = (state: TerminalState) => state.status === 'exited' || state.status === 'failed';

export function parkShell(state: TerminalState) {
  setTerminalVisible(state, false);
  state.mount.remove();
  parked.push(state);
  rememberShells([state.id]);
}

/** Remove a shell from the parked list without stopping it. */
export function takeParkedShell(id: string): TerminalState | undefined {
  const at = parked.findIndex(state => state.id === id);
  return at < 0 ? undefined : parked.splice(at, 1)[0];
}

/** Parked shells still running. An ended one has nothing left to reopen, so release it here. */
export function parkedShells(): TerminalState[] {
  for (const state of parked.filter(shellEnded)) {
    takeParkedShell(state.id);
    disposeTerminal(state);
  }
  return parked.slice();
}

/** After a reload park the remembered shells that are still running and that no pane shows. */
export async function restoreShells(shown: (id: string) => boolean, restored: () => void) {
  if (!storedShells().length) return;
  const listed = await window.lair.terminal.list().catch(() => null);
  if (!listed) return;
  const running = listed.filter(info => info.kind === 'shell' && info.state === 'running');
  const ids = storedShells().filter(id => running.some(info => info.id === id));
  storeShells(ids);
  for (const info of running) {
    if (!ids.includes(info.id) || shown(info.id) || parked.some(state => state.id === info.id)) continue;
    parked.push(Object.assign(newTerminalState(info.cwd, info.shellId), { id: info.id, shellLabel: info.label, title: info.title, status: 'running' as const, reattach: true, reattachOnly: true }));
  }
  restored();
}
