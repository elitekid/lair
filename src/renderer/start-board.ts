/**
 * The first-run Lair setup board uses one narrow column in #start-view for collapsed completed steps
 * and one current scene progressing from account (connect, login, detected, account) through workspace (folder, trust, folder-error, restart) to completion history (reopen).
 * A first run with exactly one usable login makes it the default without asking; with several the user chooses. Picking a folder still requires a separate trust click.
 * Never auto-select or create accounts after engine login removal or with no default. start-view.ts handles placement and dismissal via hooks without reverse calls.
 */
import { ENGINE_IDS, ENGINE_LABELS, type EngineAccountView, type EngineId, type EngineModel, type Snapshot, type UiThemePreference } from '../shared/contracts.js';
import { isEngineOn, loggedIn, shownAccounts, visibleEngineIds } from '../logic/engines.js';
import { t as acpText } from '../shared/i18n/acp-engines.js';
import { uiLocale, type UiLanguageSetting } from '../shared/i18n/core.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { t as startText } from '../shared/i18n/start.js';
import { GUEST_FEATURE_ACCOUNTS_V2, GUEST_FEATURE_MIGRATE_SCAN } from '../remote/shared.js';
import { engineBrand } from './brand.js';
import { focusComposer } from './composer.js';
import { engineLoginBusy } from './engine-login.js';
import { engineInstallButton, engineInstallStartKey } from './engine-install-view.js';
import { delegationCompanies } from './delegation-companies.js';
import { badge, ENGINE_WIDE, engineDisplayDetail, engineGuide, engineStateBadgeFor, hostName, remoteViewOnly, targetOf, wireConnectedName } from './first-run.js';
import { hostSupports } from './host-features.js';
import { chooseFolder } from './host-folder.js';
import { PRIVACY_URL, TERMS_URL } from './legal-links.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { toast } from './modals.js';
import { restartForWorkspace } from './panels.js';
import { browserLinkHtml } from './remote-secrets.js';
import { app, approvalUnchosen, prefillFirstChatFolder, refreshAllAndWait, scheduleRender } from './state.js';
import { commitUiLanguage, openApprovalSettings, openDelegationSettings, optionalLines, uiLanguageSettingNow, type OptHost, type OptRow } from './start-optional.js';
import { termsPending } from './terms-gate.js';
import { addPickedProjects, clearSuggestions, closeSuggestMenu, suggestKey, suggestSection } from './start-suggest.js';
import { clearPick, closeWorkMenu, handOffWork, leaveWork, pickedWork, resumeWorkRun, startPickedWork, syncWorkScan, workKey, workLine, workRunMemo, workSection, workWillOpen } from './start-work.js';
import { messageOf, node } from './util.js';
import { inputBlockReason, inputOpen, } from './view-only.js';

/** Hooks supplied by start-view.ts. */
export interface BoardHooks {
  /** Saving computer selection or skip. */
  busy(): boolean;
  route(route: 'local' | 'remote' | null): Promise<boolean>;
  /** Close the board, leaving a resume row if unfinished. */
  close(): void;
}

// Keep choices across reloads in one dedicated sessionStorage key. Clear on completion or dismissal. Never store authentication codes.
const STORE_KEY = 'lair.startBoard';

const ui = {
  /** auto follows collapsed, detected or login state. connect opens account choices via change or use another account. */
  scene: 'auto' as 'auto' | 'connect',
  /** Final full access consent checkbox starts checked. Users may clear it. Never persist it. */
  consent: true,
  /** Terms agreement box on the first screen and delegation box on the final page start unchecked and are never persisted. */
  terms: false,
  delegate: false,
  heroStarted: false,
  noticeOpen: false,
  /** Final suggested folders list expansion, initially collapsed. */
  suggestOpen: false,
  /** Selected path before trust. If empty prefer path pending restart, then current workspace, then suggested path. */
  path: '',
  /** Folder row reopened via change. */
  editFolder: false,
  busy: '' as '' | 'terms' | 'check' | 'confirm' | 'choose' | 'trust' | 'finish' | 'later',
  /** Track the app account signing in until completion or selection of another account. */
  link: null as { engine: EngineId; id: string } | null,
  /** The only login was already set as default once this run; never retry on failure. */
  autoTried: false,
  /** Retain authentication code input after cancellation or failure in memory only. Never write to storage. */
  code: '',
  linkBusy: '' as '' | 'create' | 'start' | 'open' | 'submit' | 'dismiss',
  linkError: '',
  foldCli: false,
  error: '',
  /** Optional page (start-optional.ts) tracks expanded row, saving row, row error, viewed default AI editor engine and theme read once initially. */
  row: '' as OptRow | '',
  optBusy: '' as OptRow | '',
  optError: '',
  optErrorRow: '' as OptRow | '',
  pickEngine: '' as EngineId | '',
  theme: null as UiThemePreference | null,
  /** Theme read status. Refresh on reopening the board or expanding the display row. */
  themeAsked: false,
  /** Did the board open with incomplete history? Close if another window subsequently completes setup. */
  openedUnfinished: false,
  /** Was setup deferred and resumed before readiness? Close without a request once ready. */
  resuming: false,
  /** For logins started on the optional page show progress inline without switching to the account scene. */
  optLink: false,
  renderedKey: '',
  sceneKey: '',
  /** Remember the requesting button role to restore focus after redraws when done. Focus the step title if the scene changed. */
  holdRole: '',
  /** Pending transfer run to resume after reload. Consume and clear on first render. */
  resumeWork: null as { id: string; name: string } | null,
};
let openFlag = false;
let hooks: BoardHooks | null = null;
let boardRoot: HTMLElement | null = null;

/** Remember the focused board control's role for restoration on redraw after the request. */
function holdFocus(): void {
  const active = document.activeElement as HTMLElement | null;
  if (boardRoot && active && boardRoot.contains(active)) ui.holdRole = active.dataset.role ?? 'title';
}

function restore(): void {
  try {
    const raw = window.sessionStorage.getItem(STORE_KEY);
    if (!raw) return;
    const value = JSON.parse(raw) as Record<string, unknown>;
    openFlag = value.open === true;
    if (value.scene === 'connect') ui.scene = 'connect';
    if (typeof value.path === 'string') ui.path = value.path;
    if (value.row === 'default' || value.row === 'others' || value.row === 'approval' || value.row === 'display') ui.row = value.row;
    if (value.optLink === true) ui.optLink = true;
    if (value.suggestOpen === true) ui.suggestOpen = true;
    const link = value.link as { engine?: unknown; id?: unknown } | null | undefined;
    if (link && typeof link.id === 'string' && typeof link.engine === 'string' && (ENGINE_IDS as readonly string[]).includes(link.engine)) ui.link = { engine: link.engine as EngineId, id: link.id };
    const work = value.work as { id?: unknown; name?: unknown } | null | undefined;
    if (work && typeof work.id === 'string' && typeof work.name === 'string') ui.resumeWork = { id: work.id, name: work.name };
  } catch { /* Start over if storage is blocked or corrupted. */ }
}
restore();

function save(): void {
  try {
    window.sessionStorage.setItem(STORE_KEY, JSON.stringify({ open: openFlag, scene: ui.scene, path: ui.path, link: ui.link, row: ui.row, optLink: ui.optLink, suggestOpen: ui.suggestOpen, work: workRunMemo() }));
  } catch { /* Recovery is best effort. */ }
}

/** Was the board open? Restore even boards reopened after completion. */
export function boardWasOpen(): boolean { return openFlag; }
export function rememberBoardOpen(open: boolean): void { openFlag = open; save(); }
/** Discard pending choices on completion or dismissal. */
export function forgetBoard(): void {
  openFlag = false;
  ui.scene = 'auto'; ui.path = ''; ui.editFolder = false; ui.sceneKey = '';
  ui.link = null; ui.code = ''; ui.linkError = ''; ui.error = ''; ui.autoTried = false;
  ui.heroStarted = false; ui.noticeOpen = false; ui.consent = true; ui.terms = false; ui.delegate = false;
  ui.foldCli = false; ui.suggestOpen = false;
  ui.row = ''; ui.optError = ''; ui.optErrorRow = ''; ui.pickEngine = ''; ui.optLink = false;
  ui.themeAsked = false; ui.openedUnfinished = false; ui.resuming = false; ui.renderedKey = '';
  ui.resumeWork = null;
  leaveWork();
  clearSuggestions();
  try { window.sessionStorage.removeItem(STORE_KEY); } catch { /* Nothing to clear. */ }
}

const blocked = () => app.backendUnavailable || app.restarting || Boolean(ui.busy) || Boolean(ui.optBusy) || Boolean(ui.linkBusy) || Boolean(hooks?.busy());

