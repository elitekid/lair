// AI screen commands for user-visible terminals, defined in src/shared/screen-ai-commands.ts.
// Limit access to the calling chat's project. Engine chats must share its project. Shells must start within the project folder or calling chat's workspace.
// Reject out-of-scope IDs like missing IDs. List terminals attached to this window's panes as open:true,
// and live unattached terminals and engine chats from the chat list as open:false. Only attached terminals support reading, input or closing.
// Before approval, preview mutating commands once for target validation and a side-effect-free summary. Repeat validation at execution.
import type { SessionSummary } from '../shared/contracts.js';
import { t } from '../shared/i18n/app-actions.js';
import { t as workMiscText } from '../shared/i18n/work-misc.js';
import { bilingual } from './keyed-text.js';
import type { TerminalStatus } from '../shared/terminal-protocol.js';
import { engineTerminalSupported, engineTerminalVisible } from './command-handlers.js';
import { engineDisplayName } from './engine-label.js';
import { homeProject } from './project-paths.js';
import { SCREEN_COMMAND_DATA_MAX_BYTES, SCREEN_CUT_MARK } from '../shared/app-action-wire.js';
import { SCREEN_TERMINAL_NOT_FOUND } from '../shared/screen-ai-commands.js';
import { bytes, done, fail, invalid, isFailure, isPreview, num, pageOffset, pagedData, previewDone, reasonArgs, shown, shownTail, str, type Failure, type Handler, type HandlerContext, st } from './screen-ai-result.js';
import { app, closeTerminalNow, createEngineTerminal, createShellTerminal, openTerminalSession, paneVisible, peekPane, terminalSlotReason, type Pane, type TerminalOpenResult } from './state.js';
import { closeTerminalSearch, openTerminalSearch, recentOutput, SCROLLBACK, sendTerminalInput, TERMINAL_PRESS_IDS, terminalSettings, terminalShells, terminalTitle, whenTerminalSettled, type TerminalState } from './terminal.js';
import { inputBlockReason, inputOpen, } from './view-only.js';

/** Maximum terminal startup wait within the ten-second screen command deadline. */
const START_WAIT_MS = 7000;
/** Maximum wait before input to a created shell awaiting its first screen. */
const INPUT_START_WAIT_MS = 4000;
/** Reserve response time after waiting for input readiness. */
const INPUT_ANSWER_MARGIN_MS = 1500;
/** Separate timeout for each terminal status or list query. */
const LIST_WAIT_MS = 4000;
const READ_LINES_DEFAULT = 60;
const READ_LINES_MAX = 200;
/** Skip at most the screen buffer length. */
const READ_OFFSET_MAX = SCROLLBACK;

// Scope

interface Scope { summary: SessionSummary; projectId?: string; folders: string[] }

function scopeFor(summary: SessionSummary): Scope {
  const project = homeProject(summary, app.snapshot?.projects ?? [], app.snapshot?.worktrees);
  const folders = [project?.path, summary.projectPath].filter((folder): folder is string => Boolean(folder));
  return { summary, ...(project ? { projectId: project.id } : {}), folders };
}

/** Use caller scope unless targetSessionId selects the caller, a child or another chat within caller scope. Then use the target's scope. */
function scopeOf(context: HandlerContext | undefined, targetSessionId?: string): Scope | Failure {
  const summary = context?.sessionId ? app.snapshot?.sessions.find(item => item.id === context.sessionId) : undefined;
  if (!summary) return fail('failed', st('appActions.screen.callerGone'));
  const caller = scopeFor(summary);
  if (targetSessionId === undefined) return caller;
  const target = app.snapshot?.sessions.find(item => item.id === targetSessionId);
  if (!target || !targetAllowed(summary, target)) return fail('failed', st('appActions.screen.terminalTargetUnknown'));
  return scopeFor(target);
}

