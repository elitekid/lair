// Shared memory candidate list for file imports, pasted app memories and app exports.
// Accept candidates, scopes, limits and a save callback without knowing the source. Avoid importing migrate-view.ts to prevent cycles.
// Insert all text via textContent (node). Create no images, links, timers or subscriptions. Select messages solely by state, group, notes and code.
// Checkboxes, scope selections and edits update only the changed row and footer. Footer calculations scan selected items only.
import { memoryChars, sensitiveReason } from '../shared/common-memory.js';
import { singleLineMemory } from '../logic/memory-line.js';
import { ENGINE_LABELS } from '../shared/contracts.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t } from '../shared/i18n/migrate.js';
import type {
  MemoryApplyCode, MemoryApplyOutcome, MemoryCandidateNote, MemoryScopeUsage, MigrateMemoryApplyItem, MigrateMemoryApplyResult, MigrateMemoryCandidate,
} from '../shared/requests/migrate.js';
import { MIGRATE_RUN_LIMITS } from '../shared/requests/migrate.js';
import { messageOf, node } from './util.js';

/** Candidates rendered per batch */
const LIST_MAX = MIGRATE_RUN_LIMITS.memoryCandidates;
/** Items uploaded per request */
const APPLY_MAX = MIGRATE_RUN_LIMITS.memoryItems;
/** Collapsed text length in characters */
const PREVIEW_CHARS = 240;

const fmt = (n: number): string => n.toLocaleString(uiLocale());

// Names and messages shared with the results view and common memory dialog
const TOOL_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', qwen: 'Qwen Code', gemini: 'Gemini CLI', grok: 'Grok', windsurf: 'Windsurf' };
const APP_NAMES: Record<string, string> = { chatgpt: 'ChatGPT', claude: 'Claude', gemini: 'Gemini', copilot: 'Copilot', perplexity: 'Perplexity' };

export const memoryToolName = (tool: string): string => TOOL_NAMES[tool] ?? tool;
export const memoryAppName = (app: string): string => (app === 'other' ? t('migrate.mem.app.other') : APP_NAMES[app] ?? app);

/** Source line with tool or app name, display path and section name */
export function originText(origin: { tool?: string; app?: string; display?: string; section?: string }): string {
  const who = origin.tool ? memoryToolName(origin.tool) : origin.app ? memoryAppName(origin.app) : '';
  return [who, origin.display ?? '', origin.section ?? ''].filter(Boolean).join(' · ');
}

const CODES: ReadonlySet<string> = new Set<MemoryApplyCode>(['memory-stale', 'sensitive', 'limit', 'too-long', 'empty', 'project-unregistered', 'write-failed']);

/** Save rejection or failure message, or null for unknown codes */
export function memoryCodeText(code: string | undefined): string | null {
  if (!code || !CODES.has(code)) return null;
  return t(`migrate.mem.code.${code as MemoryApplyCode}`);
}

const NOTE_KEY = {
  'sensitive': 'migrate.mem.note.sensitive',
  'hidden-chars': 'migrate.mem.note.hiddenChars',
  'has-link': 'migrate.mem.note.hasLink',
} as const satisfies Record<MemoryCandidateNote, string>;

const snippet = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
};

function actionButton(label: string, primary = false): HTMLButtonElement {
  const el = node('button', `btn sv2-btn is-small ${primary ? 'is-primary' : 'is-soft'}`, label);
  el.type = 'button';
  return el;
}

function sub(text: string, className = ''): HTMLElement {
  return node('span', `sp-ap-sub${className ? ` ${className}` : ''}`, text);
}

export interface MemoryListInput {
  candidates: MigrateMemoryCandidate[];
  scopes: MemoryScopeUsage[];
  limits: { item: number; scope: number };
  /** Initial project ID for candidates with scopeHint 'project', only if present in scopes */
  projectId?: string;
  /** Save selected items. The caller specifies the source. */
  apply(items: MigrateMemoryApplyItem[]): Promise<MigrateMemoryApplyResult>;
  /** At least one item was uploaded */
  onApplied(): void;
  /** Save rejected because the scan no longer exists (scan-gone) */
  onGone?(): void;
  /** True when closed or stale results should be discarded */
  stale(): boolean;
  /** Called when the selected candidate keys change */
  onKeys?(keys: readonly string[]): void;
}

export interface MemoryList { el: HTMLElement; dispose(): void }

interface ScopeOption { key: string; scope: 'global' | 'project'; projectId?: string; name: string; used: number }

