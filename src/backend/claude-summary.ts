import { spawnEngine } from './engine-children';
import { randomUUID } from 'node:crypto';
import { MODEL, SESSION_ID, claudeArgs } from './claude-cli';
import { channelSettings } from './claude-channels';
import { ThreadLostError, type SummarizeInput, type SummarizeResult } from './engine-contract';
import type { Usage } from '../shared/contracts';
import { engineText, ENGINE_TEXT } from '../shared/engine-text';
import { wire, WireError, type WireText } from '../shared/i18n/wire';

/** Initialization waits for user SessionStart hooks as in regular turns. */
const INIT_TIMEOUT = 60_000;
/** Use the compaction timeout to accommodate long conversations. */
const SUMMARY_TIMEOUT = 5 * 60_000;
/** Allow natural exit and shutdown hooks after the result and input closure. */
const EXIT_GRACE = 5_000;
/** Wait for close after process exit, then disconnect pipes to trigger it. */
const CLOSE_AFTER_EXIT_MS = 2_000;
const MAX_LINE = 8 * 1024 * 1024;
const MAX_OUTPUT = 64 * 1024 * 1024;

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function count(value: unknown): number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0; }
function abortError(message: string, i18n: WireText): Error { return Object.assign(new Error(message), { name: 'AbortError', i18n }); }

/** Minimal answer summaries use a short English system instruction for the model in place of app instructions. */
const MINIMAL_SYSTEM = 'You summarize the single text given in the user message. Use no tools. Reply only with the requested summary.';

const minimalChannelSettings = new Map<string, ReturnType<typeof channelSettings>>();

function minimalChannelSettingsOf(home: string | undefined): ReturnType<typeof channelSettings> {
  const key = home ?? '';
  let found = minimalChannelSettings.get(key);
  // Compute once per account home per app run. Plugin installation changes take effect on restart.
  if (found === undefined) { found = channelSettings(undefined, home); minimalChannelSettings.set(key, found); }
  return found;
}

/**
 * Build minimal arguments directly to skip claudeArgs synchronous ancestor .mcp.json searches and skill enumeration.
 * Use --tools "" and a short system instruction. Exclude app and user MCP via --strict-mcp-config.
 * Disable slash commands and skills via --disable-slash-commands. The empty app working directory needs no .mcp.json channel names.
 * Disable channel plugins by name as in claudeArgs. channelSettings rereads the plugin list only on file changes.
 */
function minimalArgs(input: SummarizeInput): string[] {
  return ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose',
    '--permission-prompt-tool', 'stdio', '--permission-mode', 'manual',
    '--tools', '', '--settings', JSON.stringify({ permissions: { ask: [] }, ...minimalChannelSettingsOf(input.account?.home) }),
    '--strict-mcp-config', '--append-system-prompt', MINIMAL_SYSTEM, '--system-prompt-snapshot', 'off',
    ...(input.model === 'default' ? [] : ['--model', input.model]),
    '--disable-slash-commands', ...(input.threadId ? ['--resume', input.threadId, '--fork-session'] : []), '--no-session-persistence'];
}

/**
 * Request a single handoff summary from Claude.
 * Fork existing conversations with --fork-session for a new ID. Always use --no-session-persistence.
 * Leave the source conversation and history directory unchanged. Match regular tools and approvals to reuse the earlier cache.
 * Deny tool prompts. Report missing fork sources via ThreadLostError using the usual resume diagnostic.
 */
