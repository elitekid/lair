// Per-engine account details. The account list used to sit inside the engine section.
// It now has a subview on the same settings page. Engine logins and additional accounts share row layouts and controls for setting defaults, renaming, removing or deleting accounts.
// Reuse the production account row styles from _apRowHtml (.sp-ap-*).
// For additional accounts the engine opens the default browser. The app forwards the code to Claude or displays a Grok code and waits for approval.
import { loggedIn } from '../logic/engines.js';
import { LOCAL_MODELS_PUBLIC } from '../shared/engine-release-data.js';
import { ENGINE_LABELS, type EngineAccountView, type EngineId, type EngineInfo, type EngineLimits, type ProviderConfig, type ProviderKind, type Snapshot } from '../shared/contracts.js';
import { withJosa } from '../shared/i18n/core.js';
import { GUEST_FEATURE_ACCOUNTS_V2 } from '../remote/shared.js';
import { engineLoginBlock, engineLoginBusy, runEngineLogin } from './engine-login.js';
import { engineInstallBlock, enginePathOutside, installRenderKey } from './engine-install-view.js';
import { engineLoginLabel as loginLabel } from './engine-label.js';
import { engineBrand } from './brand.js';
import { engineStateBadge } from './first-run.js';
import { hostSupports } from './host-features.js';
import { subscription } from './limits-view.js';
import { accountProbe, creditStatusLabel, creditUseOffered, resetCreditBusy, resetCreditOffered, resetCreditsLabel, useResetCredit } from './reset-credit.js';
import { t as miscText } from '../shared/i18n/work-misc.js';
import { confirmDialog, promptModal, toast } from './modals.js';
import { afterLeavingSettings, connectedComputerName, engineAccountRowId, engineDetailNow, onSettingsEscape, onSettingsShown, settingsPageNow, settingsPageVisible } from './settings-view.js';
import { icon } from './icon-render.js';
import { acceptSnapshot, app, openEngineTerminal, openShellTerminal, refreshAllAndWait, scheduleRender } from './state.js';
import { createBusyGroup, SLOW_CHECK_DELAY } from './busy.js';
import { escapeHtml, messageOf, node } from './util.js';
import { browserLinkHtml, remoteAccountsOpen, remoteWindow, storeProviderKey } from './remote-secrets.js';
import { inputBlockReason, inputOpen, onInputOpenChange } from './view-only.js';
import { uiLocale } from '../shared/i18n/core.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { t as accountsText } from '../shared/i18n/acp-engines.js';
import { t as recoveryText } from '../shared/i18n/recovery.js';
import { t as policyText } from '../shared/i18n/policy.js';
import { t as startText } from '../shared/i18n/start.js';
import type { RolePolicy } from '../shared/role-policy.js';
import { closeContextMenuIn, type MenuGroup } from './context-menu.js';
import { t } from '../shared/i18n/engines.js';
import { t as common } from '../shared/i18n/common.js';
import { t as settingsText } from '../shared/i18n/settings.js';
import { localAccountUrls, localClose, localChoice, localDefaultName, localExisting, localFields, localFormKey, localLoadManual, localOpen, localPickServer, localRescan, localRowEditHtml, localRowsBusy, localRowsEnsure,
  localRowsKey, localRowsRecheck, localRowsSync, localStatusHtml, localSubText, localToggle, toggleModelText, type LocalAction, type LocalUi } from './accounts-local.js';

type Action = 'add' | 'start' | 'open' | 'submit' | 'cancel' | 'dismiss' | 'logout' | 'delete' | 'copy' | 'copy-code' | 'engine-start' | 'terminal-login'
  | 'set-default' | 'rename-open' | 'rename-save' | 'rename-cancel' | 'remove' | 'restore' | 'cli-terminal' | 'cli-recheck' | 'row-recheck' | 'login-new' | 'entry-cli' | 'entry-later' | 'credit-toggle' | 'reset-credit' | LinkAction;
/** Connected account buttons use the engine ID on the add row and the account ID on account rows. */
type LinkAction = 'link-open' | 'link-save' | 'link-save-fetch' | 'link-cancel' | 'key-open' | 'key-save' | 'models-open' | 'models-fetch' | 'models-save' | 'row-cancel' | LocalAction;
const LINK_ACTIONS: ReadonlySet<string> = new Set<LinkAction>(['link-open', 'link-save', 'link-save-fetch', 'link-cancel', 'key-open', 'key-save', 'models-open', 'models-fetch', 'models-save', 'row-cancel', 'local-rescan', 'local-load', 'row-local-recheck']);
function isLinkAction(action: Action): action is LinkAction { return LINK_ACTIONS.has(action); }
const MAX_MODELS = 32;

/** Values for the add connection row. Read the key directly from the field only at submission. */
/** nameAuto indicates whether the app-generated name is unchanged. User edits clear it. */
interface LinkDraft { kind: ProviderKind; name: string; nameAuto: boolean; url: string; auth: 'bearer' | 'x-api-key'; api: 'chat_completions' | 'responses' | 'messages'; models: string; notice: string }
/** Inline account edits for entering a key or changing models. */
interface RowEdit { mode: 'key' | 'models'; models: string; needsKey: boolean; notice: string }
const drafts = new Map<EngineId, LinkDraft>();
const rowEdits = new Map<string, RowEdit>();
let keyStatus: { available: boolean; reason?: string } | null = null;
let keyStatusLoading = false;
/** Whether keyStatus indicates availability inferred from a remote window flag instead of a response from this computer. */
let keyStatusRemote = false;

/**
 * Engine-specific wording. Claude defaults to the login on this computer. Grok defaults to
 * the app's Grok folder signed into from Grok settings. Describe actual differences in settings folders, rules, chat history and delegated workers.
 */
const TEXT_ENGINES: ReadonlySet<EngineId> = new Set<EngineId>(['claude', 'codex', 'agy', 'grok']);
function engineTexts(engine: EngineId): { defaultSub: string; otherLogins: string; note: string } | undefined {
  if (!TEXT_ENGINES.has(engine)) return undefined;
  const key = engine as 'claude' | 'codex' | 'agy' | 'grok';
  return { defaultSub: t(`engines.acct.${key}.defaultSub`), otherLogins: t(`engines.acct.${key}.otherLogins`), note: t(`engines.acct.${key}.note`) };
}
function accountDeletable(state: EngineAccountView['state']): boolean {
  return state === 'login-required' || state === 'missing' || state === 'unsupported-version';
}

function deleteConfirmBody(account: EngineAccountView, engine: EngineId): string {
  const label = ENGINE_LABELS[engine];
  if (account.provider || account.providerInvalid) return t('engines.acct.delete.linkedBody', { name: account.name, label });
  const lines = [
    t('engines.acct.delete.l1', { name: account.name, label }),
    t('engines.acct.delete.l2'),
    t('engines.acct.delete.l3'),
    t('engines.acct.delete.l4'),
  ];
  if (account.state === 'missing') {
    lines.push(t('engines.acct.delete.missing', { label }));
  } else if (account.state === 'unsupported-version') {
    lines.push(t('engines.acct.delete.unsupported', { label }));
  }
  return lines.join(' ');
}

let busy: { action: Action; id: string } | null = null;
let renderedKey = '';

/** Show progress only during account requests (busy.ts clears timers). Waiting for browser approval leaves controls unlocked because no request is pending. */
const accountBusy = createBusyGroup({
  delay: SLOW_CHECK_DELAY,
  status: from => from.closest<HTMLElement>('.sp-ap-cli, .eng-acct-row, .sv2-entry'),
});
/** Request buttons exclude copy, expand, open or close input rows, and switch to terminal. */
const BUSY_ACTIONS: ReadonlySet<Action> = new Set<Action>(['add', 'start', 'open', 'submit', 'cancel', 'dismiss', 'logout', 'delete', 'login-new', 'cli-recheck', 'row-recheck',
  'set-default', 'rename-save', 'remove', 'restore', 'link-save', 'link-save-fetch', 'key-save', 'models-fetch', 'models-save']);
/** Give cancellation its own key so it stays available during other requests and blocks only duplicate cancellations. */
function busyKeyOf(engine: EngineId, action: Action, id: string): string {
  return `${action === 'cancel' ? 'cancel' : action === 'cli-recheck' || action === 'row-recheck' ? 'cli' : 'acct'}|${engine}|${id}`;
}
/** Apply pending request styles to newly rendered buttons. Restore their rendered lock state on completion. */
function paintBusy(root: ParentNode, engine: EngineId): void {
  root.querySelectorAll<HTMLButtonElement>('button[data-account-action]').forEach(item => {
    const action = item.dataset.accountAction as Action;
    if (!BUSY_ACTIONS.has(action)) return;
    const locked = item.disabled;
    accountBusy.paint(busyKeyOf(engine, action, item.dataset.accountId ?? ''), action, item, () => !locked);
  });
}
/** Apply a snapshot response immediately. Otherwise return false so the caller performs its usual refresh. */
function acceptResult(result: unknown): boolean {
  const view = result as Partial<Snapshot> | null;
  if (!view || typeof view !== 'object' || !view.engines || !view.newChatDefault) return false;
  acceptSnapshot(view as Snapshot);
  return true;
}
/** Apply final state, clear busy, run optional cleanup, then refresh the view. Skip a full fetch if the response snapshot was applied. Handles success, failure and early returns. */
async function finish(accepted: boolean, afterRelease?: () => void): Promise<void> {
  if (!accepted) await refreshAllAndWait().catch(() => undefined);
  busy = null;
  afterRelease?.();
  scheduleRender();
}
/** Track accounts created by the login prompt ('login-new') in memory only. On cancel or close before sign-in, delete them to restore the previous list. */
const entryCreated = new Map<string, EngineId>();
/** Prompt accounts awaiting cleanup after cancel or close (account ID to engine). Recheck on each render until eligible. */
const cleanupPending = new Map<string, EngineId>();
const cleanupRunning = new Set<string>();
const cleanupTries = new Map<string, number>();
const cleanupToasted = new Set<string>();
/** Retry intervals in ms. The number of intervals equals the number of attempts. */
const CLEANUP_DELAYS = [500, 1000, 2000, 4000, 8000];
const CLEANUP_MAX_TRIES = CLEANUP_DELAYS.length;
/** Keep each account's next attempt time (Date.now) and scheduled check timer in memory only. */
const cleanupNextAt = new Map<string, number>();
const cleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Engine whose Sign in with Lair button (or Add account fallback) should receive focus after rendering. */
let pendingEntryFocus: EngineId | null = null;
/** Accounts whose login began with 'start' here. Offer to make them the default after sign-in. */
const startedHere = new Set<string>();
/** Accounts whose default prompt was dismissed with Later. */
const noticeDismissed = new Set<string>();
/** Account whose first login button should receive focus after rendering. */
let pendingDeviceFocus: string | null = null;

/** Show default, rename, remove and re-register actions only if the peer advertises 'accounts-v2'. Always true locally. */
export function accountsV2(): boolean { return hostSupports(GUEST_FEATURE_ACCOUNTS_V2); }

/** New chat default. An absent field means engine login for backward compatibility, null means no default and a string identifies an additional account. */
export type DefaultRef = { kind: 'login' } | { kind: 'none' } | { kind: 'account'; id: string };
export function defaultRef(engine: EngineId): DefaultRef {
  const value = app.snapshot?.newChatDefault.accounts?.[engine];
  if (value === undefined) return { kind: 'login' };
  return value === null ? { kind: 'none' } : { kind: 'account', id: value };
}
export function engineLoginRemoved(engine: EngineId): boolean { return Boolean(app.snapshot?.engineLogins?.[engine]?.removed); }
/** Use the engine login alias or fall back to the engine login on this computer (the connected computer in remote windows). */
export function engineLoginLabel(engine: EngineId): string {
  return loginLabel(engine, app.snapshot?.engineLogins?.[engine]?.name, remoteWindow());
}
function isDefaultRow(engine: EngineId, id: string): boolean {
  const ref = defaultRef(engine);
  return ref.kind === 'login' ? id === 'default' && !engineLoginRemoved(engine) : ref.kind === 'account' && ref.id === id;
}
/** Overview summary includes the new chat default name (null for none) and usable account count, excluding removed engine logins. */
export function accountSummary(engine: EngineId): { name: string | null; count: number } {
  const accounts = app.snapshot?.engines?.[engine]?.accounts ?? [];
  const ref = defaultRef(engine);
  const removed = engineLoginRemoved(engine);
  const name = ref.kind === 'none' ? null
    : ref.kind === 'account' ? accounts.find(item => item.id === ref.id)?.name ?? null
      : removed ? `${engineLoginLabel(engine)} (${t('engines.acct2.removed')})` : engineLoginLabel(engine);
  return { name, count: accounts.length + (removed ? 0 : 1) };
}

