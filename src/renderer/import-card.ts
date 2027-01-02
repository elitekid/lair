// Resume card at the end of terminal imports.
// chat.ts renderMessages appends the last row. composer.ts supplies fill and send via wireImportCard,
// avoiding circular imports of both modules. Render from states and codes only, ignoring backend wording.
import type { EngineId, SessionView as Session } from '../shared/contracts.js';
import type { ImportCardFolder } from '../shared/requests/migrate.js';
import { importedLeftFor, importSummaryStateFor } from '../logic/import-summary.js';
import { registerContextMenu, type MenuGroup } from './context-menu.js';
import { engineDisplayName, engineIdOf } from './engine-label.js';
import { toast } from './modals.js';
import type { Pane } from './state.js';
import { dateLabel, node } from './util.js';
import { inputOpen, } from './view-only.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as migrateText } from '../shared/i18n/migrate.js';

/** Character limit for single-line last request and reply */
const REQUEST_CHARS = 160;
const REPLY_CHARS = 240;
/** Folder row cache capacity in chats and refresh interval */
const FOLDER_KEEP = 50;
const FOLDER_FRESH_MS = 60_000;

/** composer.ts supplies fill for insertion only and organize for sending on empty input or appending otherwise ('filled'). */
export interface ImportCardActions {
  fill(pane: Pane, sessionId: string, text: string): Promise<unknown>;
  organize(pane: Pane, sessionId: string, text: string): Promise<'sent' | 'filled' | 'blocked'>;
}

let actions: ImportCardActions | null = null;
/** Per-chat folder results and timestamps. Evict oldest first in insertion order. */
const folders = new Map<string, { at: number; value: ImportCardFolder }>();
/** Share one pending folder lookup across card rebuilds for each chat. */
const folderReads = new Map<string, Promise<ImportCardFolder | null>>();
/** Map card elements to panes for context menu lookup by element alone. */
const cardPanes = new WeakMap<HTMLElement, Pane>();
/** Track organizing or filling chats to prevent duplicate insertion. */
const acting = new Set<string>();

/** Can this view request import summaries or organization? Hide buttons on read-only remote views where requests would fail. */
export function importActionsOpen(): boolean {
  return inputOpen();
}

/** Show only for nontemporary imports whose latest request is still imported. Hide after new requests. */
export function importCardOn(session: Session): boolean {
  return Boolean(session.externalThread) && !session.temporary && Boolean(session.turns.at(-1)?.imported);
}

function targetOf(session: Session): { engine: EngineId; account?: string } {
  return { engine: engineIdOf(session.engine), ...(session.account ? { account: session.account } : {}) };
}

/** Key only visual inputs (last request, destination, summary state, plan time, omission flag and button availability). Empty without a card. */
export function importCardKey(session: Session): string {
  if (!importCardOn(session)) return '';
  const to = targetOf(session);
  const external = session.externalThread!;
  return JSON.stringify([session.turns.at(-1)!.id, to.engine, to.account ?? '', importSummaryStateFor(session, to.engine, to.account).state,
    external.lastPlan ? external.lastPlan.at ?? '-' : '', external.omittedBefore === true, importActionsOpen(), uiLocale()]);
}

