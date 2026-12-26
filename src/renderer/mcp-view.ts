// MCP connection settings for server rows, editing, test confirmation, tool policies and imports.
// Match sp-ap-* account rows in accounts-view.ts. Only local Lair desktop windows receive commands, URLs, environment and headers via mcp-get.
import type { McpCallDecision, McpCallList, McpCallRecord, McpCallResult, McpEngineSet, McpField, McpImportCandidates,McpLoginStart, McpPolicy, McpPresetId, McpServerConfig, McpServerInput, McpServerSummary, McpToolInfo } from '../shared/contracts.js';
import { ACP_ENGINE_IDS, ENGINE_LABELS } from '../shared/contracts.js';
import { MCP_ENGINE_IDS } from '../shared/mcp-engines.js';
import { isPublicEngine } from '../logic/engines.js';
import { MCP_PRESETS, presetLabel, type McpPreset } from '../shared/mcp-presets.js';
import { parseGoogleClientJson, type GoogleClientJsonError } from '../logic/google-client-json.js';
import { closeContextMenuIn, openContextMenuFor, registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { inputBlockReason, inputOpen, } from './view-only.js';
import { transferMenuGroup } from './transfer-menu.js';
import { chooseFolder } from './host-folder.js';
import { confirmDialog, openModal, toast } from './modals.js';
import type { McpAddLink } from '../shared/cli-bridge.js';
import { afterLeavingSettings, openSettings } from './settings-view.js';
import { app, focusedPane, homeWorkspace, newChatText, openNewChat, openSession, refreshAllAndWait, scheduleRender, sessionExists, setNewChatText } from './state.js';
import { messageOf, node } from './util.js';
import { candidateRow, reconnectLine, sourceName } from './mcp-import-row.js';
import { browserLink, clearMcpSecret, httpsAddress, mcpSecretStatus, remoteAccountsOpen, remoteWindow, storeMcpSecret } from './remote-secrets.js';
import { uiLanguage, uiLocale } from '../shared/i18n/core.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { t } from '../shared/i18n/engines.js';
import { t as common } from '../shared/i18n/common.js';
import { t as minimalText } from '../shared/i18n/mcp-skills.js';

const remoteNote = () => t('engines.mcp.remoteNote');
const policyLabel = (policy: McpPolicy): string => t(`engines.mcp.policy.${policy}`);
// Omit engines outside PUBLIC_ENGINE_IDS from chips and toggles while retaining saved values.
const ENGINES: Array<[keyof McpEngineSet, string]> = MCP_ENGINE_IDS.filter(id => isPublicEngine(id)).map(id => [id, ENGINE_LABELS[id]]);
const ENGINES_OFF: McpEngineSet = Object.fromEntries(MCP_ENGINE_IDS.map(id => [id, false])) as McpEngineSet;
const ENGINES_ON: McpEngineSet = Object.fromEntries(MCP_ENGINE_IDS.map(id => [id, true])) as McpEngineSet;
const SECRET_NAME = /^[^/\\\u0000-\u001f\u007f]{1,64}$/;

/** Show only list and status for remote windows lacking permission information or in read-only mode. False for interactive remote windows. */
const remoteView = () => window.lair.remote.mode === 'remote' && !remoteAccountsOpen();

const testing = new Set<string>();
const expanded = new Set<string>();
let importState: { scanning: boolean; result?: McpImportCandidates; picked: Set<string>; importing: boolean; error?: string } | null = null;
let codexSaving = false;
/** Keep app connection input values here alone to avoid redrawing on every keystroke. */
let presetPanel: {
  picked?: McpPresetId; clientId: string; secret: string; adding: boolean; error?: string;
  /** Google client file type. For web, warn on every render if redirectUris lacks the current redirect URL, including after port changes. */
  imported?: { kind: 'installed' | 'web'; redirectUris: string[] };
  /** Current file read ID or zero when idle. */
  importSeq: number;
} | null = null;
let importCounter = 0;
let claudeSaving = false;
let unregisterPresetMenu: (() => void) | null = null;
let unregisterServerMenu: (() => void) | null = null;
const GOOGLE_ISSUER = 'https://accounts.google.com';
const MAX_CLIENT_FILE = 64 * 1024;
const CLAUDE_CONNECTORS_HELP = 'https://support.claude.com/en/articles/10166901-use-google-workspace-connectors';
/** Port from mcp-oauth-port when missing from the snapshot. */
let fetchedPort: number | undefined;
/** Login start response for copying the URL. Discard unless the row is signing-in. */
const logins = new Map<string, McpLoginStart>();
const loginBusy = new Set<string>();
const rowErrors = new Map<string, string>();
const callsOpen = new Map<string, { loading: boolean; calls?: McpCallRecord[]; error?: string }>();
let host: HTMLElement | null = null;
let uiMode: 'full' | 'minimal' = 'full';

/** Hide imports and presets in the minimal MCP and skills view. */
export function setMcpUiMode(mode: 'full' | 'minimal'): void {
  // Skip unchanged modes since the MCP and skills view replaces its container on every render.
  if (uiMode === mode) return;
  uiMode = mode; if (host) renderMcp(host);
}

const rerender = () => { if (host) renderMcp(host); };

async function call<T = unknown>(request: Parameters<typeof window.lair.request>[0]): Promise<T> {
  return await window.lair.request(request) as unknown as T;
}

/** Run one request, notify on failure and refresh the snapshot afterward. */
async function act(failure: string, request: Parameters<typeof window.lair.request>[0]): Promise<boolean> {
  try { await window.lair.request(request); return true; }
  catch (reason) { toast(`${failure} ${messageOf(reason)}`, 5000); return false; }
  finally { await refreshAllAndWait(); rerender(); }
}

function button(text: string, run: () => void, options: { danger?: boolean; primary?: boolean; disabled?: boolean; title?: string; small?: boolean } = {}): HTMLButtonElement {
  const item = node('button', `btn ${options.primary ? 'btn-primary' : options.danger ? 'btn-danger' : 'btn-ghost'} ${options.small ? 'btn-sm' : 'sp-ap-btn'}`, text);
  item.type = 'button';
  item.disabled = Boolean(options.disabled) || app.backendUnavailable;
  if (options.title) item.title = options.title;
  item.addEventListener('click', () => { if (!item.disabled) run(); });
  return item;
}

function toggle(checked: boolean, label: string, disabled: boolean, change: (value: boolean) => void): HTMLLabelElement {
  const wrap = node('label', 'toggle');
  const input = node('input'); input.type = 'checkbox'; input.checked = checked; input.disabled = disabled; input.setAttribute('aria-label', label);
  input.addEventListener('change', () => change(input.checked));
  wrap.append(input, node('span', 'toggle-slider'));
  return wrap;
}

const oauthPort = () => app.snapshot?.mcp?.oauthPort ?? fetchedPort;

/** Request an unknown redirect port once in the local Lair app only. */
async function ensurePort(): Promise<void> {
  if (oauthPort() || remoteView()) return;
  try { fetchedPort = (await call<{ port: number }>({ kind: 'mcp-oauth-port' })).port; } catch { /* Keep the URL marked as pending. */ }
}

const redirectText = (host: string) => { const port = oauthPort(); return port ? `http://${host}:${port}/oauth/callback` : t('engines.mcp.redirect.noPort'); };

function copyText(text: string, done: string): void {
  void navigator.clipboard.writeText(text).then(() => toast(done, 2000), () => toast(t('engines.mcp.copyFail'), 3000));
}

function openLink(url: string): void {
  void window.lair.terminal.openLink(url).catch((reason: unknown) => toast(t('engines.mcp.openFail', { reason: messageOf(reason) }), 4000));
}

/** Read-only redirect URL and copy button. */
function redirectLine(host: () => string): HTMLElement {
  const line = node('div', 'mcp-field-row');
  const code = node('code', 'mcp-redirect', redirectText(host()));
  line.append(code, button(common('common.copy'), () => copyText(redirectText(host()), t('engines.mcp.redirect.copied')), { disabled: !oauthPort() }));
  return line;
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

function timeText(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(uiLocale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

const stageLabel = (stage: 'start' | 'connect' | 'list'): string => t(`engines.mcp.stage.${stage}`);

function statusLine(server: McpServerSummary): { text: string; kind: 'connected' | 'error' | 'pending' | 'disconnected' } {
  if (testing.has(server.id)) return { text: t('engines.mcp.status.testing'), kind: 'pending' };
  const check = server.lastCheck;
  if (!check) return { text: t('engines.mcp.status.untested'), kind: 'disconnected' };
  const stale = check.revision !== server.revision;
  const at = timeText(check.at);
  const base = check.ok ? t('engines.mcp.status.ok', { at, n: check.tools.length })
    : check.message ? t('engines.mcp.status.failMsg', { at, stage: stageLabel(check.stage), message: wireLocal(check.messageI18n, check.message) }) : t('engines.mcp.status.fail', { at, stage: stageLabel(check.stage) });
  return { text: stale ? t('engines.mcp.status.stale', { base }) : base, kind: stale ? 'pending' : check.ok ? 'connected' : 'error' };
}

function scopeText(server: McpServerSummary): string {
  return server.scope.kind === 'all' ? t('engines.mcp.scope.all') : server.scopeLabel ?? t('engines.mcp.scope.project');
}

function enginesRow(engines: McpEngineSet): HTMLElement {
  const chips = node('span', 'mcp-chips');
  for (const [id, label] of ENGINES) chips.append(node('span', `sp-ap-badge mcp-chip${engines[id] ? ' is-on' : ''}`, label));
  chips.title = ENGINES.map(([id, label]) => t(engines[id] ? 'engines.mcp.chip.on' : 'engines.mcp.chip.off', { label })).join(' · ');
  return chips;
}

function toolRow(server: McpServerSummary, tool: McpToolInfo, editable: boolean): HTMLElement {
  const row = node('div', 'mcp-tool');
  const meta = node('div', 'sp-ap-meta');
  const title = node('div', 'mcp-tool-title', tool.title && tool.title !== tool.name ? `${tool.title} · ${tool.name}` : tool.name);
  const kind = node('span', 'sp-ap-badge', tool.readOnly ? t('engines.mcp.tool.read') : tool.destructive ? t('engines.mcp.tool.writeDanger') : t('engines.mcp.tool.write'));
  kind.title = t('engines.mcp.tool.kindTitle');
  title.append(' ', kind);
  meta.append(title);
  if (tool.description) { const sub = node('div', 'sp-ap-sub', tool.description); sub.title = tool.description; meta.append(sub); }
  const rule = server.tools[tool.name];
  if (rule?.policy === 'allow' && rule.fingerprint) {
    meta.append(node('div', 'sp-ap-sub', policyLabel('allow')));
  }
  if (!editable) {
    row.append(meta);
    if (rule?.policy !== 'allow' || !rule.fingerprint) {
      row.append(node('span', 'sp-ap-status sp-ap-status--pending',
        rule ? policyLabel(rule.policy === 'deny' ? 'deny' : 'ask') : t('engines.mcp.policy.inherit')));
    }
    return row;
  }
  const controls = node('div', 'sp-seg ux-seg');
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', t('engines.mcp.tool.policyLabel', { name: tool.name }));
  const selected = rule?.policy === 'allow' && !rule.fingerprint ? 'ask' : rule?.policy ?? null;
  for (const value of [null, 'ask', 'deny'] as const) {
    const active = value === selected;
    const control = node('button', 'se-opt', value === null ? t('engines.mcp.policy.inherit') : policyLabel(value));
    control.type = 'button';
    control.disabled = app.backendUnavailable;
    control.classList.toggle('active', active);
    control.setAttribute('aria-pressed', String(active));
    control.dataset.msFocus = JSON.stringify(['mcp-tool-policy', server.id, tool.name, value]);
    control.addEventListener('click', () => {
      if (!active) void act(t('engines.mcp.tool.policyFail'), { kind: 'mcp-set-policy', id: server.id, tool: tool.name, policy: value });
    });
    controls.append(control);
  }
  row.append(meta, controls);
  return row;
}

/** Empty when every engine uses the server, otherwise the limit. */
function engineLimit(engines: McpEngineSet): string {
  const on = ENGINES.filter(([id]) => engines[id]).map(([, label]) => label);
  return on.length === ENGINES.length ? '' : on.length ? minimalText('mcpSkills.mcp.only', { engines: on.join(', ') }) : minimalText('mcpSkills.mcp.noEngine');
}

/** app.ts wires composer.ts sizing and focus and dictation.ts status to avoid a circular composer import through settings. */
let composerHooks = { sync: () => {}, focus: () => {}, dictating: () => false };
export function bindMcpComposer(sync: () => void, focus: () => void, dictating: () => boolean): void { composerHooks = { sync, focus, dictating }; }

/**
 * Insert the request without sending. Leave settings and reuse a fresh chat in the focused pane,
 * preserving temporary status, model and folder. Otherwise open a new chat outside the set. Append after a blank line without replacing drafts.
 * Skip insertion during conversation creation or runtime disconnection. During dictation, prompt a retry afterward because dictation overwrites text.
 */
function askAi(text: string): void {
  if (!inputOpen()) { toast(inputBlockReason(), 4000); return; }
  if (app.creating || app.backendUnavailable) return;
  if (composerHooks.dictating()) { toast(minimalText('mcpSkills.mcp.dictationBusy'), 4000); return; }
  afterLeavingSettings(() => {
    if (app.creating || app.backendUnavailable) return;
    if (composerHooks.dictating()) { toast(minimalText('mcpSkills.mcp.dictationBusy'), 4000); return; }
    const focused = focusedPane();
    const pane = focused.showingNew && !focused.terminal ? focused : openNewChat();
    if (!pane) return;
    const before = newChatText(pane);
    setNewChatText(before ? `${before}${before.endsWith('\n') ? '\n' : '\n\n'}${text}` : text, pane);
    composerHooks.sync();
    composerHooks.focus();
  });
}

/** The MCP and skills header delegates additions to AI via the mcp-save app action. */
export function askAiAddMcp(): void { askAi(minimalText('mcpSkills.mcp.aiAddPrompt')); }

/** Rows show the name, only what differs from normal, fixes as needed, and a right-side toggle and More button sharing the context menu. */
function minimalRow(server: McpServerSummary, local: boolean): HTMLElement {
  const row = node('div', 'sp-row mcp-server');
  row.dataset.mcpId = server.id;
  const label = node('div', 'sp-label');
  label.append(node('span', 'cv-name', server.label));
  const side = node('div', 'cv-side');
  const below: HTMLElement[] = [];
  const parts = [server.enabled ? '' : t('engines.mcp.off'), engineLimit(server.engines)].filter(Boolean);
  if (parts.length) label.append(node('span', 'cv-desc', parts.join(' · ')));
  const check = server.lastCheck;
  // A passing or never-run test needs no line. Apply result colors only when enabled or testing.
  if (testing.has(server.id) || check && !check.ok) {
    const line = statusLine(server);
    const status = node('span', `cv-desc sp-ap-status sp-ap-status--${server.enabled || testing.has(server.id) ? line.kind : 'disconnected'}`, line.text);
    status.setAttribute('role', 'status');
    status.style.whiteSpace = 'normal';
    label.append(status);
  }
  if (server.transportKind === 'http' && server.auth && (server.auth.state !== 'signed-in' || loginBusy.has(server.id))) {
    const auth = authLine(server, local);
    // The remote sign-in form needs the full width.
    if (server.auth.state === 'signing-in') below.push(auth);
    else {
      const actions = auth.querySelector(':scope > .mcp-auth-actions');
      if (actions) side.append(actions);
      label.append(auth);
    }
  } else if (server.transportKind === 'http' && !server.auth && server.preset) {
    label.append(node('span', 'cv-desc mcp-auth', t('engines.mcp.auth.presetNeeded')));
    if (local) side.append(button(t('engines.mcp.auth.presetSetup'), () => { void editServer(server.id, undefined, server.preset); }, { small: true }));
  }
  const rowError = rowErrors.get(server.id);
  if (rowError) { const err = node('span', 'cv-desc lair-setup-error', rowError); err.setAttribute('role', 'alert'); label.append(err); }
  if (server.needsSecret) {
    label.append(node('span', 'cv-desc lair-setup-error', t('engines.mcp.needsSecret')));
    if (local) side.append(button(minimalText('mcpSkills.mcp.enterSecret'), () => { void editServer(server.id); }, { small: true }));
  }
  if (server.duplicateNote) label.append(node('span', 'cv-desc', wireLocal(server.duplicateNoteI18n, server.duplicateNote)));
  if (server.source?.reconnect?.length && !(check?.ok && check.revision === server.revision)) label.append(node('span', 'cv-desc', reconnectLine(server.source.reconnect)));
  row.append(label);
  if (local) {
    const more = button(common('common.more'), () => { openContextMenuFor(row, more); }, { small: true });
    more.setAttribute('aria-haspopup', 'menu');
    more.dataset.msFocus = `mcp-more:${server.id}`;
    side.append(toggle(server.enabled, t('engines.mcp.toggle.label', { label: server.label }), app.backendUnavailable, value => { void act(t('engines.mcp.toggle.fail'), { kind: 'mcp-set-enabled', id: server.id, enabled: value }); }), more);
    row.append(side);
  }
  const callBox = callsOpen.get(server.id);
  if (local && callBox) below.push(callsTable(callBox));
  if (below.length) { const box = node('div', 'cv-below'); box.append(...below); row.append(box); }
  return row;
}

/** A full-width row holding one muted line inside the settings card. */
function textRow(className: string, text: string): HTMLElement {
  const row = node('div', 'sp-row');
  row.append(node('span', className, text));
  return row;
}

function serverRow(server: McpServerSummary, local: boolean): HTMLElement {
  if (uiMode === 'minimal') return minimalRow(server, local);
  const row = node('div', 'sp-ap-row mcp-server');
  row.dataset.mcpId = server.id;
  const main = node('div', 'sp-ap-row-main');
  const meta = node('div', 'sp-ap-meta');
  const title = node('div', 'sp-ap-title', server.label);
  title.append(' ', node('span', 'sp-ap-badge', server.transportKind === 'stdio' ? t('engines.mcp.transport.stdio') : t('engines.mcp.transport.http')), ' ', node('span', 'sp-ap-badge', scopeText(server)));
  const line = statusLine(server);
  const status = node('span', `sp-ap-status sp-ap-status--${line.kind}`, line.text);
  status.setAttribute('role', 'status');
  status.style.whiteSpace = 'normal';
  const sub = node('div', 'sp-ap-sub');
  sub.append(enginesRow(server.engines), ' ', node('span', 'mcp-default-line', t('engines.mcp.policy.defaultLine', { policy: server.defaultPolicy === 'allow' ? t('engines.mcp.policy.defaultAllow') : policyLabel(server.defaultPolicy) })));
  meta.append(title, sub);
  const statusBox = node('div', 'sp-ap-sub'); statusBox.append(status);
  meta.append(statusBox);
  if (server.transportKind === 'http' && server.auth) meta.append(authLine(server, local));
  else if (server.transportKind === 'http' && server.preset) {
    // Offer login setup for app connection URLs saved without it when the backend supplies a preset ID in the summary.
    const needLogin = node('div', 'sp-ap-sub mcp-auth', t('engines.mcp.auth.presetNeeded'));
    if (local) needLogin.append(' ', button(t('engines.mcp.auth.presetSetup'), () => { void editServer(server.id, undefined, server.preset); }));
    meta.append(needLogin);
  }
  const rowError = rowErrors.get(server.id);
  if (rowError) { const err = node('div', 'sp-ap-sub lair-setup-error', rowError); err.setAttribute('role', 'alert'); meta.append(err); }
  if (server.needsSecret) meta.append(node('div', 'sp-ap-sub lair-setup-error', t('engines.mcp.needsSecret')));
  if (server.duplicateNote) meta.append(node('div', 'sp-ap-sub', wireLocal(server.duplicateNoteI18n, server.duplicateNote)));
  if (server.source) {
    meta.append(node('div', 'sp-ap-sub', t('engines.mcp.fromSource', { source: sourceName(server.source.kind) })));
    // Treat a successful test in this version as reconnection and dismiss guidance.
    const check = server.lastCheck;
    if (server.source.reconnect?.length && !(check?.ok && check.revision === server.revision)) meta.append(node('div', 'sp-ap-sub', reconnectLine(server.source.reconnect)));
  }
  main.append(meta);
  if (local) main.append(toggle(server.enabled, t('engines.mcp.toggle.label', { label: server.label }), app.backendUnavailable, value => { void act(t('engines.mcp.toggle.fail'), { kind: 'mcp-set-enabled', id: server.id, enabled: value }); }));
  else main.append(node('span', 'sp-ap-status sp-ap-status--pending', server.enabled ? t('engines.mcp.on') : t('engines.mcp.off')));
  row.append(main);
  if (local) {
    const actions = node('div', 'sp-ap-actions');
    actions.append(
      button(testing.has(server.id) ? t('engines.mcp.btn.testing') : t('engines.mcp.btn.test'), () => { void testServer(server); }, { disabled: testing.has(server.id) }),
      button(t('engines.mcp.btn.edit'), () => { void editServer(server.id); }),
      button(callsOpen.has(server.id) ? t('engines.mcp.btn.callsClose') : t('engines.mcp.btn.calls'), () => { void toggleCalls(server); }),
      button(common('common.delete'), () => { void removeServer(server); }, { danger: true }));
    row.append(actions);
  }
  const callBox = callsOpen.get(server.id);
  if (local && callBox) row.append(callsTable(callBox));
  const tools = server.lastCheck?.ok ? server.lastCheck.tools : [];
  if (tools.length) {
    const details = node('details', 'mcp-tools');
    details.open = expanded.has(server.id);
    details.addEventListener('toggle', () => { if (details.open) expanded.add(server.id); else expanded.delete(server.id); });
    details.append(node('summary', 'sp-ap-sub', t('engines.mcp.tools.count', { n: tools.length })));
    for (const tool of tools) details.append(toolRow(server, tool, local));
    row.append(details);
  }
  return row;
}

const presetOf = (server: McpServerSummary): McpPreset | undefined => MCP_PRESETS.find(item => item.id === server.preset);

/** Login row below status. Show text only on web and connected computers. */
function authLine(server: McpServerSummary, local: boolean): HTMLElement {
  const auth = server.auth!;
  const box = node('div', 'sp-ap-sub mcp-auth');
  if (loginBusy.has(server.id) && auth.state !== 'signing-in') { box.append(node('span', 'sp-ap-status sp-ap-status--pending', t('engines.mcp.auth.starting'))); return box; }
  const parts: string[] = [];
  let kind: 'connected' | 'error' | 'pending' | 'disconnected' = 'disconnected';
  if (auth.state === 'signed-in') { kind = 'connected'; parts.push(t('engines.mcp.auth.signedIn')); if (auth.issuerHost) parts.push(auth.issuerHost); if (auth.expiresAt) { const at = timeText(auth.expiresAt); if (at) parts.push(at); } }
  else if (auth.state === 'signing-in') { kind = 'pending'; parts.push(t('engines.mcp.auth.signingIn')); }
  else if (auth.state === 'needs-login') { kind = 'error'; parts.push(t('engines.mcp.auth.needsLogin')); if (auth.message) parts.push(wireLocal(auth.messageI18n, auth.message)); }
  else { parts.push(t('engines.mcp.auth.signedOut')); if (auth.message) parts.push(wireLocal(auth.messageI18n, auth.message)); }
  const status = node('span', `sp-ap-status sp-ap-status--${kind}`, parts.join(' · '));
  status.setAttribute('role', 'status'); status.style.whiteSpace = 'normal';
  box.append(status);
  const fixedScopes = presetOf(server)?.fixedScopes === true;
  if (fixedScopes) box.append(node('div', 'sp-ap-sub', t('engines.mcp.auth.fixedScopes')));
  else if (auth.needScopes?.length) box.append(node('div', 'sp-ap-sub lair-setup-error', t('engines.mcp.auth.needScopes', { scopes: auth.needScopes.join(', ') })));
  if (!local) return box;
  const actions = node('span', 'mcp-auth-actions');
  const busy = loginBusy.has(server.id);
  if (auth.state === 'signing-in') {
    const start = logins.get(server.id);
    const here = start ? browserLink(start.url) : null;
    if (here) actions.append(here);
    if (start) actions.append(button(t('engines.mcp.auth.copyUrl'), () => copyText(start.url, t('engines.mcp.auth.urlCopied')), { title: t('engines.mcp.auth.copyUrlTitle') }));
    actions.append(button(common('common.cancel'), () => { clearFinish(server.id); void act(t('engines.mcp.auth.cancelFail'), { kind: 'mcp-login-cancel', id: server.id }); }));
    if (remoteWindow()) { box.append(' ', actions, remoteFinishBox(server, start)); return box; }
  } else if (auth.state === 'signed-in') {
    actions.append(button(t('engines.mcp.auth.relogin'), () => { void login(server); }, { disabled: busy }), button(t('engines.mcp.auth.logout'), () => { void logout(server); }, { disabled: busy }));
  } else actions.append(button(t('engines.mcp.auth.login'), () => { void login(server); }, { disabled: busy }));
  box.append(' ', actions);
  return box;
}

/**
 * Remote login redirects to the host's 127.0.0.1, unreachable from this device's browser. Show the login URL and let the user
 * paste the post-approval redirect URL from the address bar to finish the same wait via mcp-login-finish. Never display it elsewhere.
 */
const finishText = new Map<string, string>();
const finishError = new Map<string, string>();
const finishBusy = new Set<string>();

/** Clear pasted redirects and errors on cancellation, new login, expiry, deletion or completion. */
function clearFinish(id: string): void { finishText.delete(id); finishError.delete(id); }

function remoteFinishBox(server: McpServerSummary, start: McpLoginStart | undefined): HTMLElement {
  const box = node('div', 'sp-ap-link-form mcp-login-finish');
  if (start) box.append(fieldBox(t('engines.mcp.login.urlLabel'), node('code', 'mcp-redirect', start.url)));
  box.append(node('div', 'sp-ap-auth-code-hint', t('engines.mcp.login.pasteHint')));
  const busy = finishBusy.has(server.id);
  // Hide the pasted URL during submission but retain finishText for retries on failure.
  const paste = textInput(busy ? '' : finishText.get(server.id) ?? '', t('engines.mcp.login.pastePlaceholder'), 4096);
  paste.disabled = busy;
  // Use data-ms-focus from mcp-skills-view.ts to restore focus and caret after redraw.
  paste.dataset.msFocus = `mcp-login-paste:${server.id}`;
  paste.addEventListener('input', () => { finishText.set(server.id, paste.value); });
  paste.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void finishLogin(server); } });
  box.append(fieldBox(t('engines.mcp.login.pasteLabel'), paste));
  const error = finishError.get(server.id);
  if (error) { const note = node('div', 'sp-ap-sub lair-setup-error', error); note.setAttribute('role', 'alert'); box.append(note); }
  const actions = node('div', 'sp-ap-actions');
  actions.append(button(busy ? t('engines.mcp.login.finishing') : t('engines.mcp.login.finish'), () => { void finishLogin(server); }, { primary: true, disabled: busy }));
  box.append(actions);
  return box;
}

async function finishLogin(server: McpServerSummary): Promise<void> {
  if (finishBusy.has(server.id)) return;
  const pasted = (finishText.get(server.id) ?? '').trim();
  if (!pasted) { finishError.set(server.id, t('engines.mcp.login.finishEmpty')); rerender(); return; }
  finishBusy.add(server.id); finishError.delete(server.id); rerender();
  try {
    await call({ kind: 'mcp-login-finish', id: server.id, url: pasted } as unknown as Parameters<typeof window.lair.request>[0]);
    clearFinish(server.id); logins.delete(server.id); rowErrors.delete(server.id);
    toast(t('engines.mcp.login.finished'), 3500);
  } catch (reason) {
    const failure = t('engines.mcp.login.finishFail', { reason: messageOf(reason) });
    finishError.set(server.id, failure);
    rowErrors.set(server.id, failure);
  }
  finally { finishBusy.delete(server.id); await refreshAllAndWait(); rerender(); }
}

/** Cache the login response. Connected Lair desktop windows open the local browser automatically. Web uses a link. */
function noteLogin(id: string, start: McpLoginStart): void {
  logins.set(id, start);
  if (remoteWindow() && window.lair.appInfo?.version !== 'web') {
    const address = httpsAddress(start.url);
    if (address) void window.lair.terminal.openLink(address).catch(() => undefined);
  }
}

async function login(server: McpServerSummary): Promise<void> {
  if (loginBusy.has(server.id)) return;
  loginBusy.add(server.id); rowErrors.delete(server.id); clearFinish(server.id); rerender();
  try { noteLogin(server.id, await call<McpLoginStart>({ kind: 'mcp-login', id: server.id, language: uiLanguage() })); }
  catch (reason) { rowErrors.set(server.id, t('engines.mcp.auth.loginFail', { reason: messageOf(reason) })); }
  finally { loginBusy.delete(server.id); await refreshAllAndWait(); rerender(); }
}

async function logout(server: McpServerSummary): Promise<void> {
  const preset = presetOf(server);
  const localOnly = preset?.revoke === 'local-only';
  let content: HTMLElement | undefined;
  if (localOnly && preset?.revokeHelp) {
    const help = preset.revokeHelp;
    content = node('div', 'modal-body');
    content.append(button(t('engines.mcp.logout.viewPermissions'), () => openLink(help), { title: help }));
  }
  const body = localOnly ? t('engines.mcp.logout.bodyLocal') : t('engines.mcp.logout.body');
  if (!await confirmDialog({ title: t('engines.mcp.logout.title', { label: server.label }), body, confirmLabel: t('engines.mcp.logout.confirm'), ...(content ? { content } : {}) })) return;
  rowErrors.delete(server.id); logins.delete(server.id); clearFinish(server.id);
  try { await window.lair.request({ kind: 'mcp-logout', id: server.id }); }
  catch (reason) { rowErrors.set(server.id, t('engines.mcp.auth.logoutFail', { reason: messageOf(reason) })); }
  finally { await refreshAllAndWait(); rerender(); }
}

// ---------------------------------------------------------------------------
// Recent calls
// ---------------------------------------------------------------------------

const decisionLabel = (decision: McpCallDecision): string => t(`engines.mcp.decision.${decision}`);
const resultLabel = (result: McpCallResult): string => t(`engines.mcp.result.${result}`);

async function toggleCalls(server: McpServerSummary): Promise<void> {
  if (callsOpen.has(server.id)) { callsOpen.delete(server.id); rerender(); return; }
  callsOpen.set(server.id, { loading: true }); rerender();
  try {
    const list = await call<McpCallList>({ kind: 'mcp-calls', id: server.id, limit: 50 });
    if (callsOpen.has(server.id)) callsOpen.set(server.id, { loading: false, calls: list.calls });
  } catch (reason) { if (callsOpen.has(server.id)) callsOpen.set(server.id, { loading: false, error: t('engines.mcp.calls.loadFail', { reason: messageOf(reason) }) }); }
  rerender();
}

function durationText(ms?: number): string { return ms === undefined ? '' : ms < 1000 ? `${ms}ms` : t('engines.mcp.calls.seconds', { n: (ms / 1000).toFixed(1) }); }

function callsTable(state: { loading: boolean; calls?: McpCallRecord[]; error?: string }): HTMLElement {
  const box = node('div', 'mcp-calls');
  if (state.loading) { box.append(node('p', 'sp-desc', t('engines.mcp.calls.loading'))); return box; }
  if (state.error) { box.append(node('p', 'lair-inline-error', state.error)); return box; }
  if (!state.calls?.length) { box.append(node('p', 'sp-desc', t('engines.mcp.calls.none'))); return box; }
  const table = node('table', 'mcp-calls-table');
  const head = node('tr');
  for (const text of [t('engines.mcp.calls.time'), t('engines.mcp.calls.tool'), t('engines.mcp.calls.decision'), t('engines.mcp.calls.result'), t('engines.mcp.calls.duration'), t('engines.mcp.calls.chat')]) head.append(node('th', '', text));
  table.append(head);
  for (const record of state.calls) {
    const line = node('tr');
    const result = node('td', record.result === 'failed' ? 'lair-setup-error' : '', resultLabel(record.result));
    if (record.message) result.title = wireLocal(record.messageI18n, record.message);
    const chat = node('td');
    const sessionId = record.sessionId;
    if (sessionId && record.sessionTitle) {
      const open = node('button', 'mcp-call-link', record.sessionTitle); open.type = 'button'; open.title = t('engines.mcp.calls.openChat');
      open.addEventListener('click', () => {
        if (!sessionExists(sessionId)) { toast(t('engines.mcp.calls.gone')); return; }
        afterLeavingSettings(() => { openSession(sessionId, undefined, 'human'); scheduleRender(); });
      });
      chat.append(open);
    } else chat.textContent = sessionId ? t('engines.mcp.calls.goneLabel') : '';
    line.append(node('td', '', timeText(record.at)), node('td', '', record.tool), node('td', '', decisionLabel(record.decision)), result, node('td', '', durationText(record.ms)), chat);
    table.append(line);
  }
  box.append(table);
  return box;
}

// ---------------------------------------------------------------------------
// App connections
// ---------------------------------------------------------------------------

function uniqueLabel(base: string): string {
  const taken = new Set((app.snapshot?.mcp?.servers ?? []).map(server => server.label));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) if (!taken.has(`${base} ${n}`)) return `${base} ${n}`;
}

