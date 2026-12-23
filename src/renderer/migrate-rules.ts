// Rule migration panel in the inspection section.
// Avoid a migrate-view.ts import cycle. The caller supplies request functions and generation via ctx.
// Use textContent (node) throughout and select messages solely by code. Create no timers or subscriptions.
// Checkbox clicks update only relevant buttons and field text without rebuilding the panel.
import type { CommonRulesResult } from '../shared/rules-types.js';
import type {
  MigrateRequest, MigrateRulesApplyResult, MigrateRulesPreviewView, MigrateRulesScanView, RuleApplyCode, RuleApplyOutcome, RuleCandidate, RuleCondition, RuleNoteCode, RuleToolId, RuleWriteAction,
} from '../shared/requests/migrate.js';
import { MIGRATE_RUN_LIMITS } from '../shared/requests/migrate.js';
import { ENGINE_LABELS } from '../shared/contracts.js';
import { t } from '../shared/i18n/migrate.js';
import { wireLocal } from '../shared/i18n/wire.js';
import type { CodeViewApi, MergeHandle } from './code-view/api.js';
import { toast } from './modals.js';
import { messageOf, node } from './util.js';

export interface RulesCtx {
  rowId: string;
  ask(request: MigrateRequest): Promise<unknown>;
  scanId(): string;
  epoch(): number;
  /** True if the initial generation expired or the panel closed. Discard stale results. */
  stale(mine: number): boolean;
  /** At least one write succeeded. Refresh the inspection section. */
  onApplied(): void;
  onClose(): void;
}

/** Maximum candidates per migration request. */
const APPLY_MAX = MIGRATE_RUN_LIMITS.rulesKeys;

const TOOL_NAMES: Record<RuleToolId, string> = {
  cursor: 'Cursor', windsurf: 'Windsurf', devin: 'Devin', gemini: 'Gemini CLI', copilot: 'GitHub Copilot', aider: 'Aider', cline: 'Cline', roo: 'Roo Code',
};
export const ruleToolName = (tool: RuleToolId): string => TOOL_NAMES[tool];

/** Select write mode text solely by code. */
export function ruleActionText(action: RuleWriteAction | undefined, lines?: number): string {
  switch (action) {
    case 'create': return t('migrate.rules.act.create');
    case 'append': return lines === undefined ? t('migrate.rules.act.appendPlain') : t('migrate.rules.act.append', { n: String(lines) });
    case 'link-create': return t('migrate.rules.act.linkCreate');
    case 'link-append': return t('migrate.rules.act.linkAppend');
    case 'replace-link': return t('migrate.rules.act.replaceLink');
    case 'strip': return t('migrate.rules.act.strip');
    default: return '';
  }
}

const CODES: ReadonlySet<string> = new Set<RuleApplyCode>([
  'too-large', 'not-utf8', 'unreadable', 'sensitive', 'target-broken', 'target-outside', 'target-other-tool', 'target-unwritable', 'target-too-large', 'marker', 'common-too-large', 'off',
  'rule-stale', 'common-not-applied', 'write-failed', 'conflict',
]);

/** Rejection or failure message, or null for unknown codes. */
export function ruleCodeText(code: string | undefined): string | null {
  if (!code || !CODES.has(code)) return null;
  return t(`migrate.rules.code.${code as RuleApplyCode}`);
}

const NOTE_KEY = {
  'hidden-chars': 'migrate.rules.note.hiddenChars',
  'at-reference': 'migrate.rules.note.atReference',
  'codex-limit': 'migrate.rules.note.codexLimit',
  'condition-lost': 'migrate.rules.note.conditionLost',
  'same-body': 'migrate.rules.note.sameBody',
  'source-kept': 'migrate.rules.note.sourceKept',
  'overlap': 'migrate.rules.note.overlap',
  'already-reads': 'migrate.rules.note.alreadyReads',
  'link-unknown': 'migrate.rules.note.linkUnknown',
} as const satisfies Record<RuleNoteCode, string>;

const COND_KEY = {
  glob: 'migrate.rules.cond.glob',
  model: 'migrate.rules.cond.model',
  manual: 'migrate.rules.cond.manual',
  mode: 'migrate.rules.cond.mode',
  off: 'migrate.rules.cond.off',
  unknown: 'migrate.rules.cond.unknown',
} as const satisfies Record<RuleCondition, string>;