type ButtonKind = 'primary' | 'plain' | 'small' | 'quiet';
function button(label: string, kind: ButtonKind, role: string, run: () => void, disabled = false): HTMLButtonElement {
  const className = kind === 'primary' ? ' is-primary sb-wide' : kind === 'quiet' ? ' is-quiet' : kind === 'small' ? ' is-small' : '';
  const element = node('button', `btn sv2-btn${className}`, label);
  element.type = 'button';
  element.dataset.role = role;
  element.disabled = disabled || blocked();
  element.addEventListener('click', run);
  return element;
}

/** Small link-style buttons for secondary actions such as change, use another account or later. Even links use button elements. */
function linkButton(label: string, role: string, run: () => void, disabled = false): HTMLButtonElement {
  const element = node('button', 'sb-linkbtn', label);
  element.type = 'button';
  element.dataset.role = role;
  element.disabled = disabled || blocked();
  element.addEventListener('click', run);
  return element;
}

function actions(...children: HTMLElement[]): HTMLElement {
  const element = node('div', 'sb-actions');
  element.append(...children);
  return element;
}

function sideLinks(...children: HTMLElement[]): HTMLElement {
  const element = node('div', 'sb-sidelinks');
  element.append(...children);
  return element;
}

function text(value: string, className = 'sb-text lair-wrap'): HTMLElement {
  return node('p', className, value);
}

function alert(value: string): HTMLElement {
  const element = node('p', 'sb-error lair-wrap', value);
  element.setAttribute('role', 'alert');
  return element;
}

/** Add small right-aligned progress like 1/2 to required step titles only. Omit from optional page. */
function stepTitle(value: string, step?: 1 | 2): HTMLElement {
  const heading = node('h2', 'sb-step-title', value);
  if (step) heading.append(node('span', 'sb-step-count', startText('start.board.progress', { n: step, total: 2 })));
  heading.tabIndex = -1;
  heading.dataset.role = 'step-title';
  return heading;
}

/** Serialize save and confirmation requests. Preserve choices and show errors in place on failure. Refresh state afterward. */
async function run(kind: NonNullable<typeof ui.busy>, work: () => Promise<unknown>): Promise<boolean> {
  if (blocked() || remoteViewOnly()) return false;
  holdFocus();
  ui.busy = kind; ui.error = ''; scheduleRender();
  let done = false;
  try { await work(); done = true; }
  catch (reason) { ui.error = messageOf(reason); }
  finally {
    await refreshAllAndWait().catch(() => undefined);
    ui.busy = ''; scheduleRender();
  }
  return done;
}

const recheck = () => run('check', () => window.lair.request({ kind: 'check-engine' }));

// Checks based on backend snapshot

/** Keep new chat defaults blocked for null, removed engine login or additional defaults requiring login. Never select another account automatically. */
function engineReady(snapshot: Snapshot): boolean {
  const target = targetOf(snapshot, snapshot.newChatDefault.engine);
  return Boolean(target.info.available) && !target.none && !target.removed && !snapshot.firstRun.accountBlock;
}

/**
 * Explicit default confirmation requires completion without deferral, reaching at least step two, previously saving a new chat default engine
 * or setting the default engine's account in settings. Setting a default saves no engine. Only user choices populate account for app accounts or loginPicked for engine login.
 * Deferral records completion but alone cannot confirm a default.
 */
export function boardExplicit(snapshot: Snapshot): boolean {
  const choice = snapshot.newChatDefault;
  return (snapshot.firstRun.finished && !snapshot.firstRun.later) || snapshot.firstRun.step >= 2 || choice.saved || typeof choice.accounts[choice.engine] === 'string'
    || (choice.accounts[choice.engine] === undefined && Boolean(choice.loginPicked?.includes(choice.engine)));
}

/** Track board interaction this run. start-view.ts completes ready records without clicks only before interaction. */
let touched = false;
export function boardTouched(): boolean { return touched; }

function folderReady(snapshot: Snapshot): boolean {
  const { workspace, firstRun } = snapshot;
  return Boolean(workspace.path) && firstRun.trusted && !workspace.restartRequired && !workspace.problem;
}

/** Does the selected draft differ from the trusted path? */
const pathDraft = (snapshot: Snapshot) => Boolean(ui.path) && !(snapshot.firstRun.trusted && ui.path === snapshot.firstRun.trustedRoot);
const folderDone = (snapshot: Snapshot) => folderReady(snapshot) && !ui.editFolder && !pathDraft(snapshot);

function accountNow(engine: EngineId, id: string): EngineAccountView | undefined {
  return app.snapshot?.engines[engine]?.accounts?.find(item => item.id === id);
}

/** App account tracked in the account scene. Optional page logins show progress inline and are excluded. */
function followedLink(): EngineAccountView | undefined {
  return ui.link && !ui.optLink ? accountNow(ui.link.engine, ui.link.id) : undefined;
}

/** Collapse the account row only with an explicitly confirmed ready default and neither account list nor login scene open. */
function accountFolded(snapshot: Snapshot): boolean {
  return ui.scene === 'auto' && !followedLink() && engineReady(snapshot) && boardExplicit(snapshot);
}

/** Signed-in account including those at quota, or this computer's CLI login (null account). */
interface Candidate { engine: EngineId; account: EngineAccountView | null }
const accountLoggedIn = (account: EngineAccountView) => loggedIn(account.state) && account.available && !account.login && !account.authBusy;

/** Choose one server-confirmed login for the engine in order of default app account, CLI login and other app accounts. Return null if none. */
function candidateOf(snapshot: Snapshot, id: EngineId): Candidate | null {
  const engine = snapshot.engines[id];
  if (!engine || engine.install || ENGINE_WIDE.has(engine.state)) return null;
  const ready = shownAccounts(engine.accounts ?? []).filter(accountLoggedIn);
  const chosen = snapshot.newChatDefault.accounts[id];
  const preferred = chosen ? ready.find(item => item.id === chosen) : undefined;
  if (preferred) return { engine: id, account: preferred };
  const cli = engine.available && snapshot.engineLogins?.[id]?.removed !== true;
  if (cli && engine.state === 'ready') return { engine: id, account: null };
  if (ready[0]) return { engine: id, account: ready[0] };
  return cli && loggedIn(engine.state) ? { engine: id, account: null } : null;
}

/** Current new chat default engine plus account or engine login. */
function defaultCandidate(snapshot: Snapshot): Candidate {
  const id = snapshot.newChatDefault.engine;
  return { engine: id, account: targetOf(snapshot, id).account ?? null };
}

const ORDER: readonly EngineId[] = ['claude', 'codex', 'grok'];
const APP_LOGIN_ENGINES: ReadonlySet<EngineId> = new Set<EngineId>(ORDER);

/** Enabled engines in ORDER. Never reintroduce disabled engines into initial rows or detection candidates. */
function orderOn(snapshot: Snapshot): EngineId[] {
  return ORDER.filter(id => isEngineOn(id, snapshot.engineEnabled));
}

/** Detect Claude, then Codex, then Grok, then remaining engines. */
function orderedEngines(snapshot: Snapshot): EngineId[] {
  const ids = visibleEngineIds(snapshot.engines, snapshot.newChatDefault.engine, snapshot.engineEnabled);
  return [...orderOn(snapshot).filter(id => snapshot.engines[id]), ...ids.filter(id => !ORDER.includes(id))];
}

function candidateName(snapshot: Snapshot, c: Candidate): string {
  return c.account ? c.account.name : snapshot.engineLogins?.[c.engine]?.name || ENGINE_LABELS[c.engine];
}

/**
 * The single usable login on this computer, counting signed-in app accounts and engine logins.
 * Null while any engine or account is being checked, installed or signed in, or could not be checked, so none is passed over.
 */
function soleLogin(snapshot: Snapshot): Candidate | null {
  let count = 0;
  let sole: Candidate | null = null;
  for (const id of orderedEngines(snapshot)) {
    const engine = snapshot.engines[id];
    if (!engine) continue;
    if (engine.install || engine.state === 'checking' || engine.state === 'unknown' || (engine.login && engine.login.state !== 'failed')) return null;
    if (ENGINE_WIDE.has(engine.state)) continue;
    const accounts = shownAccounts(engine.accounts ?? []);
    if (accounts.some(item => item.state === 'checking' || item.state === 'unknown' || item.authBusy || (item.login && item.login.state !== 'failed'))) return null;
    const cli = engine.available && snapshot.engineLogins?.[id]?.removed !== true && loggedIn(engine.state);
    count += accounts.filter(accountLoggedIn).length + (cli ? 1 : 0);
    sole ??= candidateOf(snapshot, id);
  }
  return count === 1 ? sole : null;
}

