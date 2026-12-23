// Convert Claude Code JSON stream events into per-turn activity entries.
// Show only events reported by the engine. Ignore unfamiliar messages without interrupting execution.
import type { Activity, FileChangeSummary } from '../shared/contracts';
import { wire, wireKo, type WireText } from '../shared/i18n/wire';
import { shellDelegationMark } from './shell-delegation-check';
import { ACTIVITY_LIMIT, type EngineEvent, type EngineWebEvent } from './engine-contract';
import { browserDetailI18n, browserInputForDisplay, browserResultForDisplay } from './browser-tools';
import { appActionInputForDisplay, appToolActivityTitle } from './app-action-descriptions';
import { redactProviderKeys } from './provider-accounts';

const TITLE_LIMIT = 300;
const DETAIL_LIMIT = 2000;

type RecordValue = Record<string, unknown>;
type ToolUse = { name: string; input: RecordValue; startedAt: number; provisional?: boolean; settled?: boolean };
type ActivityEvent = Extract<EngineEvent | EngineWebEvent, { kind: 'activity' | 'activity-dropped' | 'web' }>;

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function text(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
function records(value: unknown): RecordValue[] {
  return Array.isArray(value) ? value.map(object).filter((entry): entry is RecordValue => Boolean(entry)) : [];
}
function now(): string { return new Date().toISOString(); }

function titleOf(raw: string): string {
  // Mask account keys before truncating to avoid exposing partial keys, as in requests/common.ts firstLine.
  return titleOfRedacted(redactProviderKeys(raw));
}
function titleOfRedacted(value: string): string {
  const first = value.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
  const line = first.replace(/^#+\s*/, '').replace(/^\*\*(.+)\*\*$/, '$1');
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
}
/** Derive the command title and truncation flag (multiline or too long) from the same redacted string. */
function commandTitle(raw: string): Pick<Activity, 'title' | 'titleCut'> {
  const value = redactProviderKeys(raw);
  const lines = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return { title: titleOfRedacted(value), titleCut: lines.length > 1 || (lines[0]?.length ?? 0) > TITLE_LIMIT };
}
function headOf(raw: string): Pick<Activity, 'detail' | 'truncated'> {
  if (!raw) return {};
  const value = redactProviderKeys(raw);
  return value.length > DETAIL_LIMIT ? { detail: value.slice(0, DETAIL_LIMIT).replace(/[\uD800-\uDBFF]$/, ''), truncated: true } : { detail: value };
}
function tailOf(value: string): Pick<Activity, 'detail' | 'truncated'> {
  if (!value) return {};
  return value.length > DETAIL_LIMIT ? { detail: value.slice(-DETAIL_LIMIT).replace(/^[\uDC00-\uDFFF]/, ''), truncated: true } : { detail: value };
}
function json(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2) ?? ''; } catch { return ''; }
}
/** Collect text fragments from tool results. Keep only the type for images and other content. */
export function resultText(value: unknown): string {
  if (typeof value === 'string') return value;
  return records(value).map(item => text(item.text) ?? (typeof item.type === 'string' ? `[${item.type}]` : '')).filter(Boolean).join('\n');
}

/** Command tools include PowerShell on Windows. */
export const COMMAND_TOOLS = new Set(['Bash', 'PowerShell']);
/** Tools that modify files. */
export const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READ_ACTION: Record<string, Activity['action']> = { Read: 'read', Grep: 'search', Glob: 'list', LS: 'list' };
// Canonical asksUser names for questions and restart handoffs, used by src/logic/narration.ts when collapsing activity.
const ASKS_USER_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'mcp__lair_app__restart_and_continue']);

/** Target path from file tool input. */
export function fileOf(input: RecordValue): string {
  return text(input.file_path) ?? text(input.notebook_path) ?? text(input.path) ?? '';
}

/** Convert a structuredPatch hunk to unified diff text and count lines. */
function patchText(value: unknown): { diff: string; added: number; removed: number } {
  let added = 0;
  let removed = 0;
  const parts: string[] = [];
  for (const hunk of records(value)) {
    parts.push(`@@ -${String(hunk.oldStart ?? '?')},${String(hunk.oldLines ?? '?')} +${String(hunk.newStart ?? '?')},${String(hunk.newLines ?? '?')} @@`);
    if (!Array.isArray(hunk.lines)) continue;
    for (const line of hunk.lines) {
      if (typeof line !== 'string') continue;
      parts.push(line);
      if (line.startsWith('+')) added += 1;
      else if (line.startsWith('-')) removed += 1;
    }
  }
  return { diff: parts.join('\n'), added, removed };
}

/**
 * Count new file contents as additions. Sum hunks reported by Claude for each file tool call.
 * Repeated edits to one line can therefore exceed the net diff for the turn.
 */
