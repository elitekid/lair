// Memory migration panel in the check cell.
// Avoid circular imports with migrate-view.ts. The caller supplies request functions and generation through ctx.
// Insert all text via node textContent and choose messages only by code. Create no timers or subscriptions.
// migrate-memory-list.ts renders candidates and save results. Handle only reads, guidance and refreshes here.
import type { MemoryGuide, MigrateMemoryApplyItem, MigrateMemoryApplyResult, MigrateMemoryScanView, MigrateRequest } from '../shared/requests/migrate.js';
import { t } from '../shared/i18n/migrate.js';
import { createMemoryList, memoryToolName, type MemoryList } from './migrate-memory-list.js';
import { messageOf, node } from './util.js';

export interface MemoryCtx {
  rowId: string;
  ask(request: MigrateRequest): Promise<unknown>;
  scanId(): string;
  epoch(): number;
  /** True if the initial generation is stale or the panel closed. Discard stale results */
  stale(mine: number): boolean;
  /** Unreadable memory file count from checks for the guidance line */
  problems?: number;
  /** At least one upload succeeded, so refresh the check cell */
  onApplied(): void;
  onClose(): void;
}

type Phase = 'scanning' | 'gone' | 'error' | 'pick';

function actionButton(label: string): HTMLButtonElement {
  const el = node('button', 'btn sv2-btn is-small is-soft', label);
  el.type = 'button';
  return el;
}

// ---- Mark open lists closed during cleanup to discard late responses ----
const disposers = new WeakMap<HTMLElement, () => void>();
/** Call on panel removal. Ignore unrelated panel boxes */
export function closeMemoryMove(box: HTMLElement | null | undefined): void {
  if (!box) return;
  const dispose = disposers.get(box);
  if (dispose) { disposers.delete(box); dispose(); }
}

const guideLine = (guide: MemoryGuide): string => t('migrate.mem.guide', { tool: memoryToolName(guide.tool) });

/** Create and return the panel box for insertion after the row by the caller. Start scanning immediately. */
export function openMemoryMove(ctx: MemoryCtx): HTMLElement {
  const box = node('div', 'mg-rule-box mg-mcp-box mg-mem-box');
  const mine = ctx.epoch();
  let phase: Phase = 'scanning';
  let scan: MigrateMemoryScanView | null = null;
  let list: MemoryList | null = null;
  let message = '';
  let busy = false;
  let closed = false;

  const stale = (): boolean => closed || ctx.stale(mine);

  function note(text: string, fail = false): HTMLElement {
    return node('p', `mg-line${fail ? ' is-fail' : ''}`, text);
  }

  async function apply(items: MigrateMemoryApplyItem[]): Promise<MigrateMemoryApplyResult> {
    const id = ctx.scanId();
    if (!id) return { refused: 'scan-gone' };
    return await ctx.ask({ kind: 'migrate-memory-apply', source: { kind: 'row', id, rowId: ctx.rowId }, items }) as MigrateMemoryApplyResult;
  }

  function buildList(view: MigrateMemoryScanView): MemoryList {
    return createMemoryList({
      candidates: view.candidates,
      scopes: view.scopes,
      limits: view.limits,
      ...(view.projectId ? { projectId: view.projectId } : {}),
      apply,
      onApplied: () => ctx.onApplied(),
      onGone: () => { phase = 'gone'; list?.dispose(); list = null; draw(); },
      stale,
    });
  }

  function draw(): void {
    const parts: HTMLElement[] = [];
    const actions = node('div', 'mg-mcp-actions');
    if (message) parts.push(note(message, true));
    if (phase === 'scanning') parts.push(note(t('migrate.mem.scanning')));
    else if (phase === 'gone') parts.push(note(t('migrate.status.gone')));
    else if (phase === 'error') {
      const again = actionButton(t('migrate.mem.reread'));
      again.disabled = busy;
      again.addEventListener('click', () => void rescan());
      actions.append(again);
    } else if (scan) {
      for (const guide of scan.guides) parts.push(note(guideLine(guide)));
      if (ctx.problems) parts.push(note(t('migrate.mem.problems', { n: ctx.problems.toLocaleString() }), true));
      if (scan.truncated) parts.push(note(t('migrate.mem.truncated')));
      if (!scan.candidates.length) parts.push(note(t('migrate.mem.none')));
      else if (list) {
        parts.push(note(t('migrate.mem.note')));
        parts.push(list.el);
      }
      const again = actionButton(t('migrate.mem.reread'));
      again.addEventListener('click', () => void rescan());
      actions.append(again);
    }
    const close = actionButton(t('migrate.mem.close'));
    close.addEventListener('click', () => ctx.onClose());
    actions.append(close);
    box.replaceChildren(...parts, actions);
  }

  async function scanNow(): Promise<void> {
    phase = 'scanning'; message = ''; busy = true;
    list?.dispose(); list = null; scan = null;
    draw();
    const id = ctx.scanId();
    if (!id) { busy = false; phase = 'gone'; draw(); return; }
    try {
      const view = await ctx.ask({ kind: 'migrate-memory-scan', id, rowId: ctx.rowId }) as MigrateMemoryScanView;
      if (stale()) return;
      busy = false;
      if (view.gone) phase = 'gone';
      else {
        scan = view;
        phase = 'pick';
        if (view.candidates.length) list = buildList(view);
      }
    } catch (reason) {
      if (stale()) return;
      busy = false;
      phase = 'error';
      message = t('migrate.mem.scanFail', { reason: messageOf(reason) });
    }
    draw();
  }

  async function rescan(): Promise<void> {
    if (busy) return;
    await scanNow();
  }

  disposers.set(box, () => { closed = true; list?.dispose(); });
  void scanNow();
  return box;
}
