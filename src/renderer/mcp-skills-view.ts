// Minimal MCP and skills settings view.
import type { LairCustomSkillSummary, LairCustomSkillsView, SkillOff } from '../shared/contracts.js';
import { GUEST_FEATURE_MCP_SKILLS_MINIMAL, GUEST_FEATURE_SKILLS_GLOBAL } from '../remote/shared.js';
import { t } from '../shared/i18n/mcp-skills.js';
import { t as common } from '../shared/i18n/common.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { closeContextMenuIn, openContextMenuFor, registerContextMenu, type MenuGroup } from './context-menu.js';
import { chooseFolder } from './host-folder.js';
import { hostSupports } from './host-features.js';
import { confirmDialog, isTopModal, openModal, onModalDismiss, toast } from './modals.js';
import { icon } from './icon-render.js';
import { askAiAddMcp, mcpPresetAdding, openMcpPresets, renderMcp, setMcpUiMode, wireMcp } from './mcp-view.js';
import { app, focusedPane, homeWorkspace, refreshAllAndWait, scheduleRender } from './state.js';
import { onTransferPeersChanged, refreshTransferPeers, transferMenuGroup } from './transfer-menu.js';
import { t as transferText } from '../shared/i18n/transfer.js';
import { messageOf, node } from './util.js';
import { remoteAccountsOpen } from './remote-secrets.js';
import { isWebClient } from './web-notify.js';
import { } from './view-only.js';

const NO_PROJECT = '';
const remoteView = () => window.lair.remote.mode === 'remote' && !remoteAccountsOpen();
const readonly = () => remoteView();

function canAddSkill(): boolean {
  if (readonly()) return false;
  if (window.lair.remote.mode === 'local') return !isWebClient();
  return remoteAccountsOpen() && hostSupports(GUEST_FEATURE_MCP_SKILLS_MINIMAL);
}

let host: HTMLElement | null = null;
let skills: LairCustomSkillSummary[] = [];
let skillsOff: SkillOff[] = [];
let skillsOffLoaded = false;
let loadingSkills = false;
let skillError = '';
let projectId = NO_PROJECT;
let claudeSaving = false;
let codexSaving = false;
let skillBusy = false;
let loadSeq = 0;
let pendingFocusKey = '';
/** Caret in the previously focused text field for typing across renders, as in the app connections panel. */
let pendingSelection: [number, number] | null = null;
let wasActive = false;
/** Last render input summary and root. Skip rendering when unchanged. */
let lastRenderKey = '';
let lastRenderHost: HTMLElement | null = null;
let unregisterSkillMenu: (() => void) | null = null;
let unregisterMcpMenu: (() => void) | null = null;
let offTransferPeers: (() => void) | null = null;
/** Current card header send buttons and inputs. Rebuild on each render and update only dimming when peers change. */
let transferButtons: Array<{ el: HTMLButtonElement; selection: Parameters<typeof transferMenuGroup>[0]['selection']; blocked?: string }> = [];
const skillOfRow = new WeakMap<Element, LairCustomSkillSummary>();
const customSupported = () => window.lair.remote.mode !== 'remote' || hostSupports(GUEST_FEATURE_MCP_SKILLS_MINIMAL);
/** Enable global listing and scope selection only with the remote host capability. Otherwise use project scope only. */
const globalSupported = () => window.lair.remote.mode !== 'remote' || hostSupports(GUEST_FEATURE_SKILLS_GLOBAL);
let lastSupported = customSupported();
let lastGlobalSupported = globalSupported();
/** app.snapshot object at the start of the last fetch. A new object indicates a global change notification. */
let loadedSnapshot: unknown = null;

function sameSkills(a: LairCustomSkillSummary[], b: LairCustomSkillSummary[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    return x.id === y.id && x.enabled === y.enabled && x.scope === y.scope && x.displayName === y.displayName
      && x.engines.length === y.engines.length && x.engines.every((e, j) => e === y.engines[j]);
  });
}

const rerender = () => { if (host) renderMcpSkills(host); };

function projectContext(): string | undefined {
  const pane = focusedPane();
  const pid = pane.sessionId ? homeWorkspace(pane.sessionId) : pane.dest?.projectId;
  return pid || undefined;
}

