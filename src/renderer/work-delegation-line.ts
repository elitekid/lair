// Compact per-request list. Render only status and title in the body and fetch cards and child history on selection.
import type { ChildResult, Delegation, Session, SessionSummary, Turn } from '../shared/contracts.js';
import { t } from '../shared/i18n/convo.js';
import { t as resultText } from '../shared/i18n/result.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { fileKind } from '../shared/file-types.js';
import { active, app, followChatLink, paneSession, type Pane } from './state.js';
import { childIndex, chipState, screenRunning, stopSubSession, subRunning } from './sub-session-strip.js';
import { summaryIndex } from './sub-sessions.js';
import { inputOpen } from './view-only.js';
import { basename, formatElapsed, messageOf, node } from './util.js';
import { closeContextMenuIn, registerContextMenu, isContextMenuOpen } from './context-menu.js';
import { lazyThumb } from './attach-preview.js';
import type { ReplyFilesDeps } from './reply-files.js';
import { viewedImagesRow, type ViewedDeps } from './work-viewed.js';

type Kind = 'child' | 'screen' | 'delegate' | 'command';
type State = 'attention' | 'running' | 'done' | 'wait';
interface Row {
  id: string; kind: Kind; title: string; state: State; status: string; who?: string;
  approval?: () => HTMLElement;
  child?: { sessionId: string; turnId: string; updatedAt: string; live: boolean; stop?: boolean };
  nested?: boolean; wait?: boolean; since?: string; pending?: boolean; delegationId?: string; detail?: (root: HTMLElement) => void;
}
interface Actions extends ViewedDeps {
  startDelegationTicker: () => void;
  approvalLine: (session: Session, item: Delegation, pending: NonNullable<Delegation['pendingApproval']>) => HTMLElement;
  cards: (session: Session, items: Delegation[], groupTail: undefined, progress: 'row' | 'child') => HTMLElement[];
  file: (session: Session, turn: Turn, path: string, opener: HTMLElement) => void;
  openImages: ReplyFilesDeps['openImages'];
  name: (item: Delegation) => string;
  log: (open: boolean, opener: HTMLElement) => void;
}
const label = (key: Kind | State | 'wait' | 'failed' | 'approval' | 'stopped' | 'review' | 'images' | 'videos') => t(`convo.progress.${key}`);
function button(text: string, run: () => void) {
  const el = node('button', 'progress-action', text);
  el.type = 'button';
  el.onclick = run;
  return el;
}
registerContextMenu({
  selector: '.progress-row, .progress-media, .work-group .work-line, .progress-file',
  longPress: true,
  build: el => [[{ label: t('convo.progress.details'), run: () => (el as HTMLElement).click() }]],
});

function duration(start?: string, end?: string) {
  if (!start) return '';
  const seconds = Math.floor(((end ? Date.parse(end) : Date.now()) - Date.parse(start)) / 1000);
  return Number.isFinite(seconds) && seconds >= 0 ? ' · ' + formatElapsed(seconds) : '';
}

const deliveries = new WeakMap<NonNullable<Session['queue']>, Set<string>>();
function queued(session: Session, id: string) {
  const queue = session.queue;
  if (!queue?.length) return false;
  let ids = deliveries.get(queue);
  if (!ids) {
    ids = new Set(queue.flatMap(item => item.delivery ?? []));
    deliveries.set(queue, ids);
  }
  return ids.has(id);
}

