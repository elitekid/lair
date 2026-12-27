// Four migration progress and result cards plus the history tab.
// Avoid circular imports of migrate-view.ts. Inject requests and navigation and delegate root clicks to handleClick.
import type { MigrateHistoryView, MigrateItemCode, MigrateItemView, MigrateRequest, MigrateRunState, MigrateRunSummary, MigrateRunView, MigrateUndoCode, MigrateUndoPreview, MigrateUndoPreviewItem, MigrateUndoResult } from '../shared/requests/migrate.js';
import { ENGINE_LABELS } from '../shared/contracts.js';
import { uiLanguage, uiLocale } from '../shared/i18n/core.js';
import { t } from '../shared/i18n/migrate.js';
import { closeContextMenuIfDetached } from './context-menu.js';
import { icon } from './icon-render.js';
import { memoryCodeText, originText } from './migrate-memory-list.js';
import { appliedLine, ruleActionText, ruleCodeText, ruleToolName } from './migrate-rules.js';
import { MIGRATE_ROW_SELECTOR } from './migrate-threads.js';
import { confirmDialog, toast } from './modals.js';
import { formatRelativeTime, messageOf, node } from './util.js';

/** Polling interval while running */
const RUN_INTERVAL_MS = 500;
/** Resume immediately while unread entries remain */
const RUN_MORE_DELAY_MS = 50;
/** Rows per card render and per Show more */
const CARD_STEP = 100;
/** Maximum rows per undo confirmation group */
const UNDO_LIST_MAX = 100;

export interface RunDeps {
  ask(request: MigrateRequest): Promise<unknown>;
  openSession(sessionId: string): void;
  openEngines(): void;
  /** Bottom return button label and action */
  backLabel(): string;
  back(): void;
}

export interface RunPane {
  el: HTMLElement;
  /** Display an initial MigrateRunView or run ID and continue fetching as needed */
  open(source: MigrateRunView | string): void;
  /** Return true for delegated button clicks in this section */
  handleClick(target: Element): boolean;
  /** Start undo once after loading all results for the history context menu */
  askUndo(): void;
  /** Cancel timers and discard late replies while preserving DOM */
  stop(): void;
  /** Stop and clear */
  clear(): void;
  /** Current run summary for syncing history after undo */
  summary(): MigrateRunSummary | null;
}

/** Keep the undo result outside the four result groups in CARDS */
type CardId = 'imported' | 'already' | 'need' | 'fail' | 'undo';
const CARDS: CardId[] = ['imported', 'already', 'need', 'fail'];

const fmt = (n: number): string => n.toLocaleString(uiLocale());
const baseName = (folder: string): string => { const parts = folder.split(/[\\/]+/).filter(Boolean); return parts[parts.length - 1] ?? folder; };
const engineText = (item: MigrateItemView): string => (item.engine ? ENGINE_LABELS[item.engine] : t('migrate.run.engineGeneric'));
/** Optional rule migration field, empty if absent */
const ruleExtra = (item: object): Pick<MigrateItemView, 'display' | 'action' | 'sources' | 'applied'> => item;
const isRuleItem = (item: { kind: string }): boolean => item.kind === 'rule-file' || item.kind === 'common-rule';
const isMemoryItem = (item: { kind: string }): boolean => item.kind === 'memory';
/** Memory source line. The ledger lacks text so omit it */
const memoryTarget = (item: { title?: string; origin?: MigrateItemView['origin'] }): string => (item.origin ? originText(item.origin) : '') || item.title || t('migrate.run.memoryFallback');
const targetOf = (item: { kind: MigrateItemView['kind']; title?: string; folder: string; origin?: MigrateItemView['origin'] }): string => {
  if (isMemoryItem(item)) return memoryTarget(item);
  if (isRuleItem(item)) return ruleExtra(item).display || item.title || (item.kind === 'common-rule' ? t('migrate.run.commonName') : baseName(item.folder));
  return item.kind !== 'project' && item.title ? item.title : baseName(item.folder);
};

function cardOf(item: MigrateItemView): CardId | null {
  if (item.state !== 'done') return null;
  if (item.outcome === 'imported') return 'imported';
  if (item.outcome === 'already') return 'already';
  if (item.outcome === 'needs_action') return 'need';
  if (item.outcome === 'failed' || item.outcome === 'skipped') return 'fail';
  return null;
}

function cardName(card: CardId): string {
  if (card === 'imported') return t('migrate.card.imported');
  if (card === 'already') return t('migrate.card.already');
  if (card === 'need') return t('migrate.card.need');
  if (card === 'undo') return t('migrate.undo.cardTitle');
  return t('migrate.card.fail');
}

