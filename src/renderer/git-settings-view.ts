// Git settings page.
// Read once on entry and on Check Now only, without polling, watchers or timers. Cache in memory and redraw only changed sections.
import type { GitSettings, GitSettingsAuthor, GitSettingsCheck, GitSettingsHost, Project } from '../shared/contracts.js';
import { t as gitText } from '../shared/i18n/git-settings.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as modelsText } from '../shared/i18n/models.js';
import { closeContextMenuIn, registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { createBusy } from './busy.js';
import { icon } from './icon-render.js';
import { confirmDialog, toast } from './modals.js';
import { afterLeavingSettings, connectedComputerName, onSettingsClose, onSettingsEscape, onSettingsShown, registerSettingsDraft, revealSetting, settingsPageNow, settingsPageVisible } from './settings-view.js';
import { app, approvalUnchosen, focusedPane, openShellTerminal, paneFolder, paneSession } from './state.js';
import { deepestProject, homeProject } from './project-paths.js';
import { messageOf, node } from './util.js';
import { MAX_LEAVES } from '../logic/pane-layout-tree.js';
import { forgetGithubStatus } from './changes.js';
import { inputBlockReason, inputOpen, remoteGuestWindow } from './view-only.js';
import { hostSupports } from './host-features.js';
import { GUEST_FEATURE_GIT_SETTINGS_ACTIONS } from '../remote/shared.js';

const GH_INSTALL_URL = 'https://cli.github.com';
const GIT_INSTALL_URL = 'https://git-scm.com';
const SSH_GUIDE_GITLAB = 'https://docs.gitlab.com/user/ssh/';
const SSH_GUIDE_AZURE = 'https://learn.microsoft.com/en-us/azure/devops/repos/git/use-ssh-keys-to-authenticate';
// Only OS-specific Bitbucket docs were available. Keep GitHub's key and agent guides since ssh-keygen and ssh-add work across services.
const SSH_GUIDE_GITHUB = 'https://docs.github.com/en/authentication/connecting-to-github-with-ssh/generating-a-new-ssh-key-and-adding-it-to-the-ssh-agent';

type Area = 'comm' | 'cred' | 'author' | 'services' | 'ai';
/** Author edit input. kind selects global name, global email or both repository fields. */
interface AuthorEdit { kind: 'name' | 'email' | 'local'; name: string; email: string; initName: string; initEmail: string; saving: boolean; error: string }

let data: GitSettings | null = null;
/** Computer that supplied data. Discard cached values on computer changes. */
let dataHost = '';
/** Read local (Git, transport, author) and services (remotes, gh) concurrently. Render each section on arrival. */
let readingLocal = false;
let readingServices = false;
/** True during automatic localOnly reads. If a generation change invalidates the response, the next read resets this. */
let autoReading = false;
/** Per-section read generations. Discard earlier responses after new reads or account changes advance the generation. */
let localGen = 0;
let servicesGen = 0;
let readError = '';
/** Hosts showing a command box because a terminal pane cannot open. */
const noTerminal = new Set<string>();
let edit: AuthorEdit | null = null;
let shown = false;
/** Map hosts to active gh operations. */
const busy = new Map<string, { op: 'switch' | 'logout'; user: string }>();
const hostError = new Map<string, string>();
/** Cache connection checks per host in memory only. Clear on computer changes. */
const checks = new Map<string, GitSettingsCheck>();
const checking = new Set<string>();
/** Hosts linking Git via GitHub login or undoing that link. */
const linking = new Set<string>();
/** Installer tracks active tools and commands shown when terminals cannot open, keyed by git or gh:<host>. */
const installing = new Set<string>();
const installBox = new Map<string, string>();
/** Track SSH public key copies. Find redrawn buttons by data attributes and ignore duplicate clicks while busy. */
const sshKeyBusy = createBusy(() => (root ?? document).querySelector<HTMLElement>('[data-git-ssh-copy]'));
/** Track author removal. Look up replacement fields after redraw and guard entry since dimming allows clicks. */
const clearBusy = createBusy(() => areas.author?.querySelector<HTMLElement>('[data-git-author="local"]'), { look: 'dim' });
/** Last rendered input summary per section. Skip identical renders. */
const drawn: Record<Exclude<Area, 'cred'>, string> = { comm: '', author: '', services: '', ai: '' };

const areas = {} as Record<Area, HTMLElement>;
let headTitle: HTMLElement | null = null;
let headDesc: HTMLElement | null = null;
let headWhen: HTMLElement | null = null;
let headCheck: HTMLButtonElement | null = null;
let readErrorLine: HTMLElement | null = null;
let advSummary: HTMLElement | null = null;
let advHint: HTMLElement | null = null;
let root: HTMLElement | null = null;

// ---- Helpers ----

const blockedReason = (): string => inputOpen() ? '' : inputBlockReason() || gitText('gitSettings.blocked');
const hostKey = (): string => `${window.lair.remote.mode}:${connectedComputerName()}`;
const isGit = (): boolean => settingsPageNow() === 'git';
const isReading = (): boolean => readingLocal || readingServices;
/** Hide newer controls for connection checks, public keys and post-install checks on older remote hosts. Always false locally. */
const lacksActions = (): boolean => remoteGuestWindow() && !hostSupports(GUEST_FEATURE_GIT_SETTINGS_ACTIONS);

function openLink(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  void window.lair.terminal.openLink(url).catch((reason: unknown) => toast(commonText('common.toast.openLinkFailed', { reason: messageOf(reason) }), 4000));
}

function copy(text: string): void {
  void window.lair.copyText(text).then(() => toast(commonText('common.copied'), 2000), () => toast(commonText('common.copyFailed'), 3500));
}

interface ButtonOptions { small?: boolean; primary?: boolean; danger?: boolean; icon?: string; /** Reason to disable and ignore clicks when present. */ off?: string; run: () => void }
function button(label: string, options: ButtonOptions): HTMLButtonElement {
  const item = node('button', `btn sv2-btn${options.small ? ' is-small' : ''}${options.primary ? ' is-primary' : ''}${options.danger ? ' is-danger' : ''}`, label);
  item.type = 'button';
  if (options.icon) item.insertAdjacentHTML('afterbegin', icon(options.icon, 14));
  if (options.off) { item.setAttribute('aria-disabled', 'true'); item.title = options.off; }
  item.addEventListener('click', () => { if (!options.off) options.run(); });
  return item;
}

const status = (text: string, kind: '' | 'neutral' | 'warn' = ''): HTMLElement => node('span', `sv2-status${kind ? ` is-${kind}` : ''}`, text);
const chip = (text: string, warn = false): HTMLElement => node('span', `cv-chip${warn ? ' is-warn' : ''}`, text);
const code = (text: string): HTMLElement => node('code', '', text);
function warnLine(text: string): HTMLElement {
  const line = node('p', 'sv2-warn cv-warn-line', text);
  line.setAttribute('role', 'alert');
  return line;
}

function row(name: string, chips: HTMLElement[], desc: Array<string | Node>, side: HTMLElement[], cls = ''): HTMLElement {
  const item = node('div', `sp-row${cls ? ` ${cls}` : ''}`);
  const label = node('div', 'sp-label');
  const title = node('span', 'cv-name', name);
  title.append(...chips);
  label.append(title);
  if (desc.length) { const text = node('span', 'cv-desc'); text.append(...desc); label.append(text); }
  item.append(label);
  if (side.length) { const box = node('div', 'cv-side'); box.append(...side); item.append(box); }
  return item;
}

function card(rows: HTMLElement[]): HTMLElement {
  const box = node('div', 'sp-card cv-card');
  box.append(...rows);
  return box;
}

function section(title: string, scope: string, rows: HTMLElement[]): HTMLElement {
  const box = node('section', 'cv-section');
  const head = node('div', 'cv-section-head');
  head.append(node('h3', '', title));
  if (scope) head.append(node('span', 'cv-scope', scope));
  box.append(head, card(rows));
  return box;
}

/** Close any context menu opened here before redrawing the list removes its target. */
function dropMenu(area: HTMLElement): void {
  closeContextMenuIn(area);
}

// ---- Header ----

function checkedText(): string {
  if (isReading()) return gitText('gitSettings.reading');
  if (!data) return gitText('gitSettings.notChecked');
  const at = new Date(data.checkedAt);
  const now = new Date();
  const locale = document.documentElement.lang || undefined;
  const time = at.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  if (at.toDateString() === now.toDateString()) return gitText('gitSettings.checkedToday', { time });
  return gitText('gitSettings.checkedOn', { date: at.toLocaleDateString(locale, { month: 'numeric', day: 'numeric' }), time });
}

function drawHead(): void {
  if (headTitle) headTitle.textContent = gitText('gitSettings.title');
  if (headDesc) headDesc.textContent = gitText('gitSettings.desc');
  if (headWhen) headWhen.textContent = checkedText();
  if (advSummary) advSummary.textContent = gitText('gitSettings.advanced');
  if (advHint) advHint.textContent = gitText('gitSettings.advanced.hint');
  if (headCheck) {
    headCheck.replaceChildren();
    headCheck.insertAdjacentHTML('afterbegin', icon('arrows-clockwise', 14));
    headCheck.append(document.createTextNode(gitText('gitSettings.check')));
    if (isReading()) headCheck.setAttribute('aria-disabled', 'true'); else headCheck.removeAttribute('aria-disabled');
  }
  if (readErrorLine) {
    readErrorLine.hidden = !readError;
    readErrorLine.textContent = readError;
  }
}

// ---- Git transport ----

function helperText(helper: NonNullable<GitSettings['https']>['helper']): string {
  switch (helper) {
    case 'osxkeychain': return gitText('gitSettings.https.osxkeychain');
    case 'manager': return gitText('gitSettings.https.manager');
    case 'libsecret': return gitText('gitSettings.https.libsecret');
    case 'wincred': return gitText('gitSettings.https.wincred');
    case 'store': return gitText('gitSettings.https.store');
    case 'cache': return gitText('gitSettings.https.cache');
    case 'none': return gitText('gitSettings.https.none');
    default: return gitText('gitSettings.https.other');
  }
}

type CommData = GitSettings & Required<Pick<GitSettings, 'git' | 'https' | 'ssh'>>;
type AuthorData = GitSettings & Required<Pick<GitSettings, 'author'>>;

function commSection(d: CommData): HTMLElement {
  const rows: HTMLElement[] = [];
  if (d.git.found) {
    const desc: Array<string | Node> = [gitText('gitSettings.git.desc')];
    if (d.git.path) desc.push(' ', gitText('gitSettings.git.path'), ' ', code(d.git.path));
    rows.push(row('Git', [], desc, [status(d.git.version ? gitText('gitSettings.git.found', { version: d.git.version }) : gitText('gitSettings.git.foundNoVersion'))]));
  } else {
    // On phones, web and connected computers, link only to official pages without running installers.
    const remote = remoteGuestWindow();
    const osLine = remote ? gitText('gitSettings.install.remote') : gitText(/Mac/i.test(navigator.platform) ?'gitSettings.install.osMac' : 'gitSettings.install.osTerminal');
    const side = [status(gitText('gitSettings.git.missingStatus'), 'warn')];
    if (remote) side.push(button(gitText('gitSettings.install.official'), { small: true, icon: 'arrow-square-out', run: () => openLink(GIT_INSTALL_URL) }));
    else side.push(button(installing.has('git') ? gitText('gitSettings.install.running') : gitText('gitSettings.install.button'), { small: true, primary: true,
      off: installing.has('git') ? gitText('gitSettings.svc.busyWhy') : blockedReason(), run: () => { void install('git', ''); } }));
    if (!lacksActions()) side.push(button(gitText('gitSettings.install.recheck'), { small: true, icon: 'arrows-clockwise', run: () => { read(true); } }));
    rows.push(row('Git', [], [gitText('gitSettings.git.missing'), ' ', osLine], side));
    const box = installBox.get('git');
    if (box) rows.push(commandRow(box, gitText('gitSettings.install.boxDesc')));
  }
  // Keep plaintext HTTPS credential warnings above the collapsed advanced section.
  if (d.git.found && (d.https.helper === 'store' || d.https.plaintext)) rows.push(warnLine(gitText('gitSettings.https.plainWarn')));
  return section(gitText('gitSettings.comm.title'), gitText('gitSettings.comm.scope'), rows);
}

/** Show HTTPS credentials and SSH status as cards under the shared advanced heading. */
function credSection(d: CommData): HTMLElement {
  const rows: HTMLElement[] = [];
  if (d.git.found) {
    const plain = d.https.helper === 'store' || d.https.plaintext;
    rows.push(row(gitText('gitSettings.https.title'), [], [gitText('gitSettings.https.desc')], [status(helperText(d.https.helper), plain || d.https.helper === 'none' ? 'warn' : '')]));
    if (!plain && d.https.helper === 'none') rows.push(warnLine(gitText('gitSettings.https.noneWarn')));
  } else {
    // Without Git, the credential helper is unknown. Suggest checking after installation and omit status and warnings.
    rows.push(row(gitText('gitSettings.https.title'), [], [gitText('gitSettings.conn.noGit')], []));
  }
  const ssh = d.ssh;
  const sshText = ssh.agent === 'keys' ? gitText('gitSettings.ssh.keys', { n: ssh.keys ?? 0 })
    : ssh.agent === 'empty' ? gitText('gitSettings.ssh.empty') : ssh.agent === 'none' ? gitText('gitSettings.ssh.none') : gitText('gitSettings.ssh.unknown');
  const sshOk = ssh.agent === 'keys';
  rows.push(row(gitText('gitSettings.ssh.title'), [], [gitText(sshOk ? 'gitSettings.ssh.descOk' : 'gitSettings.ssh.descNone')],
    [status(sshText, sshOk ? '' : ssh.agent === 'unknown' ? 'neutral' : 'warn')]));
  const box = node('section', 'cv-section');
  box.append(card(rows));
  return box;
}

// ---- Commit author ----

/** Registered project containing the current conversation's working folder. Omit the row if absent. */
function currentProject(): Project | undefined {
  const projects = app.snapshot?.projects ?? [];
  const pane = focusedPane();
  const session = pane.terminal ? null : paneSession(pane);
  const summary = session ? app.snapshot?.sessions.find(item => item.id === session.id) : undefined;
  const home = summary ? homeProject(summary, projects, app.snapshot?.worktrees) : undefined;
  if (home) return home;
  const folder = paneFolder(pane);
  return folder ? deepestProject(folder, projects) : undefined;
}

function projectName(author: GitSettingsAuthor): string {
  const folder = author.project?.folder ?? '';
  const known = app.snapshot?.projects.find(project => project.path === folder);
  return known?.name || folder.split(/[\\/]/).filter(Boolean).pop() || folder;
}

function startEdit(kind: AuthorEdit['kind']): void {
  const author = data?.author;
  if (!author || edit?.saving) return;
  const name = kind === 'local' ? author.project?.name ?? author.global.name ?? '' : author.global.name ?? '';
  const email = kind === 'local' ? author.project?.email ?? author.global.email ?? '' : author.global.email ?? '';
  edit = { kind, name, email, initName: name, initEmail: email, saving: false, error: '' };
  drawAuthor(true);
}

function cancelEdit(): void {
  if (!edit || edit.saving) return;
  edit = null;
  drawAuthor(true);
}

function editRow(label: string, chips: HTMLElement[]): HTMLElement {
  const current = edit!;
  const item = node('div', 'sp-row sp-stack');
  const text = node('div', 'sp-label');
  const title = node('span', 'cv-name', label);
  title.append(...chips);
  text.append(title);
  const line = node('div', 'lair-folder-row git-edit-line');
  const field = (key: 'name' | 'email', aria: string): HTMLInputElement => {
    const input = node('input', `lair-input${key === 'email' ? ' mono' : ''}`);
    input.type = 'text';
    input.value = current[key];
    input.maxLength = 200;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.readOnly = current.saving;
    input.dataset.gitEdit = key;
    input.setAttribute('aria-label', aria);
    input.addEventListener('input', () => { current[key] = input.value; });
    input.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); void saveAuthor(); }
    });
    return input;
  };
  if (current.kind !== 'email') line.append(field('name', gitText('gitSettings.author.nameLabel')));
  if (current.kind !== 'name') line.append(field('email', gitText('gitSettings.author.emailLabel')));
  const save = button(current.saving ? gitText('gitSettings.author.saving') : gitText('gitSettings.author.save'), { small: true, primary: true, off: current.saving ? gitText('gitSettings.author.saving') : blockedReason(), run: () => { void saveAuthor(); } });
  const cancel = button(commonText('common.cancel'), { small: true, off: current.saving ? gitText('gitSettings.author.saving') : '', run: cancelEdit });
  line.append(save, cancel);
  item.append(text, line);
  // Empty fields clear repository overrides. Storage settings apply across all worktrees of this repository.
  if (current.kind === 'local') text.append(node('span', 'cv-desc', `${gitText('gitSettings.author.blankUsesGlobal')} ${gitText('gitSettings.author.worktreeNote')}`));
  if (current.error) item.append(warnLine(current.error));
  return item;
}