/** Accept only self, direct children or matching nonempty projectId. Matching workspace paths alone are insufficient. */
function targetAllowed(caller: SessionSummary, target: SessionSummary): boolean {
  return target.id === caller.id || target.parentId === caller.id || (Boolean(caller.projectId) && target.projectId === caller.projectId);
}

/** Compare whole path components for equality or containment. Windows ignores case and accepts both slashes. Elsewhere only '/' separates case-sensitive components. */
function pathInside(path: string, folder: string): boolean {
  const windows = window.lair.hostPlatform === 'win32';
  const separator = windows ? /[\\/]+/ : /\/+/;
  const rooted = windows ? /^[\\/]/ : /^\//;
  const split = (text: string) => (windows ? text.toLowerCase() : text).split(separator).filter(Boolean);
  const names = split(path);
  const base = split(folder);
  if (!base.length || rooted.test(path) !== rooted.test(folder) || names.length < base.length) return false;
  return base.every((name, index) => names[index] === name);
}

const openStates = (): TerminalState[] => app.panes.flatMap(pane => (pane.terminal ? [pane.terminal] : []));
const summaryOf = (state: TerminalState): SessionSummary | undefined => (state.sessionId ? app.snapshot?.sessions.find(item => item.id === state.sessionId) : undefined);

/** Map engine chats created by AI commands to caller and target IDs. This permits reads for folderless creators without parentId links. Prune missing chats on the next insertion. */
const aiOpenedTerminals = new Map<string, readonly string[]>();
function rememberAiTerminal(terminalSessionId: string, ownerIds: readonly string[]) {
  const alive = new Set(app.snapshot?.sessions.map(item => item.id));
  for (const id of [...aiOpenedTerminals.keys()]) if (!alive.has(id)) aiOpenedTerminals.delete(id);
  aiOpenedTerminals.set(terminalSessionId, ownerIds);
}

/** Check whether the engine terminal chat shares the calling chat's project. */
function summaryInScope(scope: Scope, other: SessionSummary): boolean {
  // Folderless chats have separate neutral directories, so folder equality cannot determine access. Allow only the chat itself, its children
  // and terminals opened by its AI commands. Block terminals belonging to other folderless chats.
  if (scope.summary.noFolder === true) return other.id === scope.summary.id || other.parentId === scope.summary.id || aiOpenedTerminals.get(other.id)?.includes(scope.summary.id) === true;
  if (other.noFolder === true) return false;
  const project = homeProject(other, app.snapshot?.projects ?? [], app.snapshot?.worktrees);
  return project ? project.id === scope.projectId : scope.projectId === undefined && other.projectPath === scope.summary.projectPath;
}

/** Check pane or listed terminals. A sessionId identifies an engine terminal. Otherwise require shell cwd within scope. */
function scopeHas(scope: Scope, sessionId: string | undefined, cwd: string): boolean {
  if (sessionId) {
    const other = app.snapshot?.sessions.find(item => item.id === sessionId);
    return other ? summaryInScope(scope, other) : false;
  }
  return scope.folders.some(folder => pathInside(cwd, folder));
}

const inScope = (scope: Scope, state: TerminalState): boolean => scopeHas(scope, state.sessionId, state.cwd);

/** Machine-readable failure code for a terminal absent from this window. The main process uses this code to retry another window for the same target. */
const notFoundData = (): Record<string, unknown> => ({ reason: SCREEN_TERMINAL_NOT_FOUND });

function targetOf(id: string | undefined, scope: Scope): TerminalState | Failure {
  const found = id ? openStates().find(state => state.id === id && !state.disposed && inScope(scope, state)) : undefined;
  return found ?? fail('failed', st('appActions.screen.terminalNotFound'), notFoundData());
}

const engineLabel = (name: string, title: string | undefined): string => shown([name, title].filter(Boolean).join(' · '), 80);

function labelOf(state: TerminalState): string {
  if (state.sessionId) return engineLabel(state.shellLabel || engineDisplayName(state.engine ?? ''), summaryOf(state)?.title);
  // Use only the folder name for titles truncated past 200 characters because path processing can lose the truncation boundary.
  return shown(terminalTitle(state.titleCut ? { ...state, title: '' } : state), 80);
}

