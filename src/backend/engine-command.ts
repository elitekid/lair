// Run short Grok and agy status commands and collect output. ACP and Claude sign-in commands have separate termination logic.
import { spawnEngine } from './engine-children';
import type { EngineId } from '../shared/contracts';
import { WireError, type WireText } from '../shared/i18n/wire';

/** Detect stdin write failure when the child exits before reading input. Check only error.code (EOF on Windows writes). */
export function stdinGone(error: unknown): boolean {
  const code = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ECONNRESET' || code === 'EOF';
}

export function runCollectedCommand(engine: EngineId, binary: string, args: string[], env: NodeJS.ProcessEnv, cwd: string,
  timeoutMs: number, maxOutput: number, messages: { timeout: string; timeoutI18n?: WireText; aborted: string },
  signal?: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) { reject(Object.assign(new Error(messages.aborted), { name: 'AbortError' })); return; }
    const child = spawnEngine(engine, binary, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); fn(); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done(() => reject(messages.timeoutI18n ? new WireError(messages.timeoutI18n, messages.timeout) : new Error(messages.timeout))); }, timeoutMs);
    const onAbort = () => { child.kill('SIGKILL'); done(() => reject(Object.assign(new Error(messages.aborted), { name: 'AbortError' }))); };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', chunk => { if (stdout.length < maxOutput) stdout += String(chunk); });
    child.stderr.on('data', chunk => { if (stderr.length < maxOutput) stderr += String(chunk); });
    child.on('error', error => done(() => reject(error)));
    child.on('close', code => done(() => resolvePromise({ code, stdout, stderr })));
  });
}
