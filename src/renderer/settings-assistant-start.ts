import type { Session } from '../shared/contracts.js';
import { t } from '../shared/i18n/settings-ai.js';
import { SETTINGS_TOPICS } from '../shared/settings-topics.js';
import { app, sessionBlock, type Pane } from './state.js';
import { startSettingsTopic } from './settings-topics.js';
import { node } from './util.js';

/**
 * Show startup guidance in the conversation area of an empty AI settings chat.
 * Topic buttons are one-time starters without context menus. Load topics from shared/settings-topics.ts and use the same
 * settings-topic-start path as continuing setup, leaving input, drafts and attachments untouched.
 */
export function settingsStartBlock(pane: Pane, session: Session): HTMLElement {
  const box = node('div', 'settings-start');
  const topics = node('div', 'settings-start-topics');
  topics.setAttribute('role', 'group');
  topics.setAttribute('aria-label', t('settingsAi.start.group'));
  const note = node('p', 'settings-start-note', t('settingsAi.start.note'));
  note.id = `settings-start-note-${session.id}`;
  // The shared chat render key already includes execution blocks, so leave the row key unchanged.
  const blocked = app.backendUnavailable || app.restarting || Boolean(sessionBlock(pane)) || app.sending.has(session.id) || app.pending.has(session.id);
  for (const topic of SETTINGS_TOPICS) {
    if (topic.sessionOnly && !session.settingsAssistant?.fromSessionId) continue;
    const button = node('button', 'settings-start-topic', t.plain(topic.labelKey) ?? topic.labelKey);
    button.type = 'button';
    button.disabled = blocked;
    button.setAttribute('aria-describedby', note.id);
    button.addEventListener('click', () => { void startSettingsTopic(pane, session.id, topic.id); });
    topics.append(button);
  }
  box.append(node('p', 'settings-start-title', t('settingsAi.start.title')), node('p', 'settings-start-intro', t('settingsAi.start.intro')), topics, note);
  return box;
}
