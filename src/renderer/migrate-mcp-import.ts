// MCP import panel in the inspection pane.
// Avoid cyclic imports from migrate-view.ts. The caller supplies requests, generation and navigation via ctx.
// Insert all text via node textContent and choose messages by code only. Create no timers or subscriptions.
import { MCP_SOURCES, type McpImportCandidate, type McpImportOutcome } from '../shared/mcp-types.js';
import type { MigrateMcpImportResult, MigrateMcpScanView, MigrateRequest } from '../shared/requests/migrate.js';
import { t } from '../shared/i18n/migrate.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { candidateRow } from './mcp-import-row.js';
import { toast } from './modals.js';
import { messageOf, node } from './util.js';

export interface McpImportCtx {
  rowId: string;
  /** Clicked row. */
  anchor: HTMLElement;
  /** Source candidate for the clicked row, listed first. */
  first(candidate: McpImportCandidate): boolean;
  ask(request: MigrateRequest): Promise<unknown>;
  scanId(): string;
  epoch(): number;
  /** True if the starting generation is stale or the panel closed. Discard stale results. */
  stale(mine: number): boolean;
  openSkills(): void;
  /** At least one item was imported. */
  onImported(): void;
  onClose(): void;
}

type Phase = 'scanning' | 'gone' | 'error' | 'pick' | 'result';

function actionButton(label: string, primary = false): HTMLButtonElement {
  const el = node('button', `btn sv2-btn is-small ${primary ? 'is-primary' : 'is-soft'}`, label);
  el.type = 'button';
  return el;
}

/** Choose result messages by code only, falling back to the result value when no code exists. */
function outcomeText(outcome: McpImportOutcome): string {
  switch (outcome.code) {
    case 'mcp-already': return t('migrate.mcpImport.result.already');
    case 'mcp-secret-failed': return t('migrate.mcpImport.result.secretFailed');
    case 'mcp-not-found': return t('migrate.mcpImport.result.notFound');
    case 'mcp-limit': return t('migrate.mcpImport.result.limit');
    case 'mcp-overlap': return t('migrate.mcpImport.result.overlap');
    case 'mcp-invalid': return t('migrate.mcpImport.result.invalid');
    case 'mcp-refused': return t('migrate.mcpImport.result.refused');
    default: break;
  }
  if (outcome.result === 'imported') return t('migrate.mcpImport.result.imported');
  if (outcome.result === 'already') return t('migrate.mcpImport.result.already');
  return t('migrate.mcpImport.result.failed');
}