async function openPresetPanel(): Promise<void> {
  // Prevent closing or reopening during additions so earlier success handlers cannot close a new panel.
  if (presetPanel?.adding) return;
  if (presetPanel) { presetPanel = null; rerender(); return; }
  presetPanel = { clientId: '', secret: '', adding: false, importSeq: 0 }; rerender();
  if (!oauthPort()) { await ensurePort(); rerender(); }
}

/** Toggle the panel from the MCP and skills app connection button. */
export function openMcpPresets(): void { void openPresetPanel(); }

/** Disable the connection button while the panel adds a preset. */
export function mcpPresetAdding(): boolean { return Boolean(presetPanel?.adding); }

async function changePort(): Promise<void> {
  if (!await confirmDialog({ title: t('engines.mcp.port.title'), body: t('engines.mcp.port.body'), confirmLabel: t('engines.mcp.port.confirm'), danger: true, defaultCancel: true })) return;
  try { fetchedPort = (await call<{ port: number }>({ kind: 'mcp-oauth-port', change: true })).port; }
  catch (reason) { toast(t('engines.mcp.port.fail', { reason: messageOf(reason) }), 5000); }
  await refreshAllAndWait(); rerender();
}

async function addPreset(preset: McpPreset): Promise<void> {
  const state = presetPanel;
  if (!state || state.adding) return;
  // Use only fields accepted by this preset to avoid mixing credentials.
  const clientId = preset.needsClientId ? state.clientId.trim() : '';
  const secret = preset.clientSecret === 'optional' ? state.secret.trim() : '';
  const fail = (text: string) => { state.error = text; rerender(); };
  if (preset.needsClientId && !clientId) return fail(t('engines.mcp.preset.clientIdRequired'));
  if (secret && app.snapshot?.mcp?.secretsAvailable === false) return fail(t('engines.mcp.preset.noSecretStore'));
  state.adding = true; state.error = undefined; rerender();
  try {
    // Save returns a snapshot. Preassign one server ID for save, secrets and login as in form submission.
    const id = crypto.randomUUID();
    const input: McpServerInput = {
      id, label: uniqueLabel(presetLabel(preset, t)), enabled: true, transport: { kind: 'http', url: preset.url }, env: [], headers: [],
      scope: { kind: 'all' }, engines: { ...ENGINES_ON, ...Object.fromEntries(ACP_ENGINE_IDS.map(id => [id, false])) }, defaultPolicy: 'ask',
      auth: { ...(clientId ? { clientId } : {}), scopes: preset.scopes, redirectHost: preset.redirectHost, preset: preset.id, ...(preset.authServer ? { authServer: preset.authServer } : {}) },
      confirmWrites: true,
    };
    await call({ kind: 'mcp-save', server: input });
    const saved = { id };
    if (secret) await storeMcpSecret(`${id}/oauth/client-secret`, secret);
    if (presetPanel === state) presetPanel = null;
    await refreshAllAndWait();
    toast(t('engines.mcp.preset.added'), 3500);
    const start = await call<McpLoginStart>({ kind: 'mcp-login', id: saved.id, language: uiLanguage() }).catch((reason: unknown) => { rowErrors.set(saved.id, t('engines.mcp.auth.loginFail', { reason: messageOf(reason) })); return null; });
    if (start) noteLogin(saved.id, start);
  } catch (reason) {
    state.adding = false; state.error = t('engines.mcp.preset.addFail', { reason: messageOf(reason) });
  }
  await refreshAllAndWait(); rerender();
}

