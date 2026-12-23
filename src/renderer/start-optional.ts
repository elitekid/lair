/**
 * Optional customization card on the final onboarding screen after required account and folder setup.
 * Show default AI for new chats, companion AI, approval mode and display. Save each change immediately via settings requests.
 * start-board.ts ui owns state and redraws only as needed. This module only renders, receiving host callbacks without calling start-board.
 */
import { ENGINE_LABELS, type ApprovalMode, type EngineId, type EngineModel, type Snapshot, type UiThemePreference } from '../shared/contracts.js';
import { visibleEngineIds } from '../logic/engines.js';
import { withStored } from './listed-model-browser.js';
import { UI_LANGUAGE_NATIVE_NAMES, type UiLanguageSetting } from '../shared/i18n/core.js';
import { t as startText } from '../shared/i18n/start.js';
import { t as modelsText } from '../shared/i18n/models.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { GUEST_FEATURE_ACCOUNTS_V2 } from '../remote/shared.js';
import { delegationChangeBlock } from './direct-delegation.js';
import { engineDisplayName } from './engine-label.js';
import { hostSupports } from './host-features.js';
import { approvalUnchosen } from './state.js';
import { node } from './util.js';

/**
 * Avoid importing settings and model selection directly since they cycle back through start-view.
 * app.ts registers once. Before registration language and settings actions do nothing and model and approval labels use raw IDs and values.
 */
export interface OptionalSettingsHooks {
  /** Save language like settings including reload recovery. Return kind 'failed' with reason on failure. */
  commitUiLanguage(value: UiLanguageSetting, options: { skipSame?: boolean }): Promise<{ kind: string; reason?: string }>;
  uiLanguageSettingNow(): UiLanguageSetting;
  /** Open delegation activation in settings. */
  openDelegationSettings(): void;
  /** Open new conversation approval settings. */
  openApprovalSettings(): void;
  /** Model display name using local account model naming when supplied. */
  modelLabel(engine: EngineId, model: string, account?: string): string;
  /** Approval labels follow model-picker APPROVAL_NAMES key order for board buttons. */
  approvalNames: Record<ApprovalMode, string>;
}

let settingsHooks: OptionalSettingsHooks | null = null;

export function setOptionalSettingsHooks(next: OptionalSettingsHooks): void { settingsHooks = next; }

export const modelLabel = (engine: EngineId, model: string, account?: string): string => settingsHooks?.modelLabel(engine, model, account) ?? model;
export const uiLanguageSettingNow = (): UiLanguageSetting => settingsHooks?.uiLanguageSettingNow() ?? window.lair.uiLanguageSetting;
export const commitUiLanguage = async (value: UiLanguageSetting, options: { skipSame?: boolean } = {}): Promise<{ kind: string; reason?: string }> =>
  settingsHooks ? settingsHooks.commitUiLanguage(value, options) : { kind: 'same' };
export const openDelegationSettings = (): void => { settingsHooks?.openDelegationSettings(); };
export const openApprovalSettings = (): void => { settingsHooks?.openApprovalSettings(); };
const approvalName = (mode: ApprovalMode): string => settingsHooks?.approvalNames[mode] ?? mode;
const approvalModes = (): ApprovalMode[] => settingsHooks ? Object.keys(settingsHooks.approvalNames) as ApprovalMode[] : [];

export type OptRow = 'default' | 'others' | 'approval' | 'display';