/** Is this target already confirmed as the new chat default? */
function isDefaultCandidate(snapshot: Snapshot, c: Candidate): boolean {
  return boardExplicit(snapshot) && engineReady(snapshot) && snapshot.newChatDefault.engine === c.engine
    && (snapshot.newChatDefault.accounts[c.engine] ?? null) === (c.account?.id ?? null);
}

/** Engine name and default model. Confirmation preserves the model. */
function defaultModelOf(snapshot: Snapshot, id: EngineId): string {
  return snapshot.newChatDefault.models[id] || snapshot.engines[id]?.defaultModel || snapshot.engines[id]?.models?.[0]?.id || '';
}

type AccountView =
  | { kind: 'folded' }
  | { kind: 'focus'; account: EngineAccountView }
  | { kind: 'detected'; candidate: Candidate }
  | { kind: 'connect' };

function accountView(snapshot: Snapshot): AccountView {
  const linked = followedLink();
  if (linked) return { kind: 'focus', account: linked };
  if (ui.scene === 'auto') {
    if (engineReady(snapshot)) return boardExplicit(snapshot) ? { kind: 'folded' } : { kind: 'detected', candidate: defaultCandidate(snapshot) };
    if (!snapshot.firstRun.accountBlock) {
      for (const id of orderedEngines(snapshot)) {
        const candidate = candidateOf(snapshot, id);
        if (candidate) return { kind: 'detected', candidate };
      }
    }
  }
  return { kind: 'connect' };
}

// UI components

/** Label remote and web targets as connected computer · {host} and local targets as this computer to distinguish device accounts. */
function targetComputer(): string {
  if (window.lair.remote.mode !== 'remote') return startText('start.accounts.thisComputer');
  return hostName() ? startText('start.link.hostLine', { host: hostName() }) : startText('start.accounts.hostComputer');
}

/** Collapsed row with status badge, one line and a change action. */
function doneLine(label: string, summary: string, key: 'account' | 'folder', change: () => void): HTMLElement {
  const line = node('div', 'sb-done');
  line.append(badge(['connected', label]), node('span', 'sb-done-text lair-wrap', summary), linkButton(startText('start.board.change'), `change:${key}`, change));
  return line;
}

function accountLine(snapshot: Snapshot): HTMLElement {
  const candidate = defaultCandidate(snapshot);
  return doneLine(startText('start.board.defaultBadge'), candidateName(snapshot, candidate), 'account',
    () => { ui.scene = 'connect'; ui.error = ''; save(); scheduleRender(); });
}

const baseName = (path: string) => path.split(/[\\/]+/).filter(Boolean).pop() ?? path;

function folderLine(summary: string): HTMLElement {
  return doneLine(startText('start.board.trustedBadge'), summary, 'folder', () => { ui.editFolder = true; ui.error = ''; scheduleRender(); });
}

/** Group guidance and command fields supplied by engineGuide. */
function guideBlock(items: Array<HTMLElement | string>): HTMLElement {
  const box = node('div', 'sb-guide');
  for (const item of items) box.append(typeof item === 'string' ? text(item) : item);
  return box;
}

interface RowSpec {
  engine: EngineId;
  name: string;
  badge?: [string, string];
  sub?: string;
  acts?: HTMLElement[];
  below?: Array<HTMLElement | null>;
  small?: boolean;
}

/** Engine row with icon, name, badge, one-line description and right button wrapping below when narrow. Lower content such as login panels spans the row. */
function row(spec: RowSpec): HTMLElement {
  const wrap = node('div', 'sb-rowwrap');
  wrap.dataset.engine = spec.engine;
  const line = node('div', `sb-row${spec.small ? ' is-small' : ''}`);
  const tile = node('span', 'sb-tile');
  tile.innerHTML = engineBrand(spec.engine, spec.small ? 15 : 22);
  const main = node('div', 'sb-row-main');
  const name = node('div', 'sb-row-name');
  name.append(node('span', 'sb-row-label lair-wrap', spec.name));
  if (spec.badge) name.append(badge(spec.badge));
  main.append(name);
  if (spec.sub) main.append(node('div', 'sb-row-sub lair-wrap', spec.sub));
  if (spec.engine === 'gemini' && window.lair.remote.mode !== 'remote') main.append(node('div', 'sb-row-sub lair-wrap', acpText('acp.login.geminiHint')));
  line.append(tile, main);
  if (spec.acts?.length) {
    const act = node('div', 'sb-row-act');
    act.append(...spec.acts);
    line.append(act);
  }
  wrap.append(line, ...(spec.below ?? []).filter((item): item is HTMLElement => item !== null));
  return wrap;
}

interface Stage {
  /** Scene name. Focus the step title on changes. */
  key: string;
  nodes: HTMLElement[];
  /** Extra row after collapsed rows for trust pending restart. */
  lines?: HTMLElement[];
}

// Account scenes

/** Set default with one set-new-chat-default request using engine, its saved model and app account ID or null for CLI. Advance step one to two on success. */
async function confirmDefault(snapshot: Snapshot, id: EngineId, account: string | null): Promise<void> {
  const accountsV2 = hostSupports(GUEST_FEATURE_ACCOUNTS_V2);
  const done = await run('confirm', async () => {
    await window.lair.request({ kind: 'set-new-chat-default', engine: id, model: defaultModelOf(snapshot, id), ...(accountsV2 ? { account } : {}) });
    if (!snapshot.firstRun.finished && snapshot.firstRun.step < 2) await window.lair.request({ kind: 'first-run', action: 'go', step: 2, engine: id });
  });
  if (!done) return;
  finishAccountChoice();
  // Redraw again after clearing the selection scene to enter folder setup because run finishes rendering before clearing.
  scheduleRender();
  await settle();
}

function finishAccountChoice(): void {
  ui.scene = 'auto'; ui.link = null; ui.code = ''; ui.linkError = ''; ui.foldCli = false;
  save();
}

const useDefaultButton = (snapshot: Snapshot, c: Candidate, kind: ButtonKind): HTMLButtonElement =>
  button(ui.busy === 'confirm' ? startText('start.saving') : startText('start.board.useDefault'), kind, `use-default:${c.engine}`, () => { void confirmDefault(snapshot, c.engine, c.account?.id ?? null); });

const otherAccountLink = (): HTMLButtonElement => linkButton(startText('start.board.otherAccount'), 'other-account', () => {
  ui.scene = 'connect'; ui.link = null; ui.code = ''; ui.linkError = ''; ui.error = ''; save(); scheduleRender();
});

function candidateRow(snapshot: Snapshot, c: Candidate, extra: { name?: string; badge: [string, string]; acts?: HTMLElement[] }): HTMLElement {
  const alias = c.account ? c.account.name : snapshot.engineLogins?.[c.engine]?.name;
  return row({ engine: c.engine, name: extra.name ?? candidateName(snapshot, c), badge: extra.badge,
    ...(extra.name && alias && alias !== extra.name ? { sub: alias } : {}), acts: extra.acts });
}

/** Detected scene shows one existing login on this or the connected computer, confirmed by button. */
function detectedStage(snapshot: Snapshot, c: Candidate): Stage {
  return { key: 'account:detected', nodes: [
    stepTitle(startText('start.board.chooseAI'), 1),
    candidateRow(snapshot, c, { badge: ['connected', startText('start.accounts.loggedIn')] }),
    actions(useDefaultButton(snapshot, c, 'primary')),
    sideLinks(otherAccountLink()),
    ...(ui.linkError ? [alert(ui.linkError)] : []),
  ] };
}

function installedNonApp(snapshot: Snapshot): EngineId[] {
  return visibleEngineIds(snapshot.engines, snapshot.newChatDefault.engine, snapshot.engineEnabled).filter(id => {
    const state = snapshot.engines[id]?.state;
    return !APP_LOGIN_ENGINES.has(id) && state !== undefined && state !== 'missing' && state !== 'unsupported-version' && state !== 'checking';
  });
}

function recheckButton(role: string): HTMLButtonElement {
  const checking = ui.busy === 'check';
  return button(checking ? startText('start.step1.checking') : startText('start.step1.recheck'), 'small', role, () => { void recheck(); }, checking);
}

