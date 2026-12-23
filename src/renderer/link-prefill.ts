// Receive composer prefills from terminal commands (lair new, send and open) and lair:// links.
// Only the user can send. Select the conversation or prepare a new one, populate the composer and show the source above it.
// Ask whether to replace or discard before overwriting text, attachments or a user-selected folder or engine.
// Notify the waiting command immediately once prepared or refused, then again on send or discard for accepted tickets.
import type { CliRefusedCode, CliTicketDone, PrefillNew } from '../shared/cli-bridge.js';
import type { Session } from '../shared/contracts.js';
import type { EngineId } from '../shared/core-types.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { focusComposer, syncComposer, watchComposer, type SendOutcome } from './composer.js';
import { receiveBrowserPrefill } from './browser-prefill.js';
import { chooseFolder } from './host-folder.js';
import { startMcpLinks } from './mcp-link.js';
import { toast } from './modals.js';
import { trustFolder } from './projects.js';
import { startBlocked, startGateClosed } from './start-gate.js';
import {
  app, chooseNewChatTarget, drafts, focusedPane, newChatAccountId, newChoice, onPaneDestChanged, onPaneNewEnded, onStateAccepted, openSession, paneDest, paneSession, refreshAllAndWait, scheduleRender, sessionExists,
  setAttachmentBusy, newChatText, setNewChatIssue, setNewChatText, setPaneDestPath, showNewChat, type Pane,
} from './state.js';
import { messageOf, node } from './util.js';
import { inputOpen } from './view-only.js';

/** Key new chat composers by pane ID and existing composers by conversation ID. */
const NEW_PREFIX = 'new:';
const newKey = (pane: Pane) => `${NEW_PREFIX}${pane.id}`;
const isNewKey = (key: string) => key.startsWith(NEW_PREFIX);
const paneOfNewKey = (key: string) => app.panes.find(pane => newKey(pane) === key);
/** Maximum queued prefills. Reject overflow as busy, oldest first. */
const MAX_QUEUE = 16;
/** Maximum remembered ticket notifications. Evict oldest first. */
const MAX_TOLD = 256;
const SNAPSHOT_WAIT_MS = 10000;
const DRAFT_WAIT_MS = 3000;

/** Prefilled content. Falsy text (lair open) shows only a notice. */
interface Shown { source: PrefillNew['source']; ticket?: string; notes: string[]; text: boolean }
/**
 * Per-composer state includes displayed content (shown) and a pending bundle (incoming) waiting to avoid overwriting a draft.
 * hold blocks sending when a new chat receives an unavailable folder. path records the destination at the time of blocking.
 * Increment seq on each change to keep buttons from targeting stale state.
 */
interface Slot { seq: number; shown?: Shown; incoming?: PrefillNew; hold?: { paneId: string; path: string } }

const slots = new Map<string, Slot>();
let seqCounter = 0;
/** Reported ticket stages. prepared means accepted. Each ticket reaches final only once on send, discard or refusal. */
const told = new Map<string, 'prepared' | 'final'>();
/** Treat the last user-selected new chat path as user-selected only while it matches the current destination. */
const chosenDest = new Map<string, string>();
/** True while this module changes the destination without user selection. */
let applying = false;
let released = false;
let line: HTMLElement | null = null;
/** Process arrivals serially so later requests cannot interrupt opening a conversation. */
const queued: PrefillNew[] = [];
let pumping = false;
/** Cancel pending state waits on UI teardown. */
const waiting = new Set<() => void>();

function tell(done: CliTicketDone) {
  const stage = 'prepared' in done ? 'prepared' : 'final';
  const known = told.get(done.ticket);
  if (known === 'final' || known === stage) return;
  told.set(done.ticket, stage);
  for (const old of told.keys()) {
    if (told.size <= MAX_TOLD) break;
    if (old !== done.ticket) told.delete(old);
  }
  window.lair.cliTicketDone?.(done);
}
function cancel(ticket: string | undefined) { if (ticket) tell({ ticket, cancelled: true }); }
function refuse(ticket: string | undefined, code: CliRefusedCode) { if (ticket) tell({ ticket, refused: code }); }
/** held means awaiting replacement confirmation without filling the composer. */
function prepare(ticket: string | undefined, held = false) { if (ticket) tell(held ? { ticket, prepared: true, held: true } : { ticket, prepared: true }); }

