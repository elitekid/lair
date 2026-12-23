import { ENGINE_LABELS, type EngineId } from '../shared/contracts.js';
import { t } from '../shared/i18n/chat.js';
import type { StartChoice, StartChoiceAccount } from '../shared/start-choice.js';
import { engineLoginLabel } from './engine-label.js';
import { remoteWindow } from './remote-secrets.js';
import { whenLabel } from './limits-view.js';
// Use the entry point's registered naming function to avoid a cycle through model-picker and the conversation UI.
import { modelLabel } from './start-optional.js';
import { app } from './state.js';
import { node } from './util.js';

function accountName(engine: EngineId, account?: StartChoiceAccount): string {
  if (account?.name) return account.name;
  if (!account?.id) return engineLoginLabel(engine, app.snapshot?.engineLogins?.[engine]?.name, remoteWindow());
  return app.snapshot?.engines[engine]?.accounts?.find(item => item.id === account.id)?.name ?? account.id;
}

/** chat starts a conversation with this account, delegation starts delegated work and request switches accounts for just that request row. */
export function choiceText(choice: StartChoice, surface: 'chat' | 'delegation' | 'request' = 'chat'): string {
  const text = baseChoiceText(choice, surface);
  return choice.credit ? `${text} ${t('chat.startChoice.creditNote', { to: accountName(choice.engine, choice.toAccount) })}` : text;
}

function baseChoiceText(choice: StartChoice, surface: 'chat' | 'delegation' | 'request'): string {
  const { engine, toEngine, toModel } = choice;
  if (toEngine && toEngine !== engine && toModel) {
    return t('chat.startChoice.engineFallback', { engine: ENGINE_LABELS[engine], toEngine: ENGINE_LABELS[toEngine], model: modelLabel(toEngine, toModel, choice.toAccount?.id) });
  }
  if (choice.allBlocked) {
    return choice.resetAt
      ? t('chat.startChoice.allBlockedAt', { engine: ENGINE_LABELS[engine], time: whenLabel(choice.resetAt) })
      : t('chat.startChoice.allBlockedUnknown', { engine: ENGINE_LABELS[engine] });
  }
  const from = accountName(engine, choice.fromAccount);
  const to = accountName(engine, choice.toAccount);
  if (choice.chatSwitched) return t(`chat.startChoice.chatSwitch.${choice.reason}`, { from, to, scope: choice.scope ?? '' });
  if (choice.reason === 'no-model') return t(surface === 'delegation' ? 'chat.startChoice.delegation.no-model' : surface === 'request' ? 'chat.startChoice.request.no-model' : 'chat.startChoice.no-model', { from, to });
  if (choice.reason === 'model-limit') return t(surface === 'delegation' ? 'chat.startChoice.delegation.model-limit' : surface === 'request' ? 'chat.startChoice.request.model-limit' : 'chat.startChoice.model-limit', { from, to, scope: choice.scope ?? '' });
  return t(surface === 'delegation' ? 'chat.startChoice.delegation.limit' : surface === 'request' ? 'chat.startChoice.request.limit' : 'chat.startChoice.limit', { from, to });
}

export function startChoiceRow(choice: StartChoice, openAccounts: (engine: EngineId) => void, surface: 'chat' | 'request' = 'chat'): HTMLElement {
  const row = node('div', 'lair-compaction is-completed lair-relocation');
  row.setAttribute('role', 'status');
  const body = node('span', 'lair-compaction-body');
  body.append(node('span', 'lair-compaction-text', choiceText(choice, surface)));
  if (choice.allBlocked) {
    const settings = node('button', 'lair-handoff-open lair-compaction-open', t('chat.startChoice.settings'));
    settings.type = 'button';
    settings.addEventListener('click', () => openAccounts(choice.engine));
    body.append(' ', settings);
  }
  row.append(body);
  return row;
}
