// Settings proposal card.
import { type EngineId, type Session, type SettingsProposal, type SettingsProposalItem } from '../shared/contracts.js';
import { engineDisplayName } from './engine-label.js';
import { NEW_CHAT_EFFORT_SEP, SETTINGS, type SettingId, type SettingValue } from '../shared/settings-catalog.js';
import { t } from '../shared/i18n/settings-ai.js';
import { accept, allPanes, app, refreshAllAndWait, scheduleRender } from './state.js';
import { revealSetting } from './settings-view.js';
import { node } from './util.js';

const busy = new Set<string>();
const errors = new Map<string, string>();
const keyOf = (session: Session, proposal: SettingsProposal): string => `${session.id}:${proposal.id}`;

function valueLabel(id: SettingId, value: SettingValue | undefined): string {
  if (value === undefined) return t('settingsAi.card.unknown');
  if (typeof value === 'boolean') return t.plain(`settingsAi.value.${id === 'session-memory' ? 'memory.' : ''}${value ? 'on' : 'off'}`)!;
  if (id === 'new-chat-model') {
    const [model, effort, speed] = value.split(NEW_CHAT_EFFORT_SEP);
    const slash = model.indexOf('/');
    const engine = model.slice(0, slash) as EngineId;
    const label = slash < 0 ? model : `${engineDisplayName(engine) ?? engine} ${model.slice(slash + 1)}`;
    // Resolve speed labels from the default account's model list or engine login if absent. Fall back to the ID. Omit default speed for an empty third field.
    const account = app.snapshot?.newChatDefault.accounts?.[engine] ?? undefined, info = app.snapshot?.engines[engine];
    const speedName = speed ? (account ? info?.accounts?.find(item => item.id === account)?.models : info?.models)
      ?.find(item => item.id === model.slice(slash + 1))?.speeds?.find(item => item.id === speed)?.label ?? speed : '';
    return [label, effort, speedName].filter(Boolean).join(' · ');
  }
  const group = id === 'answer-language' ? 'answer' : id === 'answer-detail' ? 'detail' : id === 'empty-pane-open' ? 'emptyPane' : id === 'approval' ? 'approval'
    : id === 'auto-compact' ? 'compact' : id === 'recovery-on-limit' ? 'limit' : id.endsWith('delegation-preset') ? 'preset' : '';
  if (id === 'auto-compact' && /^\d{4,}$/.test(value)) return t('settingsAi.value.compact.tokens', { n: Number(value).toLocaleString() });
  return t.plain(`settingsAi.value.${group}.${value}`) ?? value;
}

// Apply returned state and refresh other panes as for delegation cards.
async function request(session: Session, proposal: SettingsProposal, action: 'apply' | 'decline' | 'revert', card: HTMLElement, items?: number[]) {
  const key = keyOf(session, proposal);
  if (busy.has(key) || app.backendUnavailable || app.restarting) return;
  busy.add(key);
  errors.delete(key);
  card.querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = true; });
  scheduleRender();
  try {
    const snapshot = await window.lair.request({ kind: 'settings-proposal', action, sessionId: session.id, proposalId: proposal.id, ...(items ? { items } : {}) });
    for (const pane of allPanes()) if (pane.sessionId === session.id && !pane.showingNew) accept(pane, snapshot);
    await refreshAllAndWait();
  } catch {
    errors.set(key, t('settingsAi.card.error'));
  } finally {
    busy.delete(key);
    scheduleRender();
  }
}

