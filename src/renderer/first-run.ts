import { t as acpText } from '../shared/i18n/acp-engines.js';
// Engine detection and guidance for the first-run board (start-board.ts). This guidance was absent from the original UI,
// so it uses settings rows (.sp-row) and account badges (.sp-ap-status--*).
// The runtime stores progress in the history database. Render the snapshot as received.
// The board distinguishes readiness and completion from skipping.
// The start screen for choosing how to use the app lives in start-view.ts.
import { t as commonText } from '../shared/i18n/common.js';
import { uiLanguage, uiLocale, type UiLanguage } from '../shared/i18n/core.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t as startText } from '../shared/i18n/start.js';
import { ENGINE_LABELS, type EngineAccountView, type EngineId, type EngineInfo, type EngineState, type Snapshot } from '../shared/contracts.js';
import { isAcpEngine } from '../logic/engines.js';
import { engineLoginBlock } from './engine-login.js';
import { engineInstallBlock, manualInstallCommand } from './engine-install-view.js';
import { confirmDialog, toast } from './modals.js';
import { revealSetting } from './settings-view.js';
import { app, scheduleRender } from './state.js';
import { messageOf, node } from './util.js';
import { inputOpen } from './view-only.js';

/** Engine product names stay outside the UI dictionary. */
const TOOL_NAMES: Record<EngineId, string> = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok Build(grok)', opencode: 'OpenCode', kiro: 'Kiro', agy: 'Antigravity', qwen: 'Qwen Code', gemini: 'Gemini CLI', copilot: 'GitHub Copilot', cursor: 'Cursor' };
const WINDOWS = /Windows/i.test(navigator.userAgent);
const INSTALL_COMMAND = WINDOWS
  ? 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"'
  : 'curl -fsSL https://chatgpt.com/codex/install.sh | sh';
// Official Claude Code installation commands from https://code.claude.com/docs/en/setup. Use PowerShell on Windows.

/** Red blocks sending, yellow warns without blocking and gray means unknown. */
const ENGINE_BADGE_KIND: Record<EngineState, string> = {
  checking: 'pending', ready: 'connected', 'usage-limit': 'expired', 'login-required': 'error',
  missing: 'error', 'unsupported-version': 'error', unknown: 'disconnected',
};
const ENGINE_BADGE_KEY = {
  checking: 'shell.engineLabel.checking', ready: 'shell.engineLabel.ready', 'usage-limit': 'shell.engineLabel.usageLimit',
  'login-required': 'shell.engineLabel.loginRequired', missing: 'shell.engineLabel.missing',
  'unsupported-version': 'shell.engineLabel.unsupportedVersion', unknown: 'shell.engineLabel.unknown',
} as const satisfies Record<EngineState, string>;

/** Badge [style, text]. Localize text at use time. */
function engineBadge(state: EngineState): [string, string] { return [ENGINE_BADGE_KIND[state], shellText(ENGINE_BADGE_KEY[state])]; }

/** Executable states affect all accounts for the engine, matching the same rule in service.ts. */
export const ENGINE_WIDE: ReadonlySet<EngineState> = new Set<EngineState>(['checking', 'missing', 'unsupported-version']);

export function firstRunOpen(snapshot: Snapshot | null | undefined): boolean {
  return Boolean(snapshot && !snapshot.firstRun.finished);
}

/** The first-run screen on this computer still waits for the person to agree to the terms of use. A connected host is not asked from here. */
export function termsPending(snapshot: Snapshot | null | undefined): boolean {
  return firstRunOpen(snapshot) && window.lair?.remote.mode !== 'remote' && !snapshot!.firstRun.termsAgreed;
}

/**
 * Check for unfinished setup where supported. Always allow local guidance. Open host guidance and show Resume remotely only with full input access.
 * Hide it for read-only remote windows.
 */
export function localGuideOpen(snapshot: Snapshot | null | undefined): boolean {
  return firstRunOpen(snapshot) && (window.lair?.remote.mode !== 'remote' || inputOpen());
}