async function ensureSkillsOff(): Promise<void> {
  if (skillsOffLoaded) return;
  if (!customSupported()) { skillsOff = []; skillsOffLoaded = true; return; }
  skillsOff = await window.lair.request({ kind: 'skills-off-list' }) as unknown as SkillOff[];
  skillsOffLoaded = true;
}

/** Pending list request count and flag for another fetch if a snapshot arrives during loading. Avoid overlapping silent fetches. */
let fetching = 0;
let reloadWanted = false;

/** Use silent for snapshot refreshes. If already loading, set the flag only and fetch once more on completion if flagged. */
async function loadSkills(silent = false): Promise<void> {
  if (silent && fetching > 0) { reloadWanted = true; return; }
  fetching++;
  try { await fetchSkills(silent); }
  finally {
    fetching--;
    if (!fetching && reloadWanted) { reloadWanted = false; void loadSkills(true); }
  }
}

/** Silent fetches skip the ellipsis, avoid rendering identical results and retain the list on failure. Clear previous errors on success. */
async function fetchSkills(silent: boolean): Promise<void> {
  const seq = ++loadSeq;
  const pid = projectContext() ?? NO_PROJECT;
  loadedSnapshot = app.snapshot;
  projectId = pid;
  if (!customSupported()) {
    skills = [];
    skillError = pid === NO_PROJECT ? '' : t('mcpSkills.remote.unsupportedHost');
    loadingSkills = false;
    rerender();
    return;
  }
  if (!silent) {
    loadingSkills = true;
    skillError = '';
    rerender();
  }
  try {
    await ensureSkillsOff();
    let next: LairCustomSkillSummary[] = [];
    if (globalSupported() || pid !== NO_PROJECT) {
      const request = globalSupported()
        ? { kind: 'lair-custom-skills-list' as const, includeGlobal: true, ...(pid !== NO_PROJECT ? { projectId: pid } : {}) }
        : { kind: 'lair-custom-skills-list' as const, projectId: pid };
      const view = await window.lair.request(request) as unknown as LairCustomSkillsView;
      next = view.skills;
    }
    if (seq !== loadSeq) return;
    const hadError = skillError !== '';
    skillError = '';
    if (silent && !hadError && sameSkills(skills, next)) return;
    skills = next;
  } catch (reason) {
    if (seq !== loadSeq || silent) return;
    skillError = t('mcpSkills.fail.load', { reason: messageOf(reason) });
  }
  loadingSkills = false;
  if (seq === loadSeq) rerender();
}

function btn(text: string, run: () => void, options: { primary?: boolean; danger?: boolean; disabled?: boolean; small?: boolean } = {}): HTMLButtonElement {
  const item = node('button', `btn sv2-btn ${options.primary ? 'is-primary' : options.danger ? 'is-danger' : ''}${options.small ? ' is-small' : ''}`, text);
  item.type = 'button';
  item.dataset.msFocus = text;
  item.disabled = Boolean(options.disabled) || app.backendUnavailable || readonly() || skillBusy;
  item.addEventListener('click', () => { if (!item.disabled) run(); });
  return item;
}

function toggle(checked: boolean, label: string, disabled: boolean, change: (value: boolean) => void): HTMLLabelElement {
  const wrap = node('label', 'toggle');
  const input = node('input'); input.type = 'checkbox'; input.checked = checked; input.disabled = disabled;
  input.setAttribute('aria-label', label);
  input.dataset.msFocus = label;
  input.addEventListener('change', () => change(input.checked));
  wrap.append(input, node('span', 'toggle-slider'));
  return wrap;
}

/** Request project ID. Omit for global rows (''), use the source project for project rows, or null if unknown. */
function ownerProject(skill: LairCustomSkillSummary): string | null {
  if (skill.scope === 'global') return '';
  return projectId && projectId !== NO_PROJECT ? projectId : null;
}

async function setSkillEnabled(skill: LairCustomSkillSummary, enabled: boolean): Promise<void> {
  const owner = ownerProject(skill);
  if (owner === null || skillBusy) return;
  skillBusy = true;
  rerender();
  try {
    await window.lair.request({ kind: 'lair-custom-skill-set-enabled', ...(owner ? { projectId: owner } : {}), id: skill.id, enabled });
    await refreshAllAndWait();
    await loadSkills();
  } catch (reason) { toast(t('mcpSkills.fail.toggle', { reason: messageOf(reason) }), 5000); }
  finally { skillBusy = false; rerender(); }
}