function valueSide(field: 'name' | 'email' | 'local', value: string, mono: boolean, extra: HTMLElement[]): HTMLElement[] {
  const block = blockedReason();
  const text = value ? node('span', `cv-val${mono ? ' mono' : ''}`, value) : node('span', 'cv-val is-empty', gitText('gitSettings.author.empty'));
  return [text, button(gitText('gitSettings.author.edit'), { small: true, off: block, run: () => startEdit(field) }), ...extra];
}

function authorRow(field: 'name' | 'email', author: GitSettingsAuthor): HTMLElement {
  const label = gitText(field === 'name' ? 'gitSettings.author.name' : 'gitSettings.author.email');
  const value = author.global[field] ?? '';
  const item = edit?.kind === field ? editRow(label, [chip(gitText('gitSettings.author.global'))])
    : row(label, [chip(gitText('gitSettings.author.global'))], [], valueSide(field, value, field === 'email', []));
  item.dataset.gitAuthor = field;
  item.tabIndex = 0;
  return item;
}

function projectRow(author: GitSettingsAuthor): HTMLElement | null {
  const project = author.project;
  if (!project) return null;
  const title = gitText('gitSettings.author.project', { name: projectName(author) });
  const local = Boolean(project.localName || project.localEmail);
  let item: HTMLElement;
  if (edit?.kind === 'local') {
    item = editRow(title, local ? [chip(gitText('gitSettings.author.localChip'))] : []);
  } else if (local) {
    const what = project.localName && project.localEmail ? 'gitSettings.author.localBoth' : project.localName ? 'gitSettings.author.localName' : 'gitSettings.author.localEmail';
    const shownValue = [project.localName ? project.name : '', project.localEmail ? project.email : ''].filter(Boolean).join(' · ');
    const clear = button(gitText('gitSettings.author.clear'), { small: true, off: blockedReason(), run: () => { void clearLocal(); } });
    item = row(title, [chip(gitText('gitSettings.author.localChip'))], [`${gitText(what)} ${gitText('gitSettings.author.publicEmail')}`], valueSide('local', shownValue, true, [clear]));
  } else {
    const empty = !author.global.name && !author.global.email;
    item = row(title, [], [gitText(empty ? 'gitSettings.author.noLocalEmpty' : 'gitSettings.author.noLocal')],
      [button(gitText('gitSettings.author.addLocal'), { small: true, off: blockedReason(), run: () => startEdit('local') })]);
  }
  item.dataset.gitAuthor = 'local';
  item.tabIndex = 0;
  return item;
}