/** State and actions supplied by start-board.ts. */
export interface OptHost {
  row: OptRow | '';
  busy: OptRow | '';
  error: string;
  errorRow: OptRow | '';
  /** Engine displayed in the default AI editor. Changes affect only the view until saved. Fall back to saved default when empty. */
  pickEngine: EngineId | '';
  theme: UiThemePreference | null;
  /** Login error originating in this editor, matching the account screen. */
  linkError: string;
  /** Hide default AI, companion AI and approval rows in view-only mode. */
  limited: boolean;
  blocked(): boolean;
  toggle(row: OptRow): void;
  pick(engine: EngineId): void;
  save(row: OptRow, work: () => Promise<unknown>, refresh?: boolean): void;
  linkButton(label: string, role: string, run: () => void, disabled?: boolean): HTMLButtonElement;
  /** Signed-in ready engines. */
  readyEngines(): EngineId[];
  /** Readiness and model choices for the saved default account, preferring any list reported by the additional account. */
  target(engine: EngineId): { ready: boolean; models: EngineModel[] };
  /** Claude, Codex and Grok rows retain status badges and board connection and login flows. Other ready engines get status rows. */
  engineRows(): HTMLElement[];
  openDelegationSettings(): void;
  openApprovalSettings(): void;
  setLanguage(value: UiLanguageSetting): Promise<void>;
  setTheme(value: UiThemePreference): Promise<void>;
}

function segment(label: string, items: Array<{ value: string; label: string; on: boolean; disabled?: boolean }>, host: OptHost, pick: (value: string) => void, role: string): HTMLElement {
  const group = node('div', 'sb-seg');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', label);
  for (const item of items) {
    const element = node('button', `btn sv2-btn is-small sb-seg-opt${item.on ? ' is-active' : ''}`, item.label);
    element.type = 'button';
    element.dataset.role = `${role}:${item.value}`;
    element.setAttribute('aria-pressed', String(item.on));
    element.disabled = Boolean(item.disabled) || host.blocked();
    element.addEventListener('click', () => { if (!item.on) pick(item.value); });
    group.append(element);
  }
  return group;
}

function fieldLabel(value: string): HTMLElement { return node('div', 'sb-opt-label', value); }

// Value rows

function defaultValue(snapshot: Snapshot): string {
  const saved = snapshot.newChatDefault;
  const parts = [engineDisplayName(saved.engine), modelLabel(saved.engine, saved.model, saved.accounts?.[saved.engine] ?? undefined)];
  const effort = saved.efforts?.[saved.engine];
  if (effort) parts.push(effort);
  return parts.join(' · ');
}

function displayValue(host: OptHost): string {
  const language = uiLanguageSettingNow();
  const languageName = language === 'system' ? startText('start.board.optSystem') : UI_LANGUAGE_NATIVE_NAMES[language];
  const theme = host.theme === 'dark' ? startText('start.board.optDark') : host.theme === 'light' ? startText('start.board.optLight') : startText('start.board.optSystem');
  return `${languageName} · ${theme}`;
}

// Editors

