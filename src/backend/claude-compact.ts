import { spawnEngine } from './engine-children';
import { randomUUID } from 'node:crypto';
import { MODEL, SESSION_ID, claudeArgs, reportedCost } from './claude-cli';
import type { CompactInput, CompactResult } from './engine-contract';
import { claudeAuxReader } from './engine-events-native';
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

function abortError(message: string, i18n: WireText): Error { return Object.assign(new Error(message), { name: 'AbortError', i18n }); }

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
    const lines = claudeAuxReader({ mode: 'compact', requestId, initId, reportCost: reportedCost(0, input.account) !== undefined, dispatch, control, end });
    const child = spawnEngine('claude', binary, claudeArgs(input.model, input.threadId, { userMcp: input.userMcp === true, projectPath: input.projectPath, configDir: input.account?.home, web: input.web, instructionLanguage: input.instructionLanguage, appActions: input.appActions, appGuides: input.appGuides, commonMemory: input.commonMemory }),
      { cwd: input.projectPath, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let closed = false;
    /** Awaiting natural exit after receiving a result or failure reason. */
    let final = false;
    let childError: Error | undefined;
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
      lines.stop();
      try { child.stdin.end(); } catch { /* Already closed. */ }
      kill('SIGTERM');
      timers.push(setTimeout(() => kill('SIGKILL'), 3000));
    }

    function write(value: unknown): void {
      if (closed || child.stdin.destroyed || !child.stdin.writable) throw new WireError(wire('wireEngine.compaction.connectionClosed'), 'Claude 연결이 닫혔어.');
      child.stdin.write(`${JSON.stringify(value)}\n`);
    }

    function onAbort(): void {
      stop(lines.phase() === 2
        ? abortError('Context 줄이기를 중지했어.', wire('wireEngine.stop.compact'))
        : abortError('보내기 전에 중지했어. Claude에 보내지 않았어.', wire('wireEngine.stop.notSent', { engine: 'Claude' })));
    }

    function dispatch(): void {
      if (input.signal.aborted) { onAbort(); return; }
      lines.dispatched();
      write({ type: 'user', message: { role: 'user', content: '/compact' }, parent_tool_use_id: null, session_id: input.threadId, uuid: requestId });
      timers.push(setTimeout(() => stop(new WireError(wire('wireEngine.compaction.timeout'), '5분 안에 끝나지 않아 멈췄어.')), COMPACT_TIMEOUT));
    }

    function control(id: string, tool: boolean): void {
      const denials = engineText(ENGINE_TEXT.claudeAuxDenials, input.instructionLanguage);
      if (tool) write({ type: 'control_response', response: { subtype: 'success', request_id: id,
        response: { behavior: 'deny', message: denials.compactTool } } });
      else write({ type: 'control_response', response: { subtype: 'error', request_id: id, error: denials.compactRequest } });
    }

    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: Buffer) => {
      try { lines.feed(chunk); } catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
    });
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-16 * 1024).replace(/^[\uDC00-\uDFFF]/, ''); });
    child.stdin.on('error', () => { /* If the child exits first, check on close. */ });
    child.on('error', error => { childError ??= error; lines.stop(true); stop(error); });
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
      try { lines.flush(); } catch { /* Ignore the final fragment. */ }
      const { status, text, error, totals } = lines.finish();
      if (status === 1) { resolve({ ...totals, ...(text ? { summary: text } : {}) }); return; }
      if (status === -2) { reject(stopReason); return; }
      if (status === -1) { reject(childError); return; }
      if (error) { reject(error); return; }
      const tail = stderr.trim().split('\n').slice(-3).join('\n');
      // Claude exits with this message before initialization for missing saved conversations. Avoid creating a new conversation.
      if (lines.phase() === 0 && /No conversation found with session ID/.test(stderr)) {
        reject(new WireError(wire('wireEngine.compaction.threadNotFound'), '줄일 Claude 대화를 찾지 못했어. 다음 요청은 새 Claude 대화에 앞선 기록을 넘겨 이어 가.'));
        return;
      }
      const tailText = tail ? `\n${tail}` : '';
      reject(new WireError(wire('wireEngine.compaction.exited', { status: String(signal ?? code), tail: tailText }), `Claude가 압축을 끝내기 전에 종료됐어 (${signal ?? code}).${tailText}`));
    });
    input.signal.addEventListener('abort', onAbort, { once: true });
    timers.push(setTimeout(() => { if (lines.phase() === 0) stop(new WireError(wire('wireEngine.claude.timeout'), 'Claude Code가 제한 시간 안에 응답하지 않았어.')); }, INIT_TIMEOUT));
    try { write({ type: 'control_request', request_id: initId, request: { subtype: 'initialize' } }); }
    catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
  });
}
