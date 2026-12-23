// UI for app actions invoked through AI tools, including approval cards, attention list entries,
// activity below replies, request origins above bubbles, context menu registration and the tool list in app instructions.
// Use the existing lair-approval card structure. chat.ts sends replies via respond-approval.
import type { AppActionPlanCard, AppActionPlanStep, Approval, Turn } from '../shared/contracts.js';
import { closeContextMenuIn, registerContextMenu, type MenuGroup } from './context-menu.js';
import { approvalStatusEl } from './approval-result.js';
import { icon } from './icon-render.js';
import { answeredElsewhere } from './remote-settings.js';
import { app, openSession, sessionExists } from './state.js';
import { node } from './util.js';
import { appActionName, appActionTitle, knownLabel } from './app-action-title.js';
import { t } from '../shared/i18n/app-actions.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { wireLocal, type WireText } from '../shared/i18n/wire.js';

/**
 * Open the add-project picker. Importing projects.ts here changes startup order (projects → settings-view → … → chat → remote-settings).
 * That lets remote-settings use the settings registry before the view is ready, preventing startup. app.ts injects the picker at startup.
 */
let projectPicker: (() => void) | undefined;
export function setProjectPicker(open: () => void): void { projectPicker = open; }

/** Maximum target names shown in a card list before the remaining count. */
const TARGETS_SHOWN = 8;
/** Add an N more button for omitted items. Clicking expands them within the same list. */
function moreItem(list: HTMLElement, rest: number, build: () => HTMLElement[]): void {
  if (rest <= 0) return;
  const item = node('li', 'laa-more');
  const button = node('button', 'laa-more-button', t('appActions.targets.more', { n: rest }));
  button.type = 'button';
  button.addEventListener('click', () => item.replaceWith(...build()));
  item.append(button);
  list.append(item);
}
/** Only look up conversations by title for actions whose names contain this word and whose targets may be titles. */
const SESSION_ACTION = /session|send|chat/;
/** Default detail line count (matching the CSS height of .laa-details-text.is-clamped) and character threshold for long lines. */
const DETAILS_LINES = 6;
const DETAILS_LONG = 480;

/** Render ordered source and outgoing text fragments in the current UI language as in chat.ts approvalDetailsText. */
function drawParts(parts: ReadonlyArray<string | WireText>): string {
  return parts.map(part => typeof part === 'string' ? part : wireLocal(part, '')).join('');
}

/** cancel stops a running plan. The backend accepts it only for running plan cards. */
type Decision = 'accept' | 'decline' | 'cancel';
/** Maximum preview lines per plan step. The backend truncates each line to 300 characters. */
const PREVIEW_LINES = 8;
/** Maximum past conversations shown on a chain card. The backend includes only the last eight. */
const CHAIN_PATH_SHOWN = 8;

export interface AppActionCardOptions {
  busy: boolean;
  error?: string;
  /** Replies are unavailable while stopping, after completion, in blocked panes or on read-only connections. */
  disabled: boolean;
  respond: (decision: Decision) => void;
}

/** Look up the readable action label by full channel.kind, then final kind, falling back to the raw action name. */
function actionLabel(approval: Pick<Approval, 'appAction'>): string {
  const action = approval.appAction?.action ?? '';
  if (!action) return approval.appAction?.title ?? '';
  return appActionName(action) ?? action;
}

/**
 * Show actual arguments in monospace, preserving line breaks and initially showing at most six lines.
 * Toggle overflow with Show more. Clicks only change a class, with no timers or observers.
 */
function detailsBlock(text: string, whole = false): HTMLElement {
  const box = node('div', 'laa-details');
  const body = node('pre', whole ? 'laa-details-text' : 'laa-details-text is-clamped', text);
  box.append(body);
  if (!whole && (text.split('\n').length > DETAILS_LINES || text.length > DETAILS_LONG)) {
    const toggle = node('button', 'btn btn-ghost laa-details-toggle', t('appActions.details.more'));
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.addEventListener('click', event => {
      event.stopPropagation();
      const open = body.classList.toggle('is-clamped') === false;
      toggle.textContent = t(open ? 'appActions.details.less' : 'appActions.details.more');
      toggle.setAttribute('aria-expanded', String(open));
    });
    box.append(toggle);
  }
  return box;
}