/** For engines requiring login reuse existing app accounts without creating new ones. */
function connectRow(snapshot: Snapshot, id: EngineId, withGuide = false, installButton: HTMLButtonElement | null = null): HTMLElement | null {
  const engine = snapshot.engines[id];
  if (!engine) return null;
  const name = ENGINE_LABELS[id];
  // Installation, updates, checking, missing installation and unsupported versions affect every account for the engine.
  if (engine.install || ENGINE_WIDE.has(engine.state)) {
    const guide = withGuide ? engineGuide(id, engine) : [];
    return row({ engine: id, name, badge: engine.state === 'missing' && !engine.install ? ['error', startText('start.board.needInstall')] : engineStateBadgeFor(engine),
      acts: [installButton ?? recheckButton(`recheck:${id}`)], below: [guide.length ? guideBlock(guide) : null] });
  }
  if (engine.state !== 'ready' && engine.state !== 'login-required') {
    return row({ engine: id, name, badge: engineStateBadgeFor(engine), sub: engineDisplayDetail(engine), acts: [recheckButton(`recheck:${id}`)] });
  }
  const accounts = engine.accounts ?? [];
  const active = accounts.find(item => item.login);
  if (active) return appAccountRow(active, false);
  const candidate = candidateOf(snapshot, id);
  if (candidate) {
    const isDefault = isDefaultCandidate(snapshot, candidate);
    return candidateRow(snapshot, candidate, { name, badge: ['connected', isDefault ? startText('start.board.defaultBadge') : startText('start.accounts.loggedIn')],
      acts: isDefault ? [] : [useDefaultButton(snapshot, candidate, 'small')] });
  }
  const canLink = hostSupports(GUEST_FEATURE_ACCOUNTS_V2) && Boolean(engine.capabilities?.accounts) && APP_LOGIN_ENGINES.has(id) && inputOpen();
  if (snapshot.engineLogins?.[id]?.removed === true) {
    return row({ engine: id, name, sub: startText('start.board.removedSub'), acts: canLink ? [button(startText('start.board.reregister'), 'plain', `login:${id}`, () => { void startLogin(id); })] : [] });
  }
  if (!canLink) return row({ engine: id, name, badge: ['disconnected', startText('start.accounts.loginNeeded')], sub: startText('start.board.hintTerminal'), acts: [recheckButton(`recheck:${id}`)] });
  return row({ engine: id, name, ...(id === 'codex' ? { sub: startText('start.board.hint.codex') } : {}),
    acts: [button(ui.linkBusy === 'create' ? startText('start.link.connecting') : startText('start.board.login'), 'plain', `login:${id}`, () => { void startLogin(id); })] });
}

/** App account row for pending, failed, required or completed login. focus targets the named account in login view or the engine row in lists. */
function appAccountRow(account: EngineAccountView, focus: boolean): HTMLElement {
  const id = account.engine;
  const name = focus ? account.name : ENGINE_LABELS[id];
  const retry = () => button(ui.linkBusy === 'start' ? startText('start.link.connecting') : startText('start.link.retry'), 'plain', 'link:retry', () => { void loginAct(account, 'start'); });
  const login = account.login;
  if (login && login.state !== 'failed') {
    return row({ engine: id, name, badge: ['pending', startText('start.board.loggingIn')], below: [linkPanel(account)] });
  }
  if (login) {
    return row({ engine: id, name, badge: ['error', startText('start.board.loginFailed')], acts: [retry()],
      below: [alert((login.error ? wireLocal(login.errorI18n, login.error) : '') || startText('start.board.failedDefault'))] });
  }
  if (accountLoggedIn(account)) {
    return row({ engine: id, name, badge: ['connected', startText('start.accounts.loggedIn')] });
  }
  return row({ engine: id, name, badge: ['disconnected', startText('start.accounts.loginNeeded')], acts: [retry()] });
}

/** Track one app account across login, login-cancel, login-failed and account scenes. */
function focusStage(snapshot: Snapshot, account: EngineAccountView): Stage {
  const candidate: Candidate = { engine: account.engine, account };
  const ready = accountLoggedIn(account);
  const state = account.login ? (account.login.state === 'failed' ? 'failed' : 'login') : ready ? 'account' : 'cancel';
  const nodes: HTMLElement[] = [stepTitle(startText('start.board.chooseAI'), 1), appAccountRow(account, true)];
  if (state === 'account') nodes.push(actions(useDefaultButton(snapshot, candidate, 'primary')), sideLinks(otherAccountLink()));
  else if (state !== 'login') nodes.push(sideLinks(otherAccountLink()));
  if (ui.linkError) nodes.push(alert(ui.linkError));
  return { key: `account:${state}`, nodes };
}

/** In connect and nodefault scenes install eligible engines inline and recheck the whole list together. */
function connectStage(snapshot: Snapshot): Stage {
  const nodes: HTMLElement[] = [stepTitle(startText('start.board.chooseAI'), 1)];
  const block = snapshot.firstRun.accountBlock;
  if (block && block !== 'no-default') nodes.push(text(startText(block === 'engine-login-removed' ? 'start.board.reasonRemoved' : 'start.board.reasonLogin')));
  const rows = node('div', 'sb-rows');
  const installRows = new Set<EngineId>();
  for (const id of orderOn(snapshot)) {
    const engine = snapshot.engines[id];
    if (!engine) continue;
    const install = engineInstallButton(id, engine, 'btn sv2-btn is-primary');
    if (install) {
      install.dataset.role = `install:${id}`;
      install.disabled ||= blocked();
      installRows.add(id);
    }
    const item = connectRow(snapshot, id, false, install);
    if (item) rows.append(item);
  }
  nodes.push(rows);
  if (ui.linkError) nodes.push(alert(ui.linkError));
  const others = installedNonApp(snapshot);
  const links = sideLinks(foldToggle());
  const recheckAll = installRows.size > 0;
  if (recheckAll) {
    const label = ui.busy === 'check' ? startText('start.step1.checking') : startText('start.board.recheckAll');
    links.append(linkButton(label, 'recheck:all', () => { void recheck(); }));
  }
  nodes.push(links);
  if (ui.foldCli) {
    nodes.push(cliFold(snapshot, installRows));
    if (others.length) nodes.push(othersFold(snapshot, others, recheckAll));
  }
  // If the current default is ready allow returning unchanged to continue to the next step.
  if (engineReady(snapshot) && boardExplicit(snapshot)) nodes.push(sideLinks(linkButton(startText('start.board.keep'), 'keep-account', () => { ui.scene = 'auto'; ui.linkError = ''; ui.error = ''; save(); scheduleRender(); })));
  return { key: 'account:connect', nodes };
}

function foldToggle(): HTMLButtonElement {
  const element = linkButton(startText('start.board.details'), 'fold:details', () => { ui.foldCli = !ui.foldCli; scheduleRender(); });
  element.setAttribute('aria-expanded', String(ui.foldCli));
  return element;
}

/** For existing terminal logins show engineGuide login commands for installed engines requiring login and a recheck action. The app never signs in on the user's behalf. */
function cliFold(snapshot: Snapshot, installRows: ReadonlySet<EngineId>): HTMLElement {
  const box = node('div', 'sb-fold');
  let shown = 0;
  for (const id of orderOn(snapshot)) {
    const engine = snapshot.engines[id];
    if (!engine || (!engine.install && engine.state !== 'login-required' && !ENGINE_WIDE.has(engine.state))) continue;
    // Grok signs in from its row above; its guide here would repeat that button.
    if (id === 'grok' && !engine.install && engine.state === 'login-required' && hostSupports(GUEST_FEATURE_ACCOUNTS_V2) && engine.capabilities?.accounts) continue;
    const guide = engineGuide(id, engine, installRows.has(id));
    if (guide.length) { box.append(guideBlock(guide)); shown++; }
  }
  if (!shown) box.append(text(startText('start.board.cliNone'), 'sb-text sb-muted lair-wrap'));
  if (!installRows.size) box.append(actions(recheckButton('recheck:cli')));
  return box;
}

/** Other installed engines without app login show status and recheck plus default selection when ready. */
function othersFold(snapshot: Snapshot, ids: EngineId[], recheckAll: boolean): HTMLElement {
  const box = node('div', 'sb-fold');
  const rows = node('div', 'sb-rows');
  for (const id of ids) {
    const engine = snapshot.engines[id];
    const candidate = candidateOf(snapshot, id);
    const guide = !candidate && engine.state === 'login-required' ? engineGuide(id, engine) : [];
    const acts = recheckAll ? [] : [recheckButton(`recheck:${id}`)];
    if (candidate) acts.push(useDefaultButton(snapshot, candidate, 'small'));
    rows.append(row({ engine: id, name: ENGINE_LABELS[id], small: true, badge: engineStateBadgeFor(engine),
      acts,
      below: [guide.length ? guideBlock(guide) : null] }));
  }
  box.append(rows);
  return box;
}

function accountStage(snapshot: Snapshot, view: Exclude<AccountView, { kind: 'folded' }>): Stage {
  if (view.kind === 'focus') return focusStage(snapshot, view.account);
  if (view.kind === 'detected') return detectedStage(snapshot, view.candidate);
  return connectStage(snapshot);
}

// In-app login