/** Rename one row at a time. Copy each edit here to survive rerenders. */
interface Renaming { engine: EngineId; id: string; value: string; error: string; saving: boolean }
let renaming: Renaming | null = null;
/** Focus the rename field once immediately after opening. */
let renameFocusPending = false;
/** Defer rendering until Korean IME composition ends, then render once to avoid interrupting input. */
let composing = false;
let renderDeferred = false;
const CODEX_PLAN_NAMES: Record<string, string> = { free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', team: 'Team' };

/** Use status text in place of badges. Ready uses green, login required and limits use warning, errors use danger, checking and unknown use muted text. */
function stateText(state: EngineInfo['state']): string {
  const [kind, label] = engineStateBadge(state);
  const tone = kind === 'connected' ? 'ok' : kind === 'expired' || state === 'login-required' ? 'warn' : kind === 'error' ? 'danger' : 'muted';
  return `<span class="eng-acct-state is-${tone}">${escapeHtml(label)}</span>`;
}
function pendingText(label: string): string { return `<span class="eng-acct-state is-muted">${escapeHtml(label)}</span>`; }

/** The 11px line below the row lists status, source, email, plan, etc. Omit empty parts. */
function subLine(status: string, parts: string[]): string {
  return `<div class="sp-ap-sub eng-acct-sub">${status}${parts.filter(Boolean).map(part => `<span>${escapeHtml(part)}</span>`).join('')}</div>`;
}

/** Engine logo in the 38px circular avatar on the left (.is-default when the engine login is the new chat default). */
function avatar(engine: EngineId, id: string): string {
  return `<span class="sv2-avatar${isDefaultRow(engine, id) ? ' is-default' : ''}" aria-hidden="true">${engineBrand(engine, 20)}</span>`;
}

function clock(iso: string | undefined): string {
  const date = iso ? new Date(iso) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit' }) : '';
}

/** Block buttons that modify the connected computer in view-only mode. Copy, expand and close input row are local actions. */
const CHANGING_ACTIONS: ReadonlySet<Action> = new Set<Action>(['add', 'start', 'open', 'submit', 'cancel', 'dismiss', 'logout', 'delete', 'engine-start', 'terminal-login',
  'set-default', 'rename-open', 'rename-save', 'remove', 'restore', 'cli-terminal', 'cli-recheck', 'login-new', 'entry-cli', 'credit-toggle', 'reset-credit',
  'link-open', 'link-save', 'link-save-fetch', 'key-open', 'key-save', 'models-open', 'models-fetch', 'models-save']);

/**
 * Button styles. form is a small outlined button in an input row, quiet is a subtle text button on the right, rename adds a pencil to quiet,
 * and trash shows only the bin icon with text in aria-label and title. Never use red fills. danger changes only the text color.
 */
type ButtonLook = 'form' | 'quiet' | 'rename' | 'trash' | 'primary' | 'solid' | 'plain' | 'soft';
function button(label: string, action: Action, id: string, disabled: boolean, danger = false, look: ButtonLook = 'form'): string {
  const locked = CHANGING_ACTIONS.has(action) && !inputOpen();
  const classes = [look === 'primary' ? 'btn sv2-btn is-primary' : look === 'solid' ? 'btn sv2-btn is-primary' : look === 'plain' ? 'btn sv2-btn' : look === 'soft' ? 'btn sv2-btn is-soft is-small' : 'btn sv2-btn is-small', ...(look === 'quiet' || look === 'rename' || look === 'trash' ? ['is-quiet'] : []), ...(look === 'trash' ? ['is-icon'] : []), ...(danger ? ['is-danger'] : [])].join(' ');
  const content = look === 'trash' ? icon('trash', 14) : look === 'rename' ? `${icon('pencil-simple', 14)}${escapeHtml(label)}` : look === 'primary' ? `${icon('plus', 14)}${escapeHtml(label)}` : escapeHtml(label);
  const title = locked ? inputBlockReason() : look === 'trash' ? label : '';
  return `<button type="button" class="${classes}" data-account-action="${action}" data-account-id="${escapeHtml(id)}"`
    + `${look === 'trash' ? ` aria-label="${escapeHtml(label)}"` : ''}${disabled || locked ? ' disabled' : ''}${title ? ` title="${escapeHtml(title)}"` : ''}>${content}</button>`;
}

function grokDefaultSub(info: EngineInfo): string[] {
  if (info.state === 'login-required') {
    return [t('engines.acct.grok.loginRequired')];
  }
  return [engineTexts('grok')!.defaultSub, info.account?.email ?? '', info.account?.plan ?? ''];
}

function grokDefaultBadge(info: EngineInfo): string {
  const login = info.login;
  if (login?.state === 'starting') return pendingText(t('engines.acct.badge.loggingIn'));
  if (login?.state === 'waiting') return pendingText(t('engines.acct.badge.waiting'));
  if (login?.state === 'submitting') return pendingText(t('engines.acct.badge.checking'));
  return stateText(info.state);
}

/** Row title with name and default badge. The rename field expands below in renameBlock. */
function rowTitle(engine: EngineId, id: string, name: string): string {
  const badge = isDefaultRow(engine, id) ? ` <span class="sv2-badge">${escapeHtml(t('engines.acct.row.defaultBadge'))}</span>` : '';
  return `<div class="sp-ap-title eng-acct-title"><span class="eng-acct-name">${escapeHtml(name)}</span>${badge}</div>`;
}

/** Expand an input row below the row being renamed. */
function renameBlock(engine: EngineId, id: string, name: string): string {
  return renaming && renaming.engine === engine && renaming.id === id ? renameForm(renaming, name) : '';
}

/** Recheck uses the account ID (including 'default') to report the clicked row's status on completion. Read requests remain available when input is blocked. */
function recheckButton(id: string, disabled: boolean): string {
  const checking = busy?.action === 'row-recheck' && busy.id === id;
  return button(checking ? t('engines.acct2.cli.rechecking') : t('engines.acct2.cli.recheck'), 'row-recheck', id, disabled, false, 'quiet');
}

/** Row layout with avatar, name and status, actions, then expandable input and login sections below. */
function rowShell(engine: EngineId, id: string, title: string, sub: string, actions: string[], below: string): string {
  const list = actions.filter(Boolean);
  return `<div class="sp-ap-row eng-acct-row" id="${escapeHtml(engineAccountRowId(engine, id))}" data-account-row="${escapeHtml(id)}" data-account-engine="${escapeHtml(engine)}" role="listitem"><div class="sp-ap-row-main eng-acct-main">${avatar(engine, id)}`
    + `<div class="sp-ap-meta eng-acct-meta">${title}${sub}</div>${list.length ? `<div class="sp-ap-actions eng-acct-actions">${list.join('')}</div>` : ''}</div>${below}</div>`;
}

/** Rename supports Korean input. Enter saves and Esc cancels. No authentication prompt. */
function renameForm(state: Renaming, name: string): string {
  const disabled = state.saving || app.backendUnavailable;
  return `<div class="sp-ap-rename" data-rename-form="${escapeHtml(state.id)}">`
    + `<label class="sp-ap-field"><span class="sp-ap-field-label">${escapeHtml(t('engines.acct2.renameLabel', { name }))}</span>`
    + `<input type="text" class="sp-ap-rename-input" data-rename-input="${escapeHtml(state.id)}" maxlength="40" autocomplete="off" spellcheck="false" value="${escapeHtml(state.value)}"${disabled ? ' readonly' : ''}>`
    + `<span class="sp-ap-auth-code-hint">${escapeHtml(t('engines.acct2.renameHint'))}</span></label>`
    + `${state.error ? `<div class="sp-ap-auth-code-hint lair-setup-error" role="alert">${escapeHtml(state.error)}</div>` : ''}`
    + `<div class="sp-ap-actions">${button(state.saving ? t('engines.acct2.renameSaving') : t('engines.acct2.renameSave'), 'rename-save', state.id, disabled)}`
    + `${button(common('common.cancel'), 'rename-cancel', state.id, state.saving)}</div></div>`;
}

/** All rows offer Set as default (a badge if already default) and Rename. Omit both for peers without 'accounts-v2'. */
function commonControls(engine: EngineId, id: string): string[] {
  if (!accountsV2()) return [];
  const disabled = Boolean(busy) || app.backendUnavailable;
  const list: string[] = [];
  if (!isDefaultRow(engine, id)) list.push(button(busy?.action === 'set-default' && busy.id === id ? t('engines.acct2.defaultSetting') : t('engines.acct2.setDefault'), 'set-default', id, disabled));
  if (!(renaming && renaming.engine === engine && renaming.id === id)) list.push(button(t('engines.acct2.rename'), 'rename-open', id, disabled, false, 'rename'));
  return list;
}

/**
 * Compact line below Codex accounts showing credit status, credit use after limits with toggle, and reset credit count and expiry with Reset now.
 * Use the same eligibility checks (creditUseOffered, resetCreditOffered) and handlers (toggleCreditUse, useResetCredit) as the popover and menu.
 * Callers omit this line for removed default logins, connected accounts, API key accounts and other engines.
 */
function creditBlock(engine: EngineId, id: string, limits: EngineLimits | undefined, creditUse: boolean): string {
  if (engine !== 'codex') return '';
  const blocked = Boolean(busy) || app.backendUnavailable;
  const toggle = creditUseOffered(limits, creditUse)
    ? button(t(creditUse ? 'engines.acct.credit.turnOff' : 'engines.acct.credit.turnOn'), 'credit-toggle', id, blocked || creditUseSaving, false, 'quiet') : '';
  const reset = resetCreditOffered(limits)
    ? button(miscText('workMisc.reset.button'), 'reset-credit', id, blocked || resetCreditBusy(engine, id), false, 'quiet') : '';
  const span = (text: string) => `<span>${escapeHtml(text)}</span>`;
  return `<div class="eng-credit-line" data-credit-line="${escapeHtml(id)}">`
    + `<span class="eng-credit-group">${span(creditStatusLabel(limits))}${span(t(creditUse ? 'engines.acct.credit.useOn' : 'engines.acct.credit.useOff'))}${toggle}</span>`
    + `<span class="eng-credit-group">${span(resetCreditsLabel(limits) || miscText('workMisc.reset.countUnknown'))}${reset}</span></div>`;
}

/** Put Claude and Codex login help in the expandable engine login guide below the card. The app never signs out the local user's CLI session. */
function cliGuide(engine: EngineId, info: EngineInfo): string {
  const key = engine === 'claude' ? 'engines.acct2.cli.claude' : 'engines.acct2.cli.codex';
  const disabled = Boolean(busy) || app.backendUnavailable;
  const checking = busy?.action === 'cli-recheck' || busy?.action === 'row-recheck';
  const buttons = [
    ...(inputOpen() && !info.install && (info.state === 'login-required' || info.state === 'unknown') && !engineLoginRemoved(engine) ? [button(t('engines.loginTerminal.open'), 'cli-terminal', engine, disabled)] : []),
    button(checking ? t('engines.acct2.cli.rechecking') : t('engines.acct2.cli.recheck'), 'cli-recheck', engine, disabled),
  ];
  return `<details class="sv2-collapse" data-collapse="cli"><summary>${escapeHtml(t('engines.acct2.cli.collapse'))}</summary>`
    + `<div class="sp-ap-cli" data-cli-guide="${engine}"><div class="sp-ap-sub">${escapeHtml(t('engines.acct2.cli.protect'))}</div>`
    + `<div class="sp-ap-sub">${escapeHtml(t(key))}</div><div class="sp-ap-actions">${buttons.join('')}</div></div></details>`;
}

/**
 * Engine login row (formerly default account). Show the alias, CLI login indicator for Claude and Codex, and app login for Grok via engine-login.
 * agy uses the same app login with terminal fallback on failure. After removal from Lair, show only Re-register in place of status and leave the default unchanged.
 */
function defaultRow(engine: EngineId, info: EngineInfo): string {
  const label = ENGINE_LABELS[engine];
  const removed = engineLoginRemoved(engine);
  const name = engineLoginLabel(engine);
  // Show CLI login as the source for Claude and Codex or the engine's default account description otherwise. Append email and plan if available.
  const cli = engine === 'claude' || engine === 'codex';
  const parts = removed ? [t('engines.acct2.removedHint')]
    : engine === 'grok' ? grokDefaultSub(info)
      : [cli ? t(remoteWindow() ? 'engines.acct2.cliTagRemote' : 'engines.acct2.cliTag')
        : remoteWindow() && engine !== 'agy' ? t('engines.acct.defaultSubRemote', { label }) : engineTexts(engine)?.defaultSub ?? t('engines.acct.defaultSubGeneric', { label }),
      info.account?.email ?? '', info.account?.plan ?? ''];
  // Show the reason for unknown status in the subtitle as for additional accounts.
  if (!removed && info.state === 'unknown' && info.detail) parts.push(wireLocal(info.detailI18n, info.detail));
  const status = removed ? pendingText(t('engines.acct2.removed')) : engine === 'grok' ? grokDefaultBadge(info) : stateText(info.state);
  const disabled = Boolean(busy) || app.backendUnavailable;
  const buttons: string[] = [];
  if (removed) {
    if (accountsV2()) buttons.push(button(busy?.action === 'restore' ? t('engines.acct2.restoring') : t('engines.acct2.restore'), 'restore', 'default', disabled, false, 'quiet'));
  } else {
    buttons.push(...commonControls(engine, 'default'));
    buttons.push(recheckButton('default', disabled));
    // Claude and Codex default rows previously required removal and re-adding when login was required. Prefill the command in a new shell and let the user press Enter.
    // For unknown status, label the same button Sign in again.
    if (cli && (info.state === 'login-required' || info.state === 'unknown') && !info.install) {
      buttons.push(button(info.state === 'unknown' ? t('engines.acct.btn.relogin') : t('engines.loginTerminal.open'), 'cli-terminal', engine, Boolean(busy) || app.backendUnavailable || !inputOpen(), false, 'quiet'));
    }
    if (accountsV2()) buttons.push(button(t('engines.acct2.remove'), 'remove', 'default', disabled, true, 'trash'));
  }
  const credit = !removed && subscription(info) && !accountDeletable(info.state) ? creditBlock(engine, 'default', info.limits, app.snapshot?.engineLogins?.[engine]?.creditUse === true) : '';
  const below = renameBlock(engine, 'default', name) + credit + (!removed && (engine === 'grok' || engine === 'agy') && info.appLogin ? '<div class="sp-ap-grok-login" data-grok-slot></div>' : '');
  return rowShell(engine, 'default', rowTitle(engine, 'default', name), subLine(status, parts), buttons, below);
}

/** URL and code for an additional account signing in. Read pasted codes only at submission and never store them in state. */
function loginBlock(account: EngineAccountView, disabled: boolean): string {
  const login = account.login;
  if (!login) return '';
  if (login.state === 'starting') {
    return `<div class="sp-ap-device"><span class="sp-ap-auth-code-hint">${escapeHtml(t('engines.acct.login.starting'))}</span>${button(common('common.cancel'), 'cancel', account.id, app.backendUnavailable)}</div>`;
  }
  if (login.state === 'failed') {
    // Offer terminal login only for failures to obtain a URL or terminal connection (failure value). Other failures offer only another login attempt.
    const terminal = login.failure === 'no-url' || login.failure === 'no-pty';
    return `<div class="sp-ap-device"><span class="sp-ap-auth-code-hint lair-setup-error">${escapeHtml((login.error ? wireLocal(login.errorI18n, login.error) : '') || t('engines.acct.login.failed'))}</span>`
      + (terminal ? `<span class="sp-ap-auth-code-hint">${escapeHtml(accountsText('agy.login'))}</span>` : '')
      + `${button(busy?.action === 'start' ? t('engines.acct.btn.getUrl') : t('engines.acct.btn.relogin'), 'start', account.id, disabled)}`
      + (terminal ? button(accountsText('accounts.agy.terminalLogin'), 'terminal-login', account.id, disabled || !inputOpen(), false, 'quiet') : '')
      + `${button(common('common.close'), 'dismiss', account.id, disabled)}</div>`;
  }
  const until = clock(login.expiresAt);
  // Codeless login (normal agy mode). The engine opened the local default browser. Show only reopen and cancel controls plus the expiry countdown.
  if (login.state === 'waiting' && !login.input && !login.code) {
    return `<div class="sp-ap-device" data-account-device="${escapeHtml(account.id)}">`
      + `<span class="sp-ap-auth-code-hint">${escapeHtml(accountsText('agy.login.browserWait') + (until ? accountsText('agy.login.until', { time: until }) : ''))}</span>`
      + `${button(busy?.action === 'open' && busy.id === account.id ? t('engines.acct.btn.opening') : t('engines.acct.btn.reopen'), 'open', account.id, disabled)}`
      + `${button(t('engines.acct.btn.copyUrl'), 'copy', account.id, disabled || !login.url)}`
      + `${button(common('common.cancel'), 'cancel', account.id, app.backendUnavailable)}</div>`;
  }
  // For device login, compare codes on the Grok page or enter the Codex code directly at auth.openai.com/codex/device.
  if (!login.input && login.code) {
    const label = ENGINE_LABELS[account.engine];
    const here = browserLinkHtml(login.url);
    const hintKey = account.engine === 'codex'
      ? (here ? 'engines.acct.login.codexHintHere' : 'engines.acct.login.codexHint')
      : (here ? 'engines.acct.login.codeCompareHintHere' : 'engines.acct.login.codeCompareHint');
    const hint = escapeHtml(t(hintKey, { label, until: until ?? '' }));
    return `<div class="sp-ap-device" data-account-device="${escapeHtml(account.id)}">`
      + `<span class="sp-ap-auth-code-hint">${hint}</span>`
      + `<span class="sp-ap-usercode" data-account-usercode>${escapeHtml(login.code)}</span>${button(t('engines.acct.btn.copyCode'), 'copy-code', account.id, disabled)}`
      + (here ? '' : `${button(busy?.action === 'open' ? t('engines.acct.btn.opening') : t('engines.acct.btn.reopen'), 'open', account.id, disabled)}`)
      + `${here}${button(t('engines.acct.btn.copyUrl'), 'copy', account.id, disabled)}${button(common('common.cancel'), 'cancel', account.id, app.backendUnavailable)}</div>`;
  }
  const submitting = login.state === 'submitting' || (busy?.action === 'submit' && busy.id === account.id);
  const here = browserLinkHtml(login.url);
  // In remote agy mode the browser does not open locally. Show the URL as text and explain any unverified code below the field.
  const agy = account.engine === 'agy';
  const hint = agy ? accountsText('agy.login.codeHint') + (until ? accountsText('agy.login.until', { time: until }) : '')
    : t(here ? 'engines.acct.login.pasteHintHere' : 'engines.acct.login.pasteHint', { label: ENGINE_LABELS[account.engine], until });
  const rejected = login.state === 'waiting' && login.error ? wireLocal(login.errorI18n, login.error) : '';
  return `<div class="sp-ap-device" data-account-device="${escapeHtml(account.id)}">`
    + `<span class="sp-ap-auth-code-hint">${escapeHtml(hint)}</span>`
    + (agy && login.url ? `<code class="lair-wrap" data-account-url>${escapeHtml(login.url)}</code>` : '')
    + (here ? '' : `${button(busy?.action === 'open' ? t('engines.acct.btn.opening') : t('engines.acct.btn.reopen'), 'open', account.id, disabled || submitting)}`)
    + `${here}${button(t('engines.acct.btn.copyUrl'), 'copy', account.id, disabled)}`
    + `<div class="sp-ap-auth-code-wrap"${submitting ? ' aria-busy="true"' : ''}>`
    + `<span class="sp-ap-auth-code-hint">${escapeHtml(t('engines.acct.login.pasteCode'))}</span>`
    + (submitting ? `<span class="sp-ap-auth-code-hint">${escapeHtml(t('engines.acct.login.verifying'))}</span>` : '')
    + `<input type="text" class="sp-ap-auth-code" data-account-code="${escapeHtml(account.id)}" autocomplete="off" spellcheck="false" aria-label="${escapeHtml(t('engines.acct.login.codeLabel'))}"${submitting ? ' disabled' : ''}>`
    + (rejected ? `<div class="sp-ap-auth-code-hint lair-setup-error lair-wrap" role="alert">${escapeHtml(rejected)}</div>` : '')
    + `${button(submitting ? t('engines.acct.btn.checking') : t('engines.acct.btn.submitCode'), 'submit', account.id, disabled || submitting)}${button(common('common.cancel'), 'cancel', account.id, app.backendUnavailable)}</div></div>`;
}

/** Sign-out result (server confirmed, failed, unknown or local credentials cleared only). Keep visible even when login is required. */
function logoutResult(account: EngineAccountView): string {
  if (account.logoutNote) return wireLocal(account.logoutNoteI18n, account.logoutNote);
  return '';
}

/** Login-required row explanation. Show the damaged credentials file message when there is no sign-out result. */
function loginRequiredSub(account: EngineAccountView): string {
  const logout = logoutResult(account);
  if (logout) return logout;
  if (account.detailI18n?.key === 'wireEngine.detail.codexDamaged') return t('engines.acct.sub.authDamaged');
  return '';
}

/** Single ChatGPT plan and email line for additional Codex accounts, matching accountLabel in codex-engine. */
function codexAccountLine(email?: string, plan?: string): string {
  if (!email && !plan) return '';
  const planLabel = plan ? ` ${CODEX_PLAN_NAMES[plan] ?? plan}` : '';
  return `ChatGPT${planLabel}${email ? ` · ${email}` : ''}`;
}

/** Extract only the limit sentence from Codex usage details. accountLine already shows the preceding version and identity. */
function codexUsageLimitNote(account: EngineAccountView): string {
  const i18n = account.detailI18n;
  if (i18n?.key === 'wireEngine.detail.usageLimitUntil' && typeof i18n.args?.until === 'string') return t('engines.acct.sub.usageLimitUntil', { until: i18n.args.until });
  if (i18n?.key === 'wireEngine.detail.usageLimit') return t('engines.acct.sub.usageLimit');
  return '';
}

/** Additional account subtitle. Show identity only once for ready or limited Codex accounts. */
function accountSub(account: EngineAccountView): string {
  const login = account.login;
  const parts: string[] = [];
  if (account.engine === 'codex' && (account.state === 'ready' || account.state === 'usage-limit') && (account.email || account.plan)) {
    parts.push(codexAccountLine(account.email, account.plan));
    if (account.state === 'usage-limit') {
      const note = codexUsageLimitNote(account);
      if (note) parts.push(note);
    }
  } else {
    if (account.email) parts.push(account.email);
    if (account.plan) parts.push(account.plan);
    if (account.state === 'login-required' && (!login || login.state === 'failed')) {
      const required = loginRequiredSub(account);
      if (required) parts.push(required);
    } else if (account.state !== 'ready' && account.state !== 'login-required' && account.state !== 'checking' && account.detail) {
      parts.push(wireLocal(account.detailI18n, account.detail));
    }
  }
  if (account.usedBy) parts.push(t('engines.acct.sub.usedBy', { n: account.usedBy }));
  return parts.filter(Boolean).join(' · ');
}

function loadKeyStatus(force = false): void {
  // Remote windows send requests to this computer's secure store. Assume availability when controls are enabled and reassess when flags or input state change.
  if (remoteWindow()) {
    if (remoteAccountsOpen()) { if (!keyStatusRemote) { keyStatus = { available: true }; keyStatusRemote = true; } return; }
    if (keyStatusRemote) { keyStatus = null; keyStatusRemote = false; }
  }
  if (keyStatusLoading || (keyStatus && !force)) return;
  const source = window.lair.providerKey;
  keyStatusLoading = true;
  const done = (value: { available: boolean; reason?: string }) => { keyStatusLoading = false; keyStatus = value; scheduleRender(); };
  if (!source) { done({ available: false, reason: t('engines.acct.key.localOnly') }); return; }
  source.status().then(done, () => done({ available: false, reason: t('engines.acct.key.localOnly') }));
}

/** Block creating or editing connected accounts on the web or when connected to another computer. Check the view type independently of the reason text. */
function linkRemote(): boolean {
  if (remoteAccountsOpen()) return false;
  if (!keyStatus || keyStatus.available) return false;
  return window.lair.remote.mode === 'remote' || window.lair.appInfo?.version === 'web' || !window.lair.providerKey;
}

function hostOf(config: ProviderConfig): string {
  try { return new URL(config.baseUrl ?? '').host; } catch { return config.baseUrl ?? ''; }
}
function kindText(config: ProviderConfig | undefined): string {
  if (!config) return t('engines.acct.link.default');
  if (config.kind === 'api-key') return t('engines.acct.link.apiKey');
  return `${config.kind === 'custom' ? t('engines.acct.link.custom') : t('engines.acct.link.local')} · ${hostOf(config)}`;
}

function parseModels(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) { const name = line.trim(); if (name && !out.includes(name)) out.push(name); }
  return out;
}