/** Choose undo skip reasons by code only. */
function undoText(code: MigrateUndoCode | undefined): string {
  switch (code) {
    case 'gone': return t('migrate.undo.code.gone');
    case 'running': return t('migrate.undo.code.running');
    case 'thread-requests': return t('migrate.undo.code.threadRequests');
    case 'thread-draft': return t('migrate.undo.code.threadDraft');
    case 'thread-attachments': return t('migrate.undo.code.threadAttachments');
    case 'thread-changed': return t('migrate.undo.code.threadChanged');
    case 'thread-linked': return t('migrate.undo.code.threadLinked');
    case 'project-existed': return t('migrate.undo.code.projectExisted');
    case 'project-chats': return t('migrate.undo.code.projectChats');
    case 'project-sources': return t('migrate.undo.code.projectSources');
    case 'project-folders': return t('migrate.undo.code.projectFolders');
    case 'project-rules': return t('migrate.undo.code.projectRules');
    case 'project-changed': return t('migrate.undo.code.projectChanged');
    case 'project-linked': return t('migrate.undo.code.projectLinked');
    case 'mcp-applied': return t('migrate.undo.code.mcpApplied');
    case 'mcp-called': return t('migrate.undo.code.mcpCalled');
    case 'mcp-changed': return t('migrate.undo.code.mcpChanged');
    case 'rule-changed': return t('migrate.undo.code.ruleChanged');
    case 'common-changed': return t('migrate.undo.code.commonChanged');
    case 'memory-changed': return t('migrate.undo.code.memoryChanged');
    case 'unknown': return t('migrate.undo.code.unknown');
    default: return t('migrate.undo.code.unknown');
  }
}

/** Select undo rejection notices by code. */
function refusedText(code: 'gone' | 'running' | 'busy' | 'nothing'): string {
  if (code === 'gone') return t('migrate.run.gone');
  if (code === 'running') return t('migrate.undo.refused.running');
  if (code === 'busy') return t('migrate.undo.refused.busy');
  return t('migrate.undo.refused.nothing');
}

/** Choose manual intervention reasons solely by code, ignoring human-readable text. */
export function needText(item: MigrateItemView): string {
  if (isRuleItem(item)) { const text = ruleCodeText(item.code); if (text) return text; }
  if (isMemoryItem(item)) { const text = memoryCodeText(item.code); if (text) return text; }
  switch (item.code as MigrateItemCode | undefined) {
    case 'engine-missing': return t('migrate.need.engineMissing', { engine: engineText(item) });
    case 'folder-broad': return t('migrate.need.folderBroad');
    case 'folder-outside': return t('migrate.need.folderOutside');
    case 'project-limit': return t('migrate.need.projectLimit');
    case 'no-workspace': return t('migrate.need.noWorkspace');
    case 'codex-unsupported': return t('migrate.need.codexUnsupported');
    case 'mcp-secret-failed': return t('migrate.mcpImport.result.secretFailed');
    default: return t('migrate.need.unknown');
  }
}

/** Migration failure reason */
export function failText(item: MigrateItemView): string {
  if (isRuleItem(item)) { const text = ruleCodeText(item.code); if (text) return text; }
  if (isMemoryItem(item)) { const text = memoryCodeText(item.code); if (text) return text; }
  switch (item.code as MigrateItemCode | undefined) {
    case 'folder-missing': return t('migrate.fail.folderMissing');
    case 'folder-refused': return t('migrate.fail.folderRefused');
    case 'not-found': return t('migrate.fail.notFound');
    case 'read-failed': return t('migrate.fail.readFailed');
    case 'timeout': return t('migrate.fail.timeout');
    case 'grok-exists': return t('migrate.fail.grokExists');
    case 'grok-load-failed': return t('migrate.fail.grokLoadFailed');
    case 'busy': return t('migrate.fail.busy');
    case 'open-failed': return t('migrate.fail.openFailed');
    case 'interrupted': return t('migrate.fail.interrupted');
    case 'cancelled': return t('migrate.fail.cancelled');
    case 'mcp-not-found': return t('migrate.mcpImport.result.notFound');
    case 'mcp-limit': return t('migrate.mcpImport.result.limit');
    case 'mcp-overlap': return t('migrate.mcpImport.result.overlap');
    case 'mcp-invalid': return t('migrate.mcpImport.result.invalid');
    case 'mcp-refused': return t('migrate.mcpImport.result.refused');
    case 'mcp-secret-failed': return t('migrate.mcpImport.result.secretFailed');
    default: return t('migrate.fail.unknown');
  }
}

function button(label: string, className = 'btn btn-ghost mg-btn'): HTMLButtonElement {
  const el = node('button', className, label);
  el.type = 'button';
  return el;
}

/** A titled section holding one card of rows. The card is omitted when there are no rows. */
function resultSection(id: CardId, title: string, rows: HTMLElement[]): HTMLElement {
  const section = node('section', 'cv-section mg-qcard');
  section.dataset.mgCard = id;
  const head = node('div', 'cv-section-head');
  head.append(node('h3', '', title));
  section.append(head);
  if (rows.length) {
    const card = node('div', 'sp-card cv-card');
    card.append(...rows);
    section.append(card);
  }
  return section;
}

function ellText(text: string): HTMLElement {
  const el = node('span', 'mg-qt mg-ell', text);
  el.title = text;
  return el;
}

/** Destination and chat navigation button or deletion marker in one row */
function threadRow(item: MigrateItemView): HTMLElement {
  const row = node('div', 'mg-qrow');
  row.append(ellText(targetOf(item)));
  if (item.undo === 'undone') row.append(node('span', 'mg-tag', t('migrate.undo.tagUndone')));
  else if (item.targetGone) row.append(node('span', 'mg-tag', t('migrate.tag.targetGone')));
  else if (item.sessionId) {
    row.dataset.mgSession = item.sessionId;
    const go = button(t('migrate.run.go'));
    go.dataset.mgGo = item.sessionId;
    if (item.undo === 'skipped') row.append(node('span', 'mg-tag', t('migrate.undo.tagKept')));
    row.append(go);
  }
  return row;
}