const statusNow = (): Promise<TerminalStatus[] | null> => window.lair.terminal.status().catch(() => null);

/** End individual list queries early since web host and screen response limits are both ten seconds. Return null on failure or timeout and always clear the timer. */
function withinListWait<T>(call: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), LIST_WAIT_MS); });
  return Promise.race([call.catch(() => null), limit]).finally(() => clearTimeout(timer));
}

// Reading

export const terminalList: Handler = async (args, _pane, context) => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const targetId = str(args, 'targetSessionId');
  const before = scopeOf(context, targetId);
  if (isFailure(before)) return before;
  const [status, listed] = await Promise.all([withinListWait(window.lair.terminal.status()), withinListWait(window.lair.terminal.list())]);
  // Recheck scope because caller or target membership may have changed during the request.
  const scope = scopeOf(context, targetId);
  if (isFailure(scope)) return scope;
  const open = openStates().filter(state => !state.disposed);
  const states = open.filter(state => inScope(scope, state));
  const items: Record<string, unknown>[] = states.map(state => {
    const found = status?.find(item => item.id === state.id);
    const engineState = summaryOf(state)?.terminal?.state;
    return {
      id: state.id, kind: state.sessionId ? 'engine' : 'shell',
      ...(state.engine ? { engine: state.engine } : {}), ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      label: labelOf(state), cwd: shown(state.cwd, 200), state: state.status,
      ...(state.exitCode !== null ? { exitCode: state.exitCode } : {}),
      // Null busy means unknown, for example on Windows.
      busy: found ? found.busy : null, ...(found?.busy ? { program: shown(found.program, 60) } : {}),
      ...(engineState ? { engineState } : {}),
      shown: app.panes.some(pane => pane.terminal === state && paneVisible(pane)),
      open: true,
    };
  });
  // List unattached live shells and engine terminals from other windows or devices first, then engine chats found only in chat history. Even with IDs, open:false entries cannot be read, written to or closed.
  const seenIds = new Set(open.map(state => state.id));
  const seenSessions = new Set(open.flatMap(state => (state.sessionId ? [state.sessionId] : [])));
  // Build one chat lookup Map per call to avoid scanning large lists per entry.
  const sessions = new Map((app.snapshot?.sessions ?? []).map(item => [item.id, item]));
  for (const info of listed ?? []) {
    const sessionId = info.kind === 'engine' ? info.sessionId : undefined;
    if (sessionId ? seenSessions.has(sessionId) : seenIds.has(info.id)) continue;
    const other = sessionId ? sessions.get(sessionId) : undefined;
    if (sessionId ? !other || !summaryInScope(scope, other) : !scopeHas(scope, undefined, info.cwd)) continue;
    if (sessionId) seenSessions.add(sessionId);
    seenIds.add(info.id);
    const title = other?.title;
    items.push({
      id: info.id, kind: info.kind,
      ...(info.engine ? { engine: info.engine } : {}), ...(sessionId ? { sessionId } : {}),
      label: sessionId ? engineLabel(engineDisplayName(info.engine ?? ''), title) : shown(info.title || info.label, 80),
      cwd: shown(info.cwd, 200), state: info.state,
      ...(info.exitCode != null ? { exitCode: info.exitCode } : {}),
      open: false,
    });
  }
  for (const other of app.snapshot?.sessions ?? []) {
    if (!other.terminal || seenSessions.has(other.id) || !summaryInScope(scope, other)) continue;
    items.push({
      kind: 'engine', ...(other.engine ? { engine: other.engine } : {}), sessionId: other.id,
      label: engineLabel(engineDisplayName(other.engine ?? ''), other.title), cwd: shown(other.projectPath, 200), state: 'not-listed',
      ...(other.terminal.state ? { engineState: other.terminal.state } : {}),
      open: false,
    });
  }
  const data = pagedData('terminals', items, offset, { total: items.length, ...(listed ? {} : { listed: false }) });
  if (!data) return fail('failed', st('appActions.screen.readFailed'));
  return done(data);
};

