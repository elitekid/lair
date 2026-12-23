// Direct delegation lets users assign work to a worker without going through the main chat.
// The composer button and command palette open the same dialog, including for full-access remote owners. The remote request-gate checks permissions.
import { CHECK_TIMEOUT_DEFAULT, DELEGATION_TIMEOUT_DEFAULT, DELEGATION_TIMEOUT_MAX, ENGINE_IDS, ENGINE_LABELS, WRITE_TIMEOUT_DEFAULT,
  type DelegateTargetInput, type EngineId, type EngineInfo, type EngineModel, type WorkerMode } from '../shared/contracts.js';
import { ROLE_IDS, SCREEN_ENGINES, type RoleId } from '../shared/role-policy.js';
import { roleDefaultMode } from '../logic/role-policy-core.js';
import { isEngineOn, shownAccounts } from '../logic/engines.js';
import { listedModel } from './listed-model-browser.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as policyText } from '../shared/i18n/policy.js';
import { t as resultText } from '../shared/i18n/result.js';
import { engineInstallBusy } from './engine-label.js';
import { onModalDismiss, openModal, toast } from './modals.js';
import { app, isNoFolderPathShape, refreshAllAndWait, scheduleRender } from './state.js';
import { messageOf, node } from './util.js';
import { inputBlockReason, inputOpen, } from './view-only.js';

const MODES: readonly WorkerMode[] = ['research', 'generate', 'write', 'check'];
const modeLabel = (mode: WorkerMode): string => resultText(`result.deleg.mode.${mode}`);
const timeoutDefault = (mode: WorkerMode): number => mode === 'write' ? WRITE_TIMEOUT_DEFAULT : mode === 'check' ? CHECK_TIMEOUT_DEFAULT : DELEGATION_TIMEOUT_DEFAULT;

/** Dialog values. With continueOf, other fields only display actual previous values and are omitted from requests. */
export interface DirectPrefill { task?: string; mode?: WorkerMode; role?: RoleId; target?: DelegateTargetInput; folder?: string; timeoutMinutes?: number; fromRun?: true; continueOf?: string }

/** Reason to disable delegation actions (assign, stop, approve command), empty when enabled. */
export function delegationChangeBlock(): string {

  return inputOpen() ? '' : inputBlockReason();
}

/** Reason to block this dialog, empty when available locally or to full-access remote owners (another Lair app or web workspace). Disable upfront for read-only users because request-gate rejects them. */
export function directDelegationBlock(sessionId: string | undefined): string {
  const closed = delegationChangeBlock();
  if (closed) return closed;
  const summary = sessionId ? app.snapshot?.sessions.find(item => item.id === sessionId) : undefined;
  if (!summary) return composerText('composer.direct.noChat');
  if (summary.temporary) return composerText('composer.direct.temporary');
  return '';
}

function engineReady(info: EngineInfo | undefined): boolean {
  return Boolean(info?.capabilities?.worker && !['missing', 'unsupported-version'].includes(info.state) && !engineInstallBusy(info));
}

function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  const wrap = node('label', 'dd-field');
  wrap.append(node('span', 'dd-label', label), control);
  if (hint) wrap.append(node('span', 'dd-hint', hint));
  return wrap;
}

function select(label: string, options: [string, string, boolean?, string?][], value: string, change: (value: string) => void): HTMLSelectElement {
  const input = node('select', 'sp-chat-model-select dd-select');
  input.setAttribute('aria-label', label);
  for (const [id, text, disabled, title] of options) {
    const option = node('option', '', text); option.value = id; option.disabled = Boolean(disabled); if (title) option.title = title; input.append(option);
  }
  input.value = value;
  input.addEventListener('change', () => { change(input.value); });
  return input;
}