/** Return a new panel for the caller to insert after the row. Start scanning immediately on creation. */
export function openMcpImport(ctx: McpImportCtx): HTMLElement {
  const box = node('div', 'mg-rule-box mg-mcp-box');
  const mine = ctx.epoch();
  const picked = new Set<string>();
  let phase: Phase = 'scanning';
  let scan: MigrateMcpScanView | null = null;
  let results: McpImportOutcome[] = [];
  let message = '';
  let failed = false;
  let busy = false;

  /** Preferred source first, then project sources, then user sources. */
  const ordered = (list: McpImportCandidate[]): McpImportCandidate[] => {
    const rank = (candidate: McpImportCandidate): number => (ctx.first(candidate) ? 0 : MCP_SOURCES[candidate.source.kind].scope === 'project' ? 1 : 2);
    return [...list].sort((a, b) => rank(a) - rank(b));
  };

  function note(text: string, fail = false): HTMLElement {
    return node('p', `mg-line${fail ? ' is-fail' : ''}`, text);
  }

  function draw(): void {
    const parts: HTMLElement[] = [];
    const actions = node('div', 'mg-mcp-actions');
    if (message) parts.push(note(message, failed));

    if (phase === 'scanning') parts.push(note(t('migrate.mcpImport.scanning')));
    else if (phase === 'gone') parts.push(note(t('migrate.status.gone')));
    else if (phase === 'error') {
      const again = actionButton(t('migrate.mcpImport.reread'));
      again.disabled = busy;
      again.addEventListener('click', () => void rescan());
      actions.append(again);
    } else if (phase === 'pick' && scan) {
      const view = scan;
      view.problems.forEach((problem, index) => parts.push(note(wireLocal(view.problemsI18n?.[index], problem), true)));
      if (!view.candidates.length) parts.push(note(t('migrate.mcpImport.none')));
      else {
        parts.push(note(t('migrate.mcpImport.note')));
        for (const candidate of ordered(view.candidates)) {
          parts.push(candidateRow(candidate, {
            checked: picked.has(candidate.key),
            disabled: busy,
            onToggle: checked => { if (checked) picked.add(candidate.key); else picked.delete(candidate.key); },
          }));
        }
        const run = actionButton(busy ? t('migrate.mcpImport.running') : t('migrate.mcpImport.run'), true);
        run.disabled = busy;
        run.addEventListener('click', () => void runImport());
        actions.append(run);
      }
    } else if (phase === 'result') {
      for (const outcome of results) {
        const row = node('div', 'mg-qrow is-block');
        const text = node('div', 'mg-qt');
        const detail = node('div', 'mg-sub', outcomeText(outcome));
        // Recover missing names from cached candidates when source changes prevent finding an item.
        const named = outcome.name || scan?.candidates.find(candidate => candidate.key === outcome.key)?.source.name || '';
        text.append(node('b', 'mg-qname', named), detail);
        // Append validation reasons only where the code message is insufficient.
        const explained = outcome.code === 'mcp-invalid' || outcome.code === 'mcp-overlap' || outcome.code === 'mcp-secret-failed';
        if (explained && outcome.reason) text.append(node('div', 'mg-sub', wireLocal(outcome.reasonI18n, outcome.reason)));
        row.append(text);
        parts.push(row);
      }
      // Show next steps for any saved server, including those whose secret failed to save.
      if (results.some(outcome => outcome.result !== 'failed' || outcome.code === 'mcp-secret-failed')) {
        parts.push(note(t('migrate.mcpImport.undoNote')));
        parts.push(note(t('migrate.mcpImport.skillsDesc')));
        const skills = actionButton(t('migrate.mcpImport.skills'));
        skills.addEventListener('click', () => ctx.openSkills());
        actions.append(skills);
      }
      if (results.some(outcome => outcome.code === 'mcp-not-found')) {
        const again = actionButton(t('migrate.mcpImport.reread'));
        again.disabled = busy;
        again.addEventListener('click', () => void rescan());
        actions.append(again);
      }
    }

    const close = actionButton(t('migrate.mcpImport.close'));
    // Allow closing while reading and discard stale results. Disable closing during import.
    close.disabled = busy && phase !== 'scanning';
    close.addEventListener('click', () => ctx.onClose());
    actions.append(close);
    box.replaceChildren(...parts, actions);
  }

  async function scanNow(): Promise<void> {
    phase = 'scanning'; message = ''; failed = false; busy = true;
    draw();
    const id = ctx.scanId();
    if (!id) { busy = false; phase = 'gone'; draw(); return; }
    try {
      const view = await ctx.ask({ kind: 'migrate-mcp-scan', id, rowId: ctx.rowId }) as MigrateMcpScanView;
      if (ctx.stale(mine)) return;
      busy = false;
      if (view.gone) phase = 'gone';
      else { scan = view; phase = 'pick'; }
    } catch (reason) {
      if (ctx.stale(mine)) return;
      busy = false;
      phase = 'error'; failed = true;
      message = t('migrate.mcpImport.scanFail', { reason: messageOf(reason) });
    }
    draw();
  }

  async function rescan(): Promise<void> {
    if (busy) return;
    picked.clear(); results = []; scan = null;
    await scanNow();
  }

  async function runImport(): Promise<void> {
    if (busy || phase !== 'pick') return;
    if (!picked.size) { toast(t('migrate.mcpImport.pickFirst'), 3000); return; }
    const id = ctx.scanId();
    if (!id) { phase = 'gone'; draw(); return; }
    busy = true; message = ''; failed = false;
    draw();
    try {
      const out = await ctx.ask({ kind: 'migrate-mcp-import', id, rowId: ctx.rowId, keys: [...picked] }) as MigrateMcpImportResult;
      if (ctx.stale(mine)) return;
      busy = false;
      if ('refused' in out && out.refused !== 'none') {
        // Choose rejection text by value. Preserve selection and allow retry.
        if (out.refused === 'scan-gone') phase = 'gone';
        else { message = t('migrate.mcpImport.refused.busy'); failed = true; }
      } else {
        results = 'results' in out ? out.results : [];
        phase = 'result';
        if (results.some(outcome => outcome.result === 'imported' || outcome.code === 'mcp-secret-failed')) ctx.onImported();
      }
    } catch (reason) {
      if (ctx.stale(mine)) return;
      busy = false;
      message = t('migrate.mcpImport.importFail', { reason: messageOf(reason) }); failed = true;
    }
    draw();
  }

  void scanNow();
  return box;
}