async function removeSkill(skill: LairCustomSkillSummary): Promise<void> {
  const owner = ownerProject(skill);
  if (owner === null || skillBusy) return;
  const ok = await confirmDialog({ title: t('mcpSkills.dialog.removeSkillTitle'), body: `${t('mcpSkills.dialog.removeSkillBody')}\n\n${skill.displayName}`, confirmLabel: t('mcpSkills.skill.unregister'), danger: true, defaultCancel: true });
  if (!ok) return;
  skillBusy = true;
  rerender();
  try {
    const view = await window.lair.request({ kind: 'lair-custom-skill-delete', ...(owner ? { projectId: owner } : {}), id: skill.id }) as unknown as LairCustomSkillsView;
    if (view.copiesPreserved) toast(wireLocal(view.noticeI18n, t('mcpSkills.ok.copiesPreserved')), 6000);
    await refreshAllAndWait();
    await loadSkills();
  } catch (reason) { toast(t('mcpSkills.fail.remove', { reason: messageOf(reason) }), 5000); }
  finally { skillBusy = false; rerender(); }
}

async function restoreSkillOff(item: SkillOff): Promise<void> {
  try {
    await window.lair.request({ kind: 'skills-off-restore', engine: item.engine, key: item.key });
    toast(t('mcpSkills.legacy.restoreDone'), 4000);
    skillsOffLoaded = false;
    await ensureSkillsOff();
    rerender();
  } catch (reason) { toast(t('mcpSkills.fail.restore', { reason: messageOf(reason) }), 5000); }
}

