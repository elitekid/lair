// Request budget bar and collapsible task card below the pane header.
// renderPane calls this for every pane each render. Rebuild only on budget changes. Skip identical references, otherwise compare JSON once.
// Minute precision needs no timer. Avoid scanning sessions. Use budget translation keys and branch on state and reason codes without parsing backend text.
import { BUDGET_SIZES, DEFAULT_BUDGET, type BudgetCounter, type BudgetLimits, type BudgetSize, type RequestBudget, type WorkCard } from '../shared/request-budget.js';
import type { Session, Turn } from '../shared/contracts.js';
import { app, paneSession, refreshAllAndWait, revealSession, scheduleRender, sessionExists, type Pane } from './state.js';
import { closeContextMenuIn, openContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { toast } from './modals.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { flashMessage, messageOf, node } from './util.js';
import { reviveTurns } from './turn-park.js';
import { icon } from './icon-render.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as budgetText } from '../shared/i18n/budget.js';
import { answerDetail } from './answer-detail.js';
import { budgetDisplayParts, budgetShownMinutes, type BudgetPart } from '../logic/budget-display.js';

/** Last budget rendered per pane. Identical references skip JSON comparison. */
const drawnObjects = new WeakMap<HTMLElement, RequestBudget | undefined>();
/** Store menu data per bar during rendering to avoid scanning on open. */
const menuState = new WeakMap<Element, { sessionId: string; budget: RequestBudget; halted: boolean; hasCard: boolean; collapsed: boolean }>();
/** In-memory collapse overrides by session ID. Fall back to defaults. */
const cardFolds = new Map<string, boolean>();
/** Evict oldest overrides first to bound storage for deleted sessions. */
const CARD_FOLDS_MAX = 200;
/** Budget IDs with pending decisions. Disable buttons during processing. */
const deciding = new Set<string>();

const COUNTER_KEYS = {
  time: 'budget.counter.time',
  delegations: 'budget.counter.delegations',
  commands: 'budget.counter.commands',
  reviews: 'budget.counter.reviews',
  checks: 'budget.counter.checks',
} as const satisfies Record<BudgetCounter, string>;


/** Map pause reasons to limit fields. Only time has a different name. */
const LIMIT_KEYS = {
  time: 'timeMinutes',
  delegations: 'delegations',
  commands: 'commands',
  reviews: 'reviews',
  checks: 'checks',
} as const satisfies Record<BudgetCounter, keyof BudgetLimits>;

/** New limits equal current limits plus the multiplier times the snapshot base budget, falling back to policy defaults. Only multiplication and addition. */
function extendedLimits(budget: RequestBudget, n: number): BudgetLimits {
  const unit = app.snapshot?.budgetUnit ?? DEFAULT_BUDGET;
  const { limits } = budget;
  return {
    timeMinutes: limits.timeMinutes + n * unit.timeMinutes,
    delegations: limits.delegations + n * unit.delegations,
    commands: limits.commands + n * unit.commands,
    reviews: limits.reviews + n * unit.reviews,
    checks: limits.checks + n * unit.checks,
  };
}

/** Offer 1, 2, 4 or 8 extra units or unlimited continuation. Lead with the exhausted limit's new value and show all five in the hint. */
function extendItems(budget: RequestBudget, blocked: string | undefined, run: (size: BudgetSize) => void): MenuItem[] {
  const reason = budget.halt?.reason;
  return BUDGET_SIZES.map((size): MenuItem => {
    if (size === 'unlimited') return { label: budgetText('budget.extend.unlimited'), disabled: blocked, run: () => run(size) };
    const next = extendedLimits(budget, size);
    const detail = budgetText('budget.size.detail', { minutes: next.timeMinutes, delegations: next.delegations, commands: next.commands, reviews: next.reviews, checks: next.checks });
    const lead = reason ? ` · ${budgetText(COUNTER_KEYS[reason])} ${limitText(reason, next[LIMIT_KEYS[reason]])}` : '';
    return { label: `${budgetText('budget.extend.by', { n: size })}${lead}`, hint: detail, disabled: blocked, run: () => run(size) };
  });
}

function plannedCount(card: WorkCard): number {
  return card.verify ? card.verify.filter(item => item.status === 'planned').length : 0;
}

function incompleteOf(card: WorkCard | undefined): boolean {
  return Boolean(card && ((card.targets?.unknown ?? 0) > 0 || plannedCount(card) > 0));
}

/**
 * Hide closed budgets entirely when work ends.
 * Show a warning bar and card when paused, only the card during automatic continuation of remaining work. Otherwise hide both here and show the card in the answer's task row.
 */
function visibleParts(budget: RequestBudget | undefined): { bar: boolean; card: boolean } | null {
  if (!budget) return null;
  if (budget.state === 'closed') return null;
  const card = Boolean(budget.card);
  if (budget.state === 'halted') return { bar: true, card };
  return card && budget.autoContinue && !budget.autoContinue.stopped ? { bar: false, card: true } : null;
}

/**
 * Only build and command segments have titles, including the command delegation count.
 * When full is false (compact, unpaused), return tool and retry counts in the title and keep only failures at the end.
 */
function usageParts(budget: RequestBudget, full: boolean): { parts: { text: string; title?: string }[]; title?: string } {
  // logic/budget-display.ts determines types, order and limits for both desktop and phone. Format text here.
  const display = budgetDisplayParts(budget, full, Date.now());
  const parts = display.parts.map(part => (part.kind === 'commands'
    ? { text: partText(part), title: budgetText('budget.counter.commandsHint') }
    : { text: partText(part) }));
  return full ? { parts } : { parts, title: display.hints.map(partText).join(' · ') };
}

/** Format one segment. Unlimited budgets omit the cap. Show usage with an unlimited label in place of the limit. */
function partText(part: BudgetPart): string {
  const cap = (value: string) => (part.limit === undefined ? ` / ${budgetText('budget.bar.unlimited')}` : `/${value}`);
  switch (part.kind) {
    case 'time': return `${budgetText('budget.counter.time')} ${part.limit === undefined ? budgetText('budget.bar.minutes', { n: part.used }) : part.used}${cap(budgetText('budget.bar.minutes', { n: part.limit ?? 0 }))}`;
    case 'delegations': case 'commands': case 'reviews': case 'checks':
      return `${budgetText(SHORT_KEYS[part.kind])} ${part.used}${cap(budgetText(UNIT_KEYS[part.kind], { n: part.limit ?? 0 }))}`;
    case 'tools': return budgetText('budget.bar.tools', { n: part.used });
    case 'failures': return budgetText('budget.bar.failures', { n: part.used });
    case 'retries': return budgetText('budget.bar.retries', { n: part.used });
  }
}

const SHORT_KEYS = { delegations: 'budget.short.delegations', commands: 'budget.short.commands', reviews: 'budget.short.reviews', checks: 'budget.short.checks' } as const;
const UNIT_KEYS = { delegations: 'budget.unit.delegations', commands: 'budget.unit.commands', reviews: 'budget.unit.reviews', checks: 'budget.unit.checks' } as const;

/** Format a paused limit with units, using minutes for time. */
function limitText(reason: BudgetCounter, n: number): string {
  return reason === 'time' ? budgetText('budget.bar.minutes', { n }) : budgetText(UNIT_KEYS[reason], { n });
}

/** Separate usage segments with ' · '. In compact mode attach tool and retry details to the element itself. */
function usageOf(budget: RequestBudget, full: boolean, className: string): HTMLElement {
  const { parts, title } = usageParts(budget, full);
  const usage = node('div', className);
  if (title) usage.title = title;
  parts.forEach((part, index) => {
    if (index > 0) usage.append(' · ');
    const span = node('span', 'budget-part', part.text);
    if (part.title) span.title = part.title;
    usage.append(span);
  });
  return usage;
}

/** Display elapsed runtime plus the current interval since activeSince in minutes. Update only on render without a timer. */
function shownMinutes(budget: RequestBudget): number {
  return budgetShownMinutes(budget, Date.now());
}

/** Expand paused or incomplete tasks by default and collapse completed ones. */
function collapsedOf(sessionId: string, budget: RequestBudget): boolean {
  const chosen = cardFolds.get(sessionId);
  if (chosen !== undefined) return chosen;
  if (budget.state === 'halted') return false;
  // Collapse in compact mode and expand in detailed mode. Incomplete status stays visible in the header. The fold render key applies changes next render.
  const level = answerDetail();
  if (level === 'simple') return true;
  if (level === 'full') return false;
  return !incompleteOf(budget.card);
}

async function decide(sessionId: string, budgetId: string, choice: 'extend' | 'end', size?: BudgetSize): Promise<void> {
  if (deciding.has(budgetId)) return;
  deciding.add(budgetId);
  scheduleRender();
  try {
    await window.lair.request({ kind: 'budget-decide', sessionId, budgetId, choice, ...(choice === 'extend' && size !== undefined ? { size } : {}) });
  } catch (reason) {
    toast(budgetText('budget.error.decide', { reason: messageOf(reason) }), 5000);
  } finally {
    await refreshAllAndWait();
    deciding.delete(budgetId);
    scheduleRender();
  }
}

function toggleCard(sessionId: string, budget: RequestBudget): void {
  // Compute current state before deletion or toggling always yields the inverse default.
  const next = !collapsedOf(sessionId, budget);
  cardFolds.delete(sessionId);
  cardFolds.set(sessionId, next);
  if (cardFolds.size > CARD_FOLDS_MAX) cardFolds.delete(cardFolds.keys().next().value as string);
  scheduleRender();
}

function listOf(className: string, items: readonly string[]): HTMLElement {
  const list = node('ul', className);
  for (const item of items) list.append(node('li', '', item));
  return list;
}

function fieldOf(label: string, body: HTMLElement | string): HTMLElement {
  const field = node('div', 'budget-card-field');
  field.append(node('div', 'budget-card-label', label));
  field.append(typeof body === 'string' ? node('div', 'budget-card-text', body) : body);
  return field;
}

function verifyStateText(status: 'planned' | 'done' | 'skipped'): string {
  if (status === 'done') return budgetText('budget.card.verifyDone');
  if (status === 'skipped') return budgetText('budget.card.verifySkipped');
  return budgetText('budget.card.verifyPlanned');
}

function cardOf(sessionId: string, budget: RequestBudget, card: WorkCard, collapsed: boolean): HTMLElement {
  const incomplete = incompleteOf(card);
  const root = node('div', `budget-card${incomplete ? ' is-incomplete' : ''}${collapsed ? ' is-collapsed' : ''}`);
  const head = node('button', 'budget-card-head');
  head.type = 'button';
  head.setAttribute('aria-expanded', String(!collapsed));
  head.title = budgetText(collapsed ? 'budget.card.expand' : 'budget.card.collapse');
  head.innerHTML = icon('caret-right', 12, 'budget-card-caret');
  head.append(node('span', 'budget-card-title', budgetText('budget.card.title')));
  head.addEventListener('click', () => toggleCard(sessionId, budget));
  root.append(head);
  if (collapsed) return root;
  const body = node('div', 'budget-card-body');
  body.append(fieldOf(budgetText('budget.card.deliverable'), card.deliverable));
  if (card.done.length) body.append(fieldOf(budgetText('budget.card.done'), listOf('budget-card-list', card.done)));
  const openVerify = card.verify ?? [];
  if (openVerify.length) {
    const list = node('ul', 'budget-card-list');
    for (const item of openVerify) {
      const row = node('li', `budget-verify is-${item.status}`);
      row.append(node('span', 'budget-verify-state', verifyStateText(item.status)), node('span', 'budget-verify-label', item.label));
      list.append(row);
    }
    body.append(fieldOf(budgetText('budget.card.verify'), list));
  }
  if (card.targets) {
    const { confirmed, candidate, unknown } = card.targets;
    const line = budgetText('budget.card.targets', { confirmed, candidate, unknown });
    body.append(node('div', 'budget-card-text', card.targets.note ? `${line} — ${card.targets.note}` : line));
  }
  if (card.conflicts?.length) body.append(fieldOf(budgetText('budget.card.conflicts'), listOf('budget-card-list', card.conflicts)));
  root.append(body);
  return root;
}

const cardHomes = new WeakMap<Session['turns'], { card: WorkCard; turnId: string | undefined }>();

/**
 * Card for this turn's task row. Hide before the turn that wrote it even when an earlier request shares the budget.
 * If the writing turn is absent (another session or older card), start at the last turn present when written.
 */
export function turnWorkCard(session: Session, turn: Turn): WorkCard | null {
  const budget = session.budget;
  const card = budget?.card;
  if (!card || !turn.budget || turn.budget.budgetId !== budget.id) return null;
  if (turn.createdAt > card.updatedAt || (card.by?.sessionId === session.id && card.by.turnId === turn.id)) return card;
  if (card.by?.sessionId === session.id) return null;
  let home = cardHomes.get(session.turns);
  // Called per turn each render. Locate the card's turn only once per turn list and card.
  if (home?.card !== card) {
    let turnId: string | undefined;
    for (const item of session.turns) if (item.createdAt <= card.updatedAt && item.budget?.budgetId === budget.id) turnId = item.id;
    cardHomes.set(session.turns, home = { card, turnId });
  }
  return home.turnId === turn.id ? card : null;
}

/** Read-only deliverables, completion criteria and verification plan in the compact answer's task row. Return null for another request's budget. */
export function workCardDetail(session: Session, turn: Turn): HTMLElement | null {
  const card = turnWorkCard(session, turn);
  const budget = session.budget;
  if (!card || !budget) return null;
  // Avoid duplicating a card already shown above during pause or automatic continuation.
  if (visibleParts(budget)?.card) return null;
  const root = node('div', 'budget-card');
  const body = node('div', 'budget-card-body');
  body.append(fieldOf(budgetText('budget.card.deliverable'), card.deliverable));
  if (card.done.length) body.append(fieldOf(budgetText('budget.card.done'), listOf('budget-card-list', card.done)));
  if (card.verify?.length) {
    const list = node('ul', 'budget-card-list');
    for (const item of card.verify) {
      const row = node('li', 'budget-verify-row');
      row.append(node('span', 'budget-verify-state', verifyStateText(item.status)), node('span', 'budget-verify-label', item.label));
      list.append(row);
    }
    body.append(fieldOf(budgetText('budget.card.verify'), list));
  }
  if (card.conflicts?.length) body.append(fieldOf(budgetText('budget.card.conflicts'), listOf('budget-card-list', card.conflicts)));
  root.append(body);
  return root;
}

/** Center and briefly highlight the delegation card in this pane. Wait up to five seconds for rendering. */
function jumpToDelegation(pane: Pane, delegationId: string): void {
  const deadline = Date.now() + 5000;
  let opened = false;
  const tryJump = () => {
    const find = () => pane.host?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(`delegation:${delegationId}`)}"]`);
    // The card's request may be parked far from the viewport.
    const item = paneSession(pane)?.delegations?.find(entry => entry.id === delegationId);
    if (item) reviveTurns(pane, [item.turnId]);
    let card = find();
    // Successful delegations sit in a collapsed group. If missing, expand once and retry without importing delegation.ts.
    if (!card && !opened) {
      const bundle = pane.host?.querySelector<HTMLElement>(`.ld-bundle[data-delegation-ids~="${CSS.escape(delegationId)}"]`);
      if (bundle) {
        opened = true;
        if (bundle.getAttribute('aria-expanded') === 'false') bundle.click();
        card = find();
      }
    }
    if (!card) { if (Date.now() < deadline) window.setTimeout(tryJump, 60); return; }
    pane.follow = false;
    card.scrollIntoView({ block: 'center' });
    flashMessage(card);
  };
  window.setTimeout(tryJump, 0);
}