/** Strip fences including language, heading hashes, quotes, lists, checkboxes, emphasis, inline code and link syntax for plain summary lines. */
function markdownPlain(text: string): string {
  return text.split('\n').filter(row => !/^\s*(```|~~~)/.test(row)).map(row => row
    .replace(/^\s*#{1,6}\s+/, '').replace(/^\s*>\s?/, '')
    .replace(/^(\s*)[-*+]\s+\[([ xX])\]\s+/, (_all, _sp, mark: string) => (mark === ' ' ? '☐ ' : '☑ '))
    .replace(/^\s*[-*+]\s+/, '• ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2').replace(/(^|[\s(])([*_])([^*_\s][^*_]*?)\2(?=$|[\s).,!?])/g, '$1$3')
    .replace(/`+([^`]*)`+/g, '$1')).join(' ');
}

/** Collapse to one line with ellipsis on overflow. Read only a prefix of long text. */
function oneLine(text: string, max: number): string {
  const flat = markdownPlain(text.slice(0, max * 4)).replace(/[\uD800-\uDBFF]$/, '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max || text.length > max * 4 ? `${chars.slice(0, max).join('')}…` : flat;
}

function planTime(at: string | undefined): string {
  const date = at ? new Date(at) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return `${dateLabel(date.toISOString())} ${date.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit' })}`;
}

function line(name: string, value: Node | string, sub?: string): { row: HTMLElement; value: HTMLElement } {
  const row = node('div', 'lic-row');
  const key = node('span', 'lic-k', name);
  if (sub) key.append(node('span', 'lic-sub', sub));
  const body = node('span', 'lic-v');
  body.append(value);
  row.append(key, body);
  return { row, value: body };
}

function planList(session: Session): { list: HTMLElement; time: string } | null {
  const plan = session.externalThread?.lastPlan;
  if (!plan?.items.length) return null;
  const list = node('div');
  const items = node('ul', 'lic-plan');
  for (const item of plan.items) {
    const entry = node('li');
    if (item.status) {
      const box = node('span', `lic-box is-${item.status}`);
      const label = migrateText(item.status === 'completed' ? 'migrate.import.card.planDone' : item.status === 'in_progress' ? 'migrate.import.card.planDoing' : 'migrate.import.card.planTodo');
      box.setAttribute('role', 'img');
      box.setAttribute('aria-label', label);
      box.title = label;
      entry.append(box);
    } else {
      // Unknown states such as Codex plans get an unlabeled neutral dot to avoid implying pending work.
      const dot = node('span', 'lic-dot');
      dot.setAttribute('aria-hidden', 'true');
      entry.append(dot);
    }
    entry.append(node('span', '', item.text));
    items.append(entry);
  }
  list.append(items);
  if (plan.more) list.append(node('span', 'lic-sub', migrateText('migrate.import.card.planMore', { n: plan.more })));
  list.append(node('span', 'lic-sub', migrateText('migrate.import.card.planNote')));
  return { list, time: planTime(plan.at) };
}

function paintFolder(row: HTMLElement, body: HTMLElement, value: ImportCardFolder) {
  if ('none' in value) { row.hidden = true; return; }
  const changed = value.changed > 0 ? migrateText('migrate.import.card.changed', { n: value.changed }) : migrateText('migrate.import.card.clean');
  body.replaceChildren(...(value.branch ? [node('span', 'lic-branch', value.branch), document.createTextNode(` · ${changed}`)] : [document.createTextNode(changed)]));
  row.hidden = false;
}

/**
 * Show cached folders immediately. Fetch only on build when missing or 60 seconds old, avoiding per-render reads.
 * Update only the still-attached row on response. Keep hidden on { none: true } or failure. No timers.
 */
function loadFolder(sessionId: string, row: HTMLElement, body: HTMLElement) {
  const known = folders.get(sessionId);
  // Skip unsupported phone and read-only remote requests and keep the row hidden.
  if (!importActionsOpen()) { row.hidden = true; return; }
  if (known) paintFolder(row, body, known.value);
  if (known && Date.now() - known.at <= FOLDER_FRESH_MS) return;
  let read = folderReads.get(sessionId);
  if (!read) {
    read = window.lair.request({ kind: 'import-card-folder', sessionId }).then(value => {
      const result = value as ImportCardFolder;
      folders.delete(sessionId);
      folders.set(sessionId, { at: Date.now(), value: result });
      while (folders.size > FOLDER_KEEP) folders.delete(folders.keys().next().value as string);
      return result;
    }, () => null).finally(() => { folderReads.delete(sessionId); });
    folderReads.set(sessionId, read);
  }
  void read.then(value => {
    if (!row.isConnected) return;
    if (value) paintFolder(row, body, value); else row.hidden = true;
  });
}

/** Outside the import source the engine lacks history. Show organize only after summary confirmation or if an engine chat already exists. */
function organizeShown(session: Session): boolean {
  const to = targetOf(session);
  if (!importedLeftFor(session, to.engine, to.account)) return true;
  const { state } = importSummaryStateFor(session, to.engine, to.account);
  return state === 'confirmed' || state === 'off';
}

async function fillOnly(pane: Pane, sessionId: string) {
  if (!actions || acting.has(sessionId)) return;
  acting.add(sessionId);
  try { await actions.fill(pane, sessionId, migrateText('migrate.import.card.fillText')); }
  finally { acting.delete(sessionId); }
}

async function organize(pane: Pane, sessionId: string) {
  if (!actions || acting.has(sessionId)) return;
  acting.add(sessionId);
  try {
    const result = await actions.organize(pane, sessionId, migrateText('migrate.import.card.organizeText'));
    if (result === 'filled') toast(migrateText('migrate.import.card.filledOnly'), 4000);
  } finally { acting.delete(sessionId); }
}

/** Start folder reads only here when creating a resume card row. */
export function importCardRow(pane: Pane, session: Session): HTMLElement {
  const turn = session.turns.at(-1)!;
  const external = session.externalThread!;
  const to = targetOf(session);
  const card = node('section', 'lair-import-card');
  card.dataset.sessionId = session.id;
  card.dataset.organize = organizeShown(session) ? '1' : '';
  card.setAttribute('aria-label', migrateText('migrate.import.card.title'));
  cardPanes.set(card, pane);
  card.append(node('h4', '', migrateText('migrate.import.card.title')));
  const request = oneLine(turn.prompt ?? '', REQUEST_CHARS);
  if (request) card.append(line(migrateText('migrate.import.card.lastRequest'), request).row);
  const reply = oneLine(turn.reply ?? '', REPLY_CHARS);
  if (reply) card.append(line(migrateText('migrate.import.card.lastReply'), reply).row);
  const plan = planList(session);
  if (plan) card.append(line(migrateText('migrate.import.card.plan'), plan.list, plan.time || undefined).row);
  const folder = line(migrateText('migrate.import.card.folder'), '');
  folder.row.hidden = true;
  card.append(folder.row);
  if (external.omittedBefore) card.append(line(migrateText('migrate.import.card.range'), node('span', 'lic-tag', migrateText('migrate.import.card.omitted'))).row);
  if (importActionsOpen()) {
    const acts = node('div', 'lic-acts');
    const fill = node('button', 'lair-note-action', migrateText('migrate.import.card.fill'));
    fill.type = 'button';
    fill.addEventListener('click', () => { void fillOnly(pane, session.id); });
    acts.append(fill);
    if (card.dataset.organize) {
      const sort = node('button', 'lair-note-action', migrateText('migrate.import.card.organize'));
      sort.type = 'button';
      sort.addEventListener('click', () => { void organize(pane, session.id); });
      acts.append(sort, node('span', 'lic-hint', migrateText('migrate.import.card.sendsTo', { engine: engineDisplayName(to.engine) })));
    }
    card.append(acts);
  }
  loadFolder(session.id, folder.row, folder.value);
  return card;
}

/**
 * Register card context menus and composer actions. Cleanup releases registrations, actions and cache before wireComposer rewires.
 * build reads only data-session-id, data-organize and memory synchronously without IPC.
 */
export function wireImportCard(next: ImportCardActions): () => void {
  actions = next;
  const off = registerContextMenu({
    selector: '.lair-import-card',
    longPress: true,
    build: el => {
      const card = el as HTMLElement;
      const sessionId = card.dataset.sessionId;
      const pane = cardPanes.get(card);
      if (!sessionId || !pane || !importActionsOpen()) return null;
      const group: MenuGroup = [{ label: migrateText('migrate.import.card.fill'), run: () => { void fillOnly(pane, sessionId); } }];
      if (card.dataset.organize) group.push({ label: migrateText('migrate.import.card.organize'), run: () => { void organize(pane, sessionId); } });
      return [group];
    },
  });
  return () => {
    off();
    actions = null;
    folders.clear();
    folderReads.clear();
    acting.clear();
  };
}