/** Select or collapse a preset. Clear previous credentials on selection changes to prevent carryover. */
function togglePreset(state: NonNullable<typeof presetPanel>, preset: McpPreset): void {
  state.picked = state.picked === preset.id ? undefined : preset.id;
  state.clientId = ''; state.secret = ''; state.imported = undefined; state.error = undefined; state.importSeq = 0;
  rerender();
}

/** Populate from one client JSON file. Discard results after selection changes, closing or another file. Show only error codes. */
async function readClientFile(state: NonNullable<typeof presetPanel>, file: File): Promise<void> {
  const seq = ++importCounter;
  state.importSeq = seq;
  const pickedId = state.picked;
  const current = () => presetPanel === state && state.importSeq === seq && state.picked === pickedId;
  const fail = (code: GoogleClientJsonError | 'too-big') => { if (!current()) return; state.imported = undefined; state.error = t(`engines.mcp.preset.importError.${code}`); rerender(); };
  if (file.size > MAX_CLIENT_FILE) return fail('too-big');
  let text: string;
  try { text = await file.text(); } catch { return fail('not-json'); }
  if (!current()) return;
  const result = parseGoogleClientJson(text);
  if (!result.ok) return fail(result.error);
  state.clientId = result.clientId;
  state.secret = result.secret ?? '';
  state.imported = { kind: result.kind, redirectUris: result.redirectUris };
  state.error = undefined;
  rerender();
}