function authorSection(d: AuthorData): HTMLElement {
  // Without Git, author data is unavailable. Omit edit and delete buttons and the data-git-author context menu target.
  if (d.git && !d.git.found) {
    return section(gitText('gitSettings.author.title'), gitText('gitSettings.author.scope'), [row(gitText('gitSettings.author.noGit'), [], [], [])]);
  }
  const rows = [authorRow('name', d.author), authorRow('email', d.author)];
  // Use effective project values to predict commit failure. Complete repository overrides leave only other repositories at risk from missing globals.
  const globalFull = Boolean(d.author.global.name && d.author.global.email);
  const projectSide = d.author.project;
  if (projectSide) {
    if (!projectSide.name || !projectSide.email) rows.push(warnLine(gitText('gitSettings.author.emptyWarn')));
    else if (!globalFull) rows.push(warnLine(gitText('gitSettings.author.globalEmptyOthers')));
  } else if (!globalFull) rows.push(warnLine(gitText('gitSettings.author.emptyWarn')));
  const project = projectRow(d.author);
  if (project) rows.push(project);
  return section(gitText('gitSettings.author.title'), gitText('gitSettings.author.scope'), rows);
}

function setAuthor(next: GitSettingsAuthor, scope: 'global' | 'local'): void {
  if (!data) return;
  if (scope === 'local') { data = { ...data, author: next }; return; }
  // Changed globals take effect for fields without repository overrides. Existing overrides need no reread.
  const project = data.author?.project;
  data = { ...data, author: { global: next.global, ...(project ? { project: {
    ...project,
    ...(project.localName ? {} : next.global.name ? { name: next.global.name } : {}),
    ...(project.localEmail ? {} : next.global.email ? { email: next.global.email } : {}),
  } } : {}) } };
}

async function saveAuthor(): Promise<void> {
  const current = edit;
  if (!current || current.saving || blockedReason()) return;
  const name = current.name.trim();
  const email = current.email.trim();
  const picked = current.kind === 'name' ? [name] : current.kind === 'email' ? [email] : [name, email];
  const scope = current.kind === 'local' ? 'local' : 'global';
  const folder = data?.author?.project?.folder;
  // Empty repository fields revert to global values. Fields without overrides need no deletion.
  const project = data?.author?.project;
  const clearName = scope === 'local' && !name && Boolean(project?.localName);
  const clearEmail = scope === 'local' && !email && Boolean(project?.localEmail);
  if (!picked.some(Boolean) && !clearName && !clearEmail) {
    current.error = gitText(current.kind === 'local' ? 'gitSettings.author.needValue' : 'gitSettings.author.needThis');
    drawAuthor(true);
    return;
  }
  current.saving = true;
  current.error = '';
  drawAuthor(true);
  try {
    const place = scope === 'local' && folder ? { folder } : {};
    let saved: GitSettingsAuthor | undefined;
    // Inputs show effective values including globals. Send only changed fields or existing overrides to avoid creating overrides for untouched fields.
    const sendName = current.kind !== 'email' && Boolean(name) && (scope === 'global' || name !== project?.name || Boolean(project?.localName));
    const sendEmail = current.kind !== 'name' && Boolean(email) && (scope === 'global' || email !== project?.email || Boolean(project?.localEmail));
    if (sendName || sendEmail) {
      const result = await window.lair.changes({ kind: 'git-settings-author', scope, ...place,
        ...(sendName ? { name } : {}), ...(sendEmail ? { email } : {}) });
      saved = result.gitSettingsAuthor;
    }
    if (clearName || clearEmail) {
      // clear removes only supplied fields. An empty string marks a selected field.
      const result = await window.lair.changes({ kind: 'git-settings-author', scope: 'local', ...place, clear: true,
        ...(clearName ? { name: '' } : {}), ...(clearEmail ? { email: '' } : {}) });
      saved = result.gitSettingsAuthor ?? saved;
    }
    if (saved) setAuthor(saved, scope);
    edit = null;
  } catch (reason) {
    current.saving = false;
    current.error = gitText('gitSettings.author.saveFailed', { reason: messageOf(reason) });
  }
  if (isGit()) drawAuthor(true);
}

async function clearLocal(): Promise<void> {
  const folder = data?.author?.project?.folder;
  if (!folder || blockedReason() || edit?.saving || clearBusy.running) return;
  await clearBusy.run(async () => {
    try {
      const result = await window.lair.changes({ kind: 'git-settings-author', scope: 'local', folder, clear: true });
      if (result.gitSettingsAuthor) setAuthor(result.gitSettingsAuthor, 'local');
    } catch (reason) {
      toast(gitText('gitSettings.author.saveFailed', { reason: messageOf(reason) }), 6000);
    }
  });
  if (isGit()) drawAuthor(true);
}

// ---- Service connections ----

function serviceName(service: GitSettingsHost['service']): string {
  switch (service) {
    case 'github': return gitText('gitSettings.svc.github');
    case 'github-enterprise': return gitText('gitSettings.svc.githubEnterprise');
    case 'gitlab': return gitText('gitSettings.svc.gitlab');
    case 'bitbucket': return gitText('gitSettings.svc.bitbucket');
    case 'azure': return gitText('gitSettings.svc.azure');
    default: return gitText('gitSettings.svc.other');
  }
}

/** Prepare the same login command and terminal path as loginAction in changes.ts without executing. Skip unfamiliar hostname formats. */
const loginCommand = (host: string): string | null => /^[A-Za-z0-9.-]+$/.test(host) ? `gh auth login --hostname ${host}` : null;
const webUrl = (host: string): string => `https://${host === 'ssh.dev.azure.com' ? 'dev.azure.com' : host}`;

/** Match openShellTerminal in state.ts on missing working folders, narrow windows and pane limits. Reuse a new chat pane. */
function terminalOpenable(folder: string | undefined): boolean {

  const pane = focusedPane();
  if (!folder && !paneFolder(pane)) return false;
  if (pane.showingNew && !pane.terminal) return true;
  return Boolean(app.tree) && !app.display.narrow && app.panes.length < MAX_LEAVES;
}

/** Type the command without executing. Return false if opening fails so the caller shows a command box. */
function typeInTerminal(command: string): boolean {
  const folder = currentProject()?.path || app.snapshot?.workspace.path || undefined;
  if (!terminalOpenable(folder)) return false;
  // Leave settings first since they cover conversation panes. Type the command and let the user press Enter.
  afterLeavingSettings(() => { openShellTerminal(focusedPane(), { ...(folder ? { cwd: folder } : {}), command, typeOnly: true }); });
  return true;
}

function login(host: string): void {
  const command = loginCommand(host);
  if (!command) return;
  // If opening fails, keep settings open and show the command to run on that computer in place.
  if (!typeInTerminal(command)) { noTerminal.add(host); redrawHost(host); }
}

/** Redraw only this host and update the services input summary to prevent a full section redraw. */
function redrawHost(host: string): void {
  if (data) drawn.services = servicesKey(data);
  if (isGit()) drawHost(host);
}

