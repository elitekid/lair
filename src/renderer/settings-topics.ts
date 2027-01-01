// Continue AI-assisted settings via topic pills, a follow-up section at conversation end and a topics button above the composer.
// logic/settings-topics.ts determines completion and section visibility. shared/settings-topics.ts defines topics. The backend writes. Send requests and render here.
// Pills leave composer, drafts and attachments untouched. The composer installs sendStartTopic at startup for send checks without circular imports.
import type { SessionView as Session } from '../shared/contracts.js';
import { settingsTopicsView, type SettingsTopicsView } from '../logic/settings-topics.js';
import { SETTINGS_TOPICS } from '../shared/settings-topics.js';
import { t } from '../shared/i18n/settings-ai.js';
import { active, app, focusedPane, focusPane, paneSession, sessionBlock, toggleSettingsTopics, type Pane } from './state.js';
import { icon } from './icon-render.js';
import { toast } from './modals.js';
import { messageOf, node } from './util.js';

type TopicSend = (pane: Pane, sessionId: string, topic: string, text: string) => Promise<unknown>;
let sendTopic: TopicSend | null = null;
/** Send handler installed at composer startup (composer.ts sendStartTopic). */
export function setSettingsTopicSend(send: TopicSend | null): void { sendTopic = send; }

/** Conversations submitting setup completion to prevent repeated clicks */
const closing = new Set<string>();

/** Hide the ending section during execution, queued work, pending approval or sending. */
function topicsBusy(session: Session): boolean {
  return session.turns.some(turn => active(turn.status)) || (session.queue?.length ?? 0) > 0 || app.sending.has(session.id) || app.pending.has(session.id);
}

/** Disable pills while the backend is blocked, restarting or sending. Clicks during execution join the queue. */
function topicsBlocked(pane: Pane, session: Session): boolean {
  return app.backendUnavailable || app.restarting || Boolean(sessionBlock(pane)) || app.sending.has(session.id) || app.pending.has(session.id);
}

/** Return a view only when showing the ending section. Return undefined for non-assistant or hidden cases to avoid extra redraws elsewhere. */
export function settingsNextView(session: Session): SettingsTopicsView | undefined {
  if (!session.settingsAssistant || !session.turns.length) return undefined;
  const view = settingsTopicsView(session, topicsBusy(session));
  return view.showEnd ? view : undefined;
}

/** Focus the target pane if necessary before sending a topic. Build text from its dictionary key in the topic table. */
export async function startSettingsTopic(pane: Pane, sessionId: string, topicId: string): Promise<void> {
  const topic = SETTINGS_TOPICS.find(item => item.id === topicId);
  const text = topic ? t.plain(topic.textKey) : undefined;
  if (!topic || !text) return;
  if (focusedPane() !== pane) focusPane(pane);
  await sendTopic?.(pane, sessionId, topic.id, text);
}

/** Keep completed pills at normal brightness with a check icon. Mark running topics without allowing clicks. */
export function settingsTopicPills(pane: Pane, session: Session, view: SettingsTopicsView): HTMLElement {
  const row = node('div', 'settings-topic-pills');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', t('settingsAi.start.group'));
  const blocked = topicsBlocked(pane, session);
  for (const item of view.items) {
    const button = node('button', `settings-start-topic settings-topic-pill${item.done ? ' is-done' : ''}${item.current ? ' is-current' : ''}`, '');
    button.type = 'button';
    button.dataset.topic = item.id;
    button.disabled = blocked;
    if (item.current) { button.setAttribute('aria-current', 'true'); button.setAttribute('aria-disabled', 'true'); }
    if (item.done) {
      const mark = node('span', 'settings-topic-done');
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', t('settingsAi.next.done'));
      mark.insertAdjacentHTML('afterbegin', icon('check', 12));
      button.append(mark);
    }
    button.append(node('span', 'settings-topic-label', t.plain(item.labelKey) ?? item.labelKey));
    const sessionId = session.id;
    button.addEventListener('click', () => { if (!item.current) void startSettingsTopic(pane, sessionId, item.id); });
    row.append(button);
  }
  return row;
}

/** Ending section with label, topic pills and Finish setup text button. */
export function settingsNextBlock(pane: Pane, session: Session, view: SettingsTopicsView): HTMLElement {
  const box = node('div', 'settings-next');
  const finish = node('button', 'settings-next-finish', t('settingsAi.next.finish'));
  finish.type = 'button';
  const sessionId = session.id;
  finish.addEventListener('click', () => {
    if (closing.has(sessionId)) return;
    closing.add(sessionId);
    finish.disabled = true;
    // Conversation rendering removes the section when snapshot topics.show arrives.
    void window.lair.request({ kind: 'settings-topics-close', sessionId })
      .catch((reason: unknown) => { toast(messageOf(reason), 6000); })
      .finally(() => { closing.delete(sessionId); finish.disabled = false; });
  });
  box.append(node('p', 'settings-next-label', t('settingsAi.next.label')), settingsTopicPills(pane, session, view), finish);
  return box;
}

/** Small text button above the composer on the left toggles topic pills. Keep expansion in UI state only. */
export function settingsTopicsToggle(pane: Pane, session: Session, view: SettingsTopicsView | null, redraw: () => void): HTMLElement {
  const box = node('div', 'settings-topics-wrap');
  const open = app.settingsTopicsOpen.has(session.id);
  const button = node('button', 'settings-topics-toggle', t('settingsAi.next.toggle'));
  button.type = 'button';
  button.setAttribute('aria-expanded', String(open));
  const sessionId = session.id;
  button.addEventListener('click', () => { toggleSettingsTopics(sessionId); redraw(); });
  box.append(button);
  if (open && view) box.append(settingsTopicPills(pane, session, view));
  return box;
}

/** Create the slot above the composer. Mount once from the composer and show only for assistant conversations with turns. */
export function mountSettingsTopicsBar(): HTMLElement {
  const host = node('div', 'settings-topics-bar');
  host.hidden = true;
  return host;
}

/** Called each render, including every character. Avoid DOM changes for identical values. */
export function syncSettingsTopicsBar(host: HTMLElement, pane: Pane, session: Session | null): void {
  if (!session?.settingsAssistant || !session.turns.length) {
    if (!host.hidden) { host.hidden = true; host.dataset.key = ''; host.replaceChildren(); }
    return;
  }
  const open = app.settingsTopicsOpen.has(session.id);
  // Compute pills only when expanded to avoid scanning the entire conversation while collapsed.
  const view = open ? settingsTopicsView(session, topicsBusy(session)) : null;
  const key = JSON.stringify([session.id, open, view ? view.items : null, open ? topicsBlocked(pane, session) : null]);
  if (!host.hidden && host.dataset.key === key) return;
  host.dataset.key = key;
  host.hidden = false;
  host.replaceChildren(settingsTopicsToggle(pane, session, view, () => syncSettingsTopicsBar(host, pane, paneSession(pane))));
}
