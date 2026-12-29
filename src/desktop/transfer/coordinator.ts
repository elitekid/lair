import { stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { hostname } from 'node:os';
import type { TransferRequest, TransferFlowStart, TransferFlowStartResult, TransferFlowApply, TransferFlowApplyResult, TransferFlowUndoResult, TransferFlowRetarget, TransferExportResult, TransferFolderScan, TransferPreview, TransferProgress, TransferApplyResult, TransferPeer, TransferAppAction, TransferSkillCandidate } from '../../shared/requests/transfer';
import { transferFileSource, transferFolder, transferPackageId } from '../../host/transfer-files';
import { AI_RESULT_BYTES, bytesOf, fillLists, matchesQuery } from '../../backend/requests/ai-result';
import type { ThemeFlowRequest } from '../theme/transfer';
import type { GuestConnection } from '../remote-guest';
import type { AiComputerRoute } from '../targets/ai-computer-route';
import type { ComputerEntry } from '../../shared/window-bridge';
import type { NoteSummary } from '../../shared/requests/note-model';
import type { BoardSummary } from '../../shared/board-types';
import type { PaneSetResult } from '../../shared/requests/pane-sets';
import { THEME_PACKAGE } from '../../shared/theme-catalog';
import type { Snapshot } from '../../shared/contracts';

interface Dependencies {
  dataDirectory(): string;
  computers(): ComputerEntry[];
  connection(hostId: string): Pick<GuestConnection, 'state' | 'uploadTransfer' | 'fetchFile' | 'receiveTo'> | null;
  withConnection<T>(hostId: string, use: (closed: AbortSignal) => Promise<T>): Promise<T>;
  route: Pick<AiComputerRoute, 'resolve' | 'call'>;
  local(request: TransferRequest): Promise<unknown>;
  theme?(owner: string, request: ThemeFlowRequest): Promise<unknown>;
}

interface Flow {
  id: string;
  owner: string;
  target: { hostId: string; name: string };
  direction: 'send' | 'import';
  kind: TransferFlowStart['kind'];
  /** Absolute destination on the receiver for folders only. Defaults to the receiver's work root plus folder name. */
  dest?: string;
  packageId?: string;
  preview?: TransferPreview;
  /** Increment on each new preview so AI folder application can verify the revision shown on the confirmation card. */
  rev: number;
  phase: 'starting' | 'preview' | 'applying' | 'applied' | 'undoing' | 'undone';
  themeUnconfirmed?: boolean;
  themeResult?: TransferApplyResult;
  undoId?: string;
  cancelled: boolean;
  timer: ReturnType<typeof setTimeout>;
  pending?: Promise<unknown>;
  /** Abort sending or receiving on cancellation. */
  abort: AbortController;
  /** Throttle progress using the last send time, pending value and delivery timer. */
  progressAt: number;
  progressQueued?: TransferProgress;
  progressTimer?: ReturnType<typeof setTimeout>;
}

/** Minimum progress interval per flow in ms. Coalesce faster updates into the latest value. */
const PROGRESS_MS = 200;
const failed = (error: 'peer-offline' | 'peer-outdated' | 'denied' | 'not-found' | 'failed' = 'failed') => ({ ok: false as const, error });
/** UTF-8 byte limit per inline AI header list (exclusions, required values or destination candidates). Above it, report counts and fetch separately via transfer-preview part. */
const AI_INLINE_LIST_BYTES = 300;
/** Omit long text fields above this single-item page limit, allowing for backend fields within the 4 KiB action result. */
const AI_SINGLE_ITEM_BYTES = 3800;
/** Generous page item cap to avoid measuring entire large lists. */
const AI_PAGE_MAX_ITEMS = 1000;
/** Retention time in ms for remote MCP, registered project and skill candidates during pagination. */
const CANDIDATE_TTL_MS = 60_000;
/** Type checking catches missing copy kinds when the contract expands. */
const KIND_TABLE: Record<TransferFlowStart['kind'], true> = { notes: true, boards: true, sessions: true, 'pane-sets': true, folder: true, skills: true, mcp: true, themes: true };
const KINDS = Object.keys(KIND_TABLE) as TransferFlowStart['kind'][];
/** Limit root and defaultPath in AI destination headers because repeated long paths alone can exceed the result limit. */
const AI_FOLDER_HEAD_BYTES = 1200;
type Candidate = { id: string; title: string } & Record<string, unknown>;
type PreviewPart = NonNullable<Extract<TransferAppAction, { kind: 'transfer-preview' }>['part']>;
const safeOffset = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0);
/**
 * Starting at from, include as many items as the complete build result allows within AI_RESULT_BYTES. Advance at least one and set next if more remain.
 * Use slim to omit long fields above AI_SINGLE_ITEM_BYTES. Truncation could leave a secret prefix unmasked.
 */
