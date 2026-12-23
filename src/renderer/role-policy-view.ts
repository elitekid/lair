import { t as startText } from '../shared/i18n/start.js';
import { ENGINE_IDS, ENGINE_LABELS, type EngineAccountView, type EngineId, type EngineLimits, type EngineModel, type EngineState, type Session } from '../shared/contracts.js';
import { SCREEN_ENGINES, ROLE_IDS, RULE_KEYS, OPTIONAL_ROLES, PRESET_IDS, PRESETS, DEV_RULES_MARKER,
  type AvailableModel, type RolePolicy, type ResolvedPolicy, type RoleId, type RoleEntry, type RoleTarget, type RoleRules, type PolicyLayer, type TargetMatcher, type PresetId } from '../shared/role-policy.js';
import { isEngineOn, isPublicEngine, shownAccounts } from '../logic/engines.js';
import { resolvePolicy, fillPreset } from '../logic/role-policy.js';
import { mergeRoleSlots, roleDefaultMode } from '../logic/role-policy-core.js';
import { listedModel } from './listed-model-browser.js';
import { t } from '../shared/i18n/policy.js';
import { t as recoveryText } from '../shared/i18n/recovery.js';
import { uiLanguage } from '../shared/i18n/core.js';
import { app, focusedPane, paneSession, refreshAllAndWait, scheduleRender } from './state.js';
import { engineInstallBusy } from './engine-label.js';
import { confirmDialog, toast } from './modals.js';
import { delegationChangeBlock } from './direct-delegation.js';
import { openSettings, registerSettingsDraft } from './settings-view.js';
import { closeContextMenuIn, type MenuGroup } from './context-menu.js';
import { creditsAvailable } from '../logic/limit-now.js';
import { passed, percentLabel, whenLabel } from './limits-view.js';
import { node, messageOf } from './util.js';
import { deepestProject } from './project-paths.js';

let scope = 'global';
let loadedScope = '';
let mainEngine: EngineId | undefined;
let draft: RolePolicy = { roles: {}, rules: {} };
/** Policy revision when the draft was read. Include in saves so the backend can detect intervening changes elsewhere. */
let draftRevision: string | undefined;
/** Saved values at draft load after folding legacy fields. Compare against these before saving. */
let baseline: RolePolicy = { roles: {}, rules: {} };
let saving = false;
let rendered = '';
let expanded = false;
/** Backend rejection message shown in the save bar, such as when the allowed target list is too long. */
let saveError = '';
/** Last failed action. After failed deletion the save bar button retries deletion instead of saving the draft. */
let lastFailed: 'save' | 'clear' = 'save';
/** True after selecting custom or manually editing fields. Show only the custom button pressed. */
let customPicked = false;
/** Guidance after selecting a preset or custom. Clear on manual edits. */
let presetNote = '';
/** Brief confirmation replacing the save bar after success. */
let savedOk = false;
let savedOkTimer: number | undefined;
/** Update status, save bar and change markers in place after rendering to avoid rerendering while typing rule descriptions. */
let liveUpdate: (() => void) | null = null;
/** Each edit rerenders the entire editor and loses focus. Restore the same control by trying candidate labels in order. */
let pendingFocus: string[] | null = null;
function focusKey<T extends HTMLElement>(element: T, key: string): T { element.dataset.rpFocus = key; return element; }

