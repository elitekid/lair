// Native app instance, quit and update startup calls (native/processes/desktop_life.pruv).
import { getSystemErrorMap } from 'node:util';

/** A failed native file call. call is empty when nothing failed. */
export interface LifeFault {
  call: string;
  os: number;
  name: string;
  path: string;
  dest: string;
}

export interface LifeLaunch {
  purpose: string;
  hasLink: boolean;
  link: string;
  quit: boolean;
  hasBackup: boolean;
  backup: string;
  hasData: boolean;
  data: string;
  hasRoot: boolean;
  root: string;
}

export interface LifeNative {
  lifeClassifyLaunch(argv: string[], linkFlag: string, dataFlag: string, startFlag: string): LifeLaunch;
  lifeWithLaunchFlags(args: string[], flags: string[], linkFlag: string): string[];
  lifeWithoutValueFlag(args: string[], flag: string): string[];
  lifeWithoutStandaloneFlag(args: string[], flag: string, dataFlag: string): string[];
  lifeHasStandaloneFlag(args: string[], flag: string, dataFlag: string): boolean;
  lifeLinkRegistrationWanted(windows: boolean, packaged: boolean, purpose: string, hasData: boolean, envSet: boolean): boolean;
  lifeDataDirectory(hasGiven: boolean, given: string, purpose: string, fromEnv: string, appData: string, legacyName: string, database: string, defaultName: string): {
    action: string; path: string; tighten: number; mode: number; call: string; os: number; name: string; faultPath: string;
  };
  lifeCanonicalPath(path: string): string;
  lifeNewerBuild(candidate: string, current: string): boolean;
  lifeProcessAlive(pid: number): boolean;
  lifeWriteInstanceRecord(dataDirectory: string, executable: string, build: string, packaged: boolean, pid: number, startedAt: string): boolean;
  lifeReadInstanceRecord(dataDirectory: string): { found: boolean; execPath: string; build: string; hasPackaged: boolean; packaged: boolean; waitsForReady: boolean };
  lifeRemoveInstanceRecord(dataDirectory: string, pid: number): boolean;
  lifeIsQuitId(value: string): boolean;
  lifeCleanQuitRequests(dataDirectory: string, now: number): boolean;
  lifeWriteQuitOutcome(dataDirectory: string, quitId: string, outcome: string, pid: number, now: number, stamp: string): LifeFault & { done: boolean };
  lifeReadInstancePid(dataDirectory: string): number;
  lifeTakeoverOutcome(dataDirectory: string, id: string): string | null;
  lifeQuitStart(dataDirectory: string, quitId: string): number;
  lifeQuitTick(dataDirectory: string, quitId: string, pid: number, startedAt: number, graceStart: number, delivered: boolean, now: number): { action: string; graceStart: number; delivered: boolean };
  lifeClaimPlan(argv: string[], quit: boolean, hasBackup: boolean, purpose: string): { conflict: boolean; noPrompt: boolean; refused: string };
  lifeTakeoverStart(dataDirectory: string, appBuild: string, packaged: boolean): { action: string; execPath: string };
  lifeTakeoverExpired(startedAt: number, now: number): boolean;
  lifeTakeoverTick(dataDirectory: string, id: string, requested: boolean, startedAt: number, now: number): string;
  lifeTakeoverStillReady(pid: number, startedAt: number, now: number): boolean;
  lifeSecondInstance(dataJson: string, folder: string, appBuild: string, hasExplicit: boolean, explicit: string, resolved: string, planQuit: boolean, planLink: boolean,
    hasPending: boolean, pendingPid: number, pendingStarted: number, pendingBuild: string, pendingExec: string, now: number): { action: string; delay: number; unprompted: boolean };
  lifePrivatePathFault(path: string, wanted: string): LifeFault & { fault: string };
  lifeJudgeAclReport(output: string, mask: number): string;
  lifeTrialStart(stage: string, toBuild: string, appBuild: string): boolean;
  lifeTrialHelperWanted(resumed: boolean, sameJob: boolean, stage: string, active: readonly string[]): boolean;
  lifeHelperCanRollBack(state: string): boolean;
  lifeTrimUnits(text: string, limit: number): string;
  lifeHealthGate(written: boolean, failed: boolean, backendReady: boolean, painted: boolean, remoteWasOn: boolean, remoteOn: boolean): boolean;
  lifeResultKey(jobId: string, outcome: string, stamp: string): string;
  lifeAnnounceStep(key: string, lastKey: string, shown: boolean, announced: string): string;
  lifeAnnounceReason(reason: string): string;
  lifeUpdateStatusKey(statusJson: string): string;
  lifeStartupApplying(stage: string, toBuild: string, appBuild: string): boolean;
  lifeStartupBlocks(helper: string, stamp: number, now: number): boolean;
  lifeResumeRelevant(active: boolean, stage: string): boolean;
  lifeRestorePrevious(previous: string): LifeFault & { done: boolean };
  lifeHandoffExhausted(count: number): boolean;
  lifePathExists(path: string): boolean;
  lifeFirstExisting(paths: string[]): string;
  lifeTrialTimeLeft(written: boolean, startedAt: number, healthSeconds: number, observeSeconds: number, now: number): number;
  lifeUpdatePlatform(platform: string, assetKeys: readonly string[]): string;
  lifeUpdateLaunchArgs(argv: string[], explicit: boolean, dataDirectory: string, feed: string, linkFlag: string): string[];
  lifeLaunchKind(system: string, viaAgent: boolean): string;
}