/** Create and open a hidden file input in place. Clear it to permit selecting the same file again. */
function chooseClientFile(state: NonNullable<typeof presetPanel>): void {
  const input = node('input');
  input.type = 'file'; input.accept = '.json,application/json'; input.hidden = true;
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.value = '';
    if (file) void readClientFile(state, file);
  });
  input.click();
}

/** Explain atop the panel that claude.ai connectors require user Claude Code MCP enabled for Lair Claude chats. Use snapshot claudeUserMcp directly. */
function claudeCard(): HTMLElement {
  const card = node('div', 'mcp-preset-claude');
  card.append(node('div', 'sp-ap-title', t('engines.mcp.preset.claude.title')), node('div', 'sp-ap-sub', t('engines.mcp.preset.claude.body')));
  const row = node('div', 'mcp-field-row');
  const locked = !app.snapshot || claudeSaving || remoteView();
  row.append(toggle(app.snapshot?.claudeUserMcp === true, t('engines.mcp.preset.claude.title'), locked, enabled => { void saveClaudeUserMcp(enabled); }),
    button(t('engines.mcp.preset.claude.help'), () => openLink(CLAUDE_CONNECTORS_HELP), { title: CLAUDE_CONNECTORS_HELP }));
  card.append(row);
  return card;
}

async function saveClaudeUserMcp(enabled: boolean): Promise<void> {
  if (app.backendUnavailable || claudeSaving || remoteView()) return;
  claudeSaving = true; rerender();
  try { await window.lair.request({ kind: 'set-claude-user-mcp', enabled }); }
  catch (reason) { toast(messageOf(reason), 5000); }
  finally { await refreshAllAndWait(); claudeSaving = false; rerender(); scheduleRender(); }
}

