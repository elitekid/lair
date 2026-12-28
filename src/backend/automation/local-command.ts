import { commandEnvironment } from '../command-run';

/** Grace period between SIGTERM and SIGKILL, shared with script-host.ts. */
export const KILL_GRACE_MS = 3000;
/** Existing cleanup wait threshold. Keep the execution lease until cleanup actually finishes even beyond this threshold. */
export const TERMINATE_CAP_MS = 8000;
/** A timer delayed beyond this threshold suggests system sleep or an app stall. */
export const LATE_TIMER_MS = 2000;

/** Extend PATH as for engines and remove LAIR_ variables (app, remote and delegation secrets) and Node execution variables. */
export function precheckEnvironment(): NodeJS.ProcessEnv {
  const env = commandEnvironment();
  for (const key of Object.keys(env)) if (/^LAIR_/i.test(key) || key === 'ELECTRON_RUN_AS_NODE' || key === 'NODE_OPTIONS') delete env[key];
  return env;
}

/** Shell and arguments for one-line commands. script-host.ts uses the same shell. */
export function shellInvocation(command: string): { shell: string; args: string[] } {
  const win = process.platform === 'win32';
  return { shell: win ? 'cmd.exe' : process.env.SHELL || '/bin/sh', args: win ? ['/d', '/s', '/c', `"${command}"`] : ['-lc', command] };
}