/** Convert the fetched list to field text. For more than 32 items, insert only the first 32 and return a notice. */
function fillModels(models: string[]): { text: string; notice: string } {
  const over = models.length > MAX_MODELS;
  return { text: models.slice(0, MAX_MODELS).join('\n'), notice: over ? t('engines.acct.link.limit', { max: MAX_MODELS }) : '' };
}

function urlPlaceholder(engine: EngineId): string {
  return engine === 'claude' ? t('engines.acct.link.urlHintClaude') : 'https://gateway.example.com/v1';
}

/** Generate a unique name for the add connection row using the pattern '<engine> connection N'. */
function autoLinkName(engine: EngineId): string {
  const label = ENGINE_LABELS[engine];
  const used = new Set((app.snapshot?.engines?.[engine]?.accounts ?? []).map(item => item.name.toLowerCase()));
  let index = 1;
  while (used.has(t('engines.acct.link.defaultName', { label, n: index }).toLowerCase())) index++;
  return t('engines.acct.link.defaultName', { label, n: index });
}

/** Input template for local forms and rows using this view's buttons and fields. */
function localUi(disabled: boolean): LocalUi {
  return { max: MAX_MODELS, disabled, field: fieldHtml, button: (label, action, id, off) => button(label, action, id, off) };
}

function fieldHtml(label: string, control: string, hint = ''): string {
  return `<label class="sp-ap-field"><span class="sp-ap-field-label">${escapeHtml(label)}</span>${control}${hint ? `<span class="sp-ap-auth-code-hint">${escapeHtml(hint)}</span>` : ''}</label>`;
}
function selectHtml(field: string, value: string, options: Array<[string, string]>): string {
  return `<select class="sp-ap-auth-code sp-ap-select" data-link-field="${field}">${options.map(([id, text]) => `<option value="${id}"${id === value ? ' selected' : ''}>${escapeHtml(text)}</option>`).join('')}</select>`;
}
function keyHint(): string { return keyStatus && !keyStatus.available ? keyStatus.reason ?? '' : ''; }
/** Key help shows only the reason when storage is unavailable. Otherwise explain key storage and transmission. */
function keyFieldHint(): string { return keyHint() || startText('start.board.apiKeyNotice'); }

/** Add connection input row above the engine section body. */
function linkForm(engine: EngineId, draft: LinkDraft): string {
  const saving = busy?.action === 'link-save' || busy?.action === 'link-save-fetch';
  const noKeyStore = Boolean(keyStatus && !keyStatus.available);
  const local = draft.kind === 'local';
  const keyed = !local;
  const listed = draft.kind === 'custom';
  const disabled = Boolean(busy) || app.backendUnavailable;
  const existing = local ? localExisting(engine) : undefined;
  const fields = [
    fieldHtml(t('engines.acct.link.fieldKind'), selectHtml('kind', draft.kind, [['api-key', t('engines.acct.link.apiKey')], ['custom', t('engines.acct.link.custom')], ...(LOCAL_MODELS_PUBLIC ? [['local', t('engines.acct.link.local')] as [string, string]] : [])])),
    fieldHtml(t('engines.acct.link.fieldName'), `<input type="text" class="sp-ap-auth-code" data-link-field="name" maxlength="40" autocomplete="off" spellcheck="false" value="${escapeHtml(draft.name)}">`, local ? t('engines.acct.local.nameHint') : ''),
  ];
  // For local models, accounts-local.ts renders running server radio buttons, manual entry and model checkboxes. Omit address, model name and key fields.
  if (local) fields.push(...localFields(engine, draft.url, localUi(disabled)));
  if (listed) {
    fields.push(fieldHtml(t('engines.acct.link.fieldUrl'), `<input type="text" class="sp-ap-auth-code" data-link-field="url" autocomplete="off" spellcheck="false" placeholder="${escapeHtml(urlPlaceholder(engine))}" value="${escapeHtml(draft.url)}">`,
      t('engines.acct.link.urlExample', { example: urlPlaceholder(engine) })));
  }
  if (engine === 'claude' && draft.kind === 'custom') fields.push(fieldHtml(t('engines.acct.link.fieldAuth'), selectHtml('auth', draft.auth, [['bearer', 'Bearer'], ['x-api-key', 'x-api-key']])));
  if (engine === 'grok' && draft.kind === 'custom') fields.push(fieldHtml(t('engines.acct.link.fieldApi'), selectHtml('api', draft.api, [['chat_completions', 'chat_completions'], ['responses', 'responses'], ['messages', 'messages']])));
  if (keyed) {
    fields.push(fieldHtml(draft.kind === 'custom' ? t('engines.acct.link.keyOptional') : t('engines.acct.link.key'),
      `<input type="password" class="sp-ap-auth-code" data-link-key="${engine}" autocomplete="off" spellcheck="false"${noKeyStore ? ' disabled' : ''}>`,
      keyFieldHint()));
  }
  if (listed) {
    fields.push(fieldHtml(t('engines.acct.link.models'), `<textarea class="sp-ap-auth-code sp-ap-models" data-link-field="models" rows="3" spellcheck="false" placeholder="${escapeHtml(t('engines.acct.link.modelsPlaceholder'))}">${escapeHtml(draft.models)}</textarea>`));
  }
  const blocked = disabled || (draft.kind === 'api-key' && noKeyStore);
  // If a local account matches the engine and address, add models to it instead of creating an account. Check type and address values.
  const saveLabel = saving && busy?.action === 'link-save' ? t('engines.acct.link.saving') : existing ? t('engines.acct.local.saveAdd') : common('common.save');
  // Hide Save and load models for local models because the server already supplied the selected models.
  const buttons = [button(saveLabel, 'link-save', engine, blocked)];
  if (listed) buttons.push(button(busy?.action === 'link-save-fetch' ? t('engines.acct.link.fetching') : t('engines.acct.link.saveFetch'), 'link-save-fetch', engine, blocked));
  buttons.push(button(common('common.cancel'), 'link-cancel', engine, saving));
  return `<div class="sp-ap-row sp-ap-link-form" data-link-form="${engine}">${fields.join('')}`
    + `${draft.notice ? `<div class="sp-ap-auth-code-hint lair-setup-error" role="alert">${escapeHtml(draft.notice)}</div>` : ''}<div class="sp-ap-actions">${buttons.join('')}</div></div>`;
}

/** Inline connected account editor for keys and models. */
function rowEditHtml(account: EngineAccountView, edit: RowEdit): string {
  const config = account.provider;
  const disabled = Boolean(busy) || app.backendUnavailable;
  const notice = edit.notice ? `<div class="sp-ap-auth-code-hint lair-setup-error" role="alert">${escapeHtml(edit.notice)}</div>` : '';
  if (edit.mode === 'models' && config?.kind === 'local') {
    return localRowEditHtml(account, edit, { ...localUi(disabled), id: account.id, save: button(busy?.action === 'models-save' ? t('engines.acct.link.saving') : common('common.save'), 'models-save', account.id, disabled),
      cancel: button(common('common.cancel'), 'row-cancel', account.id, Boolean(busy)) });
  }
  if (edit.mode === 'key') {
    const noKeyStore = Boolean(keyStatus && !keyStatus.available);
    return `<div class="sp-ap-link-form" data-edit-form="${escapeHtml(account.id)}">`
      + fieldHtml(account.hasKey ? t('engines.acct.link.newKey') : t('engines.acct.link.keyLabel'), `<input type="password" class="sp-ap-auth-code" data-link-key="${escapeHtml(account.id)}" autocomplete="off" spellcheck="false"${noKeyStore ? ' disabled' : ''}>`, keyFieldHint())
      + `${notice}<div class="sp-ap-actions">${button(busy?.action === 'key-save' ? t('engines.acct.link.saving') : common('common.save'), 'key-save', account.id, disabled || noKeyStore)}${button(common('common.cancel'), 'row-cancel', account.id, Boolean(busy))}</div></div>`;
  }
  const keyed = config?.kind === 'custom'
    ? `<label class="sp-ap-check"><input type="checkbox" data-edit-field="needsKey"${edit.needsKey ? ' checked' : ''}> ${escapeHtml(t('engines.acct.link.needsKey'))}</label><div class="sp-ap-auth-code-hint">${escapeHtml(t('engines.acct.link.keyAlways'))}</div>` : '';
  return `<div class="sp-ap-link-form" data-edit-form="${escapeHtml(account.id)}">`
    + fieldHtml(t('engines.acct.link.models'), `<textarea class="sp-ap-auth-code sp-ap-models" data-edit-field="models" rows="3" spellcheck="false" placeholder="${escapeHtml(t('engines.acct.link.modelsPlaceholder'))}">${escapeHtml(edit.models)}</textarea>`)
    + `${keyed}${notice}<div class="sp-ap-actions">${button(busy?.action === 'models-fetch' ? t('engines.acct.link.fetching') : t('engines.acct.link.fetchFromUrl'), 'models-fetch', account.id, disabled)}`
    + `${button(busy?.action === 'models-save' ? t('engines.acct.link.saving') : common('common.save'), 'models-save', account.id, disabled)}${button(common('common.cancel'), 'row-cancel', account.id, Boolean(busy))}</div></div>`;
}