/** Wait for state notifications until ready returns true. Return false on timeout or teardown. */
function waitUntil(ready: () => boolean, limitMs: number): Promise<boolean> {
  if (ready()) return Promise.resolve(true);
  if (released) return Promise.resolve(false);
  return new Promise(resolve => {
    const done = (ok: boolean) => { off(); clearTimeout(timer); waiting.delete(cut); resolve(ok); };
    const cut = () => done(false);
    const off = onStateAccepted(() => { if (ready()) done(true); });
    const timer = setTimeout(cut, limitMs);
    waiting.add(cut);
  });
}

function slotOf(key: string): Slot {
  let slot = slots.get(key);
  if (!slot) { slot = { seq: ++seqCounter }; slots.set(key, slot); }
  return slot;
}
function changed(slot: Slot) { slot.seq = ++seqCounter; scheduleRender(); }

function holdActive(pane: Pane): boolean {
  return slots.get(newKey(pane))?.hold?.paneId === pane.id && pane.showingNew && !pane.terminal;
}

function sessionOf(id: string): Session | null {
  for (const pane of app.panes) { const session = paneSession(pane); if (session?.id === id) return session; }
  return null;
}

/** Current composer text or undefined if the conversation draft has yet to arrive. */
function textOf(key: string): string | undefined {
  if (!isNewKey(key)) return drafts.get(key)?.text;
  const pane = paneOfNewKey(key);
  return pane ? newChatText(pane) : undefined;
}

/** Leave the composer untouched if text or attachments exist, their presence is unknown or a send is underway. */
function occupied(key: string): boolean {
  const draft = drafts.get(key);
  const session = sessionOf(key);
  return !draft || !session || Boolean(draft.text.trim()) || Boolean(session.pendingAttachments?.length)
    || app.sending.has(key) || app.pending.has(key) || app.attachmentBusy.has(key);
}

/** New chat state conflicts if text or a user-selected folder, engine or model differs from the incoming bundle. */
function newChatOccupied(pane: Pane, prefill: PrefillNew, sameText = false): boolean {
  if (app.creating || (!sameText && newChatText(pane).trim())) return true;
  const current = paneDest(pane)?.path;
  const folderDiffers = prefill.folderState === 'missing' || (prefill.folderState === 'ok' && prefill.folder !== current);
  if (folderDiffers && current !== undefined && chosenDest.get(pane.id) === current) return true;
  const choice = newChoice(pane);
  if (!choice.chosen) return false;
  return (prefill.engine !== undefined && prefill.engine !== choice.engine) || (prefill.model !== undefined && prefill.model !== choice.model);
}

function settle(key: string) {
  const slot = slots.get(key);
  if (slot && !slot.shown && !slot.incoming && !slot.hold) slots.delete(key);
  else if (slot) slot.seq = ++seqCounter;
  scheduleRender();
}

/** Reuse a focused new chat pane or invoke the existing new chat action, preserving draft text, engine and model. */
function newChatPane(): Pane | null {
  let pane = focusedPane();
  // Preserve the chosen engine and model when opening. Keep the draft intact until replacement is approved.
  if (!pane.showingNew || pane.terminal || pane.newTemporary) { showNewChat(pane, false, true); pane = focusedPane(); }
  return pane.showingNew && !pane.terminal ? pane : null;
}

