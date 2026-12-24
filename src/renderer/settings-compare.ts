// Compare and sync settings between computers from the comparison button under connection settings.
// Choose a computer, expand differences and count matches, choose directions per row, apply and show results. The main process coordinator decides equality and engine restrictions. Render its decisions directly.
// Only local desktop windows expose settingsComparePeers, settingsCompare and settingsApply. Hide the button when settingsCompareBridge() returns null on web, phone or connected windows.
import { ENGINE_LABELS, type EngineId } from '../shared/contracts.js';
import type { SettingsApplyChoice, SettingsApplyItem, SettingsApplyResult, SettingsCompareError, SettingsCompareResult, SettingsCompareRow, SettingsGroup, SettingsPeer, SettingsValue } from '../shared/requests/settings-compare.js';
import type { WindowChromeBridge } from '../shared/window-bridge.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t } from '../shared/i18n/settings-compare.js';
import { keepFocus, pickModal, pickRadioRow, pickSection } from './computer-pick.js';
import { isTopModal, onModalDismiss, openModal } from './modals.js';
import { node } from './util.js';

/** Window IPC methods for this view, all absent on unsupported surfaces. */
export type SettingsCompareBridge = Required<Pick<WindowChromeBridge, 'settingsComparePeers' | 'settingsCompare' | 'settingsApply'>>;

export function settingsCompareBridge(): SettingsCompareBridge | null {
  const bridge = window.lair;
  if (!bridge || window.lair.remote.mode !== 'local' || !bridge.settingsComparePeers || !bridge.settingsCompare || !bridge.settingsApply) return null;
  return bridge as SettingsCompareBridge;
}

/** Look up localized text by code. Return undefined for unknown codes from newer peers. */
const text = t as unknown as (key: string, params?: Record<string, unknown>) => string;
const lookup = (key: string, params?: Record<string, unknown>): string | undefined => (t.has(key) ? text(key, params) : undefined);

const GROUPS: readonly SettingsGroup[] = ['notifications', 'chat', 'run', 'recovery', 'app', 'newChat', 'replySummary'];
const ERROR_KEYS = {
  'peer-outdated': 'settingsCompare.error.peer-outdated',
  'peer-offline': 'settingsCompare.error.peer-offline',
  denied: 'settingsCompare.error.denied',
  failed: 'settingsCompare.error.failed',
} as const satisfies Record<SettingsCompareError, string>;
const RESULT_COUNT_KEYS = [['applied', 'settingsCompare.result.applied'], ['unchanged', 'settingsCompare.result.unchanged'], ['rejected', 'settingsCompare.result.rejected'], ['unconfirmed', 'settingsCompare.result.unconfirmed']] as const;
const resultKind = (item: { status: string; reason?: string }): string => item.reason === 'unconfirmed' ? 'unconfirmed' : item.status;
const REASON_KEYS = {
  'unknown-key': 'settingsCompare.reason.unknown-key',
  'engine-missing': 'settingsCompare.reason.engine-missing',
  'invalid-value': 'settingsCompare.reason.invalid-value',
  failed: 'settingsCompare.reason.failed',
  unconfirmed: 'settingsCompare.reason.unconfirmed',
} as const;

const keyLabel = (key: string): string => lookup(`settingsCompare.key.${key}`) ?? key;
const engineName = (id: string): string => ENGINE_LABELS[id as EngineId] ?? id;

/** Format by key and value structure without comparing wording. Show unknown codes unchanged. */
function valueText(key: string, value: SettingsValue | undefined): string {
  if (value === undefined) return t('settingsCompare.value.none');
  if (typeof value === 'boolean') return t(value ? 'settingsCompare.value.on' : 'settingsCompare.value.off');
  if (value === null) return t(key === 'autoCompactTokens' ? 'settingsCompare.value.engineDefault' : key === 'requestBudget' ? 'settingsCompare.value.unlimited' : 'settingsCompare.value.unset');
  if (typeof value === 'number') return key === 'autoCompactTokens' ? t('settingsCompare.value.tokens', { n: value.toLocaleString() }) : t('settingsCompare.value.count', { n: value });
  if (typeof value === 'string') return key === 'newChat.engine' ? engineName(value) : lookup(`settingsCompare.enum.${key}.${value}`) ?? value;
  if (key === 'requestBudget') return t('settingsCompare.value.budget', { time: Number(value.timeMinutes), delegations: Number(value.delegations), commands: Number(value.commands), reviews: Number(value.reviews), checks: Number(value.checks) });
  const entries = Object.entries(value);
  return entries.length ? entries.map(([engine, item]) => `${engineName(engine)}: ${String(item)}`).join(', ') : t('settingsCompare.value.none');
}