function fitPage<T>(list: readonly T[], from: number, build: (shown: unknown[], next: number | undefined) => Record<string, unknown>, slim?: (item: T) => unknown): Record<string, unknown> {
  const left = Math.min(list.length - from, AI_PAGE_MAX_ITEMS);
  const next = (count: number) => from + count < list.length ? from + count : undefined;
  const make = (count: number) => build(list.slice(from, from + count), next(count));
  if (left <= 0) return make(0);
  // Measure the header once with maximum nextOffset digits and serialize each item once.
  const { kept } = fillLists(build([], list.length), [list.slice(from, from + left)]);
  const count = Math.max(1, kept[0].length);
  const page = make(count);
  return count === 1 && slim && bytesOf(page) > AI_SINGLE_ITEM_BYTES ? build([slim(list[from])], next(1)) : page;
}

const slimItem = ({ title: _title, copyTitle: _copyTitle, existing: _existing, theme: _theme, ...item }: TransferPreview['items'][number]) => ({ ...item, omitted: true });

function itemForAi(item: TransferPreview['items'][number]): TransferPreview['items'][number] {
  return item.theme ? { ...item, theme: { ...item.theme, thumbnail: null } } : item;
}

const previewLists = (preview: TransferPreview): Record<PreviewPart, readonly unknown[]> => ({ items: preview.items.map(itemForAi), excluded: preview.excluded ?? [], needsValue: preview.needsValue ?? [],
  projects: preview.projectTargets?.options ?? [], boards: preview.boardTargets?.options ?? [] });

/** Stop checking inline list size at the limit to avoid serializing an entire large list. */
function fitsInline(list: readonly unknown[]): boolean {
  let used = 2;
  for (const item of list) {
    used += bytesOf(item) + 1;
    if (used > AI_INLINE_LIST_BYTES + 1) return false;
  }
  return true;
}

/** Omit path because it duplicates target in the AI result. Drop other destination paths if oversized. */
function slimFolderTarget({ path, root, defaultPath, ...state }: NonNullable<TransferPreview['folderTarget']>): Record<string, unknown> {
  const paths = { root, ...(defaultPath === path ? {} : { defaultPath }) };
  return bytesOf(paths) <= AI_FOLDER_HEAD_BYTES ? { ...state, ...paths } : state;
}

/** Preview header without items. Include small auxiliary lists only when inline, otherwise record counts in lists. */
function previewHead(preview: TransferPreview, inline: boolean): { head: Record<string, unknown>; lists: Partial<Record<PreviewPart, number>> } {
  const { items: _items, excluded, needsValue, projectTargets, boardTargets, folderTarget, themeNames: _themeNames, ...rest } =
    preview as TransferPreview & { themeNames?: readonly string[] };
  const lists: Partial<Record<PreviewPart, number>> = {};
  const keep = (part: PreviewPart, list: readonly unknown[] | undefined): boolean => {
    if (!list) return false;
    if (inline && fitsInline(list)) return true;
    if (list.length) lists[part] = list.length;
    return false;
  };
  const head: Record<string, unknown> = { ...rest, ...(folderTarget ? { folderTarget: slimFolderTarget(folderTarget) } : {}) };
  if (keep('excluded', excluded)) head.excluded = excluded;
  if (keep('needsValue', needsValue)) head.needsValue = needsValue;
  if (projectTargets) { const { options, ...other } = projectTargets; head.projectTargets = keep('projects', options) ? projectTargets : other; }
  if (boardTargets) { const { options, ...other } = boardTargets; head.boardTargets = keep('boards', options) ? boardTargets : other; }
  return { head, lists };
}

/** Pass the normalized destination and preview revision unchanged to transfer-folder. */
const folderPin = (flow: Flow | undefined): { target?: string; previewRevision?: number } =>
  flow?.kind === 'folder' && flow.preview?.folderTarget ? { target: flow.preview.folderTarget.path, previewRevision: flow.rev } : {};

/**
 * Fit preview items within the complete AI action result limit. Include nextOffset and the continuation action name when more remain.
 * Only AI uses this format. Preserve UI results for lair:transfer-start and retarget.
 */
function previewForAi(result: Extract<TransferFlowStartResult, { ok: true }>, flow: Flow | undefined): Record<string, unknown> {
  const items = result.preview.items.map(itemForAi);
  const { head, lists } = previewHead(result.preview, true);
  const side = Object.keys(lists).length > 0;
  return fitPage(items, 0, (shown, next) => ({ ok: true, flowId: result.flowId, packageId: result.preview.packageId, fromName: result.fromName, toName: result.toName,
    ...folderPin(flow), preview: { ...head, items: shown }, itemCount: items.length, ...(side ? { lists } : {}), ...(next !== undefined ? { nextOffset: next } : {}),
    ...(side || next !== undefined ? { continueWith: 'request.transfer-preview' } : {}) }), slimItem);
}

