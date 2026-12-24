import { spawnEngine } from './engine-children';
import { randomUUID } from 'node:crypto';
import { MODEL, SESSION_ID, claudeArgs } from './claude-cli';
import type { CompactInput, CompactResult } from './engine-contract';
import { engineText, ENGINE_TEXT } from '../shared/engine-text';
import { wire, WireError, type WireText } from '../shared/i18n/wire';

/** Initialization waits for user SessionStart hooks as in regular turns. */
const INIT_TIMEOUT = 60_000;
/** Allow more than the previous app's 3 minutes for long conversations. */
const COMPACT_TIMEOUT = 5 * 60_000;
/** Grace period for natural exit after receiving the result and closing input, including exit hooks. */
const EXIT_GRACE = 5_000;
/** Wait for close after process exit, then disconnect pipes to trigger it. */
const CLOSE_AFTER_EXIT_MS = 2_000;
const MAX_LINE = 8 * 1024 * 1024;
const MAX_OUTPUT = 64 * 1024 * 1024;
const SUMMARY_LIMIT = 60_000;
const SUMMARY_CUT_NOTE = '\n…(요약이 길어 6만 자까지만 남겼어)';

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function abortError(message: string, i18n: WireText): Error { return Object.assign(new Error(message), { name: 'AbortError', i18n }); }

/** Translate engine compaction failures into readable reasons for the UI. */
function failureError(raw: string): Error {
  if (raw.includes('Not enough messages')) return new WireError(wire('wireEngine.compaction.notEnough'), '줄일 만큼 대화가 쌓이지 않았어.');
  return raw ? new WireError(wire('wireEngine.compaction.errorPrefix', { reason: raw.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '') }), `Claude 오류: ${raw.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '')}`)
    : new WireError(wire('wireEngine.compaction.noReason'), 'Claude가 이유를 알리지 않았어.');
}

/** User message text. Summaries arrive as strings or arrays of text fragments. */
function messageText(message: RecordValue): string {
  const content = object(message.message)?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(object).filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block!.text as string).join('\n\n');
}

/**
 * Resume a saved Claude conversation and send "/compact" as a user message.
 * A boundary reports success with token counts and elapsed time. Status events report failures. The next user message supplies the summary.
 * Report completion after process exit so history writes finish before the next resume.
 * Compaction usage cannot be isolated. Result usage is zero and per-model totals span the resumed conversation.
 */
