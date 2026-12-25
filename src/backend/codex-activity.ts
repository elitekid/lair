// Convert Codex app server notifications to per-turn activity entries.
// Use only reported events without inferring progress from elapsed time. Ignore unfamiliar display notifications without interrupting execution.
import type { Activity, NativeAgent } from '../shared/contracts';
import { isPlainSearchCommand } from '../shared/turn-outcome';
import { wire } from '../shared/i18n/wire';
import { shellDelegationMark } from './shell-delegation-check';
import type { EngineEvent } from './engine-contract';
import type { CodexCrewItem, CodexPicture, CodexProgress, CodexToolCall } from './codex-events-native';
import { browserDetailI18n, browserInputForDisplay, browserResultForDisplay } from './browser-tools';
import { appActionInputForDisplay, appToolActivityTitle } from './app-action-descriptions';
import { APP_MCP_SERVER } from './app-tool-names';

const TITLE_LIMIT = 300;
const DETAIL_LIMIT = 2000;

type RecordValue = Record<string, unknown>;
type ActivityEvent = Extract<EngineEvent, { kind: 'activity' | 'activity-dropped' | 'generated-image' | 'native-agent' }>;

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
function json(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2) ?? ''; } catch { return ''; }
}

const STATUS: Record<string, Activity['status']> = {
  inProgress: 'running', completed: 'completed', failed: 'failed', declined: 'declined', interrupted: 'failed',
};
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
  /** Codex compacts the context or did. params come from the item event. */
  compaction(id: string, done: boolean, params: RecordValue): void;
  /** Accept appFailure only for completed tools of this app that it blocked or could not run. */
  tool(call: CodexToolCall, appFailure?: AppFailureText): void;
  picture(picture: CodexPicture): void;
  /** Show an activity that native code read. */
  progress(progress: CodexProgress): void;
  /** Whether a shown command has no end yet. */
  commandRunning(): boolean;
  /** Report an activity that was left out because the turn is full. */
  dropped(): void;
  /** Ask native code for the state of a row after the wait. */
  later(row: number, wait: number): void;
  crew(item: CodexCrewItem): void;
  agent(agent: NativeAgent): void;
  plan(params: RecordValue): void;
  retry(params: RecordValue): void;
  rerouted(params: RecordValue): void;
  close(): void;
}

/** Item types whose activities native code makes. */
export const NATIVE_ITEMS: ReadonlySet<unknown> = new Set(['agentMessage', 'commandExecution', 'fileChange', 'reasoning', 'webSearch', 'imageView', 'mcpToolCall', 'dynamicToolCall', 'imageGeneration', 'collabAgentToolCall', 'subAgentActivity']);

/** Native code numbers the activities of a turn, limits them and spaces the ones of running items. */
export interface CodexRows {
  claim(id: string): number;
  due(row: number): void;
  endTexts(): void;
}

/** Parent and configured model and effort of a child from thread/read. Early reads may contain previous answers, so prompts and results stay out. */
export function childFacts(threadId: string, thread: RecordValue | undefined): { parent: string; model: string; effort: string } | undefined {
  if (!thread || text(thread.id) !== threadId) return undefined;
  const source = object(thread.source);
  const spawn = object(object(source?.subAgent)?.thread_spawn) ?? object(object(source?.sub_agent)?.thread_spawn);
  return { parent: text(thread.parentThreadId) ?? text(spawn?.parent_thread_id) ?? text(spawn?.parentThreadId) ?? '', model: text(thread.model) ?? '', effort: text(thread.reasoningEffort) ?? '' };
}

/** Last answer of a child from the last full turn of thread/turns/list. */
export function childAnswer(response: unknown): string {
  const data = object(response)?.data;
  const turn = Array.isArray(data) ? object(data[0]) : undefined;
  return records(turn?.items).filter(item => item.type === 'agentMessage' && item.phase !== 'commentary').map(item => text(item.text) ?? '').filter(body => body.trim()).at(-1) ?? '';
}