/** As in settings, name new app accounts automatically using the first unused number starting at "<engine> 2". */
function defaultAccountName(id: EngineId, accounts: EngineAccountView[]): string {
  const used = new Set(accounts.map(item => item.name.toLowerCase()));
  let index = 2;
  while (used.has(`${ENGINE_LABELS[id]} ${index}`.toLowerCase())) index++;
  return `${ENGINE_LABELS[id]} ${index}`;
}

/** Refresh server-determined state after each login request. Success leaves the default target unchanged. */
async function linkRun(kind: NonNullable<typeof ui.linkBusy>, work: () => Promise<unknown>): Promise<boolean> {
  if (ui.linkBusy || ui.busy || app.backendUnavailable || remoteViewOnly()) return false;
  holdFocus();
  ui.linkBusy = kind; ui.linkError = ''; scheduleRender();
  let done = false;
  try { await work(); done = true; }
  catch (reason) { ui.linkError = messageOf(reason); }
  finally {
    await refreshAllAndWait().catch(() => undefined);
    ui.linkBusy = ''; scheduleRender();
  }
  return done;
}

/** Find created account ID by name in the response following createdId in accounts-view.ts. */
function createdIdOf(result: unknown, engine: EngineId, name: string, before: Set<string>): string | undefined {
  const list = (result as { engines?: Partial<Record<EngineId, { accounts?: EngineAccountView[] }>> } | null)?.engines?.[engine]?.accounts ?? [];
  return list.find(item => !before.has(item.id) && item.name === name)?.id ?? list.find(item => !before.has(item.id))?.id;
}

/** Is the optional final scene currently rendered? */
const inOptional = (): boolean => ui.sceneKey === 'optional' || ui.sceneKey === 'reopen';

/** Create accounts and initiate login only on click. Retain and track created accounts even on failure. */
async function connectAccount(id: EngineId): Promise<void> {
  const accounts = app.snapshot?.engines[id]?.accounts ?? [];
  const name = defaultAccountName(id, accounts);
  const before = new Set(accounts.map(item => item.id));
  await linkRun('create', async () => {
    const result = await window.lair.request({ kind: 'account-create', engine: id, name });
    let created = createdIdOf(result, id, name, before);
    if (!created) {
      await refreshAllAndWait().catch(() => undefined);
      created = app.snapshot?.engines[id]?.accounts?.find(item => !before.has(item.id))?.id;
    }
    if (!created) throw new Error(startText('start.link.createdLost'));
    ui.link = { engine: id, id: created }; ui.optLink = inOptional(); ui.code = ''; save();
    await window.lair.request({ kind: 'account-login', accountId: created, action: 'start' });
  });
}

/** Login and registration retries reuse an existing signed-out app account for that engine. Create only when none exists to avoid duplicates. */
async function startLogin(id: EngineId): Promise<void> {
  const existing = (app.snapshot?.engines[id]?.accounts ?? []).find(item => item.state === 'login-required' && !item.login);
  if (existing) { await loginAct(existing, 'start'); return; }
  await connectAccount(id);
}

async function loginAct(account: EngineAccountView, action: 'start' | 'open' | 'submit' | 'dismiss', code?: string): Promise<void> {
  ui.link = { engine: account.engine, id: account.id }; ui.optLink = inOptional(); save();
  const done = await linkRun(action, async () => { await window.lair.request({ kind: 'account-login', accountId: account.id, action, ...(code !== undefined ? { code } : {}) }); });
  // Clear code only after acceptance (signed in or rechecking). Keep input after failure or cancellation.
  if (done && action === 'submit') {
    const after = accountNow(account.engine, account.id);
    if (after && (after.login ? after.login.state === 'submitting' : accountLoggedIn(after))) { ui.code = ''; scheduleRender(); }
  }
}

/** As in settings allow cancellation during pending requests without deleting the account. */
async function cancelLogin(account: EngineAccountView): Promise<void> {
  if (app.backendUnavailable) return;
  holdFocus();
  try { await window.lair.request({ kind: 'account-login', accountId: account.id, action: 'cancel' }); ui.linkError = ''; ui.link = { engine: account.engine, id: account.id }; save(); }
  catch (reason) { ui.linkError = messageOf(reason); }
  await refreshAllAndWait().catch(() => undefined);
  scheduleRender();
}

function clockOf(iso: string | undefined): string {
  const date = iso ? new Date(iso) : undefined;
  return date && !Number.isNaN(date.getTime()) ? startText('start.link.until', { time: date.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit' }) }) : '';
}

function copyUrl(url: string): void {
  void window.lair.copyText(url).then(() => toast(startText('start.link.copiedUrl')), reason => toast(startText('start.link.copyFail', { reason: messageOf(reason) })));
}

/**
 * Active app login from snapshot EngineAccountView.login shows target, browser location, code only when provided, browser launch, URL copy and cancel.
 * Open browser only on explicit click. The calling row renders failures.
 */
function linkPanel(account: EngineAccountView): HTMLElement | null {
  const login = account.login;
  if (!login || login.state === 'failed') return null;
  const box = node('div', 'sb-link');
  box.dataset.linkAccount = account.id;
  // Disable cancellation only when the server is unavailable so it works during other requests.
  const cancel = button(startText('start.link.cancel'), 'plain', 'link:cancel', () => { void cancelLogin(account); });
  cancel.disabled = app.backendUnavailable;
  if (login.state === 'starting') {
    box.append(text(startText('start.link.starting')), actions(cancel));
    return box;
  }
  // During waiting or submitting show where the browser opens and code comparison or entry.
  const here = browserLinkHtml(login.url, 'btn sv2-btn');
  const hereLink = node('span', 'sb-link-open');
  hereLink.innerHTML = here;
  if (!here && window.lair.remote.mode === 'remote') box.append(text(startText('start.link.whereHost', { host: targetComputer() })));
  const until = clockOf(login.expiresAt);
  const submitting = login.state === 'submitting' || ui.linkBusy === 'submit';
  const open = here ? [hereLink] : [button(startText('start.link.open'), 'plain', 'link:open', () => { void loginAct(account, 'open'); }, submitting)];
  const copy = login.url ? [button(startText('start.link.copyUrl'), 'plain', 'link:copy-url', () => { copyUrl(login.url!); })] : [];
  if (!login.input && login.code) {
    const shownCode = node('span', 'sb-usercode', login.code);
    shownCode.dataset.role = 'link-usercode';
    box.append(text([startText(account.engine === 'codex' ? 'start.link.deviceEnter' : 'start.link.deviceCompare'), until].filter(Boolean).join(' ')), shownCode, actions(...open, ...copy, cancel));
    return box;
  }
  const mine = ui.link?.id === account.id;
  const field = node('div', 'sb-field');
  const codeLabel = node('label', 'sb-field-label', startText('start.link.codeLabel'));
  const input = node('input', 'lair-input sb-input');
  input.type = 'text'; input.id = `sb-code-${account.id}`; input.dataset.role = 'link-code'; input.dataset.dictation = 'off'; input.autocomplete = 'off'; input.spellcheck = false;
  input.value = mine ? ui.code : '';
  input.disabled = blocked() || submitting;
  codeLabel.htmlFor = input.id;
  const submit = () => {
    const code = input.value.trim();
    if (!code) { ui.linkError = startText('start.link.codeEmpty'); scheduleRender(); return; }
    void loginAct(account, 'submit', code);
  };
  input.addEventListener('input', () => { ui.link = { engine: account.engine, id: account.id }; ui.code = input.value; save(); });
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submit(); } });
  field.append(codeLabel, input);
  box.append(text([startText('start.link.pasteHint'), until].filter(Boolean).join(' ')), field);
  if (submitting) box.append(text(startText('start.link.verifying')));
  box.append(actions(button(startText('start.link.submit'), 'plain', 'link:submit', submit, submitting), ...open, ...copy, cancel));
  return box;
}

// Workspace scenes

function pathBox(path: string): HTMLElement {
  const box = node('div', `sb-path${path ? '' : ' is-empty'}`);
  box.dataset.role = 'folder-path';
  if (path && window.lair.remote.mode === 'remote') box.append(node('span', 'sb-path-host', targetComputer()));
  box.append(document.createTextNode(path));
  return box;
}

/** Trust scene for a selected terminal task row. Keep the selected row out of ui.path. */
function workStage(pick: { id: string; folder: string; name: string }): Stage {
  return { key: 'folder:work', nodes: [stepTitle(startText('start.board.stepFolder'), 2), pathBox(pick.folder),
    text(startText('start.board.trustMeaning')),
    actions(button(ui.busy === 'trust' ? startText('start.work.busy') : startText('start.work.trustGo', { name: pick.name }), 'primary', 'trust', () => { trustWork(); })),
    sideLinks(linkButton(startText('start.work.back'), 'work-back', () => { clearPick(); scheduleRender(); }))] };
}