function openSkillDialog(): void {
  if (!canAddSkill()) {
    if (window.lair.remote.mode === 'remote' && remoteAccountsOpen() && !hostSupports(GUEST_FEATURE_MCP_SKILLS_MINIMAL)) {
      toast(t('mcpSkills.remote.unsupportedHost'), 6000);
    } else if (isWebClient()) toast(t('mcpSkills.web.pick'), 5000);
    return;
  }
  const pid = projectContext();
  const canGlobal = globalSupported();
  if (!pid && !canGlobal) { toast(t('mcpSkills.project.none'), 3000); return; }
  const projectName = pid ? (app.snapshot?.projects.find(item => item.id === pid)?.name ?? pid) : '';
  let scope: 'global' | 'project' = canGlobal ? 'global' : 'project';
  let picked: string | null = null;
  let claudeChecked = true;
  let codexChecked = true;
  const overlay = node('div', 'modal-overlay');
  overlay.dataset.skillRegister = '';
  const modal = node('div', 'modal');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', t('mcpSkills.dialog.skillTitle'));
  const title = node('div', 'modal-title', t('mcpSkills.dialog.skillTitle'));
  const body = node('div', 'ms-dialog-body modal-body');
  body.append(node('p', 'sp-desc', t('mcpSkills.dialog.skillIntro')));
  const pickLabel = node('p', 'sp-desc', t('mcpSkills.dialog.pickedNone'));
  const errorLine = node('p', 'lair-setup-error'); errorLine.hidden = true; errorLine.setAttribute('role', 'alert');
  const claude = node('input'); claude.type = 'checkbox'; claude.checked = true;
  const codex = node('input'); codex.type = 'checkbox'; codex.checked = true;
  const formats = node('div', 'check-group');
  const clLabel = node('label'); clLabel.append(claude, ' Claude');
  const cxLabel = node('label'); cxLabel.append(codex, ' Codex');
  formats.append(clLabel, cxLabel);
  const scopeName = `skill-scope-${Date.now()}`;
  const scopeInputs: HTMLInputElement[] = [];
  const scopeOption = (value: 'global' | 'project', label: string, hint: string, disabled: boolean): HTMLLabelElement => {
    const input = node('input'); input.type = 'radio'; input.name = scopeName; input.value = value;
    input.checked = scope === value; input.disabled = disabled;
    input.addEventListener('change', () => { if (input.checked) { scope = value; errorLine.hidden = true; } });
    scopeInputs.push(input);
    const wrap = node('label'); wrap.append(input, ` ${label}`);
    if (hint) wrap.append(node('span', 'sp-desc', ` ${hint}`));
    return wrap;
  };
  const scopeGroup = node('div', 'check-group');
  scopeGroup.setAttribute('role', 'radiogroup');
  scopeGroup.setAttribute('aria-label', t('mcpSkills.dialog.scope'));
  if (canGlobal) scopeGroup.append(scopeOption('global', t('mcpSkills.dialog.scopeGlobal'), t('mcpSkills.dialog.scopeGlobalHint'), false));
  scopeGroup.append(scopeOption('project', t('mcpSkills.dialog.scopeProject', { name: projectName || '-' }), '', !pid));
  const pickBtn = btn(t('mcpSkills.dialog.pickFolder'), () => {
    void chooseFolder('custom-skill', t('mcpSkills.dialog.skillTitle')).then(path => {
      picked = path;
      pickLabel.textContent = picked ? t('mcpSkills.dialog.picked', { path: picked }) : t('mcpSkills.dialog.pickedNone');
    }).catch(reason => { errorLine.textContent = messageOf(reason); errorLine.hidden = false; });
  }, { small: true });
  pickBtn.disabled = false;
  body.append(node('p', 'sp-desc', t('mcpSkills.dialog.scope')), scopeGroup, pickBtn, pickLabel, node('p', 'sp-desc', t('mcpSkills.dialog.grokNote')), node('p', 'sp-desc', t('mcpSkills.dialog.formats')), formats, node('p', 'sp-desc ms-notice', t('mcpSkills.dialog.cliNote')), errorLine);
  const buttons = node('div', 'modal-buttons');
  const cancel = node('button', 'btn sv2-btn modal-cancel', common('common.cancel')); cancel.type = 'button';
  const register = node('button', 'btn sv2-btn is-primary modal-confirm', t('mcpSkills.dialog.register')); register.type = 'button';
  buttons.append(cancel, register);
  modal.append(title, body, buttons);
  overlay.append(modal);
  document.body.append(overlay);
  const release = openModal(overlay, modal, pickBtn);
  let done = false;
  let submitting = false;
  const close = () => {
    if (done) return;
    done = true;
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    release();
  };
  const onKey = (event: KeyboardEvent) => {
    if (isTopModal(overlay) && event.key === 'Escape' && !submitting) {
      event.preventDefault(); event.stopPropagation(); close();
    }
  };
  document.addEventListener('keydown', onKey, true);
  onModalDismiss(overlay, close);
  claude.addEventListener('change', () => { claudeChecked = claude.checked; errorLine.hidden = true; });
  codex.addEventListener('change', () => { codexChecked = codex.checked; errorLine.hidden = true; });
  cancel.addEventListener('click', close);
  overlay.addEventListener('click', event => { if (event.target === overlay && !submitting) close(); });
  register.addEventListener('click', () => {
    if (submitting) return;
    const engines: Array<'claude' | 'codex'> = [];
    if (claudeChecked) engines.push('claude');
    if (codexChecked) engines.push('codex');
    if (!picked) { errorLine.textContent = t('mcpSkills.fail.pick'); errorLine.hidden = false; return; }
    if (!engines.length) { errorLine.textContent = t('mcpSkills.fail.format'); errorLine.hidden = false; return; }
    submitting = true;
    register.disabled = true;
    cancel.disabled = true;
    pickBtn.disabled = true;
    claude.disabled = true;
    codex.disabled = true;
    scopeInputs.forEach(input => { input.disabled = true; });
    const registerRequest = scope === 'global' && canGlobal
      ? { kind: 'lair-custom-skill-register' as const, scope: 'global' as const, sourceFolder: picked, engines }
      : { kind: 'lair-custom-skill-register' as const, ...(canGlobal ? { scope: 'project' as const } : {}), projectId: pid as string, sourceFolder: picked, engines };
    void window.lair.request(registerRequest).then(async () => {
      toast(t('mcpSkills.ok.register'), 4000);
      close();
      await refreshAllAndWait();
      await loadSkills();
    }).catch(reason => {
      errorLine.textContent = t('mcpSkills.fail.register', { reason: messageOf(reason) });
      errorLine.hidden = false;
      submitting = false;
      register.disabled = false;
      cancel.disabled = false;
      pickBtn.disabled = false;
      claude.disabled = false;
      codex.disabled = false;
      scopeInputs.forEach((input, index) => { input.disabled = !canGlobal ? !pid : index === 1 && !pid; });
      register.focus();
    });
  });
}