/** Last visited paused delegation index in memory per budget. One value per budget needs no separate cap. */
const stoppedCursor = new Map<string, number>();

/**
 * Advance on each paused delegation link click, never during render. Look up the owning session in the snapshot's attention items.
 * Default to this pane's session. Scroll locally or open the other session before scrolling.
 */
function goToStopped(pane: Pane, sessionId: string, budget: RequestBudget): void {
  const ids = budget.halt?.stoppedDelegationIds ?? [];
  if (!ids.length) return;
  const index = ((stoppedCursor.get(budget.id) ?? -1) + 1) % ids.length;
  stoppedCursor.set(budget.id, index);
  const delegationId = ids[index];
  const owner = app.snapshot?.attention.find(item => item.delegationId === delegationId)?.sessionId || sessionId;
  if (owner === paneSession(pane)?.id) { jumpToDelegation(pane, delegationId); return; }
  if (!sessionExists(owner)) return;
  jumpToDelegation(revealSession(owner), delegationId);
  scheduleRender();
}

/** True while this pane's session budget counts time, keeping the existing panes.ts clock running. */
export function budgetClockNeeded(pane: Pane): boolean {
  if (pane.terminal || pane.showingNew) return false;
  return Boolean(paneSession(pane)?.budget?.activeSince);
}