/** UI and AI share the package lifecycle. Bind each flow to its originating page or AI conversation. */
export function createTransferCoordinator(deps: Dependencies) {
  const flows = new Map<string, Flow>();
  const progressListeners = new Set<(owner: string, progress: TransferProgress) => void>();
  /** Cache candidates by owner, computer and kind until the last page, CANDIDATE_TTL_MS expiry or owner shutdown. */
  const candidateCache = new Map<string, { owner: string; connection: unknown; query: string; list: Candidate[]; truncated: boolean; timer: ReturnType<typeof setTimeout> }>();
  let disposed = false;

  function dropCandidates(key: string): void {
    clearTimeout(candidateCache.get(key)?.timer);
    candidateCache.delete(key);
  }

  function peer(target: Flow['target'], kind?: Flow['kind']) {
    const connection = deps.connection(target.hostId);
    if (!connection || connection.state.phase !== 'connected') throw Object.assign(new Error('peer-offline'), { transferError: 'peer-offline' });
    const features = connection.state.hostFeatures ?? [];
    const needed = kind === 'sessions' ? 'transfer-sessions' : kind === 'pane-sets' ? 'transfer-pane-sets' : kind === 'folder' ? 'transfer-folder' : kind === 'skills' ? 'transfer-skills' : kind === 'mcp' ? 'transfer-mcp' : kind === 'themes' ? 'transfer-themes' : undefined;
    if (!features.includes('transfer') || (needed && !features.includes(needed))) throw Object.assign(new Error('peer-outdated'), { transferError: 'peer-outdated' });
    if (connection.state.permission !== 'full') throw Object.assign(new Error('remote-denied'), { transferError: 'denied' });
    return connection;
  }

  const errorResult = (error: unknown) => {
    const value = error as { transferError?: string; code?: string; appActionCode?: string; i18n?: { key?: string }; scan?: TransferFolderScan } | null;
    if (value?.transferError === 'peer-offline' || value?.appActionCode === 'computer-disconnected' || value?.appActionCode === 'computer-not-found') return failed('peer-offline');
    if (value?.transferError === 'peer-outdated') return failed('peer-outdated');
    // Preserve the reason for read-only peer connections, matching settings comparison's 'denied'.
    if (value?.transferError === 'denied') return failed('denied');
    if (value?.code === 'too-large') return { ok: false as const, error: 'too-large' as const, ...(value.scan ? { scan: value.scan } : {}) };
    // Remote refusals arrive with code 'rejected' and the original message key from ai-computer-route.
    if (value?.code === 'transfer-undo-blocked' || value?.i18n?.key === 'transfer.undoBlocked') return { ok: false as const, error: 'undo-blocked' as const };
    return failed();
  };

  /** Emit progress at most once per PROGRESS_MS per flow. The timer delivers the last value. */
  function progress(flow: Flow, phase: TransferProgress['phase'], done: number, total: number): void {
    if (flow.cancelled) return;
    const value: TransferProgress = { flowId: flow.id, phase, done, total };
    const wait = PROGRESS_MS - (Date.now() - flow.progressAt);
    const send = (next: TransferProgress) => { flow.progressAt = Date.now(); flow.progressQueued = undefined; for (const listener of progressListeners) listener(flow.owner, next); };
    if (wait <= 0 && !flow.progressTimer) { send(value); return; }
    flow.progressQueued = value;
    flow.progressTimer ??= setTimeout(() => {
      flow.progressTimer = undefined;
      const next = flow.progressQueued;
      if (next && !flow.cancelled) send(next);
    }, Math.max(1, wait));
    flow.progressTimer.unref();
  }

  async function themeRequest(flow: Flow, source: boolean, value: ThemeFlowRequest): Promise<unknown> {
    const remote = source ? flow.direction === 'import' : flow.direction === 'send';
    if (!remote) {
      if (!deps.theme) throw new Error('invalid-args');
      return deps.theme(flow.owner, value);
    }
    peer(flow.target, 'themes');
    const long = value.kind === 'export' || value.kind === 'inspect' || value.kind === 'apply' || value.kind === 'status';
    return deps.route.call(flow.target, 'remote:theme-transfer', [value], value.kind !== 'status', { long });
  }

  async function request(flow: Flow, source: boolean, value: TransferRequest): Promise<unknown> {
    if (flow.kind === 'themes') {
      const packageId = flow.packageId!;
      switch (value.kind) {
        case 'transfer-export':
          if (value.selection.kind !== 'themes') throw new Error('invalid-args');
          return themeRequest(flow, source, { kind: 'export', packageId, ids: value.selection.ids });
        case 'transfer-inspect':
          return themeRequest(flow, source, { kind: 'inspect', packageId });
        case 'transfer-apply':
          return themeRequest(flow, source, { kind: 'apply', packageId, choices: value.choices, confirmed: true });
        case 'transfer-discard':
          return themeRequest(flow, source, { kind: 'discard', packageId, side: value.side });
        default:
          throw new Error('invalid-args');
      }
    }
    const remote = source ? flow.direction === 'import' : flow.direction === 'send';
    if (!remote) return deps.local(value);
    peer(flow.target, flow.kind);
    return deps.route.call(flow.target, 'lair:request', [value], true);
  }

  async function discard(flow: Flow): Promise<void> {
    if (!flow.packageId) return;
    await Promise.allSettled([
      request(flow, true, { kind: 'transfer-discard', packageId: flow.packageId, side: 'out' }),
      request(flow, false, { kind: 'transfer-discard', packageId: flow.packageId, side: 'in' }),
    ]);
  }

  async function cancel(owner: string, flowId: string): Promise<void> {
    const flow = flows.get(flowId);
    if (!flow || flow.owner !== owner) return;
    flow.cancelled = true;
    clearTimeout(flow.timer);
    clearTimeout(flow.progressTimer);
    flow.progressTimer = undefined;
    flow.abort.abort();
    flows.delete(flowId);
    // Request cancellation of ongoing package creation (only folders take long). Ignore unsupported requests on older peers without waiting.
    if (flow.phase === 'starting' && !flow.packageId && flow.kind === 'folder') void request(flow, true, { kind: 'transfer-export-cancel', exportId: flow.id }).catch(() => undefined);
    // Never repeat a dispatched apply or delete its package mid-operation. Abort stops transfers promptly.
    // Export IDs arrive only when the backend finishes. Cleanup discards both packages as soon as pending settles after cancellation.
    // Avoid blocking cancellation on creation or transfer. Wait for apply to finish before cleanup.
    const cleanup = (async () => { await flow.pending?.catch(() => undefined); await discard(flow); })();
    if (flow.phase === 'starting' && !disposed) void cleanup; else await cleanup;
  }

  const localName = () => hostname().replace(/\.local$/, '');
  const started = (flow: Flow, preview: TransferPreview): TransferFlowStartResult => ({ ok: true, flowId: flow.id, preview,
    fromName: flow.direction === 'send' ? localName() : flow.target.name, toName: flow.direction === 'send' ? flow.target.name : localName() });

  async function start(owner: string, input: TransferFlowStart, defaultComputer?: string): Promise<TransferFlowStartResult> {
    let flow: Flow | undefined;
    try {
      if (disposed || !input || !['send', 'import'].includes(input.direction) || !KINDS.includes(input.kind)
        || input.selection?.kind !== input.kind || (input.target !== undefined && typeof input.target !== 'string')) return failed();
      const resolved = deps.route.resolve(input.computer || (input.direction === 'import' ? defaultComputer : undefined));
      if (resolved.local) return failed('peer-offline');
      const target = { hostId: resolved.hostId, name: resolved.name };
      const folder = input.kind === 'folder';
      const connection = peer(target, input.kind);
      const id = randomUUID();
      const timer = setTimeout(() => { void cancel(owner, id); }, input.kind === 'themes' ? THEME_PACKAGE.stagingMs : 24 * 60 * 60_000);
      timer.unref();
      flow = { id, owner, target, kind: input.kind, direction: input.direction, rev: 0, phase: 'starting', cancelled: false, timer, abort: new AbortController(), progressAt: 0,
        ...(folder && input.target ? { dest: input.target } : {}) };
      flows.set(id, flow);
      const current = flow;
      const work = async (closed: AbortSignal): Promise<TransferFlowStartResult> => {
        const signal = AbortSignal.any([current.abort.signal, closed]);
        signal.throwIfAborted();
        // Always send the first notification with the flow ID so closing the preview before the start response can still cancel it.
        progress(current, 'packing', 0, 0);
        if (input.selection.kind === 'themes') {
          current.packageId = id;
          await themeRequest(current, false, { kind: 'reserve', packageId: id, ids: input.selection.ids });
          if (current.cancelled) return failed();
          signal.throwIfAborted();
        }
        const made = await request(current, true, { kind: 'transfer-export', selection: input.selection.kind === 'folder' ? { ...input.selection, exportId: id } : input.selection }) as TransferExportResult & { scan?: TransferFolderScan };
        // On overflow, return scan as a value without a package because remote lair:request loses error structure.
        if (made.scan) throw Object.assign(new Error('too-large'), { code: 'too-large', scan: made.scan });
        if (current.kind === 'themes' && made.packageId !== id) throw new Error('invalid-args');
        current.packageId = transferPackageId(made.packageId);
        // Creation was canceled. Skip upload and let cancel discard the package as soon as pending settles.
        if (current.cancelled) return failed();
        const onProgress = folder ? (done: number, total: number) => progress(current, 'moving', done, total) : undefined;
        if (input.direction === 'send') {
          const theme = current.kind === 'themes';
          const source = theme
            ? await themeRequest(current, true, { kind: 'location', packageId: current.packageId }).then(async value => {
              const path = value as string;
              return { path, size: (await stat(path)).size };
            })
            : await transferFileSource(deps.dataDirectory(), current.packageId);
          if (source.size !== made.bytes) throw new Error('invalid-args');
          await connection.uploadTransfer(source.path, current.packageId, source.size, signal, onProgress, theme || undefined);
        } else {
          const theme = current.kind === 'themes';
          const path = theme
            ? await themeRequest(current, false, { kind: 'location', packageId: current.packageId }) as string
            : join(await transferFolder(deps.dataDirectory(), 'in'), current.packageId);
          await connection.receiveTo((range, ifRange) => connection.fetchFile({ transferPackage: current.packageId }, range, ifRange, signal),
            path, { mode: 'create' }, signal, onProgress, theme ? { bytes: made.bytes, max: THEME_PACKAGE.inputBytes } : undefined);
        }
        if (current.cancelled) return failed();
        signal.throwIfAborted();
        const preview = await request(current, false, { kind: 'transfer-inspect', packageId: current.packageId, ...(current.dest ? { target: current.dest } : {}) }) as TransferPreview;
        if (current.cancelled) return failed();
        signal.throwIfAborted();
        current.preview = preview;
        current.rev++;
        current.phase = 'preview';
        return started(current, preview);
      };
      flow.pending = deps.withConnection(target.hostId, work);
      return await flow.pending as TransferFlowStartResult;
    } catch (error) {
      if (flow) await cancel(owner, flow.id);
      return errorResult(error);
    }
  }

  /** Reevaluate the received package at a new destination without retransmitting. Keep the flow in preview on failure. */
  async function retarget(owner: string, input: TransferFlowRetarget): Promise<TransferFlowStartResult> {
    const flow = flows.get(input?.flowId);
    if (!flow || flow.owner !== owner || flow.kind !== 'folder' || flow.phase !== 'preview' || !flow.packageId || typeof input.target !== 'string' || !input.target) return failed('not-found');
    flow.phase = 'starting';
    const work = async (): Promise<TransferFlowStartResult> => {
      try {
        const preview = await request(flow, false, { kind: 'transfer-inspect', packageId: flow.packageId!, target: input.target }) as TransferPreview;
        if (flow.cancelled) return failed();
        flow.preview = preview;
        flow.rev++;
        flow.dest = input.target;
        return started(flow, preview);
      } catch (error) { return errorResult(error); }
      finally { if (!flow.cancelled) flow.phase = 'preview'; }
    };
    flow.pending = work();
    return flow.pending as Promise<TransferFlowStartResult>;
  }

  /** throwUnconfirmed: the AI needs the error itself to record an unknown outcome, while the UI keeps its failed result. */
  async function apply(owner: string, input: TransferFlowApply, throwUnconfirmed = false): Promise<TransferFlowApplyResult> {
    const flow = flows.get(input?.flowId);
    if (!flow || flow.owner !== owner || !flow.packageId) return failed('not-found');
    if (flow.themeResult) return { ok: true, result: flow.themeResult };
    const checkOnly = flow.kind === 'themes' && 'checkOnly' in input && input.checkOnly === true;
    if (checkOnly && flow.phase === 'applying') return flow.pending as Promise<TransferFlowApplyResult>;
    if (flow.phase !== 'preview') return failed('not-found');
    if (flow.kind === 'themes' && !flow.themeUnconfirmed && !checkOnly) {
      clearTimeout(flow.timer);
      flow.timer = setTimeout(() => { void cancel(owner, flow.id); }, THEME_PACKAGE.stagingMs);
      flow.timer.unref();
    }
    flow.phase = 'applying';
    const work = async (): Promise<TransferFlowApplyResult> => {
      try {
        if (flow.kind === 'folder') progress(flow, 'applying', 0, 0);
        const value: TransferRequest = { kind: 'transfer-apply', packageId: flow.packageId!, choices: input.choices, boardTarget: input.boardTarget, projectTarget: input.projectTarget, ...(flow.dest ? { target: flow.dest } : {}), confirmed: true };
        const status = () => themeRequest(flow, false, { kind: 'status', packageId: flow.packageId! }) as Promise<TransferApplyResult | null>;
        const result = flow.themeUnconfirmed || checkOnly ? await status() : await (request(flow, false, value) as Promise<TransferApplyResult>).catch(error => {
          if (flow.kind !== 'themes' || (error as { appActionCode?: unknown })?.appActionCode !== 'unconfirmed') throw error;
          flow.themeUnconfirmed = true;
          return status();
        });
        if (!result) {
          flow.phase = 'preview';
          return failed();
        }
        if (flow.kind === 'themes') flow.themeResult = result;
        flow.phase = 'applied';
        flow.undoId = result.undoId ?? undefined;
        await request(flow, true, { kind: 'transfer-discard', packageId: flow.packageId!, side: 'out' }).catch(() => undefined);
        return { ok: true, result };
      } catch (error) {
        if (flow.kind === 'themes') flow.phase = 'preview';
        const lost = error as { appActionCode?: unknown; unconfirmed?: unknown } | null;
        // A status check that fails after an unconfirmed theme apply leaves the outcome just as unknown.
        if (throwUnconfirmed && flow.themeUnconfirmed) throw Object.assign(error as Error, { unconfirmed: true });
        if (throwUnconfirmed && (lost?.appActionCode === 'unconfirmed' || lost?.unconfirmed === true)) throw error;
        return errorResult(error);
      }
    };
    flow.pending = work();
    return flow.pending as Promise<TransferFlowApplyResult>;
  }

  async function undo(owner: string, input: { flowId: string; undoId: string }): Promise<TransferFlowUndoResult> {
    const flow = flows.get(input?.flowId);
    if (!flow || flow.owner !== owner || flow.phase !== 'applied' || !flow.undoId || flow.undoId !== input.undoId) return failed('not-found');
    flow.phase = 'undoing';
    const work = async (): Promise<TransferFlowUndoResult> => {
      try {
        const result = await request(flow, false, { kind: 'transfer-undo', undoId: input.undoId }) as { restored: number; restoredSets?: number; restoredSessions?: number };
        flow.phase = 'undone';
        return { ok: true, restored: result.restored, ...(result.restoredSets !== undefined ? { restoredSets: result.restoredSets } : {}),
          ...(result.restoredSessions !== undefined ? { restoredSessions: result.restoredSessions } : {}) };
      } catch (error) {
        // A rejected or failed undo leaves the received state intact for retry.
        flow.phase = 'applied';
        return errorResult(error);
      }
    };
    flow.pending = work();
    return flow.pending as Promise<TransferFlowUndoResult>;
  }

  /**
   * List remote import candidates for AI using the same view as the import UI over the existing connection.
   * Use existing reads locally (notes, boards, screen.pane-set-*, mcp_find, history.list-projects). Return peer-outdated for unsupported kinds.
   */
  async function candidates(owner: string, action: Extract<TransferAppAction, { kind: 'transfer-candidates' }>): Promise<unknown> {
    try {
      const resolved = deps.route.resolve(action.computer);
      if (resolved.local) return failed('peer-offline');
      const kind = action.itemKind;
      if (!['notes', 'boards', 'pane-sets', 'mcp', 'folder', 'skills', 'themes'].includes(kind)) return failed();
      const target = { hostId: resolved.hostId, name: resolved.name };
      // Recheck connectivity, capabilities and permissions even for cached lists.
      const connection = peer(target, kind);
      // Report peer-outdated without querying older peers lacking skill discovery. Reserve ok with total 0 for empty results.
      if (kind === 'skills' && !connection.state.hostFeatures?.includes('transfer-skill-candidates')) return failed('peer-outdated');
      const key = `${owner}\u0000${target.hostId}\u0000${kind}`;
      // Reuse expensive remote UI state (MCP and registered projects) and disk scans (skills) only for continuation offsets. Refresh on the first page.
      // Remote skill lists are filtered by query, so reuse only for matching queries.
      const sent = kind === 'skills' && typeof action.query === 'string' ? action.query.trim() : '';
      const kept = safeOffset(action.offset) > 0 ? candidateCache.get(key) : undefined;
      const held = kept?.connection === connection && kept.query === sent ? kept : undefined;
      let list: Candidate[];
      let truncated = false;
      if (held) {
        ({ list, truncated } = held);
      } else if (kind === 'notes') {
        const notes = await deps.route.call(target, 'lair:notes-list', [], false) as NoteSummary[];
        list = (Array.isArray(notes) ? notes : []).map(note => ({ id: note.id, title: note.title, updatedAt: note.updatedAt }));
      } else if (kind === 'boards') {
        const boards = await deps.route.call(target, 'lair:boards-list', [], false) as BoardSummary[];
        list = (Array.isArray(boards) ? boards : []).map(board => ({ id: board.id, title: board.name, cards: board.cardCount, updatedAt: board.updatedAt }));
      } else if (kind === 'pane-sets') {
        const read = await deps.route.call(target, 'lair:request', [{ kind: 'pane-sets-read' }], false) as Partial<PaneSetResult> | null;
        const sets = read?.sets;
        list = (Array.isArray(sets) ? sets : []).map(set => ({ id: set.id, title: set.name }));
      } else if (kind === 'themes') {
        list = await deps.route.call(target, 'remote:theme-transfer', [{ kind: 'candidates' } satisfies ThemeFlowRequest], true) as Candidate[];
      } else if (kind === 'skills') {
        const skills = await deps.route.call(target, 'lair:request', [{ kind: 'transfer-skill-candidates', ...(sent ? { query: sent } : {}) } satisfies TransferRequest], false) as TransferSkillCandidate[];
        const received = Array.isArray(skills) ? skills : [];
        truncated = received.some(skill => skill.truncated);
        list = received.map(({ truncated: _truncated, ...skill }) => ({ ...skill }));
      } else {
        // MCP servers and registered projects exist only in the remote UI state used by the import screen.
        const shot = await deps.route.call(target, 'lair:request', [{ kind: 'snapshot' }], false) as Partial<Pick<Snapshot, 'mcp' | 'projects'>> | null;
        list = kind === 'mcp'
          ? (shot?.mcp?.servers ?? []).map(server => ({ id: server.id, title: server.label, slug: server.slug, transport: server.transportKind, enabled: server.enabled }))
          : (shot?.projects ?? []).map(project => ({ id: project.id, title: project.name, path: project.path }));
      }
      if (!held && !disposed && (kind === 'mcp' || kind === 'folder' || kind === 'skills')) {
        dropCandidates(key);
        const timer = setTimeout(() => { candidateCache.delete(key); }, CANDIDATE_TTL_MS);
        timer.unref();
        candidateCache.set(key, { owner, connection, query: sent, list, truncated, timer });
      }
      const found = list.filter(item => matchesQuery(action.query, item.title, typeof item.path === 'string' ? item.path : undefined, typeof item.slug === 'string' ? item.slug : undefined));
      const from = Math.min(safeOffset(action.offset), found.length);
      const page = fitPage(found, from, (items, next) => ({ ok: true, computer: target.name, itemKind: kind, items, offset: from, total: found.length, ...(truncated ? { truncated: true } : {}), ...(next !== undefined ? { nextOffset: next } : {}) }));
      // Release the cached list immediately after serving the last page.
      if (page.nextOffset === undefined) dropCandidates(key);
      return page;
    } catch (error) { return errorResult(error); }
  }

  async function ai(owner: string, action: TransferAppAction): Promise<unknown> {
    if (action.kind === 'transfer-undo-copy') {
      const target = deps.route.resolve(action.computer);
      if (target.local) return deps.local({ kind: 'transfer-undo', undoId: action.undoId });
      peer(target);
      return deps.route.call(target, 'lair:request', [{ kind: 'transfer-undo', undoId: action.undoId } satisfies TransferRequest], true);
    }
    if (action.kind === 'transfer-notes-inspect' || action.kind === 'transfer-boards-inspect' || action.kind === 'transfer-sessions-inspect' || action.kind === 'transfer-pane-sets-inspect') {
      const selection = action.kind === 'transfer-notes-inspect' ? { kind: 'notes' as const, ids: action.ids ?? 'all' as const }
        : action.kind === 'transfer-boards-inspect' ? { kind: 'boards' as const, boardId: action.boardId, cardIds: action.cardIds }
        : action.kind === 'transfer-pane-sets-inspect' ? { kind: 'pane-sets' as const, ids: action.ids }
        : { kind: 'sessions' as const, ids: action.ids, withChildren: action.withChildren };
      const result = await start(owner, { kind: selection.kind, direction: action.direction, computer: action.computer, selection });
      return result.ok ? previewForAi(result, flows.get(result.flowId)) : result;
    }
    if (action.kind === 'transfer-folder-inspect') {
      const selection = { kind: 'folder' as const, path: action.path, git: action.git ?? true, ...(action.include ? { include: action.include } : {}) };
      // Forward failures unchanged, including scan for too-large.
      const result = await start(owner, { kind: 'folder', direction: action.direction, computer: action.computer, selection, ...(action.target ? { target: action.target } : {}) });
      return result.ok ? previewForAi(result, flows.get(result.flowId)) : result;
    }
    if (action.kind === 'transfer-skills-inspect' || action.kind === 'transfer-mcp-inspect' || action.kind === 'transfer-themes-inspect') {
      const selection = action.kind === 'transfer-skills-inspect' ? { kind: 'skills' as const, folders: action.folders } : { kind: action.kind === 'transfer-themes-inspect' ? 'themes' as const : 'mcp' as const, ids: action.ids };
      const result = await start(owner, { kind: selection.kind, direction: action.direction, computer: action.computer, selection });
      return result.ok ? previewForAi(result, flows.get(result.flowId)) : result;
    }
    if (action.kind === 'transfer-cancel') {
      // Use the same cancel as lair:transfer-cancel. Preserve applying, applied and undoing flows because users confirm application via a card.
      const target = deps.route.resolve(action.computer);
      const hits = [...flows.values()].filter(flow => flow.owner === owner && !target.local && flow.target.hostId === target.hostId
        && (action.packageId === undefined || flow.packageId === action.packageId) && (flow.phase === 'starting' || flow.phase === 'preview'));
      await Promise.all(hits.map(flow => cancel(owner, flow.id)));
      return { ok: true, cancelled: hits.length };
    }
    if (action.kind === 'transfer-folder-retarget' || action.kind === 'transfer-preview') {
      const target = deps.route.resolve(action.computer);
      const flow = [...flows.values()].find(item => item.owner === owner && !target.local && item.target.hostId === target.hostId && item.packageId === action.packageId);
      if (!flow) return failed('not-found');
      if (action.kind === 'transfer-folder-retarget') {
        // Use the UI's lair:transfer-retarget logic without resending the package.
        const result = await retarget(owner, { flowId: flow.id, target: action.target });
        return result.ok ? previewForAi(result, flow) : result;
      }
      if (!flow.preview) return failed('not-found');
      const part = action.part ?? 'items';
      const lists = previewLists(flow.preview);
      if (!Object.hasOwn(lists, part)) return failed();
      const list = lists[part];
      const from = Math.min(safeOffset(action.offset), list.length);
      // Include the destination and auxiliary lists only on the first page. Return only items on later pages to avoid oversized headers.
      // Keep the selected list as the sole top-level array items so the action runner can trim it and recompute nextOffset if masking exceeds limits.
      const first = from === 0;
      const { head, lists: more } = previewHead(flow.preview, part === 'items' && first);
      const top = first ? { ...folderPin(flow), preview: head, ...(Object.keys(more).length ? { lists: more } : {}) } : {};
      return fitPage(list, from, (items, next) => ({ ok: true, packageId: flow.packageId, kind: flow.kind, direction: flow.direction, part, ...top,
        items, offset: from, total: list.length, ...(next !== undefined ? { nextOffset: next } : {}) }),
        part === 'items' ? item => slimItem(item as TransferPreview['items'][number]) : undefined);
    }
    if (action.kind === 'transfer-candidates') return candidates(owner, action);
    const target = deps.route.resolve(action.computer);
    const kind = action.kind === 'transfer-notes' ? 'notes' : action.kind === 'transfer-folder' ? 'folder' : action.kind === 'transfer-boards' ? 'boards'
      : action.kind === 'transfer-skills' ? 'skills' : action.kind === 'transfer-mcp' ? 'mcp' : action.kind === 'transfer-themes' ? 'themes' : action.kind === 'transfer-pane-sets' ? 'pane-sets' : 'sessions';
    const flow = [...flows.values()].find(item => item.owner === owner && !target.local && item.target.hostId === target.hostId
      && item.direction === action.direction && item.packageId === action.packageId && item.kind === kind);
    if (!flow) return failed('not-found');
    if (action.kind === 'transfer-folder') {
      // If the confirmed destination or preview revision changed, return current values for reconfirmation. Otherwise apply to the exact confirmed destination.
      const pin = folderPin(flow);
      if (flow.phase !== 'preview' || pin.target === undefined) return failed('not-found');
      if (action.target !== pin.target || action.expectedRevision !== pin.previewRevision) return { ok: false, error: 'preview-changed', ...pin };
      flow.dest = pin.target;
    }
    return apply(owner, { flowId: flow.id, choices: action.choices ?? [], boardTarget: action.kind === 'transfer-boards' ? action.boardTarget : undefined,
      projectTarget: action.kind === 'transfer-sessions' || action.kind === 'transfer-pane-sets' ? action.projectTarget : undefined }, true);
  }

  return {
    start, apply, cancel, undo, ai, retarget,
    /** Subscribe to progress and return an unsubscribe function. ipc.ts forwards notifications to windows. */
    onProgress: (listener: (owner: string, progress: TransferProgress) => void): (() => void) => { progressListeners.add(listener); return () => { progressListeners.delete(listener); }; },
    peers: (): TransferPeer[] => deps.computers().filter(item => item.targetId !== 'local').map(item => {
      const state = deps.connection(item.targetId)?.state;
      const online = state?.phase === 'connected';
      const features = online ? state?.hostFeatures ?? [] : [];
      const kinds: TransferPeer['kinds'] = [];
      if (features.includes('transfer')) kinds.push('notes', 'boards');
      if (features.includes('transfer-sessions')) kinds.push('sessions');
      if (features.includes('transfer-pane-sets')) kinds.push('pane-sets');
      if (features.includes('transfer-folder')) kinds.push('folder');
      if (features.includes('transfer-skills')) kinds.push('skills');
      if (features.includes('transfer-mcp')) kinds.push('mcp');
      if (features.includes('transfer-themes')) kinds.push('themes');
      return { computer: item.targetId, name: item.name, online, supported: features.includes('transfer'), kinds };
    }),
    /** Copy kinds available now for the AI computer list. Use the same peer checks as copy, yielding none for read-only connections. */
    usableKinds: (hostId: string): TransferFlowStart['kind'][] => KINDS.filter(kind => { try { peer({ hostId, name: '' }, kind); return true; } catch { return false; } }),
    cancelOwner: async (owner: string): Promise<void> => {
      for (const [key, entry] of candidateCache) if (entry.owner === owner) dropCandidates(key);
      await Promise.all([...flows.values()].filter(flow => flow.owner === owner).map(flow => cancel(owner, flow.id)));
    },
    dispose: async (): Promise<void> => {
      disposed = true;
      progressListeners.clear();
      for (const key of candidateCache.keys()) dropCandidates(key);
      await Promise.all([...flows.values()].map(flow => cancel(flow.owner, flow.id)));
    },
  };
}