function presetLine(state: NonNullable<typeof presetPanel>, preset: McpPreset): HTMLElement {
  const picked = state.picked === preset.id;
  const line = node('div', `mcp-preset${picked ? ' is-picked' : ''}`);
  line.dataset.preset = preset.id;
  const head = node('div', 'mcp-field-row');
  head.append(node('span', 'sp-ap-title', presetLabel(preset, t)), button(t('engines.mcp.preset.docs'), () => openLink(preset.docs), { title: preset.docs }),
    button(picked ? t('engines.mcp.preset.fold') : t('engines.mcp.preset.pick'), () => togglePreset(state, preset), { disabled: state.adding }));
  line.append(head);
  if (!picked) return line;
  line.append(node('div', 'sp-ap-sub', t('engines.mcp.preset.prepare')));
  const steps = node('ol', 'mcp-steps');
  for (const step of preset.steps) {
    const item = node('li', 'sp-ap-sub', t(step.key, step.args as never));
    const link = step.link;
    if (link) item.append(' ', button(t('engines.mcp.preset.openStep'), () => openLink(link), { title: link }));
    steps.append(item);
  }
  line.append(steps);
  const form = node('div', 'sp-ap-link-form');
  if (preset.authServer === GOOGLE_ISSUER) {
    const importRow = node('div', 'mcp-field-row');
    importRow.append(button(t('engines.mcp.preset.importFile'), () => chooseClientFile(state), { disabled: state.adding }));
    if (state.imported) importRow.append(node('span', 'sp-ap-sub', t('engines.mcp.preset.imported')));
    form.append(importRow);
    // Suppress warnings until the port determines the correct URL.
    if (state.imported?.kind === 'web' && oauthPort() && !state.imported.redirectUris.includes(redirectText(preset.redirectHost))) form.append(node('p', 'lair-inline-note', t('engines.mcp.preset.webRedirect')));
  }
  if (preset.needsClientId) {
    const id = textInput(state.clientId, t('engines.mcp.preset.clientId')); id.addEventListener('input', () => { state.clientId = id.value; });
    // Restore focus and caret after MCP and skills redraws via data-ms-focus in mcp-skills-view.ts.
    id.dataset.msFocus = `mcp-preset-client:${preset.id}`;
    form.append(fieldBox(t('engines.mcp.preset.clientId'), id));
  }
  if (preset.clientSecret === 'optional') {
    const secret = textInput(state.secret, t('engines.mcp.preset.mayBlank'), 512); secret.type = 'password';
    secret.dataset.msFocus = `mcp-preset-secret:${preset.id}`;
    secret.addEventListener('input', () => { state.secret = secret.value; });
    form.append(fieldBox(t('engines.mcp.preset.clientSecretOptional'), secret));
  }
  const redirect = node('div', 'sp-ap-field');
  redirect.append(node('span', 'sp-ap-field-label', t('engines.mcp.preset.redirect')), redirectLine(() => preset.redirectHost));
  form.append(redirect);
  line.append(form);
  if (state.error) { const err = node('p', 'lair-inline-error', state.error); err.setAttribute('role', 'alert'); line.append(err); }
  const actions = node('div', 'sp-ap-actions');
  actions.append(button(state.adding ? t('engines.mcp.preset.adding') : t('engines.mcp.preset.add'), () => { void addPreset(preset); }, { primary: true, disabled: state.adding }),
    button(t('engines.mcp.preset.changePort'), () => { void changePort(); }, { disabled: state.adding }));
  line.append(actions);
  return line;
}

/** Lightweight synchronous preset context menu with only existing row button actions. */
function presetMenu(el: Element): MenuGroup[] | null {
  const state = presetPanel;
  const preset = MCP_PRESETS.find(item => item.id === (el as HTMLElement).dataset.preset);
  if (!state || !preset) return null;
  const picked = state.picked === preset.id;
  return [[
    { label: picked ? t('engines.mcp.preset.fold') : t('engines.mcp.preset.pick'), ...(state.adding ? { disabled: t('engines.mcp.preset.adding') } : {}), run: () => togglePreset(state, preset) },
    { label: t('engines.mcp.preset.docs'), run: () => openLink(preset.docs) },
  ]];
}

/** Lightweight synchronous server menu offers only sending to another computer without values. Omit where the copy dialog is unavailable. */
function serverMenu(el: Element): MenuGroup[] | null {
  const id = (el as HTMLElement).dataset.mcpId;
  if (!id) return null;
  const groups: MenuGroup[] = [];
  const server = uiMode === 'minimal' && !remoteView() && !app.backendUnavailable ? app.snapshot?.mcp?.servers.find(item => item.id === id) : undefined;
  if (server) {
    const items: MenuItem[] = [
      { label: t('engines.mcp.btn.test'), ...(testing.has(id) ? { disabled: t('engines.mcp.btn.testing') } : {}), run: () => { void testServer(server); } },
      { label: callsOpen.has(id) ? t('engines.mcp.btn.callsClose') : t('engines.mcp.btn.calls'), run: () => { void toggleCalls(server); } },
      { label: minimalText('mcpSkills.mcp.aiFix'), run: () => askAi(minimalText('mcpSkills.mcp.aiFixPrompt', { label: server.label, id: server.id })) },
    ];
    // Open the same secret editor for users to add or replace login server client secrets themselves.
    if (server.transportKind === 'http' && server.auth) items.push({ label: minimalText('mcpSkills.mcp.enterSecret'), run: () => { void editServer(server.id); } });
    if (server.auth?.state === 'signed-in') {
      const busy = loginBusy.has(id) ? { disabled: t('engines.mcp.auth.starting') } : {};
      items.push({ label: t('engines.mcp.auth.relogin'), ...busy, run: () => { void login(server); } }, { label: t('engines.mcp.auth.logout'), ...busy, run: () => { void logout(server); } });
    }
    groups.push(items);
  }
  const transfer = transferMenuGroup({ selection: { kind: 'mcp', ids: [id] } });
  if (transfer.length) groups.push(transfer);
  if (server) groups.push([{ label: common('common.delete'), danger: true, run: () => { void removeServer(server); } }]);
  return groups.length ? groups : null;
}

function presetPanelView(): HTMLElement {
  const state = presetPanel!;
  const panel = node('div', 'sp-ap-row mcp-import mcp-presets');
  panel.append(node('div', 'sp-ap-title', t('engines.mcp.preset.title')), claudeCard());
  // Partition into two groups in one pass by needsClientId.
  const signIn: HTMLElement[] = [];
  const client: HTMLElement[] = [];
  for (const preset of MCP_PRESETS) (preset.needsClientId ? client : signIn).push(presetLine(state, preset));
  panel.append(node('div', 'sp-ap-sub', t('engines.mcp.preset.group.signIn')), ...signIn, node('div', 'sp-ap-sub', t('engines.mcp.preset.group.client')), ...client);
  const actions = node('div', 'sp-ap-actions');
  actions.append(button(common('common.close'), () => { presetPanel = null; rerender(); }, { disabled: state.adding }));
  panel.append(actions);
  return panel;
}

export function renderMcp(container: HTMLElement): void {
  host = container;
  const snapshot = app.snapshot;
  const local = !remoteView();
  // Native engine settings. panels.ts handles the Claude switch and this module updates Codex.
  const codex = document.getElementById('codex-user-mcp') as HTMLInputElement | null;
  if (codex && uiMode === 'full') {
    if (!codexSaving) codex.checked = snapshot?.mcp?.codexUserMcp ?? true;
    codex.disabled = !snapshot || app.backendUnavailable || codexSaving || !local;
    codex.title = local ? '' : remoteNote();
  }
  const next = node('div', 'sp-ap-card');
  const head = node('div', 'sp-ap-toolbar');
  const headMeta = node('div', 'sp-ap-toolbar-meta');
  headMeta.append(node('div', 'sp-ap-toolbar-title', t('engines.mcp.list.title')),
    node('div', 'sp-ap-toolbar-sub', t('engines.mcp.list.sub')));
  head.append(headMeta);
  if (local) {
    const actions = node('div', 'sp-ap-actions');
    actions.append(button(t('engines.mcp.list.add'), () => { void editServer(); }, { primary: true }));
    if (uiMode === 'full') {
      actions.append(button(t('engines.mcp.list.preset'), () => { void openPresetPanel(); }, { disabled: Boolean(presetPanel?.adding) }),
        button(t('engines.mcp.list.import'), () => { void scanMcpImport(); }, { disabled: Boolean(importState?.scanning || importState?.importing) }));
    }
    head.append(actions);
  }
  if (uiMode === 'full') next.append(head);
  if (!local) next.append(uiMode === 'minimal' ? textRow('cv-desc', remoteNote()) : node('p', 'sp-desc', remoteNote()));
  if (local && presetPanel) next.append(presetPanelView());
  if (uiMode === 'full' && local && importState) next.append(importPanel());
  const servers = snapshot?.mcp?.servers ?? [];
  if (!servers.length) next.append(uiMode === 'minimal' ? textRow('cv-empty', minimalText('mcpSkills.none')) : node('p', 'sp-desc', local ? t('engines.mcp.list.emptyLocal') : t('engines.mcp.list.empty')));
  for (const [id, start] of logins) if (servers.find(server => server.id === id)?.auth?.state !== 'signing-in') { void start; logins.delete(id); }
  // Remove pasted redirects including codes after login completion, expiry or server deletion.
  for (const id of new Set([...finishText.keys(), ...finishError.keys()])) if (servers.find(server => server.id === id)?.auth?.state !== 'signing-in') clearFinish(id);
  for (const server of servers) next.append(serverRow(server, local));
  closeContextMenuIn(container, '.mcp-preset');
  closeContextMenuIn(container, '.mcp-server');
  const active = document.activeElement;
  const focusKey = active instanceof HTMLButtonElement && container.contains(active) ? active.dataset.msFocus : undefined;
  // Minimal rows sit directly in the settings card.
  if (uiMode === 'minimal') container.replaceChildren(...next.childNodes);
  else container.replaceChildren(next);
  if (focusKey) {
    const control = Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-ms-focus]'))
      .find(button => button.dataset.msFocus === focusKey && !button.disabled);
    control?.focus({ preventScroll: true });
  }
}

// ---------------------------------------------------------------------------
// Deletion and testing
// ---------------------------------------------------------------------------

async function removeServer(server: McpServerSummary): Promise<void> {
  if (!await confirmDialog({ title: t('engines.mcp.delete.title', { label: server.label }), body: t('engines.mcp.delete.body'), confirmLabel: common('common.delete'), danger: true, defaultCancel: true })) return;
  clearFinish(server.id);
  await act(t('engines.mcp.delete.fail'), { kind: 'mcp-delete', id: server.id });
}