function barOf(pane: Pane, sessionId: string, budget: RequestBudget): HTMLElement {
  const halted = budget.state === 'halted';
  const root = node('div', `budget-bar${halted ? ' is-halted' : ''}`);
  if (!halted) { root.append(usageOf(budget, false, 'budget-usage')); return root; }
  const reason = budget.halt?.reason;
  const stopped = budget.halt?.stoppedDelegationIds.length ?? 0;
  const info = node('div', 'budget-halt');
  info.setAttribute('role', 'status');
  if (reason) info.append(node('span', 'budget-halt-title', budgetText('budget.halt.title', { counter: budgetText(COUNTER_KEYS[reason]) })));
  if (stopped > 0) {
    // Advance to the next paused delegation card on click. Read snapshot attention items directly to avoid a circular attention.ts import.
    const link = node('button', 'budget-halt-stopped budget-halt-link', budgetText('budget.halt.stopped', { n: stopped }));
    link.type = 'button';
    link.addEventListener('click', () => goToStopped(pane, sessionId, budget));
    info.append(link);
  }
  root.append(info);
  // Show reason and usage, then extended limit, then continue or finish. Explain timeout only for time limits.
  root.append(usageOf(budget, true, 'budget-usage'));
  if (reason) root.append(node('div', 'budget-halt-after', budgetText('budget.halt.after', { limit: limitText(reason, extendedLimits(budget, 1)[LIMIT_KEYS[reason]]) })));
  if (reason === 'time') root.append(node('div', 'budget-halt-overrun', budgetText('budget.halt.overrun')));
  const busy = deciding.has(budget.id);
  const blocked = inputOpen() ? '' : inputBlockReason();
  const actions = node('div', 'budget-actions');
  for (const choice of ['extend', 'end'] as const) {
    const button = node('button', `budget-action${choice === 'extend' ? ' is-primary' : ''}`, budgetText(choice === 'extend' ? 'budget.action.extend' : 'budget.action.end'));
    button.type = 'button';
    button.disabled = busy || blocked !== '';
    if (blocked) button.title = blocked;
    if (choice === 'extend') {
      // Build extension options (1, 2, 4 or 8 units or unlimited) from the budget at open time. closeContextMenuIn closes on redraw.
      button.setAttribute('aria-haspopup', 'menu');
      button.addEventListener('click', () => {
        openContextMenu([extendItems(budget, undefined, size => { void decide(sessionId, budget.id, 'extend', size); })], button, { title: budgetText('budget.extend.title') });
      });
    } else button.addEventListener('click', () => { void decide(sessionId, budget.id, choice); });
    actions.append(button);
  }
  root.append(actions);
  return root;
}

