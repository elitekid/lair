import { syncChatFold } from './chat-folds.js';
import type { Delegation, DelegationActivity, Session } from '../shared/contracts.js';
import { messageOf, node } from './util.js';
import { app } from './state.js';
import { answerDetail } from './answer-detail.js';
import { toast } from './modals.js';
import { t as resultText } from '../shared/i18n/result.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { WORKER_ACTIVITY_KINDS } from '../shared/delegation-types.js';
import { RECORD_VIEW_RECENT_RESULTS, RESULT_AREA_MODES } from '../shared/turn-diff.js';

// Delegation card results and engine-reported tool activity.
// Fetch result text via readDelegation since snapshots omit it. Cache locally for subsequent renders without IPC.
// Chat skips rerendering cards with unchanged keys, so fill the existing element directly when reading finishes.

const CACHE_MAX_ENTRIES = 50;
const CACHE_MAX_CHARS = 2_000_000;
const AUTO_READ_COUNT = RECORD_VIEW_RECENT_RESULTS;
const OPEN_MAX = 50;
const FOLD_LINES = 12;
const FOLD_CHARS = 1200;

/** Cards cache only result text. The panel fetches activity details separately on open. */
interface ResultEntry { text: string }

/**
 * Markdown renderer for results. Importing markdown.ts directly would create a cycle through panels and the sidebar.
 * chat.ts already uses both modules and injects renderMarkdownCached at startup. Show plain text until then.
 */
let renderMarkdown: (text: string) => string = text => text.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
export function setResultMarkdown(render: (text: string) => string): void { renderMarkdown = render; }

const cache = new Map<string, ResultEntry>();
let cacheChars = 0;
/** Send one in-flight request per key and remove it on either success or failure. */
const pending = new Map<string, Promise<ResultEntry | null>>();
/** Delegation IDs expanded in full. Evict oldest first. */
const opened = new Set<string>();
/** IDs manually collapsed even at detailed verbosity, with the same limit. User choices override verbosity. */
const closed = new Set<string>();

/** Expand if manually expanded or in detailed mode unless manually collapsed. */
function resultOpen(id: string): boolean {
  return opened.has(id) || (answerDetail() === 'full' && !closed.has(id));
}

/**
 * When verbosity changes, sync expansion on existing result areas without recreating elements.
 * Even in detailed mode, avoid automatically reading older idle results to prevent an IPC burst.
 */
export function repaintResultFolds(): void {
  document.querySelectorAll<HTMLElement>('.ld-result[data-foldable]').forEach(area => paint(area, resultOpen(area.dataset.delegationId ?? '')));
}

/** Thin wrapper for rendering panel results with the card body's Markdown formatting. */
export function resultMarkdown(text: string): string { return renderMarkdown(text); }

/** Allow only one save at a time per delegation. */
const saving = new Set<string>();

/** Save results through a desktop save dialog (null on cancel) or browser download on the web. */
export async function saveDelegationFile(sessionId: string, delegationId: string): Promise<void> {
  if (saving.has(delegationId) || app.backendUnavailable || app.restarting) return;
  saving.add(delegationId);
  try {
    const saved = await window.lair.exportDelegation(sessionId, delegationId);
    if (saved) toast(chatText('chat.attachment.saved', { path: saved.path }), 4000);
  } catch (reason) {
    toast(`${resultText('result.deleg.saveFailed')} ${messageOf(reason)}`, 7000);
  } finally { saving.delete(delegationId); }
}

/** Only completed research, generation and live verification tasks with results get a default result area and automatic reading. */
function hasResultArea(item: Delegation): boolean {
  return item.status === 'completed' && Boolean(item.hasResult) && Boolean(item.completedAt)
    && (RESULT_AREA_MODES as readonly string[]).includes(item.mode);
}

const cacheKey = (sessionId: string, item: Delegation): string => `${sessionId}:${item.id}:${item.completedAt}`;