/** Testing launches a local command. Show what will run and obtain confirmation first. */
async function testServer(server: McpServerSummary): Promise<void> {
  let config: McpServerConfig;
  try { config = await call<McpServerConfig>({ kind: 'mcp-get', id: server.id }); }
  catch (reason) { toast(t('engines.mcp.test.readFail', { reason: messageOf(reason) }), 5000); return; }
  const body = config.transport.kind === 'stdio'
    ? [remoteWindow() ? t('engines.mcp.test.stdioIntroRemote') : t('engines.mcp.test.stdioIntro'),
      t('engines.mcp.test.command', { command: config.transport.command }),
      t('engines.mcp.test.args', { args: config.transport.args.length ? config.transport.args.map(arg => JSON.stringify(arg)).join(' ') : t('engines.mcp.test.none') }),
      t('engines.mcp.test.cwd', { cwd: config.transport.cwd || (config.scope.kind === 'project' ? t('engines.mcp.test.cwdProject') : t('engines.mcp.test.cwdHome')) })].join('\n')
    : [t('engines.mcp.test.httpIntro'), t('engines.mcp.test.url', { url: config.transport.url })].join('\n');
  if (!await confirmDialog({ title: t('engines.mcp.test.title', { label: config.label }), body, confirmLabel: t('engines.mcp.test.confirm') })) return;
  testing.add(server.id); rerender(); scheduleRender();
  let ran = false;
  try { await window.lair.request({ kind: 'mcp-test', id: server.id }); ran = true; }
  catch (reason) { toast(t('engines.mcp.test.fail', { reason: messageOf(reason) }), 5000); }
  finally { testing.delete(server.id); await refreshAllAndWait(); rerender(); }
  // Minimal rows show only trouble, so report a passing test here.
  const done = app.snapshot?.mcp?.servers.find(item => item.id === server.id);
  if (ran && uiMode === 'minimal' && done?.lastCheck?.ok) toast(statusLine(done).text, 3500);
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

/** Settings saved but secret insertion failed. Keep the dialog message visible. */
class PartialSave extends Error {}
interface FieldRow { name: string; value: string; secret: boolean; /** Previous name of a saved secret field. */ savedAs?: string; hasSecret: boolean }
const toRow = (field: McpField): FieldRow => ({ name: field.name, value: field.secret ? '' : field.value ?? '', secret: field.secret, savedAs: field.secret ? field.name : undefined, hasSecret: Boolean(field.hasSecret) });

function fieldBox(label: string, control: HTMLElement, hint?: string): HTMLElement {
  const box = node('label', 'sp-ap-field');
  box.append(node('span', 'sp-ap-field-label', label), control);
  if (hint) box.append(node('span', 'sp-ap-auth-code-hint', hint));
  return box;
}

function textInput(value: string, placeholder = '', max = 2048): HTMLInputElement {
  const input = node('input', 'sp-ap-auth-code');
  input.type = 'text'; input.value = value; input.placeholder = placeholder; input.maxLength = max; input.autocomplete = 'off'; input.spellcheck = false;
  return input;
}

function selectOf<T extends string>(options: Array<[T, string]>, value: T): HTMLSelectElement {
  const select = node('select', 'sp-ap-auth-code sp-ap-select');
  for (const [id, text] of options) { const option = node('option', '', text); option.value = id; option.selected = id === value; select.append(option); }
  return select;
}

function fieldRows(title: string, addLabel: string, nameHint: string, rows: FieldRow[], secretsOk: boolean): HTMLElement {
  const box = node('div', 'sp-ap-field');
  box.append(node('span', 'sp-ap-field-label', title));
  const list = node('div', 'mcp-fields');
  const head = node('div', 'mcp-fields-row mcp-fields-head');
  head.append(
    node('span', '', t('engines.mcp.edit.name')),
    node('span', '', t('engines.mcp.field.value')),
    node('span', '', t('engines.mcp.field.secret')),
    node('span', '', t('engines.mcp.field.remove')),
  );
  const draw = () => {
    list.replaceChildren();
    list.hidden = rows.length === 0;
    list.append(head);
    for (const row of rows) {
      const line = node('div', 'mcp-fields-row');
      const name = textInput(row.name, nameHint, 64); name.setAttribute('aria-label', t('engines.mcp.field.nameAria', { title }));
      name.addEventListener('input', () => { row.name = name.value; });
      const value = textInput(row.value, row.secret && row.hasSecret && !row.value ? t('engines.mcp.field.savedKeep') : t('engines.mcp.field.value'));
      value.type = row.secret ? 'password' : 'text'; value.autocomplete = 'off'; value.setAttribute('aria-label', t('engines.mcp.field.valueAria', { title }));
      value.addEventListener('input', () => { row.value = value.value; });
      const secret = node('label', 'mcp-secret-check');
      const check = node('input'); check.type = 'checkbox'; check.checked = row.secret; check.disabled = !secretsOk && !row.secret;
      check.addEventListener('change', () => { row.secret = check.checked; row.value = ''; draw(); });
      check.setAttribute('aria-label', t('engines.mcp.field.secret'));
      secret.append(check);
      if (!secretsOk && !row.secret) secret.title = t('engines.mcp.field.noSecretStore');
      const remove = button(t('engines.mcp.field.remove'), () => { rows.splice(rows.indexOf(row), 1); draw(); }, { title: t('engines.mcp.field.removeTitle'), small: true });
      line.append(name, value, secret, remove);
      if (row.secret && row.hasSecret && !row.value) line.append(node('span', 'mcp-fields-saved', t('engines.mcp.field.saved')));
      list.append(line);
    }
  };
  draw();
  box.append(list, button(addLabel, () => { rows.push({ name: '', value: '', secret: false, hasSecret: false }); draw(); }, { small: true }));
  return box;
}

/** editServer sets this shared add, edit and link flag before its first await. Clear on mounting, failure or cancellation. The overlay guard then takes over. */
let editOpening = false;

const editBusy = (): boolean => editOpening || document.querySelector('.modal-overlay[data-mcp-edit]') !== null;

/** Prefill from lair://mcp/add. Return busy if open or opening. Only the user can save via the existing button. */
export async function openMcpAddFromLink(link: McpAddLink): Promise<'opened' | 'busy'> {
  if (editBusy()) return 'busy';
  openSettings({ page: 'mcp' });
  return await editServer(undefined, link) === 'busy' ? 'busy' : 'opened';
}

/** Open the editor. Return busy without action if open or opening. On read failure notify only and return failed. */
async function editServer(id?: string, initial?: McpAddLink, loginPresetId?: McpPresetId): Promise<'opened' | 'busy' | 'failed'> {
  if (editBusy()) return 'busy';
  editOpening = true;
  try { return await openEditWindow(id, initial, () => { editOpening = false; }, loginPresetId); }
  finally { editOpening = false; }
}

async function openEditWindow(id: string | undefined, initial: McpAddLink | undefined, attached: () => void, loginPresetId?: McpPresetId): Promise<'opened' | 'failed'> {
  let config: McpServerConfig | null = null;
  // Login setup enables OAuth and fills scope, redirectHost, authServer and preset from the preset. Existing auth takes precedence.
  const loginPreset = MCP_PRESETS.find(item => item.id === loginPresetId);
  if (id) {
    try { config = await call<McpServerConfig>({ kind: 'mcp-get', id }); }
    catch (reason) { toast(t('engines.mcp.edit.readFail', { reason: messageOf(reason) }), 5000); return 'failed'; }
  }
  let secretStatus: { available: boolean; reason?: string } = { available: false, reason: t('engines.mcp.edit.secretUnknown') };
  try { secretStatus = await mcpSecretStatus(); } catch { /* Use the default reason above. */ }
  await ensurePort();
  const projects = app.snapshot?.projects ?? [];
  const currentProject = homeWorkspace(focusedPane().sessionId ?? '');

  // Links prefill only secret field names. Leave values empty for the user.
  const linkRows = (names: string[]): FieldRow[] => names.map(name => ({ name, value: '', secret: true, hasSecret: false }));
  const state = {
    label: config?.label ?? initial?.name ?? '',
    kind: config?.transport.kind ?? initial?.transport.kind ?? 'stdio' as 'stdio' | 'http',
    command: config?.transport.kind === 'stdio' ? config.transport.command : initial?.transport.kind === 'stdio' ? initial.transport.command : '',
    args: config?.transport.kind === 'stdio' ? config.transport.args.join('\n') : initial?.transport.kind === 'stdio' ? initial.transport.args.join('\n') : '',
    cwd: config?.transport.kind === 'stdio' ? config.transport.cwd ?? '' : '',
    url: config?.transport.kind === 'http' ? config.transport.url : initial?.transport.kind === 'http' ? initial.transport.url : '',
    env: initial ? linkRows(initial.envNames) : (config?.env ?? []).map(toRow),
    headers: initial ? linkRows(initial.headerNames) : (config?.headers ?? []).map(toRow),
    scopeKind: config?.scope.kind ?? 'all' as 'all' | 'project',
    projectId: config?.scope.kind === 'project' ? config.scope.projectId : currentProject || projects[0]?.id || '',
    engines: { ...ENGINES_OFF, ...config?.engines } as McpEngineSet,
    defaultPolicy: config?.defaultPolicy ?? 'ask' as McpPolicy,
    enabled: config?.enabled ?? true,
    oauth: Boolean(config?.auth) || Boolean(loginPreset),
    clientId: config?.auth?.clientId ?? '',
    clientSecret: '',
    oauthScopes: (config?.auth?.scopes ?? loginPreset?.scopes ?? []).join(' '),
    confirmWrites: Boolean(config?.confirmWrites),
  };

  // Preassign new server IDs in the editor so retries after partial failures update the same server.
  const serverId = config?.id ?? crypto.randomUUID();
  const overlay = node('div', 'modal-overlay');
  overlay.dataset.mcpEdit = '';
  const modal = node('div', 'modal mcp-edit');
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); const editTitle = config ? t('engines.mcp.edit.title', { label: config.label }) : t('engines.mcp.edit.titleNew');
  modal.setAttribute('aria-label', editTitle);
  modal.append(node('div', 'modal-title', editTitle));
  if (initial) {
    modal.append(node('p', 'sp-ap-sub', t('engines.mcp.link.note')));
    if (initial.transport.kind === 'stdio') modal.append(node('p', 'lair-inline-error', t('engines.mcp.link.stdioWarning')));
    if (initial.droppedValues) modal.append(node('p', 'sp-ap-sub', t('engines.mcp.link.dropped')));
  }
  const form = node('div', 'sp-ap-link-form');

  const label = textInput(state.label, t('engines.mcp.edit.nameExample'), 40); label.addEventListener('input', () => { state.label = label.value; });
  const kind = selectOf<'stdio' | 'http'>([['stdio', t('engines.mcp.transport.stdio')], ['http', t('engines.mcp.transport.http')]], state.kind);
  const stdioBox = node('div', 'sp-ap-link-form');
  const httpBox = node('div', 'sp-ap-link-form');
  const command = textInput(state.command, t('engines.mcp.edit.commandExample'), 1024); command.addEventListener('input', () => { state.command = command.value; });
  const args = node('textarea', 'sp-ap-auth-code'); args.rows = 3; args.spellcheck = false; args.placeholder = t('engines.mcp.edit.argsPlaceholder'); args.value = state.args;
  args.addEventListener('input', () => { state.args = args.value; });
  const cwd = textInput(state.cwd, t('engines.mcp.edit.cwdPlaceholder'), 1024); cwd.addEventListener('input', () => { state.cwd = cwd.value; });
  const pick = button(t('engines.mcp.edit.pickFolder'), () => { void chooseFolder('workspace').then(path => { if (path) { cwd.value = path; state.cwd = path; } }); }, { small: true });
  const cwdLine = node('div', 'mcp-folder-row'); cwdLine.append(cwd, pick);
  const cwdField = fieldBox(t('engines.mcp.edit.cwd'), cwdLine);
  stdioBox.append(fieldBox(t('engines.mcp.edit.command'), command), fieldBox(t('engines.mcp.edit.args'), args));
  const url = textInput(state.url, 'https://…', 2048); url.addEventListener('input', () => { state.url = url.value; });
  httpBox.append(fieldBox(t('engines.mcp.edit.url'), url, t('engines.mcp.edit.urlHint')));
  const oauthBox = node('div', 'sp-ap-link-form');
  const fixedPreset = MCP_PRESETS.find(item => item.id === (config?.auth?.preset ?? loginPreset?.id))?.fixedScopes === true;
  const oauthCheck = node('input'); oauthCheck.type = 'checkbox'; oauthCheck.checked = state.oauth;
  const oauthWrap = node('label', 'mcp-secret-check'); oauthWrap.append(oauthCheck, t('engines.mcp.edit.oauth'));
  const clientId = textInput(state.clientId, t('engines.mcp.edit.clientIdPlaceholder')); clientId.addEventListener('input', () => { state.clientId = clientId.value; });
  const clientSecret = textInput('', config?.auth?.hasClientSecret ? t('engines.mcp.edit.secretKept') : t('engines.mcp.edit.optional'), 512); clientSecret.type = 'password';
  clientSecret.addEventListener('input', () => { state.clientSecret = clientSecret.value; });
  const oauthScopes = textInput(state.oauthScopes, t('engines.mcp.edit.scopesPlaceholder'), 1024); oauthScopes.addEventListener('input', () => { state.oauthScopes = oauthScopes.value; });
  const oauthRedirect = node('div', 'sp-ap-field');
  oauthRedirect.append(node('span', 'sp-ap-field-label', t('engines.mcp.preset.redirect')), redirectLine(() => config?.auth?.redirectHost ?? loginPreset?.redirectHost ?? '127.0.0.1'));
  if (loginPreset) oauthBox.append(node('div', 'sp-ap-sub', t(!loginPreset.needsClientId ? 'engines.mcp.edit.presetNoteNoId' : loginPreset.clientSecret === 'none' ? 'engines.mcp.edit.presetNoteIdOnly' : 'engines.mcp.edit.presetNote')));
  oauthBox.append(fieldBox(t('engines.mcp.edit.clientIdOptional'), clientId), fieldBox(t('engines.mcp.preset.clientSecretOptional'), clientSecret), fixedPreset ? node('div', 'sp-ap-sub', t('engines.mcp.auth.fixedScopes')) : fieldBox(t('engines.mcp.edit.scopesOptional'), oauthScopes), oauthRedirect);
  const syncOauth = () => { oauthBox.hidden = !state.oauth; };
  oauthCheck.addEventListener('change', () => { state.oauth = oauthCheck.checked; syncOauth(); });
  syncOauth();
  httpBox.append(oauthWrap, oauthBox);
  const confirmWritesWrap = node('label', 'mcp-secret-check');
  const confirmWritesCheck = node('input'); confirmWritesCheck.type = 'checkbox'; confirmWritesCheck.checked = state.confirmWrites;
  confirmWritesCheck.addEventListener('change', () => { state.confirmWrites = confirmWritesCheck.checked; });
  confirmWritesWrap.append(confirmWritesCheck, t('engines.mcp.edit.confirmWrites'));
  const syncKind = () => { stdioBox.hidden = state.kind !== 'stdio'; httpBox.hidden = state.kind !== 'http'; };
  kind.addEventListener('change', () => { state.kind = kind.value as 'stdio' | 'http'; syncKind(); });
  syncKind();

  const scope = selectOf<'all' | 'project'>([['all', t('engines.mcp.edit.scopeAll')], ['project', t('engines.mcp.edit.scopePick')]], state.scopeKind);
  const project = selectOf<string>(projects.map(item => [item.id, item.name] as [string, string]), state.projectId);
  project.addEventListener('change', () => { state.projectId = project.value; });
  const syncScope = () => { project.hidden = state.scopeKind !== 'project'; };
  scope.addEventListener('change', () => { state.scopeKind = scope.value as 'all' | 'project'; syncScope(); });
  syncScope();
  project.setAttribute('aria-label', t('engines.mcp.edit.scopePick'));
  const scopeFields = node('div', 'sp-ap-link-form');
  scopeFields.append(fieldBox(t('engines.mcp.edit.scope'), scope), project);

  const enginesBox = node('div', 'mcp-engines-grid');
  for (const [engineId, text] of ENGINES) {
    const wrap = node('label', 'mcp-secret-check');
    const check = node('input'); check.type = 'checkbox'; check.checked = state.engines[engineId];
    check.addEventListener('change', () => { state.engines[engineId] = check.checked; });
    wrap.append(check, node('span', '', text)); enginesBox.append(wrap);
  }
  const policyField = node('fieldset', 'sp-ap-field mcp-policy-field');
  policyField.append(node('legend', 'sp-ap-field-label', t('engines.mcp.edit.defaultPolicy')));
  const policyChoices = node('div', 'sp-seg ux-seg');
  policyChoices.setAttribute('role', 'group');
  policyChoices.setAttribute('aria-label', t('engines.mcp.edit.defaultPolicy'));
  const legacyAllow = node('button', 'se-opt active', t('engines.mcp.policy.defaultAllow'));
  legacyAllow.type = 'button';
  legacyAllow.setAttribute('aria-pressed', 'true');
  for (const value of ['ask', 'deny'] as const) {
    const control = node('button', 'se-opt', policyLabel(value));
    control.type = 'button';
    control.classList.toggle('active', state.defaultPolicy === value);
    control.setAttribute('aria-pressed', String(state.defaultPolicy === value));
    control.addEventListener('click', () => {
      state.defaultPolicy = value;
      legacyAllow.remove();
      for (const choice of Array.from(policyChoices.children)) {
        choice.classList.toggle('active', choice === control);
        choice.setAttribute('aria-pressed', String(choice === control));
      }
    });
    policyChoices.append(control);
  }
  if (state.defaultPolicy === 'allow') policyChoices.append(legacyAllow);
  policyField.append(policyChoices, node('span', 'sp-ap-auth-code-hint', t('engines.mcp.edit.defaultPolicyHint')));

  const envFields = fieldRows(t('engines.mcp.edit.env'), t('engines.mcp.field.addEnv'), 'NAME', state.env, secretStatus.available);
  const headerFields = fieldRows(t('engines.mcp.edit.headers'), t('engines.mcp.field.addHeader'), 'Authorization', state.headers, secretStatus.available);
  {
    const more = node('details', 'mcp-edit-more');
    more.append(node('summary', 'sp-ap-field-label', minimalText('mcpSkills.mcp.edit.advanced')));
    const advanced = node('div', 'sp-ap-link-form');
    const authFields = node('div', 'sp-ap-link-form'); authFields.append(oauthWrap, oauthBox);
    const syncAdvanced = () => { cwdField.hidden = state.kind !== 'stdio'; authFields.hidden = state.kind !== 'http'; };
    kind.addEventListener('change', syncAdvanced); syncAdvanced();
    advanced.append(scopeFields, fieldBox(t('engines.mcp.edit.engines'), enginesBox), cwdField, authFields, envFields, headerFields, policyField, confirmWritesWrap);
    if (!secretStatus.available) advanced.append(node('p', 'sp-ap-auth-code-hint', secretStatus.reason ?? t('engines.mcp.edit.secretUnavailable')));
    more.append(advanced);
    // Expand existing settings for display. Reusing the same dialog elements preserves expansion.
    more.open = Boolean(state.cwd.trim()) || state.oauth || state.env.length > 0 || state.headers.length > 0 || state.defaultPolicy !== 'ask' || state.confirmWrites || state.scopeKind === 'project';
    form.append(node('p', 'sp-ap-auth-code-hint', t('engines.mcp.edit.aiHint')),
      fieldBox(t('engines.mcp.edit.name'), label), fieldBox(t('engines.mcp.edit.kind'), kind), stdioBox, httpBox, more);
  }
  const note = node('p', 'lair-inline-error'); note.hidden = true; note.setAttribute('role', 'alert');
  const buttons = node('div', 'modal-buttons');
  const cancel = node('button', 'btn btn-ghost modal-cancel', common('common.cancel')); cancel.type = 'button';
  const save = node('button', 'btn btn-primary modal-confirm', common('common.save')); save.type = 'button';
  buttons.append(cancel, save);
  modal.append(form, note, buttons);
  overlay.append(modal);
  document.body.append(overlay);
  attached();
  const release = openModal(overlay, modal, label);
  let done = false;
  let saving = false;
  const close = () => { if (done) return; done = true; document.removeEventListener('keydown', onKey, true); overlay.remove(); release(); };
  // Disable Esc like Cancel while saving so errors cannot land in a closed dialog.
  const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.isComposing) { if (saving) { event.preventDefault(); event.stopPropagation(); return; } event.preventDefault(); event.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  cancel.addEventListener('click', close);
  const problem = (text: string) => { note.textContent = text; note.hidden = false; };

  save.addEventListener('click', () => { void (async () => {
    note.hidden = true;
    const name = state.label.trim();
    if (!name) return problem(t('engines.mcp.edit.err.name'));
    if (state.kind === 'stdio' && !state.command.trim()) return problem(t('engines.mcp.edit.err.command'));
    if (state.kind === 'http' && !state.url.trim()) return problem(t('engines.mcp.edit.err.url'));
    const oauthOn = state.kind === 'http' && state.oauth;
    const newSecret = oauthOn ? state.clientSecret.trim() : '';
    if (newSecret && !secretStatus.available) return problem(secretStatus.reason ?? t('engines.mcp.edit.secretUnavailableShort'));
    if (state.scopeKind === 'project' && !state.projectId) return problem(t('engines.mcp.edit.err.project'));
    for (const row of [...state.env, ...state.headers]) {
      row.name = row.name.trim();
      if (!row.name) return problem(t('engines.mcp.edit.err.rowName'));
      if (row.secret && !SECRET_NAME.test(row.name)) return problem(t('engines.mcp.edit.err.secretName'));
      if (row.secret && !row.value && row.savedAs !== row.name) return problem(t('engines.mcp.edit.err.secretRename', { name: row.name }));
      if (row.secret && !row.value && !row.hasSecret) return problem(t('engines.mcp.edit.err.secretValue', { name: row.name }));
    }
    if ([...state.env, ...state.headers].some(row => row.secret && row.value) && !secretStatus.available) return problem(secretStatus.reason ?? t('engines.mcp.edit.secretUnavailableShort'));
    saving = true; save.disabled = true; cancel.disabled = true;
    const savedPreset = config?.auth?.preset ?? loginPreset?.id;
    const savedAuthServer = config?.auth?.authServer ?? loginPreset?.authServer;
    const input: McpServerInput = {
      id: serverId, label: name, enabled: state.enabled,
      transport: state.kind === 'stdio'
        ? { kind: 'stdio', command: state.command.trim(), args: state.args.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line !== ''), ...(state.cwd.trim() ? { cwd: state.cwd.trim() } : {}) }
        : { kind: 'http', url: state.url.trim() },
      env: state.env.map(row => ({ name: row.name, secret: row.secret, ...(row.secret ? {} : { value: row.value }) })),
      headers: state.headers.map(row => ({ name: row.name, secret: row.secret, ...(row.secret ? {} : { value: row.value }) })),
      scope: state.scopeKind === 'all' ? { kind: 'all' } : { kind: 'project', projectId: state.projectId },
      engines: state.engines, defaultPolicy: state.defaultPolicy,
      auth: oauthOn ? {
        ...(state.clientId.trim() ? { clientId: state.clientId.trim() } : {}),
        scopes: state.oauthScopes.split(/\s+/).filter(Boolean),
        redirectHost: config?.auth?.redirectHost ?? loginPreset?.redirectHost ?? '127.0.0.1',
        ...(savedPreset ? { preset: savedPreset } : {}),
        ...(savedAuthServer ? { authServer: savedAuthServer } : {}),
      } : null,
      confirmWrites: state.confirmWrites,
    };
    // Store secrets, save, then clean up old values. Reuse the editor's preassigned new server ID on retries.
    const wanted = new Map<string, string>();
    for (const [kindName, rows] of [['env', state.env], ['header', state.headers]] as const) {
      for (const row of rows) if (row.secret && row.value) wanted.set(`${serverId}/${kindName}/${row.name}`, row.value);
    }
    const before = new Set<string>();
    for (const [kindName, fields] of [['env', config?.env ?? []], ['header', config?.headers ?? []]] as const) {
      for (const field of fields) if (field.secret && field.hasSecret) before.add(`${serverId}/${kindName}/${field.name}`);
    }
    // For existing servers, change secrets only after mcp-save validation succeeds so rejected saves preserve existing secrets.
    // New servers have no keys to overwrite. Store secrets first for immediate use and remove inserted keys if saving fails.
    const written: string[] = [];
    const keep = new Set<string>();
    for (const [kindName, rows] of [['env', state.env], ['header', state.headers]] as const) {
      for (const row of rows) if (row.secret) keep.add(`${serverId}/${kindName}/${row.name}`);
    }
    let saved: McpServerConfig | undefined;
    const putSecrets = async () => { for (const [key, value] of wanted) { await storeMcpSecret(key, value); written.push(key); } };
    try {
      if (!config) {
        try { await putSecrets(); saved = await call<McpServerConfig>({ kind: 'mcp-save', server: input }); } catch (reason) {
          for (const key of written) if (!before.has(key)) await clearMcpSecret(key).catch(() => undefined);
          throw reason;
        }
      } else {
        saved = await call<McpServerConfig>({ kind: 'mcp-save', server: input });
        try { await putSecrets(); } catch (reason) {
          throw new PartialSave(t('engines.mcp.edit.err.partialSecrets', { reason: messageOf(reason) }));
        }
      }
      if (newSecret) {
        try { await storeMcpSecret(`${saved?.id ?? serverId}/oauth/client-secret`, newSecret); }
        catch (reason) { throw new PartialSave(t('engines.mcp.edit.err.partialClientSecret', { reason: messageOf(reason) })); }
      }
      await refreshAllAndWait();
      // Only after saving, remove old values for renamed, removed or declassified fields. Cleanup failure leaves the save complete. Main retries cleanup on the next save.
      let stale = false;
      for (const key of before) if (!keep.has(key)) await clearMcpSecret(key).catch(() => { stale = true; });
      close();
      toast(stale ? t('engines.mcp.edit.toast.stale') : config ? t('engines.mcp.edit.toast.saved') : t('engines.mcp.edit.toast.added'), 3500);
    } catch (reason) {
      saving = false; save.disabled = false; cancel.disabled = false;
      const text = messageOf(reason);
      problem(reason instanceof PartialSave ? text : t('engines.mcp.edit.err.saveFail', { reason: text }));
      void refreshAllAndWait().then(rerender);
      return;
    }
    rerender(); scheduleRender();
  })(); });
  return 'opened';
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