export function summarizeClaude(input: SummarizeInput, binary: string, env: NodeJS.ProcessEnv): Promise<SummarizeResult> {
  if (input.signal.aborted) return Promise.reject(abortError('보내기 전에 중지했어. Claude에 보내지 않았어.', wire('wireEngine.stop.notSent', { engine: 'Claude' })));
  if (input.threadId !== undefined && !SESSION_ID.test(input.threadId)) return Promise.reject(new WireError(wire('wireEngine.compaction.summaryBadThreadId'), '요약할 Claude 대화 번호가 올바르지 않아.'));
  if (!MODEL.test(input.model)) return Promise.reject(new WireError(wire('wireEngine.compaction.badModel'), 'Claude 모델 이름이 올바르지 않아.'));
  const requestId = randomUUID();
  const initId = `lair-summary:${requestId}`;
  const args = input.minimal === true ? minimalArgs(input)
    : [...claudeArgs(input.model, input.threadId, { userMcp: input.userMcp === true, projectPath: input.projectPath, configDir: input.account?.home, web: input.web, instructionLanguage: input.instructionLanguage, appActions: input.appActions, appGuides: input.appGuides, commonMemory: input.commonMemory }),
      ...(input.threadId ? ['--fork-session'] : []), '--no-session-persistence'];
  return new Promise<SummarizeResult>((resolve, reject) => {
    const child = spawnEngine('claude', binary, args, { cwd: input.projectPath, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    let outputBytes = 0;
    let stderr = '';
    let initialized = false;
    let dispatched = false;
    let closed = false;
    /** Waiting for natural exit after a result or failure. */
    let final = false;
    let result: SummarizeResult | undefined;
    let failure: Error | undefined;
    /** Terminated on stop, timeout or processing limit. */
    let stopReason: Error | undefined;
    const timers: ReturnType<typeof setTimeout>[] = [];

    function kill(signal: NodeJS.Signals): void {
      if (!closed && child.exitCode === null && child.signalCode === null) { try { child.kill(signal); } catch { /* Check on close. */ } }
    }

    /** Close input after the result and await natural exit. */
    function end(): void {
      if (final) return;
      final = true;
      try { child.stdin.end(); } catch { /* Already closed. */ }
      timers.push(setTimeout(() => kill('SIGTERM'), EXIT_GRACE), setTimeout(() => kill('SIGKILL'), EXIT_GRACE + 3000));
    }

    function stop(reason: Error): void {
      if (closed || final || stopReason) return;
      stopReason = reason;
      try { child.stdin.end(); } catch { /* Already closed. */ }
      kill('SIGTERM');
      timers.push(setTimeout(() => kill('SIGKILL'), 3000));
    }

    function write(value: unknown): void {
      if (closed || child.stdin.destroyed || !child.stdin.writable) throw new WireError(wire('wireEngine.compaction.connectionClosed'), 'Claude 연결이 닫혔어.');
      child.stdin.write(`${JSON.stringify(value)}\n`);
    }

    function onAbort(): void {
      stop(dispatched
        ? abortError('넘길 요약 만들기를 중지했어.', wire('wireEngine.stop.summary'))
        : abortError('보내기 전에 중지했어. Claude에 보내지 않았어.', wire('wireEngine.stop.notSent', { engine: 'Claude' })));
    }

    function dispatch(): void {
      initialized = true;
      if (input.signal.aborted) { onAbort(); return; }
      dispatched = true;
      write({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: input.prompt }] }, parent_tool_use_id: null,
        session_id: input.threadId ?? '', uuid: requestId });
      timers.push(setTimeout(() => stop(new WireError(wire('wireEngine.compaction.timeout'), '5분 안에 끝나지 않아 멈췄어.')), SUMMARY_TIMEOUT));
    }

    function readLine(line: string): void {
      if (!line.trim()) return;
      if (Buffer.byteLength(line) > MAX_LINE) throw new WireError(wire('wireEngine.compaction.lineLimit'), 'Claude 응답 한 줄이 처리 한도를 넘었어.');
      let message: RecordValue | undefined;
      try { message = object(JSON.parse(line)); } catch { return; /* Skip non-JSON lines such as diagnostics. */ }
      if (!message) return;
      if (message.type === 'control_response') {
        const response = object(message.response);
        if (response?.request_id !== initId || initialized) return;
        if (response.subtype === 'success') dispatch();
        else {
          const refused = typeof response.error === 'string' ? response.error : '';
          failure = new WireError(wire('wireEngine.claude.initRefused', { reason: refused }), `Claude Code가 초기화를 거절했어. ${refused}`.trim());
          end();
        }
        return;
      }
      if (message.type === 'control_request') {
        const id = typeof message.request_id === 'string' && message.request_id.length <= 200 ? message.request_id : undefined;
        if (!id) return;
        // Summaries use no tools. Deny all tool approval requests.
        if (object(message.request)?.subtype === 'can_use_tool') {
          write({ type: 'control_response', response: { subtype: 'success', request_id: id,
            response: { behavior: 'deny', message: engineText(ENGINE_TEXT.claudeAuxDenials, input.instructionLanguage).summaryTool } } });
        } else write({ type: 'control_response', response: { subtype: 'error', request_id: id, error: engineText(ENGINE_TEXT.claudeAuxDenials, input.instructionLanguage).summaryRequest } });
        return;
      }
      if (message.type !== 'result') return;
      // Match only our message as in regular turns.
      const ids = [...(Array.isArray(message.user_message_uuids) ? message.user_message_uuids : []), message.user_message_uuid];
      if (!ids.includes(requestId)) return;
      const raw = object(message.usage);
      const usage: Usage | null = raw ? { inputTokens: count(raw.input_tokens) + count(raw.cache_creation_input_tokens) + count(raw.cache_read_input_tokens),
        cachedInputTokens: count(raw.cache_read_input_tokens), outputTokens: count(raw.output_tokens), cacheWriteTokens: count(raw.cache_creation_input_tokens) } : null;
      const cost = typeof message.total_cost_usd === 'number' && Number.isFinite(message.total_cost_usd) && message.total_cost_usd >= 0
        ? Math.round(message.total_cost_usd * 1e6) / 1e6 : undefined;
      const duration = count(message.duration_ms);
      const text = typeof message.result === 'string' ? message.result : '';
      if (message.subtype !== 'success' || message.is_error === true) {
        const given = text.trim() || (message.subtype === undefined || message.subtype === null ? '' : String(message.subtype));
        const sentence = `Claude 오류: ${(text.trim() || String(message.subtype ?? '이유를 알리지 않았어.')).slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '')}`;
        failure = new WireError(given ? wire('wireEngine.compaction.errorPrefix', { reason: given.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '') }) : wire('wireEngine.compaction.summaryNoReason'), sentence);
      } else if (!text.trim()) failure = new WireError(wire('wireEngine.compaction.summaryEmpty', { engine: 'Claude' }), 'Claude가 요약 글 없이 끝났습니다.');
      else result = { text, usage, ...(duration ? { durationMs: duration } : {}), ...(cost !== undefined ? { costTotalUsd: cost } : {}) };
      end();
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      try {
        outputBytes += Buffer.byteLength(chunk);
        if (outputBytes > MAX_OUTPUT) throw new WireError(wire('wireEngine.compaction.outputLimit'), 'Claude 출력이 처리 한도를 넘었어.');
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          readLine(line);
        }
        if (Buffer.byteLength(buffer) > MAX_LINE) throw new WireError(wire('wireEngine.compaction.lineLimit'), 'Claude 응답 한 줄이 처리 한도를 넘었어.');
      } catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
    });
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-16 * 1024).replace(/^[\uDC00-\uDFFF]/, ''); });
    child.stdin.on('error', () => { /* If the child exits first, check on close. */ });
    child.on('error', error => { failure ??= error; stop(error); });
    // Descendants holding pipes can prevent close and result persistence. If close is missing 2 seconds after exit,
    // disconnect only the pipes and leave descendants running. The close handler processes remaining lines and results.
    child.on('exit', () => {
      if (closed) return;
      const handle = setTimeout(() => {
        if (closed) return;
        try { child.stdout.destroy(); } catch { /* Already closed. */ }
        try { child.stderr.destroy(); } catch { /* Already closed. */ }
        try { child.stdin.destroy(); } catch { /* Already closed. */ }
      }, CLOSE_AFTER_EXIT_MS);
      handle.unref();
      child.once('close', () => clearTimeout(handle));
    });
    child.on('close', (code, signal) => {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      input.signal.removeEventListener('abort', onAbort);
      if (buffer.trim()) { try { readLine(buffer); } catch { /* Ignore the final fragment. */ } }
      if (result && !stopReason) { resolve(result); return; }
      if (stopReason) { reject(stopReason); return; }
      if (failure) { reject(failure); return; }
      const tail = stderr.trim().split('\n').slice(-3).join('\n');
      const tailText = tail ? `\n${tail}` : '';
      if (!initialized && input.threadId && /No conversation found with session ID/.test(stderr)) {
        reject(new ThreadLostError(`요약할 Claude 대화를 찾지 못했어.${tailText}`, wire('wireEngine.compaction.summaryThreadLost', { tail: tailText })));
        return;
      }
      reject(new WireError(wire('wireEngine.compaction.summaryExited', { status: String(signal ?? code), tail: tailText }), `Claude가 요약을 끝내기 전에 종료됐어 (${signal ?? code}).${tailText}`));
    });
    input.signal.addEventListener('abort', onAbort, { once: true });
    timers.push(setTimeout(() => { if (!initialized) stop(new WireError(wire('wireEngine.claude.timeout'), 'Claude Code가 제한 시간 안에 응답하지 않았어.')); }, INIT_TIMEOUT));
    try { write({ type: 'control_request', request_id: initId, request: { subtype: 'initialize' } }); }
    catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
  });
}
