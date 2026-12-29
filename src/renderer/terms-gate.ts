// The terms of use come first on this computer. Kept apart from first-run.ts so the connection screens can ask without an import cycle.
import type { Snapshot } from '../shared/contracts.js';
import { t as startText } from '../shared/i18n/start.js';
import { toast } from './modals.js';
import { app } from './state.js';

/** The first-run screen still waits for the person to agree to the terms of use. A connected host is not asked from here. */
export function termsPending(snapshot: Snapshot | null | undefined): boolean {
  return Boolean(snapshot && !snapshot.firstRun.finished && !snapshot.firstRun.termsAgreed) && window.lair?.remote.mode !== 'remote';
}

/** Connecting to or opening another computer waits for the terms of use too. Says why when it refuses. */
export function refuseUntilTerms(): boolean {
  if (!termsPending(app.snapshot)) return false;
  toast(startText('start.gate.terms'));
  return true;
}