/** Remote host name from connection state. Use empty text and omit the name when unknown. */
let connectedName = '';
let nameWired = false;
export function hostName(): string { return connectedName; }
export function wireConnectedName(): void {
  if (nameWired || window.lair?.remote.mode !== 'remote') return;
  nameWired = true;
  const take = (state: unknown) => {
    const name = (state as { hostName?: unknown } | null)?.hostName;
    if (typeof name === 'string' && name !== connectedName) { connectedName = name; scheduleRender(); }
  };
  window.lair.remote.onConnection(take);
  // Web may lack this query. Keep unnamed wording on failure.
  try { void Promise.resolve(window.lair.remote.guest({ kind: 'state' })).then(take, () => undefined); } catch { /* Leave the name unknown. */ }
}

/** Match the progress badge to installation or update. */
export function installingLabel(engine: EngineInfo): string {
  if (engine.install?.action !== 'update') return shellText('shell.engineLabel.installing');
  return engine.install.phase === 'waiting' ? shellText('shell.engineLabel.updateWaiting') : shellText('shell.engineLabel.updating');
}

export function engineStateLabel(engine: EngineInfo): string {
  if (engine.install) return installingLabel(engine);
  return engineBadge(engine.state)[1];
}

/** Badge style and text shared with additional account rows. */
export function engineStateBadge(state: EngineState): [string, string] { return engineBadge(state); }

export function engineStateBadgeFor(engine: EngineInfo): [string, string] {
  if (engine.install) return ['pending', installingLabel(engine)];
  return engineBadge(engine.state);
}

export function engineDisplayDetail(engine: EngineInfo): string {
  if (engine.install) {
    if (engine.install.action !== 'update') return startText('start.install.official');
    return engine.install.phase === 'waiting' ? startText('start.install.updateWaiting') : startText('start.install.updating');
  }
  return wireLocal(engine.detailI18n, engine.detail);
}

export function badge([kind, label]: [string, string]): HTMLElement {
  return node('span', `sp-ap-status sp-ap-status--${kind}`, label);
}

function button(label: string, primary: boolean, role: string, run: () => void, disabled = false): HTMLButtonElement {
  const element = node('button', `btn ${primary ? 'btn-primary' : 'btn-ghost'}`, label);
  element.type = 'button';
  element.dataset.role = role;
  element.disabled = disabled || app.backendUnavailable || app.restarting;
  element.addEventListener('click', run);
  return element;
}

function command(text: string): HTMLElement {
  const box = node('div', 'lair-setup-cmd');
  box.append(node('code', '', text));
  const copy = button(commonText('common.copy'), false, `copy:${text}`, () => {
    // Use the main process because renderer clipboard writes are blocked.
    void window.lair.copyText(text).then(() => toast(startText('start.command.copied')), reason => toast(`${commonText('common.copyFailed')} ${messageOf(reason)}`));
  });
  copy.disabled = false;
  box.append(copy);
  return box;
}

function actions(...buttons: HTMLElement[]): HTMLElement {
  const element = node('div', 'lair-settings-actions');
  element.append(...buttons);
  return element;
}