/** Connected account row with name, type, status badge and status text. No sign-in or sign-out buttons. */
function linkedRow(account: EngineAccountView): string {
  const config = account.provider;
  const disabled = Boolean(busy) || app.backendUnavailable;
  // Local model rows show product name and model count in place of the address (localhost and port), plus server running or stopped status (accounts-local.ts).
  const local = config?.kind === 'local';
  const kind = local ? localSubText(account) : kindText(config);
  // The runtime repeats the type label (wireEngine.provider.apiKey, custom or local) in the status line. Show equivalent text only once.
  const kindKeys = ['wireEngine.provider.apiKey', 'wireEngine.provider.custom', 'wireEngine.provider.local'];
  const detailIsKind = Boolean(account.detailI18n && kindKeys.includes(account.detailI18n.key));
  const shownDetail = wireLocal(account.detailI18n, account.detail);
  const parts = [kind, shownDetail && shownDetail !== kind && !detailIsKind ? shownDetail : '', account.usedBy ? t('engines.acct.sub.usedBy', { n: account.usedBy }) : ''];
  const status = (local ? localStatusHtml(account.engine, config?.baseUrl ?? '') : '') || stateText(account.state);
  const edit = rowEdits.get(account.id);
  const list: string[] = [...commonControls(account.engine, account.id)];
  if (linkRemote()) {
    list.push(`<span class="sp-ap-unavailable">${escapeHtml(t('engines.acct.link.remoteOnly'))}</span>`);
  } else {
    if (config && (config.needsKey || config.kind === 'custom')) list.push(button(account.hasKey ? t('engines.acct.link.changeKey') : t('engines.acct.link.setKey'), 'key-open', account.id, disabled, false, 'quiet'));
    if (config && config.kind !== 'api-key') list.push(button(t('engines.acct.link.editModels'), 'models-open', account.id, disabled, false, 'quiet'));
    // Allow this read request even when input is blocked, as with row-recheck.
    const checking = local && localRowsBusy(account.engine, config.baseUrl ?? '');
    if (local) list.push(button(checking ? t('engines.acct.local.rechecking') : t('engines.acct.local.recheck'), 'row-local-recheck', account.id, app.backendUnavailable || checking, false, 'quiet'));
    list.push(button(t('engines.acct2.deleteAria', { name: account.name }), 'delete', account.id, disabled, true, 'trash'));
  }
  return rowShell(account.engine, account.id, rowTitle(account.engine, account.id, account.name), subLine(status, parts), list,
    renameBlock(account.engine, account.id, account.name) + (edit && !linkRemote() ? rowEditHtml(account, edit) : ''));
}

/** Generate login prompt names using the 'add' default pattern (`${label} ${index}`), checking the engine login name for collisions too. */
function entryName(engine: EngineId): string {
  const label = ENGINE_LABELS[engine];
  const used = new Set([...(app.snapshot?.engines?.[engine]?.accounts ?? []).map(item => item.name), engineLoginLabel(engine)].map(item => item.toLowerCase()));
  let index = 2;
  while (used.has(`${label} ${index}`.toLowerCase())) index++;
  return `${label} ${index}`;
}

/**
 * Show the Claude or Codex login prompt at the top of the card if no signed-in account is usable or no app-created account exists.
 * If there are no app accounts and the CLI login is usable, offer another account with a less prominent button.
 * While the newly created account signs in, hide the prompt to expose that row's login panel.
 */
function entryBox(engine: EngineId, info: EngineInfo, accounts: EngineAccountView[], link: { shown: boolean; blocked: boolean }): string {
  if (engine !== 'claude' && engine !== 'codex') return '';
  const removed = engineLoginRemoved(engine);
  const cliReady = !removed && loggedIn(info.state);
  const noneUsable = !cliReady && !accounts.some(item => loggedIn(item.state));
  const noAppAccount = accounts.length === 0;
  if (!noneUsable && !noAppAccount) return '';
  if (accounts.some(item => entryCreated.has(item.id) && item.login)) return '';
  const extra = noAppAccount && cliReady;
  const label = ENGINE_LABELS[engine];
  const remote = remoteWindow();
  const starting = busy?.action === 'login-new';
  const disabled = Boolean(busy) || app.backendUnavailable;
  const name = entryName(engine);
  const restore = accountsV2() ? button(busy?.action === 'restore' ? t('engines.acct2.restoring') : t(remote ? 'engines.acct2.entry.restoreCliRemote' : 'engines.acct2.entry.restoreCli'), 'restore', 'default', disabled, false, 'plain') : '';
  const cli = removed ? restore : extra ? '' : button(t('engines.acct2.entry.useCli'), 'entry-cli', engine, disabled, false, 'plain');
  const more = link.shown ? `<button type="button" class="sv2-link" data-account-action="link-open" data-account-id="${engine}"${link.blocked ? ' disabled' : ''}${inputOpen() ? '' : ` title="${escapeHtml(inputBlockReason())}"`}>${escapeHtml(t('engines.acct.btn.linkAdd'))}</button>` : '';
  return `<div class="sv2-entry" data-entry-box="${engine}"><h4 class="sv2-entry-title">${escapeHtml(t(extra ? 'engines.acct2.entry.titleExtra' : 'engines.acct2.entry.title', { label }))}</h4>`
    + `<p class="sv2-entry-desc">${escapeHtml(t(extra ? (remote ? 'engines.acct2.entry.descExtraRemote' : 'engines.acct2.entry.descExtra') : (remote ? 'engines.acct2.entry.descRemote' : 'engines.acct2.entry.desc'), { label }))}</p>`
    + `<div class="sv2-entry-actions">${button(starting ? t('engines.acct2.entry.loggingIn') : t('engines.acct2.entry.login'), 'login-new', engine, disabled, false, extra ? 'plain' : 'solid')}${cli}${more}</div>`
    + `<p class="sv2-entry-note">${escapeHtml(t(remote ? 'engines.acct2.entry.noteRemote' : 'engines.acct2.entry.note', { name }))}</p></div>`;
}

/** If a signed-in additional account is not the default, offer the option below its row. Never set it automatically. */
function defaultNotice(account: EngineAccountView, disabled: boolean): string {
  if (!accountsV2() || account.login || !loggedIn(account.state)) return '';
  if (!(entryCreated.has(account.id) || startedHere.has(account.id)) || noticeDismissed.has(account.id) || isDefaultRow(account.engine, account.id)) return '';
  return `<div class="sp-ap-entry-done" data-entry-done="${escapeHtml(account.id)}"><span class="sp-ap-auth-code-hint">${escapeHtml(t('engines.acct2.entry.doneTitle'))}</span>`
    + `<div class="sp-ap-actions">${button(t('engines.acct2.setDefault'), 'set-default', account.id, disabled, false, 'soft')}${button(t('engines.acct2.entry.later'), 'entry-later', account.id, false, false, 'quiet')}</div></div>`;
}

/** Additional account row with name, email, plan, chat count, status badge and sign-in, sign-out and conditional delete actions. */
function accountRow(account: EngineAccountView): string {
  if (account.provider || account.providerInvalid) return linkedRow(account);
  const disabled = Boolean(busy) || app.backendUnavailable;
  const accountDisabled = disabled || Boolean(account.authBusy);
  const sub = accountSub(account);
  const actions: string[] = [...commonControls(account.engine, account.id)];
  const login = account.login;
  actions.push(recheckButton(account.id, accountDisabled));
  if (!login && (account.state === 'login-required' || account.state === 'unknown')) actions.push(button(busy?.action === 'start' && busy.id === account.id ? t('engines.acct.btn.getUrl') : t(account.state === 'unknown' ? 'engines.acct.btn.relogin' : 'engines.acct.btn.login'), 'start', account.id, accountDisabled, false, 'quiet'));
  if (!login && account.state !== 'login-required' && account.state !== 'checking') {
    actions.push(button(busy?.action === 'logout' && busy.id === account.id ? t('engines.acct.btn.loggingOut') : t('engines.acct.btn.logout'), 'logout', account.id, accountDisabled, false, 'quiet'));
  }
  if (!login && accountDeletable(account.state)) {
    actions.push(button(t('engines.acct2.deleteAria', { name: account.name }), 'delete', account.id, accountDisabled, true, 'trash'));
  }
  return rowShell(account.engine, account.id, rowTitle(account.engine, account.id, account.name), subLine(stateText(account.state), [t('engines.acct2.addedHere'), sub]), actions,
    renameBlock(account.engine, account.id, account.name) + (accountDeletable(account.state) ? '' : creditBlock(account.engine, account.id, account.limits, account.creditUse === true))
      + loginBlock(account, disabled) + defaultNotice(account, disabled));
}

/** Static detail header text for back navigation, breadcrumbs, title and connected computer. Write only changes. */
function paintDetailHead(engine: EngineId): void {
  const label = ENGINE_LABELS[engine];
  const put = (id: string, text: string) => { const element = document.getElementById(id); if (element && element.textContent !== text) element.textContent = text; };
  // Preserve focus and selection by reusing icon and logo containers when their generated key matches.
  const paint = (element: HTMLElement | null, key: string, build: () => void) => { if (element && element.dataset.paintKey !== key) { element.dataset.paintKey = key; build(); } };
  const back = document.getElementById('eng-detail-back');
  paint(back, `${uiLocale()}`, () => { if (back) back.innerHTML = `${icon('caret-left', 14)}<span>${escapeHtml(t('engines.acct2.back'))}</span>`; });
  back?.setAttribute('aria-label', t('engines.acct2.backAria'));
  // The final breadcrumb in Settings / Engines and accounts / <engine> is the current location.
  const crumb = document.getElementById('eng-detail-crumb');
  crumb?.classList.add('sv2-crumb');
  paint(crumb, `${uiLocale()}|${engine}`, () => {
    const names = t('engines.acct2.crumb', { label }).split(' / ');
    crumb?.replaceChildren(...names.flatMap((name, index) => {
      const item = node('span', 'sv2-crumb-item', name);
      if (index === names.length - 1) item.setAttribute('aria-current', 'page');
      if (!index) return [item];
      const sep = node('span', 'sv2-crumb-sep', '/');
      sep.setAttribute('aria-hidden', 'true');
      return [sep, item];
    }));
  });
  // Title row with a 28px engine logo and engine account title, plus Add account on the right.
  document.getElementById('eng-detail-title')?.closest('.eng-detail-head')?.classList.add('sv2-head');
  document.getElementById('eng-detail-actions')?.classList.add('sv2-head-actions');
  const title = document.getElementById('eng-detail-title');
  paint(title, `${uiLocale()}|${engine}`, () => { if (title) title.innerHTML = `<span class="eng-detail-logo" aria-hidden="true">${engineBrand(engine, 28)}</span><span class="eng-detail-name">${escapeHtml(t('engines.acct.row.title', { label }))}</span>`; });
  const lead = document.getElementById('eng-detail-lead');
  if (lead) { lead.hidden = false; put('eng-detail-lead', t('engines.acct2.lead')); }
  // In remote windows always identify the computer owning the accounts below the title.
  const host = connectedComputerName();
  const hostLine = document.getElementById('eng-detail-host');
  if (hostLine) { hostLine.hidden = !host; put('eng-detail-host', host ? t('engines.acct2.onHost', { host }) : ''); }
}

/**
 * Show the top engine card only when action is relevant, such as missing installation, unsupported version, installation or update progress, or manual update instructions.
 * Hide it during normal operation (installed, current or version check only). The overview row provides update and version check buttons.
 */
function renderDetailInstall(engine: EngineId, info: EngineInfo | undefined, host: HTMLElement): void {
  const key = info ? `detail|${installRenderKey(engine, info)}` : '';
  if (host.dataset.installKey === key) return;
  host.dataset.installKey = key;
  let block = info ? engineInstallBlock(engine, info, 'overview') : null;
  // Append executable details for manual paths, environment variables and missing binaries here because 'overview' omits them.
  const head = info ? enginePathOutside(engine, info) : [];
  if (head.length) {
    if (!block) { block = document.createElement('div'); block.className = 'lair-engine-install-block'; }
    block.prepend(...head);
  }
  if (block) {
    // Mark the check button so in-place rebuilds use the same sv2 style applied to buttons below.
    block.querySelectorAll<HTMLElement>('[data-path-wrap]').forEach(wrap => { wrap.dataset.pathStyle = 'sv2'; });
    block.querySelectorAll<HTMLElement>('[data-eng-role="version"]').forEach(item => item.remove());
    block.querySelectorAll<HTMLButtonElement>('button').forEach(item => {
      const primary = item.classList.contains('btn-primary');
      item.classList.remove('btn-ghost', 'btn-primary');
      item.classList.add('sv2-btn', 'is-small');
      if (primary) item.classList.add('is-primary');
    });
  }
  const shown = block && block.childElementCount ? block : null;
  host.hidden = !shown;
  host.replaceChildren(...(shown ? [shown] : []));
}

/**
 * Row display values for comparison. Exclude limit figures, last check time and model lists so changes to those alone do not rerender the list.
 * Keep name, status, description, email, plan, login card, chat count, connection settings, key presence and availability to reflect changes.
 */
function accountShape(item: EngineAccountView): unknown[] {
  return [item.id, item.name, item.engine, item.state, item.detail, item.detailI18n, item.logoutNote, item.logoutNoteI18n, item.email, item.plan, item.login,
    item.usedBy, item.provider, item.providerInvalid, item.hasKey, item.available, item.authBusy, creditStatusLabel(item.limits), item.creditUse === true,
    item.limits?.resetCredits ?? null, resetCreditBusy(item.engine, item.id), creditUseSaving];
}

/** Capture key and model fields just before rerendering. Keep them only within the render call and never persist them. */
interface KeptField { value?: string; focused: boolean; start: number | null; end: number | null; direction: 'forward' | 'backward' | 'none' | null; scrollTop: number }
function keepField(input: HTMLInputElement | HTMLTextAreaElement): KeptField {
  return { focused: document.activeElement === input, start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection, scrollTop: input.scrollTop };
}
/** Restore selection and scroll, skipping unsupported selection. Restore focus only if nothing else has taken it. */
function restoreField(input: HTMLInputElement | HTMLTextAreaElement, kept: KeptField): void {
  const free = !document.activeElement || document.activeElement === document.body || document.activeElement === input;
  if (!kept.focused || !free || input.disabled) return;
  input.focus({ preventScroll: true });
  try { if (typeof kept.start === 'number' && typeof kept.end === 'number') input.setSelectionRange(kept.start, kept.end, kept.direction ?? undefined); } catch { /* Field does not support selection. */ }
  input.scrollTop = kept.scrollTop;
}

/**
 * Render account details with engine login, additional accounts and Add account. Clear the view for engines without additional account support.
 * Rerender only on content changes and preserve login codes, rename text, Korean IME composition and focus.
 */