function accountRow(h: GitSettingsHost, account: NonNullable<GitSettingsHost['gh']>['accounts'][number]): HTMLElement {
  const env = account.source === 'env';
  const work = busy.get(h.host);
  const block = blockedReason();
  const switchOff = block || (work ? gitText('gitSettings.svc.busyWhy') : env ? gitText('gitSettings.svc.envWhy') : account.active ? gitText('gitSettings.svc.activeWhy') : '');
  const logoutOff = block || (work ? gitText('gitSettings.svc.busyWhy') : env ? gitText('gitSettings.svc.envWhy') : '');
  const mine = work?.user === account.user;
  const plain = !env && account.plaintext === true;
  const chips = [...(account.active ? [status(gitText('gitSettings.svc.active'))] : []), chip(gitText(env ? 'gitSettings.svc.sourceEnv' : 'gitSettings.svc.sourceGh')),
    ...(plain ? [chip(gitText('gitSettings.svc.plaintextChip'), true)] : [])];
  const item = row(account.user, chips, env ? [gitText('gitSettings.svc.envDesc')] : plain ? [gitText('gitSettings.svc.plaintextWarn')] : [], [
    button(mine && work?.op === 'switch' ? gitText('gitSettings.svc.switching') : gitText('gitSettings.svc.switch'), { small: true, off: switchOff, run: () => { void ghOp('switch', h.host, account.user); } }),
    button(mine && work?.op === 'logout' ? gitText('gitSettings.svc.loggingOut') : gitText('gitSettings.svc.logout'), { small: true, danger: true, off: logoutOff, run: () => { void confirmLogout(h.host, account.user); } }),
  ], 'acct-row');
  item.dataset.gitAcct = '1';
  item.dataset.host = h.host;
  item.dataset.user = account.user;
  item.dataset.active = account.active ? '1' : '';
  item.dataset.env = env ? '1' : '';
  item.tabIndex = 0;
  return item;
}

function commandBox(host: string): HTMLElement | null {
  const command = loginCommand(host);
  return command ? commandRow(command, gitText(remoteGuestWindow() ? 'gitSettings.svc.commandDesc' : 'gitSettings.svc.commandDescLocal')) : null;
}

/** Read-only command field and copy button for running on that computer. */
function commandRow(command: string, desc: string): HTMLElement {
  const item = node('div', 'sp-row sp-stack acct-row');
  const label = node('div', 'sp-label');
  const title = node('span', 'cv-name', gitText('gitSettings.svc.commandTitle'));
  label.append(title, node('span', 'cv-desc', desc));
  const line = node('div', 'lair-folder-row');
  const input = node('input', 'lair-input mono');
  input.type = 'text';
  input.readOnly = true;
  input.value = command;
  input.setAttribute('aria-label', gitText('gitSettings.svc.commandTitle'));
  line.append(input, button(commonText('common.copy'), { icon: 'copy', run: () => copy(command) }));
  item.append(label, line);
  return item;
}

/** Disable the host row's connection check while checking or when Git is missing. */
function checkButton(h: GitSettingsHost): HTMLElement {
  const running = checking.has(h.host);
  return button(running ? gitText('gitSettings.conn.running') : gitText('gitSettings.conn.button'), { small: true, icon: 'arrows-clockwise',
    off: running ? gitText('gitSettings.conn.runningWhy') : checkOff(), run: () => { void runCheck(h.host); } });
}

/** Reason checking is unavailable, or an empty string. */
const checkOff = (): string => data?.git && !data.git.found ? gitText('gitSettings.conn.noGit') : blockedReason();

/** Host row with account, command and check results below. Redraw only this group after gh operations or checks. */
function hostBlock(h: GitSettingsHost, ghInfo: NonNullable<GitSettings['gh']>): HTMLElement {
  const block = hostBody(h, ghInfo);
  const github = h.service === 'github' || h.service === 'github-enterprise';
  const result = checking.has(h.host) ? null : checks.get(h.host) ?? null;
  const credential = h.credential;
  // A backup alone permits undo even if partial setup omitted the gh helper.
  const undo = github && credential?.backup === true && !remoteGuestWindow();
  const undoSide = (): HTMLElement[] => {
    const text = node('span', 'cv-scope', gitText(credential?.gh ? 'gitSettings.link.connected' : 'gitSettings.link.restorable'));
    const link = node('button', 'sv2-link', gitText('gitSettings.link.undo'));
    link.type = 'button';
    link.addEventListener('click', () => { void confirmUndoLink(h.host); });
    return [text, link];
  };
  if (checking.has(h.host)) {
    const wait = status(gitText('gitSettings.conn.running'), 'neutral');
    wait.insertAdjacentHTML('afterbegin', icon('arrows-clockwise', 14));
    wait.setAttribute('role', 'status');
    block.append(resultRow(wait, '', []));
  } else if (result) {
    block.append(resultRow(...resultParts(h, result, ghInfo, undo ? undoSide() : [])));
    if (result.result === 'auth' && result.transport === 'ssh' && !lacksActions()) for (const line of sshRows(h, ghInfo)) block.append(line);
    if ((result.result === 'hostkey' || result.result === 'hostkey-changed') && result.transport === 'ssh' && !lacksActions()) {
      for (const line of hostKeyRows(h, result)) block.append(line);
    }
  }
  // Offer a compact undo row for gh-linked hosts even before check results arrive.
  if (undo && !result && !checking.has(h.host)) {
    const [text, link] = undoSide();
    text!.textContent = (text!.textContent ?? '').replace(/ · $/, '');
    block.append(resultRow(text!, '', [link!]));
  }
  return block;
}

/** Result row with status, explanation and right-side details. No context menu. */
function resultRow(state: HTMLElement, text: string, side: HTMLElement[]): HTMLElement {
  const item = node('div', 'sp-row acct-row');
  item.dataset.result = '1';
  const label = node('div', 'sp-label');
  const name = node('span', 'cv-name');
  name.append(state);
  label.append(name);
  if (text) label.append(node('span', 'cv-scope', text));
  item.append(label);
  if (side.length) { const box = node('div', 'cv-side'); box.append(...side); item.append(box); }
  return item;
}

function resultParts(h: GitSettingsHost, c: GitSettingsCheck, ghInfo: NonNullable<GitSettings['gh']>, undo: HTMLElement[]): [HTMLElement, string, HTMLElement[]] {
  const ssh = c.transport === 'ssh';
  const side: HTMLElement[] = [...undo];
  switch (c.result) {
    case 'ok': {
      const time = new Date(c.checkedAt).toLocaleTimeString(document.documentElement.lang || undefined, { hour: '2-digit', minute: '2-digit' });
      return [status(gitText('gitSettings.conn.ok')), gitText('gitSettings.conn.okAt', { time, project: c.project }), side];
    }
    case 'auth': {
      // Offer repair only for missing HTTPS credentials on GitHub-compatible hosts with a gh account but no gh link. Hide on phones, web and connected computers.
      const github = h.service === 'github' || h.service === 'github-enterprise';
      if (!ssh && github && ghInfo.found && !ghInfo.old && (h.gh?.accounts.length ?? 0) > 0 && !h.credential?.gh && !remoteGuestWindow()) {
        const linkingNow = linking.has(h.host);
        side.push(button(linkingNow ? gitText('gitSettings.link.linking') : gitText('gitSettings.link.button'), { small: true,
          off: linkingNow ? gitText('gitSettings.svc.busyWhy') : blockedReason(), run: () => { void confirmLink(h.host); } }));
      }
      return [status(gitText(ssh ? 'gitSettings.conn.sshAuth' : 'gitSettings.conn.auth'), 'warn'),
        ssh ? gitText('gitSettings.conn.sshAuthText', { host: h.host }) : gitText('gitSettings.conn.authText'), side];
    }
    case 'hostkey': return [status(gitText('gitSettings.conn.hostkey'), 'warn'), gitText('gitSettings.conn.hostkeyText'), side];
    case 'hostkey-changed': return [status(gitText('gitSettings.conn.hostkeyChanged'), 'warn'), gitText('gitSettings.conn.hostkeyChangedText'), side];
    case 'network': return [status(gitText('gitSettings.conn.network'), 'warn'), gitText('gitSettings.conn.networkText'), side];
    case 'missing': return [status(gitText('gitSettings.conn.missing'), 'warn'), gitText('gitSettings.conn.missingText'), side];
    case 'timeout': return [status(gitText('gitSettings.conn.timeout'), 'warn'), gitText('gitSettings.conn.timeoutText'), side];
    default: return [status(gitText('gitSettings.conn.error'), 'warn'), '', side];
  }
}

/** Official SSH host fingerprint guides. Generate URLs only for these three services. */
function fingerprintUrl(h: GitSettingsHost): string | null {
  if (h.service === 'github') return 'https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints';
  if (h.service === 'gitlab') return 'https://docs.gitlab.com/user/gitlab_com/';
  if (h.service === 'bitbucket') return 'https://support.atlassian.com/bitbucket-cloud/docs/configure-ssh-and-two-step-verification/';
  return null;
}