function folderStage(snapshot: Snapshot): Stage {
  const { workspace, firstRun } = snapshot;
  const pick = pickedWork();
  if (pick && !workspace.path) return workStage(pick);
  const path = ui.path || workspace.pendingPath || workspace.path || workspace.suggestedPath;
  const title = stepTitle(startText('start.board.stepFolder'), 2);
  // Show a trusted path as saved only if it matches the folder pending restart.
  const pendingHere = workspace.restartRequired && firstRun.trustedRoot !== null && firstRun.trustedRoot === workspace.pendingPath && path === firstRun.trustedRoot;
  // Use the native OS folder picker. Cancellation changes nothing.
  const choose = (primary: boolean, label: string): HTMLButtonElement => {
    const shown = ui.busy === 'choose' ? startText('start.step2.choosing') : label;
    const click = () => {
      void run('choose', async () => {
        const chosen = await chooseFolder('workspace');
        if (chosen) { ui.path = chosen; save(); }
      });
    };
    return primary ? button(shown, 'primary', 'choose', click) : linkButton(shown, 'choose', click);
  };
  if (pendingHere) {
    return { key: 'folder:restart', lines: [folderLine(startText('start.board.trustedSaved', { name: baseName(path) }))], nodes: [title,
      text(startText('start.board.restartNote'), 'sb-text sb-warn lair-wrap'),
      actions(button(app.restarting ? startText('start.restarting') : startText('start.restart'), 'primary', 'restart', () => { void restartForWorkspace(); },
        Boolean(snapshot.storage.error || snapshot.storage.pendingResults)))] };
  }
  // Show current workspace issues only without a newly selected path. The trust button rechecks the selected path.
  if (workspace.problem && !ui.path) {
    return { key: 'folder:error', nodes: [title, pathBox(path), alert(startText('start.board.folderError')), actions(choose(true, startText('start.board.otherFolder')))] };
  }
  if (!path) {
    return { key: 'folder:empty', nodes: [title, actions(choose(true, startText('start.board.chooseFolder')))] };
  }
  // Changing a trusted folder allows keeping it or picking another.
  if (firstRun.trusted && path === firstRun.trustedRoot) {
    return { key: 'folder:edit', nodes: [title, pathBox(path), sideLinks(choose(false, startText('start.board.otherFolder')),
      linkButton(startText('start.board.keep'), 'keep-folder', () => { ui.editFolder = false; scheduleRender(); }))] };
  }
  return { key: 'folder:trust', nodes: [title, pathBox(path),
    text(startText('start.board.trustMeaning')),
    actions(button(ui.busy === 'trust' ? startText('start.saving') : startText('start.board.trustFolder', { name: baseName(path) }), 'primary', 'trust', () => { trustPath(path); })),
    sideLinks(choose(false, startText('start.board.otherFolder')))] };
}

/** Require one explicit trust click. Never trust automatically. Check readiness on success before finishing. */
function trustPath(path: string): void {
  void (async () => {
    const done = await run('trust', async () => {
      await window.lair.request({ kind: 'first-run', action: 'trust', path });
      ui.path = ''; ui.editFolder = false; save();
    });
    if (done) await settle();
  })();
}

/** Resume the selected terminal task. Backend trusts the folder and starts transfer. On rejection retain selection and show ui.error. */
function trustWork(): void {
  void (async () => {
    const done = await run('trust', async () => {
      await startPickedWork();
      ui.path = ''; ui.editFolder = false; save();
    });
    if (done) await settle();
  })();
}

// Completion and dismissal

function closeBoardAndFocus(): void {
  hooks?.close();
  handOffWork();
  forgetBoard();
  requestAnimationFrame(() => requestAnimationFrame(() => focusComposer()));
}

/**
 * When account and folder steps are complete and readiness passes, close resumed deferred setup without a request.
 * For unfinished setup show the final optional page without sending completion. Its start button invokes finishNow.
 */
async function settle(): Promise<void> {
  const snapshot = app.snapshot;
  if (!snapshot || !snapshot.firstRun.ready || !accountFolded(snapshot) || !folderDone(snapshot)) return;
  if (snapshot.firstRun.finished && snapshot.firstRun.later) closeBoardAndFocus();
}

/** If checked, record consent and turn on delegation before completion. On rejection keep the reason visible and leave setup unfinished. */
async function finishNow(): Promise<void> {
  if (remoteViewOnly()) return;
  // Check before sending since early board closure clears the run between completion requests.
  const imported = workWillOpen();
  const done = await run('finish', async () => {
    // Send only under the same conditions that show the checkbox to avoid recording hidden selections.
    if (ui.consent && app.snapshot && approvalUnchosen(app.snapshot)) await window.lair.request({ kind: 'set-approval-consent' });
    // Command delegation keeps its own consent, so it is not accepted here.
    if (ui.delegate && app.snapshot && offersDelegation(app.snapshot)) await window.lair.request({ kind: 'set-delegation', enabled: true });
    await window.lair.request({ kind: 'first-run', action: 'finish' });
  });
  if (!done) return;
  // Prefill the first new chat with the trusted folder only on completion here via Start. Exclude reopened boards, deferral and skipping.
  // Skip prefilling when an imported chat opens in this pane as the first chat.
  if (!imported) prefillFirstChatFolder();
  closeBoardAndFocus();
}

/**
 * Defer via footer link or Esc. Record unfinished setup as later without confirmation and close. Keep open with a one-line error on failure.
 * Close previously completed reopened boards without recording.
 */
export async function boardLater(): Promise<void> {
  const snapshot = app.snapshot;
  if (!snapshot) return;
  if (snapshot.firstRun.finished) { closeBoardAndFocus(); return; }
  if (remoteViewOnly() || termsPending(snapshot)) return;
  const done = await run('later', () => window.lair.request({ kind: 'first-run', action: 'skip', later: true }));
  if (done) closeBoardAndFocus();
}

/** Add selected folders as projects before completion. Any failure prevents completion and shows an error. Remove successful rows. */
async function addSuggestedThenFinish(): Promise<void> {
  if (remoteViewOnly()) return;
  const added = await run('finish', async () => {
    if (!(await addPickedProjects())) {
      // Expand collapsed lists to expose per-row failure reasons.
      ui.suggestOpen = true; save();
      throw new Error(startText('start.suggest.fail'));
    }
  });
  if (added) await finishNow();
}

/** Save one optional customization. Keep errors below the row and preserve inputs. Refresh state afterward. */
function optSave(row: OptRow, work: () => Promise<unknown>, refresh = true): void {
  if (blocked()) return;
  holdFocus();
  ui.optBusy = row; ui.optError = ''; ui.optErrorRow = ''; scheduleRender();
  void (async () => {
    try { await work(); }
    catch (reason) { ui.optError = startText('start.board.optSaveFail', { reason: messageOf(reason) }); ui.optErrorRow = row; }
    finally {
      if (refresh) await refreshAllAndWait().catch(() => undefined);
      ui.optBusy = ''; scheduleRender();
    }
  })();
}

function optionalHost(snapshot: Snapshot): OptHost {
  if (!ui.themeAsked) {
    ui.themeAsked = true;
    void window.lair.theme.get().then(state => { ui.theme = state.preference; scheduleRender(); }, () => undefined);
  }
  return {
    row: ui.row, busy: ui.optBusy, error: ui.optError, errorRow: ui.optErrorRow, pickEngine: ui.pickEngine, theme: ui.theme, linkError: ui.linkError,
    limited: remoteViewOnly(),
    blocked,
    toggle: row => { ui.row = ui.row === row ? '' : row; if (ui.row === 'display') ui.themeAsked = false; ui.pickEngine = ''; ui.optError = ''; ui.optErrorRow = ''; save(); scheduleRender(); },
    pick: engine => { ui.pickEngine = engine; scheduleRender(); },
    save: optSave,
    linkButton,
    readyEngines: () => orderedEngines(snapshot).filter(id => candidateOf(snapshot, id) !== null),
    // Use saved defaults via targetOf to include engines ready through additional accounts and use those accounts' reported models.
    target: (id): { ready: boolean; models: EngineModel[] } => {
      const target = targetOf(snapshot, id);
      const accountModels = target.account?.models;
      return { ready: Boolean(target.info.available) && loggedIn(target.info.state) && !target.removed, models: accountModels?.length ? accountModels : snapshot.engines[id]?.models ?? [] };
    },
    engineRows: () => [...orderOn(snapshot).map(id => {
      const engine = snapshot.engines[id];
      const candidate = candidateOf(snapshot, id);
      // Show only status for signed-in engines without changing defaults here. Reuse connection and login rows for others.
      if (engine && candidate && !(engine.accounts ?? []).some(item => item.login)) {
        return candidateRow(snapshot, candidate, { name: ENGINE_LABELS[id], badge: ['connected', startText('start.accounts.loggedIn')] });
      }
      return connectRow(snapshot, id, true);
    }).filter((item): item is HTMLElement => item !== null),
    // Append status-only rows for remaining ready engines in the collapsed value such as OpenCode.
    ...orderedEngines(snapshot).filter(id => !ORDER.includes(id)).flatMap(id => {
      const candidate = candidateOf(snapshot, id);
      return candidate ? [candidateRow(snapshot, candidate, { name: ENGINE_LABELS[id], badge: ['connected', startText('start.accounts.loggedIn')] })] : [];
    })],
    openDelegationSettings,
    openApprovalSettings,
    setLanguage: async (value: UiLanguageSetting) => {
      optSave('display', async () => {
        const outcome = await commitUiLanguage(value, { skipSame: true });
        if (outcome.kind === 'failed') throw new Error(outcome.reason ?? '');
      }, false);
    },
    setTheme: async (value: UiThemePreference) => {
      optSave('display', async () => { ui.theme = (await window.lair.theme.set(value)).preference; }, false);
    },
  };
}