function delegated(session: Session, item: Delegation, actions: Actions, progress: 'row' | 'child'): Row {
  const command = item.mode === 'command';
  const waiting = item.mode === 'write' && (item.applyWaiting || item.mainApply?.state === 'scheduled' || Boolean(item.mainApply?.conflicts));
  const review = item.mode !== 'write' && (item.outcome === 'partial' || item.outcome === 'blocked'
    || item.outcome === 'empty' || item.outcome === 'unstructured');
  const failed = ['failed', 'timeout', 'unknown'].includes(item.status);
  const state = item.pendingApproval || failed ? 'attention' : waiting ? 'wait' : review ? 'attention' : item.status === 'running' ? 'running' : 'done';
  const wait = Boolean(item.deliveryWait || (!item.deliveredTurnId && !item.deliveryCanceled && queued(session, item.id)));
  const status = item.pendingApproval ? 'approval' : failed ? 'failed' : review ? 'review'
    : state === 'done' && item.status !== 'completed' ? 'stopped' : state;
  return {
    id: 'delegation:' + item.id, delegationId: item.id, kind: command ? 'command' : 'delegate',
    title: command && !item.description?.trim() ? item.task || actions.name(item) : actions.name(item),
    who: [item.engine, item.model].filter(Boolean).join(' '), state, wait,
    status: (state === 'wait' ? item.mainApply?.conflicts ? t('convo.progress.merge', { n: item.mainApply.conflicts }) : t('convo.progress.apply') : label(status))
      + (item.completedAt ? duration(item.createdAt, item.completedAt) : '') + (wait ? ' · ' + label('wait') : ''),
    since: item.status === 'running' ? item.createdAt : undefined, pending: Boolean(item.pendingApproval),
    approval: item.pendingApproval ? () => actions.approvalLine(session, item, item.pendingApproval!) : undefined,
    detail: root => root.append(...actions.cards(session, [item], undefined, progress)),
  };
}

function media(session: Session, turn: Turn, actions: Actions, grid: boolean) {
  const seen = new Set(turn.activity?.flatMap(a => a.status === 'completed' && a.imagePath ? [a.imagePath] : []));
  const paths = [...new Set(turn.resultFiles?.map(file => file.path))].filter(path => !seen.has(path));
  const videos = paths.filter(path => fileKind(path) === 'video');
  const images = paths.filter(path => fileKind(path) === 'image');
  if (!seen.size && !videos.length && !images.length) return null;
  const viewed = grid && seen.size ? viewedImagesRow(session, turn, active(turn.status), actions, true) : null;
  const wrap = node('div', grid ? 'progress-grid' : 'progress-counts');
  if (viewed) wrap.append(viewed);
  for (const [kind, files] of [['images', images], ['videos', videos]] as const) {
    const total = files.length + (!grid && kind === 'images' ? seen.size : 0);
    if (!total) continue;
    wrap.append(node('span', 'progress-total', label(kind) + ' ' + total));
    if (!grid) {
      if (kind === 'images') wrap.classList.add('has-images');
      continue;
    }
    for (const path of files) {
      const target = { sessionId: session.id, turnId: turn.id, resultPath: path };
      const pic = node('span', 'progress-pic');
      const file = button(basename(path), () => {
        if (kind === 'images') actions.openImages(target, files, file, pic.querySelector('img')?.src ?? '');
        else actions.file(session, turn, path, file);
      });
      file.classList.add('progress-file');
      file.prepend(pic);
      lazyThumb(pic, target);
      wrap.append(file);
    }
  }
  return wrap;
}

// Attach legacy reports without a direct instruction request ID only to the request that actually received them.
const resultsByTurn = new WeakMap<ChildResult[], Map<string, ChildResult[]>>();
export function reportedChildren(session: Session, turn: Turn) {
  const results = session.childResults;
  if (!results?.length) return undefined;
  let byTurn = resultsByTurn.get(results);
  if (!byTurn) {
    byTurn = new Map();
    for (const result of results) {
      const key = result.parentTurnId ?? result.deliveredTurnId;
      if (!key) continue;
      const bucket = byTurn.get(key);
      if (bucket) bucket.push(result); else byTurn.set(key, [result]);
    }
    resultsByTurn.set(results, byTurn);
  }
  return byTurn.get(turn.id);
}

/** Delegated screen work gets its own kind name and a stop button. Other children keep theirs. */
const childKind = (child?: SessionSummary): Kind => child?.parentRole === 'screen' ? 'screen' : 'child';

