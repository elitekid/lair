// Convert Codex app server notifications to per-turn activity entries.
// Use only reported events without inferring progress from elapsed time. Ignore unfamiliar display notifications without interrupting execution.
import type { Activity, NativeAgent } from '../shared/contracts';
import { ACTIVITY_READ_PATHS_MAX } from '../shared/session-run';
import { isPlainSearchCommand } from '../shared/turn-outcome';
import { wire } from '../shared/i18n/wire';
import { shellDelegationMark } from './shell-delegation-check';
import { ACTIVITY_LIMIT, type EngineEvent, type EngineWebEvent } from './engine-contract';
import { browserDetailI18n, browserInputForDisplay, browserResultForDisplay } from './browser-tools';
import { appActionInputForDisplay, appToolActivityTitle } from './app-action-descriptions';
import { APP_MCP_SERVER } from './app-tool-names';

const TITLE_LIMIT = 300;
/** Native subagent limits per turn for record count and instruction, answer and reason length. */
const NATIVE_LIMIT = 10;
const NATIVE_TASK_LIMIT = 20_000;
const NATIVE_RESULT_LIMIT = 200_000;
const NATIVE_ERROR_LIMIT = 500;
const NATIVE_TERMINAL = new Set<NativeAgent['state']>(['completed', 'failed', 'interrupted', 'closed']);
const DETAIL_LIMIT = 2000;
/** Throttle output and reasoning fragments per item to this interval. */
const LIVE_INTERVAL = 200;

type RecordValue = Record<string, unknown>;
type ActivityEvent = Extract<EngineEvent | EngineWebEvent, { kind: 'activity' | 'activity-dropped' | 'web' | 'generated-image' | 'native-agent' }>;

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function text(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
function records(value: unknown): RecordValue[] {
  return Array.isArray(value) ? value.map(object).filter((entry): entry is RecordValue => Boolean(entry)) : [];
}
function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function at(ms: unknown): string {
  const value = number(ms);
  return new Date(value !== undefined && value > 0 && value < 8.64e15 ? value : Date.now()).toISOString();
}

/** Use the first line as title, strip Markdown emphasis and append an ellipsis when truncated. */
function titleOf(value: string): string {
  const first = value.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
  const line = first.replace(/^#+\s*/, '').replace(/^\*\*(.+)\*\*$/, '$1');
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
}
function headOf(value: string): Pick<Activity, 'detail' | 'truncated'> {
  if (!value) return {};
  return value.length > DETAIL_LIMIT ? { detail: value.slice(0, DETAIL_LIMIT).replace(/[\uD800-\uDBFF]$/, ''), truncated: true } : { detail: value };
}
function tailOf(value: string): Pick<Activity, 'detail' | 'truncated'> {
  if (!value) return {};
  return value.length > DETAIL_LIMIT ? { detail: value.slice(-DETAIL_LIMIT).replace(/^[\uDC00-\uDFFF]/, ''), truncated: true } : { detail: value };
}
// Keep the accumulated buffer filled up to its limit. Trim fragment boundaries only for display.
function summaryText(parts: string[]): string {
  let body = '';
  for (const part of parts) {
    if (!part) continue;
    if (body) body += '\n\n';
    body += part.replace(/[\uD800-\uDBFF]$/, '');
  }
  return body.trim();
}
/** For text items such as reasoning summaries, use the first line as title and show full text on expansion for multiline or truncated titles. */
function textEntry(body: string): Pick<Activity, 'title' | 'detail' | 'truncated'> {
  const title = titleOf(body);
  const lines = body.split(/\r?\n/).filter(line => line.trim());
  return lines.length > 1 || title.endsWith('…') ? { title, ...headOf(body) } : { title };
}
function json(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2) ?? ''; } catch { return ''; }
}
/** Collect text from MCP and dynamic tool results. Keep only types for images and other content. */
function contentText(value: unknown): string {
  return records(value).map(item => text(item.text) ?? (typeof item.type === 'string' ? `[${item.type}]` : '')).filter(Boolean).join('\n');
}

const STATUS: Record<string, Activity['status']> = {
  inProgress: 'running', completed: 'completed', failed: 'failed', declined: 'declined', interrupted: 'failed',
};
const COMMAND_ACTION: Record<string, Activity['action']> = { read: 'read', search: 'search', listFiles: 'list' };
const PLAN_MARK: Record<string, string> = { completed: '[x]', inProgress: '[>]', pending: '[ ]' };
const AGENT_KIND: Record<string, string> = { started: '시작', interacted: '메시지', interrupted: '중단', completed: '끝' };
const COLLAB_TOOL: Record<string, string> = { spawnAgent: '띄움', sendInput: '메시지', sendMessage: '메시지', wait: '기다림', closeAgent: '닫음',
  resumeAgent: '다시 시작', interruptAgent: '중단', followupTask: '후속 작업', listAgents: '목록' };