// app-action-title.ts shares names and titles with activity rows without circular imports. Re-export for existing imports.
export { appActionName, appActionTitle };

/** Return the warning only if appActions.warn.<name> exists for the full action name, otherwise undefined. */
function actionWarning(action: string): string | undefined {
  if (!action) return undefined;
  return t.plain(`appActions.warn.${action}`) ?? undefined;
}

/**
 * Approval cards and the attention list share rows for action, target, new value and undo.
 * Plan and chain cards add step names and counts. Pass false for withSteps on plan cards because they render a separate step table.
 */
export function appActionFields(approval: Pick<Approval, 'appAction'>, withSteps = true): HTMLElement {
  const info = approval.appAction;
  const fields = node('dl', 'lair-approval-fields laa-fields');
  const add = (label: string, value: Node) => {
    const dd = node('dd');
    dd.append(value);
    fields.append(node('dt', '', label), dd);
  };
  // Skip the action row if the title already gives its readable name. Always include it for plans with AI-assigned titles.
  if (!knownLabel(approval) || info?.plan) add(t('appActions.field.action'), document.createTextNode(actionLabel(approval)));
  if (withSteps && info?.plan?.steps.length) {
    const list = node('ol', 'laa-plan-names');
    const steps = info.plan.steps;
    const stepItem = (index: number) => node('li', '', t('appActions.plan.stepLine', { n: index + 1, title: steps[index].title }));
    steps.slice(0, TARGETS_SHOWN).forEach((_step, index) => list.append(stepItem(index)));
    moreItem(list, steps.length - TARGETS_SHOWN, () => steps.slice(TARGETS_SHOWN).map((_step, index) => stepItem(TARGETS_SHOWN + index)));
    add(t('appActions.plan.field.steps'), list);
  }
  const chain = info?.chain;
  if (chain) {
    add(t('appActions.field.chainCount'), document.createTextNode(t('appActions.chain.count', { count: chain.count, limit: chain.limit })));
    add(t('appActions.field.chainExtend'), document.createTextNode(t('appActions.chain.extend', { n: chain.extend })));
    if (chain.path.length) {
      const list = node('ul', 'laa-targets');
      for (const name of chain.path.slice(-CHAIN_PATH_SHOWN)) list.append(node('li', '', name));
      add(t('appActions.field.chainPath'), list);
    }
    if (chain.next) add(t('appActions.field.chainNext'), node('span', 'laa-chain-next', chain.next));
  }
  if (info?.targets?.length) {
    const list = node('ul', 'laa-targets');
    const targetItem = (name: string) => {
      const item = node('li');
      item.append(node('code', '', name));
      return item;
    };
    const targets = info.targets;
    for (const name of targets.slice(0, TARGETS_SHOWN)) list.append(targetItem(name));
    moreItem(list, targets.length - TARGETS_SHOWN, () => targets.slice(TARGETS_SHOWN).map(targetItem));
    add(t('appActions.field.targets'), list);
  }
  if (info?.change) {
    const from = info.change.fromI18n ? drawParts(info.change.fromI18n) : info.change.from;
    const to = info.change.toI18n ? drawParts(info.change.toI18n) : info.change.to;
    const change = node('code', 'laa-change', `${from} → ${to}`);
    add(t('appActions.field.change'), change);
  }
  // Collapse raw name/value arguments after the readable title, target and new value as on command approval cards.
  if (info?.details) {
    const folded = node('details', 'laa-args');
    // The full-access description is initial consent text. Never collapse or clamp it. Also show the remote device revocation count without expansion.
    const consent = info.action === 'request.set-new-chat-approval' || info.action === 'app.remote-device-revoke-all';
    folded.open = consent;
    folded.append(node('summary', '', t('appActions.details.more')), detailsBlock(info.detailsI18n ? drawParts(info.detailsI18n) : info.details, consent));
    add(t('appActions.field.details'), folded);
  }
  // Mark only actions the app defines as irreversible. Omit the row when undo behavior is unknown to avoid labeling actions such as renames irreversible.
  if (info?.irreversible === true) add(t('appActions.field.undo'), document.createTextNode(t('appActions.undo.none')));
  else if (info?.undo) add(t('appActions.field.undo'), document.createTextNode(wireLocal(info.undoI18n, info.undo)));
  return fields;
}