interface Row {
  c: MigrateMemoryCandidate;
  el: HTMLElement;
  check: HTMLInputElement | null;
  select: HTMLSelectElement;
  text: HTMLElement;
  more: HTMLButtonElement | null;
  edit: HTMLButtonElement | null;
  editBox: HTMLElement;
  area: HTMLTextAreaElement;
  counter: HTMLElement;
  warn: HTMLElement;
  stateLine: HTMLElement;
  editedTag: HTMLElement;
  /** Potentially sensitive information chip. Toggle only this chip when reassessing edited text. */
  sensChip: HTMLElement;
  scopeKey: string;
  expanded: boolean;
  editing: boolean;
  draft: string;
}

/** Build and return the candidate list. The caller mounts el. */
export function createMemoryList(input: MemoryListInput): MemoryList {
  // mg-mcp-box keeps .mcp-import-row spacing and typography consistent outside the inspection panel on the app memory tab.
  const root = node('div', 'mg-mem-list mg-mcp-box');
  const itemMax = input.limits.item;
  const scopeMax = input.limits.scope;
  let busy = false;
  let closed = false;
  /** Last save rejection shown to the user. Clear when selection changes. */
  let failure = '';

  // Scope
  const options: ScopeOption[] = [];
  for (const item of input.scopes) {
    if (item.scope === 'global') options.push({ key: 'global', scope: 'global', name: t('migrate.mem.scope.global'), used: item.used });
    else if (item.projectId) options.push({ key: `p:${item.projectId}`, scope: 'project', projectId: item.projectId, name: item.name ? t('migrate.mem.scope.project', { name: item.name }) : t('migrate.mem.scope.projectPlain'), used: item.used });
  }
  if (!options.some(option => option.key === 'global')) options.unshift({ key: 'global', scope: 'global', name: t('migrate.mem.scope.global'), used: 0 });
  const optionOf = new Map(options.map(option => [option.key, option] as const));

  const rows: Row[] = [];
  const rowByKey = new Map<string, Row>();
  const picked = new Set<string>();

  // Row evaluation
  /** Text this row would upload, using edited text while editing */
  function effective(row: Row): { chars: number; edited: boolean; ok: boolean; why: 'empty' | 'over' | '' } {
    if (!row.editing) return { chars: row.c.chars, edited: false, ok: row.c.state === 'ready', why: '' };
    const norm = singleLineMemory(row.draft);
    const chars = norm ? memoryChars(norm) : 0;
    const why = chars === 0 ? 'empty' : chars > itemMax ? 'over' : '';
    return { chars, edited: row.draft !== row.c.text, ok: why === '', why };
  }

  /** Could the upload contain sensitive information? Check edited text if present, otherwise use the candidate flag. */
  function sensitiveNow(row: Row): boolean {
    if (!row.editing || row.draft === row.c.text) return row.c.notes.includes('sensitive');
    return sensitiveReason(singleLineMemory(row.draft) ?? '') !== undefined;
  }

  /** Update only this row's controls and deselect it if no longer selectable. */
  function syncRow(row: Row): void {
    const eff = effective(row);
    row.sensChip.hidden = !sensitiveNow(row);
    if (row.check) {
      if (!eff.ok && picked.delete(row.c.key)) row.check.checked = false;
      row.check.disabled = busy || !eff.ok;
    }
    row.text.hidden = row.editing;
    if (row.more) row.more.hidden = row.editing;
    row.editBox.hidden = !row.editing;
    row.editedTag.hidden = !(row.editing && eff.edited);
    if (row.edit) row.edit.textContent = row.editing ? t('migrate.mem.editReset') : t('migrate.mem.edit');
    if (row.editing) {
      row.counter.textContent = t('migrate.mem.counter', { used: fmt(eff.chars), max: fmt(itemMax) });
      row.counter.classList.toggle('is-over', eff.why === 'over');
      row.warn.textContent = eff.why === 'empty' ? t('migrate.mem.editEmpty') : eff.why === 'over' ? t('migrate.mem.editOver', { max: fmt(itemMax) }) : '';
      row.warn.hidden = !row.warn.textContent;
    }
    const line = row.c.state === 'already' ? t('migrate.mem.already') : !row.editing && row.c.state === 'too-long' ? t('migrate.mem.tooLong', { max: fmt(itemMax) }) : '';
    row.stateLine.textContent = line;
    row.stateLine.hidden = !line;
  }

  function showText(row: Row): void {
    const full = row.c.text;
    row.text.textContent = row.expanded ? full : snippet(full, PREVIEW_CHARS);
    if (row.more) row.more.textContent = row.expanded ? t('migrate.mem.less') : t('migrate.mem.more');
  }

  // Footer
  const bar = node('div', 'mg-mem-bar');
  const barCount = node('span', 'mg-mem-count');
  barCount.setAttribute('aria-live', 'polite');
  const barUsage = node('div', 'mg-mem-usage');
  const barWhy = node('p', 'mg-line is-fail mg-mem-why');
  barWhy.setAttribute('role', 'status');
  const runButton = actionButton(t('migrate.mem.run'), true);
  const barAlways = node('p', 'mg-line mg-mem-always', t('migrate.mem.bar.always'));
  const barTop = node('div', 'mg-mem-bar-top');
  barTop.append(barCount, runButton);
  bar.append(barTop, barUsage, barWhy, barAlways);

  /** Update the footer by scanning only selected items */
  function updateBar(): void {
    const sums = new Map<string, number>();
    for (const key of picked) {
      const row = rowByKey.get(key);
      if (!row) continue;
      sums.set(row.scopeKey, (sums.get(row.scopeKey) ?? 0) + effective(row).chars);
    }
    const lines: HTMLElement[] = [];
    const over: string[] = [];
    for (const option of options) {
      const add = sums.get(option.key) ?? 0;
      if (add === 0 && option.key !== 'global') continue;
      const exceeded = option.used + add > scopeMax;
      if (exceeded) over.push(option.name);
      lines.push(node('div', `mg-mem-usage-line${exceeded ? ' is-over' : ''}`, t('migrate.mem.bar.scope', { name: option.name, used: fmt(option.used), add: fmt(add), max: fmt(scopeMax) })));
    }
    barUsage.replaceChildren(...lines);
    barCount.textContent = t('migrate.mem.bar.count', { n: fmt(picked.size) });
    let why = '';
    if (over.length) why = t('migrate.mem.bar.over', { name: over.join(', '), max: fmt(scopeMax) });
    else if (picked.size > APPLY_MAX) why = t('migrate.mem.bar.tooMany', { n: fmt(APPLY_MAX) });
    barWhy.textContent = failure || why;
    barWhy.hidden = !barWhy.textContent;
    runButton.textContent = busy ? t('migrate.mem.running') : picked.size ? t('migrate.mem.runN', { n: fmt(picked.size) }) : t('migrate.mem.run');
    runButton.disabled = busy || picked.size === 0 || over.length > 0 || picked.size > APPLY_MAX;
  }

  function changed(): void {
    failure = '';
    updateBar();
    input.onKeys?.([...picked]);
  }

  // Row construction
  function buildRow(c: MigrateMemoryCandidate): Row {
    const wrap = node('div', 'mg-rule-cand mg-mem-cand');
    wrap.dataset.mgMemKey = c.key;
    const line = node('div', 'mcp-import-row');
    const meta = node('span', 'sp-ap-meta');
    const text = node('span', 'sp-ap-title mg-mem-text');
    const row = {} as Row;
    const long = c.text.length > PREVIEW_CHARS && c.chars > PREVIEW_CHARS;
    let more: HTMLButtonElement | null = null;
    if (long) {
      more = node('button', 'mg-mem-more');
      more.type = 'button';
      more.setAttribute('aria-expanded', 'false');
      more.addEventListener('click', () => {
        row.expanded = !row.expanded;
        more?.setAttribute('aria-expanded', String(row.expanded));
        showText(row);
      });
    }
    const noteLine = node('span', 'mg-mem-chips');
    for (const note of c.notes) if (note !== 'sensitive') noteLine.append(node('span', 'mg-tag', t(NOTE_KEY[note])));
    // Keep one sensitivity chip per row and toggle visibility as edits change sensitivity.
    const sensChip = node('span', 'mg-tag is-need', t(NOTE_KEY.sensitive));
    sensChip.hidden = !c.notes.includes('sensitive');
    noteLine.append(sensChip);
    const editedTag = node('span', 'mg-tag is-ok', t('migrate.mem.edited'));
    editedTag.hidden = true;
    noteLine.append(editedTag);
    const source = sub(originText(c.origin), 'mg-mem-source');
    const stateLine = sub('', 'mg-mem-state');
    const usedLine = c.usedBy?.length ? sub(t('migrate.mem.usedBy', { engines: c.usedBy.map(engine => ENGINE_LABELS[engine] ?? engine).join(', ') })) : null;
    const unsureLine = c.usedUnknown?.length ? sub(t('migrate.mem.usedUnknown', { engines: c.usedUnknown.map(engine => ENGINE_LABELS[engine] ?? engine).join(', ') })) : null;

    // Replace row text with an input for editing.
    const editBox = node('div', 'mg-mem-editbox');
    const area = node('textarea', 'lair-rule-editor mg-mem-area');
    area.rows = 3;
    area.setAttribute('aria-label', t('migrate.mem.editAria'));
    const counter = node('span', 'mg-mem-counter');
    const warn = node('span', 'mg-mem-warn');
    warn.setAttribute('role', 'status');
    warn.hidden = true;
    editBox.append(area, node('div', 'mg-mem-editbar'));
    editBox.lastElementChild?.append(counter, warn);
    editBox.hidden = true;
    meta.append(text);
    if (more) meta.append(more);
    meta.append(source, noteLine, stateLine);
    if (usedLine) meta.append(usedLine);
    if (unsureLine) meta.append(unsureLine);
    meta.append(editBox);

    let check: HTMLInputElement | null = null;
    if (c.state !== 'already') {
      check = node('input');
      check.type = 'checkbox';
      check.checked = false;
      check.disabled = c.state !== 'ready';
      check.setAttribute('aria-label', t('migrate.mem.pickAria', { text: snippet(c.text, 40) }));
      line.append(check);
    }
    line.append(meta);
    wrap.append(line);

    // Scope selection
    const select = node('select', 'mg-mem-scope');
    select.setAttribute('aria-label', t('migrate.mem.scopeAria'));
    for (const option of options) {
      const el = node('option', '', option.name);
      el.value = option.key;
      select.append(el);
    }
    const hinted = c.scopeHint === 'project' && input.projectId ? `p:${input.projectId}` : 'global';
    const scopeKey = optionOf.has(hinted) ? hinted : 'global';
    select.value = scopeKey;
    const actions = node('div', 'mg-mcp-actions mg-mem-actions');
    actions.append(select);
    let edit: HTMLButtonElement | null = null;
    if (c.state !== 'already') {
      edit = actionButton(t('migrate.mem.edit'));
      actions.append(edit);
    }
    wrap.append(actions);

    Object.assign(row, { c, el: wrap, check, select, text, more, edit, editBox, area, counter, warn, stateLine, editedTag, sensChip, scopeKey, expanded: false, editing: false, draft: '' } satisfies Row);

    const pickBox = check;
    if (pickBox) {
      pickBox.addEventListener('change', () => {
        if (busy) return;
        if (pickBox.checked && effective(row).ok) picked.add(c.key); else { picked.delete(c.key); pickBox.checked = false; }
        changed();
      });
    }
    select.addEventListener('change', () => {
      row.scopeKey = select.value;
      if (picked.has(c.key)) changed();
    });
    if (edit) {
      edit.addEventListener('click', () => {
        if (busy) return;
        const start = !row.editing;
        row.editing = start;
        row.draft = start ? c.text : '';
        if (start) area.value = c.text;
        // Restoring the original text restores its assessment. Deselect text longer than 500 characters.
        syncRow(row);
        changed();
        if (start) area.focus({ preventScroll: true });
      });
    }
    area.addEventListener('input', () => {
      row.draft = area.value;
      const had = picked.has(c.key);
      syncRow(row);
      if (had || picked.has(c.key)) changed();
    });

    showText(row);
    syncRow(row);
    return row;
  }

  // Groups
  const candidates = input.candidates.slice(0, LIST_MAX);
  for (const c of candidates) {
    const row = buildRow(c);
    rows.push(row);
    rowByKey.set(c.key, row);
  }

  function section(group: MigrateMemoryCandidate['group']): HTMLElement | null {
    const list = rows.filter(row => row.c.group === group);
    if (!list.length) return null;
    const name = group === 'candidate' ? t('migrate.mem.group.candidate') : group === 'in-use' ? t('migrate.mem.group.inUse') : t('migrate.mem.group.noise');
    const head = t('migrate.mem.group.count', { name, n: fmt(list.length) });
    if (group === 'candidate') {
      const box = node('div', 'mg-rule-section mg-mem-group');
      box.dataset.mgMemGroup = group;
      box.append(node('b', 'mg-qname', head), ...list.map(row => row.el));
      return box;
    }
    // Hide rows in collapsed groups until opened.
    const box = node('details', 'mg-rule-section mg-mem-group is-fold');
    box.dataset.mgMemGroup = group;
    const summary = node('summary', 'mg-mem-summary', head);
    const note = node('p', 'mg-line', group === 'in-use' ? t('migrate.mem.group.inUseNote') : t('migrate.mem.group.noiseNote'));
    box.append(summary, note, ...list.map(row => row.el));
    return box;
  }

  const sections = (['candidate', 'in-use', 'noise'] as const).map(section).filter((el): el is HTMLElement => el !== null);
  root.append(...sections, bar);

  // Results
  function outcomeText(outcome: MemoryApplyOutcome): string {
    if (outcome.result === 'written') return t('migrate.mem.result.written');
    if (outcome.result === 'already') return t('migrate.mem.result.already');
    const why = memoryCodeText(outcome.code);
    if (why) return why;
    return outcome.result === 'needs_action' ? t('migrate.mem.result.needs') : t('migrate.mem.result.failed');
  }

  function showResult(results: MemoryApplyOutcome[], snapshot: Map<string, { title: string; scope: string }>, none: boolean): void {
    const parts: HTMLElement[] = [];
    const wrote = results.some(outcome => outcome.result === 'written');
    if (none || !wrote) parts.push(node('p', 'mg-line is-fail', t('migrate.mem.refused.none')));
    for (const outcome of results) {
      const snap = snapshot.get(outcome.key);
      const rowEl = node('div', 'mg-qrow is-block mg-mem-result');
      rowEl.dataset.mgMemResult = outcome.result;
      const body = node('div', 'mg-qt');
      body.append(node('b', 'mg-qname', snap?.title ?? ''), node('div', 'mg-sub', outcomeText(outcome)));
      if (snap?.scope) body.append(node('div', 'mg-sub', snap.scope));
      rowEl.append(body);
      parts.push(rowEl);
    }
    if (wrote) parts.push(node('p', 'mg-line', t('migrate.mem.undoNote')));
    root.replaceChildren(...parts);
  }

  function setBusy(on: boolean): void {
    busy = on;
    for (const row of rows) {
      if (row.check) row.check.disabled = on || !effective(row).ok;
      row.select.disabled = on;
      row.area.disabled = on;
      if (row.edit) row.edit.disabled = on;
    }
    updateBar();
  }

  async function run(): Promise<void> {
    if (busy || closed || picked.size === 0 || picked.size > APPLY_MAX) return;
    const items: MigrateMemoryApplyItem[] = [];
    const snapshot = new Map<string, { title: string; scope: string }>();
    for (const key of picked) {
      const row = rowByKey.get(key);
      if (!row) continue;
      const option = optionOf.get(row.scopeKey) ?? options[0]!;
      const eff = effective(row);
      items.push({
        key,
        scope: option.scope,
        ...(option.scope === 'project' && option.projectId ? { projectId: option.projectId } : {}),
        ...(eff.edited ? { text: row.draft } : {}),
        // The user selected a row after seeing its warning chip. For edits, the warning reflects the edited text.
        ...(sensitiveNow(row) ? { confirmSensitive: true as const } : {}),
      });
      snapshot.set(key, { title: snippet(eff.edited ? (singleLineMemory(row.draft) ?? '') : row.c.text, 80), scope: option.name });
    }
    failure = '';
    setBusy(true);
    try {
      const out = await input.apply(items);
      if (closed || input.stale()) {
        // Notify the inspection pane to reload after any writes, even if completion came after the panel closed.
        if ('results' in out && out.results.some(outcome => outcome.result === 'written')) input.onApplied();
        return;
      }
      if ('refused' in out && out.refused !== 'none') {
        busy = false;
        if (out.refused === 'scan-gone') { input.onGone?.(); return; }
        failure = t('migrate.mem.refused.busy');
        setBusy(false);
        return;
      }
      const results = 'results' in out ? out.results : [];
      busy = false;
      showResult(results, snapshot, 'refused' in out);
      if (results.some(outcome => outcome.result === 'written')) input.onApplied();
    } catch (reason) {
      if (closed || input.stale()) return;
      failure = t('migrate.mem.applyFail', { reason: messageOf(reason) });
      setBusy(false);
    }
  }

  runButton.addEventListener('click', () => void run());
  updateBar();
  return { el: root, dispose() { closed = true; } };
}