export function openDirectDelegation(sessionId: string, given?: DirectPrefill): void {
  const prefill: DirectPrefill = given ?? {};
  const block = directDelegationBlock(sessionId);
  if (block) { toast(block, 4000); return; }
  const summary = app.snapshot!.sessions.find(item => item.id === sessionId)!;
  document.querySelector<HTMLElement>('.modal-overlay[data-direct-delegation]')?.remove();

  const clientRequestId = crypto.randomUUID();
  // Fresh dialogs use research. Prefilled dialogs without a mode use '' (role default).
  let mode: WorkerMode | '' = prefill.mode && MODES.includes(prefill.mode) ? prefill.mode : given ? '' : 'research';
  let role: RoleId | '' = prefill.role ?? '';
  const effectiveMode = (): WorkerMode => mode || (role ? roleDefaultMode(role) : 'research');
  const target: DelegateTargetInput = { ...(prefill.target ?? {}) };
  // On continuation, lock selectors showing the previous target, mode and folder. Display the previous timeout but send it only after editing.
  const continueOf = prefill.continueOf;
  let timeoutTouched = prefill.timeoutMinutes !== undefined && !continueOf;
  let sending = false;

  const overlay = node('div', 'modal-overlay');
  overlay.dataset.directDelegation = '';
  const modal = node('div', 'modal dd-modal');
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', composerText('composer.direct.title'));
  const task = node('textarea', 'dd-task');
  task.rows = 6; task.value = prefill.task ?? ''; task.placeholder = composerText('composer.direct.taskPlaceholder'); task.setAttribute('aria-label', composerText('composer.direct.task'));
  const folder = node('input', 'dd-input');
  folder.type = 'text'; folder.value = prefill.folder ?? summary.projectPath; folder.setAttribute('aria-label', composerText('composer.direct.folder'));
  // For folderless chats, hide the internal neutral path and show the no-working-folder placeholder in an empty field.
  // Omit empty fields so the backend retains the chat folder (see where below).
  if (isNoFolderPathShape(folder.value)) { folder.value = ''; folder.placeholder = commonText('common.noWorkFolder'); }
  const timeout = node('input', 'dd-input dd-number');
  timeout.type = 'number'; timeout.min = '1'; timeout.max = String(DELEGATION_TIMEOUT_MAX); timeout.step = '1';
  timeout.value = String(prefill.timeoutMinutes ?? timeoutDefault(effectiveMode())); timeout.setAttribute('aria-label', composerText('composer.direct.timeout'));
  timeout.addEventListener('input', () => { timeoutTouched = true; });
  const error = node('p', 'dd-error'); error.setAttribute('role', 'alert'); error.hidden = true;
  const settings = node('div', 'dd-settings');
  const timeoutHint = node('span', 'dd-hint');
  const note = node('p', 'dd-hint');

  const infoOf = (engine: EngineId): EngineInfo | undefined => app.snapshot?.engines[engine];
  const accountsOf = (engine: EngineId) => infoOf(engine)?.accounts ?? [];
  const modelsOf = (engine: EngineId, account?: string): EngineModel[] => {
    // 'default' denotes the runner's default account as in the policy editor and has no extra account model list.
    const own = account && account !== 'default' ? accountsOf(engine).find(item => item.id === account) : undefined;
    return (own?.models?.length ? own.models : infoOf(engine)?.models ?? []).filter(model => model.id !== 'default');
  };
  const supports = (engine: EngineId): boolean => role === 'screen' ? SCREEN_ENGINES.includes(engine) : Boolean(infoOf(engine)?.capabilities?.workerModes?.includes(effectiveMode()));
  // When mode or role changes the effective mode, clear unsupported engines for policy resolution and reset untouched timeouts to the new default.
  const modeChanged = (): void => {
    if (!timeoutTouched) timeout.value = String(timeoutDefault(effectiveMode()));
    if (target.engine && !supports(target.engine)) { delete target.engine; delete target.model; delete target.effort; delete target.account; }
    renderSettings();
  };

  function renderSettings(): void {
    settings.replaceChildren();
    const screen = role === 'screen';
    if (!screen) settings.append(field(composerText('composer.direct.mode'), select(composerText('composer.direct.mode'),
      [['', composerText('composer.direct.modeDefault')], ...MODES.map(item => [item, modeLabel(item)] as [string, string])], mode, value => {
        mode = value as WorkerMode | '';
        modeChanged();
      })));
    settings.append(field(composerText('composer.direct.role'), select(composerText('composer.direct.role'),
      [['', composerText('composer.direct.roleDefault')], ...ROLE_IDS.map(item => [item, policyText(`policy.role.${item}`)] as [string, string])], role, value => {
        role = value as RoleId | '';
        if (!mode || screen || role === 'screen') modeChanged();
      })));
    // Target selection proceeds from engine to model to effort/account. Blank fields follow policy.
    const engineOptions: [string, string, boolean?, string?][] = [['', composerText('composer.direct.targetPolicy')]];
    for (const engine of ENGINE_IDS) {
      const info = infoOf(engine);
      if ((!engineReady(info) || !isEngineOn(engine, app.snapshot?.engineEnabled)) && engine !== target.engine) continue;
      const blocked = !supports(engine);
      engineOptions.push([engine, blocked ? composerText('composer.direct.engineBlocked', { engine: ENGINE_LABELS[engine] }) : ENGINE_LABELS[engine], blocked,
        blocked ? info?.capabilities?.workerNote ?? composerText('composer.direct.engineBlockedWhy') : undefined]);
    }
    const targetBox = node('div', 'dd-target');
    targetBox.setAttribute('role', 'group'); targetBox.setAttribute('aria-label', composerText('composer.direct.target'));
    const engineSelect = select(composerText('composer.direct.engine'), engineOptions, target.engine ?? '', value => {
      if (value) target.engine = value as EngineId; else delete target.engine;
      delete target.model; delete target.effort; delete target.speed; delete target.account;
      renderSettings();
    });
    // Explain blocked engines in tooltips even before selection.
    const blockedNotes = ENGINE_IDS.filter(engine => isEngineOn(engine, app.snapshot?.engineEnabled) && engineReady(infoOf(engine)) && !supports(engine)).map(engine => `${ENGINE_LABELS[engine]}: ${infoOf(engine)?.capabilities?.workerNote ?? composerText('composer.direct.engineBlockedWhy')}`);
    if (blockedNotes.length) engineSelect.title = blockedNotes.join('\n');
    targetBox.append(field(composerText('composer.direct.engine'), engineSelect));
    let effortShown = false;
    if (target.engine) {
      const models = modelsOf(target.engine, target.account);
      targetBox.append(field(composerText('composer.direct.model'), select(composerText('composer.direct.model'),
        [['', composerText('composer.direct.unset')], ...(target.model && !models.some(item => item.id === target.model) ? [[target.model, target.model, true] as [string, string, boolean]] : []),
          ...models.map(item => [item.id, item.id] as [string, string])], target.model ?? '', value => {
          if (value) target.model = value; else delete target.model;
          delete target.effort; delete target.speed; renderSettings();
        })));
      const efforts = listedModel(models, target.model ?? '')?.efforts?.map(item => item.value) ?? [];
      if (efforts.length) {
        effortShown = true;
        targetBox.append(field(composerText('composer.direct.effort'), select(composerText('composer.direct.effort'),
          [['', composerText('composer.direct.unset')], ...efforts.map(value => [value, value] as [string, string])], target.effort ?? '', value => {
            if (value) target.effort = value; else delete target.effort;
          })));
      }
    }
    const accountChoices = (target.engine ? [target.engine] : ENGINE_IDS.filter(engine => isEngineOn(engine, app.snapshot?.engineEnabled))).flatMap(engine => shownAccounts(accountsOf(engine)).map(item => ({ engine, item })));
    if (accountChoices.length) {
      targetBox.append(field(composerText('composer.direct.account'), select(composerText('composer.direct.account'),
        [['', composerText('composer.direct.unset')], ['default', policyText('policy.accountDefault')], ...accountChoices.map(({ engine, item }) => [item.id, target.engine ? item.name : `${ENGINE_LABELS[engine]} · ${item.name}`, !item.available] as [string, string, boolean])],
        target.account ?? '', value => {
          if (value) target.account = value; else delete target.account;
          if (target.model && target.engine) {
            const kept = listedModel(modelsOf(target.engine, target.account), target.model);
            if (!kept) { delete target.model; delete target.effort; delete target.speed; }
            // With no explicit account, retain the selection here. The backend resolves the account starting with the primary delegation account and checks its list at submission.
            else if (target.speed && target.account && !kept.speeds?.some(item => item.id === target.speed)) delete target.speed;
          }
          renderSettings();
        })));
    }
    // Expose and allow clearing values whose controls are absent (model, effort or account without engine, effort without model). They still ship on submission.
    const hidden: { key: 'model' | 'effort' | 'speed' | 'account'; text: string }[] = [];
    if (target.model && !target.engine) hidden.push({ key: 'model', text: `${composerText('composer.direct.model')} ${target.model}` });
    if (target.effort && !effortShown) hidden.push({ key: 'effort', text: `${composerText('composer.direct.effort')} ${target.effort}` });
    if (target.speed) hidden.push({ key: 'speed', text: `${policyText('policy.speed')} ${target.speed === 'default' ? policyText('policy.defaultSpeed') : target.speed}` });
    if (target.account && !accountChoices.length) {
      const named = target.account === 'default' ? policyText('policy.accountDefault')
        : ENGINE_IDS.flatMap(engine => accountsOf(engine)).find(item => item.id === target.account)?.name ?? target.account;
      hidden.push({ key: 'account', text: `${composerText('composer.direct.account')} ${named}` });
    }
    if (hidden.length) {
      const row = node('div', 'dd-hint');
      row.append(node('span', '', composerText('composer.direct.hiddenTarget', { items: hidden.map(item => item.text).join(' · ') })));
      const clear = node('button', 'btn btn-ghost', composerText('composer.direct.hiddenClear')); clear.type = 'button';
      clear.addEventListener('click', () => { for (const item of hidden) delete target[item.key]; renderSettings(); });
      row.append(' ', clear);
      targetBox.append(row);
    }
    settings.append(field(composerText('composer.direct.target'), targetBox));
    folderField.hidden = timeoutField.hidden = timeoutHint.hidden = screen;
    timeoutHint.textContent = composerText('composer.direct.timeoutHint', { n: timeoutDefault(effectiveMode()) });
    note.textContent = effectiveMode() === 'check' ? composerText('composer.direct.checkNote') : '';
    note.hidden = screen || effectiveMode() !== 'check';
    if (continueOf) settings.querySelectorAll<HTMLSelectElement | HTMLButtonElement>('select, button').forEach(control => { control.disabled = true; });
  }

  const cancel = node('button', 'btn btn-ghost modal-cancel', composerText('composer.direct.cancel')); cancel.type = 'button';
  const submit = node('button', 'btn btn-primary modal-confirm', composerText('composer.direct.submit')); submit.type = 'button';
  const buttons = node('div', 'modal-buttons'); buttons.append(cancel, submit);
  const folderField = field(composerText('composer.direct.folder'), folder, composerText('composer.direct.folderHint'));
  const timeoutField = field(composerText('composer.direct.timeout'), timeout);
  modal.append(node('div', 'modal-title', composerText('composer.direct.title')), node('p', 'dd-hint', composerText('composer.direct.intro')),
    ...(prefill.fromRun ? [node('p', 'dd-hint', composerText('composer.direct.fromRun'))] : []),
    ...(continueOf ? [node('p', 'dd-hint', composerText('composer.direct.continueOf'))] : []),
    field(composerText('composer.direct.task'), task), settings,
    folderField, timeoutField, timeoutHint, note, error, buttons);
  renderSettings();
  folder.disabled = Boolean(continueOf);
  overlay.append(modal);
  document.body.append(overlay);
  const release = openModal(overlay, modal, task);

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true; document.removeEventListener('keydown', onKey, true); overlay.remove(); release();
  };
  const fail = (text: string): void => { error.textContent = text; error.hidden = false; };
  async function send(): Promise<void> {
    if (sending || app.backendUnavailable) return;
    error.hidden = true;
    const text = task.value.trim();
    if (!text) { fail(composerText('composer.direct.taskEmpty')); task.focus(); return; }
    const minutes = Number(timeout.value);
    if (role !== 'screen' && (!Number.isInteger(minutes) || minutes < 1 || minutes > DELEGATION_TIMEOUT_MAX)) { fail(composerText('composer.direct.timeoutRange')); timeout.focus(); return; }
    const picked: DelegateTargetInput = {};
    for (const key of ['engine', 'model', 'effort', 'speed', 'account'] as const) if (target[key]) (picked as Record<string, string>)[key] = target[key]!;
    const where = folder.value.trim();
    sending = true; submit.disabled = true; submit.textContent = composerText('composer.direct.sending');
    try {
      // Omit mode, role, target and folder on continuation. The backend rejects them with continueOf.
      await window.lair.request(continueOf
        ? { kind: 'delegate-direct', sessionId, clientRequestId, task: text, continue: continueOf, ...(timeoutTouched ? { timeoutMinutes: minutes } : {}) }
        : { kind: 'delegate-direct', sessionId, clientRequestId, task: text,
          ...(mode && role !== 'screen' ? { mode } : {}), ...(timeoutTouched && role !== 'screen' ? { timeoutMinutes: minutes } : {}),
          ...(role ? { role } : {}), ...(Object.keys(picked).length ? { target: picked } : {}), ...(role !== 'screen' && where && where !== summary.projectPath ? { folder: where } : {}) });
      close();
      toast(composerText('composer.direct.accepted'), 3000);
      await refreshAllAndWait(); scheduleRender();
    } catch (reason) {
      // Show rejection inline and keep the dialog open for corrections and resubmission.
      fail(composerText('composer.direct.rejected', { reason: messageOf(reason) }));
      sending = false; submit.disabled = false; submit.textContent = composerText('composer.direct.submit');
    }
  }
  const onKey = (event: KeyboardEvent): void => {
    if (!overlay.isConnected) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!sending) close(); }
    else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) { event.preventDefault(); void send(); }
  };
  document.addEventListener('keydown', onKey, true);
  onModalDismiss(overlay, () => { if (!sending) close(); });
  cancel.addEventListener('click', () => { if (!sending) close(); });
  submit.addEventListener('click', () => { void send(); });
}