/** Apply folder, engine and model to new chat setup. Skip unlisted engines or models and report them in notes. */
function applyBundle(pane: Pane, slot: Slot, prefill: PrefillNew, notes: string[]) {
  const snapshot = app.snapshot;
  slot.hold = undefined;
  if (prefill.folderState === 'ok' && prefill.folder) {
    applying = true;
    try { setPaneDestPath(pane, prefill.folder); } finally { applying = false; }
    chosenDest.delete(pane.id);
  } else if (prefill.folderState === 'missing') slot.hold = { paneId: pane.id, path: paneDest(pane)?.path ?? '' };
  if (!snapshot || (prefill.engine === undefined && prefill.model === undefined)) return;
  const known = prefill.engine !== undefined && Object.prototype.hasOwnProperty.call(snapshot.engines, prefill.engine);
  if (prefill.engine !== undefined && !known) notes.push(composerText('composer.link.engineUnknown', { engine: prefill.engine }));
  const choice = newChoice(pane);
  const engine = known ? prefill.engine as EngineId : choice.engine;
  const modelOk = prefill.model !== undefined && Boolean(snapshot.engines[engine]?.models?.some(item => item.id === prefill.model));
  if (prefill.model !== undefined && !modelOk) notes.push(composerText('composer.link.modelUnknown', { model: prefill.model }));
  const changedEngine = engine !== choice.engine;
  if (!changedEngine && !modelOk) return;
  // On engine changes reset account and effort to that engine's new chat defaults, matching model-picker.ts.
  const model = modelOk ? prefill.model! : snapshot.newChatDefault.models[engine] ?? choice.model;
  // Use speed only if advertised by the target account's own list. On engine change use its default new chat speed.
  const account = newChatAccountId(changedEngine ? { engine } : { engine, account: choice.account, accountPicked: choice.accountPicked });
  const models = account ? snapshot.engines[engine]?.accounts?.find(item => item.id === account)?.models : snapshot.engines[engine]?.models;
  const wanted = changedEngine ? snapshot.newChatDefault.speeds?.[engine] : choice.speed;
  const speed = wanted && models?.find(item => item.id === model)?.speeds?.some(item => item.id === wanted) ? wanted : null;
  chooseNewChatTarget({ engine, model, speed,
    ...(changedEngine ? { account: undefined, accountPicked: false, effort: snapshot.newChatDefault.efforts?.[engine] ?? null } : {}) }, pane);
}

async function dropAttachments(session: Session) {
  setAttachmentBusy(session.id, true); scheduleRender();
  try {
    for (const attachment of session.pendingAttachments ?? []) await window.lair.request({ kind: 'remove-attachment', sessionId: session.id, attachmentId: attachment.id });
  } finally { await refreshAllAndWait(); setAttachmentBusy(session.id, false); scheduleRender(); }
}

/** Apply text, folder, engine and model together. Clear remaining attachments first on replacement. Return false on failure. */
async function fill(key: string, slot: Slot, prefill: PrefillNew, notes: string[], pane?: Pane): Promise<boolean> {
  if (pane) {
    applyBundle(pane, slot, prefill, notes);
    if (prefill.prompt !== undefined) { setNewChatText(prefill.prompt, pane); setNewChatIssue(undefined, pane); }
    syncComposer(); scheduleRender(); focusComposer();
    return true;
  }
  const session = sessionOf(key);
  if (session?.pendingAttachments?.length) await dropAttachments(session);
  if (prefill.prompt === undefined || !drafts.get(key)) return false;
  drafts.edit(key, prefill.prompt);
  syncComposer(); focusComposer();
  return true;
}

/** After filling, append textless bundles (lair open) to existing notices without a ticket because there is nothing to send. */
function showAfterFill(slot: Slot, prefill: PrefillNew, notes: string[]) {
  if (prefill.prompt !== undefined) { slot.shown = { source: prefill.source, ticket: prefill.ticket, notes, text: true }; return; }
  if (notes.length) slot.shown = slot.shown ? { ...slot.shown, notes: [...slot.shown.notes, ...notes] } : { source: prefill.source, notes, text: false };
}

/** Stage the bundle in its composer. Wait if a draft exists, even for textless bundles. */
async function place(sessionKey: string | null, prefill: PrefillNew) {
  let pane: Pane | null = null;
  if (sessionKey === null) {
    // Show new chat setup first even from another conversation, preserving the draft so replacement can be confirmed in place.
    pane = newChatPane();
    if (!pane) { refuse(prefill.ticket, 'unavailable'); return; }
  }
  const key = pane ? newKey(pane) : sessionKey!;
  const slot = slotOf(key);
  // Skip confirmation for identical text from a repeated command. Still leave conversations alone while sending.
  const sameText = prefill.prompt !== undefined && textOf(key)?.trim() === prefill.prompt.trim();
  const busy = pane ? newChatOccupied(pane, prefill, sameText)
    : sameText ? !drafts.get(key) || app.sending.has(key) || app.pending.has(key) || app.attachmentBusy.has(key) : occupied(key);
  if (busy) {
    cancel(slot.incoming?.ticket);
    slot.incoming = prefill;
    changed(slot);
    prepare(prefill.ticket, true);
    return;
  }
  // Report cancellation of the previous ticket when new text replaces it in the same composer.
  const earlier = prefill.prompt !== undefined ? [slot.shown?.ticket, slot.incoming?.ticket] : [];
  const notes: string[] = [];
  if (!await fill(key, slot, prefill, notes, pane ?? undefined)) { refuse(prefill.ticket, pane ? 'unavailable' : 'failed'); settle(key); return; }
  for (const ticket of earlier) cancel(ticket);
  if (prefill.prompt !== undefined) slot.incoming = undefined;
  showAfterFill(slot, prefill, notes);
  changed(slot);
  prepare(prefill.ticket);
  settle(key);
}