export function renderAccountDetail(): void {
  sweepEntries();
  const engine = engineDetailNow();
  // Recheck local account servers only on opening an engine view, never on rerenders of the same engine.
  localRowsSync(engine && settingsPageVisible() ? engine : null);
  const box = document.getElementById('eng-detail');
  const list = document.getElementById('eng-detail-list');
  const actions = document.getElementById('eng-detail-actions');
  if (!engine || !box || !list || !actions) { if (renaming) renaming = null; renderedKey = ''; return; }
  if (renaming && renaming.engine !== engine) renaming = null;
  box.dataset.engine = engine;
  paintDetailHead(engine);
  const info = app.snapshot?.engines?.[engine];
  const install = document.getElementById('eng-detail-install');
  // Reuse overview components for installation and update stages (waiting, downloading, installing, checking) and trailing content. Do not invent numeric progress.
  if (install) renderDetailInstall(engine, info, install);
  const policy = document.getElementById('eng-detail-policy');
  if (!info?.capabilities?.accounts) { list.replaceChildren(); actions.replaceChildren(); policy?.replaceChildren(); renderedKey = ''; return; }
  // Render once after Korean IME composition ends to avoid interrupting input.
  if (composing) { renderDeferred = true; return; }
  // When local connections are hidden in release builds (LOCAL_MODELS_PUBLIC), skip local account rows and server checks.
  const accounts = (info.accounts ?? []).filter(item => LOCAL_MODELS_PUBLIC || item.provider?.kind !== 'local');
  loadKeyStatus();
  localRowsEnsure(engine, localAccountUrls(accounts));
  const draft = drafts.get(engine);
  // Exclude typed text from the state key so typing alone cannot trigger a render that clears the key field. Restore from draft, rowEdits and renaming.
  const editShape = accounts.map(item => { const edit = rowEdits.get(item.id); return edit ? [item.id, edit.mode, edit.notice, edit.needsKey] : null; });
  const key = JSON.stringify([engine, info.state, info.account, info.login, info.appLogin, info.install, accounts.map(accountShape), busy, engineLoginBusy(), app.backendUnavailable,
    keyStatus, inputOpen(), inputBlockReason(), draft ? [draft.kind, draft.notice, localFormKey(engine)] : null, editShape, localRowsKey(engine), accountsV2(), uiLocale(), connectedComputerName(),
    // Rerender rows when aliases, removal or defaults change. Exclude rename text to avoid rerendering on typing alone.
    app.snapshot?.engineLogins?.[engine] ?? null, creditStatusLabel(info.limits), app.snapshot?.engineLogins?.[engine]?.creditUse === true, info.limits?.resetCredits ?? null,
    resetCreditBusy(engine, 'default'), creditUseSaving, defaultRef(engine), renaming ? [renaming.id, renaming.error, renaming.saving] : null,
    [...entryCreated], [...startedHere], [...noticeDismissed]]);
  if (renderedKey === key && !renameFocusPending) return;
  renderedKey = key;
  const active = document.activeElement as HTMLElement | null;
  // Keep model field focus details (form type, engine/account ID, field name, selection, scroll) within this call. Restore only to the same ID after rendering.
  const focusedField = active && box.contains(active) && (active.dataset.linkField || active.dataset.editField)
    ? { form: active.dataset.linkField ? 'link' : 'edit', owner: active.dataset.linkField ? engine : active.closest<HTMLElement>('[data-edit-form]')?.dataset.editForm ?? '',
      name: (active.dataset.linkField ?? active.dataset.editField)!, kept: keepField(active as HTMLInputElement | HTMLTextAreaElement) }
    : undefined;
  // Preserve pasted codes and focus across renders as in _apRenderOnly. Track every row's code field by account ID.
  const codes = new Map<string, KeptField>();
  list.querySelectorAll<HTMLInputElement>('input[data-account-code], input[data-engine-code]').forEach(input => {
    codes.set(input.dataset.accountCode !== undefined ? `account|${input.dataset.accountCode}` : `engine|${input.dataset.engineCode ?? ''}`, { ...keepField(input), value: input.value });
  });
  // Move the API key element itself without copying its value to state, only for matching form type and engine/account ID.
  const keys = new Map<string, HTMLInputElement>();
  list.querySelectorAll<HTMLInputElement>('input[type="password"][data-link-key]').forEach(input => {
    keys.set(`${input.closest('[data-link-form]') ? 'link' : 'edit'}|${input.dataset.linkKey ?? ''}`, input);
  });
  const keyFocus = [...keys.values()].find(input => input === document.activeElement);
  const keyKept = keyFocus ? keepField(keyFocus) : undefined;
  const rename = list.querySelector<HTMLInputElement>('[data-rename-input]');
  const renameKept = rename ? { id: rename.dataset.renameInput, focused: active === rename, start: rename.selectionStart, end: rename.selectionEnd } : undefined;
  // Return focus to the clicked button even if it was recreated.
  const pressed = active && box.contains(active) && active.dataset.accountAction ? { action: active.dataset.accountAction, id: active.dataset.accountId ?? '' } : undefined;
  const label = ENGINE_LABELS[engine];
  const disabled = Boolean(busy) || app.backendUnavailable;
  // Outside macOS the host refuses extra agy accounts, so show the reason instead of the add button.
  const splitUnsupported = engine === 'agy' && window.lair.hostPlatform !== 'darwin';
  actions.innerHTML = splitUnsupported ? '' : button(busy?.action === 'add' ? t('engines.acct.btn.adding') : t('engines.acct.btn.add'), 'add', engine, disabled, false, 'primary');
  const v2 = accountsV2();
  const refNone = defaultRef(engine).kind === 'none';
  const notes = (v2 && refNone ? `<p class="lair-setup-error eng-detail-note" role="status">${escapeHtml(t('engines.acct2.noDefaultBanner'))}</p>` : '')
    + (splitUnsupported ? `<p class="eng-detail-note sv2-entry-note" role="note">${escapeHtml(wireLocal({ key: 'wireEngine.agy.accountSplitUnsupported' }, ''))}</p>` : '');
  // Footer strip with help and Add connection (formerly in the header). Hide the link for unsupported engines such as agy.
  const linkAddShown = engine !== 'agy' && keyStatus && !linkRemote();
  const linkAddBlocked = disabled || Boolean(draft) || !inputOpen();
  const foot = splitUnsupported ? '' : `<div class="sv2-foot"><span>${escapeHtml(t(!linkAddShown ? 'engines.acct2.footLoginOnly' : LOCAL_MODELS_PUBLIC ? 'engines.acct2.foot' : 'engines.acct2.footNoLocal'))}</span>`
    + `${linkAddShown ? `<button type="button" class="sv2-link" data-account-action="link-open" data-account-id="${engine}"${linkAddBlocked ? ' disabled' : ''}${inputOpen() ? '' : ` title="${escapeHtml(inputBlockReason())}"`}>${escapeHtml(t('engines.acct.btn.linkAdd'))}</button>` : ''}</div>`;
  const limitsNote = `<p class="eng-detail-note sv2-entry-note">${escapeHtml(recoveryText('recovery.accounts.multiAccountTerms'))}</p>`;
  list.classList.add('sv2-card');
  list.setAttribute('aria-label', t('engines.acct2.listAria', { label }));
  // Close context menus opened from these rows before replacing the entire list because their targets disappear.
  closeContextMenuIn(list);
  list.innerHTML =notes + entryBox(engine, info, accounts, { shown: Boolean(linkAddShown), blocked: linkAddBlocked }) + `<div role="list" class="eng-acct-list">${draft ? linkForm(engine, draft) : ''}${defaultRow(engine, info)}${accounts.map(accountRow).join('')}</div>${limitsNote}${foot}`;
  // Below the card, show two policy columns, the Claude and Codex CLI login guide and existing detail sections. Preserve expanded sections across renders.
  if (policy) {
    const opened = new Set(Array.from(policy.querySelectorAll<HTMLDetailsElement>('details[open][data-collapse]')).map(item => item.dataset.collapse));
    const box = (title: string, body: string[]) => `<div class="eng-policy-box"><h4 class="eng-policy-title">${escapeHtml(title)}</h4>${body.map(line => `<p class="eng-policy-body">${escapeHtml(line)}</p>`).join('')}</div>`;
    const cliShown = !engineLoginRemoved(engine) && (engine === 'claude' || engine === 'codex');
    // Collapse additional account folder and rule explanations under Details, including settings inheritance and isolation.
    const collapse = (id: string, summary: string, text: string) => `<details class="sv2-collapse" data-collapse="${id}"><summary>${escapeHtml(summary)}</summary><p class="sp-desc">${escapeHtml(text)}</p></details>`;
    policy.innerHTML = (v2 ? `<div class="eng-policy-grid">${box(t('engines.acct2.policy.deleteTitle'), [t('engines.acct2.policy.deleteBody'), t('engines.acct2.intro')])}`
        + `${box(t('engines.acct2.policy.protectTitle'), [t('engines.acct2.defaultScope'), t('engines.acct2.policy.protectBody')])}</div>` : '')
      + (cliShown ? cliGuide(engine, info) : '')
      + (engineTexts(engine) && !splitUnsupported ? collapse('folders', t('engines.acct.details.folders'), engineTexts(engine)!.note) : '')
      + (engine === 'agy' ? '' : collapse('links', t('engines.acct.details.links'), t('engines.acct.linkNote')));
    policy.querySelectorAll<HTMLDetailsElement>('details[data-collapse]').forEach(item => { if (opened.has(item.dataset.collapse)) item.open = true; });
  }
  // Reuse engine-login.ts for Grok. Disable modification buttons in view-only mode.
  const slot = list.querySelector<HTMLElement>('[data-grok-slot]');
  if (slot) {
    // For agy failures to obtain a URL or terminal connection, offer engine terminal login. Open the terminal pane after leaving settings.
    const block = engineLoginBlock(engine, info, engine === 'agy' ? {
      needed: accountsText('agy.login.needed'),
      terminalLogin: () => {
        afterLeavingSettings(() => {
          if (app.backendUnavailable) return;
          if (!inputOpen()) { toast(inputBlockReason()); return; }
          void openEngineTerminal(engine, undefined, null, { inPlaceWhenFull: true, peek: true });
        });
      },
    } : {});
    if (block && !inputOpen()) block.querySelectorAll<HTMLButtonElement>('button[data-role]:not([data-role="login:copy"])').forEach(item => { item.disabled = true; item.title = inputBlockReason(); });
    if (block) slot.append(block); else slot.remove();
  }
  paintBusy(actions, engine);
  paintBusy(list, engine);
  if (policy) paintBusy(policy, engine);
  // Reuse the existing key element only if the form type and engine/account ID still match. Never leak it to another account.
  list.querySelectorAll<HTMLInputElement>('input[type="password"][data-link-key]').forEach(fresh => {
    const old = keys.get(`${fresh.closest('[data-link-form]') ? 'link' : 'edit'}|${fresh.dataset.linkKey ?? ''}`);
    if (!old) return;
    old.disabled = fresh.disabled;
    fresh.replaceWith(old);
    if (keyKept && old === keyFocus) restoreField(old, keyKept);
  });
  codes.forEach((kept, id) => {
    const [kind, owner] = [id.slice(0, id.indexOf('|')), id.slice(id.indexOf('|') + 1)];
    const input = list.querySelector<HTMLInputElement>(kind === 'account' ? `input[data-account-code="${CSS.escape(owner)}"]` : `input[data-engine-code="${CSS.escape(owner)}"]`);
    if (!input) return;
    if (kind === 'engine' && input.disabled) return;
    input.value = kept.value ?? '';
    restoreField(input, kept);
  });
  const field = list.querySelector<HTMLInputElement>('[data-rename-input]');
  if (field) {
    if (renameFocusPending) { renameFocusPending = false; field.focus(); field.select(); }
    else if (renameKept?.focused && renameKept.id === field.dataset.renameInput) {
      field.focus();
      if (renameKept.start !== null && renameKept.end !== null) field.setSelectionRange(renameKept.start, renameKept.end);
    }
  } else renameFocusPending = false;
  if (focusedField) {
    // Restore only to the same form type, engine/account ID and field name. Respect intervening focus changes (restoreField).
    const target = focusedField.form === 'link'
      ? list.querySelector<HTMLElement>(`[data-link-form="${CSS.escape(focusedField.owner)}"] [data-link-field="${CSS.escape(focusedField.name)}"]`)
      : list.querySelector<HTMLElement>(`[data-edit-form="${CSS.escape(focusedField.owner)}"] [data-edit-field="${CSS.escape(focusedField.name)}"]`);
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) restoreField(target, focusedField.kept);
    else if (target && focusedField.kept.focused && (!document.activeElement || document.activeElement === document.body)) target.focus({ preventScroll: true });
  } else if (!field?.matches(':focus')) {
    // Immediately after starting login, focus that row's first login button or link. If the panel is missing, wait for the next render.
    const row = pendingDeviceFocus ? list.querySelector<HTMLElement>(`[data-account-row="${CSS.escape(pendingDeviceFocus)}"]`) : null;
    const device = row?.querySelector<HTMLElement>('.sp-ap-device')?.querySelector<HTMLElement>('button:not([disabled]), a[href]');
    if (device) device.focus();
    else if (pendingEntryFocus === engine) {
      const target = box.querySelector<HTMLElement>(`[data-account-action="login-new"][data-account-id="${CSS.escape(engine)}"]:not([disabled])`)
        ?? box.querySelector<HTMLElement>(`[data-account-action="add"][data-account-id="${CSS.escape(engine)}"]:not([disabled])`);
      if (target) { target.focus(); pendingEntryFocus = null; }
    } else {
      const want = pendingButtonFocus ?? pressed;
      if (want) box.querySelector<HTMLElement>(`[data-account-action="${CSS.escape(want.action)}"][data-account-id="${CSS.escape(want.id)}"]:not([disabled])`)?.focus();
    }
    if (device || (row && !row.querySelector('.sp-ap-device'))) pendingDeviceFocus = null;
  }
  pendingButtonFocus = null;
}

/** Read and immediately clear the key field. Never retain the key in state or across renders. */
function takeKey(host: HTMLElement, id: string): string {
  const input = host.querySelector<HTMLInputElement>(`[data-link-key="${CSS.escape(id)}"]`);
  if (!input) return '';
  const value = input.value.trim();
  input.value = '';
  return value;
}

function newDraft(engine: EngineId): LinkDraft {
  return { kind: 'api-key', name: autoLinkName(engine), nameAuto: true, url: '', auth: 'bearer', api: 'chat_completions', models: '', notice: '' };
}

/** Find the created account ID by name in the new snapshot. */
function createdId(result: unknown, engine: EngineId, name: string, before: Set<string>): string | undefined {
  const list = (result as { engines?: Partial<Record<EngineId, { accounts?: EngineAccountView[] }>> } | null)?.engines?.[engine]?.accounts ?? [];
  return list.find(item => !before.has(item.id) && item.name === name)?.id ?? list.find(item => !before.has(item.id))?.id;
}