/** Name column of a settings row, with at most one short line. */
function rowLabel(name: string, desc?: string): HTMLElement {
  const label = node('div', 'sp-label');
  label.append(node('span', 'cv-name', name));
  if (desc) label.append(node('span', 'cv-desc', desc));
  return label;
}

/** Settings row with the name on the left and controls on the right. */
function settingRow(label: HTMLElement, ...controls: HTMLElement[]): HTMLElement {
  const row = node('div', 'sp-row');
  const side = node('div', 'cv-side');
  side.append(...controls);
  row.append(label, side);
  return row;
}

/** Title row with its actions, then one card. */
function section(title: string, card: HTMLElement, actions: HTMLElement[] = []): HTMLElement {
  const box = node('section', 'cv-section');
  const head = node('div', 'cv-section-head');
  head.append(node('h3', '', title));
  if (actions.length) {
    const side = node('div', 'cv-actions');
    side.append(...actions);
    head.append(side);
  }
  box.append(head, card);
  return box;
}

function emptyRow(text: string): HTMLElement {
  const row = node('div', 'sp-row');
  row.append(node('span', 'cv-empty', text));
  return row;
}

const SKILL_ENGINES = [['claude', 'Claude'], ['codex', 'Codex']] as const;

function skillRow(skill: LairCustomSkillSummary): HTMLElement {
  const on = SKILL_ENGINES.filter(([id]) => skill.engines.includes(id)).map(([, name]) => name);
  const notes = [
    skill.folderName === skill.displayName ? '' : skill.folderName,
    skill.enabled ? '' : t('mcpSkills.off'),
    skill.scope === 'global' ? '' : t('mcpSkills.skill.projectOnly'),
    on.length === SKILL_ENGINES.length ? '' : t('mcpSkills.mcp.only', { engines: on.join(', ') }),
  ].filter(Boolean).join(' · ');
  const row = settingRow(rowLabel(skill.displayName, notes),
    toggle(skill.enabled, skill.displayName, readonly() || skillBusy, v => { void setSkillEnabled(skill, v); }),
    btn(t('mcpSkills.skill.unregister'), () => { void removeSkill(skill); }, { danger: true, small: true }));
  row.classList.add('ms-item-row');
  row.dataset.skillRow = skill.id;
  skillOfRow.set(row, skill);
  return row;
}

/** Absolute skill directory. Derive from the project path because summaries omit paths. Only project skills have a known path. Return null for global skills. */
function skillFolder(skill: LairCustomSkillSummary): string | null {
  if (skill.scope === 'global') return null;
  const project = app.snapshot?.projects.find(item => item.id === projectId);
  if (!project) return null;
  const sep = project.path.includes('\\') && !project.path.includes('/') ? '\\' : '/';
  return [project.path.replace(/[\\/]+$/, ''), skill.engines.includes('claude') ? '.claude' : '.agents', 'skills', skill.folderName].join(sep);
}

/** Show either send or import as an icon button on the title row by window type. Return null without copy dialog support. Dim and show any reason in title. */
function transferButton(selection: Parameters<typeof transferMenuGroup>[0]['selection'], blocked?: string): HTMLButtonElement | null {
  const [item] = transferMenuGroup({ selection, blocked });
  if (!item) return null;
  const el = node('button', 'btn sv2-btn is-small is-icon');
  el.type = 'button';
  el.innerHTML = icon('dots-three', 16);
  setTransferState(el, item.label, item.disabled);
  el.addEventListener('click', () => { if (!el.disabled) item.run?.({ target: el, x: 0, y: 0, source: 'mouse', selectionText: '' }); });
  transferButtons.push({ el, selection, blocked });
  return el;
}