/** Warn if the AI read external web content during this request. Otherwise return null. */
export function appActionExternalNote(approval: Pick<Approval, 'appAction'>): HTMLElement | null {
  return approval.appAction?.external ? node('p', 'lair-approval-note laa-external', t('appActions.external')) : null;
}

/**
 * Find the unique local conversation ID whose title exactly matches the target, once at render time, for pending approvals only, checking the first three targets.
 * Menu opening only reads this value. Return an empty string for zero or multiple matches.
 */
function targetSessionId(approval: Approval): string {
  const info = approval.appAction;
  if (!info?.targets?.length || !app.snapshot || !SESSION_ACTION.test(info.action)) return '';
  let found = '';
  for (const name of info.targets.slice(0, 3)) {
    const matches = app.snapshot.sessions.filter(item => item.title === name);
    if (matches.length !== 1) return '';
    if (found && found !== matches[0].id) return '';
    found = matches[0].id;
  }
  return found;
}

function statusEl(approval: Approval, options: AppActionCardOptions): HTMLElement {
  if (options.busy) return approvalStatusEl('pending', chatText('chat.approval.responding'), '');
  const elsewhere = approval.status === 'accepted' || approval.status === 'declined' ? answeredElsewhere(approval) : null;
  return approvalStatusEl(approval.status, chatText(`chat.approval.status.${approval.status}`), elsewhere ? chatText('chat.approval.elsewhereOnly', { device: elsewhere }) : '');
}

/**
 * Pending app approvals show fields, warnings and allow/deny controls. Allowed, denied or expired cards collapse to a header with fields in details.
 * The context menu uses data-decision to click the same buttons.
 */
export function appActionCard(approval: Approval, options: AppActionCardOptions): HTMLElement {
  ensureContextMenus();
  if (approval.appAction?.action === 'plan' && approval.appAction.plan) return planCard(approval, approval.appAction.plan, options);
  const chain = Boolean(approval.appAction?.chain) && approval.appAction?.action === 'chain.continue';
  const pending = approval.status === 'pending';
  const card = node('section', `lair-approval laa-card is-${approval.status}`);
  // Jump directly from the attention list to this approval card.
  card.dataset.approvalId = approval.id;
  card.dataset.appAction = approval.appAction?.action ?? '';
  if (chain) card.dataset.kind = 'chain';
  card.setAttribute('aria-label', t('appActions.card.aria'));
  if (options.busy) card.dataset.busy = 'true';
  if (pending) {
    const target = targetSessionId(approval);
    if (target) card.dataset.targetSession = target;
  }
  const head = node('div', 'lair-approval-head');
  head.insertAdjacentHTML('beforeend', `<span class="lair-approval-icon" aria-hidden="true">${icon('shield-check', 14)}</span>`);
  head.append(node('span', 'lair-approval-title', appActionTitle(approval)));
  head.append(statusEl(approval, options));
  card.append(head);
  if (pending) card.append(appActionFields(approval));
  else {
    const details = node('details', 'lair-approval-details');
    details.append(node('summary', '', chatText('chat.approval.details')), appActionFields(approval));
    card.append(details);
  }
  const warning = pending ? actionWarning(approval.appAction?.action ?? '') : undefined;
  if (warning) card.append(node('p', 'lair-approval-note laa-warn', warning));
  const external = pending ? appActionExternalNote(approval) : null;
  if (external) card.append(external);
  if (options.error) { const notice = node('p', 'lair-inline-error', options.error); notice.setAttribute('role', 'alert'); card.append(notice); }
  if (pending) {
    const actions = node('div', 'lair-approval-actions');
    for (const decision of ['accept', 'decline'] as const) {
      const label = chain ? t(decision === 'accept' ? 'appActions.chain.continue' : 'appActions.chain.stop')
        : chatText(decision === 'accept' ? 'chat.approval.allowOnce' : 'chat.approval.deny');
      const button = node('button', decision === 'accept' ? 'btn btn-primary' : 'btn btn-ghost', label);
      button.type = 'button';
      button.dataset.decision = decision;
      button.disabled = options.busy || options.disabled;
      button.addEventListener('click', () => { if (!button.disabled) options.respond(decision); });
      actions.append(button);
    }
    card.append(actions);
  } else if (approval.status === 'expired') {
    card.append(node('p', 'lair-approval-note', chatText('chat.approval.expiredNote')));
  }
  return card;
}