async function replaceIncoming(key: string) {
  const slot = slots.get(key);
  const incoming = slot?.incoming;
  if (!slot || !incoming) return;
  const pane = focusedPane();
  const newPane = isNewKey(key) && pane.showingNew && !pane.terminal && newKey(pane) === key ? pane : undefined;
  if ((isNewKey(key) ? !newPane : paneSession(pane)?.id !== key) || (!isNewKey(key) && (app.sending.has(key) || app.pending.has(key) || app.attachmentBusy.has(key)))) {
    toast(composerText('composer.link.busy'), 5000);
    return;
  }
  const notes: string[] = [];
  try {
    // Recheck on click. Fill directly if empty or replace current text and attachments with the new text.
    if (!await fill(key, slot, incoming, notes, newPane)) { toast(composerText('composer.link.unavailable'), 5000); return; }
  } catch (reason) { toast(composerText('composer.link.replaceFailed', { reason: messageOf(reason) }), 6000); return; }
  if (slots.get(key) !== slot || slot.incoming !== incoming) return;
  if (incoming.prompt !== undefined) cancel(slot.shown?.ticket);
  slot.incoming = undefined;
  showAfterFill(slot, incoming, notes);
  changed(slot);
  settle(key);
}

function discardIncoming(key: string) {
  const slot = slots.get(key);
  if (!slot?.incoming) return;
  cancel(slot.incoming.ticket);
  slot.incoming = undefined;
  settle(key);
}

/** On close or decline, report any ticket as unsent. Dismiss only the bar and leave composer text intact. */
function closeShown(key: string) {
  const slot = slots.get(key);
  if (!slot?.shown) return;
  cancel(slot.shown.ticket);
  slot.shown = undefined;
  settle(key);
}

async function chooseHoldFolder(pane: Pane) {
  if (app.backendUnavailable || app.creating) return;
  try {
    const chosen = await chooseFolder('new-chat', composerText('composer.link.pickFolder'));
    if (chosen && holdActive(pane) && await trustFolder(chosen) && pane.showingNew) {
      setPaneDestPath(pane, chosen);
      const slot = slots.get(newKey(pane));
      if (slot) { slot.hold = undefined; settle(newKey(pane)); }
    }
  } catch (reason) { toast(composerText('composer.link.failed', { reason: messageOf(reason) }), 5000); }
}

/** Treat destination changes outside this module as user choices. Unblock when the path differs from the blocked path, comparing values even across pane objects. */
/** When a new chat pane closes or reopens as new, discard its prefill without transferring it. Report pending tickets as unsent. */
function paneEnded(pane: Pane) {
  const key = newKey(pane);
  const slot = slots.get(key);
  chosenDest.delete(pane.id);
  if (!slot) return;
  cancel(slot.shown?.ticket); cancel(slot.incoming?.ticket);
  slots.delete(key);
  scheduleRender();
}

function destChanged(pane: Pane, path: string) {
  if (applying || !pane.showingNew) return;
  chosenDest.set(pane.id, path);
  const slot = slots.get(newKey(pane));
  if (slot?.hold && slot.hold.paneId === pane.id && slot.hold.path !== path) { slot.hold = undefined; settle(newKey(pane)); }
}

type Action = { label: string; title: string; run: () => void };