function reportedRow(result: ChildResult): Row {
  const wait = !result.deliveredTurnId && !result.droppedAt;
  const failed = result.kind === 'failed' || result.kind === 'unknown';
  const status = failed ? label('failed') : result.kind === 'stopped' ? label('stopped') : label('done');
  return {
    id: 'child:' + result.childSessionId + ':' + result.childTurnId, kind: childKind(summaryIndex(app.snapshot?.sessions ?? []).get(result.childSessionId)), title: result.childTitle,
    child: { sessionId: result.childSessionId, turnId: result.childTurnId, updatedAt: result.createdAt, live: false },
    state: failed ? 'attention' : 'done', wait, pending: failed && wait, status: status + (wait ? ' · ' + label('wait') : ''),
  };
}

function childRow(child: SessionSummary, nested: boolean): Row {
  const info = chipState(child);
  const state = info.dot === 'sdot-warn' || info.dot === 'sdot-danger' ? 'attention'
    : subRunning(child) || child.queued || child.delegating || screenRunning(child.id).n ? 'running' : 'done';
  return {
    id: 'child:' + child.id + ':' + child.childTurnId, kind: childKind(child), title: child.title, state, nested,
    child: { sessionId: child.id, turnId: child.childTurnId!, updatedAt: child.updatedAt,
      live: state === 'running' || info.dot === 'sdot-warn',
      stop: child.parentRole === 'screen' && (subRunning(child) || child.status === 'waiting-approval') },
    who: child.delegating ? label('delegate') + ' ' + child.delegating : undefined,
    status: info.text, since: child.workingSince, pending: state === 'attention',
  };
}

function stopButton(sessionId: string) {
  const el = button('', () => { void stopSubSession(sessionId); el.disabled = true; el.textContent = resultText('result.deleg.stopping'); });
  const sync = (on?: boolean) => {
    const stopping = app.stopping.has(sessionId);
    el.hidden = !on;
    el.disabled = stopping || app.backendUnavailable || !inputOpen();
    el.textContent = resultText(stopping ? 'result.deleg.stopping' : 'result.deleg.stop');
  };
  return { el, sync };
}

// Batch change notifications only while a child is open and read them once per existing delegation timer tick.
// Reuse the same child request body and expanded delegations across parent bubble changes.
function childDetail(child: NonNullable<Row['child']>, actions: Actions) {
  const { sessionId, turnId } = child;
  const body = node('div', 'progress-child');
  const text = node('div', '', t('convo.progress.loading'));
  const cards = node('div');
  const files = node('div');
  const stop = stopButton(sessionId);
  stop.sync(child.stop);
  body.append(button(t('convo.progress.chat'), () => followChatLink(sessionId)), stop.el, text, cards, files);
  let busy = false;
  let session: Session | undefined;
  let mediaKey = '';
  let cardKey: string | undefined;
  const view = { body, sessionId, updatedAt: child.updatedAt, live: child.live, dirty: false, load, sync };
  function sync(next: NonNullable<Row['child']>) {
    if (view.live !== next.live || (next.live && view.updatedAt !== next.updatedAt)) view.dirty = true;
    view.live = next.live;
    view.updatedAt = next.updatedAt;
    stop.sync(next.stop);
    if (view.dirty) actions.startDelegationTicker();
  }
  async function load() {
    if (busy) return;
    busy = true;
    view.dirty = false;
    try {
      if (!session) session = (await window.lair.sessionState(sessionId, 1, undefined, undefined, 'view')).session ?? undefined;
      if (!body.isConnected) return;
      if (!session) { text.textContent = t('convo.progress.unavailable'); return; }
      let turn = session.turns.find(t => t.id === turnId);
      if (!turn || cardKey !== undefined) {
        const records = await window.lair.sessionTurns(sessionId, [turnId], true);
        if (!body.isConnected) return;
        turn = (Array.isArray(records) ? records : records.turns).find(t => t.id === turnId);
        if (turn) session = { ...session, turns: [turn], delegations: Array.isArray(records) ? session.delegations : records.delegations };
      }
      if (!turn) { text.textContent = t('convo.progress.unavailable'); return; }
      const value = turn.reply || wireLocal(turn.errorI18n, turn.error ?? '') || wireLocal(turn.progressI18n, turn.progress);
      if (text.textContent !== value) text.textContent = value;
      const items = session.delegations?.filter(item => item.turnId === turnId) ?? [];
      const nextCards = JSON.stringify(items);
      if (cardKey !== nextCards) {
        const opened = new Set(Array.from(cards.querySelectorAll<HTMLElement>('[data-open]'), el => el.dataset.open));
        closeContextMenuIn(cards);
        cards.replaceChildren();
        for (const item of items) {
          const row = delegated(session, item, actions, 'child');
          const section = node('div');
          const toggle = button(row.title + ' · ' + row.status, () => {
            if (section.childElementCount) { section.replaceChildren(); delete section.dataset.open; }
            else { row.detail?.(section); section.dataset.open = item.id; }
          });
          toggle.classList.add('progress-row');
          cards.append(toggle, section);
          if (opened.has(item.id)) toggle.click();
        }
        cardKey = nextCards;
      }
      const nextMedia = JSON.stringify([turn.resultFiles, turn.activity?.filter(a => a.imagePath).map(a => [a.id, a.status, a.imagePath])]);
      if (mediaKey !== nextMedia) {
        const grid = media(session, turn, actions, true);
        files.replaceChildren(...(grid ? [grid] : []));
        mediaKey = nextMedia;
      }
    } catch (error) { text.textContent = messageOf(error); }
    finally { busy = false; }
  }
  return view;
}