/** Create a connection via account-create, save the key in the main process, load models, then call account-provider-update. Report failures by stage and keep the created account. */
async function saveLink(engine: EngineId, host: HTMLElement, fetchModels: boolean): Promise<void> {
  const draft = drafts.get(engine);
  if (!draft || busy || app.backendUnavailable) return;
  if (draft.kind === 'local') { await saveLocal(engine, draft); return; }
  const key = takeKey(host, engine);
  const fail = (text: string) => { draft.notice = text; scheduleRender(); };
  const name = draft.name.trim();
  if (!name) return fail(t('engines.acct.err.nameRequired'));
  const models = draft.kind === 'api-key' ? [] : parseModels(draft.models);
  if (models.length > MAX_MODELS) return fail(t('engines.acct.err.modelLimit', { max: MAX_MODELS }));
  if (draft.kind === 'api-key' && !key) return fail(t('engines.acct.err.apiKeyRequired'));
  if (key && keyStatus && !keyStatus.available) return fail(keyStatus.reason ?? t('engines.acct.err.noKeyStore'));
  if (draft.kind !== 'api-key' && !draft.url.trim() && draft.kind === 'custom') return fail(t('engines.acct.err.urlRequired'));
  const provider: ProviderConfig = draft.kind === 'api-key' ? { kind: 'api-key', models: [], needsKey: true }
    : { kind: draft.kind, baseUrl: draft.url.trim(), models, needsKey: draft.kind === 'custom' && Boolean(key),
      ...(engine === 'claude' && draft.kind === 'custom' ? { auth: draft.auth } : {}), ...(engine === 'grok' && draft.kind === 'custom' ? { api: draft.api } : {}) };
  const before = new Set((app.snapshot?.engines?.[engine]?.accounts ?? []).map(item => item.id));
  const action: LinkAction = fetchModels ? 'link-save-fetch' : 'link-save';
  busy = { action, id: engine };
  draft.notice = '';
  scheduleRender();
  try {
    await accountBusy.run(busyKeyOf(engine, action, engine), action, async () => {
      let id: string | undefined;
      try {
        const result = await window.lair.request({ kind: 'account-create', engine, name, provider });
        id = createdId(result, engine, name, before);
      } catch (reason) {
        draft.notice = t('engines.acct.err.createLink', { reason: messageOf(reason) });
        return;
      }
      // The account now exists. Close the input row and report any failure with its stage message.
      drafts.delete(engine);
      const stop = (text: string, edit?: RowEdit) => { toast(text, 7000); if (id && edit) rowEdits.set(id, edit); };
      if (!id) { toast(t('engines.acct.toast.linkCreatedContinue'), 6000); return; }
      if (key) {
        try { await storeProviderKey(id, key); }
        catch (reason) { stop(t('engines.acct.toast.keySaveFail', { reason: messageOf(reason) }), { mode: 'key', models: models.join('\n'), needsKey: provider.needsKey, notice: '' }); return; }
      }
      if (!fetchModels) { toast(t('engines.acct.toast.linkCreated')); return; }
      let loaded: string[];
      try {
        const result = await window.lair.request({ kind: 'account-provider-models', accountId: id }) as { models?: string[] };
        loaded = Array.isArray(result?.models) ? result.models : [];
      } catch (reason) {
        stop(t('engines.acct.toast.modelsLoadFail', { reason: messageOf(reason) }), { mode: 'models', models: models.join('\n'), needsKey: provider.needsKey, notice: '' });
        return;
      }
      if (!loaded.length) { stop(t('engines.acct.toast.modelsNone'), { mode: 'models', models: models.join('\n'), needsKey: provider.needsKey, notice: '' }); return; }
      if (loaded.length > MAX_MODELS) {
        const filled = fillModels(loaded);
        stop(t('engines.acct.toast.modelsLoaded'), { mode: 'models', models: filled.text, needsKey: provider.needsKey, notice: filled.notice });
        return;
      }
      try { await window.lair.request({ kind: 'account-provider-update', accountId: id, models: loaded }); toast(t('engines.acct.toast.linkCreatedModels', { n: loaded.length })); }
      catch (reason) { stop(t('engines.acct.toast.modelsSaveFail', { reason: messageOf(reason) }), { mode: 'models', models: loaded.join('\n'), needsKey: provider.needsKey, notice: '' }); }
    });
  } finally {
    await finish(false);
  }
}

/**
 * Save the selected local server and models (accounts-local.ts) as a new connected account. If a local account matches the engine and address,
 * append the selected models to it via account-provider-update instead. No key is used. Blank names default to a product-based name.
 */
async function saveLocal(engine: EngineId, draft: LinkDraft): Promise<void> {
  const fail = (text: string) => { draft.notice = text; scheduleRender(); };
  const choice = localChoice(engine, draft.url);
  if ('error' in choice) return fail(choice.error);
  const existing = localExisting(engine);
  const merged = existing ? [...new Set([...(existing.provider?.models ?? []), ...choice.models])] : choice.models;
  if (merged.length > MAX_MODELS) return fail(t('engines.acct.err.modelLimit', { max: MAX_MODELS }));
  const taken = new Set([...(app.snapshot?.engines?.[engine]?.accounts ?? []).map(item => item.name), engineLoginLabel(engine)].map(item => item.toLowerCase()));
  const name = draft.name.trim() || localDefaultName(choice.product, taken);
  busy = { action: 'link-save', id: engine };
  draft.notice = '';
  scheduleRender();
  try {
    await accountBusy.run(busyKeyOf(engine, 'link-save', engine), 'link-save', async () => {
      try {
        if (existing) {
          await window.lair.request({ kind: 'account-provider-update', accountId: existing.id, models: merged });
          toast(t('engines.acct.local.toast.added', { n: merged.length - (existing.provider?.models.length ?? 0) }));
        } else {
          await window.lair.request({ kind: 'account-create', engine, name, provider: { kind: 'local', baseUrl: choice.baseUrl, models: choice.models, needsKey: false } });
          toast(t('engines.acct.toast.linkCreatedModels', { n: choice.models.length }));
        }
        drafts.delete(engine);
        localClose(engine);
      } catch (reason) {
        draft.notice = existing ? t('engines.acct.toast.modelsSaveFail', { reason: messageOf(reason) }) : t('engines.acct.err.createLink', { reason: messageOf(reason) });
      }
    });
  } finally {
    await finish(false);
  }
}

async function runLink(action: LinkAction, id: string, host: HTMLElement): Promise<void> {
  const engine = (host.dataset.engine ?? 'claude') as EngineId;
  // Server discovery and availability checks are reads that run independently of other pending requests.
  if (action === 'local-rescan') { localRescan(engine); return; }
  if (action === 'local-load') { localLoadManual(engine, drafts.get(engine)?.url ?? ''); return; }
  if (action === 'row-local-recheck') {
    const url = app.snapshot?.engines?.[engine]?.accounts?.find(item => item.id === id)?.provider?.baseUrl;
    if (url) localRowsRecheck(engine, url);
    return;
  }
  if (action === 'link-open') { if (!drafts.has(engine)) { drafts.set(engine, newDraft(engine)); loadKeyStatus(true); } scheduleRender(); return; }
  if (action === 'link-cancel') { if (!busy) { takeKey(host, engine); drafts.delete(engine); localClose(engine); scheduleRender(); } return; }
  if (action === 'link-save' || action === 'link-save-fetch') { await saveLink(engine, host, action === 'link-save-fetch'); return; }
  const account = app.snapshot?.engines?.[engine]?.accounts?.find(item => item.id === id);
  if (!account) return;
  if (action === 'row-cancel') { if (!busy) { takeKey(host, id); rowEdits.delete(id); scheduleRender(); } return; }
  if (busy || app.backendUnavailable) return;
  const edit = rowEdits.get(id);
  if (action === 'key-open') { rowEdits.set(id, { mode: 'key', models: '', needsKey: Boolean(account.provider?.needsKey), notice: '' }); loadKeyStatus(true); scheduleRender(); return; }
  if (action === 'models-open') {
    rowEdits.set(id, { mode: 'models', models: (account.provider?.models ?? []).join('\n'), needsKey: Boolean(account.provider?.needsKey), notice: '' });
    // Recheck once on opening a local model row to populate checkboxes with current server models.
    if (account.provider?.kind === 'local' && account.provider.baseUrl) localRowsRecheck(engine, account.provider.baseUrl);
    scheduleRender();
    return;
  }
  if (!edit) return;
  busy = { action, id };
  scheduleRender();
  try {
    await accountBusy.run(busyKeyOf(engine, action, id), action, async () => {
      if (action === 'key-save') {
        const key = takeKey(host, id);
        if (!key) { edit.notice = t('engines.acct.toast.keyRequired'); return; }
        try { await storeProviderKey(id, key); rowEdits.delete(id); toast(t('engines.acct.toast.keySaved')); }
        catch (reason) { edit.notice = t('engines.acct.toast.keySaveFail', { reason: messageOf(reason) }); }
      } else if (action === 'models-fetch') {
        try {
          const result = await window.lair.request({ kind: 'account-provider-models', accountId: id }) as { models?: string[] };
          const loaded = Array.isArray(result?.models) ? result.models : [];
          if (!loaded.length) edit.notice = t('engines.acct.toast.modelsNone');
          else { const filled = fillModels(loaded); edit.models = filled.text; edit.notice = filled.notice; }
        } catch (reason) { edit.notice = t('engines.acct.toast.modelsLoadFail', { reason: messageOf(reason) }); }
      } else if (action === 'models-save') {
        const models = parseModels(edit.models);
        if (models.length > MAX_MODELS) edit.notice = t('engines.acct.err.modelLimit', { max: MAX_MODELS });
        else {
          try {
            await window.lair.request({ kind: 'account-provider-update', accountId: id, models, ...(account.provider?.kind === 'custom' ? { needsKey: edit.needsKey } : {}) });
            rowEdits.delete(id); toast(t('engines.acct.toast.modelsSaved'));
          } catch (reason) { edit.notice = t('engines.acct.toast.modelsSaveFail', { reason: messageOf(reason) }); }
        }
      }
    });
  } finally {
    await finish(false);
  }
}

/** Delete or remove confirmation result. If deleting the new chat default, require a replacement selection first. */
interface ChangePlan { engine: EngineId; eyebrow: string; title: string; body: string; confirmLabel: string; need: boolean; replaceLabel: string; allowLogin: boolean; note?: string; selfId: string; keepExternal?: boolean }
type ChangeChoice = { ok: false } | { ok: true; replacement?: string | null };
const REPLACE_NONE = '__none';

function dialogLine(text: string, className = ''): HTMLElement {
  const line = node('p', `eng-confirm-line ${className}`.trim(), text);
  return line;
}

async function confirmChange(plan: ChangePlan): Promise<ChangeChoice> {
  const content = node('div', 'eng-confirm');
  // CSS positions the small heading above the title without modifying the modal component.
  content.append(dialogLine(plan.eyebrow, 'eng-confirm-eyebrow'));
  // Remote confirmation dialogs also identify the computer whose settings will change.
  const computer = connectedComputerName();
  if (computer) content.append(dialogLine(t('engines.acct2.dlg.onHost', { host: computer })));
  if (plan.note) content.append(dialogLine(plan.note, 'sp-desc'));
  let select: HTMLSelectElement | undefined;
  let error: HTMLElement | undefined;
  if (plan.need) {
    const info = app.snapshot?.engines?.[plan.engine];
    select = node('select', 'eng-replace-select sp-select');
    select.setAttribute('aria-label', plan.replaceLabel);
    const options: Array<[string, string, boolean]> = [['', t('engines.acct2.dlg.replacePick'), true], [REPLACE_NONE, t('engines.acct2.dlg.replaceNone'), false]];
    if (plan.allowLogin && plan.selfId !== 'default' && !engineLoginRemoved(plan.engine)) options.push(['default', engineLoginLabel(plan.engine), false]);
    for (const item of info?.accounts ?? []) if (item.id !== plan.selfId) options.push([item.id, item.name, false]);
    for (const [value, label, placeholder] of options) {
      const option = node('option', '', label);
      option.value = value;
      if (placeholder) { option.disabled = true; option.selected = true; }
      select.append(option);
    }
    const field = node('label', 'eng-confirm-field');
    field.append(node('span', 'eng-confirm-label', plan.replaceLabel), select);
    error = dialogLine('', 'lair-setup-error');
    error.hidden = true;
    error.setAttribute('role', 'alert');
    content.append(dialogLine(t('engines.acct2.dlg.replaceWhy'), 'sp-desc'), field, dialogLine(t('engines.acct2.dlg.replaceNoneHint'), 'sp-desc'));
  }
  // Keep the warning that ongoing tasks and external CLI logins are unaffected.
  const warning = [...(plan.need ? [t('engines.acct2.defaultScope')] : []), t('engines.acct2.defaultRunning'), ...(plan.keepExternal ? [t('engines.acct2.dlg.keepExternal')] : [])];
  content.append(dialogLine(warning.join(' '), 'sv2-warn'));
  if (error) content.append(error);
  for (;;) {
    const ok = await confirmDialog({ title: plan.title, body: plan.body, confirmLabel: plan.confirmLabel, danger: true, ...(content.childElementCount ? { content } : {}) });
    if (!ok) return { ok: false };
    if (!select) return { ok: true };
    if (select.value) return { ok: true, replacement: select.value === REPLACE_NONE ? null : select.value };
    // If confirmed without a selection, explain why and reopen the dialog.
    if (error) { error.textContent = t('engines.acct2.dlg.replaceRequired'); error.hidden = false; }
  }
}

/** Button to refocus after rendering, for example after closing the rename field. */
let pendingButtonFocus: { action: string; id: string } | null = null;

/**
 * Track engines that opened a login terminal. On return to engine settings, recheck once and clear them. Keep pending if disconnected or input is blocked.
 * Subscribe to the settings view only while checks are pending. Defer unsubscribe to the next tick to avoid modifying hooks during iteration.
 */
const loginRecheck = new Set<EngineId>();
let stopRecheckHook: (() => void) | undefined;
export function watchLoginRecheck(engine: EngineId): void {
  loginRecheck.add(engine);
  stopRecheckHook ??= onSettingsShown(runLoginRechecks);
}
function runLoginRechecks(): void {
  if (!loginRecheck.size || settingsPageNow() !== 'engines' || app.backendUnavailable || !inputOpen()) return;
  for (const engine of [...loginRecheck]) {
    loginRecheck.delete(engine);
    // Requeue failed requests for another check on return.
    void window.lair.request({ kind: 'check-engine', engine }).then(snapshot => { acceptSnapshot(snapshot); }).catch(() => { watchLoginRecheck(engine); });
  }
  if (!loginRecheck.size) queueMicrotask(() => { if (!loginRecheck.size) { stopRecheckHook?.(); stopRecheckHook = undefined; } });
}