export function fileChangeOf(tool: string, input: RecordValue, result: RecordValue | undefined):
  { path: string; created: boolean; diff: string; added: number; removed: number } | undefined {
  const path = text(result?.filePath) ?? fileOf(input);
  if (!path) return undefined;
  const created = result?.type === 'create' || (tool === 'Write' && result !== undefined && result.originalFile === null);
  if (created) {
    const content = text(result?.content) ?? text(input.content) ?? '';
    const lines = content ? content.replace(/\n$/, '').split('\n') : [];
    return { path, created, diff: lines.map(line => `+${line}`).join('\n'), added: lines.length, removed: 0 };
  }
  const patch = patchText(result?.structuredPatch);
  return { path, created: false, ...patch };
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

/**
 * Convert WebSearch and WebFetch results to web events. Observed detail formats in 2.1.287:
 * Search = { query, results: [{ tool_use_id, content: [{ title, url }] }, "summary"] }, fetch = { url, code, codeText, ... }.
 * Treat is_error including scope denial as failure with the first 200 error characters. Unreadable input or results yield no event or unknown.
 */
function webEventOf(itemId: string, name: string, input: RecordValue, block: RecordValue, detail: RecordValue | undefined): EngineWebEvent | undefined {
  const failedText = block.is_error === true ? (resultText(block.content).replace(/^Error:\s*/, '').slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') || '도구 오류') : undefined;
  if (name === 'WebSearch') {
    const query = text(input.query)?.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
    if (failedText !== undefined) return { kind: 'web', itemId, action: 'search', ...(query ? { query } : {}), status: 'failed', error: failedText };
    if (!detail || !Array.isArray(detail.results)) return { kind: 'web', itemId, action: 'search', ...(query ? { query } : {}), status: 'unknown' };
    const results: Array<{ url: string; title?: string }> = [];
    for (const group of detail.results) {
      for (const item of records(object(group)?.content)) {
        const url = text(item.url);
        if (!url) continue;
        const title = text(item.title);
        results.push({ url, ...(title ? { title } : {}) });
      }
    }
    return { kind: 'web', itemId, action: 'search', ...(query ? { query } : {}), ...(results.length ? { results } : {}), status: results.length ? 'ok' : 'empty' };
  }
  const url = text(input.url);
  if (!url) return undefined;
  if (failedText !== undefined) return { kind: 'web', itemId, action: 'open', url, status: 'failed', error: failedText };
  if (!detail) return { kind: 'web', itemId, action: 'open', url, status: 'unknown' };
  const code = typeof detail.code === 'number' && Number.isInteger(detail.code) ? detail.code : undefined;
  const finalUrl = text(detail.url);
  const base = { kind: 'web' as const, itemId, action: 'open' as const, url, ...(finalUrl && finalUrl !== url ? { finalUrl } : {}), ...(code !== undefined ? { code } : {}) };
  if (code === undefined) return { ...base, status: 'unknown' };
  if (code >= 400) return { ...base, status: 'failed', error: `${code}${text(detail.codeText) ? ` ${text(detail.codeText)}` : ''}`.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') };
  return { ...base, status: 'ok' };
}

export interface ClaudeActivity {
  /** Complete tool input from an assistant tool_use block. */
  toolUse(block: RecordValue, noteId?: string): void;
  /** Record tool start before input arrives so preceding text collapses immediately. Populate it later from toolUse. */
  toolStart(block: RecordValue, noteId?: string): void;
  /** Tool result. declined marks a call rejected by the user. */
  toolResult(block: RecordValue, detail: RecordValue | undefined, declined: boolean): void;
  thinking(id: string, done: boolean): void;
  /** Model narration preceding a tool call. */
  note(id: string, body: string): void;
  notice(title: string, titleI18n?: WireText): void;
  /** Files modified by file tools this turn (up to 100) and the omitted count. */
  changes(): { changes: FileChangeSummary[]; dropped: number };
  close(): void;
}

export function createClaudeActivity(emit: (event: ActivityEvent) => void, onFile: (path: string) => void): ClaudeActivity {
  const entries = new Map<string, Activity>();
  // settled marks tools with results. Release full input after processing and retain only name and start time.
  const uses = new Map<string, ToolUse>();
  const dropped = new Set<string>();
  const files = new Map<string, FileChangeSummary>();
  let filesDropped = 0;
  let notices = 0;
  let closed = false;

  function put(activity: Activity): void {
    if (closed) return;
    if (!entries.has(activity.id)) {
      if (dropped.has(activity.id)) return;
      if (entries.size >= ACTIVITY_LIMIT) {
        if (dropped.size < 10_000) dropped.add(activity.id);
        emit({ kind: 'activity-dropped' });
        return;
      }
    }
    // Preserve the narration ID when a tool result arrives.
    const prior = entries.get(activity.id);
    if (prior?.noteId && !activity.noteId) activity = { ...activity, noteId: prior.noteId };
    // Preserve the shell delegation flag across result updates too.
    if (prior?.shellDelegation && !activity.shellDelegation) activity = { ...activity, shellDelegation: prior.shellDelegation };
    entries.set(activity.id, activity);
    emit({ kind: 'activity', activity: { ...activity } });
  }

  function describe(name: string, input: RecordValue, state: 'running' | 'done' | 'failed' = 'running'): Pick<Activity, 'kind' | 'action' | 'title' | 'titleI18n' | 'titleCut' | 'detail' | 'truncated' | 'shellDelegation' | 'imagePath' | 'readPaths' | 'asksUser'> {
    return { ...describeBody(name, input, state), asksUser: ASKS_USER_TOOLS.has(name) };
  }

  function describeBody(name: string, input: RecordValue, state: 'running' | 'done' | 'failed'): Omit<ReturnType<typeof describe>, 'asksUser'> {
    if (COMMAND_TOOLS.has(name)) {
      const raw = text(input.command);
      const command = raw ?? name;
      // Detect shell delegation from the original engine command before title truncation.
      const shellDelegation = raw ? shellDelegationMark(raw) : undefined;
      return { kind: 'command', ...commandTitle(command), ...(shellDelegation ? { shellDelegation } : {}) };
    }
    const action = READ_ACTION[name];
    if (action) {
      const target = name === 'Read' ? fileOf(input) : [text(input.pattern), text(input.path)].filter(Boolean).join(' · ');
      // Preview images read by tools only for NUL-free paths up to 4,096 characters.
      const image = name === 'Read' && target.length <= 4096 && !target.includes('\0') && /\.(png|jpe?g|gif|webp|bmp)$/i.test(target) ? target : undefined;
      return { kind: 'command', action, ...commandTitle(target || name), ...(image ? { imagePath: image } : {}),
        ...(name === 'Read' && target && target.length <= 4096 ? { readPaths: [target] } : {}) };
    }
    if (FILE_TOOLS.has(name)) {
      const file = fileOf(input);
      return { kind: 'file-change', title: titleOf(file || name) };
    }
    if (name === 'WebSearch') return { kind: 'web-search', title: titleOf(text(input.query) ?? '') };
    if (name === 'WebFetch') return { kind: 'web-search', title: titleOf(text(input.url) ?? '') };
    if (name === 'Task' || name === 'Agent') {
      const prompt = text(input.prompt) ?? '';
      return { kind: 'agent', title: titleOf(text(input.description) ?? prompt ?? name), ...headOf(prompt) };
    }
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

  function toolUse(block: RecordValue, noteId?: string): void {
    const id = text(block.id);
    const name = text(block.name);
    if (!id || id.length > 200 || !name) return;
    const known = uses.get(id);
    if (known && !known.provisional) return;
    const input = object(block.input) ?? {};
    const startedAt = known?.startedAt ?? Date.now();
    if (known || uses.size < 10_000) uses.set(id, { name, input, startedAt });
    put({ id, status: 'running', startedAt: new Date(startedAt).toISOString(), ...(noteId ? { noteId } : {}), ...describe(name, input) });
  }

  function toolStart(block: RecordValue, noteId?: string): void {
    const id = text(block.id);
    const name = text(block.name);
    if (!id || id.length > 200 || !name || uses.has(id) || uses.size >= 10_000) return;
    const startedAt = Date.now();
    uses.set(id, { name, input: {}, startedAt, provisional: true });
    // Use a neutral tool-type title until toolUse input or results arrive.
    // narration.ts uses asksUser to preserve text before questions and restarts. Distinguish neutral titles for older records without that field.
    const { kind, action, asksUser, title, titleI18n } = describe(name, {});
    const [label, labelEn] = name === 'AskUserQuestion' ? ['질문', 'Question'] : name === 'mcp__lair_app__restart_and_continue' ? ['새로 시작 예약', 'Fresh start']
      : name === 'TodoWrite' ? ['할 일', 'Task'] : kind === 'command' ? ['명령', 'Command'] : kind === 'file-change' ? ['파일 변경', 'File change']
      : kind === 'web-search' ? ['웹 검색', 'Web search'] : kind === 'agent' ? ['위임', 'Delegation'] : kind === 'plan' ? ['계획', 'Plan'] : ['도구', 'Tool'];
    // Pass kindEn via a variable to avoid excess property checks. Only the English table uses this extra argument.
    const preparing = { kind: label, kindEn: labelEn };
    put({ id, status: 'running', startedAt: new Date(startedAt).toISOString(), ...(noteId ? { noteId } : {}), kind, ...(action ? { action } : {}), asksUser, title: `${label} 준비 중`,
      titleI18n: wire('wireWork.activity.preparing', preparing), ...(kind === 'tool' && !asksUser && titleI18n ? { title, titleI18n } : {}) });
  }

  function toolResult(block: RecordValue, detail: RecordValue | undefined, declined: boolean): void {
    const id = text(block.tool_use_id);
    const use = id ? uses.get(id) : undefined;
    if (!id || !use || use.settled) return;
    try { settleTool(id, use, block, detail, declined); }
    finally { uses.set(id, { name: use.name, input: {}, startedAt: use.startedAt, settled: true }); }
  }

  function settleTool(id: string, use: ToolUse, block: RecordValue, detail: RecordValue | undefined, declined: boolean): void {
    const failed = block.is_error === true;
    if (use.name === 'WebSearch' || use.name === 'WebFetch') {
      const web = webEventOf(id, use.name, use.input, block, detail);
      if (web) emit(web);
    }
    const status: Activity['status'] = declined ? 'declined' : failed ? 'failed' : 'completed';
    const base = { id, status, startedAt: new Date(use.startedAt).toISOString(), completedAt: now(), durationMs: Math.max(0, Date.now() - use.startedAt) };
    const described = describe(use.name, use.input, declined || failed ? 'failed' : 'done');
    // Redact URLs in stored browser results. Preserve the original result sent to the model.
    const output = use.name.startsWith('mcp__lair_app__browser_') ? browserResultForDisplay(resultText(block.content), use.name) : resultText(block.content);
    if (COMMAND_TOOLS.has(use.name)) {
      const shown = detail && (typeof detail.stdout === 'string' || typeof detail.stderr === 'string')
        ? [text(detail.stdout) ?? '', text(detail.stderr) ?? ''].filter(Boolean).join('\n') : output;
      put({ ...base, ...described, ...tailOf(shown) });
      return;
    }
    if (FILE_TOOLS.has(use.name)) {
      const change = !failed && !declined ? fileChangeOf(use.name, use.input, detail) : undefined;
      if (change) {
        onFile(change.path);
        const prior = files.get(change.path);
        if (prior) { prior.added += change.added; prior.removed += change.removed; }
        else if (files.size < 100) files.set(change.path, { path: change.path, kind: change.created ? 'added' : 'modified', added: change.added, removed: change.removed });
        else filesDropped += 1;
        put({ ...base, ...described, ...(change.diff ? { diffStat: { added: change.added, removed: change.removed } } : {}), ...headOf(change.diff) });
      } else put({ ...base, ...described, ...headOf(output) });
      return;
    }
    // Omit English delegation acknowledgments from expanded details. Keep failures and denials verbatim. The delegation card shows results.
    if (described.action || (use.name === 'mcp__lair_app__delegate' && status === 'completed')) { put({ ...base, ...described }); return; }
    if (described.kind === 'plan' || described.kind === 'web-search') { put({ ...base, ...described }); return; }
    const body = [described.detail ?? '', output].filter(Boolean).join('\n\n');
    const { detail: _detail, truncated: _truncated, ...rest } = described;
    put({ ...base, ...rest, ...headOf(body), ...(use.name.startsWith('mcp__lair_app__browser_') ? browserI18n(use.name, use.input, resultText(block.content)) : {}) });
  }

  function thinking(id: string, done: boolean): void {
    const prior = entries.get(id);
    if (done && !prior) return;
    // Show only whether reasoning is active. Omit its contents.
    put({ id, kind: 'reasoning', status: done ? 'completed' : 'running', title: '생각 정리', titleI18n: wire('wireWork.activity.thinking'), startedAt: prior?.startedAt ?? now(), ...(done ? { completedAt: now() } : {}) });
  }

  function note(id: string, body: string): void {
    const value = body.trim();
    if (!value) return;
    const at = now();
    put({ id, kind: 'note', status: 'completed', title: titleOf(value), ...headOf(value), startedAt: entries.get(id)?.startedAt ?? at, completedAt: at });
  }

  function notice(title: string, titleI18n?: WireText): void {
    const at = now();
    put({ id: `notice:${++notices}`, kind: 'notice', status: 'completed', startedAt: at, completedAt: at, title: titleOf(title), ...(titleI18n ? { titleI18n } : {}) });
  }

  function changes(): { changes: FileChangeSummary[]; dropped: number } {
    return { changes: [...files.values()].map(change => ({ ...change })), dropped: filesDropped };
  }

  function close(): void { closed = true; }

  return { toolUse, toolStart, toolResult, thinking, note, notice, changes, close };
}