/** First contact (hostkey) shows a terminal command and fingerprint guide. Changed keys (hostkey-changed) show only the guide. Never accept automatically. */
function hostKeyRows(h: GitSettingsHost, c: GitSettingsCheck): HTMLElement[] {
  const lines: HTMLElement[] = [];
  if (c.result === 'hostkey' && /^[A-Za-z0-9.-]+$/.test(h.host)) {
    const user = c.ssh && /^[A-Za-z0-9._-]{1,64}$/.test(c.ssh.user) ? c.ssh.user : 'git';
    const port = c.ssh?.port !== undefined && Number.isInteger(c.ssh.port) && c.ssh.port >= 1 && c.ssh.port <= 65535 ? c.ssh.port : 0;
    const command = `ssh -T ${port ? `-p ${port} ` : ''}${user}@${h.host}`;
    const boxKey = `hostkey:${h.host}`;
    const remote = remoteGuestWindow();
    if (remote || noTerminal.has(boxKey)) {
      lines.push(row(gitText('gitSettings.hostkey.title'), [], [gitText('gitSettings.hostkey.remote')], [], 'acct-row'));
      lines.push(commandRow(command, gitText(remote ? 'gitSettings.svc.commandDesc' : 'gitSettings.svc.commandDescLocal')));
    } else {
      lines.push(row(gitText('gitSettings.hostkey.title'), [], [gitText('gitSettings.hostkey.before'), code(command), gitText('gitSettings.hostkey.after')],
        [button(gitText('gitSettings.ssh.ghButton'), { small: true, icon: 'terminal-window', off: blockedReason(), run: () => {
          if (!typeInTerminal(command)) { noTerminal.add(boxKey); redrawHost(h.host); }
        } })], 'acct-row'));
    }
  }
  const page = fingerprintUrl(h);
  if (page) {
    const guide = node('button', 'sv2-link', gitText('gitSettings.hostkey.guideTitle'));
    guide.type = 'button';
    guide.insertAdjacentHTML('beforeend', icon('arrow-square-out', 14));
    guide.addEventListener('click', () => { openLink(page); });
    lines.push(row(gitText('gitSettings.hostkey.guideTitle'), [], [gitText('gitSettings.hostkey.guideDesc')], [guide], 'acct-row'));
  }
  return lines;
}

/** SSH authentication failure guidance without a key creation screen. */
function sshRows(h: GitSettingsHost, ghInfo: NonNullable<GitSettings['gh']>): HTMLElement[] {
  const lines: HTMLElement[] = [];
  const github = h.service === 'github' || h.service === 'github-enterprise';
  const safeHost = /^[A-Za-z0-9.-]+$/.test(h.host);
  const remote = remoteGuestWindow();
  const useGh = github && safeHost && ghInfo.found && !ghInfo.old;
  if (useGh) {
    const command = `gh auth login --hostname ${h.host} --git-protocol ssh`;
    const boxKey = `ssh:${h.host}`;
    if (remote || noTerminal.has(boxKey)) {
      lines.push(row(gitText('gitSettings.ssh.ghTitle'), [], [gitText('gitSettings.ssh.ghRemote')], [], 'acct-row'));
      lines.push(commandRow(command, gitText(remote ? 'gitSettings.svc.commandDesc' : 'gitSettings.svc.commandDescLocal')));
    } else {
      lines.push(row(gitText('gitSettings.ssh.ghTitle'), [], [gitText('gitSettings.ssh.ghBefore'), code(command), gitText('gitSettings.ssh.ghAfter')],
        [button(gitText('gitSettings.ssh.ghButton'), { small: true, icon: 'terminal-window', off: blockedReason(), run: () => {
          if (!typeInTerminal(command)) { noTerminal.add(boxKey); redrawHost(h.host); }
        } })], 'acct-row'));
    }
  }
  const copy = button(commonText('common.copy'), { small: true, icon: 'copy', run: () => { void copySshKey(useGh); } });
  copy.dataset.gitSshCopy = '';
  // Restore pending copy indicators on redrawn buttons.
  sshKeyBusy.paint(copy);
  lines.push(row(gitText('gitSettings.ssh.copyTitle'), [], [gitText('gitSettings.ssh.copyDesc')], [copy], 'acct-row'));
  const page = sshPageUrl(h);
  if (page) {
    lines.push(row(gitText('gitSettings.ssh.pageTitle'), [], [gitText('gitSettings.ssh.pageDesc', { host: h.host })],
      [button(gitText('gitSettings.ssh.open'), { small: true, icon: 'arrow-square-out', run: () => openLink(page) })], 'acct-row'));
  }
  const guide = node('button', 'sv2-link', gitText('gitSettings.ssh.guideTitle'));
  guide.type = 'button';
  guide.insertAdjacentHTML('beforeend', icon('arrow-square-out', 14));
  guide.addEventListener('click', () => { openLink(h.service === 'gitlab' ? SSH_GUIDE_GITLAB : h.service === 'azure' ? SSH_GUIDE_AZURE : SSH_GUIDE_GITHUB); });
  lines.push(row(gitText('gitSettings.ssh.guideTitle'), [], [gitText('gitSettings.ssh.guideDesc')], [guide], 'acct-row'));
  return lines;
}

/** Select SSH key registration pages by service. Omit unknown services and Azure, whose URLs depend on the organization. */
function sshPageUrl(h: GitSettingsHost): string | null {
  if (!/^[A-Za-z0-9.-]+$/.test(h.host)) return null;
  switch (h.service) {
    case 'github':
    case 'github-enterprise': return `https://${h.host}/settings/keys`;
    case 'gitlab': return `https://${h.host}/-/user_settings/ssh_keys`;
    case 'bitbucket': return 'https://bitbucket.org/account/settings/ssh-keys/';
    default: return null;
  }
}

/** Host row with account and command rows below. */
function hostBody(h: GitSettingsHost, ghInfo: NonNullable<GitSettings['gh']>): HTMLElement {
  const block = node('div', 'git-host');
  block.dataset.host = h.host;
  // Errors and login prompts can both render the host row. Create fresh chips per row so DOM reuse cannot remove earlier chips.
  const chips = (): HTMLElement[] => [chip(serviceName(h.service)), ...(h.projects > 0 ? [chip(gitText('gitSettings.svc.projects', { n: h.projects }))] : [])];
  const make = (desc: Array<string | Node>, side: HTMLElement[]): HTMLElement => {
    const item = row(h.host, chips(), desc, [...side, ...(lacksActions() ? [] : [checkButton(h)])]);
    item.dataset.gitHost = h.host;
    item.tabIndex = 0;
    return item;
  };
  const github = h.service === 'github' || h.service === 'github-enterprise';
  if (!github) {
    block.append(make([gitText('gitSettings.svc.noApp')], [status(gitText('gitSettings.svc.noAppStatus'), 'neutral'),
      button(gitText('gitSettings.svc.openWeb'), { small: true, icon: 'arrow-square-out', run: () => openLink(webUrl(h.host)) })]));
    return block;
  }
  // For missing gh, offer local installation like Git and only official pages on phones, web and connected computers. Link only for outdated versions.
  const ghKey = `gh:${h.host}`;
  const remote = remoteGuestWindow();
  const installButtons: HTMLElement[] = [];
  if (!ghInfo.found && !remote) {
    const running = installing.has(ghKey);
    installButtons.push(button(running ? gitText('gitSettings.install.running') : gitText('gitSettings.install.button'), { small: true, primary: true,
      off: running ? gitText('gitSettings.svc.busyWhy') : blockedReason(), run: () => { void install('gh', h.host); } }));
  } else {
    installButtons.push(button(gitText(ghInfo.found ? 'gitSettings.svc.ghInstall' : 'gitSettings.install.official'), { small: true, icon: 'arrow-square-out', run: () => openLink(GH_INSTALL_URL) }));
  }
  if (!ghInfo.found && !lacksActions()) installButtons.push(button(gitText('gitSettings.install.recheck'), { small: true, icon: 'arrows-clockwise', run: () => { read(true); } }));
  if (!ghInfo.found || ghInfo.old) {
    const old = ghInfo.found;
    if (h.service === 'github') {
      const base = !old ? gitText('gitSettings.svc.ghMissing') : ghInfo.version ? gitText('gitSettings.svc.ghOld', { version: ghInfo.version }) : gitText('gitSettings.svc.ghOldNoVersion');
      const desc = !old && remote ? `${base} ${gitText('gitSettings.install.remote')}` : base;
      block.append(make([desc], [status(gitText(old ? 'gitSettings.svc.ghOldStatus' : 'gitSettings.svc.ghMissingStatus'), 'warn'), ...installButtons]));
      const box = installBox.get(ghKey);
      if (box) block.append(commandRow(box, gitText('gitSettings.install.boxDesc')));
    } else {
      block.append(make([gitText(old ? 'gitSettings.svc.noStatusOld' : 'gitSettings.svc.noStatusMissing')], [status(gitText('gitSettings.svc.noStatus'), 'neutral')]));
    }
    return block;
  }
  const gh = h.gh;
  const accounts = gh?.accounts ?? [];
  // For login, type without executing locally. Show the host command on phones, web, connected computers or when a terminal cannot open.
  // again shows reauthentication for hosts with accounts and authentication errors below the host like an account row without repeating the hostname.
  const loginRows = (again = false): void => {
    const command = loginCommand(h.host);
    const remote = remoteGuestWindow();
    const put = (desc: Array<string | Node>, side: HTMLElement[]): HTMLElement => again
      ? row(gitText('gitSettings.svc.relogin'), [], desc, side, 'acct-row')
      : make(desc, [status(gitText('gitSettings.svc.loginNeeded'), 'warn'), ...side]);
    if (remote || noTerminal.has(h.host)) {
      block.append(put([gitText(remote ? 'gitSettings.svc.loginRemote' : 'gitSettings.svc.loginNoTerminal')], []));
      const box = commandBox(h.host);
      if (box) block.append(box);
    } else {
      const desc: Array<string | Node> = command ? [gitText('gitSettings.svc.loginLocalBefore'), code(command), gitText('gitSettings.svc.loginLocalAfter')] : [gitText('gitSettings.svc.loginNeeded')];
      block.append(put(desc, command ? [button(gitText('gitSettings.svc.login'), { small: true, primary: !again, off: blockedReason(), run: () => login(h.host) })] : []));
    }
  };
  if (gh?.state === 'error') {
    // Show errors first. Keep switching, logout and login available for returned accounts so users can switch after active credentials expire.
    block.append(make([gitText('gitSettings.svc.ghError')], [status(gitText('gitSettings.svc.noStatus'), 'warn')]));
    for (const account of accounts) block.append(accountRow(h, account));
    if (accounts.length) loginRows(true);
  } else if (!gh || accounts.length === 0) {
    loginRows();
  } else {
    const head: Array<string | Node> = [(ghInfo.version ? gitText('gitSettings.svc.ghOk', { version: ghInfo.version }) : gitText('gitSettings.svc.ghOkNoVersion'))
      + (accounts.length > 1 ? gitText('gitSettings.svc.ghMulti', { n: accounts.length }) : '')];
    block.append(make(head, [status(gitText('gitSettings.svc.connected'))]));
    for (const account of accounts) block.append(accountRow(h, account));
  }
  const error = hostError.get(h.host);
  if (error) block.append(warnLine(error));
  return block;
}