/** Imported MCP server name and disabled engine marker, replaced by undo or deletion status when applicable */
function mcpItemRow(item: MigrateItemView): HTMLElement {
  const row = node('div', 'mg-qrow');
  row.append(ellText(targetOf(item)));
  if (item.undo === 'undone') row.append(node('span', 'mg-tag', t('migrate.undo.tagUndone')));
  else if (item.targetGone) row.append(node('span', 'mg-tag', t('migrate.tag.targetGone')));
  else {
    if (item.undo === 'skipped') row.append(node('span', 'mg-tag', t('migrate.undo.tagKept')));
    row.append(node('span', 'mg-tag', t('migrate.run.mcpOff')));
  }
  return row;
}

/** Migrated rule file or scope, write mode, source with lost conditions and results per shared rule file. message explains why */
function ruleItemRow(item: MigrateItemView, message = '', already = false): HTMLElement {
  const extra = ruleExtra(item);
  const row = node('div', 'mg-qrow is-block');
  const text = node('div', 'mg-qt');
  text.append(node('b', 'mg-qname', targetOf(item)));
  if (message) text.append(node('div', 'mg-sub', message));
  const what = ruleActionText(extra.action);
  if (what) text.append(node('div', 'mg-sub', what));
  for (const source of extra.sources ?? []) {
    const line = node('div', 'mg-sub', source.tool ? `${ruleToolName(source.tool)} · ${source.display}` : source.display);
    if (source.conditionLost) line.append(' ', node('span', 'mg-tag', t('migrate.rules.tagConditionLost')));
    text.append(line);
  }
  for (const result of extra.applied ?? []) text.append(node('div', 'mg-sub', appliedLine(result)));
  row.append(text);
  if (item.undo === 'undone') row.append(node('span', 'mg-tag', t('migrate.undo.tagUndone')));
  else if (item.targetGone) row.append(node('span', 'mg-tag', t('migrate.tag.targetGone')));
  else {
    if (item.undo === 'skipped') row.append(node('span', 'mg-tag', t('migrate.undo.tagKept')));
    if (already) row.append(node('span', 'mg-tag is-ok', t('migrate.run.alreadyRule')));
  }
  return row;
}

/** Migrated memory source, scope and edits before submission. Ledger lacks content. message explains why */
function memoryItemRow(item: MigrateItemView, message = '', already = false): HTMLElement {
  const row = node('div', 'mg-qrow is-block');
  const text = node('div', 'mg-qt');
  text.append(node('b', 'mg-qname', targetOf(item)));
  if (message) text.append(node('div', 'mg-sub', message));
  if (item.memoryScope) text.append(node('div', 'mg-sub', item.memoryScope === 'global' ? t('migrate.mem.scope.global') : t('migrate.mem.scope.projectPlain')));
  if (item.edited) text.append(node('div', 'mg-sub', t('migrate.run.memoryEdited')));
  row.append(text);
  if (item.undo === 'undone') row.append(node('span', 'mg-tag', t('migrate.undo.tagUndone')));
  else if (item.targetGone) row.append(node('span', 'mg-tag', t('migrate.tag.targetGone')));
  else {
    if (item.undo === 'skipped') row.append(node('span', 'mg-tag', t('migrate.undo.tagKept')));
    if (already) row.append(node('span', 'mg-tag is-ok', t('migrate.run.alreadyMemory')));
  }
  return row;
}

/** Confirmation group with heading, up to UNDO_LIST_MAX rows and remaining count */
function undoGroup(name: string, total: number, shown: MigrateUndoPreviewItem[], withReason: boolean): HTMLElement {
  const box = node('div', 'mg-undo-group-box');
  box.append(node('div', 'mg-undo-group', `${name} ${t('migrate.card.count', { n: fmt(total) })}`));
  for (const item of shown.slice(0, UNDO_LIST_MAX)) {
    if (withReason) box.append(blockRow(targetOf(item), undoText(item.code)));
    else { const row = node('div', 'mg-qrow'); row.append(ellText(targetOf(item))); box.append(row); }
  }
  if (total > UNDO_LIST_MAX) box.append(node('div', 'mg-sub', t('migrate.undo.rest', { n: fmt(total - UNDO_LIST_MAX) })));
  return box;
}

function blockRow(target: string, sub: string, action?: HTMLElement): HTMLElement {
  const row = node('div', 'mg-qrow is-block');
  const text = node('div', 'mg-qt');
  text.append(node('b', 'mg-qname', target), node('div', 'mg-sub', sub));
  row.append(text);
  if (action) row.append(action);
  return row;
}

