import { precheckEnvironment } from './local-command';
import { RAN, observeCommand, shellCall } from './command-native';
import type { LocalTask, Observation } from './runner';
import { redactProviderKeys } from '../provider-accounts';
import { AUTO_OUTPUT_HEAD_CHARS } from '../store-automation';

export function createObserver() {
  let env: { value: NodeJS.ProcessEnv; at: number } | undefined;
  return {
    async observe(task: LocalTask, signal: AbortSignal): Promise<Observation> {
      const now = Date.now();
      if (!env || now - env.at >= 60000 || now < env.at) env = { value: precheckEnvironment(), at: now };
      const ran = await observeCommand(shellCall(task.cwd, env.value), task.command, task.timeoutSeconds * 1000, signal);
      if (ran.kind === RAN.aborted) return { result: 'empty', hash: '', head: '', aborted: true };
      return { result: ran.kind === RAN.ok ? 'ok' : ran.kind === RAN.empty ? 'empty' : ran.kind === RAN.timeout ? 'timeout' : 'fail',
        exitCode: ran.kind <= RAN.exit ? ran.code : undefined,
        hash: ran.hash,
        head: redactProviderKeys(ran.head).slice(0, AUTO_OUTPUT_HEAD_CHARS).replace(/[\uD800-\uDBFF]$/, ''),
        restoreFolder: ran.kind === RAN.spawn };
    },
  };
}
