// Engine check, install, update and executable selection types handled by src/backend/requests/engines.ts.
import type { EngineId } from '../core-types';

/** Engine request. */
export type EngineRequest =
  | { kind: 'check-engine'; engine?: EngineId }
  /** Start the official installer and return the job ID immediately. */
  | { kind: 'engine-install'; engine: EngineId }
  | { kind: 'engine-install-cancel'; engine: EngineId; jobId: string }
  /** Upgrade the detected installation using its official method. Reject commands and paths. */
  | { kind: 'engine-update'; engine: EngineId }
  | { kind: 'engine-update-cancel'; engine: EngineId; jobId: string }
  /** Upgrade engines with confirmed in-app updates one at a time. Supply engines to retry only eligible members of that set. Fix the target list and return immediately. If already running, return current status. Returns Snapshot. */
  | { kind: 'engine-update-all'; engines?: EngineId[] }
  /** Cancel remaining engine updates in the batch. Apply individual cancellation rules to active updates, waiting for file changes to finish. Returns Snapshot. */
  | { kind: 'engine-update-all-cancel'; batchId: string }
  /**
   * Specify the engine executable via path, an absolute path on the host of up to 4096 characters.
   * Set null to clear the override and restore automatic discovery. Returns EnginePathResult. Send only to hosts supporting engine-path.
   */
  | { kind: 'engine-path'; engine: EngineId; path: string | null };