export function createRunPane(deps: RunDeps): RunPane {
  const el = node('div', 'mg-run');
  const progress = node('div', 'mg-run-progress');
  const spin = node('span', 'eng-spin');
  spin.setAttribute('aria-hidden', 'true');
  const progressText = node('span', 'mg-status-text');
  const cancel = button(t('migrate.action.stop'));
  cancel.dataset.mgRunCancel = '';
  progress.append(spin, progressText, cancel);
  const result = node('div', 'mg-run-result');
  const problem = node('p', 'mg-line is-fail');
  el.append(progress, problem, result);
  progress.hidden = true; problem.hidden = true; result.hidden = true;

  let gen = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let runId = '';
  let summary: MigrateRunSummary | null = null;
  let items = new Map<number, MigrateItemView>();
  let offset = 0;
  let more = false;
  let gone = false;
  let reason = '';
  let cancelling = false;
  let version = 0;
  let limits = new Map<CardId, number>();
  let lastResultKey = '';
  /** Last rendered items, skip counts and elements per card so Show more rebuilds only that card */
  let cardGroups: Record<CardId, MigrateItemView[]> | null = null;
  let cardOmitted = 0;
  const cardEls = new Map<CardId, HTMLElement>();
  /** Preserve active undo button state across header rebuilds */
  let undoing = false;
  /** Start history menu undo once after rendering all results */
  let pendingUndo = false;
  /** Last rendered undo and skip counts for the undo result header */
  let undoneItems = 0;
  let skippedItems = 0;

  const clearTimer = (): void => { if (timer !== null) { clearTimeout(timer); timer = null; } };

  function absorb(view: MigrateRunView): void {
    if (view.gone) { gone = true; version++; return; }
    let changed = false;
    // Resume at the first still-planned entry to catch planned-to-done transitions. Consecutive one-based seq gives offset seq - 1.
    let firstPlanned = -1;
    for (const item of view.items) {
      const known = items.get(item.seq);
      if (!known || known.state !== item.state || known.undo !== item.undo || known.undoCode !== item.undoCode || known.copyLeft !== item.copyLeft) changed = true;
      items.set(item.seq, item);
      if (firstPlanned < 0 && item.state === 'planned') firstPlanned = item.seq - 1;
    }
    const before = summary;
    summary = { id: view.id, kind: view.kind, startedAt: view.startedAt, endedAt: view.endedAt, state: view.state, folders: view.folders, counts: view.counts };
    if (!before || before.state !== view.state || before.folders !== view.folders || before.counts.undone !== view.counts.undone || before.counts.undoable !== view.counts.undoable) changed = true;
    offset = firstPlanned >= 0 ? firstPlanned : view.nextOffset;
    more = view.more && firstPlanned < 0;
    if (changed) version++;
  }

  const running = (): boolean => summary?.state === 'running';
  const finished = (): boolean => !!summary && !running() && !more;

  /** Call only after the previous request completes to prevent overlapping reads. */
  function follow(): void {
    clearTimer();
    if (gone || reason || (!more && !running())) return;
    const mine = gen;
    timer = setTimeout(() => { timer = null; void poll(mine); }, more ? RUN_MORE_DELAY_MS : RUN_INTERVAL_MS);
  }

  async function poll(mine: number): Promise<void> {
    if (mine !== gen || !runId) return;
    try {
      const view = await deps.ask({ kind: 'migrate-run-read', runId, offset }) as MigrateRunView;
      if (mine !== gen) return;
      const before = version;
      absorb(view);
      if (version !== before) render();
    } catch (failure) {
      if (mine !== gen) return;
      reason = messageOf(failure);
      render();
      return;
    }
    follow();
  }

  function doneFolders(): number {
    let n = 0;
    for (const item of items.values()) if (item.kind === 'project' && item.state === 'done') n++;
    return n;
  }

  /** Show skipped entries before failed copy deletions. Show only a count for successful reversals. */
  function undoCard(list: MigrateItemView[]): HTMLElement {
    const limit = limits.get('undo') ?? CARD_STEP;
    const rows = list.slice(0, limit).map(item => blockRow(targetOf(item), item.undo === 'skipped' ? undoText(item.undoCode) : t('migrate.undo.copyLeft')));
    const box = resultSection('undo', `${cardName('undo')} · ${t('migrate.undo.cardCount', { a: fmt(undoneItems), b: fmt(skippedItems) })}`, rows);
    if (list.length > limit) {
      const rest = button(t('migrate.more', { n: fmt(Math.min(CARD_STEP, list.length - limit)) }), 'btn btn-ghost mg-btn mg-more');
      rest.dataset.mgCardMore = 'undo';
      box.append(rest);
    }
    return box;
  }

  function card(id: CardId, list: MigrateItemView[], omitted: number): HTMLElement {
    if (id === 'undo') return undoCard(list);
    const count = list.length + (id === 'fail' && omitted ? 1 : 0);

    // Candidates in display order. Count by array length and create elements only within visible range. null summarizes new projects.
    let lines: Array<MigrateItemView | null> = list;
    let projects = 0;
    if (id === 'imported') {
      lines = [];
      for (const item of list) if (item.kind === 'project' && item.undo !== 'undone') projects++;
      if (projects) lines.push(null);
      for (const item of list) if (item.kind === 'thread' || item.kind === 'mcp' || isRuleItem(item) || isMemoryItem(item)) lines.push(item);
    }
    const total = lines.length;
    const limit = limits.get(id) ?? CARD_STEP;
    const rows: HTMLElement[] = [];
    for (const item of lines.slice(0, limit)) {
      if (id === 'imported') {
        if (item === null) { const row = node('div', 'mg-qrow'); row.append(node('span', 'mg-qt', t('migrate.run.projectsNew', { n: fmt(projects) }))); rows.push(row); }
        else rows.push(item.kind === 'mcp' ? mcpItemRow(item) : isRuleItem(item) ? ruleItemRow(item) : isMemoryItem(item) ? memoryItemRow(item) : threadRow(item));
      } else if (!item) continue;
      else if (id === 'already') {
        if (isRuleItem(item)) { rows.push(ruleItemRow(item, '', true)); continue; }
        if (isMemoryItem(item)) { rows.push(memoryItemRow(item, '', true)); continue; }
        if (item.kind === 'thread') { rows.push(threadRow(item)); continue; }
        if (item.kind === 'mcp') {
          const row = node('div', 'mg-qrow');
          row.append(ellText(targetOf(item)), node('span', 'mg-tag is-ok', t('migrate.run.alreadyMcp')));
          rows.push(row);
          continue;
        }
        const row = node('div', 'mg-qrow');
        row.append(ellText(baseName(item.folder)), node('span', 'mg-tag is-ok', t('migrate.run.alreadyProject')));
        rows.push(row);
      } else if (id === 'need') {
        let action: HTMLElement | undefined;
        if (item.code === 'engine-missing') { const open = button(t('migrate.run.openEngines')); open.dataset.mgEngines = ''; action = open; }
        rows.push(isRuleItem(item) ? ruleItemRow(item, needText(item)) : isMemoryItem(item) ? memoryItemRow(item, needText(item)) : blockRow(targetOf(item), needText(item), action));
      } else {
        rows.push(isRuleItem(item) ? ruleItemRow(item, failText(item)) : isMemoryItem(item) ? memoryItemRow(item, failText(item)) : blockRow(targetOf(item), failText(item)));
      }
    }
    if (id === 'fail' && omitted) rows.push(blockRow(t('migrate.run.omitted', { n: fmt(omitted) }), t('migrate.run.omittedSub')));
    const box = resultSection(id, `${cardName(id)} · ${t('migrate.card.count', { n: fmt(count) })}`, rows);
    if (total > limit) {
      const rest = button(t('migrate.more', { n: fmt(Math.min(CARD_STEP, total - limit)) }), 'btn btn-ghost mg-btn mg-more');
      rest.dataset.mgCardMore = id;
      box.append(rest);
    }
    // Use text alone because dependencies lack MCP and skills navigation. openEngines targets engines.
    if (id === 'imported' && summary?.kind === 'mcp' && list.some(item => item.undo !== 'undone')) box.append(node('p', 'cv-note', t('migrate.mcpImport.skillsText')));
    return box;
  }

  function buildResult(state: MigrateRunState, folders: number): void {
    const groups: Record<CardId, MigrateItemView[]> = { imported: [], already: [], need: [], fail: [], undo: [] };
    const skippedList: MigrateItemView[] = [];
    const copyLeftList: MigrateItemView[] = [];
    let omitted = 0;
    let moved = 0;
    let hasUndo = false;
    undoneItems = 0; skippedItems = 0;
    for (const item of [...items.values()].sort((a, b) => a.seq - b.seq)) {
      const id = cardOf(item);
      if (id) groups[id].push(item);
      if (item.omittedBefore) omitted++;
      if (item.kind === 'project' && (item.outcome === 'imported' || item.outcome === 'already')) moved++;
      if (item.undo) hasUndo = true;
      if (item.undo === 'undone') undoneItems++;
      if (item.undo === 'skipped') { skippedItems++; skippedList.push(item); }
      if (item.copyLeft) copyLeftList.push(item);
    }
    groups.undo = [...skippedList, ...copyLeftList];
    const counts = summary?.counts;
    const undoneCount = counts?.undone ?? 0;
    const undoableCount = counts?.undoable ?? 0;
    const heading = state === 'undone' ? t('migrate.run.headUndone')
      : undoneCount > 0 && undoableCount > 0 ? t('migrate.run.headUndonePartial', { a: fmt(undoneCount), b: fmt(undoableCount) })
      : state === 'cancelled' ? t('migrate.run.headCancelled')
      : state === 'failed' ? t('migrate.run.headFailed')
      : summary?.kind === 'mcp' ? t('migrate.run.headMcp')
      : summary?.kind === 'rules' ? t('migrate.run.headRules')
      : summary?.kind === 'memory' ? t('migrate.run.headMemory')
      : moved < folders ? t('migrate.run.headPartial', { n: fmt(moved), folders: fmt(folders) })
      : t('migrate.run.headDone', { n: fmt(folders) });
    const head = node('div', 'cv-section-head mg-result-head');
    head.append(node('h3', '', heading));
    if (undoableCount > 0 && state !== 'running') {
      const undo = button(undoing ? t('migrate.undo.checking') : t('migrate.undo.button'));
      undo.dataset.mgUndo = '';
      undo.disabled = undoing;
      const actions = node('div', 'cv-actions');
      actions.append(undo);
      head.append(actions);
    }
    cardGroups = groups; cardOmitted = omitted; cardEls.clear();
    const sections: HTMLElement[] = [];
    for (const id of CARDS) {
      // Only groups with nothing in them are dropped. Omitted history counts as something not moved.
      if (!groups[id].length && !(id === 'fail' && omitted)) continue;
      const box = card(id, groups[id], omitted);
      cardEls.set(id, box);
      sections.push(box);
    }
    if (hasUndo) { const box = card('undo', groups.undo, omitted); cardEls.set('undo', box); sections.push(box); }
    const foot = node('div', 'mg-result-foot');
    // Sign-ins only come up for chat moves.
    const kind = summary?.kind;
    if (kind !== 'mcp' && kind !== 'rules' && kind !== 'memory') foot.append(node('p', 'cv-note', t('migrate.run.noLogin')));
    const back = button(deps.backLabel());
    back.dataset.mgRunBack = '';
    back.disabled = undoing;
    foot.append(back);
    result.replaceChildren(head, ...sections, foot);
    closeContextMenuIfDetached(MIGRATE_ROW_SELECTOR);
  }

  function render(): void {
    const failed = !!reason;
    problem.hidden = !failed && !gone;
    if (failed) problem.textContent = t('migrate.run.error', { reason });
    else if (gone) problem.textContent = t('migrate.run.gone');
    const showResult = !failed && !gone && finished();
    const showProgress = !failed && !gone && !showResult;
    progress.hidden = !showProgress;
    result.hidden = !showResult;
    if (showProgress) {
      const text = running()
        ? summary?.kind === 'mcp' ? t('migrate.run.progressMcp') : summary?.kind === 'rules' ? t('migrate.run.progressRules') : summary?.kind === 'memory' ? t('migrate.run.progressMemory') : t('migrate.run.progress', { done: fmt(doneFolders()), folders: fmt(summary?.folders ?? 0) })
        : t('migrate.run.loading');
      if (progressText.textContent !== text) progressText.textContent = text;
      const label = t('migrate.action.stop');
      if (cancel.textContent !== label) cancel.textContent = label;
      cancel.hidden = !running();
      cancel.disabled = cancelling;
    }
    if (showResult && summary) {
      const key = `${uiLanguage()}|${version}`;
      if (key !== lastResultKey) { lastResultKey = key; buildResult(summary.state, summary.folders); }
      if (pendingUndo) {
        pendingUndo = false;
        if (summary.counts.undoable > 0 && !undoing) void startUndo();
      }
    }
  }

  /** Sync only header button text and availability to undoing without rebuilding the header. */
  function syncUndoButton(): void {
    const undo = result.querySelector<HTMLButtonElement>('[data-mg-undo]');
    if (!undo) return;
    undo.disabled = undoing;
    undo.textContent = undoing ? t('migrate.undo.checking') : t('migrate.undo.button');
    // Disable return during undo to prevent stale history rows.
    const back = result.querySelector<HTMLButtonElement>('[data-mg-run-back]');
    if (back) back.disabled = undoing;
  }

  /** Fetch preview pages, confirm, execute undo and reload the run from the start. */
  async function startUndo(): Promise<void> {
    if (!runId || undoing) return;
    const mine = gen;
    const id = runId;
    undoing = true;
    syncUndoButton();
    const finish = (): void => { undoing = false; syncUndoButton(); };
    try {
      let first: MigrateUndoPreview | null = null;
      const skipItems: MigrateUndoPreviewItem[] = [];
      const undoItems: MigrateUndoPreviewItem[] = [];
      let at = 0;
      for (;;) {
        const page = await deps.ask({ kind: 'migrate-undo-preview', runId: id, offset: at }) as MigrateUndoPreview;
        if (mine !== gen) return;
        if (page.gone || page.refused) {
          toast(page.gone ? refusedText('gone') : refusedText(page.refused ?? 'busy'), 5000);
          finish();
          return;
        }
        first ??= page;
        // Collect only up to the display limit per group.
        for (const item of page.items) {
          const into = item.verdict === 'skip' ? skipItems : undoItems;
          if (into.length < UNDO_LIST_MAX) into.push(item);
        }
        // Stop when both groups reach the smaller of their total and the cap. Use totals from the first response.
        const skipNeed = Math.min(first.skip.projects + first.skip.threads + first.skip.mcps + first.skip.rules + first.skip.memories, UNDO_LIST_MAX);
        const undoNeed = Math.min(first.undo.projects + first.undo.threads + first.undo.mcps + first.undo.rules + first.undo.memories, UNDO_LIST_MAX);
        if (!page.more || page.nextOffset <= at || (skipItems.length >= skipNeed && undoItems.length >= undoNeed)) break;
        at = page.nextOffset;
      }
      if (!first) { finish(); return; }
      const workTotal = first.undo.projects + first.undo.threads;
      const mcps = first.undo.mcps;
      const rules = first.undo.rules;
      const memories = first.undo.memories;
      const undoTotal = workTotal + mcps + rules + memories;
      const skipTotal = first.skip.projects + first.skip.threads + first.skip.mcps + first.skip.rules + first.skip.memories;
      const parts: string[] = [];
      if (undoTotal === 0) parts.push(t('migrate.undo.summaryNothing'));
      if (workTotal > 0) parts.push(t('migrate.undo.summary', { p: fmt(first.undo.projects), t: fmt(first.undo.threads) }));
      if (mcps > 0 && workTotal > 0) parts.push(t('migrate.undo.summaryMcp', { m: fmt(mcps) }));
      else if (mcps > 0) parts.push(t('migrate.undo.summaryMcpOnly', { m: fmt(mcps) }));
      if (rules > 0) parts.push(workTotal + mcps > 0 ? t('migrate.undo.summaryRules', { r: fmt(rules) }) : t('migrate.undo.summaryRulesOnly', { r: fmt(rules) }));
      if (memories > 0) parts.push(workTotal + mcps + rules > 0 ? t('migrate.undo.summaryMemory', { m: fmt(memories) }) : t('migrate.undo.summaryMemoryOnly', { m: fmt(memories) }));
      if (skipTotal > 0) parts.push(t('migrate.undo.summarySkip', { k: fmt(skipTotal) }));
      if (first.alreadyKept > 0) parts.push(t('migrate.undo.summaryKept', { n: fmt(first.alreadyKept) }));
      parts.push(summary?.kind === 'mcp' ? t('migrate.undo.summaryOriginMcp') : summary?.kind === 'rules' ? t('migrate.undo.summaryOriginRules') : summary?.kind === 'memory' ? t('migrate.undo.summaryOriginMemory') : t('migrate.undo.summaryOrigin'));
      const list = node('div', 'mg-undo-list');
      if (skipTotal > 0) list.append(undoGroup(t('migrate.undo.groupSkip'), skipTotal, skipItems, true));
      if (undoTotal > 0) list.append(undoGroup(t('migrate.undo.groupUndo'), undoTotal, undoItems, false));
      const ok = undoTotal > 0
        ? await confirmDialog({ title: t('migrate.undo.title'), body: parts.join(' '), confirmLabel: t('migrate.undo.confirm'), danger: true, defaultCancel: true, content: list })
        : await confirmDialog({ title: t('migrate.undo.title'), body: parts.join(' '), confirmLabel: t('migrate.undo.close'), content: list }).then(() => false);
      if (mine !== gen) return;
      if (!ok) { finish(); return; }
      const outcome = await deps.ask({ kind: 'migrate-undo-run', runId: id }) as MigrateUndoResult;
      if (mine !== gen) return;
      if ('refused' in outcome) { toast(refusedText(outcome.refused), 5000); finish(); return; }
      toast(outcome.skipped > 0
        ? t('migrate.undo.doneSkip', { a: fmt(outcome.undone), b: fmt(outcome.skipped) })
        : t('migrate.undo.done', { a: fmt(outcome.undone) }));
      openRun(id);
    } catch (failure) {
      if (mine !== gen) return;
      toast(messageOf(failure), 5000);
      finish();
    }
  }

  function openRun(source: MigrateRunView | string): void {
    reset();
    if (typeof source === 'string') { runId = source; more = true; version++; }
    else { runId = source.id; absorb(source); }
    render();
    follow();
  }

  function reset(): void {
    gen++;
    clearTimer();
    runId = ''; summary = null; items = new Map(); offset = 0; more = false; gone = false; reason = '';
    cancelling = false; version = 0; limits = new Map(); lastResultKey = '';
    cardGroups = null; cardOmitted = 0; cardEls.clear();
    undoing = false; pendingUndo = false; undoneItems = 0; skippedItems = 0;
  }

  return {
    el,
    open: openRun,
    askUndo() { pendingUndo = true; render(); },
    handleClick(target) {
      if (!el.contains(target)) return false;
      if (target.closest('[data-mg-undo]')) { void startUndo(); return true; }
      if (target.closest('[data-mg-run-cancel]')) {
        if (!runId || cancelling) return true;
        cancelling = true;
        render();
        const mine = gen;
        deps.ask({ kind: 'migrate-run-cancel', runId }).then(
          view => {
            if (mine !== gen) return;
            const next = view as Partial<MigrateRunView> | null;
            if (next && next.id && next.state && Array.isArray(next.items)) { const before = version; absorb(next as MigrateRunView); if (version !== before) render(); }
            follow();
          },
          failure => { if (mine !== gen) return; cancelling = false; toast(messageOf(failure), 5000); render(); },
        );
        return true;
      }
      if (target.closest('[data-mg-run-back]')) { if (!undoing) deps.back(); return true; }
      const go = target.closest<HTMLElement>('[data-mg-go]');
      if (go && el.contains(go)) { deps.openSession(go.dataset.mgGo ?? ''); return true; }
      if (target.closest('[data-mg-engines]')) { deps.openEngines(); return true; }
      const rest = target.closest<HTMLElement>('[data-mg-card-more]');
      if (rest && el.contains(rest)) {
        const id = rest.dataset.mgCardMore as CardId;
        limits.set(id, (limits.get(id) ?? CARD_STEP) + CARD_STEP);
        const old = cardEls.get(id);
        if (old && cardGroups) {
          const box = card(id, cardGroups[id], cardOmitted);
          old.replaceWith(box);
          cardEls.set(id, box);
          closeContextMenuIfDetached(MIGRATE_ROW_SELECTOR);
        } else render();
        return true;
      }
      return false;
    },
    stop() { gen++; clearTimer(); },
    clear() { reset(); progress.hidden = true; problem.hidden = true; result.hidden = true; result.replaceChildren(); },
    summary() { return summary; },
  };
}