// ---- Multi-step plan cards ----

/** One step row. patchPlanCards rebuilds and replaces only this row when its status or result changes. */
function stepRow(step: AppActionPlanStep, index: number): HTMLElement {
  const row = node('li', `laa-step is-${step.status}${step.problem ? ' has-problem' : ''}`);
  row.dataset.status = step.status;
  row.dataset.result = step.result ?? '';
  const head = node('div', 'laa-step-head');
  head.append(node('span', 'laa-step-no', String(index + 1)), node('span', 'laa-step-title', step.title));
  if (step.target) head.append(node('code', 'laa-step-target', step.target));
  if (step.irreversible) head.append(node('span', 'laa-badge', t('appActions.plan.irreversible')));
  if (step.status !== 'pending') {
    head.append(node('span', `laa-badge laa-step-status${step.status === 'failed' ? ' is-failed' : ''}`, t(`appActions.plan.step.${step.status}`)));
  }
  row.append(head);
  if (step.preview?.length) {
    const lines = node('ul', 'laa-step-preview');
    const shown = step.previewI18n && step.previewI18n.length === step.preview.length ? step.previewI18n.map(drawParts) : step.preview;
    for (const line of shown.slice(0, PREVIEW_LINES)) lines.append(node('li', '', line));
    row.append(lines);
  }
  const warning = step.status === 'pending' ? actionWarning(step.action) : undefined;
  if (warning) row.append(node('p', 'laa-step-problem', warning));
  if (step.problem) row.append(node('p', 'laa-step-problem', wireLocal(step.problemI18n, step.problem)));
  if (step.result) row.append(node('p', 'laa-step-result', wireLocal(step.resultI18n, step.result)));
  return row;
}

/** Show M of N steps completed while running, then completed, failed and skipped counts when finished or stopped. */
function planCountsText(plan: AppActionPlanCard): string {
  let done = 0, failed = 0, left = 0;
  for (const step of plan.steps) {
    if (step.status === 'done') done++;
    else if (step.status === 'failed') failed++;
    else if (step.status === 'skipped' || step.status === 'not-run') left++;
  }
  if (plan.state === 'running') return t('appActions.plan.progress', { done, total: plan.steps.length });
  return t('appActions.plan.counts', { done, failed, left });
}

/** Look up the local conversation ID once per render by exact step target title. Return an empty string for ambiguous matches. */
function planTargetSession(plan: AppActionPlanCard): string {
  if (!app.snapshot) return '';
  let found = '';
  let checked = 0;
  for (const step of plan.steps) {
    if (!step.target || !SESSION_ACTION.test(step.action)) continue;
    if (++checked > 3) break;
    const matches = app.snapshot.sessions.filter(item => item.title === step.target);
    if (matches.length !== 1) return '';
    if (found && found !== matches[0].id) return '';
    found = matches[0].id;
  }
  return found;
}