// English action names for both tables. Use original engine names in both languages for unknown values.
const AGENT_KIND_EN: Record<string, string> = { started: 'started', interacted: 'message', interrupted: 'interrupted', completed: 'ended' };
const COLLAB_TOOL_EN: Record<string, string> = { spawnAgent: 'spawned', sendInput: 'message', sendMessage: 'message', wait: 'waiting', closeAgent: 'closed',
  resumeAgent: 'resumed', interruptAgent: 'interrupted', followupTask: 'follow-up', listAgents: 'list' };

/** App-generated tool failures in Korean and English. Exclude external tool responses. */
export interface AppFailureText { ko: string; en: string }

export interface CodexActivity {
  /** Accept appFailure only for completed dynamicToolCall events blocked or unexecutable by the app. */
  item(method: 'item/started' | 'item/completed', params: RecordValue, appFailure?: AppFailureText): void;
  /** Remember child thread IDs and models for activity display. */
  child(threadId: string, model?: string): void;
  /** Copy the started child thread's ID, source and model into native subagent records. */
  childThread(thread: RecordValue | undefined): void;
  /** Only child run notifications establish actual start, completion, failure or interruption. Wait calls cannot establish these states. */
  childTurn(threadId: string, turn: RecordValue | undefined, done: boolean): void;
  /** Keep only the child's final answer as a separate result, leaving the parent answer unchanged. */
  childMessage(threadId: string, item: RecordValue): void;
  /** Actual model change reported by a child thread. */
  childRerouted(threadId: string, params: RecordValue): void;
  /** Use thread/read without turns to verify parent and configured model and effort. Update only confirmed children and leave results unset. */
  childRead(threadId: string, thread: RecordValue | undefined): void;
  /** After exit, read the last full turn via thread/turns/list. Fill missing results from its last agent answer without overwriting live answers. */
  childLastTurn(threadId: string, response: unknown): void;
  commandOutput(params: RecordValue): void;
  messageDelta(params: RecordValue): void;
  reasoningSummary(params: RecordValue): void;
  plan(params: RecordValue): void;
  retry(params: RecordValue): void;
  rerouted(params: RecordValue): void;
  close(): void;
}

/**
 * Convert completed webSearch items to web events. Codex 0.159.3 reports action { type: 'search'|'openPage', ... }
 * and results [{ url, title, snippet, domain }]. Accept openPage and findInPage plus legacy open_page and find_in_page.
 * Opening a page is ok with results or unknown without them. A failed item status takes precedence.
 */