export const terminalRead: Handler = async (args, _pane, context) => {
  const lines = num(args, 'lines') ?? READ_LINES_DEFAULT;
  const offset = num(args, 'offset') ?? 0;
  if (!Number.isInteger(lines) || lines < 1 || lines > READ_LINES_MAX) return invalid('lines');
  if (!Number.isInteger(offset) || offset < 0 || offset > READ_OFFSET_MAX) return invalid('offset');
  const scope = scopeOf(context, str(args, 'targetSessionId'));
  if (isFailure(scope)) return scope;
  const state = targetOf(str(args, 'id'), scope);
  if (isFailure(state)) return state;
  if (!state.term) return fail('failed', st('appActions.screen.terminalNotOpen'));
  // Skip `offset` lines from the end, then take `lines` rows. Read one extra to detect earlier output.
  const all = recentOutput(state, offset + lines + 1).split('\n');
  const text = all.length === 1 && !all[0] ? [] : all;
  const more = text.length > offset + lines;
  const requested = more ? text.slice(1) : text;
  const kept = requested.slice(0, Math.max(0, requested.length - offset));
  // Trim oldest lines first to fit 3,000 bytes.
  const head = bytes({ id: state.id, text: '', lines: 0, truncated: true, nextOffset: Number.MAX_SAFE_INTEGER, clippedLine: true, clippedLineNote: t('appActions.screen.terminalReadClippedLine') });
  let budget = SCREEN_COMMAND_DATA_MAX_BYTES - head - 16;
  let start = kept.length;
  while (start > 0) {
    const size = bytes(kept[start - 1]);
    if (size > budget) break;
    budget -= size;
    start--;
  }
  let shown = kept.slice(start);
  // If the last line alone exceeds the limit, keep only its tail.
  // Include clippedLine and an explanation because line-based nextOffset cannot recover truncated portions.
  let clippedLine = false;
  if (!shown.length && kept.length) {
    const last = kept[kept.length - 1];
    shown = [shownTail(last, Math.max(2, Math.floor(budget / 3)))];
    clippedLine = shown[0].length < last.length;
    start = kept.length - 1;
  }
  const truncated = start > 0;
  const data: Record<string, unknown> = {
    id: state.id, text: shown.join('\n'), lines: shown.length, ...(truncated ? { truncated: true } : {}),
    ...(clippedLine ? { clippedLine: true, clippedLineNote: t('appActions.screen.terminalReadClippedLine') } : {}),
  };
  if (truncated || more) data.nextOffset = offset + shown.length;
  return done(data);
};

// Find and clear visible terminal content

/** Apply terminal-read scope checks and return only terminals visible in current panes. Treat out-of-scope IDs as missing. */
function visibleTarget(id: string | undefined, context: HandlerContext | undefined): TerminalState | Failure {
  const scope = scopeOf(context);
  if (isFailure(scope)) return scope;
  const state = targetOf(id, scope);
  if (isFailure(state)) return state;
  if (!state.term) return fail('failed', st('appActions.screen.terminalNotOpen'));
  return app.panes.some(pane => pane.terminal === state && paneVisible(pane)) ? state : fail('target-not-visible', st('appActions.screen.noTarget'));
}

export const terminalFind: Handler = async (args, _pane, context) => {
  const direction = str(args, 'direction') ?? 'next';
  if (direction !== 'next' && direction !== 'previous' && direction !== 'close') return invalid('direction', ['next', 'previous', 'close']);
  const state = visibleTarget(str(args, 'id'), context);
  if (isFailure(state)) return state;
  if (direction === 'close') {
    closeTerminalSearch(state);
    return done({ closed: true });
  }
  const query = str(args, 'query');
  if (!query) return invalid('query');
  const found = openTerminalSearch(state, direction, query);
  if (found === undefined) return fail('failed', st('appActions.screen.terminalNotOpen'));
  // Omit matching line text.
  return done({ found });
};

