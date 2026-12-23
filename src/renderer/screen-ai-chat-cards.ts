// AI UI commands for chat cards and schedule details read and edit reply checklists, open schedules, show delegations and expand or collapse delegation groups.
// Reuse manual UI handlers without introducing state.
import type { ScreenAiCommandId } from '../shared/screen-ai-commands.js';
import { progressViews } from './work-delegation-line.js';
import { dropSummary, setDelegationBundle, showDelegation } from './delegation.js';
import { openQuietly } from './panels/viewer.js';
import { lastReplyCheckTurn, replyChecks, setReplyCheck } from './reply-blocks.js';
import { freshenHiddenPane } from './screen-ai-fresh-pane.js';
import { openSchedulePanel, schedulePanelOpen } from './schedule-panel.js';
import { done, fail, invalid, noTarget, num, pagedData, pageOffset, shown, st, str, type Handler } from './screen-ai-result.js';
import type { ScreenCommandResult } from '../shared/app-action-wire.js';
import { app, paneSession, type Pane } from './state.js';
import { reviveAllTurns, reviveTurns } from './turn-park.js';

/**
 * Require a chat content pane. Engine terminals retain hidden content from the previous chat and must be excluded.
 * In hidden windows fetch and render new replies before deciding.
 */
const chatBody = async (pane: Pane | null | undefined): Promise<{ pane: Pane; host: HTMLElement } | ScreenCommandResult> => {
  if (!pane?.host || pane.terminal || pane.showingNew) return noTarget();
  const fresh = await freshenHiddenPane(pane);
  if (fresh === 'gone' || !pane.host) return noTarget();
  if (fresh === 'stale') return fail('failed', st('appActions.screen.hiddenStale'));
  return { pane, host: pane.host };
};

/** Checklists are read from the DOM. Bring back the named request, or all of them when any reply may hold the list. */
const reviveCheckTurns = (pane: Pane, turnId: string | undefined) => {
  if (turnId === undefined) reviveAllTurns(pane); else reviveTurns(pane, [turnId]);
};

const replyChecklist: Handler = async (args, pane) => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const body = await chatBody(pane);
  if (!('host' in body)) return body;
  reviveCheckTurns(body.pane, str(args, 'turnId'));
  // Truncate long text so a single oversized item cannot prevent reading the list.
  const items = replyChecks(body.host, str(args, 'turnId')).map(item => ({ ...item, text: shown(item.text, 500) }));
  const data = pagedData('items', items, offset, { total: items.length, done: items.filter(item => item.checked).length });
  return data ? done(data) : fail('failed', st('appActions.screen.readFailed'));
};

const replyCheckSet: Handler = async (args, pane) => {
  const index = num(args, 'index');
  if (index === undefined || !Number.isInteger(index)) return invalid('index');
  if (typeof args.checked !== 'boolean') return invalid('checked');
  const body = await chatBody(pane);
  if (!('host' in body)) return body;
  reviveCheckTurns(body.pane, str(args, 'turnId'));
  // Omitting turnId selects the latest reply with checklist items.
  const turnId = str(args, 'turnId') ?? lastReplyCheckTurn(body.host);
  if (!turnId || !setReplyCheck(body.host, turnId, index, args.checked)) return fail('failed', st('appActions.screen.checkMissing'));
  const items = replyChecks(body.host, turnId);
  return done({ turnId, index, checked: args.checked, total: items.length, done: items.filter(item => item.checked).length });
};

const scheduleShow: Handler = async args => {
  const scheduleId = str(args, 'scheduleId');
  if (!scheduleId || !app.snapshot?.schedules.some(item => item.id === scheduleId)) return invalid('scheduleId');
  // Open quietly since focusing the detail heading closes suggestions where the user is typing.
  openQuietly(() => openSchedulePanel(scheduleId, true));
  return schedulePanelOpen() ? done({ scheduleId, open: true }) : fail('hidden', st('appActions.screen.hidden'));
};

const delegationShow: Handler = async (args, pane) => {
  const body = await chatBody(pane);
  if (!('host' in body)) return body;
  const session = paneSession(body.pane);
  if (!session) return noTarget();
  const item = session.delegations?.find(entry => entry.id === str(args, 'delegationId'));
  if (!item) return invalid('delegationId');
  // Match the disabled state of the delegation button. Never report opening an unavailable panel.
  if (app.backendUnavailable || app.restarting) return fail('failed', st('appActions.screen.hidden'));
  const shownAs = openQuietly(() => showDelegation(body.pane, session, item, body.host));
  if (shownAs === 'card') dropSummary(body.pane);
  return done({ delegationId: item.id, shown: shownAs });
};

const delegationBundle: Handler = async (args, pane) => {
  const delegationId = str(args, 'delegationId');
  if (!delegationId) return invalid('delegationId');
  if (typeof args.open !== 'boolean') return invalid('open');
  const body = await chatBody(pane);
  if (!('host' in body)) return body;
  const delegationIds = setDelegationBundle(body.pane, delegationId, args.open);
  return delegationIds ? done({ open: args.open, delegationIds }) : fail('failed', st('appActions.screen.bundleMissing'));
};

const workProgress: Handler = async (args, pane) => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const body = await chatBody(pane);
  if (!('host' in body)) return body;
  const id = str(args, 'turnId') ?? paneSession(body.pane)?.turns.at(-1)?.id;
  if (!id) return noTarget();
  reviveTurns(body.pane, [id]);
  const group = body.pane.turnNodes.get(id)?.reply.nodes[0]?.querySelector<HTMLElement>('.work-group');
  const view = group && progressViews.get(group);
  if (!group || !view) return noTarget();
  const item = str(args, 'item');
  if (item || args.open !== undefined) {
    if (!item || typeof args.open !== 'boolean') return invalid('item');
    if (item === 'done' || item === 'more') {
      if (!view.toggle(item, args.open)) return invalid('item');
    }
    else if (args.open) {
      if (!view.select(item)) return invalid('item');
    } else if (view.state().selected === item) view.close();
  }
  const rows = view.items().map(({ id, kind, title, status, state, nested, who }) => ({ id, kind, title: shown(title, 300), status, state, nested, who }));
  const data = pagedData('rows', rows, offset, { turnId: id, total: rows.length, ...view.state() });
  return data ? done(data) : fail('failed', st('appActions.screen.readFailed'));
};

export const CHAT_CARD_HANDLERS = {
  'work-progress': workProgress,
  'reply-checklist': replyChecklist,
  'reply-check-set': replyCheckSet,
  'schedule-show': scheduleShow,
  'delegation-show': delegationShow,
  'delegation-bundle': delegationBundle,
} satisfies Partial<Record<ScreenAiCommandId, Handler>>;