/** Handle default, rename, engine login removal or re-registration and CLI guide buttons. Peers without 'accounts-v2' lack these buttons and never reach here. */
async function runV2(action: Action, id: string, host: HTMLElement): Promise<void> {
  const engine = (host.dataset.engine ?? 'claude') as EngineId;
  const info = app.snapshot?.engines?.[engine];
  if (action === 'rename-cancel') {
    if (renaming?.saving) return;
    renaming = null;
    pendingButtonFocus = { action: 'rename-open', id };
    scheduleRender();
    return;
  }
  if (app.backendUnavailable) return;
  // Close settings first so the terminal is visible. Reuse the current pane if no slot is available.
  if (action === 'cli-terminal') {
    // For default Claude or Codex login, prefill a new shell only when login is required. The user presses Enter. Recheck current state after waiting for settings close confirmation.
    const command = engine === 'claude' ? 'claude auth login' : engine === 'codex' ? 'codex login' : '';
    const ready = (): boolean => {
      const latest = app.snapshot?.engines?.[engine];
      return Boolean(command) && !app.backendUnavailable && inputOpen() && !engineLoginRemoved(engine) && (latest?.state === 'login-required' || latest?.state === 'unknown') && !latest.install;
    };
    if (!busy && ready()) afterLeavingSettings(() => { if (ready()) { openShellTerminal(undefined, { command, typeOnly: true, inPlaceWhenFull: true }); watchLoginRecheck(engine); } });
    return;
  }
  if (busy) return;
  const nameOf = (): string => id === 'default' ? engineLoginLabel(engine) : info?.accounts?.find(item => item.id === id)?.name ?? '';
  if (action === 'rename-open') {
    renaming = { engine, id, value: nameOf(), error: '', saving: false };
    renameFocusPending = true;
    scheduleRender();
    return;
  }
  if (action === 'rename-save') {
    const state = renaming;
    if (!state || state.saving || state.id !== id) return;
    const name = state.value.trim();
    const alias = app.snapshot?.engineLogins?.[engine]?.name;
    const taken = [...(info?.accounts ?? []).filter(item => item.id !== id).map(item => item.name), ...(id !== 'default' && alias ? [alias] : [])];
    state.error = !name ? t('engines.acct2.renameEmpty') : taken.some(item => item.toLowerCase() === name.toLowerCase()) ? t('engines.acct2.renameDuplicate') : '';
    if (state.error) { renameFocusPending = true; scheduleRender(); return; }
    state.saving = true;
    busy = { action, id };
    scheduleRender();
    let accepted = false;
    try {
      await accountBusy.run(busyKeyOf(engine, action, id), action, async () => {
        accepted = acceptResult(await window.lair.request({ kind: 'account-rename', engine, account: id === 'default' ? 'default' : id, name }));
      });
      renaming = null;
      pendingButtonFocus = { action: 'rename-open', id };
      toast(t('engines.acct2.renamed'));
    } catch (reason) {
      state.error = t('engines.acct2.renameFail', { reason: messageOf(reason) });
      renameFocusPending = true;
    } finally {
      state.saving = false;
      await finish(accepted);
    }
    return;
  }
  // Confirm removal first. Leave busy unset while the dialog is open because no request is pending.
  let removal: { replacement?: string | null } | undefined;
  if (action === 'remove') {
    const need = defaultRef(engine).kind === 'login';
    const choice = await confirmChange({ engine, selfId: 'default', eyebrow: t('engines.acct2.dlg.eyebrowRemove'), title: t('engines.acct2.dlg.removeTitle', { name: engineLoginLabel(engine) }), body: t('engines.acct2.dlg.removeBody'),
      confirmLabel: t('engines.acct2.remove'), need, replaceLabel: t('engines.acct2.dlg.replaceRemove'), allowLogin: false, keepExternal: true });
    if (!choice.ok || busy) return;
    removal = need ? { replacement: choice.replacement ?? null } : {};
  }
  busy = { action, id };
  scheduleRender();
  let accepted = false;
  let rechecked = false;
  try {
    // Only cli-recheck shows waiting text beside the button after three seconds. Other actions just lock the button and show a spinner.
    await accountBusy.run(busyKeyOf(engine, action, id), action, async step => {
      if (action === 'set-default') {
        accepted = acceptResult(await window.lair.request({ kind: 'set-default-account', engine, account: id === 'default' ? 'default' : id }));
        toast(t('engines.acct2.defaultSet', { name: nameOf() }));
      } else if (action === 'restore') {
        accepted = acceptResult(await window.lair.request({ kind: 'engine-login-restore', engine }));
        toast(t('engines.acct2.restored'));
      } else if (action === 'remove') {
        accepted = acceptResult(await window.lair.request({ kind: 'engine-login-remove', engine, ...removal }));
        toast(t('engines.acct2.removeDone'));
      } else if (action === 'cli-recheck' || action === 'row-recheck') {
        await step(t('engines.progress.checking'), window.lair.request({ kind: 'check-engine', engine }).then(result => { accepted = acceptResult(result); }));
        rechecked = true;
      }
    }, { manual: action === 'cli-recheck' || action === 'row-recheck' });
  } catch (reason) {
    const text = messageOf(reason);
    toast(action === 'set-default' ? t('engines.acct2.defaultFail', { reason: text }) : action === 'restore' ? t('engines.acct2.restoreFail', { reason: text })
      : action === 'remove' ? t('engines.acct2.removeFail', { reason: text }) : text, 6000);
  } finally {
    // After rechecking, announce the clicked row's status. The guide's cli-recheck button reports the engine login row.
    await finish(accepted, () => {
      if (!rechecked) return;
      const rowId = action === 'row-recheck' ? id : 'default';
      const latest = app.snapshot?.engines?.[engine];
      const state = rowId === 'default' ? latest?.state : latest?.accounts?.find(item => item.id === rowId)?.state;
      if (state) toast(t('engines.acct2.recheck.result', { name: rowId === 'default' ? engineLoginLabel(engine) : nameOf(), state: engineStateBadge(state)[1] }));
    });
  }
}

/**
 * AI screen command account-notice-dismiss mirrors Later (entry-later) only when the account's default prompt is rendered and the settings body is visible.
 * Return false if unrendered or hidden behind navigation on narrow screens.
 */
export function dismissAccountNotice(accountId: string): boolean {
  if (!settingsPageVisible() || engineDetailNow() === null) return false;
  const drawn = Array.from(document.querySelectorAll<HTMLElement>('#eng-detail-list [data-entry-done]')).some(item => item.dataset.entryDone === accountId);
  if (!drawn) return false;
  noticeDismissed.add(accountId);
  scheduleRender();
  return true;
}

/**
 * AI screen command account-cli-guide toggles the guide only when that engine's details are visible and the guide exists. Leave its buttons unfocused.
 * Return 'hidden' if invisible or missing, 'same' if already in the requested state.
 */
export function setCliGuideOpen(engine: string, open: boolean): 'hidden' | 'same' | 'changed' {
  if (!settingsPageVisible() || engineDetailNow() !== engine) return 'hidden';
  const guide = document.querySelector<HTMLDetailsElement>('#eng-detail-policy details[data-collapse="cli"]');
  if (!guide) return 'hidden';
  if (guide.open === open) return 'same';
  guide.open = open;
  return 'changed';
}

const V2_ACTIONS: ReadonlySet<Action> = new Set<Action>(['set-default', 'rename-open', 'rename-save', 'rename-cancel', 'remove', 'restore', 'cli-terminal', 'cli-recheck', 'row-recheck']);

async function run(action: Action, id: string, host: HTMLElement): Promise<void> {
  // Guard again even with the button disabled because Enter in the code field also reaches here.
  if (CHANGING_ACTIONS.has(action) && !inputOpen()) return;
  if (V2_ACTIONS.has(action)) { await runV2(action, id, host); return; }
  if (isLinkAction(action)) { await runLink(action, id, host); return; }
  if (action === 'credit-toggle' || action === 'reset-credit') { await runCredit(action, (host.dataset.engine ?? 'codex') as EngineId, id); return; }
  if (action === 'login-new') { await loginNew((host.dataset.engine ?? 'claude') as EngineId); return; }
  if (action === 'entry-later') { noticeDismissed.add(id); scheduleRender(); return; }
  if (action === 'entry-cli') {
    // Expand the engine login guide and focus its first button.
    const guide = document.querySelector<HTMLDetailsElement>('#eng-detail-policy details[data-collapse="cli"]');
    if (guide) { guide.open = true; guide.querySelector<HTMLElement>('button:not([disabled])')?.focus(); }
    return;
  }
  if (action === 'terminal-login') {
    const engine = (host.dataset.engine ?? 'agy') as EngineId;
    if (app.backendUnavailable || busy) return;
    // As with cli-terminal, close settings first and use the current pane if no slot is available.
    afterLeavingSettings(() => {
      // Explain any block caused by changes while closing settings. A top banner already covers backend disconnection.
      if (app.backendUnavailable) return;
      if (!inputOpen()) { toast(inputBlockReason()); return; }
      if (id && !app.snapshot?.engines?.[engine]?.accounts?.some(item => item.id === id && item.engine === engine)) { toast(t('engines.acct.toast.accountGone')); return; }
      void openEngineTerminal(engine, undefined, id || null, { inPlaceWhenFull: true, peek: true });
    });
    return;
  }
  if (action === 'engine-start') {
    if (id !== 'grok' || app.backendUnavailable || busy || engineLoginBusy()) return;
    await runEngineLogin('grok', 'start');
    return;
  }
  if (action === 'cancel') {
    if (app.backendUnavailable) return;
    // Clean up using the account's engine even if the user switched engines while awaiting the response.
    const cancelEngine = entryCreated.get(id) ?? (host.dataset.engine ?? 'claude') as EngineId;
    const fromEntry = entryCreated.has(id);
    // Allow cancellation during other requests. Block only duplicate cancellation requests.
    const cancelKey = busyKeyOf(cancelEngine, action, id);
    if (accountBusy.running(cancelKey)) return;
    let accepted = false;
    await accountBusy.run(cancelKey, action, async () => {
      try {
        accepted = acceptResult(await window.lair.request({ kind: 'account-login', accountId: id, action: 'cancel' }));
      } catch (reason) {
        toast(t('engines.acct.toast.failLogin', { reason: messageOf(reason) }), 6000);
      }
    });
    if (!accepted) await refreshAllAndWait().catch(() => undefined);
    if (fromEntry) pendingEntryFocus = cancelEngine;
    entryCleanup(id);
    scheduleRender();
    return;
  }
  if (busy || app.backendUnavailable) return;
  const engine = (host.dataset.engine ?? 'claude') as EngineId;
  const label = ENGINE_LABELS[engine];
  const account = app.snapshot?.engines?.[engine]?.accounts?.find(item => item.id === id);
  if (action === 'copy') {
    if (account?.login?.url) void window.lair.copyText(account.login.url).then(() => toast(t('engines.acct.toast.copyUrl')), reason => toast(t('engines.acct.toast.copyFail', { reason: messageOf(reason) })));
    return;
  }
  if (action === 'copy-code') {
    if (account?.login?.code) void window.lair.copyText(account.login.code).then(() => toast(t('engines.acct.toast.copyCode')), reason => toast(t('engines.acct.toast.copyFail', { reason: messageOf(reason) })));
    return;
  }
  let name: string | null = null;
  let code = '';
  if (action === 'add') {
    const used = new Set((app.snapshot?.engines?.[engine]?.accounts ?? []).map(item => item.name.toLowerCase()));
    let index = 2;
    while (used.has(`${label} ${index}`.toLowerCase())) index++;
    name = await promptModal({ title: t('engines.acct.prompt.title', { label }), value: `${label} ${index}`, confirmLabel: t('engines.acct.prompt.create'), maxLength: 40,
      placeholder: t('engines.acct.prompt.placeholder'), validate: value => used.has(value.trim().toLowerCase()) ? t('engines.acct.prompt.duplicate') : '' });
    if (!name) return;
  }
  if (action === 'submit') {
    code = host.querySelector<HTMLInputElement>(`.sp-ap-auth-code[data-account-code="${CSS.escape(id)}"]`)?.value.trim() ?? '';
    if (!code) { toast(t('engines.acct.toast.pasteCode')); return; }
  }
  if (action === 'logout' && !await confirmDialog({ title: t('engines.acct.confirm.logoutTitle', { name: account?.name ?? label }),
    body: t('engines.acct.confirm.logoutBody', { name: account?.name ?? '', others: engineTexts(engine)?.otherLogins ?? t('engines.acct.otherLoginsGeneric', { label }) }), confirmLabel: t('engines.acct.confirm.logoutButton') })) return;
  // Before deleting the new chat default, select its replacement. Show backend rejection reasons verbatim.
  let replacement: string | null | undefined;
  if (action === 'delete') {
    if (!account) return;
    const linked = Boolean(account.provider || account.providerInvalid);
    const confirmLabel = account.state === 'login-required' || linked ? common('common.delete') : t('engines.acct.btn.deleteFolder');
    const ref = defaultRef(engine);
    const choice = await confirmChange({ engine, selfId: account.id, eyebrow: t('engines.acct2.dlg.eyebrowDelete'), title: t('engines.acct.confirm.deleteTitle', { name: account.name }), body: deleteConfirmBody(account, engine),
      confirmLabel, need: accountsV2() && ref.kind === 'account' && ref.id === account.id, replaceLabel: t('engines.acct2.dlg.replaceDelete'), allowLogin: true,
      ...(account.usedBy ? { note: t('engines.acct2.dlg.deleteUsed', { n: account.usedBy }) } : {}) });
    if (!choice.ok) return;
    replacement = choice.replacement;
  }
  if (action === 'start') { startedHere.add(id); clearCleanup(id); cleanupToasted.delete(id); }
  busy = { action, id };
  scheduleRender();
  let accepted = false;
  try {
    await accountBusy.run(busyKeyOf(engine, action, id), action, async () => {
      const result = action === 'add' ? await window.lair.request({ kind: 'account-create', engine, name: name! })
        : action === 'delete' ? await window.lair.request({ kind: 'account-delete', accountId: id, ...(replacement !== undefined ? { replacement } : {}) })
          // runV2 handles V2_ACTIONS above so they never reach here.
          : await window.lair.request({ kind: 'account-login', accountId: id, action: action as 'open' | 'start' | 'dismiss' | 'logout' | 'submit', ...(action === 'submit' ? { code } : {}) });
      // Open and start responses contain snapshots taken before the main process awaited browser launch. Ignore them to avoid overwriting cancellation and let finish fetch current state.
      accepted = action === 'open' || action === 'start' ? false : acceptResult(result);
      // Codex finishes without a code card if already signed in.
      if (action === 'start' && engine === 'codex') {
        const row = (result as { engines?: Partial<Record<EngineId, { accounts?: EngineAccountView[] }>> }).engines?.[engine]?.accounts?.find(item => item.id === id);
        if (row && !row.login && row.state === 'ready') { toast(t('engines.acct.toast.alreadyLoggedIn')); pendingEntryFocus = engine; }
      }
    });
  } catch (reason) {
    if (action === 'open') toast(settingsText('settings.login.failOpen', { label: ENGINE_LABELS[engine], detail: messageOf(reason) }), 6000);
    else toast(t(action === 'add' ? 'engines.acct.toast.failCreate' : action === 'delete' ? 'engines.acct.toast.failDelete' : action === 'logout' ? 'engines.acct.toast.failLogout' : 'engines.acct.toast.failLogin', { reason: messageOf(reason) }), 6000);
  } finally {
    await finish(accepted, () => {
      if (action === 'dismiss') {
        if (entryCreated.has(id)) pendingEntryFocus = engine;
        entryCleanup(id);
      }
    });
  }
}

/** Check immediately after queuing cleanup. Use the account engine recorded in the marker. */
function entryCleanup(id: string): void {
  const engine = entryCreated.get(id);
  if (!engine) return;
  clearCleanup(id);
  cleanupPending.set(id, engine);
  cleanupToasted.delete(id);
  sweepEntries();
}

/** Clear pending cleanup, attempt count, next attempt time and scheduled timer. */
function clearCleanup(id: string): void {
  cleanupPending.delete(id);
  cleanupTries.delete(id);
  cleanupNextAt.delete(id);
  const timer = cleanupTimers.get(id);
  if (timer !== undefined) clearTimeout(timer);
  cleanupTimers.delete(id);
}

function forgetEntry(id: string): void {
  entryCreated.delete(id);
  clearCleanup(id);
  cleanupToasted.delete(id);
}

/** Schedule one check per account. Dequeue when attempts run out. */
function scheduleCleanup(id: string, tries: number, reason = ''): void {
  if (!cleanupPending.has(id)) return;
  if (tries >= CLEANUP_MAX_TRIES) {
    clearCleanup(id);
    // Notify once per account only on the final failure when giving up.
    if (!cleanupToasted.has(id)) { cleanupToasted.add(id); toast(t('engines.acct2.entry.cleanFail', { reason }), 7000); }
    return;
  }
  if (cleanupTimers.has(id)) return;
  const delay = CLEANUP_DELAYS[tries - 1] ?? CLEANUP_DELAYS[CLEANUP_DELAYS.length - 1]!;
  cleanupNextAt.set(id, Date.now() + delay);
  cleanupTimers.set(id, setTimeout(() => {
    cleanupTimers.delete(id);
    void refreshAllAndWait().catch(() => undefined).then(() => scheduleRender());
  }, delay));
}

/**
 * Reconcile prompt-created accounts with the snapshot on every render.
 * When signed in, remove from cleanup and offer to set the default. Delete queued accounts when eligible.
 */