function clearStrip(strip: HTMLElement): void {
  if (strip.dataset.budgetKey === undefined && strip.classList.contains('hidden')) return;
  closeContextMenuIn(strip);
  strip.replaceChildren();
  delete strip.dataset.budgetKey;
  delete strip.dataset.sessionId;
  strip.classList.add('hidden');
}

/**
 * Render the bar and card on every full or partial renderPane call. Clear and hide for terminals, new sessions or empty content.
 * No subscriptions or timers need cleanup. Everything disappears with the pane.
 */
export function renderBudgetBar(pane: Pane, host: HTMLElement): void {
  const strip = host.querySelector<HTMLElement>('[data-role="pane-budget"]');
  if (!strip) return;
  const session = pane.terminal || pane.showingNew ? null : paneSession(pane);
  const budget = session?.budget;
  if (!session || !budget || !visibleParts(budget)) {
    drawnObjects.delete(strip);
    clearStrip(strip);
    return;
  }
  const parts = visibleParts(budget);
  if (!parts) { clearStrip(strip); return; }
  const collapsed = collapsedOf(session.id, budget);
  // Ignore time and usage changes when usage is hidden (unlimited card only). Replacing the card each minute closed open menus.
  const usageShown = parts.bar;
  const fold = `${collapsed}|${deciding.has(budget.id)}|${uiLocale()}|${inputOpen()}|${usageShown ? shownMinutes(budget) : ''}`;
  const shown = !strip.classList.contains('hidden');
  // Skip comparison for identical references and view values. Compare JSON once for new objects and preserve the DOM if unchanged.
  if (shown && drawnObjects.get(strip) === budget && strip.dataset.budgetFold === fold) return;
  const key = JSON.stringify([session.id, fold, usageShown ? budget : { ...budget, used: undefined, activeSince: undefined }]);
  if (shown && strip.dataset.budgetKey === key) { drawnObjects.set(strip, budget); return; }
  closeContextMenuIn(strip);
  const children: HTMLElement[] = [];
  if (parts.bar) children.push(barOf(pane, session.id, budget));
  if (parts.card && budget.card) children.push(cardOf(session.id, budget, budget.card, collapsed));
  strip.replaceChildren(...children);
  strip.dataset.budgetKey = key;
  strip.dataset.budgetFold = fold;
  strip.dataset.sessionId = session.id;
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', budgetText('budget.card.title'));
  strip.classList.remove('hidden');
  drawnObjects.set(strip, budget);
  menuState.set(strip, { sessionId: session.id, budget, halted: budget.state === 'halted', hasCard: Boolean(budget.card), collapsed });
}

/** Right-click actions registered by context-menu-lists.ts. Use only precomputed render data and existing screen actions. */
export function budgetMenuGroups(el: Element): MenuGroup[] | null {
  const strip = el.closest<HTMLElement>('.pane-budget');
  const state = strip ? menuState.get(strip) : undefined;
  if (!state) return null;
  const groups: MenuGroup[] = [];
  if (state.halted) {
    const blocked = inputOpen() ? undefined : inputBlockReason();
    groups.push(
      extendItems(state.budget, blocked, size => { void decide(state.sessionId, state.budget.id, 'extend', size); }),
      [{ label: budgetText('budget.action.end'), disabled: blocked, run: () => { void decide(state.sessionId, state.budget.id, 'end'); } }],
    );
  }
  if (state.hasCard) {
    groups.push([{ label: budgetText(state.collapsed ? 'budget.card.expand' : 'budget.card.collapse'), run: () => toggleCard(state.sessionId, state.budget) }]);
  }
  return groups.length ? groups : null;
}