function localTime(iso: string | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  return date.toLocaleString(uiLocale(), { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

/** Skip requests from read-only remote devices because the gateway rejects them. */
export const remoteViewOnly = () => window.lair.remote.mode === 'remote' && !inputOpen();

function installGuide(id: EngineId, engine: EngineInfo, intro: string, installInRow: boolean): Array<HTMLElement | string> {
  const block = engineInstallBlock(id, engine, 'full', installInRow);
  if (engine.locate?.hideInstall) return block ? [block] : [];
  return block ? [intro, block] : [intro];
}

/**
 * For unsupported versions with known installation details, reuse the settings update section (engineInstallBlock).
 * For older hosts lacking details, offer only a command to copy.
 */
function unsupportedGuide(id: EngineId, engine: EngineInfo, legacyTail: string, legacyCommand: string): Array<HTMLElement | string> {
  const head = startText('start.guide.unsupportedHead', { tool: TOOL_NAMES[id], min: engine.minimumVersion ?? '', version: engine.version ?? startText('start.guide.unknownVersion') });
  const block = engine.source ? engineInstallBlock(id, engine) : null;
  if (block) return [`${head} ${startText('start.guide.updateThenRecheck')}`, block];
  return [`${head} ${legacyTail}`, command(legacyCommand)];
}

export function engineGuide(id: EngineId, engine: EngineInfo, installInRow = false): Array<HTMLElement | string> {
  if (isAcpEngine(id) && !engine.install) {
    if (engine.state === 'missing') return installGuide(id, engine, startText('start.guide.missing', { tool: TOOL_NAMES[id] }), installInRow);
    if (engine.state === 'unsupported-version') return unsupportedGuide(id, engine, startText('start.guide.updateWithSameCommand'), manualInstallCommand(id));
    if (engine.state === 'login-required') return [acpText('acp.login'), ...(engine.loginCommand ? [command(engine.loginCommand)] : [])];
  }
  if (engine.install) {
    const block = engineInstallBlock(id, engine);
    return block ? [block] : [];
  }
  if (engine.locate?.explicitUnusable) {
    const block = engineInstallBlock(id, engine);
    const detail = engineDisplayDetail(engine);
    return block ? [detail, block] : [detail];
  }
  // Grok has separate install and update commands. Sign in here with an app-specific account.
  if (id === 'grok') {
    if (engine.state === 'missing') {
      return installGuide(id, engine, startText('start.guide.missing', { tool: TOOL_NAMES.grok }), installInRow);
    }
    if (engine.state === 'unsupported-version') {
      return unsupportedGuide(id, engine, startText('start.guide.updateWithCommand'), 'grok update');
    }
    if (engine.state === 'login-required' || engine.login) {
      const block = engineLoginBlock(id, engine);
      return block ? [block] : [];
    }
  }
  switch (engine.state) {
    case 'missing':
      return id === 'claude'
        ? installGuide(id, engine, `${startText('start.guide.claudePlan', { tool: TOOL_NAMES.claude })} ${startText('start.guide.missing', { tool: TOOL_NAMES.claude })}`, installInRow)
        : installGuide(id, engine, startText('start.guide.missing', { tool: TOOL_NAMES.codex }), installInRow);
    case 'unsupported-version':
      return id === 'claude'
        ? unsupportedGuide(id, engine, `${startText('start.guide.updateWithCommand')} ${startText('start.guide.brewUpdate')}`, 'claude update')
        : unsupportedGuide(id, engine, startText('start.guide.updateWithSameCommand'), INSTALL_COMMAND);
    case 'login-required':
      // For engines besides Codex and Claude, including agy, use runtime guidance specific to each engine to avoid falling back to Codex.
      if (id !== 'claude' && id !== 'codex') return [engineDisplayDetail(engine)];
      return id === 'claude'
        ? [startText(window.lair.remote.mode === 'remote' ? 'start.guide.loginClaudeRemote' : 'start.guide.loginClaude', { tool: TOOL_NAMES.claude }), command('claude')]
        : [startText(window.lair.remote.mode === 'remote' ? 'start.guide.loginCodexRemote' : 'start.guide.loginCodex', { tool: TOOL_NAMES.codex }), command('codex login')];
    case 'usage-limit':
      return [startText('start.guide.usageLimit', { engine: ENGINE_LABELS[id], time: engine.limitResetsAt ? localTime(engine.limitResetsAt) : '' })];
    case 'unknown':
      return [startText('start.guide.unknown')];
    default:
      return [];
  }
}

/**
 * Resolve the actual new conversation target, the engine or its selected default account. Board display and confirmation
 * match runtime progression and completion. A supplied pick overrides the saved default with the draft choice
 * (string for an additional account, undefined for engine login, null for no default).
 * none means no default account (null). removed means the implicit engine login default was removed from Lair.
 * Keep both blocked without substituting another account.
 */
export function targetOf(snapshot: Snapshot, id: EngineId, pick?: { account: string | null | undefined }): { info: Pick<EngineInfo, 'available' | 'state' | 'detail'>; account?: EngineAccountView; label: string; own: boolean; none: boolean; removed: boolean; loginRemoved: boolean } {
  const engine = snapshot.engines[id];
  const accountId = pick ? pick.account : snapshot.newChatDefault.accounts[id];
  const account = accountId ? engine?.accounts?.find(item => item.id === accountId) : undefined;
  const none = accountId === null;
  // loginRemoved controls row display and selection regardless of default. removed blocks the target only when engine login is the default.
  const loginRemoved = snapshot.engineLogins?.[id]?.removed === true;
  const removed = accountId === undefined && loginRemoved;
  // Executable checks, missing installations and unsupported versions take precedence over additional account state, matching the runtime.
  // own identifies the additional account's own state. Only then direct sign-in guidance to its settings row.
  const own = Boolean(account) && !(engine && ENGINE_WIDE.has(engine.state));
  const alias = account ? '' : snapshot.engineLogins?.[id]?.name;
  const label = account ? startText('start.account.label', { engine: ENGINE_LABELS[id], name: account.name })
    : alias ? startText('start.account.label', { engine: ENGINE_LABELS[id], name: alias }) : ENGINE_LABELS[id];
  return { info: own ? account! : engine, account, label, own, none, removed, loginRemoved };
}

/**
 * For an additional default account, keep engine-wide installation and update guidance. Sign in to that account under Engines and accounts
 * in settings. Hide terminal instructions since they apply to the local default account.
 */
export function accountGuide(id: EngineId, engine: EngineInfo, account: EngineAccountView): Array<HTMLElement | string> {
  if (engine.install) {
    const block = engineInstallBlock(id, engine);
    return block ? [block] : [];
  }
  if (ENGINE_WIDE.has(engine.state)) return engineGuide(id, engine);
  if (account.state === 'usage-limit' || account.state === 'unknown') {
    return engineGuide(id, { ...engine, state: account.state, detail: account.detail, limitResetsAt: account.limitResetsAt, login: undefined });
  }
  if (account.available || account.state === 'checking') return [];
  return [startText('start.guide.accountNotReady', { name: account.name }),
    actions(button(startText('start.openSettings'), false, 'to-accounts', () => { revealSetting({ page: 'engines' }); }))];
}

/** Name the computer whose new conversation default changes. Use this computer locally and the host name remotely, falling back to the connected computer. */
export function computerName(language: UiLanguage = uiLanguage()): string {
  if (window.lair.remote.mode !== 'remote') return startText.in(language, 'start.accounts.thisComputer');
  return connectedName || startText.in(language, 'start.accounts.hostComputer');
}

/** Login badge shows signed in for ready, keeps login required and otherwise uses the engine badge. */
export function loginBadge(state: EngineState): [string, string] {
  if (state === 'ready') return ['connected', startText('start.accounts.loggedIn')];
  if (state === 'login-required') return ['error', startText('start.accounts.loginNeeded')];
  return engineBadge(state);
}

/**
 * Use one skip confirmation dialog. Warn that any connection input on the start screen will also be discarded.
 * Clear input only after saving succeeds. Explain how to reopen setup and that skipping leaves sign-in and trust incomplete.
 */
export function confirmSkip(connectInput: boolean): Promise<boolean> {
  return confirmDialog({ title: startText('start.skip.title'),
    body: `${startText('start.skip.body')}${connectInput ? startText('start.skip.bodyConnect') : ''}`,
    // Default to Back because skipping is irreversible. Focus Back initially and let Enter activate the focused button.
    confirmLabel: startText('start.skip.confirm'), cancelLabel: startText('start.skip.cancel'), defaultCancel: true });
}

/** Send confirmed skip to the runtime. Finish as skipped regardless of readiness and throw on save failure. */
export async function sendSkip(): Promise<void> {
  await window.lair.request({ kind: 'first-run', action: 'skip' });
}