function sweepEntries(): void {
  // A newly created account may still be missing from the snapshot. Do not assume it is gone.
  if (busy?.action === 'login-new') return;
  for (const [id, engine] of [...entryCreated]) {
    const account = app.snapshot?.engines?.[engine]?.accounts?.find(item => item.id === id);
    if (!account) { if (app.snapshot?.engines?.[engine]?.accounts) forgetEntry(id); continue; }
    if (loggedIn(account.state)) { forgetEntry(id); startedHere.add(id); }
  }
  for (const [id, engine] of [...cleanupPending]) {
    if (!entryCreated.has(id)) { clearCleanup(id); continue; }
    if (cleanupRunning.has(id) || cleanupTimers.has(id)) continue;
    const account = app.snapshot?.engines?.[engine]?.accounts?.find(item => item.id === id);
    if (!account) { if (app.snapshot?.engines?.[engine]?.accounts) forgetEntry(id); continue; }
    if (isDefaultRow(engine, id)) continue;
    if (Date.now() < (cleanupNextAt.get(id) ?? 0)) continue;
    // Wait on 'checking' or a login in progress instead of treating deletion as impossible. Count an attempt and schedule another check.
    if (account.login || account.state === 'checking') {
      const tries = (cleanupTries.get(id) ?? 0) + 1;
      cleanupTries.set(id, tries);
      scheduleCleanup(id, tries);
      continue;
    }
    if (!accountDeletable(account.state)) continue;
    void cleanupOne(id, engine);
  }
}

async function cleanupOne(id: string, engine: EngineId): Promise<void> {
  cleanupRunning.add(id);
  const tries = (cleanupTries.get(id) ?? 0) + 1;
  cleanupTries.set(id, tries);
  try {
    await window.lair.request({ kind: 'account-delete', accountId: id });
    forgetEntry(id);
    pendingEntryFocus = engine;
  } catch (reason) {
    scheduleCleanup(id, tries, messageOf(reason));
  } finally {
    cleanupRunning.delete(id);
  }
  await refreshAllAndWait().catch(() => undefined);
  scheduleRender();
}

/** Sign in with Lair creates an automatically named account and immediately starts login. Leave defaults and engine login untouched. */
async function loginNew(engine: EngineId): Promise<void> {
  if (busy || app.backendUnavailable) return;
  const name = entryName(engine);
  const before = new Set((app.snapshot?.engines?.[engine]?.accounts ?? []).map(item => item.id));
  busy = { action: 'login-new', id: engine };
  scheduleRender();
  // Whether the response state was applied.
  const outcome: { accepted: boolean } = { accepted: false };
  try {
    await accountBusy.run(busyKeyOf(engine, 'login-new', engine), 'login-new', async () => {
      let id: string | undefined;
      try {
        const result = await window.lair.request({ kind: 'account-create', engine, name });
        id = createdId(result, engine, name, before);
      } catch (reason) {
        toast(t('engines.acct.toast.failCreate', { reason: messageOf(reason) }), 6000);
        return;
      }
      if (!id) return;
      entryCreated.set(id, engine);
      try {
        const result = await window.lair.request({ kind: 'account-login', accountId: id, action: 'start' });
        // Read the start response below without applying its pre-browser snapshot. Let finish fetch current state to avoid reviving a canceled card.
        outcome.accepted = false;
        // Already signed-in Codex accounts skip the code card and still get the default prompt.
        if (engine === 'codex') {
          const row = (result as { engines?: Partial<Record<EngineId, { accounts?: EngineAccountView[] }>> }).engines?.[engine]?.accounts?.find(item => item.id === id);
          if (row && !row.login && row.state === 'ready') { toast(t('engines.acct.toast.alreadyLoggedIn')); pendingEntryFocus = engine; }
        }
        pendingDeviceFocus = id;
      } catch (reason) {
        // A start exception alone does not prove the session ended. Skip automatic cleanup and allow retry or cleanup via cancel or close.
        toast(t('engines.acct2.entry.fail', { reason: messageOf(reason) }), 6000);
      }
    });
  } finally {
    await finish(outcome.accepted);
  }
}

let representativeSaving = false;
/**
 * Clone the saved app-wide policy and change only this engine's primary delegation account. Save using the policy view's values and request.
 * Leave the policy draft and its revision untouched. The revision check rejects intervening changes.
 */
async function setRepresentative(engine: EngineId, account: string): Promise<void> {
  const delegation = app.snapshot?.delegation;
  if (!delegation || representativeSaving) return;
  representativeSaving = true;
  try {
    const policy: RolePolicy = delegation.policy ? structuredClone(delegation.policy) : { roles: {}, rules: {} };
    policy.rules = { ...policy.rules, delegationAccounts: { ...policy.rules.delegationAccounts, [engine]: account } };
    await window.lair.request({ kind: 'set-role-policy', scope: 'global', policy, expectedRevision: delegation.policyRevision ?? '' });
    toast(accountsText('accounts.repSaved', { engine: ENGINE_LABELS[engine] }));
  } catch (reason) {
    toast(accountsText('accounts.repFail', { reason: messageOf(reason) }), 6000);
  } finally {
    representativeSaving = false;
    await refreshAllAndWait().catch(() => undefined);
    scheduleRender();
  }
}

let creditUseSaving = false;
/** Toggle credit use after limits for this account. Confirm once only when enabling because this authorizes spending. */
async function toggleCreditUse(engine: EngineId, id: string, on: boolean): Promise<void> {
  if (creditUseSaving) return;
  if (on) {
    const name = id === 'default' ? engineLoginLabel(engine) : app.snapshot?.engines?.[engine]?.accounts?.find(item => item.id === id)?.name ?? ENGINE_LABELS[engine];
    if (!await confirmDialog({ title: accountsText('accounts.creditUseConfirmTitle'), body: accountsText('accounts.creditUseConfirmBody', { name }), confirmLabel: accountsText('accounts.creditUseMenu') })) return;
  }
  creditUseSaving = true;
  let accepted = false;
  try {
    accepted = acceptResult(await window.lair.request({ kind: 'account-credit-use', engine, account: id === 'default' ? 'default' : id, on }));
  } catch (reason) {
    toast(messageOf(reason), 6000);
  } finally {
    creditUseSaving = false;
    if (!accepted) await refreshAllAndWait().catch(() => undefined);
    scheduleRender();
  }
}

/** Below-row buttons call toggleCreditUse as in the menu and useResetCredit as in the popover and menu. */
async function runCredit(action: 'credit-toggle' | 'reset-credit', engine: EngineId, id: string): Promise<void> {
  if (app.backendUnavailable || !inputOpen()) return;
  const info = app.snapshot?.engines?.[engine];
  if (!info) return;
  const account = id === 'default' ? undefined : info.accounts?.find(item => item.id === id);
  if (id !== 'default' && !account) return;
  if (action === 'credit-toggle') {
    const on = account ? account.creditUse === true : app.snapshot?.engineLogins?.[engine]?.creditUse === true;
    await toggleCreditUse(engine, id, !on);
    return;
  }
  if (!resetCreditOffered(account ? account.limits : info.limits)) return;
  await (account
    ? useResetCredit(engine, id, account.name, accountProbe(info, account), account.limitResetsAt)
    : useResetCredit(engine, id, engineLoginLabel(engine), info, info.limitResetsAt));
}

/** Context menu for default, additional and connected account rows, registered by context-menu-panels.ts. Keep synchronous reads limited to row data attributes and the in-memory snapshot. */
export function accountRowMenuGroups(el: Element): MenuGroup[] | null {
  const row = el as HTMLElement;
  const engine = row.dataset.accountEngine as EngineId | undefined;
  const id = row.dataset.accountRow;
  const snapshot = app.snapshot;
  if (!engine || !id || !snapshot) return null;
  const info = snapshot.engines?.[engine];
  const capabilities = info?.capabilities;
  if (!info || !capabilities?.accounts) return null;
  const removedDefault = id === 'default' && engineLoginRemoved(engine);
  const groups: MenuGroup[] = [];
  // Recheck and sign in again mirror row button conditions and actions. Omit entries for connected accounts and removed engine logins that lack these buttons.
  const host = document.getElementById('eng-detail');
  const account = id === 'default' ? undefined : info.accounts?.find(item => item.id === id);
  const linked = Boolean(account && (account.provider || account.providerInvalid));
  if (host && !removedDefault && !linked && !account?.authBusy && (id === 'default' || account)) {
    const group: MenuGroup = [{ label: t('engines.acct2.cli.recheck'), run: () => { void run('row-recheck', id, host); } }];
    const state = account ? account.state : info.state;
    const needs = state === 'login-required' || state === 'unknown';
    const cli = engine === 'claude' || engine === 'codex';
    // Default Claude and Codex use cli-terminal, default agy and Grok use engine-login start, and additional accounts use account-login start.
    const loginKind = id === 'default'
      ? (cli ? (needs && !info.install ? 'cli' : undefined) : info.appLogin && needs && !info.login ? 'engine' : undefined)
      : (account && !account.login && needs ? 'account' : undefined);
    if (loginKind) {
      group.push({
        label: state === 'unknown' ? t('engines.acct.btn.relogin') : t('engines.acct.btn.login'),
        disabled: inputOpen() ? undefined : inputBlockReason(),
        run: () => {
          if (loginKind === 'cli') void run('cli-terminal', engine, host);
          else if (loginKind === 'engine') void runEngineLogin(engine, 'start');
          else void run('start', id, host);
        },
      });
    }
    groups.push(group);
  }
  // Local model rows mirror the edit models and recheck buttons. Omit entries in remote windows where connected accounts cannot be edited and buttons are absent.
  if (host && account?.provider?.kind === 'local' && !linkRemote()) {
    groups.push([
      { label: t('engines.acct.link.editModels'), disabled: inputOpen() ? undefined : inputBlockReason(), run: () => { void run('models-open', id, host); } },
      { label: t('engines.acct.local.recheck'), disabled: localRowsBusy(engine, account.provider.baseUrl ?? '') ? t('engines.acct.local.rechecking') : undefined, run: () => { void run('row-local-recheck', id, host); } },
    ]);
  }
  if (engine === 'codex' && !removedDefault && !linked) {
    const creditOn = id === 'default' ? snapshot.engineLogins?.[engine]?.creditUse === true : account?.creditUse === true;
    const limits = id === 'default' ? info.limits : account?.limits;
    const creditGroup: MenuGroup = [];
    if (creditUseOffered(limits, creditOn)) {
      creditGroup.push({
        label: accountsText('accounts.creditUseMenu'),
        checked: creditOn,
        disabled: inputOpen() ? undefined : inputBlockReason(),
        run: () => { void toggleCreditUse(engine, id, !creditOn); },
      });
    }
    if (resetCreditOffered(limits)) {
      creditGroup.push({
        label: accountsText('accounts.resetCreditMenu', { n: limits?.resetCredits?.available ?? 0 }),
        disabled: !inputOpen() ? inputBlockReason() : resetCreditBusy(engine, id) ? miscText('workMisc.reset.busyReason') : undefined,
        run: () => { void runCredit('reset-credit', engine, id); },
      });
    }
    if (creditGroup.length) groups.push(creditGroup);
  }
  if (capabilities.worker && !removedDefault) {
    const delegation = snapshot.delegation;
    const why = !inputOpen() ? inputBlockReason()
      : delegation.policyInvalid || delegation.policyState === 'unknown' ? policyText('policy.lockedWhy')
        : representativeSaving ? policyText('policy.saving') : undefined;
    groups.push([{
      label: accountsText('accounts.repMenu'),
      checked: delegation.policy?.rules?.delegationAccounts?.[engine] === id,
      disabled: why,
      run: () => { void setRepresentative(engine, id); },
    }]);
  }
  return groups.length ? groups : null;
}

/** Wire account buttons, expandable sections and code submission via Enter. The host must have data-engine. */
let inputWired = false;
export function wireAccounts(host: HTMLElement): void {
  // Permission changes update inputOpen in the signature array and trigger rendering. Subscribe once.
  if (!inputWired) {
    inputWired = true;
    onInputOpenChange(() => scheduleRender());
    // Sync details when settings renders on opening details or switching targets. Panel rendering handles snapshot changes.
    onSettingsShown(renderAccountDetail);
    // Esc inside the rename field closes only that field. Prevent navigation back or closing settings.
    onSettingsEscape(() => {
      const inside = document.activeElement instanceof HTMLElement && document.activeElement.closest('[data-rename-form]');
      if (!renaming || !inside) return false;
      void run('rename-cancel', renaming.id, host);
      return true;
    });
  }
  // Run the deferred render once when Korean IME composition ends.
  host.addEventListener('compositionstart', () => { composing = true; });
  host.addEventListener('compositionend', () => {
    composing = false;
    if (renderDeferred) { renderDeferred = false; scheduleRender(); }
  });
  host.addEventListener('click', event => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-account-action]');
    if (target && !target.disabled) void run(target.dataset.accountAction as Action, target.dataset.accountId ?? '', host);
  });
  // Copy connection and model edits to state on each input to survive rerenders. Never copy the key field.
  const track = (event: Event): void => {
    const field = event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
    const engine = (host.dataset.engine ?? 'claude') as EngineId;
    // Capture rename text on each edit to survive state updates. Clear errors on the next input.
    if (field.dataset?.renameInput !== undefined) {
      if (renaming && !renaming.saving) { renaming.value = field.value; if (renaming.error && event.type === 'input' && !(event as InputEvent).isComposing) renaming.error = ''; }
      return;
    }
    // Local model form with server radio buttons and model checkboxes. Read server and model names from data attributes.
    if (field.dataset?.localServer !== undefined) { localPickServer(engine, field.dataset.localServer); return; }
    if (field.dataset?.localModel !== undefined) { localToggle(engine, field.dataset.localModel, (field as HTMLInputElement).checked); return; }
    const link = field.dataset?.linkField;
    if (link) {
      const draft = drafts.get(engine);
      if (!draft) return;
      if (link === 'kind') {
        const previous = draft.kind;
        draft.kind = field.value as ProviderKind;
        // Local models default blank names to a product-based name. Use the address only for manual entry. Discover running servers once on selection.
        if (draft.kind === 'local' && previous !== 'local') { if (draft.nameAuto) draft.name = ''; draft.url = ''; localOpen(engine); }
        else if (draft.kind !== 'local' && previous === 'local') { localClose(engine); draft.url = ''; if (!draft.name.trim()) { draft.name = autoLinkName(engine); draft.nameAuto = true; } }
        draft.notice = '';
        scheduleRender();
      } else if (link === 'name') { draft.name = field.value; draft.nameAuto = false; }
      else if (link === 'url' || link === 'models') draft[link] = field.value;
      else if (link === 'auth') draft.auth = field.value as LinkDraft['auth'];
      else if (link === 'api') draft.api = field.value as LinkDraft['api'];
      return;
    }
    // Add or remove individual checked models in the local row's newline-separated model field.
    if (field.dataset?.localEditModel !== undefined) {
      const row = rowEdits.get(field.closest<HTMLElement>('[data-edit-form]')?.dataset.editForm ?? '');
      if (row) row.models = toggleModelText(row.models, field.dataset.localEditModel, (field as HTMLInputElement).checked);
      return;
    }
    const edit = field.dataset?.editField;
    if (edit) {
      const id = field.closest<HTMLElement>('[data-edit-form]')?.dataset.editForm ?? '';
      const row = rowEdits.get(id);
      if (!row) return;
      if (edit === 'models') row.models = field.value;
      else if (edit === 'needsKey') row.needsKey = (field as HTMLInputElement).checked;
    }
  };
  host.addEventListener('input', track);
  host.addEventListener('change', track);
  host.addEventListener('keydown', event => {
    const rename = (event.target as HTMLElement).closest<HTMLInputElement>('.sp-ap-rename-input');
    if (rename) {
      // During Korean IME composition, Enter and Esc finish composition. Never use them to save or cancel.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); void run('rename-save', rename.dataset.renameInput ?? '', host); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); void run('rename-cancel', rename.dataset.renameInput ?? '', host); }
      return;
    }
    const input = (event.target as HTMLElement).closest<HTMLInputElement>('.sp-ap-auth-code[data-account-code]');
    if (input && event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void run('submit', input.dataset.accountCode ?? '', host); }
  });
}