export function createCodexActivity(emit: (event: ActivityEvent) => void, native: CodexRows): CodexActivity {
  const rows: Activity[] = [];
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  let notices = 0;
  let closed = false;

  /** Show an activity at its row. */
  function show(row: number, activity: Activity): void {
    if (closed) return;
    const timer = timers.get(row);
    if (timer) { clearTimeout(timer); timers.delete(row); }
    rows[row] = activity;
    emit({ kind: 'activity', activity: { ...activity } });
  }
  function dropped(): void { if (!closed) emit({ kind: 'activity-dropped' }); }
  function later(row: number, wait: number): void {
    if (!closed) timers.set(row, setTimeout(() => { timers.delete(row); native.due(row); }, wait));
  }

  /** Show an activity made here. time gives when the item started unless an earlier state said so. */
  function put(activity: Omit<Activity, 'startedAt'>, time: () => string): void {
    if (closed) return;
    const row = native.claim(activity.id);
    if (row === -1) dropped();
    if (row < 0) return;
    const { id, ...rest } = activity;
    show(row, { id, startedAt: rows[row]?.startedAt ?? time(), ...rest });
  }

  function progress({ what, id, row, status, startedAt, completedAt, title = '', detail, truncated, titleCut, action, shown, search, exitCode, duration, paths, lines }: CodexProgress): void {
    if (closed) return;
    const text = { ...(detail ? { detail } : {}), ...(truncated ? { truncated: true } : {}) };
    if (what === 'output') {
      const { detail: _detail, truncated: _truncated, ...rest } = rows[row];
      show(row, { ...rest, ...text });
      return;
    }
    const base = { id, ...timing({ startedAt, completedAt }), kind: what, status, title };
    if (what === 'command') {
      // Classify search exceptions and shell delegation once from the original command so the UI need not parse shortened titles.
      const shellDelegation = shellDelegationMark(shown ?? '');
      show(row, { ...base, kind: what, ...(action ? { action } : {}), ...(paths.length ? { readPaths: paths } : {}), titleCut, ...(isPlainSearchCommand(search) ? { searchExempt: true } : {}),
        ...(shellDelegation ? { shellDelegation } : {}), ...text, ...(exitCode !== undefined ? { exitCode } : {}), ...(duration !== undefined ? { durationMs: Math.round(duration) } : {}) });
    } else if (what === 'note') show(row, { ...base, kind: what, ...text, progressOnly: true });
    else if (what === 'image') show(row, { ...base, kind: what, ...(paths[0] ? { imagePath: paths[0] } : {}) });
    else show(row, { ...base, kind: what, ...(lines ? { diffStat: lines } : {}), ...text });
  }

  function commandRunning(): boolean { return rows.some(row => row.kind === 'command' && row.status === 'running'); }

  /** Whether an activity read by native code has a place. Report one that is left out. */
  function seated(row: number): boolean {
    if (row === -1) dropped();
    return row >= 0;
  }
  function timing({ startedAt, completedAt }: Pick<CodexToolCall, 'startedAt' | 'completedAt'>): Pick<Activity, 'startedAt' | 'completedAt'> {
    return { startedAt: new Date(startedAt).toISOString(), ...(completedAt !== undefined ? { completedAt: new Date(completedAt).toISOString() } : {}) };
  }

  function tool(call: CodexToolCall, appFailure?: AppFailureText): void {
    if (closed || !seated(call.row)) return;
    const { id, row, dynamic, status, duration, server, tool, output } = call;
    const isBrowser = dynamic && !!tool?.startsWith('browser_');
    const name = [server ?? (isBrowser ? APP_MCP_SERVER : undefined), tool].filter(Boolean).join('.');
    const input: unknown = call.input ? JSON.parse(call.input) : undefined;
    // Store only copies of browser arguments with text, values and sensitive URLs masked.
    const args = object(input);
    // Replace only secret-store values with '***' in run_app_action copies. Reuse shownArgs for failures.
    const appShown = args && tool ? appActionInputForDisplay(tool, args) : undefined;
    const shownArgs = args && isBrowser ? browserInputForDisplay(tool!, args) ?? args : appShown ?? input;
    // For app blocks and execution failures only, combine Korean and English errors with argument summaries in one activity. Exclude external results.
    const appHead = (() => {
      // browser_evaluate uses the existing length summary without this metadata.
      if (!call.refused || !appFailure || tool === 'browser_evaluate') return undefined;
      const shownEn = args && isBrowser ? browserInputForDisplay(tool!, args, 'en') ?? args : shownArgs;
      const koResult = isBrowser ? browserResultForDisplay(appFailure.ko, tool) : appFailure.ko;
      const enResult = isBrowser ? browserResultForDisplay(appFailure.en, tool, 'en') : appFailure.en;
      const ko = headOf([json(shownArgs), koResult].filter(Boolean).join('\n\n'));
      const en = headOf([json(shownEn), enResult].filter(Boolean).join('\n\n'));
      const detailI18n = browserDetailI18n(ko.detail, en.detail);
      return { ...ko, ...(detailI18n ? { detailI18n, ...(ko.truncated || en.truncated ? { truncated: true } : {}) } : {}) };
    })();
    const head = appHead ?? headOf([json(shownArgs), isBrowser ? browserResultForDisplay(output, tool) : output].filter(Boolean).join('\n\n'));
    show(row, { id, ...timing(call), kind: 'tool', status, title: titleOf(name),
      ...appToolActivityTitle(tool, args, server ?? (dynamic ? APP_MCP_SERVER : '')), ...head,
      // English browser tool summary. Keep detail in Korean.
      ...(!appHead && args && isBrowser ? (() => {
        const shownEn = browserInputForDisplay(tool!, args, 'en') ?? args;
        const enHead = headOf([json(shownEn), browserResultForDisplay(output, tool, 'en')].filter(Boolean).join('\n\n'));
        const detailI18n = browserDetailI18n(head.detail, enHead.detail);
        // Flag truncation even when only English is truncated.
        return detailI18n ? { detailI18n, ...(enHead.truncated ? { truncated: true } : {}) } : {};
      })() : {}), ...(duration !== undefined ? { durationMs: Math.round(duration) } : {}) });
  }

  function picture(value: CodexPicture): void {
    const { id, row, status, title, path, prompt } = value;
    if (!closed && seated(row)) show(row, { id, ...timing(value), kind: 'image', status, title: title ? `그림 만듦 · ${title}` : '그림 만듦',
      titleI18n: title ? wire('wireWork.activity.imageGeneratedPrompt', { prompt: title }) : wire('wireWork.activity.imageGenerated') });
    if (value.completedAt !== undefined && status === 'completed' && path) emit({ kind: 'generated-image', path, callId: id, ...(prompt ? { prompt } : {}) });
  }

  function crew(item: CodexCrewItem): void {
    if (closed) return;
    const { id, row, status, report, action: raw, title: first, prompt, path: agentPath, model, effort } = item;
    const names = { action: (report ? AGENT_KIND : COLLAB_TOOL)[raw] ?? raw, actionEn: (report ? AGENT_KIND_EN : COLLAB_TOOL_EN)[raw] ?? raw };
    const base = { id, ...timing(item), kind: 'agent' as const, status };
    const label = `하위 에이전트 ${names.action}`;
    if (report) {
      const path = titleOf(agentPath);
      const titleI18n = !agentPath ? wire('wireWork.activity.subAgent', names)
        : model ? wire('wireWork.activity.subAgentPathModel', { ...names, agentPath: path, model }) : wire('wireWork.activity.subAgentPath', { ...names, agentPath: path });
      show(row, { ...base, title: titleOf(`${label} · ${agentPath}${model ? ` · ${model}` : ''}`), titleI18n });
      return;
    }
    // Localize details only when entirely app-generated (model and reasoning alone). Preserve text containing instructions verbatim.
    const optionsI18n = prompt || (!model && !effort) ? undefined
      : model && effort ? wire('wireWork.activity.modelEffort', { model, effort }) : model ? wire('wireWork.activity.modelOnly', { model }) : wire('wireWork.activity.effortOnly', { effort });
    show(row, { ...base, title: first ? `${label} · ${first}` : label,
      titleI18n: first ? wire('wireWork.activity.subAgentPrompt', { ...names, prompt: first }) : wire('wireWork.activity.subAgent', names),
      ...(optionsI18n ? { detailI18n: optionsI18n } : {}),
      ...headOf([prompt, [model ? `모델 ${model}` : '', effort ? `추론 ${effort}` : ''].filter(Boolean).join(' · ')].filter(Boolean).join('\n\n')) });
  }

  function agent(value: NativeAgent): void { if (!closed) emit({ kind: 'native-agent', agent: value }); }

  function compaction(id: string, done: boolean, params: RecordValue): void {
    if (!id || id.length > 200) return;
    const status = STATUS[text(object(params.item)?.status) ?? ''] ?? (done ? 'completed' : 'running');
    put({ id, ...(done ? { completedAt: at(params.completedAtMs) } : {}), kind: 'notice', status,
      title: done ? '대화 context를 압축했어.' : '대화 context를 압축하고 있어.',
      titleI18n: wire(done ? 'wireWork.activity.compacted' : 'wireWork.activity.compacting') }, () => at(done ? params.startedAtMs ?? params.completedAtMs : params.startedAtMs));
  }

  function plan(params: RecordValue): void {
    const steps = records(params.plan);
    const explanation = text(params.explanation)?.trim() ?? '';
    const finished = steps.filter(step => step.status === 'completed').length;
    const lines = steps.map(step => `${PLAN_MARK[text(step.status) ?? ''] ?? '[ ]'} ${text(step.step) ?? ''}`);
    // Plans are notifications. Mark them complete and show step progress in the title.
    put({ id: 'plan', kind: 'plan', status: 'completed',
      completedAt: at(undefined), title: titleOf(`${steps.length}단계 중 ${finished}단계 완료${explanation ? ` · ${titleOf(explanation)}` : ''}`),
      titleI18n: explanation ? wire('wireWork.activity.stepsDoneExplained', { done: finished, total: steps.length, explanation: titleOf(explanation) })
        : wire('wireWork.activity.stepsDone', { done: finished, total: steps.length }),
      ...headOf([explanation, lines.join('\n')].filter(Boolean).join('\n\n')) }, () => at(undefined));
  }

  function retry(params: RecordValue): void {
    // Surface non-retried errors as request errors.
    if (params.willRetry !== true) return;
    const message = text(object(params.error)?.message)?.trim() ?? '';
    const now = at(undefined);
    put({ id: `notice:${++notices}`, kind: 'notice', status: 'completed', completedAt: now,
      title: titleOf(`Codex가 다시 시도하고 있어.${message ? ` ${message}` : ''}`),
      titleI18n: message ? wire('wireWork.activity.retryingReason', { engine: 'Codex', reason: titleOf(message) }) : wire('wireWork.activity.retrying', { engine: 'Codex' }) }, () => now);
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
    put({ id: `notice:${++notices}`, kind: 'notice', status: 'completed', completedAt: now,
      title: titleOf(`모델이 ${from || '알 수 없는 모델'}에서 ${to}(으)로 바뀌었어.${params.reason ? ` 이유: ${json(params.reason)}` : ''}`), titleI18n }, () => now);
  }

  function close(): void {
    // Complete commentary on failure or interruption with the text received so far. Children without an end become unconfirmed, never completed or cancelled by elapsed time.
    if (!closed) native.endTexts();
    closed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  }

  return { compaction, progress, commandRunning, tool, picture, crew, agent, dropped, later, plan, retry, rerouted, close };
}