function cacheGet(key: string): ResultEntry | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function cachePut(key: string, entry: ResultEntry): void {
  const old = cache.get(key);
  if (old) { cacheChars -= old.text.length; cache.delete(key); }
  cache.set(key, entry);
  cacheChars += entry.text.length;
  while (cache.size > 1 && (cache.size > CACHE_MAX_ENTRIES || cacheChars > CACHE_MAX_CHARS)) {
    const oldest = cache.keys().next().value as string;
    cacheChars -= cache.get(oldest)?.text.length ?? 0;
    cache.delete(oldest);
  }
}

/** Read result text, sharing any pending promise. Return null without caching for errors, missing or empty results. */
function read(sessionId: string, delegationId: string, key: string): Promise<ResultEntry | null> {
  const hit = cacheGet(key);
  if (hit) return Promise.resolve(hit);
  const running = pending.get(key);
  if (running) return running;
  const request = window.lair.readDelegation(sessionId, delegationId).then(got => {
    if (got.missing || !got.result) return null;
    const entry = { text: got.result };
    cachePut(key, entry);
    return entry;
  }).catch(() => null).finally(() => { pending.delete(key); });
  pending.set(key, request);
  return request;
}

/** Memoize by delegation array reference. Snapshot updates replace the array and trigger recomputation. */
const autoReadMemo = new WeakMap<readonly Delegation[], ReadonlySet<string>>();

/**
 * IDs of the three most recently completed delegations in this conversation with results and eligible modes. Compute once per array.
 * Insertion into a three-entry list takes O(n) overall for n delegations.
 */
export function autoReadIds(items: readonly Delegation[]): ReadonlySet<string> {
  const known = autoReadMemo.get(items);
  if (known) return known;
  const best: Array<{ id: string; at: number }> = [];
  for (const item of items) {
    if (!hasResultArea(item)) continue;
    const at = Date.parse(item.completedAt!);
    const rank = Number.isFinite(at) ? at : 0;
    let index = best.length;
    while (index > 0 && best[index - 1].at < rank) index -= 1;
    if (index >= AUTO_READ_COUNT) continue;
    best.splice(index, 0, { id: item.id, at: rank });
    if (best.length > AUTO_READ_COUNT) best.pop();
  }
  const ids: ReadonlySet<string> = new Set(best.map(entry => entry.id));
  autoReadMemo.set(items, ids);
  return ids;
}

function isLong(text: string): boolean {
  if (text.length > FOLD_CHARS) return true;
  let lines = 1;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) if (++lines > FOLD_LINES) return true;
  return false;
}

/** Position the expanded button above the result and the collapsed button below the summary. */
function paint(area: HTMLElement, open: boolean): void {
  const body = area.querySelector<HTMLElement>(':scope > .ld-result-body');
  const bar = area.querySelector<HTMLElement>(':scope > .ld-result-bar');
  const toggle = area.querySelector<HTMLButtonElement>('.ld-result-toggle');
  if (!body || !bar || !toggle) return;
  area.dataset.open = open ? '1' : '';
  body.classList.toggle('is-folded', !open);
  bar.hidden = !open;
  if (open) bar.append(toggle); else area.append(toggle);
  syncChatFold(toggle, open, area, area.closest<HTMLElement>('.lair-delegation') ?? area);
  toggle.textContent = resultText(open ? 'result.deleg.result.fold' : 'result.deleg.result.showAll');
}

/**
 * Update every pane showing the same delegation. Preserve the result position in the clicked pane on expansion.
 */
function toggleResultOpen(delegationId: string, pressed: HTMLElement): void {
  const open = !resultOpen(delegationId);
  if (open) {
    closed.delete(delegationId);
    opened.add(delegationId);
    if (opened.size > OPEN_MAX) opened.delete(opened.values().next().value as string);
  } else {
    opened.delete(delegationId);
    closed.add(delegationId);
    if (closed.size > OPEN_MAX) closed.delete(closed.values().next().value as string);
  }
  const scroller = pressed.closest<HTMLElement>('.chat-container');
  const paneId = pressed.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId;
  const pane = paneId ? app.panes.find(item => item.id === paneId) : undefined;
  // Read all geometry first, including the result area's viewport top before expansion.
  const before = open && scroller ? pressed.getBoundingClientRect().top : 0;
  if (open && pane) pane.follow = false;
  document.querySelectorAll<HTMLElement>(`.ld-result[data-delegation-id="${CSS.escape(delegationId)}"]`).forEach(area => { if (area.dataset.foldable) paint(area, open); });
  if (open && scroller) {
    const shift = pressed.getBoundingClientRect().top - before;
    if (shift) scroller.scrollTop += shift;
  }
}