function rowButton(row: Row, select: (id: string) => void, close: () => void) {
  const el = button('', () => el.getAttribute('aria-expanded') === 'true' ? close() : select(row.id));
  el.className = 'progress-row is-' + row.state + (row.nested ? ' is-nested' : '');
  el.dataset.item = row.id;
  el.setAttribute('aria-expanded', 'false');
  el.title = row.title;
  el.append(node('span', 'progress-kind is-' + row.kind, label(row.kind)), node('span', 'progress-title', row.title));
  if (row.who) el.append(node('span', 'progress-who', row.who));
  const status = node('span', 'progress-state', row.status);
  if (row.since) {
    const time = node('span', '', duration(row.since));
    time.dataset.progressSince = row.since;
    status.append(time);
  }
  el.append(status, node('span', 'work-line-chevron', '›'));
  return el;
}

/**
 * Delegated screen work without a row inside a reply, by the request to place it after ('' for the conversation end).
 * Compact replies already list the work of their own request (inReply). The rest has no request here: a person delegated or continued it, or a rewind removed the request.
 */
export function screenWork(session: Session, known: (turnId: string) => boolean, inReply: boolean): Map<string, Row[]> | null {
  let found: Map<string, Row[]> | null = null;
  // The list is sorted by last change. Keep the order they were delegated in so rows do not jump.
  const children = (childIndex(app.snapshot?.sessions ?? []).get(session.id) ?? emptyChildren).filter(child => child.parentRole === 'screen')
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
  for (const child of children) {
    const row = childRow(child, false);
    const report = row.child!.live ? undefined : session.childResults?.filter(item => item.childSessionId === child.id).at(-1);
    const place = [child.childTurnId && child.parentTurnId, report?.parentTurnId ?? report?.deliveredTurnId].find(id => id && known(id)) || '';
    if (inReply && place) continue;
    found ??= new Map();
    found.set(place, [...(found.get(place) ?? []), row]);
  }
  return found;
}

/** Rows open the conversation of the work, which shows its progress. */
export function screenWorkCard(rows: Row[], startTicker: () => void): HTMLElement {
  const group = node('div', 'lair-delegations screen-work');
  for (const row of rows) {
    const id = row.child!.sessionId;
    const open = rowButton(row, () => followChatLink(id), () => {});
    open.removeAttribute('aria-expanded');
    const stop = stopButton(id);
    stop.sync(row.child!.stop);
    const line = node('div', 'screen-work-line');
    line.append(open, stop.el);
    group.append(line);
  }
  if (rows.some(row => row.since)) startTicker();
  return group;
}

