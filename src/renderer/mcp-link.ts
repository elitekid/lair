// Handle lair:mcp-add-link from lair://mcp/add by opening a prefilled MCP server dialog.
// Saving requires an explicit click. Never leave link values or exception text in toasts or the UI.
// Process links individually in arrival order using the link-prefill.ts queue and pump pattern.
import type { McpAddLink } from '../shared/cli-bridge.js';
import { t } from '../shared/i18n/engines.js';
import { openMcpAddFromLink } from './mcp-view.js';
import { toast } from './modals.js';
import { remoteAccountsOpen } from './remote-secrets.js';
import { app, onStateAccepted } from './state.js';
import { } from './view-only.js';

const SNAPSHOT_WAIT_MS = 10000;
/**
 * Maximum queued links. On overflow, drop the oldest first and notify.
 * Match LINK_QUEUE_LIMIT in src/desktop/single-instance.ts manually at 8 because there is no shared constant.
 */
const MAX_QUEUE = 8;
/** Completed IDs retained for this renderer lifetime. Evict oldest first since the main process already removed acknowledged IDs. */
const MAX_HANDLED = 64;

const queued: McpAddLink[] = [];
/** Received IDs still queued or processing. Clear on disposal. */
const pending = new Set<string>();
/** Remember completed IDs for this renderer lifetime to avoid processing resends twice. */
const handled = new Set<string>();
let pumping = false;
let released = false;
/** Cancel all waits for initial state on disposal. */
const waiting = new Set<() => void>();

/** Wait for the first snapshot via state notifications. Return false on timeout or disposal. */
function snapshotArrived(): Promise<boolean> {
  if (app.snapshot) return Promise.resolve(true);
  if (released) return Promise.resolve(false);
  return new Promise(resolve => {
    const done = (ok: boolean) => { off(); clearTimeout(timer); waiting.delete(cut); resolve(ok); };
    const cut = () => done(false);
    const off = onStateAccepted(() => { if (app.snapshot) done(true); });
    const timer = setTimeout(cut, SNAPSHOT_WAIT_MS);
    waiting.add(cut);
  });
}

/** Acknowledge opened or rejected links to the main process and remember them for this lifetime. Leave links interrupted by disposal unacknowledged for redelivery. */
function finish(link: McpAddLink): void {
  const id = link.id;
  if (id === undefined || handled.has(id)) return;
  pending.delete(id);
  handled.add(id);
  for (const old of handled) { if (handled.size <= MAX_HANDLED) break; handled.delete(old); }
  window.lair.mcpLinkDone?.(id);
}

async function receive(link: McpAddLink): Promise<void> {
  await snapshotArrived();
  if (released) return;
  // In connected windows, open only if the host accepts MCP additions (remoteAccountsOpen). Follow existing dialog guidance on entering secrets.
  if (!app.snapshot || app.backendUnavailable || (window.lair.remote.mode === 'remote' && !remoteAccountsOpen())) { toast(t('engines.mcp.link.unavailable'), 5000); finish(link); return; }
  // Check again immediately before opening in case disposal occurred while waiting for the snapshot.
  if (released) return;
  if (await openMcpAddFromLink(link) === 'busy') toast(t('engines.mcp.link.busy'), 5000);
  finish(link);
}

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    for (let next = queued.shift(); next; next = queued.shift()) {
      try { await receive(next); } catch { toast(t('engines.mcp.link.failed'), 5000); finish(next); }
    }
  } finally { pumping = false; }
}

function enqueue(link: McpAddLink): void {
  if (link.id !== undefined) {
    // A repeated completed ID means the acknowledgment was lost. Resend only that acknowledgment.
    if (handled.has(link.id)) { window.lair.mcpLinkDone?.(link.id); return; }
    if (pending.has(link.id)) return;
    pending.add(link.id);
  }
  queued.push(link);
  while (queued.length > MAX_QUEUE) {
    const dropped = queued.shift()!;
    toast(t('engines.mcp.link.unavailable'), 5000);
    finish(dropped);
  }
  void pump();
}

/** Subscribe once at startup before lair:cli-ready and return cleanup. Do nothing on bridges without this function (web workspace). */
export function startMcpLinks(): () => void {
  const bridge = window.lair;
  if (!bridge?.onMcpAddLink) return () => undefined;
  released = false;
  const unsubscribe = bridge.onMcpAddLink(enqueue);
  return () => {
    released = true;
    unsubscribe();
    for (const cut of [...waiting]) cut();
    queued.length = 0;
    pending.clear();
    handled.clear();
  };
}