/** For context menus, read current state from DOM data only if the card result supports collapsing and expanding. */
export function resultMenuState(card: Element): { id: string; open: boolean } | null {
  const area = card.querySelector<HTMLElement>(':scope > .ld-result[data-foldable]');
  return area?.dataset.delegationId ? { id: area.dataset.delegationId, open: Boolean(area.dataset.open) } : null;
}

export function commandOutput(text: string): HTMLElement[] {
  return [node('div', 'lair-rules-heading', resultText('result.deleg.panel.tail')), node('pre', 'lair-preview-text', text)];
}

function fill(area: HTMLElement, entry: ResultEntry): void {
  area.dataset.state = 'ready';
  if (area.dataset.command) {
    area.replaceChildren(...commandOutput(entry.text));
    return;
  }
  const body = node('div', 'message-content ld-result-body');
  body.innerHTML = renderMarkdown(entry.text);
  area.replaceChildren(body);
  if (area.dataset.open || !isLong(entry.text)) return;
  const toggle = node('button', 'lair-handoff-open ld-result-toggle');
  toggle.type = 'button';
  toggle.addEventListener('click', () => toggleResultOpen(area.dataset.delegationId!, area));
  const bar = node('div', 'ld-result-bar');
  bar.hidden = true;
  area.dataset.foldable = '1';
  area.prepend(bar);
  area.append(toggle);
  paint(area, resultOpen(area.dataset.delegationId!));
}

function loading(area: HTMLElement): void {
  area.dataset.state = 'loading';
  area.replaceChildren(node('p', 'ld-result-note', resultText('result.deleg.result.loading')));
}

/** Start reading and fill this slot on completion. Only cache if detached or rekeyed, as when switching conversations. */
function start(area: HTMLElement, sessionId: string, delegationId: string, key: string): void {
  loading(area);
  void read(sessionId, delegationId, key).then(entry => {
    if (!area.isConnected || area.dataset.resultKey !== key) return;
    if (entry) fill(area, entry); else failed(area, sessionId, delegationId, key);
  });
}

/** For manual reads or failures, show a read button and include guidance on failure. */
function idle(area: HTMLElement, sessionId: string, delegationId: string, key: string, failure = false): void {
  area.dataset.state = failure ? 'failed' : 'idle';
  const open = node('button', 'lair-handoff-open ld-result-load', resultText(failure ? 'result.deleg.result.reload' : 'result.deleg.result.expandLoad'));
  open.type = 'button';
  open.addEventListener('click', () => start(area, sessionId, delegationId, key));
  if (failure) area.replaceChildren(node('p', 'ld-result-note ld-error', resultText('result.deleg.result.loadFailed')), open);
  else area.replaceChildren(open);
}

const failed = (area: HTMLElement, sessionId: string, delegationId: string, key: string): void => idle(area, sessionId, delegationId, key, true);

/** Card result area or null if ineligible. Compute auto via autoReadIds once per render. */
export function delegationResult(session: Session, item: Delegation, auto: ReadonlySet<string>, inline = false): HTMLElement | null {
  const command = inline && item.mode === 'command' && item.hasResult && item.completedAt;
  if (!command && !hasResultArea(item)) return null;
  const key = cacheKey(session.id, item);
  const area = node('div', 'ld-result');
  // Show the body immediately for results already expanded in the task row regardless of length or completion order.
  if (inline) area.dataset.open = '1';
  if (command) area.dataset.command = '1';
  area.dataset.resultKey = key;
  area.dataset.delegationId = item.id;
  // Resolve result file links against this delegation's text and working directory.
  area.dataset.replySession = session.id;
  area.dataset.replyTurn = item.turnId;
  area.dataset.replyDelegation = item.id;
  const hit = cacheGet(key);
  if (hit) fill(area, hit);
  else if (inline || auto.has(item.id) || pending.has(key)) start(area, session.id, item.id, key);
  else idle(area, session.id, item.id, key);
  return area;
}