export const terminalClearView: Handler = async (args, _pane, context) => {
  const state = visibleTarget(str(args, 'id'), context);
  if (isFailure(state)) return state;
  if (isPreview(args)) return previewDone(t('appActions.screen.terminalClearSummary', { name: labelOf(state) }));
  state.term!.clear();
  return done();
};

// Mutations

function createFailure(result: Extract<TerminalOpenResult, { ok: false }>): Failure {
  if (result.reason === 'max') return fail('failed', st('appActions.screen.splitMax'));
  if (result.reason === 'narrow') return fail('failed', st('appActions.screen.splitNarrow'));
  if (result.reason === 'workspace') return fail('failed', st('appActions.screen.noFolder'));
  // Preserve the original backend rejection reason in both languages, including unregistered projects.
  if (result.reason === 'failed' && result.cause !== undefined) return fail('failed', st('appActions.screen.terminalCreateFailedReason', reasonArgs(result.cause, 200)));
  if (result.reason === 'account' || result.reason === 'failed') return fail('failed', result.message ? shown(result.message, 200) : st('appActions.screen.terminalCreateFailed'));
  return fail('failed', st('appActions.screen.terminalCreateFailed'));
}

/**
 * For targeted creation, split a visible pane without moving focus. Prefer target chat, caller, focused pane, then others.
 * Avoid empty new chats that may be in use. Split a single-pane view only for the target or caller.
 */
function placeFor(targetId: string, callerId: string | undefined): Pane | undefined {
  const usable = app.panes.filter(pane => paneVisible(pane) && (!pane.showingNew || Boolean(pane.terminal)));
  const showing = (id: string | undefined) => usable.find(pane => id !== undefined && (pane.terminal ? pane.terminal.sessionId : pane.sessionId) === id);
  const own = showing(targetId) ?? showing(callerId);
  if (own || app.soloId) return own;
  return usable.find(pane => pane.id === app.focusedId) ?? usable[0];
}

/** Elide long folder paths in the middle, preserving both ends with the same marker as shown. */
function shownMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor((max - 1) / 2);
  return text.slice(0, head).replace(/[\uD800-\uDBFF]$/, '') + SCREEN_CUT_MARK + text.slice(-(max - 1 - head)).replace(/^[\uDC00-\uDFFF]/, '');
}

/** Put target title and folder once each at the start of approval summaries so they survive the 300-character cutoff. */
const targetSummary = (target: SessionSummary, folder: string, what: string): string =>
  t('appActions.screen.terminalCreateTarget', { chat: shown(target.title, 80), folder: shownMiddle(folder, 120), what });

/** Avoid repeating the title when reopening the target chat itself. */
function targetReopenSummary(target: SessionSummary, reopen: SessionSummary): string {
  const engine = engineDisplayName(reopen.engine ?? '');
  const what = reopen.id === target.id
    ? t('appActions.screen.terminalTargetReopen', { engine })
    : t('appActions.screen.terminalTargetReopenOther', { engine, title: shown(reopen.title, 80) });
  return targetSummary(target, reopen.noFolder ? t('appActions.screen.terminalNoWorkFolder') : reopen.projectPath, what);
}

