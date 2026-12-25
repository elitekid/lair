// Convert Claude Code JSON stream events into per-turn activity entries.
// Show only events reported by the engine. Ignore unfamiliar messages without interrupting execution.
import type { Activity } from '../shared/contracts';
import { wire, wireKo, type WireText } from '../shared/i18n/wire';
import { shellDelegationMark } from './shell-delegation-check';
import type { EngineEvent } from './engine-contract';
import type { ClaudeToolCall } from './engine-events-native';
import { browserDetailI18n, browserInputForDisplay, browserResultForDisplay } from './browser-tools';
import { appActionInputForDisplay, appToolActivityTitle } from './app-action-descriptions';
import { redactProviderKeys } from './provider-accounts';

const TITLE_LIMIT = 300;
const DETAIL_LIMIT = 2000;

type RecordValue = Record<string, unknown>;
type ActivityEvent = Extract<EngineEvent, { kind: 'activity' | 'activity-dropped' }>;

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function text(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
function records(value: unknown): RecordValue[] {
  return Array.isArray(value) ? value.map(object).filter((entry): entry is RecordValue => Boolean(entry)) : [];
}

function titleOf(raw: string): string {
  // Mask account keys before truncating to avoid exposing partial keys, as in requests/common.ts firstLine.
  const first = redactProviderKeys(raw).split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
  const line = first.replace(/^#+\s*/, '').replace(/^\*\*(.+)\*\*$/, '$1');
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
}
function headOf(raw: string): Pick<Activity, 'detail' | 'truncated'> {
  if (!raw) return {};
  const value = redactProviderKeys(raw);
  return value.length > DETAIL_LIMIT ? { detail: value.slice(0, DETAIL_LIMIT).replace(/[\uD800-\uDBFF]$/, ''), truncated: true } : { detail: value };
}
function json(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2) ?? ''; } catch { return ''; }
}

/** Command tools include PowerShell on Windows. */
export const COMMAND_TOOLS = new Set(['Bash', 'PowerShell']);
/** Tools that modify files. */
export const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// Canonical asksUser names for questions and restart handoffs, used by src/logic/narration.ts when collapsing activity.
const ASKS_USER_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'mcp__lair_app__restart_and_continue']);

/** Target path from file tool input. */
export function fileOf(input: RecordValue): string {
  return text(input.file_path) ?? text(input.notebook_path) ?? text(input.path) ?? '';
}

/**
 * Build proposed changes for approval from tool input before the engine applies them.
 * detailsI18n preserves the order of literal and localized fragments. details renders the same list in Korean.
 */
export function proposedChangeParts(tool: string, input: RecordValue): Array<string | WireText> {
  const path = fileOf(input);
  const plus = (value: string) => value.split('\n').map(line => `+${line}`).join('\n');
  const minus = (value: string) => value.split('\n').map(line => `-${line}`).join('\n');
  const all = (replace: unknown): WireText[] => replace === true ? [wire('wireExtra.approval.allMatches')] : [];
  if (tool === 'Write') return [`${path}\n`, wire('wireExtra.approval.fileWrite'), `\n${plus(text(input.content) ?? '')}`];
  if (tool === 'Edit') return [`${path}\n`, wire('wireExtra.approval.edit'), ...all(input.replace_all), `\n${minus(text(input.old_string) ?? '')}\n${plus(text(input.new_string) ?? '')}`];
  if (tool === 'MultiEdit') {
    return [`${path}\n`, ...records(input.edits).flatMap((edit, index) => [...(index ? ['\n\n'] : []), wire('wireExtra.approval.editNth', { n: index + 1 }),
      ...all(edit.replace_all), `\n${minus(text(edit.old_string) ?? '')}\n${plus(text(edit.new_string) ?? '')}`])];
  }
  if (tool === 'NotebookEdit') {
    const mode = text(input.edit_mode);
    return [`${path}\n`, mode ? wire('wireExtra.approval.notebookCell', { mode }) : wire('wireExtra.approval.notebookEdit'),
      `${input.cell_id ? ` · ${String(input.cell_id)}` : ''}\n${plus(text(input.new_source) ?? '')}`];
  }
  return [`${path}\n${json(input)}`];
}

/** Render proposedChangeParts in Korean for legacy approval details and phone clients. */
export function proposedChange(tool: string, input: RecordValue): string {
  return proposedChangeParts(tool, input).map(part => typeof part === 'string' ? part : wireKo(part)).join('');
}