function servicesSection(hosts: GitSettingsHost[], ghInfo: NonNullable<GitSettings['gh']>): HTMLElement {
  const blocks = hosts.map(h => hostBlock(h, ghInfo));
  const rows: HTMLElement[] = blocks.length ? [] : [row(gitText('gitSettings.svc.title'), [], [gitText('gitSettings.svc.empty')], [])];
  const out = section(gitText('gitSettings.svc.title'), gitText(remoteGuestWindow() ? 'gitSettings.svc.scopeRemote' : 'gitSettings.svc.scope'), rows);
  out.querySelector('.cv-card')?.append(...blocks);
  if (blocks.length) {
    // Explain once that checks require Git if missing, or that checks exclude push permissions otherwise.
    const note = node('div', 'sp-row');
    note.append(node('span', 'cv-desc', gitText(data?.git && !data.git.found ? 'gitSettings.conn.noGit' : 'gitSettings.conn.pushNote')));
    out.querySelector('.cv-card')?.append(note);
  }
  return out;
}

/** Redraw only the affected host after gh operations or progress changes. */
function drawHost(host: string): void {
  const d = data;
  const list = d?.hosts?.find(item => item.host === host);
  const block = areas.services.querySelector<HTMLElement>(`.git-host[data-host="${CSS.escape(host)}"]`);
  if (!d?.gh || !list || !block) return;
  dropMenu(block);
  block.replaceWith(hostBlock(list, d.gh));
}

async function ghOp(op: 'switch' | 'logout', host: string, user: string): Promise<void> {
  if (busy.has(host) || blockedReason()) return;
  busy.set(host, { op, user });
  hostError.delete(host);
  if (isGit()) drawHost(host);
  try {
    const result = await window.lair.changes({ kind: 'git-settings-gh', op, host, user });
    const next = result.gitSettingsGh;
    if (data?.hosts && next) {
      const gh = next.gh ?? { accounts: [], state: 'login' as const };
      data = { ...data, hosts: data.hosts.map(item => item.host === next.host ? { ...item, gh } : item) };
    }
    // Discard service reads started before switching accounts and clear the PR panel cache.
    servicesGen++;
    readingServices = false;
    forgetGithubStatus();
    toast(gitText(op === 'switch' ? 'gitSettings.svc.switched' : 'gitSettings.svc.loggedOut', { host, user }), 3000);
  } catch (reason) {
    hostError.set(host, gitText('gitSettings.svc.opFailed', { reason: messageOf(reason) }));
  } finally {
    busy.delete(host);
  }
  if (data) drawn.services = servicesKey(data);
  if (isGit()) drawHost(host);
}

/** Logout confirmation shares confirmDialog and eng-confirm content with account cleanup. */
async function confirmLogout(host: string, user: string): Promise<void> {
  if (busy.has(host) || blockedReason()) return;
  const content = node('div', 'eng-confirm');
  content.append(node('p', 'eng-confirm-line eng-confirm-eyebrow', host));
  if (remoteGuestWindow()) content.append(node('p', 'eng-confirm-line', gitText('gitSettings.logout.onHost', { host: connectedComputerName() })));
  content.append(node('p', 'eng-confirm-line sv2-warn', gitText('gitSettings.logout.warn')));
  const ok = await confirmDialog({ title: gitText('gitSettings.logout.title', { user }), body: gitText('gitSettings.logout.body'),
    confirmLabel: gitText('gitSettings.svc.logout'), danger: true, content });
  if (ok) void ghOp('logout', host, user);
}

// ---- Connection checks, installation, gh linking and public keys run only on click ----

/** Check once and cache per host in memory only. Discard results if the computer changed meanwhile. */
async function runCheck(host: string): Promise<void> {
  if (checking.has(host) || checkOff()) return;
  const mine = hostKey();
  checking.add(host);
  redrawHost(host);
  let next: GitSettingsCheck;
  try {
    const result = await window.lair.changes({ kind: 'git-settings-check', host });
    next = result.gitSettingsCheck ?? { host, result: 'error', transport: 'https', project: '', checkedAt: Date.now() };
  } catch {
    next = { host, result: 'error', transport: 'https', project: '', checkedAt: Date.now() };
  }
  checking.delete(host);
  if (hostKey() !== mine) return;
  checks.set(host, next);
  redrawHost(host);
}

/** The backend plans installation. For gh, host identifies the row's host. Type terminal commands without running them. */
async function install(tool: 'git' | 'gh', host: string): Promise<void> {
  const key = tool === 'git' ? 'git' : `gh:${host}`;
  if (installing.has(key) || blockedReason() || remoteGuestWindow()) return;
  installing.add(key);
  installBox.delete(key);
  const redraw = (): void => { if (tool === 'git') { if (isGit()) drawComm(); } else redrawHost(host); };
  redraw();
  try {
    const plan = (await window.lair.changes({ kind: 'git-settings-install', tool })).gitSettingsInstall?.plan;
    if (plan?.kind === 'dialog') toast(gitText(plan.installed ? 'gitSettings.install.alreadyInstalled' : 'gitSettings.install.dialogOpened'), 5000);
    else if (plan?.kind === 'terminal') { if (!typeInTerminal(plan.command)) installBox.set(key, plan.command); }
    else if (plan?.kind === 'page') openLink(plan.url);
  } catch (reason) {
    toast(gitText('gitSettings.svc.opFailed', { reason: messageOf(reason) }), 6000);
  } finally {
    installing.delete(key);
  }
  redraw();
}

/** Confirm Git linking via GitHub login with the logout dialog component. Show only affected key names. */
async function confirmLink(host: string): Promise<void> {
  if (linking.has(host) || blockedReason() || remoteGuestWindow()) return;
  const keys = [`credential.https://${host}.helper`, ...(host === 'github.com' ? ['credential.https://gist.github.com.helper'] : [])];
  const content = node('div', 'eng-confirm');
  for (const key of keys) {
    const line = node('p', 'eng-confirm-line');
    line.append(code(key));
    content.append(line);
  }
  const ok = await confirmDialog({ title: gitText('gitSettings.link.title', { host }), body: gitText('gitSettings.link.body', { host }),
    confirmLabel: gitText('gitSettings.link.confirm'), content });
  if (ok) void ghLink(host, false);
}

async function confirmUndoLink(host: string): Promise<void> {
  if (linking.has(host) || blockedReason() || remoteGuestWindow()) return;
  const ok = await confirmDialog({ title: gitText('gitSettings.link.undoTitle', { host }), body: gitText('gitSettings.link.undoBody', { host }),
    confirmLabel: gitText('gitSettings.link.undo') });
  if (ok) void ghLink(host, true);
}