// History tab
export interface HistoryDeps {
  ask(request: MigrateRequest): Promise<unknown>;
  openSession(sessionId: string): void;
  openEngines(): void;
}

export interface HistoryPane {
  el: HTMLElement;
  /** Close details and reload from the beginning on entry */
  show(): void;
  /** Stop reads and timers on exit */
  hide(): void;
  /** Open a history row's results from its context menu */
  openRun(runId: string): void;
  /** Open and fully load results before starting context menu undo */
  openRunUndo(runId: string): void;
  handleClick(target: Element): boolean;
}

function stateLabel(run: MigrateRunSummary): string {
  const state: MigrateRunState = run.state;
  if (state !== 'undone' && run.counts.undone > 0) return t('migrate.hist.undonePartial');
  if (state === 'running') return t('migrate.hist.running');
  if (state === 'cancelled') return t('migrate.hist.cancelled');
  if (state === 'failed') return t('migrate.hist.failed');
  if (state === 'undone') return t('migrate.hist.undone');
  return '';
}

export function createHistoryPane(deps: HistoryDeps): HistoryPane {
  const el = node('div', 'mg-history');
  const listBox = node('div', 'mg-hist');
  const status = node('p', 'mg-line');
  const list = node('div', 'sp-card cv-card mg-hist-list');
  list.setAttribute('role', 'list');
  list.setAttribute('aria-label', t('migrate.hist.label'));
  const more = button(t('migrate.hist.more'), 'btn btn-ghost mg-btn mg-more');
  more.dataset.mgHistMore = '';
  listBox.append(status, list, more);
  const detail = createRunPane({
    ask: deps.ask, openSession: deps.openSession, openEngines: deps.openEngines,
    backLabel: () => t('migrate.hist.back'), back: () => closeDetail(),
  });
  detail.el.hidden = true;
  el.append(listBox, detail.el);

  let gen = 0;
  let runs: MigrateRunSummary[] = [];
  let nextOffset = 0;
  let hasMore = false;
  let phase: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
  let reason = '';
  let detailOpen = false;
  let builtKey = '';

  function rowEl(run: MigrateRunSummary): HTMLElement {
    const row = node('button', 'sp-row mg-hist-row');
    row.type = 'button';
    row.setAttribute('role', 'listitem');
    row.dataset.mgHist = run.id;
    const { imported, already, needsAction, failed } = run.counts;
    const total = imported + already + needsAction + failed;
    const name = node('span', 'cv-name', run.kind === 'mcp' ? t('migrate.hist.mcp')
      : run.kind === 'rules' ? t('migrate.hist.rules', { n: fmt(total) })
      : run.kind === 'memory' ? t('migrate.hist.memory', { n: fmt(total) })
      : t('migrate.hist.folders', { n: fmt(run.folders) }));
    // A work run brings over chats and new projects, so each is counted by name. Older hosts send one total.
    const projects = run.counts.importedProjects;
    const brought = run.kind === 'work' && projects !== undefined
      ? [['migrate.hist.part.chats', imported - projects], ['migrate.hist.part.projects', projects]] as const
      : [['migrate.hist.part.imported', imported]] as const;
    const parts = ([...brought, ['migrate.hist.part.already', already], ['migrate.hist.part.need', needsAction], ['migrate.hist.part.fail', failed]] as const)
      .filter(([, n]) => n > 0).map(([key, n]) => t(key, { n: fmt(n) }));
    const desc = node('span', 'cv-desc', [formatRelativeTime(run.startedAt), ...parts].join(' · '));
    const label = stateLabel(run);
    if (label) desc.append(' · ', node('span', `mg-tag${run.state === 'running' ? ' is-need' : ''}`, label));
    const text = node('div', 'sp-label');
    text.append(name, desc);
    const go = node('span', 'mg-go');
    go.setAttribute('aria-hidden', 'true');
    go.innerHTML = icon('caret-right', 12);
    if (run.counts.undoable > 0) row.dataset.mgHistUndoable = '1';
    row.append(text, go);
    return row;
  }

  function render(): void {
    detail.el.hidden = !detailOpen;
    listBox.hidden = detailOpen;
    if (detailOpen) return;
    const text = phase === 'loading' && runs.length === 0 ? t('migrate.hist.loading')
      : phase === 'error' ? t('migrate.hist.error', { reason })
      : phase === 'ready' && runs.length === 0 ? t('migrate.hist.empty') : '';
    status.hidden = !text;
    status.classList.toggle('is-fail', phase === 'error');
    if (status.textContent !== text) status.textContent = text;
    more.hidden = !hasMore || phase !== 'ready';
    const label = t('migrate.hist.more');
    if (more.textContent !== label) more.textContent = label;
    const key = `${uiLanguage()}|${runs.map(run => `${run.id}:${run.state}:${run.counts.imported}.${run.counts.importedProjects}.${run.counts.already}.${run.counts.needsAction}.${run.counts.failed}.${run.counts.undone}.${run.counts.undoable}`).join(',')}`;
    if (key !== builtKey) {
      builtKey = key;
      list.replaceChildren(...runs.map(rowEl));
      closeContextMenuIfDetached(MIGRATE_ROW_SELECTOR);
    }
  }

  async function load(): Promise<void> {
    const mine = gen;
    phase = 'loading';
    render();
    try {
      const view = await deps.ask({ kind: 'migrate-history', offset: nextOffset }) as MigrateHistoryView;
      if (mine !== gen) return;
      const known = new Set(runs.map(run => run.id));
      for (const run of view.runs) if (!known.has(run.id)) runs.push(run);
      nextOffset = view.nextOffset;
      hasMore = view.more;
      phase = 'ready';
    } catch (failure) {
      if (mine !== gen) return;
      phase = 'error';
      reason = messageOf(failure);
    }
    render();
  }

  function closeDetail(): void {
    // After undo in results, update only that run's history label and menu.
    const seen = detail.summary();
    if (seen) runs = runs.map(run => (run.id === seen.id ? seen : run));
    detail.clear();
    detailOpen = false;
    render();
  }

  function openRun(runId: string): void {
    if (!runId) return;
    detailOpen = true;
    detail.open(runId);
    render();
  }

  return {
    el,
    show() {
      gen++;
      detail.clear();
      detailOpen = false;
      runs = []; nextOffset = 0; hasMore = false; builtKey = '';
      list.replaceChildren();
      void load();
    },
    hide() { gen++; detail.stop(); phase = 'idle'; },
    openRun,
    openRunUndo(runId) {
      if (!runId) return;
      openRun(runId);
      detail.askUndo();
    },
    handleClick(target) {
      if (detailOpen && detail.handleClick(target)) return true;
      if (target.closest('[data-mg-hist-more]')) { if (phase === 'ready' && hasMore) void load(); return true; }
      const row = target.closest<HTMLElement>('[data-mg-hist]');
      if (row && el.contains(row)) { openRun(row.dataset.mgHist ?? ''); return true; }
      return false;
    },
  };
}
