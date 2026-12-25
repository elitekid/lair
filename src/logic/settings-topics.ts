// Pure completion and visibility rules for AI-assisted settings topics, shared by the UI and backend.
import type { Session, Turn } from '../shared/contracts';
import { SETTINGS_TOPICS } from '../shared/settings-topics';

/** Content for the closing group and pill row. */
export interface SettingsTopicsView {
  items: Array<{ id: string; labelKey: string; textKey: string; done: boolean; current: boolean }>;
  /** Whether to show follow-up settings at the end of the chat. */
  showEnd: boolean;
}

/** The topics a request worked on, latest first. Topics handed to it mid-run count once the engine has read them. */
export function topicsOf(turn: Pick<Turn, 'settingsTopic' | 'steers'>): string[] {
  const read = (turn.steers ?? []).flatMap(steer => steer.settingsTopic && steer.status === 'delivered' ? [steer.settingsTopic] : []);
  return [...read.reverse(), ...(turn.settingsTopic ? [turn.settingsTopic] : [])];
}

/** Find the nearest topic marker starting at this turn and moving backward. Proposals following a question inherit the same topic. */
export function topicOfTurn(session: Pick<Session, 'turns'>, turnId: string): string | undefined {
  for (let index = session.turns.findIndex(turn => turn.id === turnId); index >= 0; index--) {
    const topic = topicsOf(session.turns[index]!)[0];
    if (topic) return topic;
  }
  return undefined;
}

/**
 * A topic is complete when it has no pending proposals and at least one applied proposal.
 * For review, one completed turn on the topic suffices even without proposals.
 */
export function topicDone(session: Pick<Session, 'turns' | 'settingsProposals'>, topic: string): boolean {
  const proposals = (session.settingsProposals ?? []).filter(proposal => proposal.topic === topic);
  if (!proposals.length) {
    return SETTINGS_TOPICS.find(item => item.id === topic)?.kind === 'review'
      && session.turns.some(turn => turn.status === 'completed' && topicsOf(turn).includes(topic));
  }
  const items = proposals.flatMap(proposal => proposal.items);
  return !items.some(item => item.state === 'pending') && items.some(item => item.state === 'applied');
}

/** The caller sets busy for running or queued work and pending approvals or questions. */
export function settingsTopicsView(session: Session, busy: boolean): SettingsTopicsView {
  const assistant = session.settingsAssistant;
  const last = session.turns.at(-1);
  const running = last && (last.status === 'running' || last.status === 'waiting-approval' || last.status === 'stopping') ? last : undefined;
  const currentTopic = running ? topicOfTurn(session, running.id) : undefined;
  const items = SETTINGS_TOPICS.filter(topic => !topic.sessionOnly || Boolean(assistant?.fromSessionId)).map(topic => ({
    id: topic.id, labelKey: topic.labelKey, textKey: topic.textKey,
    done: Boolean(assistant?.doneTopics?.includes(topic.id)), current: currentTopic === topic.id }));
  if (!assistant || !last || busy || last.status !== 'completed') return { items, showEnd: false };
  if (assistant.topics && assistant.topics.turnId === last.id) return { items, showEnd: assistant.topics.show };
  const proposals = (session.settingsProposals ?? []).filter(proposal => proposal.turnId === last.id);
  if (proposals.length) return { items, showEnd: !proposals.some(proposal => proposal.items.some(item => item.state === 'pending')) };
  const topic = topicOfTurn(session, last.id);
  return { items, showEnd: SETTINGS_TOPICS.find(item => item.id === topic)?.kind === 'review' };
}