/** Focused composer bar or null if empty. Its ID changes with the target composer, pane or ticket. */
function linePlan(pane: Pane, session: Session | null): { id: string; text: string; actions: Action[] } | null {
  if (pane.terminal) return null;
  const key = session ? session.id : pane.showingNew ? newKey(pane) : null;
  if (key === null) return null;
  const slot = slots.get(key);
  if (!slot) return null;
  const hold = isNewKey(key) && holdActive(pane);
  const parts: string[] = [];
  const actions: Action[] = [];
  const fromKey = (source: PrefillNew['source']) => composerText(source === 'cli' ? 'composer.link.fromCli' : 'composer.link.fromLink');
  if (slot.incoming) {
    const { incoming } = slot;
    const cli = incoming.source === 'cli';
    parts.push(composerText(incoming.prompt === undefined
      ? cli ? 'composer.link.pendingSetupCli' : 'composer.link.pendingSetupLink'
      : cli ? 'composer.link.pendingCli' : 'composer.link.pendingLink'));
    actions.push({ label: composerText('composer.link.replace'), title: composerText('composer.link.replaceTitle'), run: () => { void replaceIncoming(key); } },
      { label: composerText('composer.link.discard'), title: composerText('composer.link.discardTitle'), run: () => discardIncoming(key) });
  } else if (slot.shown && slot.shown.text && !textOf(key)?.trim()) {
    // Once the user clears all prefilled text, dismiss the command or link bar and report unsent to the waiting command outside render.
    const { shown } = slot;
    queueMicrotask(() => { if (slots.get(key)?.shown === shown && !textOf(key)?.trim()) closeShown(key); });
  } else if (slot.shown) {
    const { shown } = slot;
    if (shown.text) parts.push(fromKey(shown.source));
    parts.push(...shown.notes);
    actions.push(shown.ticket
      ? { label: composerText('composer.link.dontSend'), title: composerText('composer.link.dontSendTitle'), run: () => closeShown(key) }
      : { label: composerText('composer.link.close'), title: composerText('composer.link.closeTitle'), run: () => closeShown(key) });
  }
  if (hold) {
    parts.push(composerText('composer.link.pickFolder'));
    actions.unshift({ label: composerText('composer.link.pickFolderButton'), title: composerText('composer.link.folderHold'), run: () => { void chooseHoldFolder(pane); } });
  }
  if (!actions.length && !parts.length) return null;
  return { id: `${pane.id}\n${key}\n${slot.seq}`, text: parts.join(' '), actions };
}

/** Called on every composer render, including each keystroke. Exit early if empty and reuse an unchanged bar. */
function renderLine(pane: Pane, session: Session | null) {
  if (!slots.size && !line) return;
  const plan = linePlan(pane, session);
  if (!line) {
    if (!plan) return;
    line = node('div', 'composer-prefill hidden');
    line.setAttribute('role', 'status');
    document.getElementById('input-area')!.querySelector('.input-wrapper')!.before(line);
  }
  line.classList.toggle('hidden', !plan);
  if (!plan) { line.replaceChildren(); delete line.dataset.key; return; }
  const key = `${plan.id}\n${plan.text}\n${plan.actions.map(action => action.label).join('\n')}`;
  if (line.dataset.key === key) return;
  line.dataset.key = key;
  const buttons = plan.actions.map(action => {
    const button = node('button', 'lair-note-action', action.label);
    button.type = 'button';
    button.title = action.title;
    button.addEventListener('click', action.run);
    return button;
  });
  line.replaceChildren(node('span', 'composer-prefill-text', plan.text), ...buttons);
}

/** Once a user request is accepted, report the composer's ticket once with conversation and request IDs. */
function accepted(outcome: SendOutcome) {
  const key = outcome.sessionId;
  const slot = slots.get(key);
  if (!slot) return;
  if (slot.shown?.ticket) tell({ ticket: slot.shown.ticket, sessionId: outcome.sessionId, turnId: outcome.requestId });
  cancel(slot.incoming?.ticket);
  slots.delete(key);
  scheduleRender();
}

/**
 * The first send created a conversation. Preserve ticket reporting even if sending subsequently fails and the user retries in that conversation.
 * Move ticketed text and pending replacements from the new chat key to the conversation ID. Drop unticketed notices and folder blocks now that the conversation exists.
 */
function created(sessionId: string, pane: Pane) {
  const slot = slots.get(newKey(pane));
  if (!slot) return;
  slots.delete(newKey(pane));
  // Move incoming without cancellation. accepted reports on successful submission and discard reports on user rejection.
  const moved: Slot = { seq: ++seqCounter, ...(slot.shown?.ticket ? { shown: slot.shown } : {}), ...(slot.incoming ? { incoming: slot.incoming } : {}) };
  if (moved.shown || moved.incoming) slots.set(sessionId, moved);
  scheduleRender();
}

