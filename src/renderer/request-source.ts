import type { Delegation } from '../shared/contracts.js';
import { t as actionText } from '../shared/i18n/app-actions.js';
import { t as resultText } from '../shared/i18n/result.js';
import type { RequestSource } from '../shared/request-source.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { openContextMenuFor, registerContextMenu, type MenuGroup } from './context-menu.js';
import { toast } from './modals.js';
import { openSession, sessionExists } from './state.js';
import { inputOpen } from './view-only.js';
import { copyText } from './context-menu-open.js';
import { icon } from './icon-render.js';
import { syncChatFold } from './chat-folds.js';
import { node, timeElement } from './util.js';

import { t as convoText } from '../shared/i18n/convo.js';

let scheduleActions: { open: (id: string) => void; pause: (id: string) => void } | undefined;

export function setRequestSourceScheduleActions(actions: NonNullable<typeof scheduleActions>) {
  scheduleActions = actions;
}

const relayMenus = new WeakMap<Element, MenuGroup>();

export function requestSourceActions(card: Element): MenuGroup {
  const relay = relayMenus.get(card);
  if (relay) return relay;
  return Array.from(card.querySelectorAll<HTMLButtonElement>('button[data-source-action]'), button => ({
    label: button.title || button.textContent || '', disabled: button.disabled ? button.title : undefined, run: () => button.click(),
  }));
}

registerContextMenu({
  selector: '.request-source:not([data-msg-id])',
  longPress: true,
  build: card => {
    const actions = requestSourceActions(card);
    return actions.length ? [actions] : null;
  },
});