export function compactClaude(input: CompactInput, binary: string, env: NodeJS.ProcessEnv): Promise<CompactResult> {
  if (input.signal.aborted) return Promise.reject(abortError('보내기 전에 중지했어. Claude에 보내지 않았어.', wire('wireEngine.stop.notSent', { engine: 'Claude' })));
  if (!SESSION_ID.test(input.threadId)) return Promise.reject(new WireError(wire('wireEngine.compaction.badThreadId'), '줄일 Claude 대화 번호가 올바르지 않아.'));
  if (!MODEL.test(input.model)) return Promise.reject(new WireError(wire('wireEngine.compaction.badModel'), 'Claude 모델 이름이 올바르지 않아.'));
  const requestId = randomUUID();
  const initId = `lair-compact:${requestId}`;
  return new Promise<CompactResult>((resolve, reject) => {
    const child = spawnEngine('claude', binary, claudeArgs(input.model, input.threadId, { userMcp: input.userMcp === true, projectPath: input.projectPath, configDir: input.account?.home, web: input.web, instructionLanguage: input.instructionLanguage, appActions: input.appActions, appGuides: input.appGuides, commonMemory: input.commonMemory }),
      { cwd: input.projectPath, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    let outputBytes = 0;
    let stderr = '';
    let initialized = false;
    let dispatched = false;
    let closed = false;
    /** Awaiting natural exit after receiving a result or failure reason. */
    let final = false;
    let boundary: RecordValue | undefined;
    let summary: string | undefined;
    let summaryTail: CompactResult['summaryTail'];
    // Cumulative cost after compaction serves only as the next request's baseline.
    let costTotal: number | undefined;
    let failure: Error | undefined;
    /** Stopped by cancellation, timeout or processing limits. A received boundary still means success. */
    let stopReason: Error | undefined;
    const timers: ReturnType<typeof setTimeout>[] = [];

    function kill(signal: NodeJS.Signals): void {
      if (!closed && child.exitCode === null && child.signalCode === null) { try { child.kill(signal); } catch { /* Check on close. */ } }
    }

    /** Close input after the result and await natural exit. Clean up only this compaction process. */
    function end(): void {
      if (final) return;
      final = true;
      try { child.stdin.end(); } catch { /* Already closed. */ }
      timers.push(setTimeout(() => kill('SIGTERM'), EXIT_GRACE), setTimeout(() => kill('SIGKILL'), EXIT_GRACE + 3000));
    }

    /** Stop immediately without waiting for results so active compaction stops before writing a summary. */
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
        ? abortError('Context 줄이기를 중지했어.', wire('wireEngine.stop.compact'))
        : abortError('보내기 전에 중지했어. Claude에 보내지 않았어.', wire('wireEngine.stop.notSent', { engine: 'Claude' })));
    }

    function dispatch(): void {
      initialized = true;
      if (input.signal.aborted) { onAbort(); return; }
      dispatched = true;
      write({ type: 'user', message: { role: 'user', content: '/compact' }, parent_tool_use_id: null, session_id: input.threadId, uuid: requestId });
      timers.push(setTimeout(() => stop(new WireError(wire('wireEngine.compaction.timeout'), '5분 안에 끝나지 않아 멈췄어.')), COMPACT_TIMEOUT));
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
        // Compaction uses no tools. Deny any tool approval requests.
        if (object(message.request)?.subtype === 'can_use_tool') {
          write({ type: 'control_response', response: { subtype: 'success', request_id: id,
            response: { behavior: 'deny', message: engineText(ENGINE_TEXT.claudeAuxDenials, input.instructionLanguage).compactTool } } });
        } else write({ type: 'control_response', response: { subtype: 'error', request_id: id, error: engineText(ENGINE_TEXT.claudeAuxDenials, input.instructionLanguage).compactRequest } });
        return;
      }
      if (message.type === 'system') {
        if (message.subtype === 'status' && message.compact_result === 'failed' && !boundary) {
          failure = failureError(typeof message.compact_error === 'string' ? message.compact_error : '');
          end();
          return;
        }
        if (message.subtype === 'compact_boundary' && dispatched) boundary = message;
        return;
      }
      // Use the first user message after the boundary as the continuation summary, skipping replayed "Compacted" notices.
      if (message.type === 'user' && boundary && summary === undefined && message.isReplay !== true) {
        const value = messageText(message).trim();
        if (value) {
          const cut = value.length > SUMMARY_LIMIT;
          summary = cut ? `${value.slice(0, SUMMARY_LIMIT).replace(/[\uD800-\uDBFF]$/, '')}${SUMMARY_CUT_NOTE}` : value;
          if (cut) summaryTail = { chars: SUMMARY_CUT_NOTE.length, i18n: wire('wireEngine.compaction.summaryTruncated') };
        }
        return;
      }
      if (message.type === 'result') {
        // Match only our message. Observed results included IDs.
        const ids = [...(Array.isArray(message.user_message_uuids) ? message.user_message_uuids : []), message.user_message_uuid];
        if (!ids.includes(requestId)) return;
        if (typeof message.total_cost_usd === 'number' && Number.isFinite(message.total_cost_usd) && message.total_cost_usd >= 0) {
          costTotal = Math.round(message.total_cost_usd * 1e6) / 1e6;
        }
        if (!boundary && !failure) {
          const reason = typeof message.result === 'string' && message.result.trim() ? ` ${message.result.trim().slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '')}` : '';
          failure = new WireError(wire('wireEngine.compaction.noSignal', { reason }), `Claude가 줄였다는 신호 없이 끝났어.${reason}`);
        }
        end();
      }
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
      // A boundary confirms compaction regardless of later cancellation, timeout or exit.
      if (boundary && !failure) {
        const meta = object(boundary.compact_metadata) ?? {};
        const pre = count(meta.pre_tokens);
        const post = count(meta.post_tokens);
        const duration = count(meta.duration_ms);
        resolve({ ...(pre !== undefined ? { preTokens: pre } : {}), ...(post !== undefined ? { postTokens: post } : {}),
          ...(duration !== undefined ? { durationMs: duration } : {}), ...(summary ? { summary } : {}),
          ...(summary && summaryTail ? { summaryTail } : {}),
          ...(costTotal !== undefined ? { costTotalUsd: costTotal } : {}) });
        return;
      }
      // Attribute subsequent failures to the stop or timeout.
      if (stopReason) { reject(stopReason); return; }
      if (failure) { reject(failure); return; }
      const tail = stderr.trim().split('\n').slice(-3).join('\n');
      // Claude exits with this message before initialization for missing saved conversations. Avoid creating a new conversation.
      if (!initialized && /No conversation found with session ID/.test(stderr)) {
        reject(new WireError(wire('wireEngine.compaction.threadNotFound'), '줄일 Claude 대화를 찾지 못했어. 다음 요청은 새 Claude 대화에 앞선 기록을 넘겨 이어 가.'));
        return;
      }
      const tailText = tail ? `\n${tail}` : '';
      reject(new WireError(wire('wireEngine.compaction.exited', { status: String(signal ?? code), tail: tailText }), `Claude가 압축을 끝내기 전에 종료됐어 (${signal ?? code}).${tailText}`));
    });
    input.signal.addEventListener('abort', onAbort, { once: true });
    timers.push(setTimeout(() => { if (!initialized) stop(new WireError(wire('wireEngine.claude.timeout'), 'Claude Code가 제한 시간 안에 응답하지 않았어.')); }, INIT_TIMEOUT));
    try { write({ type: 'control_request', request_id: initId, request: { subtype: 'initialize' } }); }
    catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
  });
}
