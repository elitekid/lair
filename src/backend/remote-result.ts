// Filter temporary conversations and Codex sandbox repair commands from remote responses.
import { ENGINE_IDS, type AppRequestResult, type EngineId, type EngineInfo, type Session, type Snapshot } from '../shared/contracts';
import type { EngineEnabled } from '../shared/engine-release-data';
import { isPublicEngine } from '../logic/engines';
import type { CommonRulesView } from '../shared/rules-types';

/** Copy engine status without sandbox.commands for other computers. Preserve the original and reuse it when nothing needs removal. */
export function withoutSandboxCommands<T extends { engine?: EngineInfo; engines?: Record<EngineId, EngineInfo> }>(state: T): T {
  const strip = (info: EngineInfo | undefined): EngineInfo | undefined => {
    if (!info?.sandbox || !('commands' in info.sandbox)) return info;
    const { commands: _commands, ...sandbox } = info.sandbox;
    return { ...info, sandbox };
  };
  let next = state;
  if (state.engines && typeof state.engines === 'object' && !Array.isArray(state.engines)) {
    const engines = Object.fromEntries(Object.entries(state.engines).map(([id, info]) => [id, strip(info)])) as Record<EngineId, EngineInfo>;
    next = { ...next, engines };
  }
  if (state.engine && typeof state.engine === 'object') next = { ...next, engine: strip(state.engine) };
  return next;
}

/**
 * Remove sourceSessionId from remote AI instruction results (common-rules) when the source is unavailable remotely. Preserve block text and order.
 * Handle the view's block list and single-block pages (blockIndex). Return other results unchanged.
 */
export function withoutHiddenRuleSources<T>(result: T, visible: (id: string) => boolean): T {
  if (!result || typeof result !== 'object') return result;
  const view = result as Partial<CommonRulesView> & { sourceSessionId?: unknown; blockIndex?: unknown };
  const hidden = (id: unknown): boolean => typeof id === 'string' && !visible(id);
  if (view.blockIndex !== undefined && hidden(view.sourceSessionId)) return { ...view, sourceSessionId: undefined } as T;
  const scopes = view.scopes;
  if (!scopes || !Object.values(scopes).some(scope => scope?.blocks?.some(block => hidden(block.sourceSessionId)))) return result;
  return { ...view, scopes: Object.fromEntries(Object.entries(scopes).map(([name, scope]) => [name, !scope?.blocks ? scope : { ...scope,
    blocks: scope.blocks.map(({ sourceSessionId, ...block }) => sourceSessionId === undefined || hidden(sourceSessionId) ? block : { ...block, sourceSessionId }) }])) } as T;
}

/**
 * Omit disabled engines from remote-meta for mobile devices. Only the list length changes, preserving the wire format.
 * List enabled engines for new selections. The mobile app can display existing engine names using IDs in its contract.
 */
export function phoneEngines(engines: Record<EngineId, EngineInfo>, enabled: EngineEnabled): Record<EngineId, EngineInfo> {
  // Keep disabled engines during installation or updates so mobile clients can cancel them. engine.updateCancel looks up job IDs here.
  return Object.fromEntries(ENGINE_IDS.filter(id => isPublicEngine(id) && (enabled[id] || engines[id]?.install)).map(id => [id, engines[id]])) as Record<EngineId, EngineInfo>;
}

/**
 * Strip temporary conversations from remote UI state, including list entries, selected content, drafts, pending actions and working directory status.
 * The UI derives notification and running counts from this list and pending actions. Leave other result types unchanged.
 */
export function forRemote(result: AppRequestResult, deps: { isTemporary(id: string): boolean; sessions(): Iterable<Session> }): AppRequestResult {
  let state = result as Partial<Snapshot> | null;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return result;
  state = withoutSandboxCommands(state);
  let shared: Set<string> | undefined; // Build once when a source exists to avoid rescanning per block.
  state = withoutHiddenRuleSources(state, id => !deps.isTemporary(id) && (shared ??= new Set([...deps.sessions()].filter(session => !session.temporary).map(session => session.id))).has(id));
  // Remove temporary conversation and delegation rows from detailed resource results to protect titles and IDs. Leave results without rows unchanged.
  const resourceRows = (state as { rows?: unknown }).rows;
  if (Array.isArray(resourceRows)) {
    const kept = resourceRows.filter((row: { sessionId?: unknown } | null) => { const id = row?.sessionId; return typeof id !== 'string' || !deps.isTemporary(id); });
    if (kept.length !== resourceRows.length) state = { ...state, rows: kept } as Partial<Snapshot>;
  }
  const firstLink = state.firstRun?.firstRequest;
  if (firstLink && deps.isTemporary(firstLink.sessionId)) state = { ...state, firstRun: { ...state.firstRun!, firstRequest: null } };
  const hasList = Array.isArray(state.sessions);
  const hiddenSelected = Boolean(state.session?.temporary);
  if (!hasList && !hiddenSelected) return state === result ? result : state as AppRequestResult;
  const next = { ...state } as Partial<Snapshot> & Record<string, unknown>;
  if (hiddenSelected) {
    next.session = null; next.draft = null;
    for (const key of ['olderTurns', 'directDelegations', 'usage', 'sessionLockReason', 'sessionRelocatable', 'handoffPlan', 'steerable', 'sessionRun']) delete next[key];
  }
  if (hasList) {
    const hidden = new Set(state.sessions!.filter(row => row.temporary).map(row => row.id));
    const keptPaths = new Set<string>(state.sessions!.filter(row => !row.temporary).map(row => row.projectPath));
    next.sessions = state.sessions!.filter(row => !row.temporary);
    if (Array.isArray(state.attention)) next.attention = state.attention.filter(item => !hidden.has(item.sessionId));
    // Omit status for directories used exclusively by temporary conversations. Keep directories referenced by projects, organizational folders or the app workspace.
    if (state.folderStatus && hidden.size) {
      const shared = new Set<string>([state.workspace?.path ?? '', ...(state.projects ?? []).map(project => project.path),
        ...(state.folders ?? []).flatMap(folder => folder.path ? [folder.path] : []), ...keptPaths]);
      const tempOnly = [...deps.sessions()].filter(session => session.temporary).map(session => session.projectPath).filter(path => !shared.has(path));
      if (tempOnly.length) next.folderStatus = Object.fromEntries(Object.entries(state.folderStatus).filter(([path]) => !tempOnly.includes(path)));
    }
  }
  return next as AppRequestResult;
}