/** For shell wrappers (/bin/zsh -lc "…", bash -c '…', sh -c …), return the inner command with at most one outer quote pair removed. Otherwise preserve input. */
const SHELL_WRAP = /^(?:\S*\/)?(?:zsh|bash|sh)\s+-[a-z]*c\s+([\s\S]+)$/;
function displayTarget(text: string): string {
  const inner = SHELL_WRAP.exec(text.trim())?.[1]?.trim();
  if (!inner) return text;
  const quote = inner[0];
  // Strip only a single quoted argument. Preserve compound commands like 'a' && echo 'b' verbatim.
  return inner.length >= 2 && (quote === '"' || quote === "'") && inner.endsWith(quote) && !inner.slice(1, -1).includes(quote) ? inner.slice(1, -1) : text;
}

/**
 * Result panel activity summary with per-type counts and guidance plus collapsed execution history count. Render nothing for an empty list.
 * Count and group in one pass. Combine consecutive matching type, target and status as ×N except failures or unknown status. Show output tails only on ungrouped rows.
 */
export function activitySection(activity: readonly DelegationActivity[] | undefined): HTMLElement[] {
  if (!activity?.length) return [];
  const counts: Record<string, number> = {};
  let failed = 0;
  const list = node('ul', 'ld-activity-list');
  let last: { key: string; entry: DelegationActivity; shown: string; n: number } | null = null;
  const flush = (): void => {
    if (!last) return;
    const { entry, shown, n } = last;
    const row = node('li', `ld-activity is-${entry.state}`);
    const line = node('div', 'ld-activity-row');
    line.append(node('span', 'ld-activity-state', resultText(`result.deleg.activity.state.${entry.state}`)),
      node('span', 'ld-activity-kind', resultText(`result.deleg.activity.kind.${entry.kind}`)));
    const target = node('code', 'ld-activity-target', shown);
    target.title = entry.target ?? entry.tool;
    line.append(target);
    if (n > 1) line.append(node('span', 'ld-activity-exit', `×${n}`));
    else if (typeof entry.exitCode === 'number') line.append(node('span', 'ld-activity-exit', resultText('result.deleg.activity.exit', { code: entry.exitCode })));
    row.append(line);
    if (n === 1 && entry.outputTail) {
      const details = node('details', 'ld-activity-output');
      details.append(node('summary', '', resultText(entry.outputTruncated ? 'result.deleg.activity.outputTailCut' : 'result.deleg.activity.outputTail')), node('pre', 'lair-preview-text', entry.outputTail));
      row.append(details);
    }
    list.append(row);
    last = null;
  };
  for (const entry of activity) {
    counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
    if (entry.state === 'error') failed += 1;
    const shown = displayTarget(entry.target ?? entry.tool);
    const key = `${entry.kind}\n${shown}\n${entry.state}\n${entry.target ?? entry.tool}`;
    // Keep entries with output or exit codes separate to avoid losing details.
    const mergeable = !entry.outputTail && typeof entry.exitCode !== 'number';
    if (mergeable && last && last.key === key && !last.entry.outputTail && typeof last.entry.exitCode !== 'number' && (entry.state === 'ok' || entry.state === 'started')) { last.n += 1; continue; }
    flush();
    last = { key, entry, shown, n: 1 };
  }
  flush();
  const chips = node('p', 'ld-activity-chips');
  for (const kind of WORKER_ACTIVITY_KINDS) if (counts[kind]) chips.append(node('span', 'ld-activity-chip', resultText('result.deleg.activity.count', { name: resultText(`result.deleg.activity.kind.${kind}`), n: counts[kind] })));
  if (failed > 0) chips.append(node('span', 'ld-activity-chip is-error', resultText('result.deleg.activity.count', { name: resultText('result.deleg.activity.failed'), n: failed })));
  const log = node('details', 'ld-activity-log');
  log.append(node('summary', '', resultText('result.deleg.activity.logSummary', { n: activity.length })), list);
  return [node('div', 'lair-rules-heading', resultText('result.deleg.activity.doneHeading')), chips, node('p', 'ld-activity-note', resultText('result.deleg.activity.note')), log];
}