function planCard(approval: Approval, plan: AppActionPlanCard, options: AppActionCardOptions): HTMLElement {
  const pending = approval.status === 'pending' && plan.state === 'waiting';
  const running = plan.state === 'running';
  const card = node('section', `lair-approval laa-card laa-plan is-${approval.status}`);
  card.dataset.approvalId = approval.id;
  card.dataset.appAction = 'plan';
  card.dataset.kind = 'plan';
  card.dataset.planState = plan.state;
  if (options.busy) card.dataset.busy = 'true';
  const problem = plan.steps.some(step => step.problem);
  if (problem) card.dataset.problem = 'true';
  if (plan.stopRequested) card.dataset.stopping = 'true';
  const target = planTargetSession(plan);
  if (target) card.dataset.targetSession = target;
  card.setAttribute('aria-label', t('appActions.card.aria'));
  const head = node('div', 'lair-approval-head');
  head.insertAdjacentHTML('beforeend', `<span class="lair-approval-icon" aria-hidden="true">${icon('shield-check', 14)}</span>`);
  head.append(node('span', 'lair-approval-title', appActionTitle(approval)));
  if (options.busy || plan.state === 'waiting' || (plan.state === 'rejected' && (approval.status === 'declined' || approval.status === 'expired'))) head.append(statusEl(approval, options));
  else { const state = node('span', 'lair-approval-status', t(`appActions.plan.state.${plan.state}`)); state.setAttribute('role', 'status'); head.append(state); }
  card.append(head);
  const fields = appActionFields(approval, false);
  if (fields.childElementCount) card.append(fields);
  const list = node('ol', 'laa-plan-steps');
  plan.steps.forEach((step, index) => list.append(stepRow(step, index)));
  if (plan.state === 'rejected') {
    const details = node('details', 'lair-approval-details');
    details.append(node('summary', '', chatText('chat.approval.details')), list);
    card.append(details);
  } else card.append(list);
  if (plan.state !== 'waiting' && plan.state !== 'rejected') {
    const counts = node('p', 'lair-approval-note laa-plan-counts', planCountsText(plan));
    counts.dataset.role = 'counts';
    card.append(counts);
  }
  if (plan.summary) card.append(node('p', 'lair-approval-note laa-plan-summary', plan.summary));
  const external = pending ? appActionExternalNote(approval) : null;
  if (external) card.append(external);
  if (pending && problem) card.append(node('p', 'lair-approval-note laa-plan-blocked', t('appActions.plan.blocked')));
  if (options.error) { const notice = node('p', 'lair-inline-error', options.error); notice.setAttribute('role', 'alert'); card.append(notice); }
  if (pending || running) {
    const actions = node('div', 'lair-approval-actions');
    const buttons: Array<{ decision: Decision; label: string; primary: boolean; blocked: boolean }> = pending
      ? [{ decision: 'accept', label: chatText('chat.approval.allowOnce'), primary: true, blocked: problem },
        { decision: 'decline', label: chatText('chat.approval.deny'), primary: false, blocked: false }]
      : [{ decision: 'cancel', label: t(plan.stopRequested ? 'appActions.plan.stopping' : 'appActions.plan.stop'), primary: false, blocked: Boolean(plan.stopRequested) }];
    for (const item of buttons) {
      const button = node('button', item.primary ? 'btn btn-primary' : 'btn btn-ghost', item.label);
      button.type = 'button';
      button.dataset.decision = item.decision;
      button.disabled = options.busy || options.disabled || item.blocked;
      button.addEventListener('click', () => { if (!button.disabled) options.respond(item.decision); });
      actions.append(button);
    }
    card.append(actions);
  } else if (approval.status === 'expired') {
    card.append(node('p', 'lair-approval-note', chatText('chat.approval.expiredNote')));
  }
  return card;
}

/** Scan the bubble for the approval card to avoid embedding the ID in a selector. */
function findCard(root: HTMLElement, approvalId: string): HTMLElement | null {
  return Array.from(root.querySelectorAll<HTMLElement>('.laa-card[data-approval-id]')).find(card => card.dataset.approvalId === approvalId) ?? null;
}

/**
 * Patch only changed step rows on running plans to preserve expansion and focus.
 * Replace a row only if data-status or data-result differs. Changes to step counts or names change the key and bypass this path.
 */
export function patchPlanCards(root: HTMLElement | undefined, turn: Turn): void {
  if (!root || !turn.approvals?.length) return;
  for (const approval of turn.approvals) {
    const plan = approval.appAction?.plan;
    if (!plan || plan.state !== 'running') continue;
    const card = findCard(root, approval.id);
    if (!card) continue;
    const rows = card.querySelectorAll<HTMLElement>('.laa-plan-steps > li');
    rows.forEach((row, index) => {
      const step = plan.steps[index];
      if (step && (row.dataset.status !== step.status || row.dataset.result !== (step.result ?? ''))) row.replaceWith(stepRow(step, index));
    });
    const counts = card.querySelector<HTMLElement>('[data-role="counts"]');
    const text = counts ? planCountsText(plan) : '';
    if (counts && counts.textContent !== text) counts.textContent = text;
  }
}

/**
 * Omit running step statuses and results from the approval list in the bubble key so progress preserves the bubble
 * and patchPlanCards updates only changed rows. Keep plan status, stop indicator and step names so their changes rebuild the card.
 */
