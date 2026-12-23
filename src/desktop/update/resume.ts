// Pure startup decision after helper termination. Performs no file reads.
import { requireAssets } from '../assets-native';
import type { UpdateJob } from './types';
import { ACTIVE_STAGES } from './workdir';

/**
 * none logs and opens normally. hold finalizes a pre-swap interruption. watch restarts the script and monitors the newly installed build as a trial.
 * finish restarts the script while the app continues without monitoring. handoff exits the app and delegates to the script.
 */
const DECISIONS = ['none', 'hold', 'watch', 'finish', 'handoff'] as const;
export type ResumeDecision = typeof DECISIONS[number];

export interface ResumeFacts {
  job: UpdateJob;
  /** Whether result.json belongs to this job ID. */
  resultForJob: boolean;
  /** Stage names for this job from move-log.json. */
  moveSteps: ReadonlySet<string>;
  /** Whether fail-<job ID>.json exists. */
  failMark: boolean;
  /** Whether the installed inode matches the staged inode recorded before swap in swap-<job ID>.ino. */
  swapMarkMatches: boolean;
  /** Running app build. */
  appBuild: string;
}

export function decideResume(facts: ResumeFacts): ResumeDecision {
  const { job, resultForJob, moveSteps, failMark, swapMarkMatches, appBuild } = facts;
  const index = requireAssets().updateResume({
    stage: job.stage, fromBuild: job.fromBuild, toBuild: job.toBuild, appBuild,
    resultForJob, steps: [...moveSteps], failed: failMark, swapped: swapMarkMatches,
  }, ACTIVE_STAGES);
  return DECISIONS[index];
}