/** One checkbox with its sentence beside it and the remaining lines in a small list below. */
function agreementBox(role: 'consent' | 'delegate', checked: boolean, change: (value: boolean) => void, sentence: string, lines: string[]): HTMLElement {
  const box = node('div', 'sb-checks sb-consent');
  const label = node('label', 'sb-check');
  const check = node('input');
  check.type = 'checkbox'; check.dataset.role = role; check.checked = checked; check.disabled = blocked();
  check.addEventListener('change', () => { change(check.checked); });
  const agreement = node('span', 'lair-wrap', sentence);
  agreement.id = `sb-${role}-label`;
  const details = node('ul', 'sb-consent-details');
  details.id = `sb-${role}-details`;
  details.append(...lines.map(line => node('li', '', line)));
  check.setAttribute('aria-labelledby', agreement.id);
  check.setAttribute('aria-describedby', details.id);
  label.append(check, agreement);
  box.append(label, details);
  return box;
}

/** Full access consent starts checked. If cleared, ask separately on first send. Preserve wording. */
const consentBox = (): HTMLElement => agreementBox('consent', ui.consent, value => { ui.consent = value; }, startText('start.board.consent'),
  [startText('start.board.consent.verification'), startText('start.board.consent.responsibility'), startText('start.board.consent.settings')]);

/** Delegation is offered only while it is off and role defaults exist. Reopened boards use settings. */
const offersDelegation = (snapshot: Snapshot): boolean => !snapshot.delegation?.enabled && Boolean(snapshot.delegation?.policy);

/** Delegation starts unchecked and names the same recipients and usage as the settings dialog. */
const delegationBox = (): HTMLElement => agreementBox('delegate', ui.delegate, value => { ui.delegate = value; }, startText('start.board.delegate'),
  [shellText('shell.delegationDialog.sentBody', { companies: delegationCompanies() }), shellText('shell.delegationDialog.usageBody'), startText('start.board.delegate.settings')]);

const openExternal = (url: string) => void window.lair.terminal.openLink(url).catch((reason: unknown) => toast(commonText('common.toast.openLinkFailed', { reason: messageOf(reason) }), 4000));

/** Unchecked terms agreement above Start. The term inside the sentence opens the published page without toggling the box. */
function termsBox(start: HTMLButtonElement): HTMLElement {
  const box = node('div', 'sb-checks sb-consent sb-terms');
  const label = node('label', 'sb-check');
  const check = node('input');
  check.type = 'checkbox'; check.dataset.role = 'terms'; check.checked = ui.terms; check.disabled = blocked();
  check.addEventListener('change', () => { ui.terms = check.checked; start.disabled = !ui.terms || blocked(); });
  const sentence = startText('start.board.termsAgree');
  const term = startText('start.board.heroTerms');
  const at = sentence.indexOf(term);
  const agreement = node('span', 'lair-wrap');
  agreement.append(sentence.slice(0, at), linkButton(term, 'terms-link', () => openExternal(TERMS_URL)), sentence.slice(at + term.length));
  label.append(check, agreement);
  box.append(label);
  return box;
}

function welcome(title: HTMLElement, pending: boolean): HTMLElement {
  const hero = node('section', 'sb-hero');
  const logo = document.querySelector('.start-pending .start-logo')?.cloneNode(true);
  if (logo instanceof Element) {
    logo.classList.add('sb-hero-logo');
    hero.append(logo);
  }
  const start = button(startText('start.board.title'), 'primary', 'hero-start', () => {
    if (!pending) { ui.heroStarted = true; scheduleRender(); return; }
    void run('terms', async () => {
      await window.lair.request({ kind: 'first-run', action: 'terms' });
      ui.heroStarted = true;
    });
  }, pending && !ui.terms);
  const foot = text(startText('start.board.heroLicense'), 'sb-foot');
  foot.append(' · ', linkButton(startText('start.board.heroTerms'), 'hero-terms', () => openExternal(TERMS_URL)),
    ' · ', linkButton(startText('start.board.heroPrivacy'), 'hero-privacy', () => openExternal(PRIVACY_URL)));
  hero.append(title, ...(pending ? [termsBox(start)] : []), actions(start), ...(ui.error ? [alert(ui.error)] : []), foot);
  return hero;
}

/** Sign-in and usage terms stay behind one link next to Later. */
function connectionNotice(): { toggle: HTMLButtonElement; body: HTMLElement | null } {
  const toggle = linkButton(startText(ui.noticeOpen ? 'start.board.noticeLess' : 'start.board.noticeMore'), 'notice-more', () => {
    ui.noticeOpen = !ui.noticeOpen;
    scheduleRender();
  });
  toggle.setAttribute('aria-expanded', String(ui.noticeOpen));
  toggle.setAttribute('aria-controls', 'sb-note-body');
  if (!ui.noticeOpen) return { toggle, body: null };
  const body = node('div', 'sb-note-body');
  body.id = 'sb-note-body';
  for (const key of ['start.board.toolsNotice', 'start.board.loginNotice', 'start.board.usageNotice', 'start.board.limitsNotice'] as const) {
    body.append(text(startText(key), 'lair-wrap'));
  }
  return { toggle, body };
}

/**
 * Optional page for final unfinished or reopened scenes. Use one primary button to start and finish setup or close a reopened board.
 * Place the primary button with consent above it immediately after completed rows. Put optional items below.
 */
function optionalStage(snapshot: Snapshot, reopen: boolean): Stage {
  // Show suggestions only during first completion and only with rows to display.
  const suggested = reopen ? null : suggestSection(blocked(),
    // Rebuilt open details also emit toggle, so save only changed values.
    { open: ui.suggestOpen, toggled: open => { if (ui.suggestOpen !== open) { ui.suggestOpen = open; save(); } } });
  const suggest = suggested?.box ?? null;
  const picked = suggested?.picked ?? 0;
  const label = ui.busy === 'finish' ? startText('start.step3.finishing') : picked ? startText('start.suggest.addStart', { n: String(picked) }) : startText('start.board.optStart');
  const primary = reopen
    ? button(startText('start.board.close'), 'primary', 'close', () => { closeBoardAndFocus(); })
    : button(label, 'primary', 'finish', () => { void (picked ? addSuggestedThenFinish() : finishNow()); });
  const list = node('div', 'sb-opts');
  list.append(...optionalLines(snapshot, optionalHost(snapshot)));
  const buttons = picked ? actions(primary, linkButton(startText('start.suggest.skip'), 'finish-skip', () => { void finishNow(); })) : actions(primary);
  // Keep save and completion errors directly below the primary button to avoid pushing them below the list.
  const consent = !reopen && approvalUnchosen(snapshot) ? [consentBox()] : [];
  if (!reopen && offersDelegation(snapshot)) consent.push(delegationBox());
  const failed = ui.error ? [alert(ui.error)] : [];
  return { key: reopen ? 'reopen' : 'optional', nodes: [...consent, buttons, ...failed, stepTitle(startText('start.board.optTitle')), ...(suggest ? [suggest] : []), list] };
}

/** Final scene offers recheck until ready, then the optional page. */
function doneStage(snapshot: Snapshot): Stage {
  if (!snapshot.firstRun.ready && !snapshot.firstRun.finished) {
    return { key: 'done:blocked', nodes: [text(startText('start.board.notReady')), actions(button(ui.busy === 'check' ? startText('start.step1.checking') : startText('start.step1.recheck'), 'primary', 'recheck', () => { void recheck(); }, ui.busy === 'check'))] };
  }
  return optionalStage(snapshot, snapshot.firstRun.finished);
}

