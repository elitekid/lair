// Initial screen readiness stages. After 20 seconds show only a slow startup notice. Open automatically when ready without treating delay as failure.
// Branch solely on stage values without comparing backend messages.

import type { UpgradeStep } from '../shared/startup-record.js';

export type StartupPhase = 'waiting' | 'slow' | 'ready' | 'failed';

/** Match the startup veil removal threshold (CAP_MS in boot-veil.ts). */
const SLOW_MS = 20_000;

let phase: StartupPhase = 'waiting';
let slowTimer: ReturnType<typeof setTimeout> | undefined;

export const startupPhase = (): StartupPhase => phase;

// Step of a startup that updates the records, signaled by the desktop main process. Always empty on web task screens.
let step: UpgradeStep = '';
export const startupStep = (): UpgradeStep => step;
/** Return false when nothing changed. */
export function setStartupStep(next: UpgradeStep): boolean {
  if (step === next) return false;
  step = next;
  return true;
}

/** Run once at startup. Switch to 'slow' and notify if still pending at the threshold. */
export function armStartup(onSlow: () => void): void {
  slowTimer = setTimeout(() => {
    slowTimer = undefined;
    if (phase !== 'waiting') return;
    phase = 'slow';
    onSlow();
  }, SLOW_MS);
}

/** Finalize the stage and clear the timer on first state ('ready') or backend stop ('failed'). Also used on window close. */
export function endStartup(next: 'ready' | 'failed'): void {
  clearTimeout(slowTimer);
  slowTimer = undefined;
  phase = next;
}