function proposalCard(session: Session, proposal: SettingsProposal): HTMLElement {
  const card = node('section', 'lair-settings-proposal');
  card.dataset.msgId = `settings-proposal:${proposal.id}`;
  card.dataset.ts = proposal.createdAt;
  // Skip rendering and counting removed settings from older proposals. Preserve indices so other items still apply correctly.
  const shown = proposal.items.filter(item => SETTINGS[item.id]).length;
  card.setAttribute('aria-label', t('settingsAi.card.title', { n: shown }));
  card.setAttribute('aria-busy', String(busy.has(keyOf(session, proposal))));
  card.append(node('div', 'lsp-title', t('settingsAi.card.title', { n: shown })));
  if (proposal.note) card.append(node('p', 'lsp-note', proposal.note));
  const button = (label: string, onClick: () => void, itemName?: string): HTMLButtonElement => {
    const control = node('button', 'lair-handoff-open', label);
    control.type = 'button';
    control.setAttribute('aria-label', itemName ? t('settingsAi.card.itemAction', { name: itemName, action: label }) : label);
    control.disabled = busy.has(keyOf(session, proposal)) || app.backendUnavailable || app.restarting;
    control.addEventListener('click', onClick);
    return control;
  };
  // Remote notification settings target the connected computer's notifications (row-notify-host).
  const remoteNotify = (id: SettingId): boolean => id === 'notifications' && window.lair.remote.mode === 'remote';
  const itemName = (id: SettingId): string | undefined => t.plain(`settingsAi.item.${id}.${remoteNotify(id) ? 'nameRemote' : 'name'}`);
  const openButton = (id: SettingId): HTMLButtonElement => button(t('settingsAi.card.open'), () => {
    const { page, row } = SETTINGS[id];
    revealSetting({ page, row: remoteNotify(id) ? 'row-notify-host' : row });
  }, itemName(id));
  proposal.items.forEach((item: SettingsProposalItem, index) => {
    const def = SETTINGS[item.id];
    if (!def) return;
    const name = itemName(item.id) ?? item.id;
    const row = node('div', `lsp-row is-${item.state}`);
    const head = node('div', 'lsp-head');
    const state = node('span', 'lsp-state', t.plain(`settingsAi.card.state.${item.state}`));
    state.setAttribute('role', 'status');
    head.append(node('span', 'lsp-name', name), state);
    row.append(head, node('p', 'lsp-desc', t.plain(`settingsAi.item.${item.id}.desc`)));
    if (def.apply === 'request') row.append(node('p', 'lsp-values', t('settingsAi.card.values', { from: valueLabel(item.id, item.from), to: valueLabel(item.id, item.to) })));
    if (item.reason) row.append(node('p', 'lsp-reason', item.reason));
    if (item.state === 'pending' && item.risk === 'caution') {
      const opens = t.plain(`settingsAi.item.${item.id}.opens`);
      if (opens) row.append(node('p', 'lsp-caution', opens));
      if (def.apply === 'request') row.append(button(t(item.id === 'approval' && item.to === 'full' ? 'settingsAi.card.applyFull' : 'settingsAi.card.applyItem'),
        () => { void request(session, proposal, 'apply', card, [index]); }, name));
    }
    if (def.apply === 'open') row.append(openButton(item.id));
    if (item.state === 'applied') row.append(node('p', 'lsp-actual', t('settingsAi.card.actual', { value: valueLabel(item.id, item.actual) })));
    if (item.problem) row.append(node('p', 'lsp-problem', t.plain(`settingsAi.problem.${item.problem}`)));
    if (item.detail) {
      const detail = node('details', 'lsp-detail');
      detail.append(node('summary', '', t('settingsAi.card.details')), node('p', '', item.detail));
      row.append(detail);
    }
    // Show only on remaining pending or applied rows with handoff enabled. Hide on reverted or collapsed rows.
    if (item.needs === 'recovery-order' && (item.state === 'pending' || item.state === 'applied') && app.snapshot?.recovery.order.length === 0) row.append(node('p', 'lsp-caution', t('settingsAi.needs.recovery-order')), openButton('recovery-order'));
    card.append(row);
  });
  const actions = node('div', 'lsp-actions');
  const normal = proposal.items.flatMap((item, index) => item.state === 'pending' && item.risk === 'normal' && SETTINGS[item.id]?.apply === 'request' ? [index] : []);
  if (normal.length) actions.append(button(t('settingsAi.card.applyNormal'), () => { void request(session, proposal, 'apply', card, normal); }));
  if (proposal.items.some(item => item.state === 'pending')) actions.append(button(t('settingsAi.card.decline'), () => { void request(session, proposal, 'decline', card); }));
  if (proposal.items.some(item => item.state === 'applied')) actions.append(button(t('settingsAi.card.revert'), () => { void request(session, proposal, 'revert', card); }));
  if (actions.childElementCount) card.append(actions);
  // Report partial rollback if intervening changes prevent reverting any rows. Show the reason inline on each affected row.
  if (proposal.revertedAt && proposal.items.some(item => item.state === 'reverted')) {
    card.append(node('p', 'lsp-note', t(proposal.items.some(item => item.state === 'applied') ? 'settingsAi.card.revertedPartial' : 'settingsAi.card.reverted')));
  }
  const error = errors.get(keyOf(session, proposal));
  if (error) { const line = node('p', 'lsp-error', error); line.setAttribute('role', 'alert'); card.append(line); }
  return card;
}

export function settingsProposalsOf(session: Session, turnId: string): SettingsProposal[] {
  return (session.settingsProposals ?? []).filter(proposal => proposal.turnId === turnId);
}

export function settingsProposalKey(session: Session, proposals = session.settingsProposals ?? []): unknown {
  return [app.snapshot?.recovery.order, proposals.map(proposal => [proposal, busy.has(keyOf(session, proposal)), errors.get(keyOf(session, proposal))])];
}

export function settingsProposalCards(session: Session, proposals: SettingsProposal[]): HTMLElement[] {
  if (!proposals.length) return [];
  const group = node('div', 'lair-settings-proposals');
  group.dataset.msgId = `settings-proposals:${proposals[0].turnId}`;
  group.append(...proposals.map(proposal => proposalCard(session, proposal)));
  return [group];
}