function currentProjectId(): string | undefined {
  return homeWorkspace(focusedPane().sessionId ?? '') || undefined;
}

export async function scanMcpImport(): Promise<void> {
  importState = { scanning: true, picked: new Set(), importing: false };
  rerender();
  try {
    const projectId = currentProjectId();
    const result = await call<McpImportCandidates>({ kind: 'mcp-import-scan', ...(projectId ? { projectId } : {}) });
    importState = { scanning: false, result, picked: new Set(), importing: false };
  } catch (reason) {
    importState = { scanning: false, picked: new Set(), importing: false, error: t('engines.mcp.import.scanFail', { reason: messageOf(reason) }) };
  }
  rerender();
}

function importPanel(): HTMLElement {
  const state = importState!;
  const panel = node('div', 'sp-ap-row mcp-import');
  panel.append(node('div', 'sp-ap-title', t('engines.mcp.import.title')));
  if (state.scanning) { panel.append(node('p', 'sp-desc', t('engines.mcp.import.scanning'))); return panel; }
  if (state.error) panel.append(node('p', 'lair-inline-error', state.error));
  const result = state.result;
  (result?.problems ?? []).forEach((problem, index) => panel.append(node('p', 'sp-desc', wireLocal(result?.problemsI18n?.[index], problem))));
  if (result && !result.candidates.length) panel.append(node('p', 'sp-desc', t('engines.mcp.import.none')));
  for (const candidate of result?.candidates ?? []) {
    panel.append(candidateRow(candidate, {
      checked: state.picked.has(candidate.key),
      disabled: state.importing,
      onToggle: checked => { if (checked) state.picked.add(candidate.key); else state.picked.delete(candidate.key); },
    }));
  }
  panel.append(node('p', 'sp-desc', t('engines.mcp.import.note')));
  const actions = node('div', 'sp-ap-actions');
  if (result?.candidates.length) {
    actions.append(button(state.importing ? t('engines.mcp.import.importing') : t('engines.mcp.import.run'), () => { void runImport(); }, { primary: true, disabled: state.importing }));
  }
  actions.append(button(common('common.close'), () => { importState = null; rerender(); }, { disabled: state.importing }));
  panel.append(actions);
  return panel;
}

