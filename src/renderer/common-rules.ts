// Edit common rules and memory in settings. The request builder reports inclusion for the preview and conversation panel.
import { ENGINE_LABELS, RULE_SCOPES, type CommonRulesView, type EngineId, type RuleScope } from '../shared/contracts.js';
import { CREATABLE_PROJECT_RULES, COMMON_RULE_TITLE_LIMIT, type CommonRuleBlock, type InstructionPreview, type CommonRulesAction, type InstructionFile } from '../shared/rules-types.js';
import { t } from '../shared/i18n/settings.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { t as common } from '../shared/i18n/common.js';
import { confirmDialog, openModal, onModalDismiss, toast } from './modals.js';
import { instructionAccounts, isPublicEngine } from '../logic/engines.js';
import { PUBLIC_ENGINE_IDS } from '../shared/engine-release-data.js';
import { instructionKey as normalize } from '../logic/app-instructions.js';
import { engineIdOf } from './engine-label.js';
import { panelRow, panelSeg, setRowOpen } from './panel-kit.js';
import { beginTextPanel, showTextPanel, quietOpen, newChatMemoryOff, newChatWeb, textPanelCurrent } from './panels.js';

import { app, drafts, newChatText, focusedPane, newChoice, createAccountField, paneDest, paneSession, onLeaveFilePanel } from './state.js';
import { messageOf, node } from './util.js';
import { engineBrand, engineMarkColor } from './brand.js';
import { icon } from './icon-render.js';
import { closeContextMenuIn, openContextMenuFor, registerContextMenu, type MenuGroup } from './context-menu.js';
import { afterLeavingSettings, onSettingsPageVisibility, onSettingsShown, onSettingsClose, openSettings, settingsPageNow,
  settingsPageVisible, registerSettingsDraft, addReturnRecheck } from './panels.js';
import { mountMemory, unmountMemory, memoryEditing, memorySaving, setMemoryDestination } from './panels.js';

const el = (id: string) => document.getElementById(id)!;
const label = (which: RuleScope) => t(`settings.rules.scope.${which}`);
function accounts() {
  const snapshot = app.snapshot;
  return snapshot ? instructionAccounts(snapshot.engines, snapshot) : new Map<EngineId, string[]>();
}
const activeEngines = () => [...accounts().keys()];
// All engines covers every public engine in this release. Hide hidden engine names even in saved lists.
const targets = (saved: EngineId[]) => {
  const engines = saved.filter(isPublicEngine);
  return engines.length === PUBLIC_ENGINE_IDS.length ? t('settings.ai.allEngines') : engines.map(engine => ENGINE_LABELS[engine]).join(', ') || t('settings.ai.none');
};
const first = (text: string) => text.trim().split(/\n|(?<=[.!?。])\s/u, 1)[0].slice(0, 160);
const menu = new WeakMap<Element, () => MenuGroup[]>();
const activeId = () => {
  const pane = focusedPane();
  return pane.showingNew || pane.terminal ? undefined : pane.sessionId ?? undefined;
};
function chat(id?: string) {
  const pane = focusedPane();
  const session = id ? (paneSession(pane)?.id === id ? paneSession(pane) : app.snapshot?.sessions.find(item => item.id === id)) : null;
  if (session) return {
    id, title: session.title, engine: engineIdOf(session.engine), model: session.model, account: 'account' in session ? session.account : undefined,
    noFolder: session.noFolder, path: session.noFolder ? '' : session.projectPath, project: session.projectId, status: 'turns' in session ? session.turns.at(-1)?.status : session.status,
    off: 'memoryOff' in session && session.memoryOff, temporary: session.temporary,
  };
  const choice = newChoice(pane);
  const dest = paneDest(pane);
  return { id, title: t('settings.ai.defaults'), engine: choice.engine, model: choice.model, account: createAccountField(choice).account,
    noFolder: dest?.noFolder, path: dest?.noFolder ? '' : dest?.path || app.newChat.projectPath || '', project: dest?.projectId,
    status: undefined, off: newChatMemoryOff(), temporary: pane.newTemporary === true };
}

function readInstructions(info: ReturnType<typeof chat>, engine = info.engine) {
  return window.lair.commonRules({ kind: 'read', engine, ...(info.id ? { sessionId: info.id } : {
    newChat: { webOff: newChatWeb()?.off, projectId: info.project, projectPath: info.path, memoryOff: info.off, temporary: info.temporary,
      ...(engine === info.engine ? { account: info.account, model: info.model } : {}) },
  }) });
}

function button(text: string, cls: string, run: () => void) {
  const b = node('button', cls, text);
  b.type = 'button';
  b.addEventListener('click', run);
  return b;
}

function logo(engine?: EngineId) {
  const mark = node('span', 'sv2-avatar');
  if (engine) mark.style.setProperty('--ec', engineMarkColor(engine));
  mark.innerHTML = engine ? engineBrand(engine, 18) : icon('file-text', 18);
  return mark;
}

function segments(root: HTMLElement, values: string[], current: number, choose: (index: number) => void) {
  closeContextMenuIn(root);
  menu.set(root, () => [values.map((label, index) => ({ label, run: () => choose(index) }))]);
  root.replaceChildren(...values.map((title, index) => {
    const b = button(title, 'se-opt', () => choose(index));
    b.classList.toggle('active', current === index);
    b.setAttribute('aria-pressed', String(current === index));
    return b;
  }));
}

const small = 'btn sv2-btn is-small';
const projects = () => app.snapshot?.projects ?? [];
let folderId: string | undefined;

function estimate(text: string) {
  let units = 0;
  for (let i = 0; i < text.length; i++) units += text.charCodeAt(i) < 128 ? 1 : 4;
  return Math.ceil(units / 4);
}
function tokens(n: number) {
  return t('settings.ai.estimate', { n: n.toLocaleString() });
}
function engineChecks(current: EngineId[], change: (value: EngineId[]) => void, ids = activeEngines()) {
  const box = node('div', 'ai-checks');
  for (const engine of ids) {
    const label = node('label', 'sp-check');
    const check = node('input');
    check.type = 'checkbox';
    check.checked = current.includes(engine);
    check.onchange = () => {
      current = ids.filter(id => id === engine ? check.checked : current.includes(id));
      change(current);
    };
    label.append(check, ' ', ENGINE_LABELS[engine]);
    box.append(label);
  }
  return box;
}
function folderSelect(id: string | undefined, title: string, change: (id?: string) => void) {
  const select = node('select', 'sp-select');
  select.setAttribute('aria-label', t('settings.ai.folder'));
  select.add(new Option(title, ''));
  for (const project of projects()) select.add(new Option(project.name + ' · ' + project.path, project.id));
  if (id && !projects().some(item => item.id === id)) select.add(new Option(id, id));
  select.value = id ?? '';
  select.onchange = () => change(select.value || undefined);
  return select;
}

let scope: RuleScope = 'user';
let view: CommonRulesView | undefined;
type Scopes = CommonRulesView['scopes'];
let previewEngine: EngineId | undefined;
let pageId: string | undefined;
let visible = false;
let saving = false;
let draft: { index: number; block: CommonRuleBlock; base: CommonRulesView['scopes'][RuleScope] } | undefined;
let memory = false;
let memoryMounted = false;
let destination: Parameters<Parameters<typeof setMemoryDestination>[0]>[0] | undefined;
let generation = 0;

function dirty() {
  if (!draft) return false;
  const before = draft.base.blocks[draft.index];
  const next = draft.block;
  return !before || next.projectId !== before.projectId || next.text !== before.text || next.title !== before.title || next.enabled !== before.enabled
    || next.engines.length !== before.engines.length || next.engines.some((id, i) => id !== before.engines[i]);
}