export const terminalCreate: Handler = async (args, callerPane, context) => {
  const shell = str(args, 'shell');
  const engine = str(args, 'engine');
  const reopenId = str(args, 'terminalSessionId');
  const targetId = str(args, 'targetSessionId');
  if ([shell, engine, reopenId].filter(value => value !== undefined).length > 1) return fail('failed', st('appActions.screen.terminalCreateBoth'));
  // Validate identically for preview and execution, checking any specified target's existence and scope here.
  const scope = scopeOf(context, targetId);
  if (isFailure(scope)) return scope;

  const target = targetId !== undefined ? scope.summary : undefined;
  /** Extra result fields for an explicit target chat. */
  const targeted = (terminalSessionId: string | undefined) => ({ targetSessionId: target!.id, ...(terminalSessionId ? { terminalSessionId } : {}) });
  // Reopening uses the list's engine scope rules. If already open here, return its ID without side effects even during preview. Only targeted previews supply a card summary.
  let reopen: SessionSummary | undefined;
  if (reopenId !== undefined) {
    reopen = app.snapshot?.sessions.find(item => item.id === reopenId);
    if (!reopen?.terminal || !summaryInScope(scope, reopen)) return fail('failed', st('appActions.screen.terminalNotFound'), notFoundData());
    const reopenEngine: string = reopen.engine ?? '';
    if (!engineTerminalSupported(reopenEngine)) return invalid('engine');
    if (!engineTerminalVisible(reopenEngine)) return fail('failed', st('appActions.screen.terminalEngineUnavailable'));
    const open = openStates().find(state => state.sessionId === reopenId && !state.disposed);
    if (open && target && isPreview(args)) return previewDone(targetReopenSummary(target, reopen));
    if (open) return done(target ? { id: open.id, ...targeted(reopenId) } : { id: open.id, already: true, panes: app.panes.length });
  }
  const folder = scope.summary.projectPath;
  if (!folder) return fail('failed', st('appActions.screen.noFolder'));
  // Without a target use the calling pane unless it switched chats or became a new chat composer while awaiting the shell list.
  const seat = callerPane && { sessionId: callerPane.sessionId, showingNew: callerPane.showingNew };
  const callerSeat = (): Pane | undefined => (callerPane && callerPane.sessionId === seat!.sessionId && callerPane.showingNew === seat!.showingNew ? callerPane : undefined);
  // A caller in the preview has no set pane of its own, so choose a set pane as for a target.
  const previewed = callerPane !== undefined && callerPane === peekPane;
  const owner = target ?? (previewed ? scope.summary : undefined);
  const choosePlace = (): Pane | undefined => (owner ? placeFor(owner.id, context?.sessionId) : callerSeat());
  const noPlace = (): Failure => (owner ? fail('failed', st('appActions.screen.terminalNoPlace')) : fail('target-not-visible', st('appActions.screen.noTarget')));
  if (!choosePlace()) return noPlace();
  // New engine terminals for folderless targets are also folderless. Hide their neutral folder path.
  const engineFolder = target?.noFolder ? t('appActions.screen.terminalNoWorkFolder') : folder;
  if (!inputOpen()) return fail('failed', inputBlockReason());
  let summary: string;
  if (reopen) {
    summary = target ? targetReopenSummary(target, reopen) : t('appActions.screen.terminalReopenSummary', { engine: engineDisplayName(reopen.engine ?? ''), title: shown(reopen.title, 80) });
  } else if (engine !== undefined) {
    // Reuse the allowed engines and visibility conditions from terminal-claude, codex and grok screen command definitions.
    if (!engineTerminalSupported(engine)) return invalid('engine');
    if (!engineTerminalVisible(engine)) return fail('failed', st('appActions.screen.terminalEngineUnavailable'));
    summary = target
      ? targetSummary(target, engineFolder, t('appActions.screen.terminalTargetEngine', { engine: engineDisplayName(engine) }))
      : t('appActions.screen.terminalCreateEngineSummary', { engine: engineDisplayName(engine), folder: engineFolder });
  } else {
    let list: Awaited<ReturnType<typeof terminalShells>>;
    try { list = await terminalShells(); } catch { return fail('failed', st('appActions.screen.readFailed')); }
    if (shell !== undefined && !list.shells.some(item => item.id === shell)) return invalid('shell');
    const chosen = shell ?? (terminalSettings().shellId || list.defaultId);
    const label = list.shells.find(item => item.id === chosen)?.label ?? chosen;
    summary = target
      ? targetSummary(target, folder, t('appActions.screen.terminalTargetShell', { shell: label }))
      : t('appActions.screen.terminalCreateShellSummary', { shell: label, folder });
  }
  // Revisit placement after awaiting the shell list since pane assignments may change. Exclude closed caller panes.
  const pane = choosePlace();
  if (!pane || !app.panes.includes(pane)) return noPlace();
  const slot = terminalSlotReason(pane);
  if (slot) return fail('failed', st(slot === 'max' ? 'appActions.screen.splitMax' : 'appActions.screen.splitNarrow'));
  if (isPreview(args)) return previewDone(summary);
  let state: TerminalState | undefined;
  if (reopen) {
    state = openTerminalSession(reopen.id, pane, { keepFocus: true })?.terminal;
  } else {
    const opened = engine !== undefined && engineTerminalSupported(engine)
      ? await createEngineTerminal(engine, pane, undefined, {
        keepFocus: true,
        ...(owner ? { dest: { path: folder, ...(owner.noFolder ? { noFolder: true as const } : {}), ...(owner.projectId ? { projectId: owner.projectId } : {}), ...(owner.folderId ? { folderId: owner.folderId } : {}) }, placeAfter: choosePlace } : {}),
      })
      : createShellTerminal(pane, { cwd: folder, keepFocus: true, ...(shell !== undefined ? { shellId: shell } : {}) });
    if (!opened.ok) {
      if (!opened.createdSessionId) return createFailure(opened);
      // The chat was created but its pane disappeared. Save and return the ID for reopening.
      rememberAiTerminal(opened.createdSessionId, [context!.sessionId!, scope.summary.id]);
      return fail('failed', st('appActions.screen.terminalPlaceLost'), targeted(opened.createdSessionId));
    }
    state = opened.pane.terminal;
    if (engine !== undefined && state?.sessionId) rememberAiTerminal(state.sessionId, [context!.sessionId!, scope.summary.id]);
  }
  if (!state) return fail('failed', st('appActions.screen.terminalCreateFailed'));
  // Confirm PTY startup before replying. On timeout include the already placed terminal ID for follow-up via terminal-list or terminal-read.
  const outcome = await whenTerminalSettled(state, START_WAIT_MS, !reopen);
  const made = target ? { id: state.id, ...targeted(state.sessionId) } : { id: state.id };
  if (outcome === 'timeout') return fail('unconfirmed', st('appActions.screen.terminalStartTimeout'), made);
  if (outcome !== 'running') return fail('failed', st('appActions.screen.terminalStartFailed', state.errorKey ? bilingual('reason', language => shown(workMiscText.in(language, state.errorKey!), 120)) : reasonArgs(state.errorCause ?? state.error, 120)));
  return done(target ? made : { ...made, panes: app.panes.length });
};