/** The icon carries no text, so the name goes to aria-label and the tooltip. A blocking reason replaces the tooltip. */
function setTransferState(el: HTMLButtonElement, label: string, disabled: boolean | string | undefined): void {
  el.disabled = Boolean(disabled);
  el.setAttribute('aria-label', label);
  el.title = typeof disabled === 'string' && disabled ? disabled : label;
}

/** On peer list changes update only current header button dimming without rerendering the view. */
function refreshTransferButtons(): void {
  transferButtons = transferButtons.filter(entry => entry.el.isConnected);
  for (const entry of transferButtons) {
    const [item] = transferMenuGroup({ selection: entry.selection, blocked: entry.blocked });
    if (item) setTransferState(entry.el, item.label, item.disabled);
  }
}

/** Menu of the ⋯ button on the added MCP title row: app connection presets and sending to another computer. */
function mcpMenu(): MenuGroup[] {
  const ids = (app.snapshot?.mcp?.servers ?? []).map(server => server.id);
  const connect: MenuGroup = remoteView() || readonly() ? [] : [{ label: t('mcpSkills.mcp.connect'), ...(mcpPresetAdding() ? { disabled: '…' } : {}), run: openMcpPresets }];
  const send = transferMenuGroup({ selection: { kind: 'mcp', ids }, blocked: ids.length ? undefined : transferText('transfer.menu.noItems') });
  return [connect, send].filter(group => group.length);
}

/** The menu is built when it opens, so its disabled states need no refresh. */
function mcpMoreButton(local: boolean): HTMLButtonElement | null {
  if ((!local || readonly()) && !transferMenuGroup({ selection: { kind: 'mcp', ids: [] } }).length) return null;
  const el = node('button', 'btn sv2-btn is-small is-icon ms-mcp-more');
  el.type = 'button';
  el.innerHTML = icon('dots-three', 16);
  el.title = common('common.more');
  el.setAttribute('aria-label', common('common.more'));
  el.setAttribute('aria-haspopup', 'menu');
  el.addEventListener('click', () => { openContextMenuFor(el, el); });
  return el;
}

/** Lightweight synchronous skill row menu with row actions (enable, disable, unregister) and send to another computer. */
function skillMenu(el: Element): MenuGroup[] | null {
  const skill = skillOfRow.get(el);
  if (!skill) return null;
  const blocked = readonly() || app.backendUnavailable || skillBusy;
  const why = blocked ? { disabled: readonly() ? t('mcpSkills.readonly') : '…' } : {};
  const folder = skillFolder(skill);
  const send = transferMenuGroup({ selection: { kind: 'skills', folders: folder ? [folder] : [] }, blocked: folder ? undefined : transferText('transfer.menu.skillNoPath') });
  const groups: MenuGroup[] = [[
    { label: skill.enabled ? t('mcpSkills.skill.turnOff') : t('mcpSkills.skill.turnOn'), ...why, run: () => { void setSkillEnabled(skill, !skill.enabled); } },
    { label: t('mcpSkills.skill.unregister'), danger: true, ...why, run: () => { void removeSkill(skill); } },
  ]];
  if (send.length) groups.push(send);
  return groups;
}

