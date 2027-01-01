import { ExecutionUnknownError, WorkerTimeoutError, withPartial, type EngineInput, type WorkerInput, type WorkerResult } from '../engine-contract';
import { acpOutput } from '../engine-rpc-native';
import { workerPrompt } from '../claude-worker';
import type { AcpAgentSpec } from './agents';
import { runAcpSession, workerBoundary, type AcpSessionOptions } from './engine';
import { abortError } from './rpc';

const LEFTOVER_NOTE = '엔진 쪽 대화 기록이 남습니다';
/** Usage covers a single prompt result. */
const USAGE_SCOPE = 'acp-result-v1';
/** Research and generation use read-only settings. Writing and verification force prompts. engine.ts evaluates permissions by mode. */
export async function runWorker(spec: AcpAgentSpec, bin: string, input: WorkerInput, options: Pick<AcpSessionOptions, 'rememberModels' | 'rememberDefaultModel'> = {}): Promise<WorkerResult> {
  const mode = input.mode;
  const readMode = mode === 'research' || mode === 'generate';
  if (readMode ? !spec.readOnly : !spec.approvalsEnforced) throw new Error(spec.workerNote ?? '이 엔진은 이 위임 모드의 도구 제한을 앱에서 강제하지 못합니다.');
  if (mode === 'write' && !input.writeRoot) throw new Error('쓰기 작업자에 사본 위치가 없습니다.');
  if (input.signal.aborted) throw abortError();
  let id: string | undefined; let timedOut = false; let failure: unknown;
  const controller = new AbortController();
  const abort = () => controller.abort(); input.signal.addEventListener('abort', abort, { once: true });
  if (input.signal.aborted) abort();
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, input.timeoutMs);
  // Emit one start and one end per shared tool entry. The event has no dedicated fields for exit code or output tail.
  const onToolEvent: EngineInput['onEvent'] = event => {
    if (event.kind === 'activity-dropped') input.onActivityDropped?.();
    if (event.kind === 'activity') {
      const { id, kind, action, status, title } = event.activity;
      output.worker(input, { id, kind, status, title, target: title, action });
    }
  };
  const output = acpOutput(false, input.onActivity ? onToolEvent : () => {}, true);
  try {
    const result = await runAcpSession(spec, bin, { requestId: 'worker', attemptId: 'worker', projectPath: input.directory, model: input.model, approval: 'ask', instructionLanguage: input.instructionLanguage, textLanguage: input.textLanguage,
      prompt: workerPrompt(input), signal: controller.signal, onEvent: input.onActivity ? onToolEvent : () => {},
      onApproval: async request => input.capabilities.shell === 'approval' && input.onApproval ? input.onApproval(request) : 'decline' },
    { ...options, output, worker: true, workerMode: mode, capabilities: input.capabilities, ...(input.writeRoot ? { writeRoot: input.writeRoot } : {}), onPid: input.onPid, onSession: value => { id = value; } });
    if (!controller.signal.aborted) input.onAnswer?.({ reply: result.reply, usage: result.usage, models: result.models });
    // Show on the card when the engine cannot delete worker conversations from its history.
    // runAcpSession supplies treeReaped to report process cleanup. Absence means cleanup was skipped.
    const reaped = (result as { treeReaped?: boolean | null }).treeReaped;
    return { reply: result.reply, usage: result.usage, models: result.models, boundary: workerBoundary(mode), usageScope: USAGE_SCOPE, ...(id && !spec.deleteSession ? { leftover: LEFTOVER_NOTE } : {}), ...(reaped !== undefined ? { treeReaped: reaped } : {}) };
  } catch (e) {
    failure = e instanceof ExecutionUnknownError ? e : timedOut ? new WorkerTimeoutError(Math.round(input.timeoutMs / 60000)) : input.signal.aborted ? abortError() : e;
    // Preserve cleanup status when substituting cancellation or timeout errors.
    const reaped = (e as { treeReaped?: boolean | null } | undefined)?.treeReaped;
    if (failure !== e && failure instanceof Error && reaped !== undefined) Object.assign(failure, { treeReaped: reaped });
    // Carry received text and usage into cancellation or timeout errors and add boundary and usage scope.
    if (failure instanceof Error) {
      const earlier = (e as { partial?: object } | undefined)?.partial;
      withPartial(failure, { ...earlier, boundary: workerBoundary(mode), usageScope: USAGE_SCOPE });
    }
    throw failure;
  }
  finally {
    clearTimeout(timer); input.signal.removeEventListener('abort', abort);
    // Delete conversations only where supported (OpenCode). Report retained Kiro and Qwen history via leftover.
    if (id && !spec.deleteSession && failure instanceof Error) Object.assign(failure, { leftover: LEFTOVER_NOTE });
    if (id && spec.deleteSession) {
      try { await spec.deleteSession(bin, id, input.directory); }
      catch (cleanup) { if (failure instanceof Error) Object.assign(failure, { cleanupError: cleanup instanceof Error ? cleanup.message : String(cleanup) }); /* Preserve successful results. Undeleted conversations remain in engine history. */ }
    }
  }
}