export function requestSourceCard(source: RequestSource, raw: string | (() => Promise<string>),
  options: { messageId?: string; createdAt?: string; progress?: () => void; results?: RequestSource[];
    chainCount?: number;
    resultBody?: (source: RequestSource, raw: () => Promise<string>) => Promise<string>;
    openOriginal?: (button: HTMLElement) => void;
    resultStatus?: (source: RequestSource) => Delegation['status'] | undefined;
    openResult?: (source: RequestSource, button: HTMLElement) => void; copyable?: boolean } = {}): HTMLElement {
  const card = node('div', 'request-source');
  if (options.messageId) {
    card.dataset.msgId = options.messageId;
    card.dataset.ts = options.createdAt;
  }
  const line = node('div', 'request-source-line');
  const label = chatText(`chat.source.${source.kind}`);
  const more = node('button', 'lair-handoff-open request-source-menu', '⋯');
  more.type = 'button';
  more.setAttribute('aria-label', chatText('chat.source.actions'));
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.addEventListener('click', () => openContextMenuFor(card, more));

  const report = source.kind === 'delegation-result';
  const results = report ? [source, ...(options.results ?? [])] : [];
  const grouped = results.length > 1;
  card.classList.add('request-source-relay', 'message-content');
  // Copy this bubble's source because the shared request copy action may include the entire merged turn.
  card.dataset.sourceMenuText = '';
  const actions: MenuGroup = [];
  const sender = source.senderTitle?.trim();
  const title = node('span', 'request-source-title');
  if (report) {
    title.textContent = '↳ ' + (grouped ? chatText('chat.source.results', { count: results.length }) : source.title || sender || label);
    for (const result of results) {
      if (!result.sessionId || !options.openResult) continue;
      const status = options.resultStatus?.(result);
      const view = status ? chatText('chat.source.viewResult') : chatText('chat.source.open');
      actions.push({ label: grouped ? view + ' · ' + result.title : view, run: () => options.openResult!(result, more) });
    }
    if (options.openOriginal) actions.push({ label: convoText('convo.progress.original'), run: () => options.openOriginal!(more) });
  } else if (source.kind === 'schedule') {
    title.innerHTML = icon('alarm', 14);
    const name = sender || (typeof raw === 'string' ? source.title : '');
    title.append(name ? ` ${label} · ${name}` : ` ${label}`);
    if (source.id) actions.push({ label: chatText('chat.source.viewSchedule'), run: () => scheduleActions?.open(source.id) },
      { label: chatText('chat.source.pauseSchedule'), disabled: inputOpen() ? undefined : chatText('chat.source.pauseSchedule'),
        run: () => scheduleActions?.pause(source.id) });
  } else {
    title.textContent = `↳ ${sender || label}`;
    const id = source.sessionId;
    if (id) {
      const open = (latest: boolean) => {
        if (!sessionExists(id)) { toast(chatText('chat.history.notFound')); return; }
        const pane = openSession(id, undefined, 'human');
        if (latest && pane.sessionId === id) pane.host?.querySelector<HTMLButtonElement>('.scroll-bottom-fab')?.click();
      };
      actions.push({ label: chatText('chat.source.open'), run: () => open(false) },
        { label: chatText('chat.source.progress'), run: () => open(true) });
    }
  }
  title.title = title.textContent ?? '';
  if (options.chainCount && options.chainCount > 1) title.title += ' · ' + actionText('appActions.sent.chain', { n: options.chainCount });
  line.append(title);
  const time = timeElement(options.createdAt);
  if (report && !grouped) line.append(node('span', 'request-source-report', '· ' + label));
  if (time) line.append('·', time);
  line.append(more);
  const body = node('div', 'request-source-body');
  const text = node('span');
  const fold = node('span', 'request-source-fold', chatText('chat.source.more'));
  fold.setAttribute('aria-hidden', 'true');
  const detail = report && typeof raw !== 'string' ? node('div', 'request-source-original') : undefined;
  body.append(text, fold);
  if (detail) body.append(detail);
  card.append(line, body);

  let original = typeof raw === 'string' ? raw : undefined;
  let pending: Promise<string> | undefined;
  const load = () => {
    if (typeof raw === 'string') return Promise.resolve(raw);
    const read = report && !grouped && options.resultBody ? () => options.resultBody!(source, raw) : raw;
    return pending ??= read().then(value => {
      if (!value.trim()) throw new Error(chatText('chat.source.unavailable'));
      original = value;
      if (detail) detail.textContent = value; else show(value);
      return value;
    }).finally(() => { pending = undefined; });
  };
  if (original === undefined || original.trim()) actions.push({ label: chatText('chat.source.copy'), icon: 'copy', run: () => {
    if (report && !grouped && typeof raw !== 'string') void raw().then(copyText, () => toast(chatText('chat.source.unavailable')));
    else if (original !== undefined) copyText(original);
    else void load().then(copyText, () => toast(chatText('chat.source.unavailable')));
  } });
  relayMenus.set(card, actions);
  function show(value: string) {
    const prefix = sender && `[${sender}]`;
    text.textContent = prefix && value.startsWith(prefix) ? value.slice(prefix.length).trimStart() : value;
  }
  if (report && grouped) {
    for (const result of results) {
      const status = options.resultStatus?.(result);
      const row = node('div', 'request-source-result');
      if (status && status !== 'running') row.append(node('span', 'request-source-status is-' + status, resultText(`result.deleg.ended.${status}`) + ' · '));
      row.append(result.title);
      text.append(row);
    }
  } else if (!detail) {
    show(original ?? source.title);
  }
  body.tabIndex = 0;
  body.setAttribute('role', 'button');
  syncChatFold(body, false, undefined, card);
  card.addEventListener('click', event => {
    if ((event.target as Element).closest('button, a') || !card.ownerDocument.getSelection()?.isCollapsed) return;
    const expanded = card.classList.toggle('is-expanded');
    syncChatFold(body, expanded, undefined, card);
    if (original !== undefined) return;
    if (!expanded) return;
    (detail ?? text).textContent = chatText('chat.source.loading');
    void load().catch(() => {
      if (card.classList.contains('is-expanded')) (detail ?? text).textContent = chatText('chat.source.unavailable');
    });
  });
  return card;

}