async function ghLink(host: string, undo: boolean): Promise<void> {
  if (linking.has(host)) return;
  linking.add(host);
  hostError.delete(host);
  redrawHost(host);
  let done = false;
  let failed = false;
  try {
    const result = await window.lair.changes({ kind: 'git-settings-gh-link', host, ...(undo ? { undo: true } : {}) });
    const next = result.gitSettingsGhLink;
    if (data?.hosts && next) {
      data = { ...data, hosts: data.hosts.map(item => item.host === next.host ? { ...item, credential: next.credential } : item) };
      // Discard service reads started before linking because credentials changed.
      servicesGen++;
      readingServices = false;
    }
    done = true;
    if (undo) toast(gitText('gitSettings.link.undone', { host }), 3000);
  } catch (reason) {
    failed = true;
    hostError.set(host, gitText('gitSettings.svc.opFailed', { reason: messageOf(reason) }));
  } finally {
    linking.delete(host);
  }
  // Recheck that host after linking and discard old results on undo.
  if (undo) checks.delete(host);
  redrawHost(host);
  if (done && !undo) void runCheck(host);
  // Even failure may leave partial changes such as a backup without helper changes. Refresh credentials once without touching the gh status cache.
  else if (failed && isGit()) read(false, true);
}

/** Copy one public key without reading private keys. gh indicates whether gh instructions also appear above. */
async function copySshKey(gh: boolean): Promise<void> {
  if (sshKeyBusy.running) return;
  await sshKeyBusy.run(async () => {
    try {
      const key = (await window.lair.changes({ kind: 'git-settings-ssh-key' })).gitSettingsSshKey;
      if (key && key.file !== null) {
        await window.lair.copyText(key.key);
        toast(gitText('gitSettings.ssh.copied', { file: key.file }), 3000);
      } else {
        toast(gitText(gh ? 'gitSettings.ssh.noKeyGh' : 'gitSettings.ssh.noKey'), 5000);
      }
    } catch (reason) {
      toast(gitText('gitSettings.svc.opFailed', { reason: messageOf(reason) }), 6000);
    }
  });
}

// ---- AI command guidance ----

function approvalName(): string {
  if (app.snapshot && approvalUnchosen(app.snapshot)) return modelsText('models.approval.unset');
  const mode = app.snapshot?.newChatDefault.approval ?? 'full';
  return modelsText(mode === 'ask' ? 'models.approval.ask' : mode === 'workspace' ? 'models.approval.workspace' : 'models.approval.full');
}

function aiNotice(): HTMLElement {
  const box = node('div', 'sv2-notice');
  box.insertAdjacentHTML('afterbegin', icon('info', 14));
  const text = node('span', '', gitText('gitSettings.ai.text', { mode: approvalName() }));
  const link = node('button', 'sv2-link', gitText('gitSettings.ai.link'));
  link.type = 'button';
  link.insertAdjacentHTML('beforeend', icon('caret-right', 14));
  link.addEventListener('click', () => { revealSetting({ page: 'conversation', row: 'row-new-chat-approval' }); });
  text.append(link);
  box.append(text);
  return box;
}

// ---- Section rendering ----

const servicesKey = (d: GitSettings): string => JSON.stringify([d.hosts, d.gh, remoteGuestWindow(), [...busy.keys()], [...noTerminal],
  [...checks.values()], [...checking], [...linking], [...installing], [...installBox], d.git?.found ?? null, inputOpen(), lacksActions()]);

/** For missing data show a loading placeholder during reads and an unchecked placeholder afterward. */
function placeholder(title: string, scope: string, loading: boolean): HTMLElement {
  return section(title, scope, [row(gitText(loading ? 'gitSettings.loading' : 'gitSettings.notChecked'), [], [], [])]);
}

function drawAuthor(force = false): void {
  const d = data?.author ? data as AuthorData : null;
  const key = d ? JSON.stringify([d.author, d.git?.found ?? null, edit ? [edit.kind, edit.saving, edit.error, edit.name, edit.email] : null, inputOpen()]) : `none:${readingLocal}`;
  // Keep read results from redrawing active edits. Force rendering on save or cancel.
  if (!force && (key === drawn.author || edit)) return;
  drawn.author = key;
  dropMenu(areas.author);
  areas.author.replaceChildren(d ? authorSection(d) : placeholder(gitText('gitSettings.author.title'), gitText('gitSettings.author.scope'), readingLocal));
  // Restore pending deletion indicators on redrawn fields.
  const localRow = areas.author.querySelector<HTMLElement>('[data-git-author="local"]');
  if (localRow) clearBusy.paint(localRow);
  if (edit && !edit.saving) areas.author.querySelector<HTMLInputElement>('input[data-git-edit]')?.focus({ preventScroll: true });
}

function drawComm(): void {
  const d = data?.git && data.https && data.ssh ? data as CommData : null;
  const key = d ? JSON.stringify([d.git, d.https, d.ssh, installing.has('git'), installBox.get('git') ?? '', remoteGuestWindow(), lacksActions(), inputOpen()]) : `none:${readingLocal}`;
  if (key === drawn.comm) return;
  drawn.comm = key;
  dropMenu(areas.comm);
  areas.comm.replaceChildren(d ? commSection(d) : placeholder(gitText('gitSettings.comm.title'), gitText('gitSettings.comm.scope'), readingLocal));
  // Leave advanced credentials empty without data. The Git section above handles placeholders.
  if (d) areas.cred.replaceChildren(credSection(d)); else areas.cred.replaceChildren();
}

function drawServices(): void {
  const d = data?.hosts && data.gh ? data : null;
  const key = d ? servicesKey(d) : `none:${readingServices}`;
  if (key === drawn.services) return;
  drawn.services = key;
  dropMenu(areas.services);
  areas.services.replaceChildren(d?.hosts && d.gh ? servicesSection(d.hosts, d.gh) : placeholder(gitText('gitSettings.svc.title'), gitText('gitSettings.svc.scope'), readingServices));
}

function drawAi(): void {
  const key = approvalName();
  if (key === drawn.ai) return;
  drawn.ai = key;
  areas.ai.replaceChildren(aiNotice());
}

function drawChanged(): void {
  drawHead();
  drawComm();
  drawAuthor();
  drawServices();
  drawAi();
}

function resetDrawn(): void {
  drawn.comm = ''; drawn.author = ''; drawn.services = ''; drawn.ai = '';
}

// ---- Reads ----

/**
 * Request local and services concurrently and render each on arrival so slow gh queries never delay Git, SSH or author data.
 * Use localOnly for silent refreshes triggered elsewhere. Skip gh and remote queries and preserve notices and errors.
 */
function read(refresh: boolean, force = false, localOnly = false): void {
  // Coalesce repeated Check Now clicks. Forced reads for changed targets such as reentry advance generations to discard earlier responses.
  // Allow manual full checks during automatic local-only reads. Generation checks discard the earlier automatic response.
  const blocked = localOnly ? readingLocal : isReading() && !(autoReading && !readingServices);
  if (blocked && !force) return;
  autoReading = localOnly;
  const myLocal = ++localGen;
  const myServices = localOnly ? servicesGen : ++servicesGen;
  readingLocal = true;
  if (!localOnly) {
    readingServices = true;
    readError = '';
    noTerminal.clear();
    installBox.clear();
    // Show loading only in empty sections and retain existing values until replacements arrive.
    drawChanged();
  }
  const folder = currentProject()?.path;
  const part = (which: 'local' | 'services'): void => {
    const current = (): boolean => which === 'local' ? myLocal === localGen : myServices === servicesGen;
    void window.lair.changes({ kind: 'read-git-settings', part: which, ...(which === 'local' && folder ? { folder } : {}), ...(refresh ? { refresh: true } : {}) }).then(result => {
      if (!current()) return;
      if (result.gitSettings) { data = { ...data, ...result.gitSettings }; dataHost = hostKey(); }
      else readError = readError || gitText('gitSettings.readFailed', { reason: '' }).trim();
    }, (reason: unknown) => {
      if (!current()) return;
      readError = readError || gitText('gitSettings.readFailed', { reason: messageOf(reason) });
    }).finally(() => {
      if (!current()) return;
      if (which === 'local') { readingLocal = false; autoReading = false; } else readingServices = false;
      if (isGit()) drawChanged();
      if (which === 'local') scheduleAutoRead();
    });
  };
  part('local');
  if (!localOnly) part('services');
}

// ---- Refresh on changes from other views ----

/** Minimum automatic refresh interval even during bursts from engine rechecks or Git HEAD watchers. */
const AUTO_READ_GAP_MS = 1000;
let autoTimer: ReturnType<typeof setTimeout> | null = null;
/** Track unread notifications. Coalesce those received during a read into one follow-up. */
let autoPending = false;
let autoLastAt = 0;

const autoVisible = (): boolean => shown && isGit() && settingsPageVisible() && !document.hidden;

function stopAutoRead(): void {
  autoPending = false;
  if (autoTimer !== null) { clearTimeout(autoTimer); autoTimer = null; }
}