function edit(index: number) {
  if (!view || saving || draft) return;
  const base = view.scopes[scope];
  const block = base.blocks[index] ?? { text: '', engines: activeEngines(), enabled: true, imported: false, projectId: folderId };
  draft = { index, block: { ...block }, base };
  drawRules();
  el('ai-rules').querySelector('textarea')?.focus();
}

async function save(remove: boolean) {
  const item = draft;
  if (!item || saving) return;
  if (item.base.revision !== view?.scopes[scope].revision) { toast(t('settings.rules.conflictNote')); return; }
  if (remove && !await confirmDialog({ title: t('settings.ai.remove'), body: item.block.title || first(item.block.text),
    confirmLabel: common('common.delete'), danger: true })) return;
  if (draft !== item || saving) return;
  const blocks = [...item.base.blocks];
  if (remove) blocks.splice(item.index, 1);
  else blocks[item.index] = item.block;
  saving = true;
  drawRules();
  try {
    const result = await window.lair.commonRules({ kind: 'save', scope, blocks, expectedRevision: item.base.revision });
    if (draft !== item) return;
    draft = undefined;
    view = result;
    saving = false;
    drawRules(t('settings.rules.saved'));
    refreshSettings();
    refreshPanel();
  } catch (reason) {
    saving = false;
    if (draft === item) {
      drawRules(messageOf(reason));
      refreshSettings();
    }
  } finally { saving = false; }
}

function editor(item: NonNullable<typeof draft>) {
  const { block, index, base } = item;
  const form = node('div', 'sp-ap-rename');
  const name = node('input', 'lair-input');
  name.value = block.title ?? '';
  name.maxLength = COMMON_RULE_TITLE_LIMIT;
  name.placeholder = t('settings.ai.name');
  name.setAttribute('aria-label', name.placeholder);
  const enabled = node('label', 'sp-check');
  const check = node('input');
  check.type = 'checkbox';
  check.checked = block.enabled;
  enabled.append(check, ' ', t('settings.ai.enabled'));
  const input = node('textarea', 'lair-rule-editor lair-common-editor');
  input.value = block.text;
  input.spellcheck = false;
  input.placeholder = t('settings.rules.placeholder');
  input.setAttribute('aria-label', t('settings.rules.editorAria', { scope: label(scope) }));
  const bar = node('div', 'lair-rule-editbar');
  const state = node('span', 'lair-rule-dirty');
  const commit = button(common('common.save'), 'btn btn-primary', () => { void save(false); });
  let previousPreview: InstructionPreview | undefined;
  const sourceKeys = new Set<string>();
  const otherRules = new Map<string, CommonRuleBlock[]>();
  for (const which of RULE_SCOPES) {
    for (const [i, other] of (view?.scopes[which].blocks ?? []).entries()) {
      if (which === scope && i === index || !other.enabled) continue;
      const key = normalize(other.text);
      const group = otherRules.get(key) ?? [];
      group.push(other);
      otherRules.set(key, group);
    }
  }
  const update = () => {
    const changed = dirty();
    if (previousPreview !== view?.preview) {
      previousPreview = view?.preview;
      sourceKeys.clear();
      for (const source of previousPreview?.sources ?? []) {
        sourceKeys.add(normalize(source.text));
        if (source.marked) sourceKeys.add(normalize(source.marked));
        if (source.outside) sourceKeys.add(normalize(source.outside));
      }
    }
    const key = normalize(block.text);
    const project = folderId ?? chat(pageId).project;
    const duplicate = key && block.enabled && ((block.engines.includes(selectedEngine()) && (!block.projectId || block.projectId === project) && sourceKeys.has(key))
      || otherRules.get(key)?.some(other => (!block.projectId || !other.projectId || block.projectId === other.projectId)
        && other.engines.some(id => block.engines.includes(id))));
    state.classList.toggle('sb-warn', Boolean(duplicate));
    state.textContent = [tokens(estimate(block.text)), duplicate && t('settings.ai.duplicate'), changed && t('settings.rules.dirty')].filter(Boolean).join(' · ');
    commit.disabled = base.revision !== view?.scopes[scope].revision || !changed || saving || !block.text.trim() || !block.engines.length;
  };
  name.oninput = () => { block.title = name.value || undefined; update(); };
  check.onchange = () => { block.enabled = check.checked; update(); };
  input.oninput = () => { block.text = input.value; update(); };
  const cancel = button(common('common.cancel'), 'btn btn-ghost', () => { draft = undefined; if (view) drawRules(); else refreshSettings(); });
  if (base.blocks[index]) bar.append(button(common('common.delete'), 'btn btn-ghost', () => { void save(true); }));
  bar.append(state, cancel, commit);
  const fields = node('div', 'sp-ap-actions');
  fields.append(name, enabled);
  if (view?.preview?.sources) fields.append(folderSelect(block.projectId, t('settings.ai.allFolders'), id => { block.projectId = id; update(); }));
  form.append(fields, engineChecks(block.engines, engines => { block.engines = engines; update(); }), input, bar);
  update();
  if (saving) for (const control of form.querySelectorAll<HTMLInputElement>('input,button,select,textarea')) control.disabled = true;
  return form;
}