/**
 * Rebuild only changed board content and restore control focus. On scene changes focus the noninteractive step title.
 * Remote windows show connected computer readiness. start-view skips opening the board for view-only remote windows.
 */
export function renderBoard(root: HTMLElement, next: BoardHooks): void {
  hooks = next;
  const snapshot = app.snapshot;
  if (!snapshot) return;
  if (ui.resumeWork) { const memo = ui.resumeWork; ui.resumeWork = null; resumeWorkRun(memo); }
  // Finish account selection even when the tracked account is confirmed as default in settings.
  const linked = followedLink();
  if (linked && accountLoggedIn(linked) && isDefaultCandidate(snapshot, { engine: linked.engine, account: linked })) finishAccountChoice();
  // Close unfinished boards completed by another window without switching to reopen. Boards already complete on opening lack this flag.
  if (ui.openedUnfinished && snapshot.firstRun.finished) { closeBoardAndFocus(); return; }
  // Close deferred boards resumed before readiness once ready without the optional page. Boards reopened ready from settings lack this flag.
  if (ui.resuming && snapshot.firstRun.ready && accountFolded(snapshot) && folderDone(snapshot)) { closeBoardAndFocus(); return; }
  // Set both flags only on first render after opening with empty sceneKey. Never reset on transient readiness loss during rechecks.
  if (!ui.sceneKey) {
    if (!snapshot.firstRun.finished) ui.openedUnfinished = true;
    else if (snapshot.firstRun.later && !snapshot.firstRun.ready) ui.resuming = true;
  }
  const remote = window.lair.remote.mode === 'remote';
  wireConnectedName();
  const wanted = accountView(snapshot).kind === 'folded'
    && !folderDone(snapshot)
    && !snapshot.workspace.path
    && !snapshot.workspace.pendingPath
    && !snapshot.workspace.restartRequired
    && !ui.editFolder
    && inputOpen()
    && !remoteViewOnly()
    && hostSupports(GUEST_FEATURE_MIGRATE_SCAN);
  // Finalize discovered folder suggestions only when stopping because folder setup completed. Exclude interruptions such as returning to account setup.
  syncWorkScan(wanted, folderDone(snapshot) || Boolean(snapshot.workspace.path));
  const key = JSON.stringify([remote, inputOpen(), hostName(), snapshot.engines, snapshot.newChatDefault, snapshot.approvalConsented, ui.heroStarted, ui.noticeOpen, snapshot.engineLogins ?? null, hostSupports(GUEST_FEATURE_ACCOUNTS_V2),
    snapshot.firstRun, snapshot.workspace, snapshot.storage, ui.scene, ui.path, ui.editFolder, ui.busy, ui.error, ui.link, ui.linkBusy, ui.linkError, ui.foldCli,
    ui.row, ui.optBusy, ui.optError, ui.optErrorRow, ui.pickEngine, ui.theme, ui.optLink, snapshot.delegation?.enabled ?? null, Boolean(snapshot.delegation?.policy), uiLanguageSettingNow(), false,
    app.backendUnavailable, app.restarting, next.busy(), engineLoginBusy(), ENGINE_IDS.map(id => engineInstallStartKey(id)),
    workKey(), suggestKey()]);
  if (key === ui.renderedKey && root.childElementCount) return;
  ui.renderedKey = key;
  if (!root.dataset.sbTouchWired) {
    root.dataset.sbTouchWired = '1';
    for (const type of ['click', 'keydown'] as const) root.addEventListener(type, () => { touched = true; }, { capture: true });
  }
  boardRoot = root;
  const inside = root.contains(document.activeElement);
  const focused = inside ? (document.activeElement as HTMLElement | null)?.dataset?.role : ui.holdRole || undefined;
  const focusInside = inside || Boolean(ui.holdRole);
  const board = node('div', 'sb-board');
  const view = accountView(snapshot);
  const connecting = view.kind === 'connect' || view.kind === 'detected';
  // Until the terms are agreed to, the first screen stays up even for a setup that already passed the account step.
  const pending = termsPending(snapshot);
  const hero = pending || (connecting && !remote && !snapshot.firstRun.finished && !ui.heroStarted);
  const title = node('h1', 'sb-title', startText(hero ? 'start.board.heroTitle' : 'start.board.title'));
  title.id = 'sb-title';
  title.tabIndex = -1;
  title.dataset.role = 'title';
  function mount(scene: string): void {
    const changed = scene !== ui.sceneKey;
    if (changed) board.classList.add('sb-enter');
    ui.sceneKey = scene;
    root.replaceChildren(board);
    closeWorkMenu();
    closeSuggestMenu();
    if (focusInside) {
      // Restore focus to the clicked control in the same scene. On scene change or missing control focus the step title or fall back to board title.
      const same = !changed && focused ? board.querySelector<HTMLElement>(`[data-role="${CSS.escape(focused)}"]`) : null;
      // Focus the board title on optional pages because the step title follows the primary button and Tab would skip Start.
      const optional = scene === 'optional' || scene === 'reopen';
      const heading = optional ? null : board.querySelector<HTMLElement>('.sb-step-title');
      (same ?? heading ?? title).focus({ preventScroll: true });
    }
    // Keep the pending focus role during the request and release on completion render.
    if (!ui.busy && !ui.linkBusy && !ui.optBusy) ui.holdRole = '';
  }
  if (hero) {
    board.append(welcome(title, pending));
    mount('hero');
    return;
  }
  if (remote && !inputOpen()) {
    board.append(title, alert(inputBlockReason()));
    mount('remote:blocked');
    return;
  }
  // Signing in with the only login is the choice: skip the account confirmation.
  if (!ui.autoTried && !boardExplicit(snapshot) && !snapshot.firstRun.finished && !snapshot.firstRun.accountBlock && !blocked() && !remoteViewOnly()
    && (view.kind === 'detected' || (view.kind === 'focus' && accountLoggedIn(view.account)))) {
    const only = soleLogin(snapshot);
    if (only) { ui.autoTried = true; void confirmDefault(snapshot, only.engine, only.account?.id ?? null); }
  }
  const lines: HTMLElement[] = [];
  let stage: Stage;
  if (view.kind !== 'folded') stage = accountStage(snapshot, view);
  else {
    lines.push(accountLine(snapshot));
    if (!folderDone(snapshot)) {
      stage = folderStage(snapshot);
      lines.push(...(stage.lines ?? []));
      if (stage.key !== 'folder:work') {
        const workList = workSection(blocked());
        if (workList) stage.nodes.splice(1, 0, workList);
      }
    } else {
      const shownPath = snapshot.workspace.path ?? '';
      lines.push(folderLine(remote ? startText('start.board.defaultLine', { name: targetComputer(), source: shownPath }) : shownPath));
      const doneLine = workLine();
      if (doneLine) lines.push(doneLine);
      stage = doneStage(snapshot);
    }
  }
  const optional = stage.key === 'optional' || stage.key === 'reopen';
  // A step title is the only visible heading of a required step.
  if (!optional && stage.nodes.some(item => item.classList.contains('sb-step-title'))) title.classList.add('sb-title-hidden');
  board.append(title);
  if (remote) board.append(text(hostName() ? startText('start.board.hostLine', { host: hostName() }) : startText('start.board.hostLineAnon'), 'sb-host lair-wrap'));
  if (lines.length) {
    const list = node('div', 'sb-done-list');
    list.append(...lines);
    board.append(list);
  }
  if (app.backendUnavailable) board.append(alert(startText('start.setup.disconnected')));
  if (stage.nodes.length) {
    const section = node('section', 'sb-step');
    section.append(...stage.nodes);
    board.append(section);
  }
  // Optional page errors already appear within the scene below the primary button.
  if (ui.error && !optional) board.append(alert(ui.error));
  // Optional and reopen scenes have a primary button and omit the footer link. Esc still invokes boardLater.
  if (!optional) {
    const links = node('div', 'sb-links');
    // Use close for completed records that were not deferred or are already ready.
    const laterLabel = snapshot.firstRun.finished && (!snapshot.firstRun.later || snapshot.firstRun.ready) ? startText('start.board.close') : startText('start.board.later');
    links.append(linkButton(laterLabel, 'later', () => { void boardLater(); }));
    const notice = !remote && connecting ? connectionNotice() : null;
    if (notice) links.append(notice.toggle);
    board.append(links);
    if (notice?.body) board.append(notice.body);
  }
  if (connecting) {
    board.classList.add('sb-connecting');
    board.querySelectorAll<HTMLElement>('.sb-rowwrap').forEach((row, index) => {
      row.style.setProperty('--sb-row-delay', `${index * 180}ms`);
    });
  }
  mount(stage.key);
}