async function runImport(): Promise<void> {
  const state = importState;
  if (!state || state.importing) return;
  const keys = [...state.picked];
  if (!keys.length) { toast(t('engines.mcp.import.pickFirst'), 3000); return; }
  state.importing = true; rerender();
  try {
    const projectId = currentProjectId();
    await window.lair.request({ kind: 'mcp-import', keys, ...(projectId ? { projectId } : {}) });
    importState = null;
    toast(t('engines.mcp.import.done'), 4000);
  } catch (reason) {
    state.importing = false; state.error = t('engines.mcp.import.fail', { reason: messageOf(reason) });
  }
  await refreshAllAndWait(); rerender();
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

export function wireMcp(): void {
  // Register the preset row context menu once and retain its disposer.
  if (!unregisterPresetMenu) unregisterPresetMenu = registerContextMenu({ selector: '.mcp-presets .mcp-preset[data-preset]', build: el => presetMenu(el) });
  if (!unregisterServerMenu) {
    unregisterServerMenu = registerContextMenu({ selector: '.mcp-server[data-mcp-id]', longPress: true, build: el => serverMenu(el) });
    window.addEventListener('pagehide', () => { unregisterServerMenu?.(); unregisterServerMenu = null; }, { once: true });
  }
  document.getElementById('codex-user-mcp')?.addEventListener('change', async event => {
    const enabled = (event.currentTarget as HTMLInputElement).checked;
    if (app.backendUnavailable || codexSaving || remoteView()) return;
    codexSaving = true; rerender();
    try {
      await window.lair.request({ kind: 'set-codex-user-mcp', enabled });
      toast(enabled ? t('engines.mcp.codex.on') : t('engines.mcp.codex.off'), 3500);
    } catch (reason) { toast(t('engines.mcp.codex.fail', { reason: messageOf(reason) }), 5000); }
    finally { await refreshAllAndWait(); codexSaving = false; rerender(); scheduleRender(); }
  });
}