function scheduleAutoRead(): void {
  if (!autoPending || autoTimer !== null || readingLocal || !autoVisible()) return;
  autoTimer = setTimeout(() => {
    autoTimer = null;
    if (!autoPending) return;
    if (!autoVisible()) return; // Keep pending until visible again via onShown or visibilitychange.
    if (readingLocal) return; // Completion reschedules the read.
    autoPending = false;
    autoLastAt = Date.now();
    read(false, false, true);
  }, Math.max(0, autoLastAt + AUTO_READ_GAP_MS - Date.now()));
}

/** Ignore conversation-specific streaming notifications. Retain global changes while hidden and read on return. */
function onGlobalChanged(sessionId?: string, _change?: unknown, scope?: string): void {
  if (sessionId || scope === 'pane-sets' || scope === 'schedules') return;
  autoPending = true;
  scheduleAutoRead();
}

function onShown(): void {
  if (!isGit()) { shown = false; return; }
  drawHead();
  if (shown) {
    // Process pending notifications once after returning from the contents view in narrow windows.
    if (autoPending) scheduleAutoRead();
    return;
  }
  shown = true;
  autoPending = false; // The full read below covers this.
  // On return, render cached values immediately and refresh once. Discard another computer's data.
  if (data && dataHost !== hostKey()) { data = null; checks.clear(); installBox.clear(); }
  // Discard the old repository author and reread when the current project changes.
  if (data?.author && (data.author.project?.folder ?? '') !== (currentProject()?.path ?? '')) data = { ...data, author: undefined };
  resetDrawn();
  drawChanged();
  read(false, true);
}

// ---- Context menu providers read only rendered values ----

function accountMenu(el: Element): MenuGroup[] | null {
  const item = el.closest<HTMLElement>('[data-git-acct]');
  const host = item?.dataset.host;
  const user = item?.dataset.user;
  if (!item || !host || !user) return null;
  const env = item.dataset.env === '1';
  const active = item.dataset.active === '1';
  const work = busy.has(host);
  const block = blockedReason();
  const switchOff = block || (work ? gitText('gitSettings.svc.busyWhy') : env ? gitText('gitSettings.svc.envWhy') : active ? gitText('gitSettings.svc.activeWhy') : '');
  const logoutOff = block || (work ? gitText('gitSettings.svc.busyWhy') : env ? gitText('gitSettings.svc.envWhy') : '');
  const switchItem: MenuItem = { label: gitText('gitSettings.svc.switch'), ...(switchOff ? { disabled: switchOff } : {}), run: () => { void ghOp('switch', host, user); } };
  const copyItem: MenuItem = { label: gitText('gitSettings.menu.copyAccount'), icon: 'copy', run: () => copy(user) };
  const logoutItem: MenuItem = { label: gitText('gitSettings.menu.logout'), icon: 'x', danger: true, ...(logoutOff ? { disabled: logoutOff } : {}), run: () => { void confirmLogout(host, user); } };
  return [[switchItem], [copyItem], [logoutItem]];
}

function hostMenu(el: Element): MenuGroup[] | null {
  const host = el.closest<HTMLElement>('[data-git-host]')?.dataset.gitHost;
  if (!host) return null;
  const items: MenuItem[] = [];
  const checkOffWhy = checking.has(host) ? gitText('gitSettings.conn.runningWhy') : checkOff();
  const checkItem: MenuItem = { label: gitText('gitSettings.menu.check'), icon: 'arrows-clockwise', ...(checkOffWhy ? { disabled: checkOffWhy } : {}), run: () => { void runCheck(host); } };
  if (/^[A-Za-z0-9.-]+$/.test(host)) items.push({ label: gitText('gitSettings.svc.openWeb'), icon: 'arrow-square-out', run: () => openLink(webUrl(host)) });
  items.push({ label: gitText('gitSettings.menu.copyHost'), icon: 'copy', run: () => copy(host) });
  return lacksActions() ? [items] : [[checkItem], items];
}

function authorMenu(el: Element): MenuGroup[] | null {
  const field = el.closest<HTMLElement>('[data-git-author]')?.dataset.gitAuthor as 'name' | 'email' | 'local' | undefined;
  const author = data?.author;
  if (!field || !author || edit) return null;
  const value = field === 'local' ? [author.project?.localName ? author.project.name : '', author.project?.localEmail ? author.project.email : ''].filter(Boolean).join(' · ')
    : author.global[field] ?? '';
  const block = blockedReason();
  const group: MenuItem[] = [{ label: gitText('gitSettings.author.edit'), icon: 'pencil-simple', ...(block ? { disabled: block } : {}), run: () => startEdit(field) }];
  if (field === 'local' && (author.project?.localName || author.project?.localEmail)) {
    group.push({ label: gitText('gitSettings.author.clear'), icon: 'trash', ...(block ? { disabled: block } : {}), run: () => { void clearLocal(); } });
  }
  return [group, [{ label: gitText('gitSettings.menu.copyValue'), icon: 'copy', ...(value ? {} : { disabled: gitText('gitSettings.menu.noValue') }), run: () => copy(value) }]];
}

// ---- Wiring ----

/** Settings calls once to build the header and four sections and register visibility hooks, menus and unsaved change detection. */
export function wireGitSettings(): void {
  root = document.querySelector<HTMLElement>('#settings-panel .sv-page[data-page="git"]');
  if (!root || areas.comm) return;
  const head = node('header', 'sv-page-head cv-head');
  const main = node('div', 'cv-head-main');
  headTitle = node('h2', 'sv-page-title');
  headTitle.id = 'sv-h-git';
  headTitle.tabIndex = -1;
  headDesc = node('p', 'sv-page-desc');
  main.append(headTitle, headDesc);
  const aside = node('div', 'cv-head-aside');
  // read skips overlapping requests. drawHead updates aria-disabled.
  headCheck = button(gitText('gitSettings.check'), { icon: 'arrows-clockwise', run: () => { read(true); } });
  headWhen = node('p');
  headWhen.setAttribute('role', 'status');
  aside.append(headCheck, headWhen);
  head.append(main, aside);
  readErrorLine = warnLine('');
  readErrorLine.hidden = true;
  root.append(head, readErrorLine);
  const ids: Record<Area, string> = { comm: 'row-git-comm', cred: 'row-git-cred', author: 'row-git-author', services: 'row-git-services', ai: 'row-git-ai' };
  for (const area of ['comm', 'cred', 'author', 'services', 'ai'] as Area[]) {
    const box = node('div', 'git-area');
    box.id = ids[area];
    areas[area] = box;
  }
  // Place Git, services and AI guidance above, with repair rows only for problems. Collapse HTTPS credentials, SSH and commit author under Advanced below.
  // Build the frame once and redraw only inner sections to preserve expansion.
  const advanced = node('details', 'sv-more sv-advanced');
  advanced.id = 'adv-git';
  const advancedBody = node('div', 'sv-more-body');
  advHint = node('p', 'sv-adv-git-hint');
  advSummary = node('summary');
  advancedBody.append(advHint, areas.cred, areas.author);
  advanced.append(advSummary, advancedBody);
  root.append(areas.comm, areas.services, areas.ai, advanced);
  drawHead();

  const stopShown = onSettingsShown(onShown);
  const stopClose = onSettingsClose(() => { shown = false; stopAutoRead(); });
  const stopChanged = window.lair.onChanged(onGlobalChanged);
  // Read notifications deferred while the tab was hidden when visible again.
  const onVisibility = (): void => { if (!document.hidden) scheduleAutoRead(); };
  document.addEventListener('visibilitychange', onVisibility);
  // Keep subscriptions for persisted pages since history navigation can restore them.
  const onPageHide = (event: PageTransitionEvent): void => {
    if (event.persisted) return;
    window.removeEventListener('pagehide', onPageHide);
    document.removeEventListener('visibilitychange', onVisibility);
    stopChanged();
    stopShown();
    stopClose();
    stopAutoRead();
  };
  window.addEventListener('pagehide', onPageHide);
  // Esc closes the active editor unless saving.
  onSettingsEscape(() => {
    if (!edit || !isGit()) return false;
    if (!edit.saving) cancelEdit();
    return true;
  });
  registerSettingsDraft({
    name: gitText('gitSettings.draftName'),
    dirty: () => Boolean(edit && (edit.name !== edit.initName || edit.email !== edit.initEmail)),
    saving: () => Boolean(edit?.saving),
    discard: () => { edit = null; if (isGit()) drawAuthor(true); },
  });

  // One context-menu.ts registration covers right-click, Shift+F10 and phone long press.
  registerContextMenu({ selector: '.sv-page[data-page="git"] [data-git-acct]', longPress: true, build: el => accountMenu(el) });
  registerContextMenu({ selector: '.sv-page[data-page="git"] [data-git-host]', longPress: true, build: el => hostMenu(el) });
  registerContextMenu({ selector: '.sv-page[data-page="git"] [data-git-author]', longPress: true, build: el => authorMenu(el) });
}