export function tickProgress(pane: Pane, turnId: string) {
  const host = pane.turnNodes.get(turnId)?.reply.nodes[0]?.querySelector<HTMLElement>('.work-group');
  if (!host) return;
  progressViews.get(host)?.revealCommands?.();
}

// Keep active rows on the existing delegation timer even if the request ends first or another starts.
export function tickProgressRows() {
  let count = 0;
  for (const pane of app.panes) {
    const current = selection.get(pane);
    if (!current?.child?.body.isConnected || !current.group.classList.contains('is-open')) continue;
    if (current.child.live || current.child.dirty) count++;
    if (current.child.dirty) void current.child.load();
  }
  document.querySelectorAll<HTMLElement>('[data-progress-since]').forEach(time => {
    count++;
    const next = duration(time.dataset.progressSince);
    if (time.textContent !== next) time.textContent = next;
  });
  return count;
}

export function noteChildProgress(sessionId?: string) {
  if (!sessionId) return;
  for (const pane of app.panes) {
    const child = selection.get(pane)?.child;
    if (child?.live && child.sessionId === sessionId) child.dirty = true;
  }
}

interface ProgressView {
  revealCommands?: () => void;
  refresh: (children: SessionSummary[], index: Map<string, SessionSummary[]>) => void;
  items: () => Row[];
  close: () => void;
  state: () => { selected?: string; done: boolean; more: boolean; media: string; status: string; pending: number };
  select: (id: string) => boolean;
  toggle: (name: 'more' | 'done', open: boolean) => boolean;
}
export const progressViews = new WeakMap<HTMLElement, ProgressView>();
const emptyChildren: SessionSummary[] = [];
const selection = new WeakMap<Pane, { group: HTMLElement; id: string; close: () => void; child?: ReturnType<typeof childDetail> }>();

export function closeProgress(pane: Pane) {
  const opened = selection.get(pane);
  if (!opened?.group.isConnected || isContextMenuOpen()) return false;
  opened.close();
  return true;
}

// Exclude collapsed rows' full output and progress text from reply bubble cache keys. Build only the latest card on expansion.
export function progressKey(pane: Pane, session: Session, items: Delegation[], cardKey: (session: Session, items: Delegation[]) => unknown) {
  const selected = selection.get(pane);
  const visible = selected?.group.isConnected && selected.group.classList.contains('is-open') ? selected.id : undefined;
  return items.map(item => item.pendingApproval || visible === 'delegation:' + item.id ? cardKey(session, [item]) :
    [item.id, item.status, item.applyWaiting, item.mainApply?.state, item.mainApply?.conflicts, item.outcome,
      item.deliveryWait, item.deliveredTurnId, item.deliveryCanceled, item.completedAt, item.engine, item.model, item.description, item.role, item.write?.outcome?.kind,
      queued(session, item.id)]);
}

// Different direct instruction requests have separate lists even within one parent conversation.
const ownerIndexes = new WeakMap<SessionSummary[], Map<string, SessionSummary[]>>();
function byRequest(children: SessionSummary[]) {
  let owners = ownerIndexes.get(children);
  if (!owners) {
    owners = new Map();
    for (const child of children) {
      if (!child.parentTurnId || !child.childTurnId) continue;
      const rows = owners.get(child.parentTurnId);
      if (rows) rows.push(child); else owners.set(child.parentTurnId, [child]);
    }
    ownerIndexes.set(children, owners);
  }
  return owners;
}

const lastOwners = new WeakMap<Pane, {
  owners: Map<string, SessionSummary[]>;
  attention: unknown;
  index: WeakRef<Map<string, SessionSummary[]>>;
}>();
export function refreshProgress(pane: Pane, session: Session) {
  const chosen = selection.get(pane);
  if (chosen && !chosen.group.isConnected) selection.delete(pane);
  const index = childIndex(app.snapshot?.sessions ?? []);
  const owners = byRequest(index.get(session.id) ?? emptyChildren);
  const before = lastOwners.get(pane);
  const attention = app.snapshot?.attention;
  if (before?.owners === owners && before.attention === attention && before.index.deref() === index) return;
  lastOwners.set(pane, { owners, attention, index: new WeakRef(index) });
  const update = (id: string, children: SessionSummary[]) => {
    const group = pane.turnNodes.get(id)?.reply.nodes[0]?.querySelector<HTMLElement>('.work-group');
    if (group) progressViews.get(group)?.refresh(children, index);
  };
  if (before && before.owners !== owners) {
    for (const id of before.owners.keys()) if (!owners.has(id)) update(id, emptyChildren);
  }
  owners.forEach((children, id) => update(id, children));
}