const APPLIED_KEY = {
  created: 'migrate.rules.applied.created',
  inserted: 'migrate.rules.applied.inserted',
  updated: 'migrate.rules.applied.updated',
  removed: 'migrate.rules.applied.removed',
  same: 'migrate.rules.applied.same',
  drift: 'migrate.rules.applied.drift',
  skipped: 'migrate.rules.applied.skipped',
  none: 'migrate.rules.applied.none',
} as const satisfies Record<CommonRulesResult['action'], string>;

/** Result row for one shared rule file, also used in history result cards. */
export function appliedLine(result: CommonRulesResult): string {
  const base = t('migrate.rules.applied.line', { engine: ENGINE_LABELS[result.engine] ?? result.engine, path: result.path, what: t(APPLIED_KEY[result.action]) });
  const why = result.action === 'drift' || result.action === 'skipped' ? wireLocal(result.noteI18n, result.note ?? '') : '';
  return why ? `${base} ${why}` : base;
}

type Engine = 'claude' | 'codex';
type Phase = 'scanning' | 'gone' | 'error' | 'pick' | 'result';
type SectionId = 'bridge' | 'tool' | 'cond' | 'user';

/** Group solely by kind and condition codes. */
function sectionOf(candidate: RuleCandidate): SectionId {
  if (candidate.kind === 'link' || candidate.kind === 'copy' || candidate.kind === 'move') return 'bridge';
  if (candidate.condition !== 'always' && (candidate.kind === 'tool' || candidate.kind === 'user-copy')) return 'cond';
  if (candidate.kind === 'tool') return 'tool';
  return 'user';
}

const isUser = (candidate: RuleCandidate): boolean => candidate.kind === 'user-move' || candidate.kind === 'user-copy';

function titleOf(candidate: RuleCandidate): string {
  return candidate.tool ? `${ruleToolName(candidate.tool)} · ${candidate.display}` : candidate.display;
}

function actionButton(label: string, primary = false): HTMLButtonElement {
  const el = node('button', `btn sv2-btn is-small ${primary ? 'is-primary' : 'is-soft'}`, label);
  el.type = 'button';
  return el;
}

function sub(text: string, className = ''): HTMLElement {
  return node('span', `sp-ap-sub${className ? ` ${className}` : ''}`, text);
}

// Diff component loads the same editor bundle as changes.ts once.
let codeView: Promise<CodeViewApi> | null = null;
function loadCodeView(): Promise<CodeViewApi> {
  const have = (window as unknown as { LairCodeView?: CodeViewApi }).LairCodeView;
  if (have) return Promise.resolve(have);
  codeView ??= new Promise<CodeViewApi>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './code-view.js';
    script.onload = () => {
      const api = (window as unknown as { LairCodeView?: CodeViewApi }).LairCodeView;
      if (api) resolve(api); else reject(new Error(t('migrate.rules.diffError', { reason: '' })));
    };
    script.onerror = () => reject(new Error(t('migrate.rules.diffError', { reason: '' })));
    document.head.append(script);
  }).catch(reason => { codeView = null; throw reason; });
  return codeView;
}

const baseName = (path: string): string => path.split(/[\\/]+/).filter(Boolean).pop() ?? path;

// Destroy open diff views during panel cleanup.
const disposers = new WeakMap<HTMLElement, () => void>();
/** On panel removal release diff editors and discard late responses. Passing an MCP panel has no effect. */
export function closeRulesMove(box: HTMLElement | null | undefined): void {
  if (!box) return;
  const dispose = disposers.get(box);
  if (dispose) { disposers.delete(box); dispose(); }
}

interface Preview { key: string; slot: HTMLElement; button: HTMLButtonElement; handles: MergeHandle[] }