function webEventOf(itemId: string, value: RecordValue): EngineWebEvent | undefined {
  const action = object(value.action);
  const type = text(action?.type);
  const kind: 'search' | 'open' | 'find' | undefined = type === 'openPage' || type === 'open_page' ? 'open' : type === 'findInPage' || type === 'find_in_page' ? 'find'
    : type === 'search' || (!type && text(value.query)) ? 'search' : undefined;
  if (!kind) return undefined;
  const results: Array<{ url: string; title?: string; snippet?: string }> = [];
  for (const entry of records(value.results)) {
    const url = text(entry.url);
    if (!url) continue;
    const title = text(entry.title);
    const snippet = text(entry.snippet);
    results.push({ url, ...(title ? { title } : {}), ...(snippet ? { snippet } : {}) });
  }
  const failed = text(value.status) === 'failed';
  if (kind === 'search') {
    const queries = Array.isArray(action?.queries) ? action.queries.filter((query): query is string => typeof query === 'string') : [];
    const query = (text(action?.query) || text(value.query) || queries[0] || '').slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
    return { kind: 'web', itemId, action: 'search', ...(query ? { query } : {}), ...(results.length ? { results } : {}), status: failed ? 'failed' : results.length ? 'ok' : 'empty' };
  }
  const url = text(action?.url);
  if (!url) return undefined;
  const pattern = kind === 'find' ? text(action?.pattern) : undefined;
  return { kind: 'web', itemId, action: kind, url, ...(pattern ? { query: pattern.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') } : {}), ...(results.length ? { results } : {}),
    status: failed ? 'failed' : results.length ? 'ok' : 'unknown' };
}

export function createCodexActivity(emit: (event: ActivityEvent) => void, rootThread: () => string | undefined = () => undefined,
  observe?: (threadId: string, phase: 'start' | 'end') => void): CodexActivity {
  const entries = new Map<string, Activity>();
  const dropped = new Set<string>();
  const starts = new Map<string, string>();
  const outputs = new Map<string, string>();
  const summaries = new Map<string, string[]>();
  /** Collect commentary message IDs and text fragments for live activity display. */
  const commentary = new Set<string>();
  const drafts = new Map<string, string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const sent = new Map<string, number>();
  /** Child thread IDs to models, capped at 200. */
  const childModels = new Map<string, string>();
  /** Accumulated native subagent records by child thread ID. */
  const agents = new Map<string, NativeAgent>();
  /** Preserve results received via item completion or status notifications during supplemental reads. */
  const notified = new Set<string>();
  let notices = 0;
  let closed = false;

  /**
   * Update and emit subagent records using only reported values.
   * Preserve completion, failure and interruption against weaker start, running and close events. Use force only for actual restarts.
   */
  function agent(threadId: string | undefined, patch: Partial<NativeAgent>, params?: RecordValue, force = false): void {
    if (closed || !threadId || threadId.length > 200) return;
    const current = agents.get(threadId);
    if (!current && agents.size >= NATIVE_LIMIT) return;
    const base: NativeAgent = current ?? { id: threadId, state: 'starting', startedAt: at(params?.startedAtMs) };
    const next: NativeAgent = { ...base };
    const { state, resultTruncated, ...rest } = patch;
    for (const [key, value] of Object.entries(rest)) if (value !== undefined && key !== 'id') (next as unknown as Record<string, unknown>)[key] = value;
    if (resultTruncated === true) next.resultTruncated = true; else if (resultTruncated === false) delete next.resultTruncated;
    const wasEnded = NATIVE_TERMINAL.has(base.state) && base.state !== 'closed';
    if (state) {
      if (force && (state === 'running' || state === 'starting')) {
        // A follow-up restarted a finished child. Clear previous terminal values.
        if (wasEnded || base.state === 'closed' || base.state === 'unconfirmed') { delete next.completedAt; delete next.error; delete next.result; delete next.resultTruncated; notified.delete(threadId); }
        next.state = state;
      } else if (state === 'closed') { if (!wasEnded) { next.state = 'closed'; next.completedAt = at(params?.completedAtMs); } }
      else if (NATIVE_TERMINAL.has(state)) {
        next.state = state;
        next.completedAt = at(params?.completedAtMs);
        if (state === 'completed') delete next.error;
      } else if (!NATIVE_TERMINAL.has(base.state) && base.state !== 'unconfirmed') {
        // Start notifications cannot regress running state.
        if (!(state === 'starting' && base.state === 'running')) next.state = state;
      }
    }
    if (current && JSON.stringify(next) === JSON.stringify(current)) return;
    agents.set(threadId, next);
    emit({ kind: 'native-agent', agent: { ...next } });
    // Trigger thread/read only on discovery or transition to completion, failure or interruption. Display failures must not stop recording.
    try {
      if (!current) observe?.(threadId, 'start');
      if (next.state !== current?.state && (next.state === 'completed' || next.state === 'failed' || next.state === 'interrupted')) observe?.(threadId, 'end');
    } catch { /* Skip only the supplemental display read. */ }
  }
  function capped(value: string, limit: number): { text: string; cut: boolean } {
    return value.length > limit ? { text: value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ''), cut: true } : { text: value, cut: false };
  }
  /** Map agent notifications to app states. Leave state unchanged for unknown names. */
  const AGENT_STATE: Record<string, NativeAgent['state']> = { pendingInit: 'starting', running: 'running', completed: 'completed', errored: 'failed',
    interrupted: 'interrupted', shutdown: 'closed' };

  function child(threadId: string, model?: string): void {
    if (!threadId || threadId.length > 200) return;
    if (!childModels.has(threadId) && childModels.size >= 200) return;
    if (model || !childModels.has(threadId)) childModels.set(threadId, model ?? '');
  }

  function flush(id: string): void {
    const timer = timers.get(id);
    if (timer) { clearTimeout(timer); timers.delete(id); }
    const activity = entries.get(id);
    if (!activity || closed) return;
    sent.set(id, Date.now());
    emit({ kind: 'activity', activity: { ...activity } });
  }

  /** Record items, counting only excess new items. Throttle live fragment events. */
  function put(activity: Activity, live = false): void {
    if (closed) return;
    if (!entries.has(activity.id)) {
      if (dropped.has(activity.id)) return;
      if (entries.size >= ACTIVITY_LIMIT) {
        if (dropped.size < 10_000) dropped.add(activity.id);
        emit({ kind: 'activity-dropped' });
        return;
      }
    }
    entries.set(activity.id, activity);
    if (!live) { flush(activity.id); return; }
    const wait = LIVE_INTERVAL - (Date.now() - (sent.get(activity.id) ?? 0));
    if (wait <= 0) { flush(activity.id); return; }
    if (!timers.has(activity.id)) timers.set(activity.id, setTimeout(() => { timers.delete(activity.id); flush(activity.id); }, wait));
  }

  function base(id: string, done: boolean, params: RecordValue): Pick<Activity, 'id' | 'startedAt' | 'completedAt'> {
    const startedAt = entries.get(id)?.startedAt ?? starts.get(id) ?? at(params.startedAtMs ?? params.completedAtMs);
    return { id, startedAt, ...(done ? { completedAt: at(params.completedAtMs) } : {}) };
  }

  function item(method: 'item/started' | 'item/completed', params: RecordValue, appFailure?: AppFailureText): void {
    const value = object(params.item);
    const id = text(value?.id);
    if (!value || !id || id.length > 200) return;
    const done = method === 'item/completed';
    if (!done && !starts.has(id) && starts.size < 10_000) starts.set(id, at(params.startedAtMs));
    const status = STATUS[text(value.status) ?? ''] ?? (done ? 'completed' : 'running');
    const duration = number(value.durationMs);
    const timing = duration !== undefined && duration >= 0 ? { durationMs: Math.round(duration) } : {};
    switch (value.type) {
      case 'agentMessage': {
        // Record only commentary. Show final answers and messages without phases in the answer area.
        // Show streaming commentary as running until complete. Preserve raw Markdown for overlap checks against the body.
        if (value.phase !== 'commentary') return;
        if (commentary.size < 10_000) commentary.add(id);
        const body = (done ? text(value.text) ?? '' : [text(value.text) ?? '', (drafts.get(id) ?? '').replace(/[\uD800-\uDBFF]$/, '')].sort((a, b) => b.length - a.length)[0]).trim();
        if (done) { commentary.delete(id); drafts.delete(id); }
        else if (body && body.length > (drafts.get(id) ?? '').trim().length && drafts.size < 10_000) drafts.set(id, text(value.text) ?? '');
        if (body) put({ ...base(id, done, params), kind: 'note', status: done ? 'completed' : 'running', title: titleOf(body), ...headOf(body), progressOnly: true }, !done);
        return;
      }
      case 'reasoning': {
        const final = Array.isArray(value.summary) ? value.summary.filter((part): part is string => typeof part === 'string') : [];
        const body = summaryText(done && final.length ? final : summaries.get(id) ?? []);
        if (done) summaries.delete(id);
        // Skip reasoning without a displayable summary.
        if (body) put({ ...base(id, done, params), kind: 'reasoning', status: done ? 'completed' : 'running', ...textEntry(body) });
        return;
      }
      case 'commandExecution': {
        const actions = records(value.commandActions);
        const kinds = new Set(actions.map(action => text(action.type) ?? ''));
        const action = kinds.size === 1 ? COMMAND_ACTION[[...kinds][0]] : undefined;
        const readPaths = action === 'read' ? [...new Set(actions.map(entry => text(entry.path) ?? '').filter(Boolean))].slice(0, ACTIVITY_READ_PATHS_MAX) : [];
        const shown = actions.length && actions.every(entry => typeof entry.command === 'string')
          ? actions.map(entry => entry.command as string).join(' && ') : text(value.command) ?? '';
        const output = done ? text(value.aggregatedOutput) ?? outputs.get(id) ?? '' : outputs.get(id) ?? '';
        if (done) outputs.delete(id);
        const exitCode = Number.isSafeInteger(value.exitCode) ? value.exitCode as number : undefined;
        // Classify search exceptions once from the original app server command so the UI need not parse shortened titles.
        // Detect shell delegation from the same original command.
        const shellDelegation = shellDelegationMark(shown);
        const lines = shown.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        const cut = lines.length > 1 || (lines[0]?.length ?? 0) > TITLE_LIMIT;
        put({ ...base(id, done, params), kind: 'command', ...(action ? { action } : {}), ...(readPaths.length ? { readPaths } : {}), status, title: titleOf(shown),
          titleCut: cut, ...(actions.length === 1 && kinds.has('search') && isPlainSearchCommand(text(value.command)) ? { searchExempt: true } : {}),
          ...(shellDelegation ? { shellDelegation } : {}),
          ...tailOf(output), ...(exitCode !== undefined ? { exitCode } : {}), ...timing });
        return;
      }
      case 'fileChange': {
        const changes = records(value.changes);
        const names = changes.map(change => {
          const path = text(change.path) ?? '';
          const move = text(object(change.kind)?.move_path);
          return move ? `${path} → ${move}` : path;
        }).filter(Boolean);
        const kinds = changes.map((change, index) => {
          const kind = text(object(change.kind)?.type);
          return `${kind === 'add' ? '추가' : kind === 'delete' ? '삭제' : '수정'} ${names[index] ?? ''}`;
        });
        const diff = changes.map(change => text(change.diff) ?? '').filter(Boolean).join('\n');
        // Count lines before truncation, excluding file headers (+++ and ---).
        let added = 0;
        let removed = 0;
        for (const line of diff.split('\n')) {
          if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
          else if (line.startsWith('-') && !line.startsWith('---')) removed += 1;
        }
        put({ ...base(id, done, params), kind: 'file-change', status, title: titleOf(names.join(', ')),
          ...(diff ? { diffStat: { added, removed } } : {}),
          ...headOf([kinds.join('\n'), diff].filter(Boolean).join('\n\n')) });
        return;
      }
      case 'mcpToolCall':
      case 'dynamicToolCall': {
        const server = value.type === 'mcpToolCall' ? text(value.server) : text(value.namespace);
        const tool = text(value.tool);
        const isBrowser = value.type === 'dynamicToolCall' && !!tool?.startsWith('browser_');
        const name = [server ?? (isBrowser ? APP_MCP_SERVER : undefined), tool].filter(Boolean).join('.');
        const error = text(object(value.error)?.message);
        const result = value.type === 'mcpToolCall' ? contentText(object(value.result)?.content) : contentText(value.contentItems);
        const failed = value.type === 'dynamicToolCall' && value.success === false;
        // Store only copies of browser arguments with text, values and sensitive URLs masked.
        const args = object(value.arguments);
        // Replace only secret-store values with '***' in run_app_action copies. Reuse shownArgs for failures.
        const appShown = args && tool ? appActionInputForDisplay(tool, args) : undefined;
        const shownArgs = args && isBrowser ? browserInputForDisplay(tool!, args) ?? args : appShown ?? value.arguments;
        // For app blocks and execution failures only, combine Korean and English errors with argument summaries in one activity. Exclude external results.
        const appHead = (() => {
          // browser_evaluate uses the existing length summary without this metadata.
          if (!done || !failed || !appFailure || tool === 'browser_evaluate') return undefined;
          const shownEn = args && isBrowser ? browserInputForDisplay(tool!, args, 'en') ?? args : shownArgs;
          const koResult = isBrowser ? browserResultForDisplay(appFailure.ko, tool) : appFailure.ko;
          const enResult = isBrowser ? browserResultForDisplay(appFailure.en, tool, 'en') : appFailure.en;
          const ko = headOf([json(shownArgs), koResult].filter(Boolean).join('\n\n'));
          const en = headOf([json(shownEn), enResult].filter(Boolean).join('\n\n'));
          const detailI18n = browserDetailI18n(ko.detail, en.detail);
          return { ko, ...(detailI18n ? { detailI18n, ...(ko.truncated || en.truncated ? { truncated: true } : {}) } : {}) };
        })();
        put({ ...base(id, done, params), kind: 'tool', status: failed ? 'failed' : status, title: titleOf(name),
          ...appToolActivityTitle(tool, args, server ?? (value.type === 'dynamicToolCall' ? APP_MCP_SERVER : '')),
          ...(appHead ? { ...appHead.ko, ...(appHead.detailI18n ? { detailI18n: appHead.detailI18n, ...(appHead.truncated ? { truncated: true } : {}) } : {}) }
            : headOf([json(shownArgs), isBrowser ? browserResultForDisplay(error ?? result, tool) : error ?? result].filter(Boolean).join('\n\n'))),
          // English browser tool summary. Keep detail in Korean.
          ...(!appHead && args && isBrowser ? (() => {
            const shownEn = browserInputForDisplay(tool!, args, 'en') ?? args;
            const enHead = headOf([json(shownEn), browserResultForDisplay(error ?? result, tool, 'en')].filter(Boolean).join('\n\n'));
            const detailI18n = browserDetailI18n(headOf([json(shownArgs), browserResultForDisplay(error ?? result, tool)].filter(Boolean).join('\n\n')).detail,
              enHead.detail);
            // Flag truncation even when only English is truncated.
            return detailI18n ? { detailI18n, ...(enHead.truncated ? { truncated: true } : {}) } : {};
          })() : {}), ...timing });
        return;
      }
      case 'webSearch': {
        const action = object(value.action);
        const queries = Array.isArray(action?.queries) ? action.queries.filter((query): query is string => typeof query === 'string') : [];
        const shown = text(value.query) || text(action?.query) || queries.join(', ')
          || (action?.type === 'open_page' ? text(action.url) : undefined)
          || (action?.type === 'find_in_page' ? [text(action.pattern), text(action.url)].filter(Boolean).join(' · ') : undefined) || '';
        put({ ...base(id, done, params), kind: 'web-search', status, title: titleOf(shown) });
        if (done) { const web = webEventOf(id, value); if (web) emit(web); }
        return;
      }
      case 'imageView': {
        const path = text(value.path);
        // Store the original image path separately because titles truncate at 300 characters.
        const imagePath = path && path.length <= 4096 && !path.includes('\0') ? path : undefined;
        put({ ...base(id, done, params), kind: 'image', status, title: titleOf(path ?? ''), ...(imagePath ? { imagePath } : {}) });
        return;
      }
      case 'imageGeneration': {
        // The receiver already removed the base64 image result. Omit it from activity too.
        const prompt = text(value.revisedPrompt) ?? text(value.revised_prompt) ?? '';
        const first = titleOf(prompt);
        put({ ...base(id, done, params), kind: 'image', status, title: first ? `그림 만듦 · ${first}` : '그림 만듦',
          titleI18n: first ? wire('wireWork.activity.imageGeneratedPrompt', { prompt: first }) : wire('wireWork.activity.imageGenerated') });
        const saved = text(value.savedPath) ?? text(value.saved_path);
        if (done && status === 'completed' && saved) {
          emit({ kind: 'generated-image', path: saved, callId: id, ...(prompt.trim() ? { prompt: prompt.trim().slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') } : {}) });
        }
        return;
      }
      case 'collabAgentToolCall': {
        const prompt = text(value.prompt) ?? '';
        const model = text(value.model);
        const effort = text(value.reasoningEffort);
        const tool = text(value.tool) ?? '';
        const label = `하위 에이전트 ${COLLAB_TOOL[tool] ?? tool}`;
        const first = titleOf(prompt);
        if (Array.isArray(value.receiverThreadIds)) {
          for (const receiver of value.receiverThreadIds) if (typeof receiver === 'string') child(receiver, model);
        }
        // Only spawn calls provide prompts and requested settings. Use agentsStates for child status because wait completion says nothing about child completion.
        if (Array.isArray(value.receiverThreadIds)) {
          const states = object(value.agentsStates);
          for (const receiver of value.receiverThreadIds) {
            if (typeof receiver !== 'string') continue;
            const state = object(states?.[receiver]);
            const mapped = AGENT_STATE[text(state?.status) ?? ''];
            const message = text(state?.message)?.trim();
            const spawned = tool === 'spawnAgent';
            const body = mapped === 'completed' && message ? capped(message, NATIVE_RESULT_LIMIT) : undefined;
            const reason = (mapped === 'failed' || mapped === 'interrupted') && message ? capped(message, NATIVE_ERROR_LIMIT).text : undefined;
            agent(receiver, { ...(spawned && prompt ? { task: capped(prompt, NATIVE_TASK_LIMIT).text } : {}), ...(spawned && model ? { requestedModel: model } : {}),
              ...(spawned && effort ? { requestedEffort: effort } : {}), ...(spawned ? { callId: id } : {}),
              ...(mapped ? { state: mapped } : {}), ...(reason ? { error: reason } : {}),
              ...(body && !agents.get(receiver)?.result ? { result: body.text, resultTruncated: body.cut } : {}) }, params);
            if (body && agents.get(receiver)?.result) notified.add(receiver);
          }
        }
        const action = COLLAB_TOOL[tool] ?? tool;
        const actionEn = COLLAB_TOOL_EN[tool] ?? tool;
        const names = { action, actionEn };
        // Localize details only when entirely app-generated (model and reasoning alone). Preserve text containing instructions verbatim.
        const optionsI18n = prompt || (!model && !effort) ? undefined
          : model && effort ? wire('wireWork.activity.modelEffort', { model, effort }) : model ? wire('wireWork.activity.modelOnly', { model }) : wire('wireWork.activity.effortOnly', { effort: effort! });
        put({ ...base(id, done, params), kind: 'agent', status, title: first ? `${label} · ${first}` : label,
          titleI18n: first ? wire('wireWork.activity.subAgentPrompt', { ...names, prompt: first }) : wire('wireWork.activity.subAgent', names),
          ...(optionsI18n ? { detailI18n: optionsI18n } : {}),
          ...headOf([prompt, [model ? `모델 ${model}` : '', effort ? `추론 ${effort}` : ''].filter(Boolean).join(' · ')].filter(Boolean).join('\n\n')) });
        return;
      }
      case 'subAgentActivity': {
        const kind = text(value.kind) ?? '';
        const agentThreadId = text(value.agentThreadId);
        if (agentThreadId) child(agentThreadId);
        const model = agentThreadId ? childModels.get(agentThreadId) : undefined;
        const agentPath = text(value.agentPath);
        const mappedKind = kind === 'interrupted' ? 'interrupted' : kind === 'completed' ? 'completed' : kind === 'started' ? 'starting' : undefined;
        // Create cards only for started events or confirmed children. Exclude the parent targeted by child messages.
        if (agentThreadId && agentThreadId !== rootThread() && agentPath !== '/root' && (kind === 'started' || agents.has(agentThreadId))) {
          // callId identifies the activity row for this card. Use the start row (`${id}:started`) unless a spawn call already supplied it.
          const placeId = kind === 'started' && !agents.get(agentThreadId)?.callId ? `${id}:started` : undefined;
          agent(agentThreadId, { ...(agentPath ? { path: agentPath } : {}), ...(mappedKind ? { state: mappedKind } : {}), ...(placeId ? { callId: placeId } : {}) }, params);
        }
        // Codex 0.160 reports spawns only via started with the spawn call ID, without collabAgentToolCall. Add kinds to avoid row ID collisions.
        const action = AGENT_KIND[kind] ?? kind;
        const actionEn = AGENT_KIND_EN[kind] ?? kind;
        const names = { action, actionEn };
        const titleI18n = !agentPath ? wire('wireWork.activity.subAgent', names)
          : model ? wire('wireWork.activity.subAgentPathModel', { ...names, agentPath: titleOf(agentPath), model }) : wire('wireWork.activity.subAgentPath', { ...names, agentPath: titleOf(agentPath) });
        put({ ...base(`${id}:${kind}`, done, params), kind: 'agent', status: kind === 'interrupted' ? 'failed' : done ? 'completed' : 'running',
          title: titleOf(`하위 에이전트 ${AGENT_KIND[kind] ?? kind} · ${text(value.agentPath) ?? ''}${model ? ` · ${model}` : ''}`), titleI18n });
        return;
      }
      case 'contextCompaction':
        put({ ...base(id, done, params), kind: 'notice', status,
          title: done ? '대화 context를 압축했어.' : '대화 context를 압축하고 있어.',
          titleI18n: wire(done ? 'wireWork.activity.compacted' : 'wireWork.activity.compacting') });
        return;
      default:
    }
  }

  function commandOutput(params: RecordValue): void {
    const id = text(params.itemId);
    const delta = text(params.delta);
    const previous = id ? entries.get(id) : undefined;
    if (!id || !delta || previous?.kind !== 'command' || previous.status !== 'running') return;
    const output = ((outputs.get(id) ?? '') + delta).slice(-DETAIL_LIMIT * 2).replace(/^[\uDC00-\uDFFF]/, '');
    outputs.set(id, output);
    const { detail: _detail, truncated: _truncated, ...rest } = previous;
    put({ ...rest, ...tailOf(output) }, true);
  }

  /** Update running commentary as fragments arrive, throttling emissions. */
  function messageDelta(params: RecordValue): void {
    const id = text(params.itemId);
    const delta = text(params.delta);
    if (!id || !delta || !commentary.has(id)) return;
    const body = ((drafts.get(id) ?? '') + delta).slice(0, DETAIL_LIMIT * 2);
    drafts.set(id, body);
    const shown = body.replace(/[\uD800-\uDBFF]$/, '').trim();
    if (!shown) return;
    put({ ...base(id, false, params), kind: 'note', status: 'running', title: titleOf(shown), ...headOf(shown), progressOnly: true }, true);
  }

  function reasoningSummary(params: RecordValue): void {
    const id = text(params.itemId);
    const delta = text(params.delta);
    const index = number(params.summaryIndex);
    if (!id || id.length > 200 || !delta || index === undefined || !Number.isInteger(index) || index < 0 || index > 100) return;
    const parts = summaries.get(id) ?? [];
    if (!summaries.has(id) && summaries.size >= 1000) return;
    parts[index] = ((parts[index] ?? '') + delta).slice(0, DETAIL_LIMIT * 2);
    summaries.set(id, parts);
    const body = summaryText(parts);
    if (body) put({ ...base(id, false, params), kind: 'reasoning', status: 'running', ...textEntry(body) }, true);
  }

  function plan(params: RecordValue): void {
    const steps = records(params.plan);
    const explanation = text(params.explanation)?.trim() ?? '';
    const finished = steps.filter(step => step.status === 'completed').length;
    const lines = steps.map(step => `${PLAN_MARK[text(step.status) ?? ''] ?? '[ ]'} ${text(step.step) ?? ''}`);
    // Plans are notifications. Mark them complete and show step progress in the title.
    put({ id: 'plan', kind: 'plan', status: 'completed', startedAt: entries.get('plan')?.startedAt ?? at(undefined),
      completedAt: at(undefined), title: titleOf(`${steps.length}단계 중 ${finished}단계 완료${explanation ? ` · ${titleOf(explanation)}` : ''}`),
      titleI18n: explanation ? wire('wireWork.activity.stepsDoneExplained', { done: finished, total: steps.length, explanation: titleOf(explanation) })
        : wire('wireWork.activity.stepsDone', { done: finished, total: steps.length }),
      ...headOf([explanation, lines.join('\n')].filter(Boolean).join('\n\n')) });
  }

  function retry(params: RecordValue): void {
    // Surface non-retried errors as request errors.
    if (params.willRetry !== true) return;
    const message = text(object(params.error)?.message)?.trim() ?? '';
    const now = at(undefined);
    put({ id: `notice:${++notices}`, kind: 'notice', status: 'completed', startedAt: now, completedAt: now,
      title: titleOf(`Codex가 다시 시도하고 있어.${message ? ` ${message}` : ''}`),
      titleI18n: message ? wire('wireWork.activity.retryingReason', { engine: 'Codex', reason: titleOf(message) }) : wire('wireWork.activity.retrying', { engine: 'Codex' }) });
  }

  function rerouted(params: RecordValue): void {
    const from = text(params.fromModel) ?? '';
    const to = text(params.toModel) ?? '';
    if (!to) return;
    const now = at(undefined);
    // Limit key arguments to the first 300 characters of the first line like titles.
    const reason = params.reason ? titleOf(json(params.reason)) : '';
    const shown = { from: titleOf(from), to: titleOf(to) };
    const titleI18n = from
      ? reason ? wire('wireWork.activity.reroutedReason', { ...shown, reason }) : wire('wireWork.activity.rerouted', shown)
      : reason ? wire('wireWork.activity.reroutedUnknownReason', { to: shown.to, reason }) : wire('wireWork.activity.reroutedUnknown', { to: shown.to });
    put({ id: `notice:${++notices}`, kind: 'notice', status: 'completed', startedAt: now, completedAt: now,
      title: titleOf(`모델이 ${from || '알 수 없는 모델'}에서 ${to}(으)로 바뀌었어.${params.reason ? ` 이유: ${json(params.reason)}` : ''}`), titleI18n });
  }

  function childThread(thread: RecordValue | undefined): void {
    const id = text(thread?.id);
    if (!thread || !id) return;
    // Accept only sources shaped as { subAgent: { thread_spawn: { parent_thread_id, agent_path } } }.
    const spawn = object(object(object(thread.source)?.subAgent)?.thread_spawn) ?? object(object(object(thread.source)?.sub_agent)?.thread_spawn);
    const parent = text(spawn?.parent_thread_id) ?? text(spawn?.parentThreadId);
    const path = text(spawn?.agent_path) ?? text(spawn?.agentPath) ?? text(thread.agentPath);
    // Thread.model and reasoningEffort are saved settings. Keep them separate from observed runtime values.
    const model = text(thread.model);
    const effort = text(thread.reasoningEffort);
    // Create cards only for confirmed descendants of this parent or known children. Supplement existing cards.
    const root = rootThread();
    if (id === root) return;
    if (!agents.has(id) && !(parent && (parent === root || agents.has(parent)))) return;
    agent(id, { ...(parent ? { parentThreadId: parent } : {}), ...(path ? { path } : {}), ...(model ? { configuredModel: model } : {}), ...(effort ? { configuredEffort: effort } : {}) }, thread);
  }

  function childTurn(threadId: string, turn: RecordValue | undefined, done: boolean): void {
    if (!done) { agent(threadId, { state: 'running' }, undefined, true); return; }
    const status = text(turn?.status);
    const message = text(object(turn?.error)?.message)?.trim();
    const error = message ? capped(message, NATIVE_ERROR_LIMIT).text : undefined;
    if (status === 'completed') agent(threadId, { state: 'completed' });
    else if (status === 'failed') agent(threadId, { state: 'failed', ...(error ? { error } : {}) });
    else if (status === 'interrupted') agent(threadId, { state: 'interrupted', ...(error ? { error } : {}) });
  }

  function childMessage(threadId: string, item: RecordValue): void {
    const phase = text(item.phase);
    const body = text(item.text)?.trim();
    if (phase === 'commentary' || !body) return;
    const { text: shown, cut } = capped(body, NATIVE_RESULT_LIMIT);
    notified.add(threadId);
    agent(threadId, { result: shown, resultTruncated: cut });
  }

  function childRerouted(threadId: string, params: RecordValue): void {
    const to = text(params.toModel);
    if (to) agent(threadId, { model: to });
  }

  function childRead(threadId: string, thread: RecordValue | undefined): void {
    if (!thread || text(thread.id) !== threadId || !agents.has(threadId)) return;
    const spawn = object(object(object(thread.source)?.subAgent)?.thread_spawn) ?? object(object(object(thread.source)?.sub_agent)?.thread_spawn);
    const parent = text(thread.parentThreadId) ?? text(spawn?.parent_thread_id) ?? text(spawn?.parentThreadId);
    const root = rootThread();
    // Ignore unconfirmed parents and parents outside this thread's known descendants.
    if (!parent || !(parent === root || agents.has(parent))) return;
    // Early reads may contain previous answers. Verify only parent and configured model and effort, leaving prompts and results unset.
    const model = text(thread.model);
    const effort = text(thread.reasoningEffort);
    agent(threadId, { ...(model ? { configuredModel: model } : {}), ...(effort ? { configuredEffort: effort } : {}), parentThreadId: parent });
  }

  function childLastTurn(threadId: string, response: unknown): void {
    if (!agents.has(threadId) || notified.has(threadId)) return;
    const data = object(response)?.data;
    const turn = Array.isArray(data) ? object(data[0]) : undefined;
    const items = Array.isArray(turn?.items) ? turn.items.map(object).filter((item): item is RecordValue => !!item) : [];
    let result: string | undefined;
    for (const item of items) {
      if (item.type !== 'agentMessage' || item.phase === 'commentary') continue;
      const body = text(item.text)?.trim();
      if (body) result = body;
    }
    if (!result) return;
    const shown = capped(result, NATIVE_RESULT_LIMIT);
    agent(threadId, { result: shown.text, resultTruncated: shown.cut });
  }

  function close(): void {
    // At parent completion mark children lacking terminal events unknown. Never infer completion or cancellation from elapsed time.
    if (!closed) {
      for (const entry of [...agents.values()]) {
        if (entry.state !== 'starting' && entry.state !== 'running') continue;
        const next: NativeAgent = { ...entry, state: 'unconfirmed' };
        agents.set(entry.id, next);
        emit({ kind: 'native-agent', agent: next });
      }
    }
    // Preserve partial commentary on failure or interruption by finalizing the text received so far.
    if (!closed) {
      for (const entry of [...entries.values()]) {
        if (entry.kind === 'note' && entry.status === 'running') {
          entries.set(entry.id, { ...entry, status: 'completed', completedAt: new Date().toISOString() });
          flush(entry.id);
        }
      }
    }
    closed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  }

  return { item, child, childThread, childTurn, childMessage, childRerouted, childRead, childLastTurn, commandOutput, messageDelta, reasoningSummary, plan, retry, rerouted, close };
}