function drawRules(status = '') {
  if (!view) return;
  const root = el('ai-rules');
  closeContextMenuIn(root);
  const head = node('div', 'cv-section-head');
  const select = node('select', 'sp-select');
  select.setAttribute('aria-label', t('settings.rules.scopeAria'));
  for (const which of RULE_SCOPES) select.add(new Option(label(which), which, false, scope === which));
  select.disabled = Boolean(draft);
  select.onchange = () => { scope = select.value as RuleScope; drawRules(); };
  head.append(node('h3', '', t('settings.ai.mine')), select);
  const card = node('div', 'sp-card eng-detail-list sv2-card');
  const list = node('div', 'eng-acct-list');
  list.setAttribute('role', 'list');
  const stale = draft && draft.base.revision !== view.scopes[scope].revision;
  const blocks = [...(stale ? view.scopes[scope] : draft?.base ?? view.scopes[scope]).blocks];
  if (draft && !stale && !blocks[draft.index]) blocks.push(draft.block);
  const duplicates = new Set(view.preview?.duplicates?.[scope]);
  const folderNames = new Map(projects().map(project => [project.id, project.name]));
  const chatNames = new Map(app.snapshot?.sessions.map(session => [session.id, session.title]));
  const marked = new Map(view.preview?.sources?.filter(file => file.marked).sort(tidyLast).map(file => [normalize(file.marked!), file]));
  blocks.forEach((block, i) => {
    const row = node('div', 'sp-ap-row eng-acct-row');
    row.setAttribute('role', 'listitem');
    row.tabIndex = 0;
    const main = node('div', 'sp-ap-row-main eng-acct-main');
    const meta = node('div', 'sp-ap-meta eng-acct-meta');
    const title = node('div', 'sp-ap-title eng-acct-title');
    const duplicate = duplicates.has(i);
    const copy = duplicate && marked.get(normalize(block.text));
    title.append(node('span', 'eng-acct-name ai-first', block.title || first(normalize(block.text)) || t('settings.ai.add')));
    const sub = node('div', 'sp-ap-sub eng-acct-sub');
    if (!block.enabled) sub.append(node('span', 'eng-acct-state is-muted', t('settings.ai.off')));
    sub.append(node('span', '', targets(block.engines)));
    if (block.projectId) sub.append(node('span', '', folderNames.get(block.projectId) ?? block.projectId));
    if (block.imported || /^<!-- from [^\n]+ -->\r?\n/.test(block.text) || (copy && block.imported === undefined && !block.title && !block.sourceSessionId && block.engines.length === 1 && block.engines[0] === 'codex')) sub.append(node('span', '', t('settings.ai.imported')));
    if (block.sourceSessionId) sub.append(node('span', '', t('settings.ai.byAi', {
      chat: chatNames.get(block.sourceSessionId) || block.sourceSessionId })));
    // Copies written to files by earlier Lair versions are not user duplicates.
    if (duplicate) sub.append(node('span', 'sb-warn', t(copy ? 'settings.ai.leftover' : 'settings.ai.duplicate')));
    if (block.text) sub.append(node('span', '', tokens(estimate(block.text))));
    if (block.title && block.text) sub.append(node('span', 'ai-first', first(block.text)));
    meta.append(title, sub);
    const actions = node('div', 'sp-ap-actions eng-acct-actions');
    const run = () => edit(i);
    const b = button(common('common.edit'), 'btn sv2-btn is-small is-quiet', run);
    b.disabled = Boolean(draft);
    b.setAttribute('aria-expanded', String(draft?.index === i));
    const tidy = copy && copy.canTidy && !draft ? () => { void resolveCopy(copy, block, i); } : undefined;
    if (tidy) actions.append(button(t('settings.ai.tidy'), small, tidy));
    actions.append(b);
    main.append(logo(block.engines.length === 1 ? block.engines[0] : undefined), meta, actions);
    row.append(main);
    if (!stale && draft?.index === i) row.append(editor(draft));
    menu.set(row, () => [[...(tidy ? [{ label: t('settings.ai.tidy'), run: tidy }] : []), { label: common('common.edit'), icon: 'pencil-simple', disabled: draft ? t('settings.ai.editor') : undefined, run }]]);
    list.append(row);
  });
  if (draft && stale) list.append(editor(draft));
  const foot = node('div', 'sv2-foot');
  const add = button(t('settings.ai.added'), 'sv2-link', () => edit(blocks.length));
  add.disabled = Boolean(draft);
  foot.append(node('span', '', t('settings.rules.intro')), add, button(t('settings.ai.view'), 'sv2-link', () => {
    const id = pageId;
    afterLeavingSettings(() => openInstructions(el('settings-btn'), id));
  }));
  const note = node('p', 'lair-rule-status', status);
  note.id = 'ai-status';
  note.setAttribute('role', 'status');
  card.append(list, foot);
  root.replaceChildren(head, note, card);
}

type Save = Extract<CommonRulesAction, { kind: 'save' }>;
const selectedEngine = () => previewEngine ?? chat(pageId).engine;
function fileTarget(engine: EngineId, path: string, version: string | null) {
  const info = chat(pageId);
  const ids = accounts().get(engine);
  const account = info.engine === engine && ids?.includes(info.account ?? 'default') ? info.account ?? 'default' : ids?.[0];
  return { engine, path, version, account };
}
async function applyChange(change: Pick<Save, 'link' | 'file'>, expectedRevision: number, targetScope: RuleScope = 'user') {
  await window.lair.commonRules({ kind: 'save', scope: targetScope, expectedRevision, ...change });
  refreshSettings();
  refreshPanel();
}
async function resolveCopy(copy: InstructionFile, block: CommonRuleBlock, blockIndex: number, targetScope = scope) {
  const revision = view!.scopes[targetScope].revision;
  const projectId = copy.scope === 'workspace' ? folderId ?? chat(pageId).project : undefined;
  const file = fileTarget(selectedEngine(), copy.path, copy.version);
  // Send common rules with every request. Never offer to keep file copies because linked or shared files can leak them to other engines.
  const content = node('div', 'ai-options');
  content.append(node('p', 'lair-rules-note', t('settings.ai.leftoverHelp')),
    node('p', 'lair-rules-note', t('settings.ai.affects', { engines: targets(block.engines) })));
  if (await confirmDialog({ title: t('settings.ai.tidy'), body: copy.realPath, content, confirmLabel: t('settings.ai.tidy') })) {
    try { await applyChange({ file: { ...file, projectId, realPath: copy.realPath, keep: 'rule', blockIndex } }, revision, targetScope); }
    catch (error) { toast(messageOf(error)); refreshSettings(); }
  }
}
let fileDraft: { dirty: () => boolean; discard: () => void; saving: () => boolean } | undefined;
function editFile(path: string, text: string, saveText?: (value: string) => Promise<void>) {
  const overlay = node('div', 'modal-overlay');
  const modal = node('div', 'modal ai-file');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', path);
  const input = node('textarea', 'lair-rule-editor');
  input.value = text;
  input.spellcheck = false;
  const status = node('p', 'lair-rule-status');
  input.readOnly = !saveText;
  const discard = () => { overlay.remove(); release(); fileDraft = undefined; };
  const changed = () => Boolean(saveText && input.value !== text);
  const close = async () => {
    if (input.disabled) return;
    if (!changed() || await confirmDialog({ title: t('settings.rules.discardTitle'), body: path, confirmLabel: common('common.delete'), danger: true })) discard();
  };
  fileDraft = { dirty: changed, discard, saving: () => input.disabled };
  const actions = node('div', 'modal-buttons');
  const commit = button(common('common.save'), 'btn btn-primary', async () => {
    input.disabled = cancel.disabled = commit.disabled = true;
    try {
      await saveText!(input.value);
      discard();
    } catch (error) {
      status.textContent = messageOf(error);
      input.disabled = cancel.disabled = commit.disabled = false;
    }
  });
  const cancel = button(common(saveText ? 'common.cancel' : 'common.close'), 'btn btn-ghost', close);
  actions.append(cancel);
  if (saveText) actions.append(commit);
  modal.append(node('div', 'modal-title', path), input, status, actions);
  overlay.append(modal);
  document.body.append(overlay);
  const release = openModal(overlay, modal, input);
  onModalDismiss(overlay, close);
  overlay.onkeydown = event => {
    if (event.key === 'Escape') { event.stopPropagation(); close(); }
    if (saveText && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); commit.click(); }
  };
}
async function connect(engine: EngineId, preview: InstructionPreview) {
  const revision = view!.scopes.user.revision;
  const content = node('div', 'ai-options');
  const path = node('input', 'modal-input');
  path.setAttribute('aria-label', t('settings.ai.linkPath'));
  path.value = preview.link ?? preview.defaultPath;
  let engines = [engine];
  content.append(path, engineChecks(engines, ids => { engines = ids; }, preview.linkEngines));
  if (!await confirmDialog({ title: t('settings.ai.connect'), body: t('settings.ai.linkHelp'), content, confirmLabel: common('common.save') })) return;
  if (!engines.length || !path.value.trim()) return;
  await applyChange({ link: { path: path.value.trim(), engines } }, revision);
}
async function projectFile(projectId: string, name: typeof CREATABLE_PROJECT_RULES[number]) {
  const { view: file } = await window.lair.projectRules({ kind: 'read', projectId, name });
  if (file?.text === undefined || !file.version) throw new Error(file?.lock ? wireLocal(file.lockI18n, file.lock) : t('settings.ai.noFile'));
  if (!file.noticeI18n || !file.editable) return editFile(file.path, file.text);
  const version = file.version;
  editFile(file.path, name !== 'CLAUDE.md' ? file.text : '@AGENTS.md\n', async text => {
    const { save } = await window.lair.projectRules({ kind: 'write', projectId, name, text, version });
    if (save?.kind !== 'saved') throw new Error(t('settings.rules.conflictNote'));
    refreshSettings();
    refreshPanel();
  });
}