export function approvalsKey(approvals: Approval[] | undefined): unknown {
  if (!approvals?.some(item => item.appAction?.plan?.state === 'running')) return approvals;
  return approvals.map(item => {
    const plan = item.appAction?.plan;
    if (!item.appAction || !plan || plan.state !== 'running') return item;
    return { ...item, appAction: { ...item.appAction, plan: { ...plan, steps: plan.steps.map(({ status: _status, result: _result, ...rest }) => rest) } } };
  });
}

/** Close app action and activity menus on bubbles discarded during redraw to prevent clicks on detached cards. */
export function closeCardMenuIn(nodes: readonly HTMLElement[]): void {
  // Also close reply path link and result file row menus in the same bubble.
  for (const item of nodes) closeContextMenuIn(item, '.laa-card, .laa-line, a.md-path, .rc-file, .lair-async-question, .lair-delegation, .request-source');
}

/** Used by the activity list in app-action-lines.ts to open the folder picker. */
export function openProjectPicker(): void { projectPicker?.(); }

/**
 * Show a clickable origin above requests from another conversation's AI. Omit it for human messages from connected windows, web or mobile.
 * Disable the button if the conversation disappeared. Check at render time (included in sentFromKey) and again on click.
 * For AI requests via remote from another computer, show its name and conversation title as plain text. That conversation cannot open locally.
 */
export function sentFromRow(turn: Turn): HTMLElement | null {
  const from = turn.sentFrom;
  // Omit the row for delegation results alone (no request text or child results) since no other conversation or computer sent a message.
  if (turn.delivery && !turn.delivery.childIds?.length && !turn.prompt) return null;
  if (from?.via === 'remote' && from.ai) {
    const row = node('div', 'message-plan-of laa-sent');
    const computer = from.deviceName?.trim();
    const title = from.ai.sessionTitle?.trim();
    const text = computer
      ? (title ? t('appActions.sent.fromComputerChat', { computer, title }) : t('appActions.sent.fromComputer', { computer }))
      : (title ? t('appActions.sent.fromOtherComputerChat', { title }) : t('appActions.sent.fromOtherComputer'));
    row.append(node('span', '', text));
    return row;
  }
  if (!from || from.via !== 'ai') return null;
  ensureContextMenus();
  const row = node('div', 'message-plan-of laa-sent');
  const exists = sessionExists(from.sessionId);
  row.dataset.sessionId = from.sessionId;
  if (!exists) row.dataset.missing = 'true';
  const link = node('button', 'rc-plan-link', from.sessionTitle ? t('appActions.sent.from', { title: from.sessionTitle }) : t('appActions.sent.fromUnknown'));
  link.type = 'button';
  link.disabled = !exists;
  link.title = exists ? t('appActions.sent.open') : t('appActions.sent.missing');
  link.addEventListener('click', () => { if (sessionExists(from.sessionId)) openSession(from.sessionId, undefined, 'human'); });
  row.append(link);
  if (from.chainCount > 1) {
    const chain = node('span', 'laa-chain', t('appActions.sent.chain', { n: from.chainCount }));
    chain.title = t('appActions.sent.chainTitle');
    row.append(chain);
  }
  return row;
}

/** Include the origin and, for another conversation, its continued existence in the request group key. */
export function sentFromKey(turn: Turn): unknown {
  const from = turn.sentFrom;
  return from?.via === 'ai' ? [from, sessionExists(from.sessionId)] : from ?? null;
}

/** Fixed list of app tool names and short descriptions. Mention that availability varies by engine. */
const APP_TOOLS: ReadonlyArray<{ name: string; text: 'find' | 'run' | 'delegate' | 'targets' | 'apply' | 'restart' | 'browser'; appAction?: true }> = [
  { name: 'find_app_action', text: 'find', appAction: true },
  { name: 'run_app_action', text: 'run', appAction: true },
  { name: 'delegate', text: 'delegate' },
  { name: 'ai_targets', text: 'targets' },
  { name: 'apply_delegation', text: 'apply' },
  { name: 'restart_and_continue', text: 'restart' },
  { name: 'browser_*', text: 'browser' },
];