function defaultEditor(snapshot: Snapshot, host: OptHost): HTMLElement {
  const box = node('div', 'sb-opt-edit');
  const saved = snapshot.newChatDefault;
  const ids = visibleEngineIds(snapshot.engines, saved.engine, snapshot.engineEnabled).filter(id => host.target(id).ready);
  if (!ids.length) { box.append(node('p', 'sb-text sb-muted lair-wrap', startText('start.board.optNoEngine'))); return box; }
  const shown = host.pickEngine && ids.includes(host.pickEngine) ? host.pickEngine : ids.includes(saved.engine) ? saved.engine : ids[0];
  const current = saved.models[shown] || '';
  const models = withStored(host.target(shown).models, current, shown);
  // Save via conversation default settings requests. Preserve saved account fields and clear the field for no default (null).
  const raw = saved.accounts?.[shown];
  const accountPart: { account?: string | null } = hostSupports(GUEST_FEATURE_ACCOUNTS_V2) && raw !== null ? { account: raw ?? null } : {};
  const send = (model: string, effort?: string | null) => host.save('default', () => window.lair.request({ kind: 'set-new-chat-default', engine: shown, model, ...accountPart, ...(effort !== undefined ? { effort } : {}) }));
  box.append(fieldLabel(startText('start.board.optEngine')),
    segment(startText('start.board.optEngine'), ids.map(id => ({ value: id, label: engineDisplayName(id), on: id === shown })), host, value => host.pick(value as EngineId), 'opt-engine'));
  if (models.length) {
    box.append(fieldLabel(startText('start.board.optModel')));
    const savedHere = shown === saved.engine;
    if (models.length > 4) {
      const select = node('select', 'lair-input sb-input sb-opt-select');
      select.setAttribute('aria-label', startText('start.board.optModel'));
      select.dataset.role = 'opt-model';
      const placeholder = node('option', '', modelsText('models.choose'));
      placeholder.value = ''; placeholder.disabled = true; placeholder.selected = !savedHere || !models.some(item => item.id === current);
      select.append(placeholder);
      for (const item of models) {
        const option = node('option', '', wireLocal(item.labelI18n, item.label));
        option.value = item.id; option.selected = savedHere && item.id === current;
        select.append(option);
      }
      select.disabled = host.blocked();
      select.addEventListener('change', () => { if (select.value) send(select.value); });
      box.append(select);
    } else {
      box.append(segment(startText('start.board.optModel'), models.map(item => ({ value: item.id, label: wireLocal(item.labelI18n, item.label), on: savedHere && item.id === current })), host, value => send(value), 'opt-model'));
    }
    const entry = savedHere ? models.find(item => item.id === current) : undefined;
    if (entry?.efforts?.length) {
      const now = saved.efforts?.[shown] ?? null;
      box.append(fieldLabel(startText('start.board.optEffort')),
        segment(startText('start.board.optEffort'), [{ value: '', label: modelsText('models.effort.base'), on: now === null }, ...entry.efforts.map(item => ({ value: item.value, label: item.value, on: now === item.value }))],
          host, value => send(current, value || null), 'opt-effort'));
    }
  }
  return box;
}

function othersEditor(snapshot: Snapshot, host: OptHost): HTMLElement {
  const box = node('div', 'sb-opt-edit');
  const rows = node('div', 'sb-rows');
  rows.append(...host.engineRows());
  box.append(rows);
  if (host.linkError) {
    const alert = node('p', 'sb-error lair-wrap', host.linkError);
    alert.setAttribute('role', 'alert');
    box.append(alert);
  }
  const setting = snapshot.delegation;
  const why = delegationChangeBlock();
  const line = node('div', 'sb-opt-switch');
  const state = setting?.enabled ? startText('start.board.optDelegationOn') : startText('start.board.optDelegationOff');
  line.append(node('span', 'sb-opt-switch-name lair-wrap', startText('start.board.optDelegation')), node('span', 'sb-opt-switch-state', state));
  if (setting?.enabled) {
    const off = node('button', 'btn sv2-btn is-small', startText('start.board.optDelegationTurnOff'));
    off.type = 'button'; off.dataset.role = 'opt-delegation-off'; off.title = why;
    off.disabled = host.blocked() || Boolean(why);
    off.addEventListener('click', () => host.save('others', () => window.lair.request({ kind: 'set-delegation', enabled: false })));
    line.append(off);
    box.append(line);
  } else {
    // Activation requires the settings consent dialog. Route users there without enabling from this board.
    line.append(host.linkButton(startText('start.board.optDelegationOpen'), 'opt-delegation-open', () => host.openDelegationSettings()));
    box.append(line, node('p', 'sb-text sb-muted lair-wrap', startText('start.board.optDelegationNote')));
  }
  box.append(node('p', 'sb-note lair-wrap', [startText('start.board.usageNotice'), startText('start.board.limitsNotice')].join(' ')));
  return box;
}

