// Read auto-compaction thresholds by layer and write project or conversation overrides. app-settings.ts handles global set-auto-compact.
// Access service state through deps only. effectiveAutoCompact and appliedAutoCompact in context-cap.ts define precedence and model limits.
import { WireError, wire } from '../../shared/i18n/wire';
import type { AppRequest, AutoCompactTokens, EngineId, EngineModel, Project, Session, Snapshot } from '../../shared/contracts';
import type { AutoCompactReadResult } from '../../shared/requests/auto-compact';
import { modelCompactRange } from '../../logic/listed-model';
import { appliedAutoCompact, effectiveAutoCompact, type AppliedAutoCompact } from '../context-cap';
import type { AppSettings } from '../store';
import { TEMPORARY_UNAVAILABLE } from './common';
import type { AppRequestHandlers } from './types';

export type AutoCompactLayerKind = 'auto-compact-read' | 'set-auto-compact-override';

export interface AutoCompactDeps {
  /** Global auto-compaction settings. */
  settings(): Readonly<Pick<AppSettings, 'autoCompactTokens'>>;
  /** Registered projects Map. */
  projects(): ReadonlyMap<string, Project>;
  /** Look up a conversation via sessions.get. */
  session(id: string): Session | undefined;
  /** Check store.isTemporary. */
  isTemporary(id: string): boolean;
  /** Models listed for an engine login or additional account. */
  models(engine: EngineId, account: string | undefined): readonly EngineModel[] | undefined;
  /** Call store.saveProject before projects.set. */
  commitProject(next: Project): void;
  /** Save only the conversation header via saveHead and throw on failure. */
  saveHead(session: Session): void;
  /** Notify via changed. */
  changed(sessionId?: string): void;
  snapshot(sessionId?: string): Snapshot;
}

/** Convert the stored value to the stored result field. Zero is the engine default and absence inherits. */
function storedOf(value: AutoCompactTokens | 0 | undefined): AutoCompactReadResult['stored'] {
  return value === undefined ? 'inherit' : value === 0 ? 'off' : value;
}

/** Convert create-session thresholds to conversation storage. Zero is the engine default and an empty object inherits. */
export function createLayerField(request: { autoCompactTokens?: AutoCompactTokens | null }): Pick<Session, 'autoCompactTokens'> {
  return request.autoCompactTokens === undefined ? {} : { autoCompactTokens: request.autoCompactTokens ?? 0 };
}

export function createAutoCompactRequests(deps: AutoCompactDeps) {
  const sessionOf = (id: string | undefined): Session => {
    const session = id ? deps.session(id) : undefined;
    if (!session) throw new WireError(wire('wireWork.request.sessionMissing'), '대화를 찾을 수 없어.');
    return session;
  };
  const projectOf = (id: string | undefined): Project => {
    const project = id ? deps.projects().get(id) : undefined;
    if (!project) throw new WireError(wire('wireWork.projectFolders.noProject'), '프로젝트를 찾을 수 없어.');
    return project;
  };
  /** Threshold for this session with the model that runs, by default the session's own selection. */
  const resolve = (session: Session, run: { engine: EngineId; account?: string; model: string } = { engine: session.engine ?? 'codex', account: session.account, model: session.model }): AppliedAutoCompact => {
    const chosen = effectiveAutoCompact(deps.settings().autoCompactTokens, { session, projects: deps.projects() });
    // Grok takes a percentage of the window, so an unknown window leaves nothing to pass.
    return chosen === null ? { tokens: null } : appliedAutoCompact(chosen, modelCompactRange(run.engine, deps.models(run.engine, run.account), run.model), run.engine === 'grok');
  };

  /** Read each layer without writing. */
  function read(request: Extract<AppRequest, { kind: 'auto-compact-read' }>): AutoCompactReadResult {
    if (request.scope === 'project') {
      const project = projectOf(request.projectId);
      return { scope: 'project', id: project.id, stored: storedOf(project.autoCompactTokens), effective: effectiveAutoCompact(deps.settings().autoCompactTokens, { project }) };
    }
    if (request.scope === 'session') {
      const session = sessionOf(request.sessionId);
      const { tokens, over } = resolve(session);
      return { scope: 'session', id: session.id, stored: storedOf(session.autoCompactTokens), effective: tokens, ...(over ? { over } : {}) };
    }
    const global = deps.settings().autoCompactTokens;
    return { scope: 'global', id: null, stored: storedOf(global), effective: effectiveAutoCompact(global) };
  }

  /**
   * Persist one project or conversation layer before updating memory. Active requests reread thresholds at completion, so they see changes too.
   * Keep this sequence synchronous.
   */
  function write(request: Extract<AppRequest, { kind: 'set-auto-compact-override' }>): Snapshot {
    const { tokens } = request;
    const stored: AutoCompactTokens | 0 | undefined = tokens === null ? 0 : typeof tokens === 'number' ? tokens : undefined;
    if (request.projectId !== undefined) {
      const project = projectOf(request.projectId);
      const next: Project = { ...project };
      if (stored === undefined) delete next.autoCompactTokens; else next.autoCompactTokens = stored;
      deps.commitProject(next);
      deps.changed();
      return deps.snapshot();
    }
    const session = sessionOf(request.sessionId);
    if (session.temporary || deps.isTemporary(session.id)) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
    const next: Session = { ...session };
    if (stored === undefined) delete next.autoCompactTokens; else next.autoCompactTokens = stored;
    deps.saveHead(next);
    if (stored === undefined) delete session.autoCompactTokens; else session.autoCompactTokens = stored;
    deps.changed(session.id);
    return deps.snapshot(session.id);
  }

  return { read, write, resolve };
}

export type AutoCompactRequests = ReturnType<typeof createAutoCompactRequests>;

/** Handlers for auto-compact-read and set-auto-compact-override. */
export function autoCompactHandlers(x: AutoCompactRequests): AppRequestHandlers<AutoCompactLayerKind> {
  return {
    'auto-compact-read': request => x.read(request),
    'set-auto-compact-override': request => x.write(request),
  };
}