/** Validate input and close targets. Allow engine terminals only when waiting. For asking, working or unknown states leave responses to the user. */
async function actionTarget(id: string | undefined, scope: Scope, why: 'input' | 'close', deadline?: number): Promise<TerminalState | Failure> {
  const state = targetOf(id, scope);
  if (isFailure(state)) return state;
  // Immediately after shell creation succeeds, briefly wait for the first screen (running) within the response deadline.
  // Never send to a replacement shell if the original disappeared and its ID changed while waiting.
  if (why === 'input' && state.status === 'starting' && state.attached) {
    const before = state.id;
    await whenTerminalSettled(state, deadline === undefined ? INPUT_START_WAIT_MS : Math.max(0, Math.min(INPUT_START_WAIT_MS, deadline - Date.now() - INPUT_ANSWER_MARGIN_MS)));
    if (state.id !== before) return fail('failed', st('appActions.screen.terminalNotRunning'));
  }
  if (why === 'input' && (state.status !== 'running' || !state.term)) return fail('failed', st('appActions.screen.terminalNotRunning'));
  if (state.sessionId) {
    // UI state may lag. Fetch current backend chat state immediately before acting. Failed reads mean unknown, never waiting.
    // Reject missing session.terminal.state as unknown without falling back to snapshots. State can still race between validation and input or close.
    let fresh: Awaited<ReturnType<typeof window.lair.sessionState>>;
    try { fresh = await window.lair.sessionState(state.sessionId, 1); } catch { return fail('failed', st('appActions.screen.terminalEngineStateUnknown')); }
    if (!fresh.session) return fail('failed', st('appActions.screen.terminalEngineStateUnknown'));
    const engineState = fresh.session.terminal?.state;
    if (state.disposed) return fail('failed', st('appActions.screen.terminalNotFound'), notFoundData());
    if (engineState !== 'waiting') {
      return fail('failed', st(why === 'input' ? 'appActions.screen.terminalEngineNotWaiting' : 'appActions.screen.terminalCloseEngineBusy'));
    }
  }
  return state;
}