function approvalEditor(snapshot: Snapshot, host: OptHost): HTMLElement {
  const box = node('div', 'sb-opt-edit');
  const mode = approvalUnchosen(snapshot) ? null : snapshot.newChatDefault.approval ?? 'full';
  const note = node('div', 'sb-opt-switch');
  note.append(node('span', 'sb-opt-switch-name sb-muted lair-wrap', startText('start.board.optApprovalFull')),
    host.linkButton(startText('start.board.optApprovalOpen'), 'opt-approval-open', () => host.openApprovalSettings()));
  box.append(segment(modelsText('models.default.approvalAria'), approvalModes().map(item => ({ value: item, label: approvalName(item), on: item === mode, disabled: item === 'full' })),
    host, value => host.save('approval', () => window.lair.request({ kind: 'set-new-chat-approval', approval: value as ApprovalMode })), 'opt-approval'),
  note);
  return box;
}

function displayEditor(host: OptHost): HTMLElement {
  const box = node('div', 'sb-opt-edit');
  const language = uiLanguageSettingNow();
  const theme = host.theme ?? 'system';
  box.append(fieldLabel(startText('start.board.optLanguage')),
    segment(startText('start.board.optLanguage'), [
      { value: 'system', label: startText('start.board.optSystem'), on: language === 'system' },
      { value: 'ko', label: UI_LANGUAGE_NATIVE_NAMES.ko, on: language === 'ko' },
      { value: 'en', label: UI_LANGUAGE_NATIVE_NAMES.en, on: language === 'en' },
    ], host, value => { void host.setLanguage(value as UiLanguageSetting); }, 'opt-language'),
  fieldLabel(startText('start.board.optTheme')),
  segment(startText('start.board.optTheme'), [
    { value: 'system', label: startText('start.board.optSystem'), on: theme === 'system' },
    { value: 'dark', label: startText('start.board.optDark'), on: theme === 'dark' },
    { value: 'light', label: startText('start.board.optLight'), on: theme === 'light' },
  ], host, value => { void host.setTheme(value as UiThemePreference); }, 'opt-theme'));
  return box;
}

/** Four rows with only one expanded at once. Show save failures on one line below the affected row. */
export function optionalLines(snapshot: Snapshot, host: OptHost): HTMLElement[] {
  const rows: Array<{ id: OptRow; name: string; value: string; editor: () => HTMLElement }> = [];
  if (!host.limited) {
    rows.push({ id: 'default', name: startText('start.board.optRowDefault'), value: defaultValue(snapshot), editor: () => defaultEditor(snapshot, host) });
    const ready = host.readyEngines().map(id => ENGINE_LABELS[id]);
    rows.push({ id: 'others', name: startText('start.board.optRowOthers'), value: ready.length ? ready.join(' · ') : startText('start.board.optNone'), editor: () => othersEditor(snapshot, host) });
    const mode = snapshot.newChatDefault.approval ?? 'full';
    rows.push({ id: 'approval', name: startText('start.board.optRowApproval'), value: approvalUnchosen(snapshot) ? modelsText('models.approval.unset') : approvalName(mode), editor: () => approvalEditor(snapshot, host) });
  }
  rows.push({ id: 'display', name: startText('start.board.optRowDisplay'), value: displayValue(host), editor: () => displayEditor(host) });
  return rows.map(item => {
    const open = host.row === item.id;
    const wrap = node('div', 'sb-opt');
    wrap.dataset.optRow = item.id;
    const line = node('div', 'sb-optline');
    const toggle = host.linkButton(open ? startText('start.board.close') : startText('start.board.change'), `opt:${item.id}`, () => host.toggle(item.id));
    toggle.setAttribute('aria-expanded', String(open));
    line.append(node('span', 'sb-opt-name lair-wrap', item.name), node('span', 'sb-opt-value lair-wrap', host.busy === item.id ? startText('start.board.optSaving') : item.value), toggle);
    wrap.append(line);
    if (open) wrap.append(item.editor());
    if (host.error && host.errorRow === item.id) {
      const alert = node('p', 'sb-error lair-wrap', host.error);
      alert.setAttribute('role', 'alert');
      wrap.append(alert);
    }
    return wrap;
  });
}