/** Return a panel for insertion after the row. Start scanning immediately on creation. */
export function openRulesMove(ctx: RulesCtx): HTMLElement {
  const box = node('div', 'mg-rule-box mg-mcp-box');
  const mine = ctx.epoch();
  const picked = new Set<string>();
  /** User-enabled engines for shared rules. Add the source engine separately. */
  const extraEngines = new Set<Engine>();
  let phase: Phase = 'scanning';
  let scan: MigrateRulesScanView | null = null;
  let results: RuleApplyOutcome[] = [];
  let applied: CommonRulesResult[] = [];
  let message = '';
  let failed = false;
  let busy = false;
  let closed = false;
  let preview: Preview | null = null;
  let previewSeq = 0;

  // References to rendered fields. Checkbox clicks update only their text and state.
  const checks = new Map<string, HTMLInputElement>();
  const engineChecks = new Map<Engine, HTMLInputElement>();
  let lockables: HTMLButtonElement[] = [];
  let runButton: HTMLButtonElement | null = null;

  const stale = (): boolean => closed || ctx.stale(mine);

  function note(text: string, fail = false): HTMLElement {
    return node('p', `mg-line${fail ? ' is-fail' : ''}`, text);
  }

  // Selection state
  const candidates = (): RuleCandidate[] => scan?.candidates ?? [];
  const pickedUsers = (): RuleCandidate[] => candidates().filter(candidate => picked.has(candidate.key) && isUser(candidate));
  /** Keep the source engine enabled for selected user-move entries. */
  const forcedEngines = (): Set<Engine> => {
    const set = new Set<Engine>();
    for (const candidate of pickedUsers()) if (candidate.kind === 'user-move' && candidate.sourceEngine) set.add(candidate.sourceEngine);
    return set;
  };
  const effectiveEngines = (): Engine[] => {
    const forced = forcedEngines();
    return (scan?.common?.engines ?? []).filter(engine => forced.has(engine) || extraEngines.has(engine));
  };

  /** Sync only text and state for buttons, checkboxes and the list of files written for the first time. */
  function syncChoice(): void {
    for (const input of checks.values()) input.disabled = busy;
    if (runButton) {
      runButton.textContent = busy ? t('migrate.rules.running') : picked.size ? t('migrate.rules.runN', { n: String(picked.size) }) : t('migrate.rules.run');
      runButton.disabled = busy || picked.size === 0;
    }
    const forced = forcedEngines();
    const effective = effectiveEngines();
    for (const [engine, input] of engineChecks) {
      input.checked = effective.includes(engine);
      input.disabled = busy || forced.has(engine);
      if (forced.has(engine)) input.title = t('migrate.rules.engineForced'); else input.removeAttribute('title');
    }
  }

  function toggle(candidate: RuleCandidate, on: boolean): void {
    if (busy) return;
    if (on) {
      // Allow one selection per group like radio buttons.
      if (candidate.group) {
        for (const other of candidates()) {
          if (other !== candidate && other.group === candidate.group && picked.delete(other.key)) {
            const input = checks.get(other.key);
            if (input) input.checked = false;
          }
        }
      }
      picked.add(candidate.key);
    } else picked.delete(candidate.key);
    syncChoice();
  }

  // Diff view
  function closePreview(): void {
    const open = preview;
    if (!open) return;
    preview = null;
    previewSeq++;
    for (const handle of open.handles) handle.destroy();
    open.slot.replaceChildren();
    open.button.textContent = t('migrate.rules.diff');
    open.button.setAttribute('aria-expanded', 'false');
  }

  async function togglePreview(candidate: RuleCandidate, button: HTMLButtonElement, slot: HTMLElement): Promise<void> {
    if (busy) return;
    if (preview?.key === candidate.key) { closePreview(); return; }
    closePreview();
    const open: Preview = { key: candidate.key, slot, button, handles: [] };
    preview = open;
    const token = ++previewSeq;
    button.textContent = t('migrate.rules.diffClose');
    button.setAttribute('aria-expanded', 'true');
    slot.replaceChildren(note(t('migrate.rules.diffLoading')));
    const id = ctx.scanId();
    if (!id) { slot.replaceChildren(note(t('migrate.status.gone'))); return; }
    const live = (): boolean => preview === open && token === previewSeq && !stale();
    try {
      const [view, api] = await Promise.all([
        ctx.ask({ kind: 'migrate-rules-preview', id, rowId: ctx.rowId, key: candidate.key }) as Promise<MigrateRulesPreviewView>,
        loadCodeView(),
      ]);
      if (!live()) return;
      if (view.gone) { slot.replaceChildren(note(t('migrate.status.gone'))); return; }
      if (view.stale) { slot.replaceChildren(note(t('migrate.rules.diffStale'), true)); return; }
      slot.replaceChildren();
      const dark = document.documentElement.dataset.theme !== 'light';
      const mount = (title: string, name: string, before: string, after: string): void => {
        slot.append(node('div', 'mg-sub', title));
        const host = node('div', 'changes-review-editor');
        slot.append(host);
        open.handles.push(api.merge({
          parent: host, name, original: before, current: after, mode: 'view', autoHeight: true, dark,
          blocked: () => null, onBlocked: () => undefined, onAccept: () => undefined, onReject: () => undefined, onDirty: () => undefined, onSave: () => undefined,
        }));
      };
      for (const write of view.writes) {
        const lines = candidate.writes.find(item => item.path === write.path)?.addedLines;
        mount(`${write.display} · ${ruleActionText(write.action, lines)}`, baseName(write.display), write.before, write.after);
      }
      if (view.common) mount(t('migrate.rules.diffCommon'), 'rules.md', view.common.before, view.common.after);
    } catch (reason) {
      if (!live()) return;
      slot.replaceChildren(note(t('migrate.rules.diffError', { reason: messageOf(reason) }), true));
    }
  }

  // Candidate rows
  function candidateEl(candidate: RuleCandidate): HTMLElement {
    const wrap = node('div', 'mg-rule-cand');
    const ready = candidate.verdict === 'ready';
    const conditional = candidate.condition !== 'always';
    const line = node(ready ? 'label' : 'div', 'mcp-import-row');
    const meta = node('span', 'sp-ap-meta');
    const title = node('span', 'sp-ap-title', titleOf(candidate));
    title.append(' ', node('span', 'sp-ap-badge', t('migrate.rules.lines', { n: String(candidate.lines) })));
    meta.append(title);

    if (ready) {
      const check = node('input');
      check.type = 'checkbox';
      check.checked = picked.has(candidate.key);
      check.disabled = busy;
      check.setAttribute('aria-label', conditional ? `${t('migrate.rules.condCheck')}: ${titleOf(candidate)}` : titleOf(candidate));
      check.addEventListener('change', () => toggle(candidate, check.checked));
      checks.set(candidate.key, check);
      line.append(check);
      for (const write of candidate.writes) meta.append(sub(t('migrate.rules.write', { file: write.display, what: ruleActionText(write.action, write.addedLines) })));
      if (candidate.common) meta.append(sub(t('migrate.rules.writeCommon', { n: String(candidate.common.addedLines) })));
      if (candidate.condition !== 'always') {
        const label = t(COND_KEY[candidate.condition]);
        meta.append(sub(candidate.conditionDetail ? `${label} (${candidate.conditionDetail})` : label));
        meta.append(sub(t('migrate.rules.condCheck')));
      }
      // Explain retained originals and lost conditions once in the section header.
      for (const item of candidate.notes) {
        if (item.code === 'source-kept' || item.code === 'condition-lost') continue;
        meta.append(sub(t(NOTE_KEY[item.code], { n: String(item.count ?? 0) }), item.code === 'hidden-chars' ? 'lair-setup-error' : ''));
      }
    } else if (candidate.verdict === 'already') {
      meta.append(sub(t('migrate.rules.already')));
    } else {
      // For rejections show only the reason without a checkbox. Avoid error coloring for off.
      const why = ruleCodeText(candidate.refused);
      if (why) meta.append(sub(why, candidate.refused === 'off' ? '' : 'lair-setup-error'));
    }
    line.append(meta);
    wrap.append(line);

    if (ready) {
      const tools = node('div', 'mg-mcp-actions');
      const slot = node('div', 'mg-rule-diff');
      const diff = actionButton(t('migrate.rules.diff'));
      diff.setAttribute('aria-expanded', 'false');
      diff.addEventListener('click', () => void togglePreview(candidate, diff, slot));
      lockables.push(diff);
      tools.append(diff);
      wrap.append(tools, slot);
    }
    return wrap;
  }

  function engineBox(): HTMLElement {
    const wrap = node('div', 'mg-rule-engines');
    wrap.append(node('b', 'mg-qname', t('migrate.rules.engines')));
    for (const engine of scan?.common?.engines ?? []) {
      const label = node('label', 'mcp-import-row');
      const input = node('input');
      input.type = 'checkbox';
      input.addEventListener('change', () => {
        if (busy || forcedEngines().has(engine)) { syncChoice(); return; }
        if (input.checked) extraEngines.add(engine); else extraEngines.delete(engine);
        syncChoice();
      });
      engineChecks.set(engine, input);
      label.append(input, node('span', 'sp-ap-title', ENGINE_LABELS[engine]));
      wrap.append(label);
    }
    return wrap;
  }

  function section(id: SectionId, list: RuleCandidate[]): HTMLElement {
    const el = node('div', 'mg-rule-section');
    el.append(node('b', 'mg-qname', t(`migrate.rules.section.${id}`)));
    if (id === 'cond') el.append(note(t('migrate.rules.section.condNote')));
    if (id === 'tool' || id === 'cond') el.append(note(t('migrate.rules.note.sourceKept')));
    for (const candidate of list) el.append(candidateEl(candidate));
    if (id === 'user' && list.some(candidate => candidate.verdict === 'ready')) el.append(engineBox());
    return el;
  }

  // Rendering
  function outcomeText(outcome: RuleApplyOutcome): string {
    if (outcome.result === 'written') return t('migrate.rules.result.written');
    if (outcome.result === 'already') return t('migrate.rules.result.already');
    const why = ruleCodeText(outcome.code);
    if (why) return why;
    return outcome.result === 'needs_action' ? t('migrate.rules.result.needs') : t('migrate.rules.result.failed');
  }

  function nameOf(key: string): string {
    const found = candidates().find(candidate => candidate.key === key);
    if (found) return titleOf(found);
    // Keys contain kind, relative path and stamp separated by colons. Hide the stamp.
    const parts = key.split(':');
    return parts.length > 2 ? parts.slice(1, -1).join(':') : key;
  }

  function draw(): void {
    closePreview();
    checks.clear(); engineChecks.clear(); lockables = []; runButton = null;
    const parts: HTMLElement[] = [];
    const actions = node('div', 'mg-mcp-actions');
    if (message) parts.push(note(message, failed));

    if (phase === 'scanning') parts.push(note(t('migrate.rules.scanning')));
    else if (phase === 'gone') parts.push(note(t('migrate.status.gone')));
    else if (phase === 'error') {
      const again = actionButton(t('migrate.rules.reread'));
      again.disabled = busy;
      again.addEventListener('click', () => void rescan());
      actions.append(again);
    } else if (phase === 'pick' && scan) {
      const view = scan;
      for (const problem of view.problems) parts.push(note(t('migrate.rules.problem', { tool: ruleToolName(problem.tool), path: problem.display }), true));
      if (view.more) parts.push(note(t('migrate.rules.more')));
      if (!view.candidates.length) parts.push(note(t('migrate.rules.none')));
      else {
        parts.push(note(t('migrate.rules.note')));
        for (const id of ['bridge', 'tool', 'cond', 'user'] as const) {
          const list = view.candidates.filter(candidate => sectionOf(candidate) === id);
          if (list.length) parts.push(section(id, list));
        }
        // Allow engine selection even with only conditional user-copy entries.
        if (!engineChecks.size && view.candidates.some(candidate => isUser(candidate) && candidate.verdict === 'ready')) parts.push(engineBox());
        const run = actionButton(t('migrate.rules.run'), true);
        run.addEventListener('click', () => void runApply());
        runButton = run;
        actions.append(run);
      }
      const again = actionButton(t('migrate.rules.reread'));
      again.addEventListener('click', () => void rescan());
      lockables.push(again);
      actions.append(again);
    } else if (phase === 'result') {
      for (const outcome of results) {
        const row = node('div', 'mg-qrow is-block');
        const text = node('div', 'mg-qt');
        text.append(node('b', 'mg-qname', nameOf(outcome.key)), node('div', 'mg-sub', outcomeText(outcome)));
        if (outcome.writes?.length) text.append(node('div', 'mg-sub', t('migrate.rules.result.wrote', { files: outcome.writes.join(', ') })));
        row.append(text);
        if (outcome.conditionLost) row.append(node('span', 'mg-tag', t('migrate.rules.tagConditionLost')));
        parts.push(row);
      }
      for (const item of applied) {
        const row = node('div', 'mg-qrow');
        row.append(node('span', 'mg-qt', appliedLine(item)));
        parts.push(row);
      }
      if (results.some(outcome => outcome.result === 'written') || applied.length) parts.push(note(t('migrate.rules.undoNote')));
      if (results.some(outcome => outcome.code === 'rule-stale' || outcome.code === 'conflict')) {
        const again = actionButton(t('migrate.rules.reread'));
        again.addEventListener('click', () => void rescan());
        actions.append(again);
      }
    }

    const close = actionButton(t('migrate.rules.close'));
    // Allow closing during reads and discard stale results. Disable closing during migration.
    close.disabled = busy && phase !== 'scanning';
    close.addEventListener('click', () => ctx.onClose());
    actions.append(close);
    box.replaceChildren(...parts, actions);
    if (phase === 'pick') syncChoice();
  }

  async function scanNow(): Promise<void> {
    phase = 'scanning'; message = ''; failed = false; busy = true;
    draw();
    const id = ctx.scanId();
    if (!id) { busy = false; phase = 'gone'; draw(); return; }
    try {
      const view = await ctx.ask({ kind: 'migrate-rules-scan', id, rowId: ctx.rowId }) as MigrateRulesScanView;
      if (stale()) return;
      busy = false;
      if (view.gone) phase = 'gone';
      else {
        scan = view; phase = 'pick';
        extraEngines.clear();
        for (const engine of view.common?.engines ?? []) if (engine === 'claude' || engine === 'codex') extraEngines.add(engine);
      }
    } catch (reason) {
      if (stale()) return;
      busy = false;
      phase = 'error'; failed = true;
      message = t('migrate.rules.scanFail', { reason: messageOf(reason) });
    }
    draw();
  }

  async function rescan(): Promise<void> {
    if (busy) return;
    picked.clear(); results = []; applied = []; scan = null;
    await scanNow();
  }

  async function runApply(): Promise<void> {
    if (busy || phase !== 'pick') return;
    if (!picked.size) { toast(t('migrate.rules.pickFirst'), 3000); return; }
    if (picked.size > APPLY_MAX) { toast(t('migrate.rules.tooMany', { n: String(APPLY_MAX) }), 4000); return; }
    const users = pickedUsers().length > 0;
    const engines = effectiveEngines();
    if (users && !engines.length) { toast(t('migrate.rules.engineFirst'), 4000); return; }
    const id = ctx.scanId();
    if (!id) { phase = 'gone'; draw(); return; }
    busy = true; message = ''; failed = false;
    // Preserve pressed state and lock only buttons and checkboxes.
    syncChoice();
    for (const button of lockables) button.disabled = true;
    try {
      const out = await ctx.ask({ kind: 'migrate-rules-apply', id, rowId: ctx.rowId, keys: [...picked], ...(users ? { commonEngines: engines } : {}) }) as MigrateRulesApplyResult;
      if (stale()) return;
      busy = false;
      if ('refused' in out && out.refused !== 'none') {
        // Keep selections and allow another click.
        if (out.refused === 'scan-gone') phase = 'gone';
        else { message = t('migrate.rules.refused.busy'); failed = true; }
        draw();
        return;
      }
      results = 'results' in out ? out.results : [];
      applied = 'applied' in out && out.applied ? out.applied : [];
      if ('refused' in out) { message = t('migrate.rules.refused.none'); failed = true; }
      phase = 'result';
      draw();
      if (results.some(outcome => outcome.result === 'written') || applied.length) ctx.onApplied();
    } catch (reason) {
      if (stale()) return;
      busy = false;
      message = t('migrate.rules.applyFail', { reason: messageOf(reason) }); failed = true;
      draw();
    }
  }

  disposers.set(box, () => { closed = true; closePreview(); });
  void scanNow();
  return box;
}