/** The engine MCP card, followed by the recovery card only while skills turned off in Lair remain. */
function legacySections(local: boolean): HTMLElement[] {
  const snapshot = app.snapshot;
  const engineRow = (id: string, name: string, control: HTMLElement) => {
    const row = settingRow(rowLabel(name), control);
    row.classList.add('ms-legacy-row');
    row.id = id;
    return row;
  };
  const claudeRow = engineRow('row-user-mcp', t('mcpSkills.legacy.claudeMcp'),
    toggle(snapshot?.claudeUserMcp === true,t('mcpSkills.legacy.claudeMcp'), !local || claudeSaving || readonly(), async enabled => {
      if (readonly()) return;
      pendingFocusKey = t('mcpSkills.legacy.claudeMcp');
      claudeSaving = true;
      const inputs = host?.querySelectorAll<HTMLInputElement>('.ms-legacy-row input[type="checkbox"]');
      inputs?.forEach(input => { input.disabled = true; });
      try { await window.lair.request({ kind: 'set-claude-user-mcp', enabled }); await refreshAllAndWait(); }
      catch (reason) { toast(messageOf(reason), 5000); }
      finally {
        claudeSaving = false;
        scheduleRender();
      }
    }));
  const codexRow = engineRow('row-codex-user-mcp', t('mcpSkills.legacy.codexMcp'),
    toggle(snapshot?.mcp?.codexUserMcp ?? true,t('mcpSkills.legacy.codexMcp'), !local || codexSaving || readonly(), async enabled => {
      if (readonly()) return;
      pendingFocusKey = t('mcpSkills.legacy.codexMcp');
      codexSaving = true;
      const inputs = host?.querySelectorAll<HTMLInputElement>('.ms-legacy-row input[type="checkbox"]');
      inputs?.forEach(input => { input.disabled = true; });
      try { await window.lair.request({ kind: 'set-codex-user-mcp', enabled }); await refreshAllAndWait(); }
      catch (reason) { toast(messageOf(reason), 5000); }
      finally {
        codexSaving = false;
        scheduleRender();
      }
    }));
  const card = node('div', 'sp-card cv-card');
  card.append(claudeRow, codexRow);
  const sections = [section(t('mcpSkills.legacy.heading'), card)];
  if (skillsOff.length) {
    const offCard = node('div', 'sp-card cv-card');
    for (const item of skillsOff.slice(0, 20)) {
      offCard.append(settingRow(rowLabel(item.label), btn(t('mcpSkills.legacy.restore'), () => { void restoreSkillOff(item); }, { small: true })));
    }
    const off = section(t('mcpSkills.legacy.skillsOff'), offCard);
    off.append(node('p', 'cv-note', t('mcpSkills.legacy.skillsOffHint')));
    sections.push(off);
  }
  return sections;
}

function pageActive(container: HTMLElement): boolean {
  const section = container.closest<HTMLElement>('.sv-page[data-page="mcp-skills"]');
  return Boolean(section && !section.hidden);
}