/** Activity kind and action of a tool whose title native code makes. */
const SHAPE: Record<Exclude<ClaudeToolCall['shape'], 'label'>, Pick<Activity, 'kind' | 'action'>> = {
  command: { kind: 'command' }, read: { kind: 'command', action: 'read' }, search: { kind: 'command', action: 'search' }, list: { kind: 'command', action: 'list' },
  file: { kind: 'file-change' }, web: { kind: 'web-search' }, agent: { kind: 'agent' },
};

export interface ClaudeActivity {
  /** A tool call began, got its input or ended. Its row appears before the input so that preceding text collapses immediately. */
  tool(call: ClaudeToolCall): void;
  thinking(id: string, done: boolean, row: number): void;
  /** Model narration preceding a tool call. */
  note(id: string, note: { title: string; detail: string; truncated: boolean }, row: number): void;
  notice(title: string, titleI18n?: WireText): void;
  close(): void;
}

/** What a later state of a shown activity needs again. A labelled tool gets its result with its name and input. */
interface Row { since: number; noteId?: string; name?: string; input?: RecordValue; shellDelegation?: Activity['shellDelegation'] }

/** Native code decides which activities the turn shows and numbers them. nextNotice does so for a notice (0 when the turn is full). */
export function createClaudeActivity(emit: (event: ActivityEvent) => void, onFile: (path: string) => void, nextNotice: () => number): ClaudeActivity {
  const rows: Row[] = [];
  let closed = false;

  function put(activity: Activity): void { emit({ kind: 'activity', activity }); }
  /** Whether to show an activity. Report one that is left out. */
  function seated(row: number): boolean {
    if (closed) return false;
    if (row === -1) emit({ kind: 'activity-dropped' });
    return row >= 0;
  }

  /** Title and detail of a tool that needs labels or its whole input. */
  function describe(name: string, input: RecordValue): Pick<Activity, 'kind' | 'title' | 'titleI18n' | 'detail' | 'detailI18n' | 'truncated' | 'asksUser'> {
    return { ...describeBody(name, input), asksUser: ASKS_USER_TOOLS.has(name) };
  }

  function describeBody(name: string, input: RecordValue): Omit<ReturnType<typeof describe>, 'asksUser'> {
    if (name === 'TodoWrite') {
      const todos = records(input.todos);
      const done = todos.filter(todo => todo.status === 'completed').length;
      const mark: Record<string, string> = { completed: '[x]', in_progress: '[>]', pending: '[ ]' };
      return { kind: 'plan', title: `${todos.length}단계 중 ${done}단계 완료`, titleI18n: wire('wireWork.activity.stepsDone', { done, total: todos.length }),
        ...headOf(todos.map(todo => `${mark[text(todo.status) ?? ''] ?? '[ ]'} ${text(todo.content) ?? ''}`).join('\n')) };
    }
    if (name === 'TaskCreate') {
      const subject = text(input.subject) ?? text(input.description) ?? '';
      return { kind: 'plan', title: titleOf(`할 일 추가 · ${subject}`), titleI18n: wire('wireWork.activity.taskAdd', { text: titleOf(subject) }) };
    }
    if (name === 'TaskUpdate') {
      const change = `${String(input.taskId ?? '')}${input.status ? ` → ${String(input.status)}` : ''}`;
      return { kind: 'plan', title: titleOf(`할 일 갱신 · ${change}`), titleI18n: wire('wireWork.activity.taskUpdate', { text: titleOf(change) }) };
    }
    // Label question tools with the first question.
    if (name === 'AskUserQuestion') {
      const first = Array.isArray(input.questions) ? object(input.questions[0]) : undefined;
      const question = text(first?.question) ?? '';
      return { kind: 'tool', title: titleOf(`질문 · ${question}`), titleI18n: wire('wireWork.activity.question', { text: titleOf(question) }) };
    }
    // Label app delegation tools with the assigned task.
    if (name === 'mcp__lair_app__delegate') {
      // Command delegations lack task. Show the description or first command line and omit the full command, as in grok-acp.ts.
      if (text(input.mode) === 'command') {
        const label = ((text(input.description)?.trim() || text(input.command)?.trim() || '').split('\n')[0] ?? '').trim();
        return { kind: 'agent', title: titleOf(/* i18n-keep: original recorded title, UI uses titleI18n */ `위임 맡김 · 명령 · ${label}`), titleI18n: wire('wireWork.activity.delegatedCommand', { text: titleOf(label) }) };
      }
      const task = text(input.task) ?? '';
      const taskLine = task.split('\n')[0];
      return { kind: 'agent', title: titleOf(`위임 맡김 · ${taskLine}`), titleI18n: wire('wireWork.activity.delegated', { text: titleOf(taskLine) }), ...headOf(task) };
    }
    // Label restart-and-continue calls with the reason or first line of the next instruction.
    if (name === 'mcp__lair_app__restart_and_continue') {
      const next = text(input.next) ?? '';
      const reason = text(input.reason)?.trim();
      const why = reason || next.trim().split('\n')[0];
      return { kind: 'tool', title: titleOf(`새로 시작 예약 · ${why}`), titleI18n: wire('wireWork.activity.restartScheduled', { text: titleOf(why) }), ...headOf(next) };
    }
    const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
    // Store only browser input copies with text, values and sensitive URLs masked.
    // Keep a copy of run_app_action input replacing only secret-store values with '***'.
    return { kind: 'tool', title: titleOf(mcp ? `${mcp[1]}.${mcp[2]}` : name), ...appToolActivityTitle(name, input), ...headOf(json(browserInputForDisplay(name, input) ?? appActionInputForDisplay(name, input) ?? input)), ...browserI18n(name, input) };
  }

  /** Apply the same joining and truncation to English browser summaries. Keep detail in Korean. */
  function browserI18n(name: string, input: RecordValue, result?: string): Pick<Activity, 'detailI18n' | 'truncated'> {
    const shown = browserInputForDisplay(name, input, 'en');
    if (!shown) return {};
    // Track English truncation separately so it triggers the flag even when Korean fits.
    let enCut = false;
    const head = (value: string, en: boolean) => { const part = headOf(value); if (en && part.truncated) enCut = true; return part.detail; };
    const joined = (input: unknown, output: string | undefined, en: boolean) => head([head(json(input), en) ?? '', output ?? ''].filter(Boolean).join('\n\n'), en);
    const ko = result === undefined ? head(json(browserInputForDisplay(name, input)), false) : joined(browserInputForDisplay(name, input), browserResultForDisplay(result, name), false);
    const en = result === undefined ? head(json(shown), true) : joined(shown, browserResultForDisplay(result, name, 'en'), true);
    const detailI18n = browserDetailI18n(ko, en);
    return detailI18n ? { detailI18n, ...(enCut ? { truncated: true } : {}) } : {};
  }

  function tool(call: ClaudeToolCall): void {
    const { id, state, change } = call;
    if (change) onFile(change.path);
    if (!seated(call.row)) return;
    const at = Date.now();
    const row = rows[call.row] ??= { since: at };
    const startedAt = new Date(row.since).toISOString();
    if (state === 'preparing' || state === 'running') {
      row.noteId = `note:${call.messageId}`;
      if (call.shape === 'label') { row.name = call.name ?? ''; row.input = inputOf(call.input); }
      // Detect shell delegation from the original engine command before title truncation.
      if (call.command) row.shellDelegation = shellDelegationMark(call.command);
      put({ id, status: 'running', startedAt, noteId: row.noteId, ...(state === 'preparing' ? preparing(call) : call.shape === 'label' ? describe(row.name ?? '', row.input ?? {}) : shown(call, row)) });
      return;
    }
    put({ id, status: state, startedAt, completedAt: new Date(at).toISOString(), durationMs: Math.max(0, at - row.since), ...(row.noteId ? { noteId: row.noteId } : {}),
      ...(call.shape === 'label' ? answered(row.name ?? '', row.input ?? {}, state, call.output ?? '') : shown(call, row)),
      ...(change?.counted ? { diffStat: { added: change.added, removed: change.removed } } : {}) });
    row.input = undefined;
  }

  /** What native code says about a call. */
  function shown(call: ClaudeToolCall, { shellDelegation }: Row): Pick<Activity, 'kind' | 'action' | 'title' | 'titleCut' | 'detail' | 'truncated' | 'shellDelegation' | 'imagePath' | 'readPaths' | 'asksUser'> {
    const kind = SHAPE[call.shape as keyof typeof SHAPE];
    return { ...kind, title: call.title, ...(kind.kind === 'command' ? { titleCut: call.titleCut } : {}), ...(call.detail ? { detail: call.detail } : {}), ...(call.truncated ? { truncated: true } : {}),
      ...(shellDelegation ? { shellDelegation } : {}), ...(call.image ? { imagePath: call.path } : {}), ...(call.path !== undefined ? { readPaths: [call.path] } : {}), asksUser: false };
  }

  /** A labelled tool with its result. */
  function answered(name: string, input: RecordValue, state: 'completed' | 'failed' | 'declined', output: string): ReturnType<typeof describe> {
    const described = describe(name, input);
    // Omit English delegation acknowledgments from expanded details. Keep failures and denials verbatim. The delegation card shows results.
    if (described.kind === 'plan' || (name === 'mcp__lair_app__delegate' && state === 'completed')) return described;
    const browser = name.startsWith('mcp__lair_app__browser_');
    // Redact URLs in stored browser results. Preserve the original result sent to the model.
    const body = [described.detail ?? '', browser ? browserResultForDisplay(output, name) : output].filter(Boolean).join('\n\n');
    const { detail: _detail, truncated: _truncated, ...rest } = described;
    return { ...rest, ...headOf(body), ...(browser ? browserI18n(name, input, output) : {}) };
  }

  function inputOf(value: string | undefined): RecordValue { return value ? object(JSON.parse(value)) ?? {} : {}; }

  /** A neutral tool-type title until input or results arrive. */
  function preparing(call: ClaudeToolCall): Pick<Activity, 'kind' | 'action' | 'asksUser' | 'title' | 'titleI18n'> {
    const name = call.name ?? '';
    // narration.ts uses asksUser to preserve text before questions and restarts. Distinguish neutral titles for older records without that field.
    const { kind, action, asksUser, title, titleI18n }: Partial<Activity> & Pick<Activity, 'kind'> = call.shape === 'label' ? describe(name, {}) : { ...SHAPE[call.shape], asksUser: false };
    const [label, labelEn] = name === 'AskUserQuestion' ? ['질문', 'Question'] : name === 'mcp__lair_app__restart_and_continue' ? ['새로 시작 예약', 'Fresh start']
      : name === 'TodoWrite' ? ['할 일', 'Task'] : kind === 'command' ? ['명령', 'Command'] : kind === 'file-change' ? ['파일 변경', 'File change']
      : kind === 'web-search' ? ['웹 검색', 'Web search'] : kind === 'agent' ? ['위임', 'Delegation'] : kind === 'plan' ? ['계획', 'Plan'] : ['도구', 'Tool'];
    // Pass kindEn via a variable to avoid excess property checks. Only the English table uses this extra argument.
    const words = { kind: label, kindEn: labelEn };
    return { kind, ...(action ? { action } : {}), asksUser, title: `${label} 준비 중`,
      titleI18n: wire('wireWork.activity.preparing', words), ...(kind === 'tool' && !asksUser && title && titleI18n ? { title, titleI18n } : {}) };
  }

  function thinking(id: string, done: boolean, row: number): void {
    if (!seated(row)) return;
    const at = Date.now();
    const { since } = rows[row] ??= { since: at };
    // Show only whether reasoning is active. Omit its contents.
    put({ id, kind: 'reasoning', status: done ? 'completed' : 'running', title: '생각 정리', titleI18n: wire('wireWork.activity.thinking'), startedAt: new Date(since).toISOString(), ...(done ? { completedAt: new Date(at).toISOString() } : {}) });
  }

  function note(id: string, { title, detail, truncated }: { title: string; detail: string; truncated: boolean }, row: number): void {
    if (!seated(row)) return;
    const at = Date.now();
    const { since } = rows[row] ??= { since: at };
    put({ id, kind: 'note', status: 'completed', title, detail, ...(truncated ? { truncated } : {}), startedAt: new Date(since).toISOString(), completedAt: new Date(at).toISOString() });
  }

  function notice(title: string, titleI18n?: WireText): void {
    if (closed) return;
    const number = nextNotice();
    if (!number) { emit({ kind: 'activity-dropped' }); return; }
    const at = new Date().toISOString();
    put({ id: `notice:${number}`, kind: 'notice', status: 'completed', startedAt: at, completedAt: at, title: titleOf(title), ...(titleI18n ? { titleI18n } : {}) });
  }

  function close(): void { closed = true; }

  return { tool, thinking, note, notice, close };
}