/** Show long account values below the select on one line when fitAccountValues detects overflow. Hide from assistive technology because the select already announces them. */
function accountFullValue(accountSelect: HTMLSelectElement): HTMLElement {
  const text = accountSelect.selectedOptions[0]?.textContent ?? '';
  if (!accountSelect.title) accountSelect.title = text; // Preserve existing lock reason titles.
  const full = node('span', 'sp-desc role-policy-account-full role-policy-field-wide', text);
  full.hidden = true; full.setAttribute('aria-hidden', 'true');
  return full;
}
let accountMeasureContext: CanvasRenderingContext2D | null = null;
let accountFitObserver: ResizeObserver | null = null;
/** Measure selected text in the select's font and show the full value row if it exceeds available interior width. */
function fitAccountValues(root: HTMLElement): void {
  accountMeasureContext ??= document.createElement('canvas').getContext('2d');
  const context = accountMeasureContext;
  if (!context) return;
  for (const full of Array.from(root.querySelectorAll<HTMLElement>('.role-policy-account-full'))) {
    const field = full.previousElementSibling;
    if (!(field instanceof HTMLSelectElement) || field.getClientRects().length === 0) continue;
    const style = getComputedStyle(field);
    context.font = style.font || `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const available = field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20; // 20 pixels for the arrow.
    full.hidden = !(context.measureText(full.textContent ?? '').width > available);
  }
}

const unfilledSlots = new Set<string>();
let switchingScope = false;
let draftRegistered = false;
let scopedSession: Session | null = null;

/** Key-order-independent comparison string skipping fields without values. */
function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).filter(key => record[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canon(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}
/** Differences between saved values and draft excluding preset. Treat missing roles, {} and empty fields as equivalent. */
function policyDiff(current: RolePolicy, saved: RolePolicy | undefined): { count: number; roles: Set<RoleId>; rules: Set<keyof RoleRules> } {
  const roles = new Set<RoleId>();
  const rules = new Set<keyof RoleRules>();
  const entryText = (policy: RolePolicy | undefined, role: RoleId): string => { const text = canon(policy?.roles?.[role]); return text === '{}' || text === 'undefined' ? '' : text; };
  for (const role of ROLE_IDS) if (entryText(current, role) !== entryText(saved, role)) roles.add(role);
  for (const key of RULE_KEYS) if (canon(current.rules?.[key]) !== canon(saved?.rules?.[key])) rules.add(key);
  return { count: roles.size + rules.size, roles, rules };
}
/**
 * Keep the draft's primary delegation accounts as a map. Removing an empty map from a primary-only policy would activate role policy by making it look empty.
 * Keep {} if the saved version contained this field and the draft has no roles or other rules. Otherwise delete the field.
 */
function setRepresentatives(map: Partial<Record<EngineId, string | null>>): void {
  if (Object.keys(map).length) { draft.rules.delegationAccounts = map; return; }
  const onlyAccounts = !Object.keys(draft.roles ?? {}).length
    && !RULE_KEYS.some(key => key !== 'delegationAccounts' && key !== 'startFallback' && draft.rules[key] !== undefined);
  if (onlyAccounts && baseline.rules.delegationAccounts !== undefined) draft.rules.delegationAccounts = {};
  else delete draft.rules.delegationAccounts;
}
function isDirty(): boolean { return policyDiff(draft, baseline).count > 0; }

function discardDraft(): void {
  loadedScope = ''; rendered = ''; customPicked = false; presetNote = ''; saveError = '';
  unfilledSlots.clear();
  renderRolePolicy();
}


async function changeScope(value: string, openDetails = false): Promise<void> {
  if (saving || switchingScope) return;
  if (value !== scope && isDirty()) {
    switchingScope = true;
    const previousScope = scope;
    rendered = ''; renderRolePolicy();
    const discard = await confirmDialog({ title: t('policy.discardTitle'), body: t('policy.discardBody'),
      confirmLabel: t('policy.discard'), defaultCancel: true });
    switchingScope = false;
    if (!discard || previousScope !== scope) { rendered = ''; renderRolePolicy(); return; }
  }
  if (value !== scope && value.startsWith('session:')) {
    switchingScope = true; rendered = ''; renderRolePolicy();
    try {
      const result = await window.lair.sessionState(value.slice(8), 1);
      if (!result.session || result.session.id !== value.slice(8)) {
        value = 'global'; scopedSession = null;
      } else scopedSession = result.session;
    } catch (reason) {
      toast(t('policy.loadError', { reason: messageOf(reason) }), 5000);
      switchingScope = false; rendered = ''; renderRolePolicy(); return;
    }
    switchingScope = false;
  }
  if (value !== scope) {
    scope = value; loadedScope = ''; saveError = ''; customPicked = false; presetNote = ''; savedOk = false;
    unfilledSlots.clear();
  }
  if (openDetails) expanded = true;
  rendered = ''; renderRolePolicy();
}

export function selectSessionRolePolicy(sessionId: string): void {
  void changeScope(`session:${sessionId}`, true);
}

function currentSession(): Session | null {
  const pane = focusedPane();
  return pane.terminal ? null : paneSession(pane);
}
/** Check installation and support. Keep engines whose default accounts reached limits or need login. The backend checks account readiness separately. */
function engineInstalled(engine: EngineId): boolean {
  const info = app.snapshot?.engines[engine];
  return Boolean(info?.capabilities?.worker && !['missing', 'unsupported-version'].includes(info.state) && !engineInstallBusy(info));
}
function engineUsable(engine: EngineId): boolean { return engineInstalled(engine); }
function availableModels(): AvailableModel[] {
  return ENGINE_IDS.flatMap(engine => {
    const info = app.snapshot?.engines[engine];
    if (!info || !engineUsable(engine) || !isEngineOn(engine, app.snapshot?.engineEnabled)) return []; // Exclude disabled engines from new candidates. Preserve saved rows elsewhere.
    // When engines omit model lists, snapshots use connector defaults (always for Grok). The backend accepts these engines without checking the list
    // (src/backend/role-policy-resolve.ts), so retain preset candidates too. Otherwise the Lair development research example (Grok) would always switch engines.
    // Exclude only the engine's 'default' model because its tier is unknown.
    return (info.models ?? []).filter(model => model.id !== 'default').map(model => ({ engine, model: model.id,
      efforts: model.efforts?.map(effort => effort.value), modes: info.capabilities?.workerModes ?? [] }));
  });
}
function scopeData() {
  const snapshot = app.snapshot!;
  const session = scope.startsWith('session:') ? snapshot.sessions.find(item => item.id === scope.slice(8)) : currentSession();
  const projectId = scope.startsWith('project:') ? scope.slice(8) : session?.projectId;
  const layer: Exclude<PolicyLayer, 'app'> = scope.startsWith('session:') ? 'session' : scope.startsWith('project:') ? 'project' : 'global';
  const fullSession = snapshot.session?.id === session?.id ? snapshot.session
    : app.panes.map(paneSession).find(item => item?.id === session?.id)
      ?? (scopedSession?.id === session?.id ? scopedSession : null);
  // Unaffiliated conversations follow the deepest registered project containing the working folder. Prefer the backend's policyProjectId including path normalization.
  // Estimate from UI paths only before conversation state exists. Affiliated conversations use only their own project.
  const project = scope.startsWith('project:') || session?.projectId
    ? snapshot.projects.find(item => item.id === projectId)
    : fullSession ? (fullSession.policyProjectId ? snapshot.projects.find(item => item.id === fullSession.policyProjectId) : undefined)
      : session?.projectPath ? deepestProject(session.projectPath, snapshot.projects) : undefined;
  if (layer === 'session' && fullSession) scopedSession = fullSession;
  const saved = layer === 'session' ? fullSession?.rolePolicy : layer === 'project' ? project?.rolePolicy : snapshot.delegation.policy;
  const parent = resolvePolicy({ ...(layer !== 'global' ? { global: snapshot.delegation.policy } : {}),
    ...(layer === 'session' ? { project: project?.rolePolicy } : {}) }, snapshot.recovery?.startFallback === true, mainEngine);
  // Selected layer's saved policy read status. Missing means ok (absent or read intact).
  const state: 'retired' | 'unknown' | 'invalid' | undefined = layer === 'session' ? fullSession?.rolePolicyState
    : layer === 'project' ? project?.rolePolicyState : snapshot.delegation.policyInvalid ? 'invalid' : snapshot.delegation.policyState;
  const revision = layer === 'session' ? fullSession?.rolePolicyRevision : layer === 'project' ? project?.rolePolicyRevision : snapshot.delegation.policyRevision;
  return { session, fullSession, project, layer, saved, parent, state, revision };
}
function targetText(target: RoleTarget | undefined): string {
  if (!target) return t('policy.empty');
  const speed = target.speed ? speedsFor(target.engine, target.account, target.model).find(item => item.id === target.speed)?.label ?? target.speed : '';
  return `${ENGINE_LABELS[target.engine]} · ${target.model}${target.effort ? ` · ${target.effort}` : ''}${speed ? ` · ${speed}` : ''}`;
}
function inherited(value: string, source: PolicyLayer): string { return t('policy.inherit', { value, source: t(`policy.source.${source}`) }); }
function inheritShort(source: PolicyLayer): string { return t('policy.inheritShort', { source: t(`policy.source.${source}`) }); }
/** When the selected policy is unreadable (invalid) or unknown fields or values were dropped (unknown), allow only deletion and block editing and saving. Refresh each render. */
let readLocked = false;
/** Reason saving is denied, such as read-only mode, or empty text. Refresh each render. */
let editBlock = '';
function select(label: string, options: [string, string, boolean?, string?][], value: string, change: (value: string) => void, lockable = true): HTMLSelectElement {
  const input = node('select', 'sp-chat-model-select');
  input.setAttribute('aria-label', label);
  for (const [id, text, disabled, title] of options) {
    const option = node('option', '', text); option.value = id; option.disabled = Boolean(disabled); if (title) option.title = title; input.append(option);
  }
  input.value = value;
  input.disabled = saving || switchingScope || app.backendUnavailable || (lockable && (readLocked || Boolean(editBlock)));
  if (lockable && readLocked) input.title = t('policy.lockedWhy'); else if (lockable && editBlock) input.title = editBlock;
  input.addEventListener('change', () => { change(input.value); });
  return input;
}
function changeDraft(update: () => void): void {
  update(); draft.preset = 'custom'; customPicked = true; presetNote = ''; rendered = ''; renderRolePolicy();
}
/** Row label with an initially hidden unsaved change marker shown by liveUpdate. */
function nameLabel(text: string, tag: 'span' | 'div' = 'span'): { label: HTMLElement; chg: HTMLElement } {
  const label = node(tag, 'sp-label');
  const name = node('span', 'cv-name');
  const chg = node('span', 'cv-chg', t('policy.changed'));
  chg.setAttribute('aria-hidden', 'true'); chg.hidden = true;
  name.append(node('span', '', text), chg);
  label.append(name);
  return { label, chg };
}
/** Change marker and row selects and inputs whose accessible names receive an unsaved change suffix. */
interface ChangeMark { chg: HTMLElement; scopes: HTMLElement[]; changed: (diff: ReturnType<typeof policyDiff>) => boolean }
let marks: ChangeMark[] = [];
function ruleRow(key: keyof RoleRules, label: string, ...children: HTMLElement[]): HTMLElement {
  const line = node('div', 'sp-row role-policy-row role-policy-rule-row');
  const { label: name, chg } = nameLabel(label);
  line.append(name, ...children);
  marks.push({ chg, scopes: [line], changed: diff => diff.rules.has(key) });
  return line;
}
function accountsOf(engine: EngineId): EngineAccountView[] { return app.snapshot?.engines[engine]?.accounts ?? []; }
/**
 * Scope data and merged policy for this render with the draft overriding the selected layer. Compute once per render for primary rows, targets and model lists
 * to avoid calling resolvePolicy per target.
 */
let renderData: ReturnType<typeof scopeData> | null = null;
let merged: ResolvedPolicy | null = null;
function mergeDraft(data: ReturnType<typeof scopeData>): ResolvedPolicy {
  const snapshot = app.snapshot!;
  const layers = data.layer === 'global' ? { global: draft }
    : data.layer === 'project' ? { global: snapshot.delegation.policy, project: draft }
      : { global: snapshot.delegation.policy, project: data.project?.rolePolicy, session: draft };
  return resolvePolicy(layers, snapshot.recovery?.startFallback === true, mainEngine);
}
/** At conversation scope with matching engine, use the conversation's main account (default if no ID). Otherwise return null, matching the conversation step of backend targetAccountId. */
function chatAccount(engine: EngineId): { id?: string } | null {
  const { layer, fullSession } = renderData ?? scopeData();
  if (layer !== 'session' || !fullSession || (fullSession.engine ?? 'codex') !== engine) return null;
  return { id: fullSession.account };
}
/** Resolve blank target accounts in order of primary, same-engine conversation and default account. undefined denotes default. */
function inheritedAccount(engine: EngineId): string | undefined {
  const representative = merged?.rules.delegationAccounts?.[engine];
  if (representative === 'default') return undefined;
  if (representative) return representative;
  return chatAccount(engine)?.id;
}
/** Display name for an account ID. Mark unlisted accounts as missing. */
function accountLabel(engine: EngineId, id: string): string {
  if (id === 'default') return t('policy.accountDefault');
  return accountsOf(engine).find(item => item.id === id)?.name ?? `${t('policy.accountMissing')} · ${id}`;
}
/** Label the blank account option with the applicable primary account name or automatic selection. */
function emptyAccountText(engine: EngineId): string {
  const representative = merged?.rules.delegationAccounts?.[engine];
  if (representative) return t('policy.accountRep', { name: accountLabel(engine, representative) });
  return t('policy.accountAuto');
}
/** Models reported by the chosen account or engine default if unspecified. For missing accounts use the engine default list and flag the saved value separately. */
function modelsFor(engine: EngineId, account: string | undefined): EngineModel[] {
  const info = app.snapshot?.engines[engine];
  if (account === undefined || account === '') account = inheritedAccount(engine);
  else if (account === 'default') account = undefined;
  const own = account ? accountsOf(engine).find(item => item.id === account) : undefined;
  return (own?.models?.length ? own.models : info?.models ?? []).filter(model => model.id !== 'default');
}
/**
 * Speeds reported by the model in the target account's own list. Resolve blank accounts as in modelsFor (primary, conversation, default).
 * Never fall back to the default list for an empty additional account list to avoid showing speeds unknown to that account.
 */
function speedsFor(engine: EngineId, account: string | undefined, model: string): NonNullable<EngineModel['speeds']> {
  const info = app.snapshot?.engines[engine];
  if (account === undefined || account === '') account = inheritedAccount(engine);
  else if (account === 'default') account = undefined;
  const list = account ? accountsOf(engine).find(item => item.id === account)?.models ?? [] : info?.models ?? [];
  return listedModel(list, model)?.speeds ?? [];
}
function targetsEditor(role: RoleId, models: AvailableModel[]): HTMLElement {
  const { parent, layer } = renderData ?? scopeData();
  const entry = draft.roles[role] ?? {};
  const key = mainEngine;
  // Legacy first and second fields inherit different targets per engine. Save unchanged until the shared target is manually edited.
  const inherited = parent.roles[role].targets;
  const common = entry.targets === undefined && (entry.first !== undefined || entry.second !== undefined)
    ? mergeRoleSlots(inherited.map(item => item.target), [entry]) : entry.targets;
  const inheritedTargets = key && common !== undefined
    ? (common ?? []).map(target => ({ target, source: layer })) : inherited;
  const own = key ? entry.byMainEngine?.[key] : common;
  const setTargets = (list: RoleTarget[] | null | undefined): void => {
    const item = draft.roles[role] ??= {};
    if (key) {
      if (list !== undefined) (item.byMainEngine ??= {})[key] = list;
      else if (item.byMainEngine) {
        delete item.byMainEngine[key];
        if (!Object.keys(item.byMainEngine).length) delete item.byMainEngine;
      }
    } else {
      delete item.first;
      delete item.second;
      if (list === undefined) delete item.targets;
      else item.targets = list;
    }
  };
  const effective: RoleTarget[] = own === undefined ? inheritedTargets.map(item => item.target) : own ?? [];
  const box = node('div', 'role-policy-target');
  box.setAttribute('role', 'group'); box.setAttribute('aria-label', `${t(`policy.role.${role}`)} · ${t('policy.targets')}`);
  box.append(node('span', 'sp-desc', t('policy.targetsDesc')));
  const mode = role === 'screen' ? 'screen' : roleDefaultMode(role);
  const supports = (engine: EngineId): boolean => mode === 'screen' ? SCREEN_ENGINES.includes(engine)
    : Boolean(app.snapshot?.engines[engine]?.capabilities?.workerModes?.includes(mode));
  const edit = (update: (list: RoleTarget[]) => void): void => changeDraft(() => {
    unfilledSlots.delete(role);
    const list = effective.map(target => ({ ...target }));
    update(list);
    setTargets(list.length ? list : null);
  });
  const sourceOptions: [string, string][] = [];
  const targetSource: PolicyLayer = key && common !== undefined ? layer : inheritedTargets[0]?.source ?? 'app';
  sourceOptions.push(['inherit', inheritShort(targetSource)], ['own', t('policy.targetsOwn')], ['empty', t('policy.empty')]);
  const targetSourceLabel = `${t(`policy.role.${role}`)} · ${t('policy.targets')}`;
  box.append(focusKey(select(targetSourceLabel, sourceOptions, own === undefined ? 'inherit' : own === null ? 'empty' : 'own', value => changeDraft(() => {
    unfilledSlots.delete(role);
    if (value === 'inherit') setTargets(undefined);
    else if (value === 'empty') setTargets(null);
    else {
      const choice = firstChoice(models, supports);
      if (!effective.length && !choice) toast(t('policy.noModel'));
      setTargets(effective.length ? effective.map(target => ({ ...target })) : choice ? [choice] : null);
    }
  })), `src:${role}`));
  if (own) {
    own.forEach((target, index) => {
      const line = node('div', 'role-policy-target-controls');
      line.setAttribute('role', 'group'); line.setAttribute('aria-label', `${t('policy.targetN', { n: String(index + 1) })}`);
      const head = node('div', 'role-policy-target-head');
      const actions = node('div', 'role-policy-target-actions');
      const fields = node('div', 'role-policy-target-fields');
      head.append(node('span', 'sp-desc role-policy-target-n', t('policy.targetN', { n: String(index + 1) })), actions);
      line.append(head, fields);
      const options: [string, string, boolean?, string?][] = [];
      for (const engine of ENGINE_IDS) {
        if (!isEngineOn(engine, app.snapshot?.engineEnabled) && engine !== target.engine) continue;
        if (!models.some(item => item.engine === engine) && engine !== target.engine && !engineInstalled(engine)) continue;
        const blocked = !supports(engine);
        options.push([engine, `${ENGINE_LABELS[engine]}${blocked ? ` · ${t('policy.modeBlocked')}` : ''}`, blocked && engine !== target.engine, blocked ? app.snapshot?.engines[engine]?.capabilities?.workerNote ?? t('policy.modeBlockedWhy') : undefined]);
      }
      if (!options.some(([id]) => id === target.engine)) options.push([target.engine, `${ENGINE_LABELS[target.engine]} · ${t('policy.modeBlocked')}`, true, t('policy.modeBlockedWhy')]);
      fields.append(focusKey(select(t('policy.engine'), options, target.engine, value => edit(list => {
        const engine = value as EngineId;
        const choice = models.find(item => item.engine === engine && supports(engine)) ?? models.find(item => item.engine === engine);
        if (choice) list[index] = { engine, model: choice.model };
        else list[index] = { engine, model: modelsFor(engine, undefined)[0]?.id ?? target.model };
      })), `t:${role}:${index}:engine`));
      const accounts = shownAccounts(accountsOf(target.engine));
      const missing = Boolean(target.account) && target.account !== 'default' && !accounts.some(item => item.id === target.account);
      if (accounts.length || target.account) {
        // 'default' denotes backend DEFAULT_ACCOUNT (engine default). This target uses it even when the main conversation uses an additional account.
        const accountOptions: [string, string, boolean?][] = [['', emptyAccountText(target.engine)], ['default', t('policy.accountDefault')]];
        for (const item of accounts) accountOptions.push([item.id, `${item.name}${item.available ? '' : ` · ${t('policy.accountBlocked')}`}`]);
        if (missing) accountOptions.push([target.account!, `${t('policy.accountMissing')} · ${target.account}`, true]);
        // Allow long account names by giving engine and account full rows when accounts appear. Preserve engine, account, model and effort order.
        const accountSelect = focusKey(select(t('policy.account'), accountOptions, target.account ?? '', value => edit(list => {
          const next = { ...list[index]! }; if (value) next.account = value; else delete next.account;
          if (next.speed && !speedsFor(next.engine, next.account, next.model).some(item => item.id === next.speed)) delete next.speed;
          list[index] = next;
        })), `t:${role}:${index}:account`);
        fields.firstElementChild?.classList.add('role-policy-field-wide');
        accountSelect.classList.add('role-policy-field-wide');
        fields.append(accountSelect, accountFullValue(accountSelect));
      }
      const modelList = modelsFor(target.engine, target.account);
      const modelOptions: [string, string, boolean?][] = modelList.map(item => [item.id, item.id]);
      if (!modelList.some(item => item.id === target.model)) modelOptions.unshift([target.model, target.model, true]);
      fields.append(focusKey(select(t('policy.model'), modelOptions, target.model, value => edit(list => {
        const next = { ...list[index]!, model: value };
        if (next.speed && !speedsFor(next.engine, next.account, value).some(item => item.id === next.speed)) delete next.speed;
        list[index] = next;
      })), `t:${role}:${index}:model`));
      const efforts = listedModel(modelList, target.model)?.efforts?.map(item => item.value);
      if (efforts?.length) fields.append(focusKey(select(t('policy.effort'), [['', t('policy.defaultEffort')], ...efforts.map(value => [value, value] as [string, string])], target.effort ?? '', value => edit(list => {
        const next = { ...list[index]! }; if (value) next.effort = value; else delete next.effort; list[index] = next;
      })), `t:${role}:${index}:effort`));
      const speeds = speedsFor(target.engine, target.account, target.model);
      if (speeds.length || target.speed) {
        // Keep unlisted saved IDs as individual options until the model or account changes.
        const speedOptions: [string, string, boolean?][] = [['', t('policy.defaultSpeed')], ...speeds.map(item => [item.id, item.label] as [string, string])];
        if (target.speed && !speeds.some(item => item.id === target.speed)) speedOptions.push([target.speed, target.speed, true]);
        fields.append(focusKey(select(t('policy.speed'), speedOptions, target.speed ?? '', value => edit(list => {
          const next = { ...list[index]! }; if (value) next.speed = value; else delete next.speed; list[index] = next;
        })), `t:${role}:${index}:speed`));
      }
      const up = focusKey(node('button', 'btn btn-ghost lair-engine-recheck', t('policy.moveUp')), `t:${role}:${index}:up`); up.type = 'button';
      up.disabled = index === 0 || saving || switchingScope || app.backendUnavailable || readLocked || Boolean(editBlock);
      up.addEventListener('click', () => {
        pendingFocus = [`t:${role}:${index - 1}:up`, `t:${role}:${index - 1}:remove`, `t:${role}:${index - 1}:engine`];
        edit(list => { const [item] = list.splice(index, 1); list.splice(index - 1, 0, item!); });
      });
      const remove = focusKey(node('button', 'btn btn-ghost lair-engine-recheck', t('policy.removeTarget')), `t:${role}:${index}:remove`); remove.type = 'button';
      remove.disabled = saving || switchingScope || app.backendUnavailable || readLocked || Boolean(editBlock);
      remove.addEventListener('click', () => {
        pendingFocus = [`t:${role}:${index}:remove`, `t:${role}:${index - 1}:remove`, `t:${role}:add`, `src:${role}`];
        edit(list => { list.splice(index, 1); });
      });
      actions.append(up, remove);
      box.append(line);
      if (missing) box.append(node('span', 'sp-desc role-policy-warning', t('policy.accountMissingNote')));
    });
    {
      const add = focusKey(node('button', 'btn btn-ghost lair-engine-recheck role-policy-add', t('policy.addTarget')), `t:${role}:add`);
      add.type = 'button'; add.disabled = saving || switchingScope || app.backendUnavailable || readLocked || Boolean(editBlock);
      add.addEventListener('click', () => {
        const choice = firstChoice(models, supports, own.map(item => item.engine));
        if (!choice) { toast(t('policy.noModel')); return; }
        pendingFocus = [`t:${role}:${own.length}:engine`, `t:${role}:add`];
        edit(list => { list.push(choice); });
      });
      box.append(add);
    }
  } else if (own === undefined && effective.length) {
    box.append(node('p', 'sp-desc role-policy-inherited-targets', effective.map(target => targetText(target)).join(' → ')));
    if (effective.some(target => !engineInstalled(target.engine))) box.append(node('span', 'sp-desc role-policy-warning', t('policy.unavailable')));
  } else if (own === undefined) {
    box.append(node('p', 'sp-desc role-policy-inherited-targets', t('policy.targetsAuto')));
    if (effective.some(target => !engineInstalled(target.engine))) box.append(node('span', 'sp-desc role-policy-warning', t('policy.unavailable')));
  }
  if (own?.some(target => !engineInstalled(target.engine))) box.append(node('span', 'sp-desc role-policy-warning', t('policy.unavailable')));
  const modeBlocked = (target: RoleTarget): boolean => !supports(target.engine);
  if ((own ?? effective).some(modeBlocked)) box.append(node('span', 'sp-desc role-policy-warning', t('policy.modeBlockedNote')));
  if (!effective.length && unfilledSlots.has(role)) box.append(node('span', 'sp-desc', t('policy.noModel')));
  return box;
}
/** Allowed targets can inherit, allow all, list conditions (engine required, model, effort and account selectable) or deny all. No entry count cap. Only the backend limits request size. */
function allowedTargetsEditor(parent: { rules: RoleRules; ruleSources: Record<keyof RoleRules, PolicyLayer> }): HTMLElement {
  const box = node('div', 'role-policy-target');
  box.setAttribute('role', 'group'); box.setAttribute('aria-label', t('policy.allowedTargets'));
  const own = draft.rules.allowedTargets;
  const list = Array.isArray(own) && own.length ? own : undefined;
  const choice = own === undefined ? 'inherit' : own === 'all' ? 'all' : own.length === 0 ? 'none' : 'list';
  const disabled = saving || switchingScope || app.backendUnavailable || readLocked || Boolean(editBlock);
  const firstEngine = (): EngineId => ENGINE_IDS.find(engine => isEngineOn(engine, app.snapshot?.engineEnabled) && engineInstalled(engine)) ?? ENGINE_IDS.find(engine => isEngineOn(engine, app.snapshot?.engineEnabled)) ?? ENGINE_IDS[0]!;
  box.append(node('span', 'sp-desc', t('policy.allowedTargetsDesc')));
  box.append(focusKey(select(t('policy.allowedTargets'), [
    ['inherit', inherited(parent.rules.allowedTargets === 'all' ? t('policy.allowedAll') : parent.rules.allowedTargets.length === 0 ? t('policy.allowedNone') : t('policy.allowedListValue', { n: String(parent.rules.allowedTargets.length) }), parent.ruleSources.allowedTargets)],
    ['all', t('policy.allowedAll')], ['list', t('policy.allowedList')], ['none', t('policy.allowedNone')]], choice, value => changeDraft(() => {
    if (value === 'inherit') delete draft.rules.allowedTargets;
    else if (value === 'all') draft.rules.allowedTargets = 'all';
    else if (value === 'none') draft.rules.allowedTargets = [];
    else draft.rules.allowedTargets = Array.isArray(own) && own.length ? own : [{ engine: firstEngine() }];
  })), 'allowed'));
  if (!list) return box;
  box.append(node('span', 'sp-desc', t('policy.allowedListNote')));
  const edit = (update: (rows: TargetMatcher[]) => void): void => changeDraft(() => {
    const rows = list.map(row => ({ ...row }));
    update(rows); draft.rules.allowedTargets = rows;
  });
  list.forEach((row, index) => {
    const line = node('div', 'role-policy-target-controls');
    line.setAttribute('role', 'group'); line.setAttribute('aria-label', t('policy.allowedRow', { n: String(index + 1) }));
    const head = node('div', 'role-policy-target-head');
    const actions = node('div', 'role-policy-target-actions');
    const fields = node('div', 'role-policy-target-fields');
    head.append(node('span', 'sp-desc role-policy-target-n', t('policy.allowedRow', { n: String(index + 1) })), actions);
    line.append(head, fields);
    const engines: [string, string, boolean?, string?][] = ENGINE_IDS.filter(engine => engine === row.engine || (engineInstalled(engine) && isEngineOn(engine, app.snapshot?.engineEnabled)))
      .map(engine => [engine, ENGINE_LABELS[engine], false, app.snapshot?.engines[engine]?.capabilities?.workerNote]);
    fields.append(focusKey(select(t('policy.engine'), engines, row.engine, value => edit(rows => { rows[index] = { engine: value as EngineId }; })), `a:${index}:engine`));
    const accounts = shownAccounts(accountsOf(row.engine));
    const models = modelsFor(row.engine, row.account);
    const modelOptions: [string, string, boolean?][] = [['', t('policy.allowedAny')], ...(row.model && !models.some(item => item.id === row.model) ? [[row.model, row.model, true] as [string, string, boolean]] : []),
      ...models.map(item => [item.id, item.id] as [string, string])];
    fields.append(focusKey(select(t('policy.model'), modelOptions, row.model ?? '', value => edit(rows => {
      const next = { ...rows[index]! }; delete next.effort; if (value) next.model = value; else delete next.model; rows[index] = next;
    })), `a:${index}:model`));
    const efforts = listedModel(models, row.model ?? '')?.efforts?.map(item => item.value);
    if (efforts?.length) fields.append(focusKey(select(t('policy.effort'), [['', t('policy.allowedAny')], ...efforts.map(value => [value, value] as [string, string])], row.effort ?? '', value => edit(rows => {
      const next = { ...rows[index]! }; if (value) next.effort = value; else delete next.effort; rows[index] = next;
    })), `a:${index}:effort`));
    if (accounts.length || row.account) {
      const accountOptions: [string, string, boolean?][] = [['', t('policy.allowedAny')], ['default', t('policy.accountDefault')], ...accounts.map(item => [item.id, item.name] as [string, string]),
        ...(row.account && row.account !== 'default' && !accounts.some(item => item.id === row.account) ? [[row.account, `${t('policy.accountMissing')} · ${row.account}`, true] as [string, string, boolean]] : [])];
      const accountSelect = focusKey(select(t('policy.account'), accountOptions, row.account ?? '', value => edit(rows => {
        const next = { ...rows[index]! }; if (value) next.account = value; else delete next.account; rows[index] = next;
      })), `a:${index}:account`);
      accountSelect.classList.add('role-policy-field-wide'); // Account comes last in allow rows, so only it gets a full row.
      fields.append(accountSelect, accountFullValue(accountSelect));
    }
    const remove = focusKey(node('button', 'btn btn-ghost lair-engine-recheck', t('policy.allowedRemoveRow')), `a:${index}:remove`); remove.type = 'button';
    remove.disabled = disabled || list.length <= 1;
    remove.addEventListener('click', () => {
      pendingFocus = [`a:${index}:remove`, `a:${index - 1}:remove`, `a:${Math.max(0, index - 1)}:engine`, 'a:add', 'allowed'];
      edit(rows => { rows.splice(index, 1); });
    });
    actions.append(remove);
    box.append(line);
  });
  const add = focusKey(node('button', 'btn btn-ghost lair-engine-recheck role-policy-add', t('policy.allowedAddRow')), 'a:add'); add.type = 'button'; add.disabled = disabled;
  add.addEventListener('click', () => {
    pendingFocus = [`a:${list.length}:engine`, 'a:add'];
    edit(rows => { rows.push({ engine: firstEngine() }); });
  });
  box.append(add);
  return box;
}

/** Account status from snapshot values alone. Omit unknown limits to avoid implying zero percent. */
function accountStateText(state: EngineState | undefined, limitResetsAt: string | undefined, limits: EngineLimits | undefined, available = true, creditUse = false): string {
  switch (state) {
    case 'ready': {
      if (!available) return t('policy.accountBlocked');
      const known = (limits?.windows ?? []).filter(window => !passed(window) && Number.isFinite(window.usedPercent)).map(window => window.usedPercent);
      return known.length ? t('policy.stReadyUsed', { percent: percentLabel(Math.max(...known)) }) : t('policy.stReady');
    }
    case 'usage-limit':
      if (creditUse && creditsAvailable(limits)) return t('policy.stCredits');
      return limitResetsAt && !Number.isNaN(Date.parse(limitResetsAt)) ? t('policy.stLimitUntil', { when: whenLabel(limitResetsAt) }) : t('policy.stLimit');
    case 'login-required': return t('policy.stLogin');
    case 'missing': return t('policy.stMissing');
    case 'unsupported-version': return t('policy.stUnsupported');
    case 'checking': return t('policy.stChecking');
    default: return t('policy.stUnknown');
  }
}
/** Show engines supporting accounts and delegation workers with additional accounts, plus engines with saved, inherited or draft values even after account deletion. */
function representativeEngines(parent: ResolvedPolicy): EngineId[] {
  const saved = baseline.rules.delegationAccounts;
  const mine = draft.rules.delegationAccounts;
  return ENGINE_IDS.filter(engine => {
    const capabilities = app.snapshot?.engines[engine]?.capabilities;
    if (capabilities?.accounts && capabilities.worker && accountsOf(engine).length && isEngineOn(engine, app.snapshot?.engineEnabled)) return true;
    return saved?.[engine] !== undefined || mine?.[engine] !== undefined || parent.rules.delegationAccounts?.[engine] !== undefined;
  });
}
/** One primary delegation row per engine with name, account select and status. Missing key inherits, null leaves unset, 'default' uses the default and other values are account IDs. */
function representativeEditor(parent: ResolvedPolicy, layer: PolicyLayer): HTMLElement {
  const section = node('div', 'role-policy-allowed-section role-policy-rep-section');
  section.setAttribute('role', 'group'); section.setAttribute('aria-label', t('policy.repTitle'));
  const title = nameLabel(t('policy.repTitle'), 'div');
  // Handle only the section label marker here. Mark changes separately in each row's select name.
  marks.push({ chg: title.chg, scopes: [], changed: diff => diff.rules.has('delegationAccounts') });
  section.append(title.label);
  const engines = representativeEngines(parent);
  section.append(node('p', 'sp-desc', t(engines.length ? 'policy.repDesc' : 'policy.repEmpty')));
  for (const engine of engines) {
    const accounts = shownAccounts(accountsOf(engine));
    const own = draft.rules.delegationAccounts?.[engine]; // undefined inherits, null leaves unset and other entries specify values.
    const global = layer === 'global';
    const parentValue = parent.rules.delegationAccounts?.[engine];
    const parentText = typeof parentValue === 'string' ? accountLabel(engine, parentValue) : t('policy.accountAuto');
    const options: [string, string, boolean?][] = [['inherit', global ? t('policy.accountAuto') : inherited(parentText, parent.accountSources[engine] ?? 'app')]];
    if (!global) options.push(['null', t('policy.accountAuto')]);
    options.push(['default', t('policy.accountDefault')]);
    for (const item of accounts) options.push([`a:${item.id}`, `${item.name}${item.available ? '' : ` · ${t('policy.accountBlocked')}`}`]);
    if (typeof own === 'string' && own !== 'default' && !accounts.some(item => item.id === own)) options.push([`a:${own}`, `${t('policy.accountMissing')} · ${own}`, true]);
    // App scope has no parent, so null equals inheritance (app default).
    const value = own === undefined || (own === null && global) ? 'inherit' : own === null ? 'null' : own === 'default' ? 'default' : `a:${own}`;
    const wrap = node('div', 'role-policy-rep-row');
    wrap.dataset.rpRepEngine = engine;
    const line = node('div', 'sp-row role-policy-row role-policy-rule-row');
    const name = nameLabel(ENGINE_LABELS[engine]);
    const choose = focusKey(select(`${t('policy.repTitle')} · ${ENGINE_LABELS[engine]}`, options, value, picked => changeDraft(() => {
      const map = { ...(draft.rules.delegationAccounts ?? {}) };
      if (picked === 'inherit') delete map[engine];
      else if (picked === 'null') map[engine] = null;
      else map[engine] = picked === 'default' ? 'default' : picked.slice(2);
      setRepresentatives(map);
    })), `rep:${engine}`);
    line.append(name.label, choose, accountFullValue(choose));
    marks.push({ chg: name.chg, scopes: [wrap], changed: () => canon(draft.rules.delegationAccounts?.[engine]) !== canon(baseline.rules.delegationAccounts?.[engine]) });
    // Show snapshot status for the effective account after merging, including inherited values.
    const effective = merged?.rules.delegationAccounts?.[engine];
    const info = app.snapshot?.engines[engine];
    const account = typeof effective === 'string' && effective !== 'default' ? accounts.find(item => item.id === effective) : undefined;
    const missing = typeof effective === 'string' && effective !== 'default' && !account;
    const status = effective === undefined || effective === null ? t('policy.repStatusNone', { setting: recoveryText('recovery.settings.chatSwitch.label') })
      : effective === 'default' ? `${t('policy.accountDefault')} · ${app.snapshot?.engineLogins?.[engine]?.removed ? t('policy.loginRemoved') : accountStateText(info?.state, info?.limitResetsAt, info?.limits, true, app.snapshot?.engineLogins?.[engine]?.creditUse === true)}`
        : account ? `${account.name} · ${accountStateText(account.state, account.limitResetsAt, account.limits, account.available, account.creditUse === true)}`
          : `${t('policy.accountMissing')} · ${effective}`;
    wrap.append(line, node('p', 'sp-desc role-policy-rep-status', status));
    if (missing) wrap.append(node('span', 'sp-desc role-policy-warning', t('policy.accountMissingNote')));
    section.append(wrap);
  }
  return section;
}

/** Primary row context menu registered by context-menu-panels.ts. Keep synchronous and lightweight by reading only DOM data attributes and in-memory draft. */
export function representativeMenuGroups(el: Element): MenuGroup[] | null {
  const engine = (el as HTMLElement).dataset.rpRepEngine as EngineId | undefined;
  if (!engine || !ENGINE_IDS.includes(engine)) return null;
  const groups: MenuGroup[] = [];
  if (draft.rules.delegationAccounts?.[engine] !== undefined) {
    const why = saving || switchingScope ? t('policy.saving') : readLocked ? t('policy.lockedWhy') : editBlock || undefined;
    groups.push([{ label: t('policy.repReset'), disabled: why, run: () => changeDraft(() => {
      const map = { ...(draft.rules.delegationAccounts ?? {}) };
      delete map[engine];
      setRepresentatives(map);
      pendingFocus = [`rep:${engine}`];
    }) }]);
  }
  if (app.snapshot?.engines[engine]?.capabilities?.accounts) groups.push([{ label: t('policy.repOpenAccounts'), run: () => openSettings({ page: 'engines', detail: engine }) }]);
  return groups.length ? groups : null;
}

function firstChoice(models: AvailableModel[], supports: (engine: EngineId) => boolean, avoid: EngineId[] = []): RoleTarget | undefined {
  const choice = models.find(item => supports(item.engine) && !avoid.includes(item.engine)) ?? models.find(item => supports(item.engine));
  return choice ? { engine: choice.engine, model: choice.model } : undefined;
}

/** overwritten indicates a retry after the user confirmed overwriting a conflict. Skip further prompts for this save. */
async function save(policy: RolePolicy | null, overwritten = false): Promise<void> {
  if (saving || app.backendUnavailable || !app.snapshot) return;
  const { layer, session, project, state } = scopeData();
  if (policy !== null && (state === 'invalid' || state === 'unknown')) return; // Allow only deletion of unreadable policies. Saving would overwrite the original.
  if ((layer === 'session' && !session) || (layer === 'project' && !project)) return;
  if (layer !== 'global' && policy && baseline.rules.startFallback != null && policy.rules.startFallback === undefined) {
    policy = { ...policy, rules: { ...policy.rules, startFallback: null } };
  }
  const startScope = scope;
  const keepFocus = Boolean(document.getElementById('role-policy-editor')?.contains(document.activeElement));
  saving = true; saveError = ''; savedOk = false; rendered = ''; renderRolePolicy();
  let failed = false;
  try {
    const result = await window.lair.request({ kind: 'set-role-policy', scope: layer,
      ...(layer === 'session' ? { sessionId: session!.id } : {}), ...(layer === 'project' ? { projectId: project!.id } : {}), policy,
      expectedRevision: draftRevision ?? '' }); // Use an empty string for unknown revisions to deliberately trigger rejection and confirmation.
    if (layer === 'session' && result.session?.id === session?.id) scopedSession = result.session;
    loadedScope = ''; saveError = ''; customPicked = false; presetNote = '';
    if (policy !== null) {
      // Briefly show success in place of the save bar instead of a toast.
      savedOk = true;
      window.clearTimeout(savedOkTimer);
      savedOkTimer = window.setTimeout(() => {
        savedOk = false;
        const h = document.getElementById('role-policy-editor');
        if (h && document.activeElement instanceof HTMLElement && h.contains(document.activeElement) && document.activeElement.dataset.rpFocus === 'saved') pendingFocus = ['details'];
        rendered = ''; renderRolePolicy();
      }, 2500);
    }
  } catch (reason) { failed = true; saveError = messageOf(reason); lastFailed = policy === null ? 'clear' : 'save'; }
  finally {
    saving = false; await refreshAllAndWait();
    const active = document.activeElement;
    if (keepFocus && scope === startScope && (!active || active === document.body || document.getElementById('role-policy-editor')?.contains(active))) pendingFocus = failed ? ['save', 'details'] : savedOk ? ['saved', 'details'] : ['details'];
    rendered = ''; renderRolePolicy(); scheduleRender();
  }
  if (!failed || overwritten || !app.snapshot) return;
  // refreshAllAndWait skips conversations outside open panes, leaving scopedSession stale. Fetch directly before comparing revisions.
  if (layer === 'session' && session) {
    try {
      const fresh = await window.lair.sessionState(session.id, 1);
      if (fresh.session?.id === session.id) scopedSession = fresh.session;
    } catch { /* Compare current values if fetching fails. */ }
  }
  if (scope !== startScope || !app.snapshot) return;
  // A changed revision after rejection indicates edits elsewhere since draft load. Preserve the draft and ask whether to overwrite.
  const current = scopeData().revision;
  if (!isDirty() || current === undefined || current === draftRevision) return;
  const overwrite = await confirmDialog({ title: t('policy.conflictTitle'), body: t('policy.conflictBody'),
    confirmLabel: t('policy.conflictOverwrite'), defaultCancel: true });
  if (!overwrite || !isDirty() || scope !== startScope || !app.snapshot || scopeData().revision !== current) return;
  draftRevision = current;
  await save(policy, true);
}

export function renderRolePolicy(): void {
  const host = document.getElementById('role-policy-editor');
  if (!host || !app.snapshot) return;
  if (!draftRegistered) {
    draftRegistered = true;
    registerSettingsDraft({
      get name() { return t('policy.heading'); },
      dirty: () => isDirty(),
      saving: () => saving,
      discard: discardDraft,
    });
  }
  const session = currentSession();
  if ((scope.startsWith('session:') && !app.snapshot.sessions.some(item => `session:${item.id}` === scope)) || (scope.startsWith('project:') && !app.snapshot.projects.some(item => `project:${item.id}` === scope))) {
    scope = 'global'; scopedSession = null; loadedScope = ''; customPicked = false; presetNote = ''; unfilledSlots.clear();
  }
  const data = scopeData();
  readLocked = data.state === 'invalid' || data.state === 'unknown';
  const blockWhy = delegationChangeBlock();
  editBlock = blockWhy ?? '';
  if (loadedScope !== scope || !isDirty() && !saving) {
    // Never initialize unreadable layers as active empty policies. Saving is blocked. Show partial reads (unknown) read-only.
    draft = data.saved ? structuredClone(data.saved) : { roles: {}, rules: {} };
    if (data.layer === 'global') delete draft.rules.startFallback;
    baseline = structuredClone(draft); // Compare against this value before saving.
    loadedScope = scope;
    draftRevision = data.revision; // Capture draft and revision together at the same instant.
  }
  const models = availableModels();
  const key = JSON.stringify([scope, mainEngine, draft, data.parent, app.snapshot.projects.map(item => [item.id, item.name]), session?.id, session?.title, data.session?.title, models, app.snapshot.engines, app.snapshot.engineLogins, [...unfilledSlots], switchingScope,
    data.fullSession?.engine, data.fullSession?.account, // Conversation account used for blank account fields. Add only a scalar to the existing key without new serialization.
    saving, policyDiff(draft, baseline).count, customPicked, presetNote, savedOk, data.saved?.preset, saveError, blockWhy, app.backendUnavailable, app.snapshot.delegation.enabled, app.snapshot.delegation.policyInvalid, app.snapshot.delegation.policyState, data.state, uiLanguage(), lastFailed]);
  if (key === rendered) { pendingFocus = null; return; }
  const label = document.querySelector('#row-delegation .sp-label');
  if (label) {
    const notice = label.querySelector('.delegation-notice') ?? node('span', 'delegation-notice sp-desc lair-wrap');
    notice.textContent = [startText('start.board.usageNotice'), startText('start.board.limitsNotice')].join(' ');
    if (!notice.parentElement) label.append(notice);
  }
  const focusedNotes = host.contains(document.activeElement) && document.activeElement instanceof HTMLTextAreaElement
    ? { start: document.activeElement.selectionStart, end: document.activeElement.selectionEnd } : null;
  const activeKey = document.activeElement instanceof HTMLElement && host.contains(document.activeElement) ? document.activeElement.dataset.rpFocus : undefined;
  const wanted = pendingFocus ?? (activeKey ? [activeKey] : []);
  pendingFocus = null;
  rendered = key;
  renderData = data; merged = mergeDraft(data); // Merge once this render for primary rows, targets and model lists to share.
  const fragment = document.createDocumentFragment();
  marks = [];
  const scopes: [string, string][] = [['global', t('policy.global')], ...app.snapshot.projects.map(item => [`project:${item.id}`, item.name] as [string, string])];
  if (session) scopes.push([`session:${session.id}`, t('policy.session', { title: session.title })]);
  if (scope.startsWith('session:') && data.session && data.session.id !== session?.id) {
    scopes.push([scope, t('policy.session', { title: data.session.title })]);
  }
  const scopeName = scopes.find(([id]) => id === scope)?.[1] ?? t('policy.global');
  // Header shows row name and first description sentence with scope on the right.
  const head = node('div', 'sp-row role-policy-row role-policy-head');
  const headLabel = node('div', 'sp-label');
  const headName = node('span', 'cv-name'); headName.append(node('span', '', t('policy.heading')));
  const headDesc = node('span', 'cv-desc'); headDesc.append(node('span', 'sp-desc', t('policy.headDesc')));
  headLabel.append(headName, headDesc);
  head.append(headLabel, focusKey(select(t('policy.scope'), scopes, scope, value => { void changeScope(value); }, false), 'scope'));
  fragment.append(head);
  if (readLocked) { const locked = node('p', 'sp-note role-policy-warning', t(`policy.${data.state === 'invalid' ? 'unreadable' : 'unknown'}.${data.layer}`)); locked.setAttribute('role', 'alert'); fragment.append(locked); }
  else if (data.state === 'retired') fragment.append(node('p', 'sp-note', t('policy.retiredNote')));
  if (!app.snapshot.delegation.enabled) fragment.append(node('p', 'sp-note', t('policy.disabled')));
  const presets = node('div', 'cv-presets');
  presets.setAttribute('role', 'group'); presets.setAttribute('aria-label', t('policy.presetGroup'));
  const presetButtons = new Map<string, HTMLButtonElement>();
  const presetClosed = saving || switchingScope || app.backendUnavailable || readLocked || Boolean(blockWhy);
  for (const id of [...PRESET_IDS, 'custom'] as const) {
    const button = focusKey(node('button', 'btn btn-ghost btn-sm', t(`policy.preset.${id}`)), `preset:${id}`); button.type = 'button'; button.disabled = presetClosed;
    button.title = readLocked ? t('policy.lockedWhy') : blockWhy ? blockWhy : t(`policy.presetDesc.${id}`);
    presetButtons.set(id, button);
    button.addEventListener('click', () => {
      if (id === 'custom') {
        // Keep values intact, expand editing and focus the first role's usage.
        const savedPreset = scopeData().saved?.preset;
        presetNote = isDirty() ? t('policy.noteDirty')
          : savedPreset === 'custom' ? t('policy.noteSavedCustom')
          : savedPreset ? t('policy.noteFrom', { name: t(`policy.preset.${savedPreset}`) }) : t('policy.noteFromSaved');
        draft.preset = 'custom'; customPicked = true; expanded = true; rendered = ''; renderRolePolicy();
        host.querySelector<HTMLSelectElement>('.role-policy-details select')?.focus();
        return;
      }
      draft = fillPreset(id, models, draft); // Presets leave allowed targets and primary delegation accounts unchanged from the preceding draft.
      unfilledSlots.clear();
      for (const role of ROLE_IDS) {
        if (PRESETS[id].roles[role].use === 'delegate' && PRESETS[id].roles[role].first && !draft.roles[role]?.targets?.length) unfilledSlots.add(role);
      }
      if (draft.rules.notes === 'lair-dev') draft.rules.notes = t('policy.lairRules');
      else if (draft.rules.notes === DEV_RULES_MARKER) draft.rules.notes = t('policy.devRules');
      customPicked = false; presetNote = t('policy.noteFilled', { name: t(`policy.preset.${id}`) });
      rendered = ''; renderRolePolicy();
    });
    presets.append(button);
  }
  fragment.append(presets);
  const stateBox = node('div', 'cv-pstate'); stateBox.setAttribute('aria-live', 'polite');
  const stateMain = node('div'); const stateSub = node('div');
  stateBox.append(stateMain, stateSub);
  fragment.append(stateBox);
  const details = node('details', 'role-policy-details role-policy-pol'); details.open = expanded;
  details.addEventListener('toggle', () => { expanded = details.open; });
  const summary = focusKey(node('summary', 'sp-label', t('policy.details')), 'details');
  details.append(summary);
  const polIn = node('div', 'role-policy-polin');
  const rolesBundle = node('section', 'role-policy-bundle role-policy-bundle-roles');
  rolesBundle.append(node('h4', 'role-policy-bundle-title', t('policy.bundleRoles')));
  const engineRow = node('label', 'sp-row role-policy-row');
  engineRow.append(node('span', '', t('policy.mainEngine')), focusKey(select(t('policy.mainEngine'), [
    ['', t('policy.allMain')], ...ENGINE_IDS.filter(engine => isPublicEngine(engine) || engine === mainEngine).map(engine => [engine, ENGINE_LABELS[engine]] as [string, string]),
  ], mainEngine ?? '', value => {
    mainEngine = value ? value as EngineId : undefined;
    renderRolePolicy();
  }, false), 'mainEngine'));
  rolesBundle.append(engineRow, node('p', 'sp-desc', t('policy.mainHint')));
  const rolesGrid = node('div', 'role-policy-roles');
  const rolesHead = node('div', 'role-policy-roles-h');
  rolesHead.append(node('span', '', t('policy.colRole')), node('span', '', t('policy.colUse')), node('span', '', t('policy.colTarget')));
  rolesGrid.append(rolesHead);
  for (const role of ROLE_IDS) {
    const entry = draft.roles[role] ?? {};
    const row = node('div', 'role-policy-role-row');
    const roleCol = node('div', 'role-policy-role-col');
    const { label, chg } = nameLabel(t(`policy.role.${role}`), 'div');
    label.append(node('span', 'sp-desc', t(`policy.roleDesc.${role}`)));
    roleCol.append(label);
    marks.push({ chg, scopes: [row], changed: changes => changes.roles.has(role) });
    const uses: [string, string][] = [['inherit', t('policy.inheritUse', { value: t(`policy.${data.parent.roles[role].use}`) })], ['delegate', t('policy.delegate')], ['main', t('policy.main')]];
    if (OPTIONAL_ROLES.has(role)) uses.push(['off', t('policy.off')]);
    const useCol = node('div', 'role-policy-use-cell');
    useCol.append(node('span', 'role-policy-col-label', t('policy.colUse')));
    const useSelect = focusKey(select(`${t(`policy.role.${role}`)} · ${t('policy.use')}`, uses, entry.use ?? 'inherit', value => changeDraft(() => {
      const next: RoleEntry = draft.roles[role] ??= {}; if (value === 'inherit') delete next.use; else next.use = value as RoleEntry['use'];
    })), `use:${role}`);
    useCol.append(useSelect);
    if (entry.use === undefined) useCol.append(node('span', 'sp-desc role-policy-use-source', t('policy.useSource', { source: t(`policy.source.${data.parent.roles[role].useSource}`) })));
    const targetCol = node('div', 'role-policy-target-cell');
    targetCol.append(node('span', 'role-policy-col-label', t('policy.colTarget')));
    if ((entry.use ?? data.parent.roles[role].use) === 'delegate') targetCol.append(targetsEditor(role, models));
    else targetCol.append(node('span', 'sp-desc role-policy-target-na', t('policy.targetsNotApplied')));
    row.append(roleCol, useCol, targetCol);
    rolesGrid.append(row);
  }
  rolesBundle.append(rolesGrid);
  polIn.append(rolesBundle);
  const rulesBundle = node('section', 'role-policy-bundle role-policy-bundle-rules');
  rulesBundle.append(node('h4', 'role-policy-bundle-title', t('policy.bundleRules')));
  function rule<K extends 'frequency' | 'reviewRounds' | 'allowWrite' | 'startFallback'>(name: K, values: [RoleRules[K], string][]): void {
    const source = data.parent.ruleSources[name];
    const inheritedValue = values.find(([value]) => value === data.parent.rules[name])?.[1] ?? String(data.parent.rules[name]);
    const inheritLabel = name === 'startFallback' && source === 'app' ? t('policy.startFallbackInherit', { value: inheritedValue }) : inherited(inheritedValue, source);
    const options: [string, string][] = [['inherit', inheritLabel], ...values.map(([value, text]) => [String(value), text] as [string, string])];
    const title = t(`policy.${name as 'frequency' | 'reviewRounds' | 'allowWrite' | 'startFallback'}`);
    const input = focusKey(select(title, options, draft.rules[name] == null ? 'inherit' : String(draft.rules[name]), value => changeDraft(() => {
      if (value === 'inherit') delete draft.rules[name]; else draft.rules[name] = values.find(([item]) => String(item) === value)![0];
    })), `rule:${name}`);
    const row = ruleRow(name, title, input);
    if (name === 'startFallback' && merged?.rules.startFallback) {
      row.append(node('p', 'sp-note', recoveryText('recovery.settings.order.warn')));
    }
    rulesBundle.append(row);
  }
  rule('frequency', ['low', 'normal', 'high'].map(value => [value as RoleRules['frequency'], `${t(`policy.frequency.${value as RoleRules['frequency']}`)} · ${t(`policy.frequencyDesc.${value as RoleRules['frequency']}`)}`]));
  rule('reviewRounds', [[0, t('policy.rounds0')], [1, t('policy.rounds1')], [2, t('policy.rounds2')]]);
  rule('allowWrite', [[true, t('policy.on')], [false, t('policy.no')]]);
  const startOptions: [boolean, string][] = [[true, t('policy.mainAppliesOn')], [false, t('policy.mainAppliesOff')]];
  if (data.layer === 'global') {
    const value = t(data.parent.rules.startFallback ? 'policy.mainAppliesOn' : 'policy.mainAppliesOff');
    const settings = node('button', 'btn btn-ghost btn-sm', t('policy.startFallbackSettings'));
    settings.type = 'button';
    settings.addEventListener('click', () => openSettings({ page: 'conversation', row: 'row-recovery-order' }));
    rulesBundle.append(ruleRow('startFallback', t('policy.startFallback'), node('span', '', t('policy.startFallbackApp', { value })), settings));
  } else rule('startFallback', startOptions);
  const allowedSection = node('div', 'role-policy-allowed-section');
  const allowedTitle = nameLabel(t('policy.allowedTargets'), 'div');
  marks.push({ chg: allowedTitle.chg, scopes: [allowedSection], changed: diff => diff.rules.has('allowedTargets') });
  allowedSection.append(allowedTitle.label, allowedTargetsEditor(data.parent));
  rulesBundle.append(allowedSection);
  rulesBundle.append(representativeEditor(data.parent, data.layer));
  polIn.append(rulesBundle);
  const notesBundle = node('section', 'role-policy-bundle role-policy-bundle-notes');
  const notesTitle = nameLabel(t('policy.bundleNotes'), 'div');
  marks.push({ chg: notesTitle.chg, scopes: [notesBundle], changed: diff => diff.rules.has('notes') });
  notesBundle.append(notesTitle.label);
  const notes = node('textarea', 'role-policy-notes'); notes.maxLength = 2000; notes.rows = 4; notes.setAttribute('aria-label', t('policy.notes'));
  notes.value = draft.rules.notes ?? data.parent.rules.notes;
  notes.disabled = draft.rules.notes === undefined || saving || switchingScope || app.backendUnavailable || readLocked || Boolean(editBlock);
  if (readLocked) notes.title = t('policy.lockedWhy'); else if (editBlock) notes.title = editBlock;
  notes.addEventListener('input', () => {
    draft.rules.notes = notes.value; draft.preset = 'custom'; customPicked = true; presetNote = '';
    liveUpdate?.();
  });
  const notesInner = node('div', 'role-policy-notes-inner');
  const notesMode = focusKey(select(t('policy.notes'), [['inherit', t('policy.notesInherit', { source: t(`policy.source.${data.parent.ruleSources.notes}`) })], ['own', t('policy.notesOwn')]], draft.rules.notes === undefined ? 'inherit' : 'own', value => changeDraft(() => {
    if (value === 'inherit') delete draft.rules.notes; else draft.rules.notes = data.parent.rules.notes;
  })), 'notes-mode');
  notesInner.append(notesMode, notes);
  notesBundle.append(notesInner);
  polIn.append(notesBundle);
  details.append(polIn); fragment.append(details);
  const barSlot = node('div');
  fragment.append(barSlot);
  fragment.append(node('p', 'sp-note', t('policy.tierNote')), node('p', 'sp-note', t('policy.next')));
  const actions = node('div', 'lair-settings-actions');
  const clearButton = focusKey(node('button', 'btn btn-ghost lair-engine-recheck', t('policy.clear')), 'clear'); clearButton.type = 'button'; clearButton.disabled = saving || switchingScope || app.backendUnavailable || Boolean(blockWhy);
  if (blockWhy) clearButton.title = blockWhy;
  clearButton.addEventListener('click', () => { void confirmDialog({ title: t('policy.clearTitle'), body: t(readLocked ? 'policy.clearUnreadableBody' : 'policy.clearBody'), confirmLabel: t('policy.clear'), defaultCancel: true }).then(yes => { if (yes) void save(null); }); });
  actions.append(clearButton); fragment.append(actions);
  if (blockWhy) fragment.append(node('p', 'sp-note', blockWhy));

  const setText = (element: HTMLElement, text: string): void => { if (element.textContent !== text) element.textContent = text; };
  const renderBar = (changes: ReturnType<typeof policyDiff>): void => {
    const open = changes.count > 0 || saving || Boolean(saveError);
    const signature = open ? `bar|${saving}|${saveError}|${lastFailed}` : savedOk ? 'ok' : '';
    if (barSlot.dataset.signature === signature) return;
    barSlot.dataset.signature = signature;
    if (!open) {
      if (!savedOk) { barSlot.replaceChildren(); return; }
      const ok = focusKey(node('div', 'cv-savebar is-ok', t('policy.saved')), 'saved'); ok.setAttribute('role', 'status'); ok.tabIndex = -1;
      barSlot.replaceChildren(ok); return;
    }
    const bar = node('div', 'cv-savebar');
    bar.append(node('span', '', saving ? t('policy.saving') : t('policy.saveBar', { scope: scopeName })));
    // request-gate rejects read-only saves. Disable the button and explain in its title.
    // Retry failed deletion without repeating confirmation. Even unreadable policies allow deletion.
    const clearAgain = Boolean(saveError) && lastFailed === 'clear';
    const saveButton = focusKey(node('button', 'btn btn-primary btn-sm', t(clearAgain ? 'policy.clearRetry' : 'policy.save')), 'save'); saveButton.type = 'button';
    saveButton.disabled = saving || switchingScope || app.backendUnavailable || Boolean(blockWhy) || (readLocked && !clearAgain);
    if (readLocked && !clearAgain) saveButton.title = t('policy.lockedWhy'); else if (blockWhy) saveButton.title = blockWhy;
    saveButton.addEventListener('click', () => { void (clearAgain ? save(null) : save(structuredClone(draft))); });
    bar.append(saveButton);
    if (saveError) { const failed = node('span', 'cv-savebar-err', t('policy.saveRejected', { reason: saveError })); failed.setAttribute('role', 'alert'); bar.append(failed); }
    barSlot.replaceChildren(bar);
  };
  const update = (): void => {
    const changes = policyDiff(draft, baseline);
    const shown = customPicked ? 'custom' : draft.preset;
    for (const [id, button] of presetButtons) button.setAttribute('aria-pressed', String(id === shown));
    const nameOf = (id: PresetId | 'custom' | undefined): string => id ? t(`policy.preset.${id}`) : t('policy.stateNone');
    setText(stateMain, changes.count > 0 ? t('policy.stateDirty', { name: nameOf(shown), n: String(changes.count) }) : t('policy.stateSaved', { name: nameOf(data.saved?.preset) }));
    setText(stateSub, presetNote || (shown ? t(`policy.presetDesc.${shown}`) : ''));
    stateSub.hidden = !stateSub.textContent;
    for (const mark of marks) {
      const changed = mark.changed(changes);
      mark.chg.hidden = !changed;
      for (const scopeElement of mark.scopes) {
        const fields = scopeElement.matches('select, textarea') ? [scopeElement] : Array.from(scopeElement.querySelectorAll<HTMLElement>('select, textarea'));
        for (const field of fields) {
          const base = field.dataset.baseLabel ??= field.getAttribute('aria-label') ?? '';
          field.setAttribute('aria-label', changed ? t('policy.changedLabel', { label: base }) : base);
        }
      }
    }
    renderBar(changes);
  };
  liveUpdate = update;
  update();
  // Close context menus originating inside this editor on rerender because their targets disappear.
  closeContextMenuIn(host);
  host.replaceChildren(fragment);
  fitAccountValues(host);
  if (!accountFitObserver && typeof ResizeObserver !== 'undefined') {
    accountFitObserver = new ResizeObserver(() => { const h = document.getElementById('role-policy-editor'); if (h) fitAccountValues(h); });
    accountFitObserver.observe(host);
  }
  if (focusedNotes && !notes.disabled) { notes.focus(); notes.setSelectionRange(focusedNotes.start, focusedNotes.end); return; }
  if (focusedNotes) return;
  for (const name of wanted) {
    const target = host.querySelector<HTMLElement>(`[data-rp-focus="${CSS.escape(name)}"]`);
    if (!target) continue;
    if ((target instanceof HTMLButtonElement || target instanceof HTMLSelectElement) && target.disabled) continue;
    if (target.getClientRects().length === 0) continue;
    target.focus();
    break;
  }
}