const layerNames = ['base', 'globalFile', 'projectFile', 'mine', 'memory', 'message'] as const;
type LayerName = typeof layerNames[number];
type Layer = {
  name: LayerName; n: number; title: string; sub: string; files: InstructionFile[];
  text: string; count: number; duplicate: boolean;
};
const joinText = (...parts: (string | undefined)[]) => parts.filter(Boolean).join('\n\n');
const totalCount = (layers: Layer[]) => layers.reduce((sum, item) => sum + item.count, 0);
const percent = (item: Layer, total: number) => total ? Math.round(item.count * 100 / total) : 0;
const large = (item: Layer) => item.count > 10000;
const flags = (item: Layer) => [large(item) && t('settings.ai.big'), item.duplicate && t('settings.ai.duplicate')].filter(Boolean).join(' · ');
const issueCount = (layers: Layer[]) => layers.reduce((sum, item) => sum + Number(large(item)) + Number(item.duplicate), 0);
const messageText = (id?: string) => id ? drafts.get(id)?.text ?? '' : newChatText(focusedPane());

function instructionLayers(preview: InstructionPreview, scopes: Scopes | undefined, message: string) {
  const seen = new Set<string>();
  const seenFiles = new Set<string>();
  const layers = layerNames.map((name, index): Layer => {
    const files = name === 'globalFile' || name === 'projectFile'
      ? preview.sources.filter(file => file.scope === (name === 'globalFile' ? 'user' : 'workspace')) : [];
    // Expand section 1 using the full outgoing text, but count only its own contribution for size and duplicates.
    const text = name === 'base' ? joinText(preview.base, preview.answer)
      : name === 'mine' ? preview.ruleText ?? '' : name === 'memory' ? preview.memoryText ?? ''
      : name === 'message' ? message : files.filter(file => !file.omitted).map(file => file.text).join('\n\n');
    const key = normalize(text);
    let duplicate = Boolean(key && seen.has(key)) || (name === 'mine' && RULE_SCOPES.some(which => preview.duplicates[which].some(index => !leftoverCopy(preview, scopes, which, index))));
    if (key && name !== 'message') seen.add(key);
    for (const file of files) {
      if (file.omitted) { duplicate = true; continue; }
      const body = normalize(file.text);
      if (body && seenFiles.has(body)) duplicate = true;
      if (body) seenFiles.add(body);
    }
    let sub = '';
    if (name === 'base') sub = t('settings.ai.baseHint');
    else if (name === 'message') sub = t('settings.ai.inputHint');
    else if (name === 'mine') sub = t('settings.ai.ruleCount', { n: RULE_SCOPES.reduce((n, which) => n + preview.included[which].length + preview.duplicates[which].length, 0) });
    else if (name === 'memory') {
      if (preview.reused) sub = t('settings.ai.previous');
      else if (!preview.memoryExcluded) {
        sub = (['global', 'project', 'session'] as const).map(scope => {
          const n = preview.memories.filter(item => item.scope === scope).length;
          return n ? t(`settings.ai.${scope}`) + ' ' + n : '';
        }).filter(Boolean).join(' · ');
      }
    } else sub = files.map(file => file.path).join(' · ');
    return { name, n: index + 1, title: name === 'memory' ? t('settings.ai.memoryLayer') : t(`settings.ai.${name}`), sub: sub || t('settings.ai.absent'), files, text, count: estimate(text), duplicate };
  });
  return { layers, seen };
}

function updateBar(bar: HTMLElement, item: Layer) {
  bar.hidden = !item.count;
  bar.classList.toggle('is-warn', large(item));
  bar.style.flexGrow = String(item.count);
  bar.title = item.n + '. ' + item.title + ' · ' + tokens(item.count);
}

function gauge(layers: Layer[]) {
  const stack = node('div');
  stack.dataset.stack = '';
  for (const item of layers) {
    const bar = node('div', 'status-gauge-bar');
    updateBar(bar, item);
    bar.append(node('i'));
    stack.append(bar);
  }
  return stack;
}

// List files in engine read order and Lair text in engineRequestText order, from prefix through connections, rules and memory to suffix.
// Show the section 1 suffix (including reply language) and directly connected section 2 only once each at their actual positions.
function mergedText(preview: InstructionPreview, layers: Layer[]) {
  const root = node('div', 'ai-merged');
  const [base, global, project, mine, memory, message] = layers;
  const parts: { item: Layer; text: string }[] = [];
  function add(item: Layer, text = '') {
    // Group consecutive text with the same number when only empty section headings intervene.
    if (text) for (let i = parts.length - 1; i >= 0; i--) {
      const last = parts[i];
      if (last.item === item) { last.text = joinText(last.text, text); return; }
      if (last.text) break;
    }
    parts.push({ item, text });
  }
  const native = global.files.filter(file => !file.linked && !file.omitted);
  const linked = global.files.find(file => file.linked && !file.omitted);
  if (preview.base || !preview.answer) add(base, preview.base);
  if (native.length || !linked) add(global, native.map(file => file.text).join('\n\n'));
  add(project, project.text);
  if (linked) add(global, linked.text);
  add(mine, mine.text);
  add(memory, memory.text);
  if (preview.answer) add(base, preview.answer);
  add(message, message.text);
  for (const { item, text } of parts) {
    const group = node('section');
    group.dataset.layer = String(item.n);
    const head = node('div', 'pk-group');
    head.append(node('span', '', item.n + '. ' + item.title), node('span', 'pk-usage', tokens(estimate(text))));
    group.append(head);
    if (text) group.append(node('pre', '', text));
    root.append(group);
  }
  return root;
}

function fileLabel(file: InstructionFile) {
  return file.path === file.realPath ? file.path : file.path + ' → ' + file.realPath;
}

function viewFiles(item: Layer, id: string | undefined, opener: HTMLElement) {
  const title = item.files.length === 1 ? item.files[0].path : item.title;
  void showTextPanel(title, { sessionId: id, sourceLabel: item.title }, opener, '', async () => ({
    nodes: item.files.flatMap<HTMLElement>(file => {
      const note = node('p', 'lair-rules-note', fileLabel(file));
      return [note, node('pre', 'lair-preview-text', file.fileText ?? file.text)];
    }),
  }), t('settings.ai.noFile'));
}

function reveal(target: HTMLElement) {
  target.scrollIntoView({ block: 'start' });
  target.querySelector<HTMLElement>('summary, .se-opt.active')?.focus({ preventScroll: true });
}

function goToEditor(showMemory: boolean, which?: RuleScope) {
  if (which && !draft && which !== scope) { scope = which; drawRules(); }
  tabs(showMemory);
  reveal(el('ai-tabs'));
}

