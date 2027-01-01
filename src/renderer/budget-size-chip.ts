// The composer's single-unit budget chip matches the chips beside the model button.
// Click or right-click for 1, 2, 4 or 8 units or unlimited. Store the choice only in the pane's composer state (budgetChoice in state.ts).
// At send time composer.ts freezes it in PendingSend. For open budgets each row shows the resulting cap or "No change".
// renderComposer calls this on each input, so leave the DOM untouched for unchanged values. The synchronous menu provider only multiplies snapshot values.
// Hide when both default and selection are unlimited.
import { t } from '../shared/i18n/budget.js';
import { uiLocale } from '../shared/i18n/core.js';
import { BUDGET_COUNT_KEYS, BUDGET_SIZES, DEFAULT_BUDGET, type BudgetLimits, type BudgetSize, type RequestBudget } from '../shared/request-budget.js';
import type { SessionView as Session } from '../shared/contracts.js';
import { openContextMenu, registerContextMenu, type MenuGroup } from './context-menu.js';
import { app, budgetChoiceKey, budgetChoiceOf, defaultBudgetSize, focusedPane, paneSession, scheduleRender, setBudgetChoice } from './state.js';
import { inputOpen, } from './view-only.js';

const CHIP_ID = 'budget-size-chip';
let chip: HTMLButtonElement | null = null;
let renderedKey = '';

const LIMIT_KEYS = ['timeMinutes', ...BUDGET_COUNT_KEYS] as const;

function sizeName(size: BudgetSize): string {
  return size === 'unlimited' ? t('budget.size.unlimited') : t('budget.size.bundles', { n: size });
}

function detailOf(limits: BudgetLimits): string {
  return t('budget.size.detail', { minutes: limits.timeMinutes, delegations: limits.delegations, commands: limits.commands, reviews: limits.reviews, checks: limits.checks });
}

/** Conversation budget (open or halted), or undefined if closed or absent. */
function openBudget(session: Session | null): RequestBudget | undefined {
  const budget = session?.budget;
  // Treat halted as no open budget because the next message opens a new one.
  return budget?.state === 'open' ? budget : undefined;
}

/** Row values for an open budget show the resulting cap per item, max(current, size × one unit), or "No change" if unchanged. */
function rowDetail(size: BudgetSize, unit: BudgetLimits, open: RequestBudget | undefined): string {
  if (open?.unlimited) return t('budget.size.unchanged');
  if (size === 'unlimited') return '';
  if (open && size === 1) return t('budget.size.unchanged');
  if (!open) return detailOf({ timeMinutes: unit.timeMinutes * size, delegations: unit.delegations * size, commands: unit.commands * size, reviews: unit.reviews * size, checks: unit.checks * size });
  const next = { ...open.limits };
  let changed = false;
  for (const key of LIMIT_KEYS) {
    const raised = unit[key] * size;
    if (raised > next[key]) { next[key] = raised; changed = true; }
  }
  return changed ? detailOf(next) : t('budget.size.unchanged');
}

function sessionOf(): { key: string; session: Session | null; locked: boolean } | null {
  const pane = focusedPane();
  if (pane.terminal) return null;
  const session = pane.showingNew ? null : paneSession(pane);
  const locked = session ? app.sending.has(session.id) || app.pending.has(session.id) : app.creating;
  return { key: budgetChoiceKey(pane), session, locked };
}

/** Click and right-click share the same menu items. */
function menuGroups(): MenuGroup[] | null {
  const now = sessionOf();
  if (!now || now.locked || !chip || chip.classList.contains('hidden')) return null;
  const unit = app.snapshot?.budgetUnit ?? DEFAULT_BUDGET;
  const open = openBudget(now.session);
  const chosen = budgetChoiceOf(now.key);
  const hint = t('budget.size.hint');
  return [BUDGET_SIZES.map(size => {
    const detail = rowDetail(size, unit, open);
    const name = sizeName(size);
    return { label: detail ? `${name} · ${detail}` : name, checked: size === chosen, hint,
      run: () => { setBudgetChoice(now.key, size); scheduleRender(); } };
  })];
}

function openMenu() {
  if (!chip) return;
  const groups = menuGroups();
  if (groups) openContextMenu(groups, chip, { title: t('budget.size.title') });
}

/**
 * Register the chip context menu and return a disposer. composer.ts removes the previous registration when rebinding.
 * Match by selector alone because the chip is created on first render.
 */
export function wireBudgetSizeChip(): () => void {
  return registerContextMenu({ selector: `#${CHIP_ID}`, longPress: true, build: () => menuGroups() });
}

/**
 * Chip beside the model button. model-picker.ts passes the last existing chip as anchor. The caller sets hidden for states such as terminal or loading.
 * Hide on screens where the composer is closed.
 */
export function renderBudgetSizeChip(anchor: HTMLElement, hidden: boolean) {
  if (!chip) {
    chip = document.createElement('button');
    chip.type = 'button';
    chip.id = CHIP_ID;
    chip.className = 'composer-mode-chip hidden';
    chip.setAttribute('aria-haspopup', 'menu');
    chip.addEventListener('click', event => {
      event.stopPropagation();
      openMenu();
    });
    anchor.after(chip);
  }
  const now = hidden ? null : sessionOf();
  const canShow = Boolean(now) && inputOpen();
  const base = defaultBudgetSize();
  const choice = canShow ? budgetChoiceOf(now!.key) : base;
  const shown = canShow && !(choice === 'unlimited' && base === 'unlimited');
  const locked = shown && now!.locked;
  // Key only on values affecting chip text and state, including the default size setting. Rebuild rows when opening the menu.
  const key = shown ? [choice, base, locked, uiLocale()].join('|') : 'hidden';
  if (key === renderedKey && chip.isConnected) return;
  renderedKey = key;
  if (!shown) {
    if (!chip.classList.contains('hidden')) chip.classList.add('hidden');
    return;
  }
  chip.classList.remove('hidden');
  chip.classList.toggle('is-warn', choice !== base);
  chip.disabled = locked;
  const text = t('budget.size.chip', { size: sizeName(choice) });
  chip.textContent = text;
  const title = `${t('budget.size.title')} · ${t('budget.size.hint')}`;
  chip.title = title;
  chip.setAttribute('aria-label', `${text}. ${title}`);
}