export function renderMcpSkills(container: HTMLElement): void {
  if (!pageActive(container)) {
    wasActive = false;
    lastRenderKey = '';
    setMcpUiMode('full');
    return;
  }
  if (!wasActive) { wasActive = true; refreshMcpSkills(); refreshTransferPeers(); }
  const supported = customSupported();
  // Refetch on support changes even without a project. Use the same unfetched marker as refreshMcpSkills.
  const globalNow = globalSupported();
  if (supported !== lastSupported || globalNow !== lastGlobalSupported) { lastSupported = supported; lastGlobalSupported = globalNow; refreshMcpSkills(); }
  const active = document.activeElement as HTMLElement | null;
  if (active && container.contains(active) && active.dataset.msFocus) {
    pendingFocusKey = active.dataset.msFocus;
    pendingSelection = active instanceof HTMLInputElement && active.selectionStart !== null && active.selectionEnd !== null ? [active.selectionStart, active.selectionEnd] : null;
  }
  host = container;
  setMcpUiMode('minimal');
  const local = !remoteView();
  // Skip rendering unchanged inputs to preserve field focus and caret.
  const snap = app.snapshot;
  const pid = projectContext() ?? NO_PROJECT;
  const key = JSON.stringify([document.documentElement.lang, local, readonly(), app.backendUnavailable, canAddSkill(), pid, snap?.projects.find(item => item.id === pid)?.name,
    loadingSkills, skillError, skills, skillsOff, skillBusy, claudeSaving, codexSaving, snap?.claudeUserMcp, snap?.mcp]);
  if (key === lastRenderKey && lastRenderHost === container && container.firstElementChild) {
    // Even when skipping rendering, check skill fetch conditions as at the end.
    reloadIfNeeded(pid);
    return;
  }
  lastRenderKey = key; lastRenderHost = container;
  transferButtons = [];
  const root = node('div', 'ms-page');
  if (readonly()) root.append(node('p', 'sv2-notice ms-readonly', t('mcpSkills.readonly')));
  const mcpActions: HTMLElement[] = [];
  // Put the AI-assisted add button first. Omit manual entry dialogs.
  if (local) mcpActions.push(btn(t('mcpSkills.mcp.aiAdd'), () => askAiAddMcp(), { primary: true, small: true }));
  const mcpMore = mcpMoreButton(local);
  if (mcpMore) mcpActions.push(mcpMore);
  const mcpHost = node('div', 'sp-card cv-card ms-mcp-host'); mcpHost.id = 'mcp-list';
  const pidNow = projectContext() ?? NO_PROJECT;
  const showAdd = canAddSkill() && (Boolean(pidNow) || globalSupported());
  const skillActions: HTMLElement[] = [];
  if (showAdd) skillActions.push(btn(t('mcpSkills.skill.add'), () => { openSkillDialog(); }, { primary: true, small: true }));
  const skillFolders = skills.map(skillFolder).filter((path): path is string => path !== null);
  const skillTransfer = transferButton({ kind: 'skills', folders: skillFolders },
    skillFolders.length ? undefined : transferText(skills.length ? 'transfer.menu.skillNoPath' : 'transfer.menu.noItems'));
  if (skillTransfer) skillActions.push(skillTransfer);
  const list = node('div', 'sp-card cv-card ms-row-list');
  if (loadingSkills) list.append(emptyRow('…'));
  else if (skillError) {
    const retry = node('button', 'btn sv2-btn is-small', common('common.retry'));
    retry.type = 'button'; retry.addEventListener('click', () => { skillsOffLoaded = false; void loadSkills(); });
    const label = node('div', 'sp-label');
    label.append(node('span', 'cv-desc lair-setup-error', skillError));
    list.append(settingRow(label, retry));
  }
  else {
    // Global skills first, then the ones of the open project.
    const shown = [...(globalSupported() ? skills.filter(skill => skill.scope === 'global') : []), ...(pidNow ? skills.filter(skill => skill.scope !== 'global') : [])];
    if (shown.length) list.append(...shown.map(skillRow));
    else list.append(emptyRow(t('mcpSkills.none')));
  }
  const skillSection = section(t('mcpSkills.skill.heading'), list, skillActions);
  skillSection.id = 'skills-list';
  root.append(section(t('mcpSkills.mcp.heading'), mcpHost, mcpActions), skillSection, ...legacySections(local));
  // Before replacing parents of skill and MCP server and preset rows below, close any menu targeting their contents.
  closeContextMenuIn(container, '.ms-item-row, .mcp-server, .mcp-preset');
  container.replaceChildren(root);
  renderMcp(mcpHost);
  if (pendingFocusKey && !document.querySelector('.modal-overlay') && (!document.activeElement || document.activeElement === document.body || container.contains(document.activeElement))) {
    const next = Array.from(container.querySelectorAll<HTMLElement>('[data-ms-focus]')).find(item => item.dataset.msFocus === pendingFocusKey && !('disabled' in item && (item as HTMLInputElement).disabled));
    if (next) {
      next.focus({ preventScroll: true }); pendingFocusKey = '';
      if (pendingSelection && next instanceof HTMLInputElement) { try { next.setSelectionRange(...pendingSelection); } catch { /* Leave unsupported fields unchanged. */ } }
    }
    pendingSelection = null;
  }
  reloadIfNeeded(pidNow);
}

/** Refetch on project changes (visible) or new snapshots (silent) only during rendering, without new subscriptions or timers. */
function reloadIfNeeded(pid: string): void {
  if (loadingSkills) return;
  if (pid !== projectId) void loadSkills();
  else if (app.snapshot && app.snapshot !== loadedSnapshot) void loadSkills(true);
}

export function refreshMcpSkills(): void { skillsOffLoaded = false; projectId = '\u0000'; loadSeq++; loadingSkills = false; lastRenderKey = ''; }

export function wireMcpSkills(): void {
  wireMcp();
  // Register the installed skill row context menu only once.
  if (!unregisterSkillMenu) {
    unregisterSkillMenu = registerContextMenu({ selector: '.ms-row-list .ms-item-row[data-skill-row]', longPress: true, build: el => skillMenu(el) });
    unregisterMcpMenu = registerContextMenu({ selector: '.ms-mcp-more', build: () => mcpMenu() });
    window.addEventListener('pagehide', () => { unregisterSkillMenu?.(); unregisterSkillMenu = null; unregisterMcpMenu?.(); unregisterMcpMenu = null; offTransferPeers?.(); offTransferPeers = null; }, { once: true });
  }
  offTransferPeers ??= onTransferPeersChanged(refreshTransferButtons);

}