type Phase = 'pick' | 'loading' | 'compare' | 'applying' | 'result' | 'error';
type Toward = SettingsApplyChoice['toward'] | 'keep';

/** Close the sole open dialog. */
let closeOpen: (() => void) | null = null;

/** Open only where window IPC exists. */
export function openSettingsCompare(): void {
  const bridge = settingsCompareBridge();
  if (!bridge) return;
  closeOpen?.();

  let phase: Phase = 'loading';
  let peers: SettingsPeer[] = [];
  let computer: string | undefined;
  let computerName = '';
  let rows: SettingsCompareRow[] = [];
  let picks = new Map<string, Toward>();
  let errorCode: SettingsCompareError | null = null;
  let items: SettingsApplyItem[] = [];
  let closed = false;
  let seq = 0;

  const titleText = t('settingsCompare.title');
  const { overlay, modal, title, body, buttons } = pickModal('settingsCompare', 'tp-modal sc-modal', 'tp-body', titleText);
  modal.append(title, body, buttons);
  document.body.append(overlay);

  const close = () => {
    if (closed) return;
    closed = true;
    seq++;
    document.removeEventListener('keydown', onKey, true);
    if (closeOpen === close) closeOpen = null;
    overlay.remove();
    release();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && isTopModal(overlay) && phase !== 'applying') { event.preventDefault(); event.stopPropagation(); close(); }
  };
  const fail = (code: SettingsCompareError) => { errorCode = code; phase = 'error'; paint(); };

  /** Start comparison. Discard late replies after closing or restarting. */
  const begin = async (): Promise<void> => {
    const mine = ++seq;
    phase = 'loading'; errorCode = null; paint();
    let reply: SettingsCompareResult;
    try { reply = await bridge.settingsCompare({ computer: computer ?? '' }); } catch { reply = { ok: false, error: 'failed' }; }
    if (closed || mine !== seq) return;
    if (!reply.ok) { fail(reply.error); return; }
    computerName = reply.computerName; rows = reply.rows; picks = new Map();
    phase = 'compare'; paint();
  };

  const startAfterPeers = async (): Promise<void> => {
    try { peers = await bridge.settingsComparePeers(); } catch { if (!closed) fail('failed'); return; }
    if (closed) return;
    if (!peers.length) { fail('peer-offline'); return; }
    if (peers.length === 1) {
      computer = peers[0].computer;
      if (!peers[0].supported) { fail(peers[0].online ? 'peer-outdated' : 'peer-offline'); return; }
      void begin();
      return;
    }
    computer = peers.find(peer => peer.supported)?.computer;
    phase = 'pick'; paint();
  };

  const apply = async (): Promise<void> => {
    if (phase !== 'compare') return;
    const choices: SettingsApplyChoice[] = [...picks].flatMap(([key, toward]) => (toward === 'keep' ? [] : [{ key, toward }]));
    if (!choices.length) return;
    const mine = ++seq;
    phase = 'applying'; paint();
    let reply: SettingsApplyResult;
    try { reply = await bridge.settingsApply({ computer: computer ?? '', choices }); } catch { reply = { ok: false, error: 'failed' }; }
    if (closed || mine !== seq) return;
    if (!reply.ok) { fail(reply.error); return; }
    items = reply.items; phase = 'result'; paint();
  };

  // Rendering

  const note = (value: string, className = 'stc-note') => node('div', className, value);

  const peerSection = (): HTMLElement => {
    const list = node('div', 'stc-computers');
    list.setAttribute('role', 'radiogroup'); list.setAttribute('aria-label', t('settingsCompare.computer'));
    list.append(...peers.map(peer => {
      const row = pickRadioRow({
        group: 'sc-computer', key: peer.computer, label: peer.name, hint: peer.supported ? undefined : t(peer.online ? 'settingsCompare.outdated' : 'settingsCompare.offline'),
        selected: peer.computer === computer, disabled: !peer.supported, onPick: () => { computer = peer.computer; paint(); },
      });
      if (!peer.supported) row.classList.add('is-disabled');
      return row;
    }));
    return pickSection(t('settingsCompare.computer'), list);
  };

  /** Each difference has a title, local and remote radio choices and a keep option. Explain disabled directions. */
  const diffRow = (row: SettingsCompareRow): HTMLElement => {
    const label = keyLabel(row.key);
    const view = node('div', 'sc-row');
    view.dataset.key = row.key;
    view.setAttribute('role', 'radiogroup'); view.setAttribute('aria-label', t('settingsCompare.pickAria', { title: label }));
    view.append(node('div', 'tp-title', label));
    const current = picks.get(row.key) ?? 'keep';
    // Choosing local sends toward remote. Choosing remote sends toward local.
    const noRemote = row.blocked?.includes('missing') || row.blocked?.includes('engine-missing-remote') || row.local === undefined;
    const noLocal = row.blocked?.includes('missing') || row.blocked?.includes('engine-missing-local') || row.remote === undefined;
    const choose = (value: Toward) => () => { picks.set(row.key, value); paint(); };
    const cols = node('div', 'sc-cols');
    cols.append(
      pickRadioRow({ group: `sc-${row.key}`, key: `${row.key}:remote`, label: t('settingsCompare.pickLocal'), hint: valueText(row.key, row.local), selected: current === 'remote', disabled: noRemote, onPick: choose('remote') }),
      pickRadioRow({ group: `sc-${row.key}`, key: `${row.key}:local`, label: t('settingsCompare.pickRemote'), hint: valueText(row.key, row.remote), selected: current === 'local', disabled: noLocal, onPick: choose('local') }),
    );
    view.append(cols, pickRadioRow({ group: `sc-${row.key}`, key: `${row.key}:keep`, label: t('settingsCompare.pickKeep'), selected: current === 'keep', disabled: false, onPick: choose('keep') }));
    for (const reason of row.blocked ?? []) view.append(note(t(`settingsCompare.blocked.${reason}`)));
    return view;
  };

  const compareView = (): HTMLElement[] => {
    const view: HTMLElement[] = [];
    const different = rows.filter(row => !row.same);
    const sameCount = rows.length - different.length;
    const heads = node('div', 'sc-heads');
    heads.append(node('span', 'stc-label', t('settingsCompare.colLocal')), node('span', 'stc-label', computerName));
    view.push(heads);
    if (!different.length) view.push(note(t('settingsCompare.nothingDiffers')));
    for (const group of GROUPS) {
      const inGroup = different.filter(row => row.group === group);
      if (!inGroup.length) continue;
      const list = node('div', 'tp-list sc-list');
      list.append(...inGroup.map(diffRow));
      view.push(pickSection(`${t(`settingsCompare.group.${group}`)} · ${t('settingsCompare.differs', { n: inGroup.length })}`, list));
    }
    if (sameCount) view.push(note(t('settingsCompare.sameFolded', { n: sameCount })));
    view.push(note(t('settingsCompare.boundary')), note(t('settingsCompare.scope')));
    return view;
  };

  const resultView = (): HTMLElement[] => {
    const view: HTMLElement[] = [node('div', 'stc-label', t('settingsCompare.result.title'))];
    const counts = node('div', 'tp-counts');
    for (const [status, key] of RESULT_COUNT_KEYS) counts.append(node('span', 'tp-count', text(key, { n: items.filter(item => resultKind(item) === status).length })));
    view.push(counts);
    for (const [kind, head] of [['rejected', 'settingsCompare.result.failedHead'], ['unconfirmed', 'settingsCompare.result.unconfirmedHead']] as const) {
      const failed = items.filter(item => resultKind(item) === kind);
      if (!failed.length) continue;
      const lines = node('div', 'tp-failed');
      lines.append(node('div', 'stc-label', t(head)));
      for (const item of failed) lines.append(node('div', 'lair-inline-error', t('settingsCompare.result.failedLine', { title: keyLabel(item.key), reason: text(REASON_KEYS[item.reason ?? 'failed']) })));
      view.push(lines);
    }
    return view;
  };

  const button = (label: string, className: string, run: () => void, disabled = false): HTMLButtonElement => {
    const element = node('button', `btn ${className}`, label);
    element.type = 'button'; element.disabled = disabled;
    element.addEventListener('click', run);
    return element;
  };

  const paint = () => {
    if (closed) return;
    keepFocus(body, () => {
      const view: HTMLElement[] = [];
      if (phase === 'pick') view.push(peerSection());
      else if (phase === 'loading') view.push(note(t('settingsCompare.loading')));
      else if (phase === 'applying') view.push(note(t('settingsCompare.applying')));
      else if (phase === 'error' && errorCode) { const line = node('p', 'lair-inline-error', text(ERROR_KEYS[errorCode])); line.setAttribute('role', 'alert'); view.push(line); }
      else if (phase === 'compare') view.push(...compareView());
      else if (phase === 'result') view.push(...resultView());
      body.replaceChildren(...view);
    });
    const cancelLabel = commonText('common.cancel');
    const picked = [...picks.values()].some(toward => toward !== 'keep');
    if (phase === 'pick') buttons.replaceChildren(button(cancelLabel, 'btn-ghost', close), button(t('settingsCompare.next'), 'btn-primary', () => { void begin(); }, !computer));
    else if (phase === 'compare') buttons.replaceChildren(button(cancelLabel, 'btn-ghost', close), button(t('settingsCompare.apply'), 'btn-primary', () => { void apply(); }, !picked));
    else if (phase === 'result') buttons.replaceChildren(button(t('settingsCompare.close'), 'btn-primary', close));
    else if (phase === 'error') {
      const list = [button(t('settingsCompare.close'), 'btn-ghost', close)];
      // Offer retry only for connection and transient errors. Older versions and missing permissions persist.
      if (errorCode === 'peer-offline' || errorCode === 'failed') list.push(button(t('settingsCompare.retry'), 'btn-primary', () => { void (computer ? begin() : startAfterPeers()); }));
      buttons.replaceChildren(...list);
    } else buttons.replaceChildren(button(cancelLabel, 'btn-ghost', close, phase === 'applying'));
  };

  let downOnOverlay = false;
  overlay.addEventListener('pointerdown', event => { downOnOverlay = event.target === overlay; });
  overlay.addEventListener('click', event => { if (downOnOverlay && event.target === overlay && phase !== 'applying') close(); downOnOverlay = false; });
  document.addEventListener('keydown', onKey, true);
  closeOpen = close;
  paint();
  const release = openModal(overlay, modal, modal.querySelector<HTMLElement>('button'));
  onModalDismiss(overlay, () => { if (phase !== 'applying') close(); });
  void startAfterPeers().catch(() => { if (!closed) fail('failed'); });
}

/**
 * Add comparison under connection settings. Skip web, phone and connected windows without window IPC.
 * Allow opening with or without connected peers. Explain offline and outdated peers inside.
 */
export function wireSettingsCompare(): void {
  const host = document.getElementById('remote-connect-body');
  if (!host || !settingsCompareBridge() || document.getElementById('settings-compare-open')) return;
  const section = node('div', 'rs-section');
  const card = node('div', 'sp-card rs-form-card');
  const open = node('button', 'btn btn-ghost', t('settingsCompare.open'));
  open.type = 'button'; open.id = 'settings-compare-open';
  open.addEventListener('click', openSettingsCompare);
  card.append(node('p', 'stc-note', t('settingsCompare.sectionHint')), open);
  section.append(node('h3', 'sp-caption', t('settingsCompare.section')), card);
  host.append(section);
}