export const LIFE_NATIVE: (keyof LifeNative)[] = [
  'lifeClassifyLaunch', 'lifeWithLaunchFlags', 'lifeWithoutValueFlag', 'lifeWithoutStandaloneFlag', 'lifeHasStandaloneFlag',
  'lifeLinkRegistrationWanted', 'lifeDataDirectory', 'lifeCanonicalPath', 'lifeNewerBuild', 'lifeProcessAlive',
  'lifeWriteInstanceRecord', 'lifeReadInstanceRecord', 'lifeRemoveInstanceRecord', 'lifeIsQuitId', 'lifeCleanQuitRequests',
  'lifeWriteQuitOutcome', 'lifeReadInstancePid', 'lifeTakeoverOutcome', 'lifeQuitStart', 'lifeQuitTick', 'lifeClaimPlan',
  'lifeTakeoverStart', 'lifeTakeoverExpired', 'lifeTakeoverTick', 'lifeTakeoverStillReady', 'lifeSecondInstance',
  'lifePrivatePathFault', 'lifeJudgeAclReport', 'lifeTrialStart', 'lifeTrialHelperWanted', 'lifeHelperCanRollBack',
  'lifeTrimUnits', 'lifeHealthGate', 'lifeResultKey', 'lifeAnnounceStep', 'lifeAnnounceReason', 'lifeUpdateStatusKey',
  'lifeStartupApplying', 'lifeStartupBlocks', 'lifeResumeRelevant', 'lifeRestorePrevious', 'lifeHandoffExhausted',
  'lifePathExists', 'lifeFirstExisting', 'lifeTrialTimeLeft', 'lifeUpdatePlatform', 'lifeUpdateLaunchArgs', 'lifeLaunchKind',
];

/** The error node:fs would have thrown for a failed native file call. */
export function lifeError(fault: Omit<LifeFault, 'dest'> & { dest?: string }): NodeJS.ErrnoException {
  const errors = getSystemErrorMap();
  const found = fault.name ? [...errors].find(([, [name]]) => name === fault.name) : undefined;
  const errno = found ? found[0] : -fault.os;
  const [code, description] = found?.[1] ?? errors.get(errno) ?? [fault.name || 'EIO', 'unknown error'];
  const path = fault.path ? ` '${fault.path}'` : '';
  const dest = fault.dest ? ` -> '${fault.dest}'` : '';
  return Object.assign(new Error(`${code}: ${description}, ${fault.call}${path}${dest}`), {
    errno, code, syscall: fault.call, ...(fault.path ? { path: fault.path } : {}), ...(fault.dest ? { dest: fault.dest } : {}),
  });
}