function fileSections(text: string) {
  const list = node('ul', 'lair-rules-files');
  const sections = text.split(/(?=^#{1,2}[ \t]+\S)/m);
  const total = estimate(text);
  for (const part of sections) {
    if (!part.trim()) continue;
    const row = node('li', 'lair-rules-file');
    const count = estimate(part);
    row.append(node('span', 'pk-meta', Math.round(count * 100 / total) + '%'), node('span', 'lair-rules-tokens', tokens(count)),
      node('span', 'pk-name', first(part).replace(/^#+\s*/, '')));
    list.append(row);
  }
  return list;
}

function layerDetails(item: Layer, preview: InstructionPreview, engine: EngineId, expanded: boolean) {
  const { name, files } = item;
  const row = node('details', 'ai-layer sv2-collapse');
  row.dataset.layer = String(item.n);
  const head = node('summary');
  const title = node('span', 'pk-name-line');
  title.append(node('span', 'pk-meta', String(item.n)), node('strong', 'pk-name', item.title), node('span', 'sb-muted', item.sub));
  const counts = node('span', 'pk-name-line');
  if (flags(item)) counts.append(node('span', 'pk-meta sb-warn', flags(item)));
  counts.append(node('span', 'pk-meta', tokens(item.count)));
  head.append(title, counts);
  const body = node('div', 'ai-detail');
  const actions = node('div', 'pk-name-line');
  actions.dataset.detailActions = '';
  const entries: MenuGroup = [];
  function add(label: string, run: () => void | Promise<void>, target = actions) {
    const execute = () => { void Promise.resolve().then(run).catch(error => toast(messageOf(error))); };
    target.append(button(label, small, execute));
    entries.push({ label, run: execute });
  }
  if (name === 'base') {
    body.append(node('p', 'sp-desc', t('settings.ai.baseDetail')));
    add(common('common.copy'), async () => {
      await window.lair.copyText(preview.text);
      toast(common('common.copied'));
    });
    add(t('settings.ai.source'), async () => {
      await window.lair.terminal.openLink('https://github.com/elitekid/lair/blob/main/src/logic/app-instructions.ts');
    });
  }
  const notes: HTMLElement[] = [];
  for (const file of files) {
    const path = fileLabel(file);
    const note = node('div', 'lair-rules-note', (name === 'globalFile' ? t(file.linked ? 'settings.ai.linked' : 'settings.ai.native') + ' · ' : '') + path);
    if (file.omitted) note.append(' · ' + t('settings.ai.duplicate') + ' · ' + t('settings.ai.missing'));
    if (name === 'globalFile') {
      const revision = view!.scopes.user.revision;
      const target = fileTarget(engine, file.path, file.version);
      add(common('common.open'), () => editFile(path, file.fileText ?? file.text), note);
      add(common('common.edit'), () => editFile(path, file.fileText ?? file.text, text => applyChange({ file: { ...target, realPath: file.realPath, text } }, revision)), note);
    }
    notes.push(note);
    body.append(note);
  }
  if (name === 'globalFile') {
    if (files.some(file => file.linked && !file.omitted) && preview.sources.some(file => file.scope === 'workspace' && !file.omitted)) {
      body.append(node('p', 'lair-rules-note', t('settings.ai.linkOrder')));
    }
    const revision = view!.scopes.user.revision;
    if (!preview.linkEngines || preview.linkEngines.includes(engine)) add(t(preview.link ? 'settings.ai.changeLink' : 'settings.ai.connect'), () => connect(engine, preview));
    if (preview.link) add(t('settings.ai.disconnect'), () => applyChange({ link: { engines: [engine], path: '' } }, revision));
    const path = preview.link ?? preview.globalPath;
    if (!files.length || preview.link && !files.some(file => file.path === path || file.realPath === path)) {
      if (preview.link) body.append(node('p', 'lair-rules-note', t('settings.ai.noFile') + ' · ' + path));
      if (preview.link || preview.globalPath !== preview.defaultPath) {
        const target = { ...fileTarget(engine, path, null), realPath: preview.creationPath ?? path };
        add(t('settings.ai.create'), () => editFile(path, '', text => applyChange({ file: { ...target, text } }, revision)));
      }
    }
  }
  if (name === 'projectFile') {
    const projectId = folderId ?? projects().find(project => project.path === chat(pageId).path)?.id;
    if (files.length) add(t('settings.ai.openFile'), () => {
      const id = pageId;
      afterLeavingSettings(() => viewFiles(item, id, el('settings-btn')));
    });
    if (projectId) for (const file of CREATABLE_PROJECT_RULES) {
      if (file === 'CLAUDE.md' ? engine !== 'claude' : engine === 'gemini') continue;
      add(file, () => projectFile(projectId, file));
    }
  }
  if (name === 'mine' && item.duplicate) body.append(node('p', 'lair-rules-note', t('settings.ai.resolveHelp')));
  if (name === 'memory' && preview.reused) body.append(node('p', 'lair-rules-note', t('settings.ai.reused')));
  if (name === 'mine' || name === 'memory') add(common('common.edit'), () => goToEditor(name === 'memory'));
  row.append(head, body, actions);
  const paint = () => {
    if (!row.open || body.querySelector('pre')) return;
    if (files.length) {
      for (const [index, file] of files.entries()) {
        if (file.omitted || !file.text) continue;
        const note = notes[index];
        const pre = node('pre', '', file.text);
        note.after(pre);
        if (name === 'projectFile' && large(item)) pre.before(fileSections(file.text));
      }
    } else {
      const text = name === 'base' ? preview.text : item.text;
      if (text) body.append(node('pre', '', text));
    }
  };
  row.ontoggle = paint;
  row.open = expanded;
  if (expanded) paint();
  menu.set(row, () => [[{ label: t(row.open ? 'settings.ai.collapse' : 'settings.ai.expand'), run: () => { row.open = !row.open; } }, ...entries]]);
  return row;
}

/** When multiple files contain a copy, put removable copies last so the Map retains a removable file. */
const tidyLast = (a: { canTidy?: boolean }, b: { canTidy?: boolean }) => Number(Boolean(a.canTidy)) - Number(Boolean(b.canTidy));

/** Is the duplicate rule a managed copy written to the file by an earlier Lair version? */
function leftoverCopy(preview: InstructionPreview, scopes: Scopes | undefined, which: RuleScope, index: number) {
  const block = scopes?.[which].blocks[index];
  return Boolean(block && preview.sources.some(file => file.marked && normalize(file.marked) === normalize(block.text)));
}

function markedDuplicate(preview: InstructionPreview) {
  const marked = new Map(preview.sources.filter(file => file.marked).sort(tidyLast).map(file => [normalize(file.marked!), file]));
  for (const which of RULE_SCOPES) {
    for (const index of preview.duplicates[which]) {
      const block = view?.scopes[which].blocks[index];
      const file = block && marked.get(normalize(block.text));
      if (file && block) return { file, block, index, which };
    }
  }
}

function settingsLayers(preview: InstructionPreview, engine: EngineId) {
  if (!preview.sources) return node('pre', 'lair-preview-text', [preview.text, ...preview.files].join('\n'));
  const { layers } = instructionLayers(preview, view?.scopes, folderId ? '' : messageText(pageId));
  const total = totalCount(layers);
  const root = node('div', 'ai-stack');
  const card = node('div', 'sp-card sv2-card');
  card.dataset.summary = '';
  const head = node('div', 'sv2-head');
  const label = node('div');
  label.append(node('div', 'pk-meta', layers[5].count ? t('settings.ai.preview') : t('settings.ai.before')), node('div', 'sv-page-title', tokens(total)));
  const controls = node('div', 'sv2-head-actions');
  const count = issueCount(layers) + Number(Boolean(markedDuplicate(preview)));
  const merged = node('div');
  merged.hidden = true;
  const toggle = () => {
    merged.hidden = !merged.hidden;
    if (!merged.hidden && !merged.childElementCount) merged.append(mergedText(preview, layers));
    show.setAttribute('aria-expanded', String(!merged.hidden));
    show.textContent = t(merged.hidden ? 'settings.ai.combined' : 'settings.ai.collapse');
  };
  const show = button(t('settings.ai.combined'), small + ' is-quiet', toggle);
  show.setAttribute('aria-expanded', 'false');
  if (el('ai-preview').querySelector('[data-summary] button[aria-expanded="true"]')) toggle();
  controls.append(node('span', 'pk-meta ' + (count ? 'sb-warn' : 'sb-muted'), t('settings.ai.check', { n: count })), show);
  head.append(label, controls);
  const list = node('ul', 'lair-rules-files');
  card.append(head, gauge(layers), list, merged);
  menu.set(card, () => [[{ label: show.textContent!, run: toggle }]]);
  const issues = node('div');
  issues.dataset.issues = '';
  const order = node('section', 'cv-section');
  order.dataset.order = '';
  const help = node('div', 'sv2-section-head');
  help.append(node('h3', '', t('settings.ai.order')), node('span', 'pk-meta', t('settings.ai.orderHint')));
  order.append(help);
  for (const item of layers) {
    const row = node('li', 'lair-rules-file');
    row.append(node('span', 'pk-meta', String(item.n)), node('span', 'lair-rules-tokens', tokens(item.count)), node('span', 'pk-name', item.title));
    if (flags(item)) row.append(node('span', 'pk-meta sb-warn', flags(item)));
    row.append(node('span', 'pk-meta', percent(item, total) + '%'));
    list.append(row);
    const wasOpen = el('ai-preview').querySelector(`.ai-layer[data-layer="${item.n}"][open]`);
    const detail = layerDetails(item, preview, engine, Boolean(wasOpen));
    order.append(detail);
    const expand = () => { detail.open = true; reveal(detail); };
    const fix = () => {
      if (item.name === 'mine') goToEditor(false, RULE_SCOPES.find(which => preview.duplicates[which].length));
      else if (item.name === 'memory') goToEditor(true);
      else if (item.name === 'message') afterLeavingSettings(() => el('prompt-input').focus());
      else expand();
    };
    function issue(title: string, description: string, action: string, run: () => void) {
      const article = node('article');
      const line = node('div', 'sv2-head');
      const actions = node('div', 'sv2-head-actions');
      const entries: MenuGroup = [{ label: action, run }];
      actions.append(button(action, small, run));
      if (item.files.length) {
        const open = () => {
          const id = pageId;
          afterLeavingSettings(() => viewFiles(item, id, el('settings-btn')));
        };
        actions.append(button(t('settings.ai.openFile'), small + ' is-quiet', open));
        entries.push({ label: t('settings.ai.openFile'), run: open });
      }
      line.append(node('strong', 'sb-text sb-warn', item.n + '. ' + item.title + ' · ' + title), actions);
      article.append(line, node('p', 'lair-rules-note', description));
      menu.set(article, () => [entries]);
      issues.append(article);
    }
    if (large(item)) issue(t('settings.ai.big') + ' · ' + t('settings.ai.share', { n: percent(item, total) }),
      item.sub + ' · ' + tokens(item.count), t(item.name === 'projectFile' ? 'settings.ai.sizes' : 'settings.ai.fix'), fix);
    const copy = item.name === 'mine' && markedDuplicate(preview);
    if (copy) {
      if (!copy.file.canTidy) issue(t('settings.ai.leftover'), copy.file.path + ' · ' + t('settings.ai.leftoverLinked'), t('settings.ai.fix'), fix);
      else issue(t('settings.ai.leftover'), copy.file.path + ' · ' + t('settings.ai.leftoverHelp'), t('settings.ai.tidy'), () => {
        if (draft || view?.preview !== preview) { fix(); return; }
        void resolveCopy(copy.file, copy.block, copy.index, copy.which);
      });
    }
    if (item.duplicate) issue(t('settings.ai.duplicate'), item.name === 'mine' ? t('settings.ai.resolveHelp') : item.sub, t('settings.ai.fix'), fix);
  }
  root.append(card, issues, order, node('p', 'lair-rules-note', t('settings.ai.help')));
  return root;
}

function drawPreview(preview: InstructionPreview, engine: EngineId) {
  const root = el('ai-preview');
  closeContextMenuIn(root);
  const picker = node('div', 'ai-pick');
  const engines = node('div', 'sp-seg ux-seg');
  const ids = activeEngines();
  segments(engines, ids.map(id => ENGINE_LABELS[id]), ids.indexOf(engine), index => {
    previewEngine = ids[index];
    refreshSettings();
  });
  const info = chat(pageId);
  const title = info.noFolder ? t('settings.ai.noFolderChat', { chat: info.title }) : info.title;
  picker.append(engines, folderSelect(folderId, title, id => {
    if (memoryMounted && (memoryEditing() || memorySaving())) {
      const select = picker.querySelector('select')!;
      select.value = folderId ?? '';
      toast(t('settings.rules.dirty'));
      return;
    }
    folderId = id;
    if (memoryMounted) { unmountMemory(); memoryMounted = false; tabs(memory); }
    refreshSettings();
  }));
  root.replaceChildren(picker, settingsLayers(preview, engine));
  followJump();
}

function refreshSettings() {
  if (!visible || app.backendUnavailable || saving) return;
  const token = ++generation;
  const info = chat(pageId);
  const folder = projects().find(project => project.id === folderId);
  const active = accounts();
  const engine = previewEngine && active.has(previewEngine) ? previewEngine : active.has(info.engine) ? info.engine : [...active.keys()][0];
  if (!engine) {
    previewEngine = view = undefined;
    closeContextMenuIn(el('ai-preview'));
    closeContextMenuIn(el('ai-rules'));
    el('ai-preview').replaceChildren(node('p', 'lair-rules-note', t('settings.ai.none')));
    el('ai-rules').replaceChildren();
    if (draft) el('ai-rules').append(editor(draft));
    followJump();
    return;
  }
  previewEngine = engine;
  const target = engine === info.engine && !active.get(engine)?.includes(info.account ?? 'default')
    ? { ...info, id: undefined, account: active.get(engine)?.[0] } : info;
  void readInstructions(folder ? { ...target, id: undefined, project: folder.id, path: folder.path, temporary: undefined, off: false } : target, engine).then(next => {
    if (token !== generation || !visible || saving) return;
    const changed = !view || view.scopes[scope].revision !== next.scopes[scope].revision
      || JSON.stringify(view.preview?.duplicates) !== JSON.stringify(next.preview?.duplicates)
      || view.preview?.sources?.length !== next.preview?.sources?.length
      || view.preview?.sources?.some((file, index) => {
        const current = next.preview?.sources?.[index];
        return file.version !== current?.version || file.canTidy !== current.canTidy || file.path !== current.path || file.realPath !== current.realPath;
      });
    view = next;
    if (changed && (!draft || draft.base.revision !== next.scopes[scope].revision)) drawRules();
    if (draft && draft.base.revision !== view.scopes[scope].revision) el('ai-status').textContent = t('settings.rules.conflictNote');
    if (next.preview) drawPreview(next.preview, engine);
  }).catch(reason => {
    if (token !== generation || !visible) return;
    const retry = button(t('settings.ai.refresh'), 'sv2-link', refreshSettings);
    closeContextMenuIn(el('ai-preview'));
    el('ai-preview').replaceChildren(node('p', 'lair-rule-status', messageOf(reason)), retry);
    if (jump !== 'base') followJump();
    if (!view) el('ai-rules').replaceChildren();
  });
}

function tabs(showMemory: boolean) {
  memory = showMemory;
  segments(el('ai-tabs'), [t('settings.ai.mine'), t('settings.ai.memory')], memory ? 1 : 0, index => tabs(index === 1));
  el('ai-memory').hidden = !memory;
  el('ai-rules').hidden = memory;
  if (memory && !memoryMounted) {
    memoryMounted = true;
    void mountMemory(destination?.opener ?? el('settings-btn'), pageId, destination?.status, destination?.toSession, folderId ?? chat(pageId).project);
    destination = undefined;
  }
}

type SettingsJump = 'base' | 'mine' | 'memory';
let jump: SettingsJump | undefined;

function showSettings(id: string | undefined, target?: SettingsJump) {
  if (memoryMounted && (memoryEditing() || memorySaving())) {
    destination = undefined;
    toast(t('settings.rules.dirty'));
    return;
  }
  if (memoryMounted) { unmountMemory(); memoryMounted = false; }
  folderId = previewEngine = undefined;
  pageId = id;
  jump = target;
  memory = target === 'memory';
  if (visible) { tabs(memory); refreshSettings(); }
  else openSettings({ page: 'ai-instructions' });
}

function visitMemory(place: NonNullable<typeof destination>) {
  destination = place;
  showSettings(place.sessionId, 'memory');
}

function followJump() {
  if (!jump) return;
  const base = jump === 'base';
  jump = undefined;
  const target = base ? el('ai-preview').querySelector<HTMLDetailsElement>('.ai-layer[data-layer="1"]') : el('ai-tabs');
  if (target instanceof HTMLDetailsElement) target.open = true;
  if (target) reveal(target);
}

type Panel = {
  expanded: Set<number>;
  updateMessage?: () => void; ticket: number; id?: string; active?: string; request: number; combined: boolean;
  root: HTMLElement; body: HTMLElement; crumbs: HTMLElement; release: () => void;
};
let panel: Panel | undefined;

function current(p: Panel) {
  return panel === p && app.panel === 'file' && textPanelCurrent(p.ticket) && p.root.isConnected;
}

function drawPanel(p: Panel, preview: InstructionPreview, scopes: Scopes) {
  if (!preview.sources) {
    p.body.replaceChildren(node('pre', 'lair-preview-text', [preview.text, ...preview.files].join('\n')));
    return;
  }
  const { layers, seen } = instructionLayers(preview, scopes, messageText(p.id));
  const message = layers[5];
  const summary = node('div', 'ai-overview');
  const meter = node('div', 'status-gauge');
  const top = node('div', 'status-gauge-top');
  const caption = node('span');
  const sum = node('span');
  top.append(caption, sum);
  const stack = gauge(layers);
  meter.append(top, stack);
  if (!preview.memoryExcluded && preview.memoryText || preview.reused) meter.append(node('div', 'status-gauge-sub', t('settings.ai.memoryHint')));
  const warning = node('p', 'lair-rules-note sb-warn');
  const list = node('ul', 'pk-rows');
  const metas = layers.map(item => {
    const meta = node('span', 'pk-meta');
    const file = item.files.length > 0;
    const canOpen = file || item.name === 'base' || item.name === 'mine' || item.name === 'memory';
    const open = !canOpen ? undefined : (row: HTMLElement) => {
      if (!current(p)) return;
      if (file) {
        p.release();
        viewFiles(item, p.id, el('file-btn') ?? document.body);
      } else if (item.name === 'memory') visitMemory({ opener: row, sessionId: p.id, toSession: true });
      else if (item.name === 'mine' || item.name === 'base') showSettings(p.id, item.name);
    };
    const toggle = () => {
      const detail = row.querySelector('.pk-open');
      setRowOpen(row, !detail);
      if (detail) { p.expanded.delete(item.n); detail.remove(); return; }
      p.expanded.add(item.n);
      const body = node('div', 'pk-open ai-detail');
      body.append(node('pre', '', (item.name === 'base' ? preview.text : item.text) || t('settings.ai.absent')));
      row.append(body);
    };
    const row = panelRow({ tag: 'li', key: String(item.n), title: item.n + '. ' + item.title,
      sub: item.sub, badges: [meta], onOpen: toggle });
    row.querySelector<HTMLElement>('.pk-main')!.title = item.sub;
    if (p.expanded.has(item.n)) toggle();
    menu.set(row, () => [[
      { label: t(row.classList.contains('is-open') ? 'settings.ai.collapse' : 'settings.ai.expand'), run: toggle },
      ...(open ? [{ label: t(file ? 'settings.ai.openFile' : 'settings.ai.settings'), run: () => open(row) }] : []),
    ]]);
    list.append(row);
    return meta;
  });
  const foot = node('footer');
  foot.append(button(t('settings.ai.settings'), 'sv2-link', () => showSettings(p.id)));
  summary.append(meter, warning, list, foot);
  const updateSummary = () => {
    const total = totalCount(layers);
    const label = t(message.count ? 'settings.ai.preview' : 'settings.ai.before');
    if (caption.textContent !== label) caption.textContent = label;
    const totalLabel = tokens(total);
    if (sum.textContent !== totalLabel) sum.textContent = totalLabel;
    const issues = [t('settings.ai.check', { n: issueCount(layers) })];
    layers.forEach((item, index) => {
      const tag = flags(item);
      const pct = percent(item, total);
      if (tag) issues.push(item.n + '. ' + item.title + ' · ' + tag + (large(item) ? ' ' + pct + '%' : ''));
      metas[index].classList.toggle('sb-warn', Boolean(tag));
      const text = [tag, tokens(item.count), pct + '%'].filter(Boolean).join(' · ');
      if (metas[index].textContent !== text) metas[index].textContent = text;
    });
    const text = issues.join(' · ');
    if (warning.textContent !== text) {
      warning.hidden = issues.length === 1;
      warning.textContent = text;
    }
  };
  let merged: HTMLElement | undefined;
  const select = (combined: boolean) => {
    p.combined = combined;
    closeContextMenuIn(p.body);
    if (combined) merged ??= mergedText(preview, layers);
    else updateSummary();
    p.body.replaceChildren(combined ? merged! : summary);
    p.body.scrollTop = 0;
  };
  const options = [t('settings.ai.overview'), t('settings.ai.merged')].map((label, index) => ({ label, value: String(index) }));
  const tabs = panelSeg({ label: t('settings.ai.chat'), value: p.combined ? '1' : '0', options, onChange: value => select(value === '1') });
  tabs.el.classList.add('fl-tab-seg');
  menu.set(tabs.el, () => [options.map(({ label, value }) => ({ label, run: () => { tabs.set(value); select(value === '1'); } }))]);
  p.root.querySelector('.fl-view-row')!.replaceChildren(tabs.el);
  const scrollTop = p.body.scrollTop;
  const positions = [...p.body.querySelectorAll<HTMLElement>('.pk-open pre')].map(pre => pre.scrollTop);
  select(p.combined);
  p.body.scrollTop = scrollTop;
  if (positions.length) list.querySelectorAll<HTMLElement>('.pk-open pre').forEach((pre, i) => { pre.scrollTop = positions[i] ?? 0; });
  p.updateMessage = () => {
    if (!current(p) || p.id !== activeId()) return;
    const value = messageText(p.id);
    if (message.text === value) return;
    const count = message.count;
    const duplicate = message.duplicate;
    message.text = value;
    const detail = list.lastElementChild?.querySelector('.pk-open pre');
    if (detail) detail.textContent = value || t('settings.ai.absent');
    message.count = estimate(value);
    message.duplicate = Boolean(value && seen.has(normalize(value)));
    if (count !== message.count) updateBar(stack.lastElementChild as HTMLElement, message);
    if (!p.combined && (count !== message.count || duplicate !== message.duplicate)) updateSummary();
    if (!p.combined) merged = undefined;
    if (merged) {
      const group = merged.lastElementChild!;
      if (count !== message.count) group.querySelector('.pk-usage')!.textContent = tokens(message.count);
      const pre = group.querySelector('pre');
      if (!value) pre?.remove();
      else if (pre) pre.textContent = value;
      else group.append(node('pre', '', value));
    }
  };
}

function refreshPanel() {
  const p = panel;
  if (!p || !current(p)) return;
  previousPanel = stamp(p.id);
  const token = ++p.request;
  const info = chat(p.id);
  closeContextMenuIn(p.root);
  const clear = () => {
    p.updateMessage = undefined;
    p.root.querySelector('.fl-view-row')!.replaceChildren();
  };
  if (!accounts().get(info.engine)?.includes(info.account ?? 'default')) {
    clear();
    p.crumbs.replaceChildren();
    p.body.replaceChildren(node('p', 'lair-preview-notice', t('settings.ai.none')));
    return;
  }
  const picker = node('div', 'fl-scope-picker');
  const trigger = node('div', 'fl-scope-trigger');
  trigger.append(logo(info.engine), node('span', 'fl-scope-name', info.title),
    node('span', 'fl-scope-count', ' · ' + [ENGINE_LABELS[info.engine], info.path].filter(Boolean).join(' · ')));
  picker.append(trigger);
  p.crumbs.replaceChildren(picker);
  if (!p.updateMessage) {
    clear();
    p.body.replaceChildren(node('p', 'lair-preview-notice', t('settings.rules.loading')));
  }
  void readInstructions(info).then(data => {
    if (!current(p) || token !== p.request || !data.preview) return;
    drawPanel(p, data.preview, data.scopes);
  }).catch(reason => {
    if (!current(p) || token !== p.request) return;
    clear();
    p.body.replaceChildren(node('p', 'lair-rule-status', messageOf(reason)));
  });
}

export function openInstructions(opener: HTMLElement, id = activeId()) {
  if (app.backendUnavailable || app.restarting) return;
  panel?.release();
  const title = t('settings.ai.chat');
  const ticket = beginTextPanel(title, { sessionId: id, sourceLabel: title }, opener);
  const root = node('div', 'file-library-panel ai-instructions');
  const header = node('div', 'fl-header rsplit-header');
  const heading = node('div', 'fl-title');
  heading.append(node('span', 'fl-title-text', title));
  const actions = node('div', 'fl-header-actions');
  const action = (text: string, cls: string, glyph: string, run: () => void) => {
    const b = button('', 'icon-btn ' + cls, run);
    b.title = text;
    b.setAttribute('aria-label', text);
    b.innerHTML = icon(glyph, 16);
    actions.append(b);
    return b;
  };
  const more = action(common('common.more'), 'fl-more', 'dots-three', () => openContextMenuFor(root, more));
  action(t('settings.ai.refresh'), 'fl-refresh', 'arrows-clockwise', refreshPanel);
  const close = () => el('file-panel-close').click();
  action(common('common.close'), 'rs-close', 'x', close);
  header.append(heading, actions);
  const toolbar = node('div', 'fl-toolbar');
  const tabs = node('div', 'fl-toolbar-row fl-view-row');
  toolbar.append(tabs);
  const crumbs = node('div', 'fl-crumbs');
  const body = node('div', 'fl-body');
  root.append(header, toolbar, crumbs, body);
  el('file-preview-content').replaceChildren(root);
  const input = el('prompt-input');
  const update = () => queueMicrotask(() => p.updateMessage?.());
  input.addEventListener('input', update);
  const release = () => {
    input.removeEventListener('input', update);
    off();
    p.updateMessage = undefined;
    closeContextMenuIn(root);
    if (panel?.root === root) panel = undefined;
    if (!visible) previous = null;
  };
  const off = onLeaveFilePanel(release);
  const p: Panel = panel = { ticket, id, active: activeId(), expanded: new Set(), request: 0, combined: false, root, body, crumbs, release };
  menu.set(root, () => [[{ label: t('settings.ai.settings'), icon: 'gear-six', run: () => showSettings(p.id) },
    { label: t('settings.ai.refresh'), icon: 'arrows-clockwise', run: refreshPanel }, { label: common('common.close'), icon: 'x', run: close }]]);
  refreshPanel();
  if (!quietOpen) queueMicrotask(() => { if (current(p)) more.focus(); });
}

let previous: typeof app.snapshot = null;
let previousPanel = '';
let previousSettings = '';
function stamp(id?: string) {
  const info = chat(id);
  return [id, info.title, info.engine, info.model, info.account, info.path, info.project, info.status, info.off, info.temporary,
    JSON.stringify([...accounts()]), app.snapshot?.rulesStamp, app.snapshot?.commonMemoryStamp].join('\n');
}

export function syncInstructions() {
  if (panel && (!panel.root.isConnected || !textPanelCurrent(panel.ticket) && !app.backendUnavailable)) panel.release();
  if (!visible && !panel) { previous = null; return; }
  if (panel && panel.active !== activeId()) {
    // Follow conversation changes starting with the next switch even when opened from an inactive conversation's menu.
    panel.active = activeId();
    if (panel.id !== panel.active) {
      panel.expanded.clear();
      panel.updateMessage = undefined;
      panel.id = panel.active;
    }
    previous = null;
  }
  if (previous === app.snapshot && (!panel || panel.id) && (!visible || pageId)) return;
  previous = app.snapshot;
  if (visible) {
    const next = stamp(pageId);
    if (next !== previousSettings) refreshSettings();
    previousSettings = next;
  }
  if (panel) {
    const next = stamp(panel.id);
    if (next !== previousPanel) refreshPanel();
  }
}

export function wireInstructions() {
  function updateVisibility() {
    const next = settingsPageNow() === 'ai-instructions' && settingsPageVisible();
    if (next === visible) return;
    visible = next;
    if (!visible) { if (!panel) previous = null; return; }
    pageId ??= activeId();
    previousSettings = stamp(pageId);
    tabs(memory);
    if (!view) el('ai-rules').textContent = t('settings.rules.loading');
    refreshSettings();
  }
  const dispose = [
    registerContextMenu({ selector: '.ai-layer, #ai-preview [data-summary], #ai-preview [data-issues] article, #ai-preview .ux-seg, #ai-tabs, #ai-rules .eng-acct-row, .ai-instructions .pk-row, .ai-instructions .fl-tab-seg, .ai-instructions', longPress: true, build: target => menu.get(target)?.() ?? null }),
    addReturnRecheck(() => { refreshSettings(); refreshPanel(); }),
    onSettingsShown(updateVisibility),
    onSettingsPageVisibility(updateVisibility),
    onSettingsClose(() => {
      visible = false;
      if (!panel) previous = null;
      generation++;
      folderId = pageId = previewEngine = view = draft = destination = jump = undefined;
      closeContextMenuIn(el('ai-tabs'));
      if (memoryMounted) unmountMemory();
      memoryMounted = memory = false;
      for (const id of ['ai-rules', 'ai-preview']) {
        closeContextMenuIn(el(id));
        el(id).replaceChildren();
      }
    }),
  ];
  setMemoryDestination(visitMemory);
  registerSettingsDraft({ name: t('settings.ai.title'), dirty: () => !!fileDraft?.dirty(), saving: () => !!fileDraft?.saving(), waitForSave: true, discard: () => fileDraft?.discard() });
  registerSettingsDraft({ name: t('settings.rules.title'), dirty, saving: () => saving, waitForSave: true, discard: () => { draft = undefined; } });
  registerSettingsDraft({ name: t('settings.ai.memory'), dirty: memoryEditing, saving: memorySaving, waitForSave: true, discard: unmountMemory });
  window.addEventListener('unload', () => { panel?.release(); for (const off of dispose) off(); }, { once: true });
}