export function attachProgress(pane: Pane, session: Session, turn: Turn, items: Delegation[], group: HTMLElement, pending: HTMLElement[], actions: Actions) {
  const line = group.querySelector<HTMLButtonElement>('.work-line')!;
  const detail = group.querySelector<HTMLElement>('.work-detail')!;
  const summary = node('span', 'progress-summary');
  const list = node('div', 'progress-list');
  const log = node('div', 'progress-log');
  const selected = node('div', 'progress-selected');
  const counts = media(session, turn, actions, false);
  const current = session.turns.at(-1)?.id === turn.id;
  const running = active(turn.status);
  const base = items.map(item => delegated(session, item, actions, 'row'));
  const short: Row[] = [];
  for (const entry of turn.activity ?? []) {
    if (entry.kind !== 'command' || entry.action || entry.status === 'declined') continue;
    const end = entry.completedAt ? Date.parse(entry.completedAt) : Date.now();
    const brief = end - Date.parse(entry.startedAt) < 30_000;
    if (brief && !(running && entry.status === 'running')) continue;
    const state = entry.status === 'running' && running ? 'running' : entry.status === 'failed' ? 'attention' : 'done';
    (brief ? short : base).push({ kind: 'command', id: 'command:' + entry.id, state, title: wireLocal(entry.titleI18n, entry.title),
      status: label(state === 'attention' ? 'failed' : state) + (entry.completedAt ? duration(entry.startedAt, entry.completedAt) : ''),
      since: state === 'running' ? entry.startedAt : undefined,
      detail: root => root.append(node('pre', '', wireLocal(entry.detailI18n, entry.detail || entry.title))) });
  }
  const reports = (reportedChildren(session, turn) ?? []).map(reportedRow);
  const reportsById = new Map(reports.map(row => [row.id, row]));
  let rows = [...reports, ...base];
  let hasEnded = false;
  let canExpand = false, canFold = false, pendingCount = 0;
  const oldGroup = pane.turnNodes.get(turn.id)?.reply.nodes[0]?.querySelector<HTMLElement>('.work-group');
  const prior = oldGroup && progressViews.get(oldGroup)?.state();
  let more = prior?.more ?? false, done = prior?.done ?? false, lastKey = '';
  let opener: HTMLElement = line;
  const close = () => {
    const restore = detail.contains(document.activeElement);
    closeContextMenuIn(detail);
    line.parentElement!.after(detail);
    actions.log(false, opener);
    selected.replaceChildren();
    if (selection.get(pane)?.group === group) selection.delete(pane);
    if (!canFold && !running && list.querySelector('.is-done, .is-attention')) paint();
    if (restore) (group.contains(opener) ? opener : line).focus({ preventScroll: true });
  };
  const mark = (id: string) => {
    const next = id === 'log' ? line : group.querySelector<HTMLElement>(`[data-item="${CSS.escape(id)}"]`);
    if (!next) { close(); return; }
    if (opener !== next) {
      opener.setAttribute('aria-expanded', 'false');
      opener = next;
    }
    if (opener.classList.contains('progress-row')) opener.after(detail);
    else if ((id === 'media' && counts?.classList.contains('has-images'))
      || (id === 'log' && !canFold && list.querySelector('.is-done, .is-attention'))) {
      if (list.nextElementSibling !== detail) list.after(detail);
    } else line.parentElement!.after(detail);
    actions.log(true, opener);
  };
  const select = (id: string) => {
    const row = rows.find(r => r.id === id);
    if (!row && id !== 'log' && !(id === 'media' && counts)) return false;
    if (group.isConnected) pane.follow = false;
    const previous = selection.get(pane);
    const reuse = !group.isConnected && previous?.id === id && previous.group.dataset.turnId === turn.id
      && previous.group.dataset.sessionId === session.id;
    if (group.isConnected && previous && previous.group !== group && previous.group.isConnected) previous.close();
    const child = row?.child ? (reuse && previous.child) || childDetail(row.child, actions) : undefined;
    selection.set(pane, { id, group, close, child });
    closeContextMenuIn(selected);
    selected.replaceChildren();
    log.hidden = id !== 'log';
    if (row) {
      const latest = row.delegationId && paneSession(pane);
      const currentItem = latest && latest.id === session.id && latest.delegations?.find(item => item.id === row.delegationId);
      if (latest && currentItem) selected.append(...actions.cards(latest, [currentItem], undefined, 'row'));
      else if (child && row.child) {
        selected.append(child.body);
        if (child !== previous?.child) void child.load();
        else child.sync(row.child);
        if (child.live) actions.startDelegationTicker();
      } else row.detail?.(selected);
    } else {
      const grid = media(session, turn, actions, true);
      if (grid) selected.append(grid);
    }
    if (row && !group.querySelector(`[data-item="${CSS.escape(id)}"]`)) {
      if (row.state === 'running' || row.state === 'wait') more = canExpand;
      else done = canFold;
      paint();
    } else if (!row && hasEnded && !canFold && (id === 'log') !== list.hasChildNodes()) paint();
    else mark(id);
    return true;
  };
  line.onclick = () => {
    if (line.getAttribute('aria-expanded') === 'true') close();
    else select('log');
  };
  log.append(...Array.from(detail.children));
  detail.append(selected, log);
  line.append(summary);
  const chevron = line.parentElement!.querySelector(':scope > .work-line-chevron');
  if (counts) {
    const chip = button('', () => chip.getAttribute('aria-expanded') === 'true' ? close() : select('media'));
    chip.classList.add('progress-media');
    chip.dataset.item = 'media';
    chip.setAttribute('aria-expanded', 'false');
    chip.append(counts);
    if (chevron && counts.classList.contains('has-images')) chip.append(chevron);
    line.after(chip);
  }
  if (chevron && chevron.parentElement === line.parentElement) chevron.addEventListener('click', () => line.click());
  const box = node('div', 'progress-attention');
  const heading = node('strong');
  const warnings = node('div');
  box.append(heading, ...pending, warnings);
  detail.before(box, list);
  const paint = () => {
    closeContextMenuIn(list);
    const attention = rows.filter(r => r.state === 'attention' && (running || r.pending));
    const live = rows.filter(r => r.state === 'running' || r.state === 'wait');
    const ended = rows.filter(r => r.state === 'done' || (r.state === 'attention' && !running && !r.pending));
    const shown: HTMLElement[] = [];
    const totals = (entries: Row[]) => (['child', 'screen', 'delegate', 'command'] as const).map(kind => {
      const n = entries.filter(r => r.kind === kind).length;
      return n ? label(kind) + ' ' + n : '';
    }).filter(Boolean).join(' · ');
    summary.textContent = totals(rows);
    canExpand = live.length > 6;
    hasEnded = ended.length > 0;
    canFold = hasEnded && (running || live.length > 0);
    if (!canExpand) more = false;
    if (!canFold) done = false;
    pendingCount = pending.reduce((count, item) => count + (item.matches('.lair-async-questions, .lair-browser-waits')
      ? item.querySelectorAll(':scope > .is-pending').length : 1), attention.length);
    // Keep collapsed cards remaining in the group accessible after sending the reply.
    box.hidden = !attention.length && !pending.length;
    heading.textContent = pendingCount ? '⚠ ' + label('attention') + ' ' + pendingCount : '';
    closeContextMenuIn(warnings);
    warnings.replaceChildren(...attention.flatMap(r => {
      const button = rowButton(r, select, close);
      return r.approval ? [button, r.approval()] : [button];
    }));
    if (rows.some(row => row.since)) actions.startDelegationTicker();
    if (live.length) {
      if (rows.length > 1) shown.push(node('div', 'progress-section', label('running') + ' ' + live.length));
      shown.push(...live.slice(0, more ? live.length : 6).map(r => rowButton(r, select, close)));
      if (canExpand) shown.push(button(more ? t('convo.progress.less') : t('convo.progress.more', { n: live.length - 6 }), () => { more = !more; paint(); }));
    }
    if (canFold) {
      const waits = ended.filter(r => r.wait).length;
      const fold = button((done ? '▾ ' : '▸ ') + label('done') + ' ' + ended.length + ' · ' + totals(ended) + (waits ? ' · ' + label('wait') + ' ' + waits : ''), () => { done = !done; paint(); });
      fold.classList.add('progress-fold');
      fold.dataset.delegationIds = ended.flatMap(r => r.delegationId ?? []).join(' ');
      fold.setAttribute('aria-expanded', String(done));
      shown.push(fold);
    }
    const opened = selection.get(pane);
    const id = opened?.group === group ? opened.id : undefined;
    if (done || (!canFold && id && id !== 'media')) shown.push(...ended.map(r => rowButton(r, select, close)));
    list.replaceChildren(...shown);
    if (id) mark(id);
  };
  const refresh: ProgressView['refresh'] = (children, index) => {
    const next = children.flatMap(child => {
      const currentRow = childRow(child, false);
      const report = currentRow.child?.live ? undefined : reportsById.get(currentRow.id);
      const parent = report ? { ...report, kind: currentRow.kind } : currentRow;
      const nested = byRequest(index.get(child.id) ?? emptyChildren).get(child.childTurnId!) ?? emptyChildren;
      return [parent, ...nested.map(c => childRow(c, true))];
    });
    const previous = selection.get(pane);
    const opened = previous?.group === group && group.classList.contains('is-open') ? previous : undefined;
    const activeRow = opened?.child && next.find(row => row.id === opened.id);
    if (activeRow?.child) opened?.child?.sync(activeRow.child);
    const key = JSON.stringify(next.map(({ id, title, who, state, status, nested, since }) => [id, title, who, state, status, nested, since]));
    if (key === lastKey) return;
    lastKey = key;
    const linked = new Set(next.map(row => row.id));
    rows = [...next, ...reports.filter(r => !linked.has(r.id)), ...base];
    paint();
    if (opened?.child && !activeRow) {
      const row = rows.find(r => r.id === opened.id);
      if (row?.child) opened.child.sync(row.child);
    }
  };
  progressViews.set(group, { refresh, select, close, items: () => rows,
    revealCommands: !short.length ? undefined : () => {
      let changed = false;
      for (let i = short.length - 1; i >= 0; --i) {
        if (Date.now() - Date.parse(short[i].since!) < 30_000) continue;
        const [command] = short.splice(i, 1);
        base.push(command);
        rows.push(command);
        changed = true;
      }
      if (changed) paint();
    },
    state: () => ({
      selected: group.classList.contains('is-open') && selection.get(pane)?.group === group ? selection.get(pane)?.id : undefined, done, more,
      media: counts?.textContent ?? '', status: line.textContent?.slice(0, 500) ?? '', pending: pendingCount,
    }),
    toggle(name, open) {
      if (name === 'more' ? !canExpand : !canFold) return false;
      if (name === 'more') more = open; else done = open;
      paint();
      return true;
    },
  });
  if (current) {
    group.classList.add('work-progress-current');
    detail.before(node('div', 'message-queue progress-queue hidden'));
  }
  const index = childIndex(app.snapshot?.sessions ?? []);
  const children = byRequest(index.get(session.id) ?? emptyChildren).get(turn.id);
  if (children) refresh(children, index); else paint();
  if (prior?.selected || group.classList.contains('is-open')) {
    if (!prior?.selected || !select(prior.selected)) select('log');
  }
}