/** Describe the running program for users. Show unknown on lookup failure or unknown status. */
function programText(found: TerminalStatus | undefined): string {
  if (!found || found.busy === null) return t('appActions.screen.terminalProgramUnknown');
  return found.busy ? shown(found.program, 60) : t('appActions.screen.terminalProgramNone');
}

export const terminalInput: Handler = async (args, _pane, context) => {
  const text = str(args, 'text');
  const press = str(args, 'press');
  const enter = args.enter === true;
  if ((text === undefined) === (press === undefined) || (enter && text === undefined) || (text !== undefined && !text)) return fail('failed', st('appActions.screen.terminalInputArgs'));
  if (press !== undefined && !TERMINAL_PRESS_IDS.includes(press)) return invalid('press', TERMINAL_PRESS_IDS);
  const scope = scopeOf(context);
  if (isFailure(scope)) return scope;
  if (!inputOpen()) return fail('failed', inputBlockReason());
  const state = await actionTarget(str(args, 'id'), scope, 'input', context?.deadline);
  if (isFailure(state)) return state;
  const sendId = state.id;
  if (isPreview(args)) {
    const found = (await statusNow())?.find(item => item.id === state.id);
    return previewDone(t('appActions.screen.terminalInputSummary', { name: labelOf(state), folder: shown(state.cwd, 100), program: programText(found) }));
  }
  let line = text;
  // Shell text submitted with Enter receives the same command correction as manual input (PowerShell .ps1 to .cmd). Preserve text if correction is unavailable.
  if (text !== undefined && enter && !state.sessionId) line = await window.lair.terminal.command(state.shellId, text).catch(() => text);
  // Never send after the response deadline has timed out or to a shell whose ID changed after validation.
  if (state.id !== sendId) return fail('failed', st('appActions.screen.terminalNotRunning'));
  if (context?.deadline !== undefined && Date.now() >= context.deadline) return fail('unconfirmed', st('appActions.screen.terminalNotRunning'));
  if (state.disposed || !sendTerminalInput(state, { ...(line !== undefined ? { text: line } : {}), ...(press !== undefined ? { press } : {}), ...(enter ? { enter } : {}) })) {
    return fail('failed', st('appActions.screen.terminalNotRunning'));
  }
  return done();
};

export const terminalClose: Handler = async (args, _pane, context) => {
  const scope = scopeOf(context);
  if (isFailure(scope)) return scope;
  const state = await actionTarget(str(args, 'id'), scope, 'close');
  if (isFailure(state)) return state;
  if (isPreview(args)) {
    if (state.sessionId) return previewDone(t('appActions.screen.terminalCloseEngineSummary', { name: labelOf(state) }));
    const found = (await statusNow())?.find(item => item.id === state.id);
    return previewDone(t('appActions.screen.terminalCloseShellSummary', { name: labelOf(state), folder: shown(state.cwd, 100) })
      + (found?.busy ? t('appActions.screen.terminalCloseProgram', { program: shown(found.program, 60) }) : ''));
  }
  // The approval card provides confirmation in place of a manual dialog. Shell termination is asynchronous, so report only initiation and verify with terminal-list.
  closeTerminalNow(state.id);
  return { ok: true, status: 'started' };
};