/** App tools section below the added instructions. Mark both app action tools as off when enabled is false. */
export function appToolsBlock(enabled: boolean): HTMLElement[] {
  const box = node('section', 'laa-tools');
  box.append(node('h4', 'laa-tools-head', t('appActions.tools.head')));
  const list = node('ul', 'laa-tools-list');
  for (const tool of APP_TOOLS) {
    const item = node('li', `laa-tool${tool.appAction && !enabled ? ' is-off' : ''}`);
    item.append(node('code', 'laa-tool-name', tool.name), node('span', 'laa-tool-text', t(`appActions.tools.${tool.text}`)));
    if (tool.appAction && !enabled) item.append(node('span', 'laa-badge', t('appActions.tools.off')));
    list.append(item);
  }
  box.append(list);
  return [box, node('p', 'lair-preview-notice', t('appActions.tools.privacy')), node('p', 'lair-preview-notice', t('appActions.tools.varies'))];
}

// ---- Shared context menu registration ----

let menusRegistered = false;

/** Register once on first card or origin render. Providers read only element attributes and button states without IPC or list scans. */
export function ensureContextMenus(): void {
  if (menusRegistered) return;
  menusRegistered = true;
  // Single, plan and chain approvals share this registration. Return null for cards without reply buttons to preserve the default menu.
  registerContextMenu({
    selector: '.laa-card',
    longPress: true,
    build: el => cardMenu(el as HTMLElement),
  });
  registerContextMenu({
    selector: '.laa-sent[data-session-id]',
    longPress: true,
    build: el => sentMenu(el as HTMLElement),
  });
  registerContextMenu({
    selector: '.laa-line[data-undo]',
    longPress: true,
    build: el => lineMenu(el as HTMLElement),
  });
}

/** Single cards allow or deny. Plans also support stopping while running. Chains continue or stop. */
function menuLabel(card: HTMLElement, decision: string): { label: string; icon: string } {
  if (card.dataset.kind === 'chain') {
    return decision === 'accept' ? { label: t('appActions.menu.continue'), icon: 'check-circle' } : { label: t('appActions.menu.stop'), icon: 'x-circle' };
  }
  if (decision === 'cancel') return { label: t('appActions.menu.stop'), icon: 'stop' };
  return decision === 'accept' ? { label: t('appActions.menu.allow'), icon: 'check-circle' } : { label: t('appActions.menu.deny'), icon: 'x-circle' };
}

function cardMenu(card: HTMLElement): MenuGroup[] | null {
  const buttons = Array.from(card.querySelectorAll<HTMLButtonElement>(':scope > .lair-approval-actions > button[data-decision]'));
  const busy = card.dataset.busy === 'true';
  // Ignore cards detached by a redraw after the menu opened. The button state belongs to that earlier render.
  const press = (button: HTMLButtonElement) => () => { if (card.isConnected && !button.disabled) button.click(); };
  const why = (decision: string) => busy ? t('appActions.menu.busy')
    : decision === 'accept' && card.dataset.problem === 'true' ? t('appActions.menu.planBlocked')
    : decision === 'cancel' && card.dataset.stopping === 'true' ? t('appActions.plan.stopping')
    : t('appActions.menu.unavailable');
  const groups: MenuGroup[] = [];
  if (buttons.length) {
    groups.push(buttons.map(button => {
      const decision = button.dataset.decision ?? '';
      return { ...menuLabel(card, decision), disabled: button.disabled ? why(decision) : undefined, run: press(button) };
    }));
  }
  const target = card.dataset.targetSession;
  if (target) groups.push([{ label: t('appActions.menu.goTarget'), icon: 'chat-circle', run: () => { if (sessionExists(target)) openSession(target, undefined, 'human'); } }]);
  return groups.length ? groups : null;
}

function lineMenu(line: HTMLElement): MenuGroup[] | null {
  const undo = line.querySelector<HTMLButtonElement>('button.laa-undo');
  if (!undo) return null;
  return [[{ label: t('appActions.menu.undo'), icon: 'arrow-bend-up-left', disabled: undo.disabled ? t('appActions.activity.undone') : undefined,
    run: () => { if (line.isConnected && !undo.disabled) undo.click(); } }]];
}

function sentMenu(row: HTMLElement): MenuGroup[] | null {
  const id = row.dataset.sessionId;
  if (!id) return null;
  const missing = row.dataset.missing === 'true';
  return [[{ label: t('appActions.menu.goSent'), icon: 'chat-circle', disabled: missing ? t('appActions.sent.missing') : undefined,
    run: () => { if (sessionExists(id)) openSession(id, undefined, 'human'); } }]];
}