async function receive(prefill: PrefillNew) {
  // Launch links may precede initial state. Wait for the engine and conversation lists before evaluating them.
  await waitUntil(() => Boolean(app.snapshot), SNAPSHOT_WAIT_MS);
  // During first-run folder setup, return not ready for browser shares so the extension can explain and show a startup notice in the window.
  if (!released && prefill.source === 'browser' && prefill.ticket && startBlocked()) { tell({ ticket: prefill.ticket, browser: { refused: 'lair_not_ready' } }); return; }
  if (released || !app.snapshot || !inputOpen() || startGateClosed() || app.backendUnavailable) {
    if (!released) toast(composerText('composer.link.unavailable'), 5000);
    refuse(prefill.ticket, 'unavailable');
    return;
  }
  if (prefill.source === 'browser') {
    if (!prefill.ticket || !prefill.browser) return;
    const live = () => !released && inputOpen() && !app.backendUnavailable && Date.now() < (prefill.expiresAt ?? 0);
    const result = await receiveBrowserPrefill(prefill.browser, live, newChatPane,
      id => waitUntil(() => Boolean(drafts.get(id) && sessionOf(id)), DRAFT_WAIT_MS));
    if (result) tell({ ticket: prefill.ticket, browser: result });
    else refuse(prefill.ticket, 'unavailable');
    return;
  }
  const id = prefill.sessionId;
  if (id === undefined) { await place(null, prefill); return; }
  if (!sessionExists(id)) { toast(composerText('composer.link.noSession'), 5000); refuse(prefill.ticket, 'no-session'); return; }
  const pane = openSession(id, undefined, prefill.source === 'link' ? 'human' : 'automatic');
  if (pane.terminal) { if (prefill.prompt !== undefined) toast(composerText('composer.link.terminalSession'), 5000); refuse(prefill.ticket, 'terminal'); return; }
  if (prefill.prompt === undefined) { prepare(prefill.ticket); return; }
  // Drafts and attachments may lag behind opening. Wait briefly and assume an existing draft if still unknown to prevent overwriting.
  await waitUntil(() => Boolean(drafts.get(id) && sessionOf(id)), DRAFT_WAIT_MS);
  if (released) { refuse(prefill.ticket, 'unavailable'); return; }
  await place(id, prefill);
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    for (let next = queued.shift(); next; next = queued.shift()) {
      try { await receive(next); } catch (reason) { toast(composerText('composer.link.failed', { reason: messageOf(reason) }), 6000); refuse(next.ticket, 'failed'); }
    }
  } finally { pumping = false; }
}

function enqueue(prefill: PrefillNew) {
  queued.push(prefill);
  while (queued.length > MAX_QUEUE) {
    refuse(queued.shift()!.ticket, 'busy');
    toast(composerText('composer.link.unavailable'), 5000);
  }
  void pump();
}

/** Subscribe once at startup and signal readiness. Do nothing on bridges without this method (web workspace). Return cleanup. */
export function startLinkPrefill(): () => void {
  const bridge = window.lair;
  if (!bridge?.onPrefillNew) return () => undefined;
  released = false;
  const unwatch = watchComposer({ rendered: renderLine, accepted, created, hold: pane => holdActive(pane) ? composerText('composer.link.folderHold') : '' });
  const unwatchDest = onPaneDestChanged(destChanged);
  const unwatchEnded = onPaneNewEnded(paneEnded);
  const unsubscribe = bridge.onPrefillNew(enqueue);
  const stopMcpLinks = startMcpLinks();
  bridge.cliReady?.();
  return () => {
    released = true;
    unsubscribe(); stopMcpLinks(); unwatch(); unwatchDest(); unwatchEnded();
    for (const cut of [...waiting]) cut();
    for (const prefill of queued.splice(0)) refuse(prefill.ticket, 'unavailable');
    for (const slot of slots.values()) { cancel(slot.shown?.ticket); cancel(slot.incoming?.ticket); }
    slots.clear();
    chosenDest.clear();
    line?.remove();
    line = null;
  };
}
