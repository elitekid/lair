import { createHash } from 'node:crypto';
import { precheckEnvironment, runLocalCommand } from './local-command';
import type { LocalTask, Observation } from './runner';
import { redactProviderKeys } from '../provider-accounts';
import { redactCommandEcho } from '../schedule-precheck';
import { AUTO_OUTPUT_HEAD_CHARS } from '../store-automation';
export function createObserver() {
  let env: { value: NodeJS.ProcessEnv; at: number } | undefined;
  return {
    async observe(task: LocalTask, signal: AbortSignal): Promise<Observation> {
      const now = Date.now();
      if (!env || now - env.at >= 60000 || now < env.at) env = { value: precheckEnvironment(), at: now };
      const outcome = await runLocalCommand(task.command, task.cwd, task.timeoutSeconds * 1000, signal, env.value);
      if (outcome.kind === 'aborted') return { result: 'empty', hash: '', head: '', aborted: true };
      const output = outcome.kind === 'fail' ? outcome.stdout + outcome.stderr : outcome.stdout;
      return { result: outcome.kind === 'run' ? 'ok' : outcome.kind === 'empty' ? 'empty' : outcome.fail === 'timeout' ? 'timeout' : 'fail',
        exitCode: outcome.kind === 'run' ? 0 : outcome.kind === 'empty' ? 1 : outcome.exitCode,
        hash: createHash('sha1').update(output).digest('hex'),
        head: redactProviderKeys(redactCommandEcho(output.slice(0, 8000).replace(/[\uD800-\uDBFF]$/, ''), task.command)).slice(0, AUTO_OUTPUT_HEAD_CHARS).replace(/[\uD800-\uDBFF]$/, ''),
        restoreFolder: outcome.kind === 'fail' && outcome.fail === 'spawn' };
    },
  };
}

