// Grok ACP runner. Start `grok agent --no-leader stdio` per request, create or resume a session over JSON-RPC,
// stream replies and progress, and route permission prompts to app approvals. Terminate the process group when the request ends.
import { wire, WireError, wireKo, type WireText } from '../shared/i18n/wire';
import { wireReason } from './wire-reason';
import { spawn } from 'node:child_process';
import { spawnEngine } from './engine-children';
import { acpDisplay, acpOutput, rpcReader } from './engine-rpc-native';
import { engineEvents, type AcpBatch, type AcpTool } from './engine-events-native';
import { stdinGone } from './engine-command';
import { systemTaskkillPath } from './windows-system';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { EngineFailure, ExecutionUnknownError, ThreadLostError, type EngineApproval, type EngineWebEvent, type EngineInput,
  type EngineResult } from './engine-contract';
import type { Activity, FailureCause, FailureKind, Usage } from '../shared/contracts';
import { appInstructions } from '../logic/app-instructions';
import { engineText, ENGINE_TEXT } from '../shared/engine-text';
import { MORE_ENGINE_TEXT } from '../shared/engine-text-more';
import { appRulesText } from './app-rules-delivery';
import { GROK_APP_TEXT } from '../shared/engine-text-browser';
import { t as settingsText } from '../shared/i18n/settings-ai';
import { withinPath } from './path-compare';
import { shellDelegationMark } from './shell-delegation-check';
import { grepStartFailure, grokAsks, isGrepTool } from './grok-home';
import { redactProviderKeys, stderrDiagnosticTail } from './provider-accounts';
import { grokLimitTextWindows } from './limits';
import { startAppMcpHttp, type AppMcpHttp } from './app-mcp-http';
import { browserDetailI18n, browserInputForDisplay, browserResultForDisplay } from './browser-tools';
import { appToolActivityTitle } from './app-action-descriptions';
import { PendingCalls } from './rpc-pending';
import { acpImageBlocks, attachmentNotice } from './engine-images';
import { APP_MCP_SERVER } from './app-tool-names';

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL = /^[a-z\d][a-z\d._:/[\]-]{0,127}$/i;
const INIT_TIMEOUT = 30_000;
const SESSION_TIMEOUT = 60_000;
/** Time to wait for Grok to confirm completion after sending a stop. */
const CANCEL_GRACE = 5_000;
const MAX_LINE = 16 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;
const MAX_DETAIL = 60_000;
const MAX_TITLE = 300;
/** App tool server name. Grok calls tools as lair_app__<name>. */
const APP_SERVER = APP_MCP_SERVER;
const APP_DETAIL_LIMIT = 2000;
const MAX_FAILURE = 300;
// Preparation title arguments. Only the English catalog uses kindEn, which falls outside the key argument shape. Avoid passing an object literal directly.
const PREPARING_DELEGATION = { kind: '위임', kindEn: 'Delegation' };
const PREPARING_RESTART = { kind: '새로 시작 예약', kindEn: 'Fresh start' };
/** Grok cost unit. One USD equals 10^10 ticks (costUSD and total_cost_usd_ticks in the headless mode examples). */
const TICKS_PER_USD = 1e10;

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function text(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
function count(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0; }
/** For empty RPC messages, localize a brief error with the code and redacted data. Preserve rpcMessage so diagnostics cannot trigger lost-thread detection. */
function emptyRpcError(error: RecordValue): WireError {
  const data = error.data === undefined ? '' : redactProviderKeys(typeof error.data === 'string' ? error.data : JSON.stringify(error.data) ?? '').replace(/\s+/g, ' ').slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
  const code = String(error.code ?? '-');
  return new WireError(wire('wireEngine.grok.rpcEmpty', { code, data: data ? ` ${data}` : '' }), `grok 오류(코드 ${code})${data ? ` ${data}` : ''}`);
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function clip(value: string, limit: number): { value: string; truncated: boolean } {
  return value.length > limit ? { value: `${value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')}…`, truncated: true } : { value, truncated: false };
}
export function notSentError(): Error { return Object.assign(new Error('보내기 전에 중지했어. Grok에 보내지 않았어.'), { name: 'AbortError', i18n: wire('wireEngine.stop.notSent', { engine: 'Grok' }) }); }
function stoppedError(): Error { return Object.assign(new Error('Grok이 실행 중단을 확인했어.'), { name: 'AbortError', i18n: wire('wireEngine.stop.confirmed', { engine: 'Grok' }) }); }
function within(root: string, path: string): boolean { return withinPath(root, path); }
/** Strip Grok's trailing hook description (" — hook '…' asks: …") from permission titles. */
function plainTitle(value: string | undefined): string | undefined {
  return value?.replace(/\s+—\s+hook '[^']*' asks:.*$/s, '').trim() || undefined;
}

/** Text in an app MCP completion event's rawOutput. Observed shape is { type 'MCP', output { OkayOutput text } }. Accept other text values because the failure shape is unconfirmed. */
function mcpOutputText(raw: RecordValue): string | undefined {
  const out = raw.output;
  if (typeof out === 'string') return out;
  const inner = object(out);
  if (inner) for (const value of Object.values(inner)) if (typeof value === 'string' && value.trim()) return value;
  return text(raw.error) ?? text(object(raw.error)?.message);
}

export function failureOf(reason: string): FailureKind {
  if (/not authenticated|not signed in|unauthori[sz]ed|\b401\b|log ?in required|sign in/i.test(reason)) return 'auth';
  if (/rate.?limit|usage limit|quota|credits|\b429\b|too many requests|limit reached/i.test(reason)) return 'usage-limit';
  if (/context (window|length)|too long|maximum context|token limit/i.test(reason)) return 'context-window';
  if (/overloaded|capacity|temporar|try again|\b5\d\d\b|timed? ?out|unavailable/i.test(reason)) return 'retry-later';
  return 'other';
}

/** Detect overload from overloaded, 529 or capacity in the text. */
export function causeOf(reason: string): FailureCause | undefined {
  return failureOf(reason) === 'retry-later' && /overloaded|\b529\b|capacity/i.test(reason) ? 'overloaded' : undefined;
}

/** Display projection of a native tool snapshot. */
interface ToolState {
  name?: string;
  title?: string;
  rawInput?: RecordValue;
  status?: string;
  path?: string;
  diff?: { oldText: string; newText: string };
  /** Grok's per-edit changes (diff _meta.details). Use for line counts and details when present. */
  hunks?: { oldString: string; newString: string; line?: number }[];
  output?: string;
  /** Text from rawOutput on app MCP tool completion. */
  mcpOutput?: string;
  exitCode?: number;
  /** Redacted ripgrep startup or runtime error line from a grep update. Append to activity detail. */
  grepIssue?: string;
  /** Web search call (search kind with WebSearch variant or a search/open rawOutput.action). action comes from rawOutput.action on completion. */
  web?: { action?: RecordValue };
  startedAt: string;
  declined: boolean;
}

function toolState(t: AcpTool): ToolState {
  const action = t.fetch ? { type: 'web_fetch', ...(t.url ? { url: t.url } : {}), ...(t.http ? { status_code: Number(t.http) } : {}),
    ...(t.landed ? { final_url: t.landed } : {}) } : t.action ? JSON.parse(t.action) : undefined;
  return {
    startedAt: new Date(t.started).toISOString(), name: t.named ? t.name : undefined, status: t.status,
    title: t.titled ? t.title : undefined, rawInput: t.raw ? JSON.parse(t.raw) : undefined, path: t.path || undefined,
    diff: t.diff ? JSON.parse(t.diff) : undefined, hunks: t.hunks ? JSON.parse(t.hunks) : undefined, output: t.output || undefined,
    mcpOutput: t.mcp ? JSON.parse(t.mcp) : undefined, exitCode: t.exitCode ? Number(t.exitCode) : undefined,
    web: t.web ? { action } : undefined, grepIssue: t.grep, declined: t.declined,
  };
}

function edits(state: ToolState) {
  return state.hunks?.map(h => ({ before: h.oldString, after: h.newString }))
    ?? (state.diff ? [{ before: state.diff.oldText, after: state.diff.newText }] : []);
}

/** File change approval content in the Claude adapter format (path, description and +/- lines). */
function proposedChange(path: string, raw: RecordValue, diff: ToolState['diff']): { details: string; detailsI18n: Array<string | WireText> } {
  const plus = (value: string) => value.split('\n').map(line => `+${line}`).join('\n');
  const minus = (value: string) => value.split('\n').map(line => `-${line}`).join('\n');
  const variant = text(raw.variant);
  // Ordered raw and localizable segments rendered in the current language. details renders the same list in Korean for older clients.
  let parts: Array<string | WireText>;
  if (variant === 'Write' || (text(raw.content) !== undefined && text(raw.old_string) === undefined)) {
    parts = [`${path}\n`, wire('wireExtra.approval.fileWrite'), `\n${plus(text(raw.content) ?? diff?.newText ?? '')}`];
  } else {
    const oldText = text(raw.old_string) ?? diff?.oldText ?? '';
    const newText = text(raw.new_string) ?? diff?.newText ?? '';
    parts = [`${path}\n`, wire('wireExtra.approval.edit'), ...(raw.replace_all === true ? [wire('wireExtra.approval.allMatches')] : []),
      `\n${oldText ? `${minus(oldText)}\n` : ''}${plus(newText)}`];
  }
  return { details: parts.map(part => typeof part === 'string' ? part : wireKo(part)).join(''), detailsI18n: parts };
}

/**
 * Convert completed searches to web events. Grok 1.0.46 reports rawOutput.action as { type: 'search', query, sources: [{ type: 'url', url }] }
 * or { type: 'open_page', url }, without titles or excerpts. Map failed calls to failed with up to 200 output characters if available.
 */
function webEventOf(itemId: string, failed: boolean, action: RecordValue | undefined, output: string | undefined): EngineWebEvent {
  const error = failed ? (output?.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') || undefined) : undefined;
  if (text(action?.type) === 'web_fetch') {
    // web_fetch reports completed even for missing pages, with only status_code indicating 404. Never use the response body as error text.
    const url = text(action?.url);
    const finalUrl = text(action?.final_url);
    const code = typeof action?.status_code === 'number' ? action.status_code : undefined;
    const bad = failed || (code !== undefined && code >= 400);
    return { kind: 'web', itemId, action: 'open', ...(url ? { url } : {}), ...(finalUrl ? { finalUrl } : {}),
      status: bad ? 'failed' : code !== undefined && code < 400 ? 'ok' : 'unknown', ...(code !== undefined ? { code } : {}),
      ...(bad ? { error: code !== undefined && code >= 400 ? `HTTP ${code}` : error } : {}) } as EngineWebEvent;
  }
  if (text(action?.type) === 'open_page') {
    const url = text(action?.url);
    return { kind: 'web', itemId, action: 'open', ...(url ? { url } : {}), status: failed ? 'failed' : 'ok', ...(error ? { error } : {}) };
  }
  const query = text(action?.query)?.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
  const results = (Array.isArray(action?.sources) ? action.sources : []).map(object).map(source => text(source?.url)).filter((url): url is string => Boolean(url)).map(url => ({ url }));
  return { kind: 'web', itemId, action: 'search', ...(query ? { query } : {}), ...(results.length ? { results } : {}),
    status: failed ? 'failed' : !action ? 'unknown' : results.length ? 'ok' : 'empty', ...(error ? { error } : {}) };
}

export function runGrokAcp(input: EngineInput, binary: string, env: NodeJS.ProcessEnv, options: { searchIssue?: string } = {}): Promise<EngineResult> {
  if (input.ephemeral) return Promise.reject(new WireError(wire('wireWork.request.temporaryGrok')));
  if (input.signal.aborted) return Promise.reject(notSentError());
  if ((!input.prompt.trim() && !input.attachments?.length) || !input.model.trim()) return Promise.reject(new WireError(wire('wireEngine.run.inputMissing'), '보낼 내용과 모델이 필요해.'));
  if (input.model !== 'default' && !MODEL.test(input.model)) return Promise.reject(new WireError(wire('wireEngine.grok.badModel'), 'Grok 모델 이름이 올바르지 않아.'));
  if (input.threadId && !SESSION_ID.test(input.threadId)) return Promise.reject(new WireError(wire('wireEngine.grok.badResumeThread'), '이어 쓸 Grok 대화 번호가 올바르지 않아.'));
  // Grok cannot enforce site restrictions. Reject before sending to avoid silently ignoring them.
  if (input.web?.off !== true && input.web?.sites?.length) return Promise.reject(new Error(engineText(ENGINE_TEXT.webPolicy, input.textLanguage).grokSitesUnsupported));

  return new Promise<EngineResult>((resolve, reject) => {
    const child = spawnEngine('grok', binary, [...(input.web?.off === true ? ['--disable-web-search'] : []), ...(input.folders ?? []).flatMap(folder => ['--add-dir', folder]), 'agent', '--no-leader', 'stdio'], {
      cwd: input.projectPath, env: input.extraEnv ? { ...env, ...input.extraEnv } : env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
    });
    // Registered app MCP proxies. Exclude from temporary requests.
    const relays = input.mcpRelays?.length && !input.ephemeral ? input.mcpRelays : undefined;
    const relaySlugs = new Set(relays?.map(relay => relay.slug));
    let terminal = false;
    let dispatched = false;
    let stopping = false;
    let loading = false;
    /** App tool endpoint for this attempt. Close on completion or interruption. */
    let door: AppMcpHttp | undefined;
    let sessionId: string | undefined;
    let stderr = '';
    let cancelTimer: NodeJS.Timeout | undefined;
    let lostError: Error | undefined;
    let lostTimer: NodeJS.Timeout | undefined;
    let violation: string | undefined;
    let violationI18n: ReturnType<typeof wire> | undefined;
    const violationFailure = () => new EngineFailure(violation!, 'other', undefined, violationI18n);
    let contextMax: number | undefined;
    const pending = new PendingCalls<number>();
    const approvals = new Map<string | number, AbortController>();
    const output = acpOutput(true, event => track(() => input.onEvent(event)));

    const killGroup = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (process.platform === 'win32') spawn(systemTaskkillPath(), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else if (child.pid) process.kill(-child.pid, 'SIGTERM');
      } catch { /* Already exited. */ }
      setTimeout(() => { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ } }, 1_500).unref();
    };
    // Block new calls and immediately cancel active signals on stop, safety intervention or completion.
    const closeDoor = () => { try { door?.stop(); } catch { /* Already closed. */ } };
    const finish = (result: EngineResult | undefined, error?: Error) => {
      if (terminal) return;
      terminal = true;
      closeDoor();
      // Report files already changed even on interruption or safety intervention.
      try { output.changes(); } catch { /* Prioritize result delivery. */ }
      if (cancelTimer) clearTimeout(cancelTimer);
      if (lostTimer) clearTimeout(lostTimer);
      lostTimer = undefined;
      input.signal.removeEventListener('abort', onAbort);
      pending.clear();
      for (const [, controller] of approvals) controller.abort();
      approvals.clear();
      try { child.stdin.end(); } catch { /* Already closed. */ }
      killGroup();
      if (error) reject(error); else resolve(result!);
    };
    const fail = (error: unknown) => {
      if (terminal) return;
      const failure = error instanceof Error ? error : new Error(String(error));
      finish(undefined, failure);
    };

    // On input loss wait up to CANCEL_GRACE for close diagnostics with the process exit code and stderr.
    // If still running, finish with the saved input error (execution unknown if dispatched). If descendants hold stdout or stderr open
    // after the parent exits and prevent close, use the same exit diagnostics as close. Clear timers on close or finish.
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const armLostTimer = () => {
      if (lostTimer) clearTimeout(lostTimer);
      lostTimer = setTimeout(() => {
        lostTimer = undefined;
        if (exited) { exitedDiag(exited.code, exited.signal); return; }
        if (!lostError) return;
        fail(dispatched ? Object.assign(new ExecutionUnknownError(lostError.message), { cause: lostError }) : lostError);
      }, CANCEL_GRACE);
      lostTimer.unref();
    };
    const stdinLost = (error: unknown) => {
      if (terminal) return;
      lostError ??= error instanceof Error ? error : new Error(String(error));
      if (lostTimer) return;
      if (child.exitCode !== null || child.signalCode !== null) {
        // If exit is still pending, its handler will start the timer.
        if (exited) armLostTimer();
        return;
      }
      armLostTimer();
    };
    const write = (payload: RecordValue) => {
      // Drop writes while awaiting exit diagnostics after input loss so a closed-stream error cannot obscure the cause.
      if (lostError && !terminal) return;
      if (!child.stdin.writable) throw new WireError(wire('wireEngine.grok.inputClosed'), 'grok 입력이 이미 닫혔어.');
      try { child.stdin.write(`${JSON.stringify(payload)}\n`); } catch (error) { if (stdinGone(error)) { stdinLost(error); return; } throw error; }
    };
    const request = (method: string, params: RecordValue, timeoutMs?: number) => new Promise<unknown>((ok, bad) => {
      const id = pending.next();
      const timer = timeoutMs ? setTimeout(() => { pending.forget(id); bad(new WireError(wire('wireEngine.grok.rpcTimeout', { method, seconds: Math.round(timeoutMs / 1000) }), `grok이 ${method}에 ${Math.round(timeoutMs / 1000)}초 안에 답하지 않았어.`)); }, timeoutMs) : undefined;
      pending.add(id, { resolve: ok, reject: bad, timer });
      try { write({ jsonrpc: '2.0', id, method, params }); }
      catch (error) { pending.take(id); bad(error instanceof Error ? error : new Error(String(error))); }
    });
    const respond = (id: string | number, result: RecordValue) => { try { write({ jsonrpc: '2.0', id, result }); } catch { /* Connection closed. */ } };
    const respondError = (id: string | number, code: number, reason: string) => { try { write({ jsonrpc: '2.0', id, error: { code, message: reason } }); } catch { /* Already closed. */ } };
    const track = (fn: () => void) => { try { fn(); } catch (error) { fail(error); } };

    const emitActivity = output.activity;
    function toolActivity(batch: AcpBatch, state: ToolState): Activity {
      const { action, status, row: { id } } = batch;
      let kind = batch.kind;
      const raw = state.rawInput ?? {};
      const webAction = state.web?.action;
      const appName = state.name === 'use_tool' ? text(raw.tool_name) : undefined;
      const appTool = appName && door?.names.has(appName) ? appName : undefined;
      // Match claude-activity.ts for delegation and fresh starts. Omit the full command for command delegation.
      const appInput = object(raw.tool_input) ?? {};
      const delegating = appTool === `${APP_SERVER}__delegate`;
      const restarting = appTool === `${APP_SERVER}__restart_and_continue`;
      const proposing = appTool === `${APP_SERVER}__propose_settings`;
      const delegateTask = text(appInput.task) ?? '';
      const delegateCommand = delegating && text(appInput.mode) === 'command';
      const restartNext = text(appInput.next) ?? '';
      let appTitle: string | undefined;
      let appTitleI18n: WireText | undefined;
      let appHead: string | undefined;
      if (delegating) {
        kind = 'agent';
        // Fall back to the first command line if the trimmed description is empty, as in claude-activity.ts. Redact provider keys before truncating.
        const commandLine = output.mask((text(appInput.description)?.trim() || text(appInput.command)?.trim() || '').split('\n')[0]?.trim() ?? '');
        // Redact the full text once for both the title's first line and the header.
        const redactedTask = output.mask(delegateTask);
        const taskLine = redactedTask.split('\n')[0];
        appTitle = delegateCommand ? `위임 맡김 · 명령 · ${commandLine}`
          : Object.keys(appInput).length ? `위임 맡김 · ${taskLine}` : '위임 준비 중';
        appTitleI18n = delegateCommand ? wire('wireWork.activity.delegatedCommand', { text: clip(commandLine, MAX_TITLE).value })
          : Object.keys(appInput).length ? wire('wireWork.activity.delegated', { text: clip(taskLine.trim(), MAX_TITLE).value })
          : wire('wireWork.activity.preparing', PREPARING_DELEGATION);
        appHead = delegateCommand ? '' : redactedTask;
      } else if (restarting) {
        kind = 'tool';
        const reason = text(appInput.reason)?.trim();
        // Redact provider keys before truncating either title or header, matching titleOf and headOf in claude-activity.ts.
        const why = output.mask(reason || restartNext.trim().split('\n')[0] || '');
        appTitle = Object.keys(appInput).length ? `새로 시작 예약 · ${why}` : '새로 시작 예약 준비 중';
        appTitleI18n = Object.keys(appInput).length ? wire('wireWork.activity.restartScheduled', { text: clip(why, MAX_TITLE).value })
          : wire('wireWork.activity.preparing', PREPARING_RESTART);
        appHead = output.mask(restartNext);
      } else if (proposing) {
        // Use the card title for proposal progress.
        kind = 'tool';
        const proposalCount = Array.isArray(appInput.changes) ? appInput.changes.length : 0;
        appTitle = settingsText('settingsAi.card.title', { n: proposalCount });
        appTitleI18n = wire('wireWork.activity.settingsProposal', { n: proposalCount });
        const note = text(appInput.note);
        appHead = note === undefined ? undefined : output.mask(note);
      }
      const given = appTitle !== undefined ? appTitle.trim().replace(/^(.*?)\s*·\s*$/, '$1') : appTool ? appTool : kind === 'web-search' ? text(webAction?.query) ?? text(webAction?.url) ?? plainTitle(state.title)
        : kind === 'command' ? text(raw.command) ?? plainTitle(state.title) ?? state.name
        : kind === 'file-change' ? state.path ?? plainTitle(state.title) ?? state.name
        : plainTitle(state.title) ?? state.name;
      // Prefer the detailed titles above for delegation, fresh starts and settings proposals.
      const toolTitle = appTitle === undefined ? appToolActivityTitle(appTool ?? state.name, appTool ? appInput : raw) : undefined;
      const title = toolTitle?.title ?? given ?? (kind === 'web-search' ? '웹 검색' : kind === 'command' ? '명령' : kind === 'file-change' ? '파일 변경' : '도구');
      const titleI18n = appTitleI18n ?? toolTitle?.titleI18n ?? (given === undefined
        ? wire(kind === 'web-search' ? 'wireWork.activity.acp.search' : kind === 'command' ? 'wireWork.activity.acp.command' : kind === 'file-change' ? 'wireWork.activity.acp.fileChange' : 'wireWork.activity.acp.tool') : undefined);
      let detail: string | undefined;
      let detailEn: string | undefined;
      let truncatedHead = false;
      let diffStat: Activity['diffStat'];
      if (kind === 'file-change' && (state.hunks || state.diff)) {
        const stat = engineEvents().acpStat(edits(state), false);
        const hunks = state.hunks ?? [{ oldString: state.diff!.oldText, newString: state.diff!.newText }];
        detail = [state.path ?? '', ...hunks.map(hunk => [hunk.line ? `@@ ${hunk.line}번째 줄` : '',
          hunk.oldString ? hunk.oldString.replace(/\n$/, '').split('\n').map(line => `-${line}`).join('\n') : '',
          hunk.newString ? hunk.newString.replace(/\n$/, '').split('\n').map(line => `+${line}`).join('\n') : ''].filter(Boolean).join('\n'))].join('\n');
        diffStat = stat;
      } else if (kind === 'command') {
        detail = state.output;
      } else if (appHead !== undefined) {
        detail = appHead ? (appHead.length > APP_DETAIL_LIMIT ? appHead.slice(0, APP_DETAIL_LIMIT).replace(/[\uD800-\uDBFF]$/, '') : appHead) : undefined;
      } else if (appTool) {
        // Retain only a copy of app tool input fields with text, values and secret URLs redacted.
        const toolInput = object(raw.tool_input) ?? {};
        detail = JSON.stringify(browserInputForDisplay(appTool, toolInput) ?? (/(?:^|__|\.)run_app_action$/.test(appTool) ? acpDisplay(toolInput) : toolInput), null, 2);
        const shownEn = browserInputForDisplay(appTool, toolInput, 'en');
        if (shownEn) detailEn = JSON.stringify(shownEn, null, 2);
      } else if (kind !== 'web-search' && Object.keys(raw).length) {
        detail = JSON.stringify(raw, null, 2);
      }
      if (appHead !== undefined && appHead.length > APP_DETAIL_LIMIT) truncatedHead = true;
      if (appTool && state.status === 'failed' && !state.declined) {
        const reason = (state.mcpOutput ?? state.output)?.replace(/\s+/g, ' ').trim().slice(0, MAX_FAILURE).replace(/[\uD800-\uDBFF]$/, '');
        if (reason) {
          detail = `${detail ?? ''}\n실패 이유: ${browserResultForDisplay(reason, appTool)}`.trim();
          if (detailEn !== undefined) detailEn = `${detailEn}\nFailure reason: ${browserResultForDisplay(reason, appTool, 'en')}`.trim();
        }
      }
      if (state.grepIssue) {
        detail = `${detail ?? ''}\n${engineText(ENGINE_TEXT.grokSearch, 'ko').detailLine(state.grepIssue)}`.trim();
        detailEn = `${detailEn ?? ''}\n${engineText(ENGINE_TEXT.grokSearch, 'en').detailLine(state.grepIssue)}`.trim();
      }
      const clippedTitle = clip(title, MAX_TITLE);
      const clippedDetail = detail === undefined ? undefined : clip(detail, MAX_DETAIL);
      const done = status !== 'running';
      // Detect shell delegation from the original rawInput.command, which survives updates, to avoid truncated titles.
      const rawCommand = kind === 'command' ? text(raw.command) : undefined;
      const shellDelegation = rawCommand ? shellDelegationMark(rawCommand) : undefined;
      // Preview image reads in the progress log only for paths up to 4,096 characters without NUL.
      const imagePath = action === 'read' && state.path && state.path.length <= 4096 && !state.path.includes('\0') && /\.(png|jpe?g|gif|webp|bmp)$/i.test(state.path) ? state.path : undefined;
      return {
        id, kind, ...(action ? { action } : {}), status, title: clippedTitle.value,
        ...(titleI18n ? { titleI18n } : {}),
        asksUser: restarting,
        ...(clippedDetail ? { detail: clippedDetail.value } : {}),
        ...(clippedDetail && detailEn !== undefined ? (() => { const detailI18n = browserDetailI18n(clippedDetail.value, clip(detailEn, MAX_DETAIL).value); return detailI18n ? { detailI18n } : {}; })() : {}),
        // Grok preserves multiline commands in titles. Flag truncation only when it actually occurred.
        ...(kind === 'command' ? { titleCut: clippedTitle.truncated } : {}),
        ...(shellDelegation ? { shellDelegation } : {}),
        ...(imagePath ? { imagePath } : {}),
        ...(action === 'read' && state.path && state.path.length <= 4096 ? { readPaths: [state.path] } : {}),
        ...(clippedTitle.truncated || clippedDetail?.truncated || truncatedHead ? { truncated: true } : {}),
        ...(state.exitCode !== undefined ? { exitCode: state.exitCode } : {}),
        ...(diffStat ? { diffStat } : {}),
        startedAt: state.startedAt,
        ...(done ? { completedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(state.startedAt) } : {}),
      };
    }

    function stopForViolation(tool: string) {
      if (violation || stopping) return;
      // A tool requiring approval ran without a prompt. Stop the request because the approval hook failed or was missing.
      // Classify as other and explain the reason since engine policy did not block the call.
      violation = `Grok이 앱 승인 없이 도구(${tool})를 실행하려 해서 요청을 멈췄어. Lair 승인 훅이 실리지 않았을 수 있어.`;
      violationI18n = wire('wireEngine.failure.grokUnapprovedTool', { tool });
      emitActivity({ id: `notice-${Date.now()}`, kind: 'notice', status: 'failed', title: violation, titleI18n: violationI18n, startedAt: new Date().toISOString() }, true);
      stopping = true;
      closeDoor();
      try { write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); } catch { /* Already closed. */ }
      cancelTimer = setTimeout(() => finish(undefined, violationFailure()), CANCEL_GRACE);
    }

    function onTool(update: RecordValue) {
      const meta = object(object(update._meta)?.['x.ai/tool']);
      const name = text(meta?.name), kind = text(update.kind) ?? text(meta?.kind);
      const raw = object(update.rawInput), rawPath = text(raw?.file_path) ?? text(raw?.path);
      const result = object(update.rawOutput), content = object(result?.Content), action = object(result?.action);
      const parts = (Array.isArray(update.content) ? update.content : []).map(item => {
        const d = object(item), diff = d?.type === 'diff' && typeof d.path === 'string';
        const details = diff && object(d._meta)?.details;
        return {
          path: diff ? d.path as string : '',
          diff: diff ? JSON.stringify({ oldText: text(d.oldText) ?? '', newText: text(d.newText) ?? '' }) : '',
          hunks: Array.isArray(details) && details.length ? JSON.stringify(details.map(object).filter(Boolean).map(h => ({
            oldString: text(h?.old_string) ?? '', newString: text(h?.new_string) ?? '',
            line: typeof h?.new_line === 'number' ? h.new_line : typeof h?.old_line === 'number' ? h.old_line : undefined,
          }))) : '',
          output: d?.type === 'content' ? text(object(d.content)?.text) ?? '' : '',
        };
      });
      // Running updates never record a grep failure; skip reading their whole output.
      const issue = update.status === 'in_progress' || update.status === 'pending' ? undefined : grepStartFailure(update);
      const batch = output.update(update, {
        name: name ?? '', named: name != null, kind: kind ?? '', hasKind: kind != null, hasStatus: typeof update.status === 'string',
        raw: raw ? JSON.stringify(raw) : '', asks: !!name && grokAsks(name), search: isGrepTool(name),
        parts, actionUrl: text(action?.url) ?? '', actionCode: typeof action?.status_code === 'number' ? String(action.status_code) : '',
        located: Array.isArray(update.locations) ? text(object(update.locations[0])?.path) ?? '' : '',
        fallback: rawPath ? isAbsolute(rawPath) ? rawPath : join(input.projectPath, rawPath) : '',
        output: text(result?.output_for_prompt) ?? '',
        mcp: result?.type === 'MCP' ? JSON.stringify(mcpOutputText(result)) ?? '' : '',
        exitCode: typeof result?.exit_code === 'number' ? String(result.exit_code) : '',
        variant: text(raw?.variant) ?? '', url: text(raw?.url) ?? '', fetch: result?.type === 'WebFetch',
        action: action ? JSON.stringify(action) : '', web: action?.type === 'search' || action?.type === 'open_page',
        landed: text(content?.url) ?? '', http: typeof content?.status_code === 'number' ? String(content.status_code) : '',
      }, issue);
      const id = batch.row.id, state = toolState(batch.row);
      let activity: Activity | undefined;
      for (const action of batch.actions) {
        if (action === 'stop') stopForViolation(batch.row.name);
        if (action === 'activity') emitActivity(activity = toolActivity(batch, state), batch.fresh);
        if (action === 'notice') {
          const title = engineText(ENGINE_TEXT.grokSearch, input.textLanguage).mainNotice(batch.row.grep.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''));
          emitActivity({ id: `notice-rg-${Date.now()}`, kind: 'notice', status: 'failed', title, startedAt: new Date().toISOString() }, true);
        }
        if (action === 'web') track(() => input.onWeb?.(webEventOf(id, state.status === 'failed', state.web?.action, state.output)));
        if (action === 'files' && activity?.kind === 'file-change') {
          const path = batch.row.path;
          output.api.acpFile(output.state, path, batch.row.kind, state.name === 'write' && !state.diff?.oldText, edits(state));
          track(() => input.onEvent({ kind: 'files', paths: [path] }));
        }
      }
    }

    function onUpdate(params: RecordValue) {
      if (loading) return;
      // Exclude notifications from other Grok sessions such as subagents from this request's progress.
      if (sessionId && text(params.sessionId) && params.sessionId !== sessionId) return;
      const update = object(params.update);
      if (!update) return;
      const kind = text(update.sessionUpdate);
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        reader.resetThought();
        output.boundary();
        onTool(update);
      } else if (kind === 'plan') {
        const entries = Array.isArray(update.entries) ? update.entries : [];
        const body = entries.map(item => { const entry = object(item); return `${entry?.status === 'completed' ? '[x]' : '[ ]'} ${text(entry?.content) ?? ''}`; }).join('\n');
        emitActivity({ id: 'plan', kind: 'plan', status: 'running', title: '계획', titleI18n: wire('wireWork.activity.acp.plan'), detail: clip(body, MAX_DETAIL).value, startedAt: new Date().toISOString() }, false);
      }
    }

    function onPermission(requestId: string | number, params: RecordValue) {
      const call = object(params.toolCall) ?? {};
      const id = text(call.toolCallId);
      const options = (Array.isArray(params.options) ? params.options : []).map(object).filter((item): item is RecordValue => Boolean(item));
      const allowOnce = options.find(option => option.kind === 'allow_once');
      const rejectOnce = options.find(option => option.kind === 'reject_once') ?? options.find(option => option.kind === 'reject_always');
      // Respond only with one-time approval or denial. Never select permanent approval.
      const answer = (decision: 'accept' | 'decline' | 'cancel') => {
        if (decision === 'accept' && allowOnce && typeof allowOnce.optionId === 'string') {
          if (id) output.decide(id, 1);
          respond(requestId, { outcome: { outcome: 'selected', optionId: allowOnce.optionId } });
        } else if (decision === 'decline' && rejectOnce && typeof rejectOnce.optionId === 'string') {
          if (id) output.decide(id, 2);
          respond(requestId, { outcome: { outcome: 'selected', optionId: rejectOnce.optionId } });
        } else {
          if (id) output.decide(id, 2);
          respond(requestId, { outcome: { outcome: 'cancelled' } });
        }
      };
      if (stopping || !dispatched || !allowOnce) { answer('cancel'); return; }
      const meta = object(object(call._meta)?.['x.ai/tool']);
      const name = text(meta?.name) ?? '';
      const raw = object(call.rawInput) ?? {};
      // Grant one-time access without an app prompt only for use_tool matching an app tool registered for this attempt exactly. Shared call handling checks the mode.
      const appName = name === 'use_tool' ? text(raw.tool_name) : undefined;
      // Also allow this attempt's MCP proxies (lair_<slug>__tool) directly because they enforce policy and approval.
      const relayMatch = appName ? /^lair_([a-z0-9_]+?)__/.exec(appName) : null;
      if (relayMatch && relaySlugs.has(relayMatch[1]) && door && sessionId && params.sessionId === sessionId && id && id.length <= 300) { answer('accept'); return; }
      if (appName && door?.names.has(appName) && sessionId && params.sessionId === sessionId && id && id.length <= 300) { answer('accept'); return; }
      const acpKind = text(call.kind);
      const prior = id ? output.earlier(id) : null;
      const state = prior == null ? undefined : toolState(prior);
      const itemId = id && id.length <= 200 ? id : undefined;
      let description: Omit<EngineApproval, 'signal'>;
      if (name === 'run_terminal_command' || acpKind === 'execute') {
        const command = text(raw.command);
        if (!command?.trim() || command.length > 65536) { answer('decline'); return; }
        const said = text(raw.description);
        const background = raw.is_background === true;
        const reason = [said, background ? /* i18n-keep: Legacy text for older clients. Current UI uses reasonI18n. */ '백그라운드로 실행해 달라는 요청이야.' : undefined].filter(Boolean).join(' ');
        // Preserve model descriptions verbatim. Include localization data only for app text (background execution) and omit it for truncated descriptions.
        const reasonI18n = background && reason.length <= 2000 ? (said ? wire('wireExtra.approval.describedBackground', { description: said }) : wire('wireExtra.approval.background')) : undefined;
        description = { kind: 'command', itemId, command, cwd: input.projectPath, ...(reason ? { reason: reason.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '') } : {}), ...(reasonI18n ? { reasonI18n } : {}) };
      } else if (name === 'write' || name === 'search_replace' || acpKind === 'edit') {
        const rawPath = text(raw.file_path) ?? text(raw.path) ?? state?.path;
        if (!rawPath) { answer('decline'); return; }
        const path = isAbsolute(rawPath) ? rawPath : join(input.projectPath, rawPath);
        const { details, detailsI18n } = proposedChange(path, raw, state?.diff);
        if (details.length > 500 * 1024) { answer('decline'); return; }
        const outside = !within(input.projectPath, path);
        const written = name === 'write' ? text(raw.file_path) : undefined;
        description = { kind: 'file-change', itemId, cwd: input.projectPath, details, detailsI18n, ...(outside ? { reason: /* i18n-keep: Legacy text for older clients. Current UI uses reasonI18n. */ '작업 폴더 밖의 파일이야.', reasonI18n: wire('wireExtra.approval.outsideFile') } : {}),
          ...(written ? { targets: { tool: 'write', paths: [written] } } : {}) };
      } else {
        // Supply localization data only for the fallback label when a tool name is missing. Keep actual names and inputs unchanged.
        const given = plainTitle(text(call.title)) ?? (name || undefined);
        const inputJson = JSON.stringify(raw);
        const fallback = given === undefined ? wire('wireExtra.approval.toolInput', { input: inputJson }) : undefined;
        let shown = fallback ? wireKo(fallback) : `${given} ${inputJson}`;
        if (shown.length > 60_000) shown = `${shown.slice(0, 60_000).replace(/[\uD800-\uDBFF]$/, '')}…`;
        // Cap translation arguments at the 4,000-character display limit to bound payload size even for long inputs.
        const fallbackI18n = fallback ? (inputJson.length <= 3500 ? fallback : wire('wireExtra.approval.toolInput', { input: `${inputJson.slice(0, 3500).replace(/[\uD800-\uDBFF]$/, '')}…` })) : undefined;
        const toolName = name || acpKind;
        // Include original input JSON in approval card details only when localized text uses truncated input.
        const cutInput = fallback !== undefined && inputJson.length > 3500;
        description = { kind: 'command', itemId, command: shown, ...(fallbackI18n ? { commandI18n: fallbackI18n } : {}), ...(cutInput ? { details: inputJson.length > 60_000 ? `${inputJson.slice(0, 60_000).replace(/[\uD800-\uDBFF]$/, '')}…` : inputJson } : {}), cwd: input.projectPath,
          reason: /* i18n-keep: Legacy text for older clients. Current UI uses reasonI18n. */ `명령이 아닌 Grok 도구 호출이야(${toolName || /* i18n-keep: Legacy text for older clients. Current UI uses reasonI18n. */ '알 수 없음'}).`, reasonI18n: toolName ? wire('wireExtra.approval.grokTool', { name: toolName }) : wire('wireExtra.approval.grokToolUnknown') };
      }
      const controller = new AbortController();
      approvals.set(requestId, controller);
      // As in Claude, pending approvals have no deadline and expire only on completion or interruption.
      void Promise.resolve().then(() => controller.signal.aborted ? 'cancel' as const : input.onApproval({ ...description, signal: controller.signal }))
        .then(decision => {
          if (terminal || approvals.get(requestId) !== controller) return;
          approvals.delete(requestId);
          answer(controller.signal.aborted ? 'cancel' : decision);
          controller.abort();
        }).catch(error => { if (!terminal) fail(error); });
    }

    function onMessage(raw: RecordValue) {
      const id = raw.id;
      const method = text(raw.method);
      if ((typeof id === 'number' || typeof id === 'string') && !method) {
        const entry = typeof id === 'number' ? pending.take(id) : undefined;
        if (!entry) return;
        const error = object(raw.error);
        if (error) entry.reject(Object.assign(text(error.message)?.trim() ? new Error(text(error.message)) : emptyRpcError(error), { code: error.code, data: error.data, rpcMessage: text(error.message) ?? '' }));
        else entry.resolve(raw.result);
        return;
      }
      if ((typeof id === 'number' || typeof id === 'string') && method) {
        if (method === 'session/request_permission') onPermission(id, object(raw.params) ?? {});
        else respondError(id, -32601, 'Lair에서 지원하지 않는 요청이야.');
        return;
      }
      if (method === 'session/update') onUpdate(object(raw.params) ?? {});
    }

    const reader = rpcReader(false, MAX_LINE, {
      session: () => sessionId,
      ignore: () => loading,
      raw: onMessage,
      failed: error => fail(error),
      over: () => fail(new WireError(wire('wireEngine.grok.lineTooLong'), 'grok이 너무 긴 한 줄을 보냈어.')),
      message: output.message, thought: output.thought,
    });
    child.stdout.on('data', reader.feed);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-MAX_STDERR); });
    child.on('error', error => fail(new WireError(wire('wireEngine.grok.spawnFailed', { reason: error.message }), `grok을 실행하지 못했어. ${error.message}`)));
    child.stdin.on('error', error => { if (stdinGone(error)) stdinLost(error); else fail(error); });
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      if (lostError && !terminal) armLostTimer();
    });
    const exitedDiag = (code: number | null, signal: NodeJS.Signals | null) => {
      if (terminal) return;
      const tail = stderrDiagnosticTail(stderr, MAX_STDERR).split('\n').slice(-3).join(' ');
      const detail = `grok이 요청 도중 끝났어(${signal ?? code}). ${tail}`.trim();
      const detailI18n = wire('wireEngine.grok.exitedMidRequest', { exit: String(signal ?? code), tail: tail ? ` ${tail}` : '' });
      if (stopping) finish(undefined, violation ? violationFailure() : stoppedError());
      else fail(dispatched ? Object.assign(new ExecutionUnknownError(detail), { i18n: detailI18n }) : new WireError(detailI18n, detail));
    };
    child.on('close', (code, signal) => {
      if (lostTimer) clearTimeout(lostTimer);
      lostTimer = undefined;
      exitedDiag(code, signal);
    });

    const onAbort = () => {
      if (terminal) return;
      closeDoor();
      if (!dispatched) { finish(undefined, notSentError()); return; }
      if (stopping) return;
      stopping = true;
      for (const [, controller] of approvals) controller.abort();
      try { write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); } catch { /* Already closed. */ }
      cancelTimer = setTimeout(() => finish(undefined, stoppedError()), CANCEL_GRACE);
    };
    input.signal.addEventListener('abort', onAbort, { once: true });

    /**
     * Cumulative Grok session cost (EngineResult in engine-contract.ts). The runner subtracts the previous total for this request.
     * Grok writes per-request usage to the session's usage.json shortly after returning the result. Use totals only once the last entry matches this result's usage.
     * Treat as unknown after three seconds without a match. Immediate reads on 1.0.41 returned stale totals.
     */
    async function sessionCost(turnUsage: RecordValue | undefined): Promise<number | undefined> {
      const home = env.GROK_HOME;
      if (!home || !sessionId || !turnUsage) return undefined;
      const path = join(home, 'sessions', encodeURIComponent(input.projectPath), sessionId, 'usage.json');
      for (let attempt = 0; attempt < 20 && !terminal; attempt++) {
        try {
          const file = object(JSON.parse(await readFile(path, 'utf8')));
          const last = object((Array.isArray(file?.turns) ? file!.turns as unknown[] : []).at(-1));
          const ticks = object(file?.session)?.costUsdTicks;
          if (last && count(last.inputTokens) === count(turnUsage.inputTokens) && count(last.outputTokens) === count(turnUsage.outputTokens)
            && last.costUsdTicks === turnUsage.costUsdTicks && typeof ticks === 'number' && ticks >= 0) {
            return Math.round((ticks / TICKS_PER_USD) * 1e6) / 1e6;
          }
        } catch { /* Missing or still being written. */ }
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      return undefined;
    }

    void (async () => {
      if (input.appTools?.length || relays) {
        try {
          const opened = await startAppMcpHttp(input.appTools ?? [], { serverName: APP_SERVER, instructions: engineText(GROK_APP_TEXT.appInstructions, input.instructionLanguage), imageText: engineText(GROK_APP_TEXT.appImageText, input.instructionLanguage), ...(relays ? { relays } : {}) });
          // If the request ended during startup, close the late endpoint immediately and stop here.
          if (terminal || stopping) { opened.stop(); return; }
          door = opened;
        } catch (error) {
          if (terminal) return;
          // Preserve the original error reason. Supply localization data only for the prefix.
          const wired = wireReason(error);
          const reason = clip(wired.reason, MAX_TITLE - 100).value;
          const reasonEn = clip(wired.reasonEn, MAX_TITLE - 100).value;
          emitActivity({ id: `notice-door-${Date.now()}`, kind: 'notice', status: 'completed',
            title: clip(wireKo(wire('wireEngine.notice.grokNoAppTools', { reason, ...{ reasonEn } })), MAX_TITLE).value, titleI18n: wire('wireEngine.notice.grokNoAppTools', { reason, ...{ reasonEn } }), startedAt: new Date().toISOString() }, true);
        }
      }
      if (terminal) return;
      const mcpServers = door ? [
        ...(input.appTools?.length ? [{ type: 'http', name: APP_SERVER, url: door.url, headers: [{ name: 'Authorization', value: door.authorization }] }] : []),
        ...(relays ?? []).map(relay => ({ type: 'http', name: `lair_${relay.slug}`, url: door!.relayUrl(relay.slug), headers: [{ name: 'Authorization', value: `Bearer ${door!.token}` }] })),
      ] : [];
      const init = object(await request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'lair', title: 'Lair', version: '0.1.0' },
      }, INIT_TIMEOUT));
      if (terminal) return;
      const capabilities = object(init?.agentCapabilities);
      const imageInput = object(capabilities?.promptCapabilities)?.image === true;
      let models: RecordValue | undefined;
      let modes: RecordValue | undefined;
      if (input.threadId) {
        // Ignore replayed history while loading a session to resume.
        if (capabilities?.loadSession !== true) throw new ThreadLostError('이 grok은 대화 이어 가기를 지원하지 않아.', wire('wireEngine.grok.noResume'));
        loading = true;
        try {
          const loaded = object(await request('session/load', { sessionId: input.threadId, cwd: input.projectPath, mcpServers }, SESSION_TIMEOUT));
          models = object(loaded?.models);
          modes = object(loaded?.modes);
        } catch (error) {
          if (/not found|no such session|unknown session|does not exist/i.test((error as { rpcMessage?: string }).rpcMessage ?? message(error))) {
            throw new ThreadLostError(`이어 쓰려던 Grok 대화를 찾지 못했어. ${message(error)}`, wire('wireEngine.grok.threadLost', { reason: message(error) }));
          }
          throw error;
        } finally { loading = false; }
        sessionId = input.threadId;
      } else {
        // Append product instructions (follow-up suggestions and result reports) to the system instructions.
        const created = object(await request('session/new', { cwd: input.projectPath, mcpServers, _meta: { rules: appInstructions(input.instructionLanguage, { appActions: input.appActions !== false, memory: input.commonMemory !== false, web: input.web?.off !== true, guides: input.appGuides && Boolean(door) }) } }, SESSION_TIMEOUT));
        const id = text(created?.sessionId);
        if (!id || !SESSION_ID.test(id)) throw new WireError(wire('wireEngine.grok.noSessionId'), 'grok이 대화 번호를 알리지 않았어.');
        sessionId = id;
        models = object(created?.models);
        modes = object(created?.modes);
      }
      if (terminal) return;
      track(() => input.onEvent({ kind: 'thread', threadId: sessionId! }));
      const available = Array.isArray(models?.availableModels) ? models!.availableModels as unknown[] : [];
      const current = text(models?.currentModelId);
      if (input.model !== 'default' && input.model !== current) {
        if (available.length && !available.some(item => object(item)?.modelId === input.model)) {
          throw new EngineFailure(`이 Grok 계정에서 ${input.model} 모델을 쓸 수 없어. 모델을 다시 골라 줘.`, 'other', undefined, wire('wireEngine.failure.grokModelUnavailable', { model: input.model }));
        }
        await request('session/set_model', { sessionId, modelId: input.model }, SESSION_TIMEOUT);
      }
      const chosen = input.model === 'default' ? current : input.model;
      const window = object(object(available.map(object).find(item => item?.modelId === chosen))?._meta)?.totalContextTokens;
      if (typeof window === 'number' && window > 0) contextMax = window;
      if (terminal) return;
      // Reset non-default modes on loaded sessions (e.g. legacy plan mode) to default only if the engine advertises default.
      const modeIds = (Array.isArray(modes?.availableModes) ? modes!.availableModes as unknown[] : []).map(item => text(object(item)?.id ?? object(item)?.modeId));
      const modeNow = text(modes?.currentModeId);
      if (modeNow && modeNow !== 'default' && modeIds.includes('default')) await request('session/set_mode', { sessionId, modeId: 'default' }, SESSION_TIMEOUT);
      if (terminal) return;
      if (input.signal.aborted) { finish(undefined, notSentError()); return; }
      // Initial notice by approval mode.
      const firstText = input.approval === 'full' ? 'Grok에 요청을 보내고 있어.'
        : input.approval === 'workspace' ? 'Grok에 요청을 보내고 있어. 작업 폴더 안 파일 쓰기는 바로 하고, 명령은 승인을 기다려.'
          : 'Grok에 요청을 보내고 있어. 명령과 파일 변경은 승인을 기다려.';
      const firstKey = input.approval === 'full' ? 'wireWork.progress.sending' : input.approval === 'workspace' ? 'wireWork.progress.sending.grokWorkspace' : 'wireWork.progress.sending.grokAsk';
      track(() => input.onEvent({ kind: 'progress', text: firstText, i18n: wire(firstKey, { engine: 'Grok' }) }));
      // If search is unavailable, continue the turn and show one startup notice matching search launch failures.
      if (options.searchIssue && output.api.acpNotice(output.state)) {
        const title = engineText(ENGINE_TEXT.grokSearch, input.textLanguage).mainSetupNotice(redactProviderKeys(options.searchIssue.replace(/\s+/g, ' ')).slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''));
        emitActivity({ id: `notice-rg-${Date.now()}`, kind: 'notice', status: 'failed', title, startedAt: new Date().toISOString() }, true);
      }
      // After input loss, wait for exit diagnostics without recording dispatch. The grace timer ensures completion.
      if (lostError) return;
      const attachments = input.attachments ?? [];
      // Finish reading images before recording dispatch. Read only if the engine advertises image input.
      const imageBlocks = imageInput ? await acpImageBlocks('grok', attachments, input.signal, input.imageCopies) : [];
      if (terminal) return;
      if (stopping) { finish(undefined, violation ? violationFailure() : stoppedError()); return; }
      if (lostError) return;
      // The runner records dispatch first. On save failure throw without sending (onDispatch in engine-contract.ts).
      input.onDispatch?.();
      dispatched = true;
      const fileContext = attachmentNotice(attachments, input.instructionLanguage);
      // session/load skips new product instructions. On revision change or missed delivery (appRulesPending), wrap and prepend the full app instructions.
      const rulesHead = input.threadId && input.appRulesPending
        ? `${engineText(MORE_ENGINE_TEXT.appRulesFrame, input.instructionLanguage).wrap(appRulesText(input.instructionLanguage, input.appActions !== false, { memory: input.commonMemory !== false, web: input.web?.off !== true, guides: input.appGuides && Boolean(door) }))}\n\n` : '';
      const prompt = `${rulesHead}${input.context ? `${input.context}\n\n` : ''}${input.prompt || engineText(ENGINE_TEXT.attachments, input.instructionLanguage).emptyPrompt}${fileContext}`;
      let result: RecordValue | undefined;
      try {
        result = object(await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }, ...imageBlocks] }));
      } catch (error) {
        if (terminal) return;
        if (stopping) { finish(undefined, violation ? violationFailure() : stoppedError()); return; }
        // Include the original limit message from error data in classification. If windows are identified, emit a limit event before throwing.
        const data = (error as { data?: unknown }).data;
        const reason = redactProviderKeys(typeof data === 'string' && data.trim() ? `${message(error)} ${data.trim()}` : message(error));
        const windows = typeof data === 'string' ? grokLimitTextWindows(data) : [];
        if (windows.length) try { input.onEvent({ kind: 'limit', status: 'rejected', windows }); } catch { /* Prioritize failure delivery over displaying limits. */ }
        throw new EngineFailure(`Grok이 요청을 끝내지 못했어. ${reason}`.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''), failureOf(reason), causeOf(reason),
          wire('wireEngine.failure.grokNotFinished', { reason: reason.slice(0, 3900).replace(/[\uD800-\uDBFF]$/, '') }));
      }
      if (terminal) return;
      reader.resetThought();
      output.boundary(true);
      const stopReason = text(result?.stopReason);
      if (violation) { finish(undefined, violationFailure()); return; }
      if (stopReason === 'cancelled' && stopping) { finish(undefined, stoppedError()); return; }
      if (stopReason === 'refusal') throw new EngineFailure('Grok이 이 요청을 거절했어.', 'policy', undefined, wire('wireEngine.failure.grokRefused'));
      if (stopReason === 'cancelled' && output.api.acpRejected(output.state)) {
        // Grok 1.0.41 ends the request after permission denial. Treat this as a user decision rather than a failure.
        emitActivity({ id: 'declined-end', kind: 'notice', status: 'completed', title: '거절한 작업 때문에 Grok이 이 요청을 끝냈어.', titleI18n: wire('wireWork.activity.declinedEnd'), startedAt: new Date().toISOString() }, true);
      }
      const meta = object(result?._meta);
      const usageRecord = object(meta?.usage);
      const usage: Usage | null = usageRecord ? {
        inputTokens: count(usageRecord.inputTokens), cachedInputTokens: count(usageRecord.cachedReadTokens), outputTokens: count(usageRecord.outputTokens),
      } : null;
      const actual = Object.keys(object(usageRecord?.modelUsage) ?? {}).filter(name => MODEL.test(name));
      const models2 = actual.length ? actual : (text(meta?.modelId) ? [text(meta?.modelId)!] : []);
      const contextTokens = count(meta?.totalTokens);
      const cost = await sessionCost(usageRecord);
      if (terminal) return;
      // A fully successful request confirms the limit has cleared.
      track(() => input.onEvent({ kind: 'limit', status: 'allowed' }));
      finish({
        reply: output.reply(), threadId: sessionId, usage,
        ...(models2.length ? { models: models2 } : {}),
        ...(cost !== undefined ? { costTotalUsd: cost } : {}),
        ...(contextTokens && contextMax ? { context: { tokens: contextTokens, max: contextMax } } : {}),
      });
    })().catch(fail);
  });
}
