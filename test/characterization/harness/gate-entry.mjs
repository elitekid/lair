// Wrap createNodeRequestGate for tests in the dist/char/gate-entry.cjs bundle.
// Tests supply a callBackend adapter that matches IDs over the worker port. Stub all other dependencies.
import { createNodeRequestGate } from '../../../src/server/node-consumers.ts';

// Re-export the engine list from contracts so backend.mjs can derive environment variable names that block engine execution.
export { ENGINE_IDS } from '../../../src/shared/contracts.ts';

const DOOR_INSTANCE = 'char-door';

// Omit the optional sendAppEvent dependency when absent to suppress events.
export function createCharGate({ dataDirectory, callBackend, sendAppEvent }) {
  const door = { doorInstanceId: DOOR_INSTANCE, registryEpoch: 1, cleanupBarrier: null, cleanupDone: new Set(), deviceAuth: new Map(), lastAuthRevision: 0 };
  return createNodeRequestGate({
    dataDirectory,
    callBackend,
    terminals: () => null,
    getQuitting: () => false,
    getRemoteTransition: () => false,
    getBackendFailure: () => null,
    getRemoteDoorInstanceId: () => DOOR_INSTANCE,
    doorEpochState: () => door,
    remotePicks: new Map(),
    selectedWorkspace: () => null,
    ...(sendAppEvent ? { sendAppEvent } : {}),
  });
}

export const DOOR_INSTANCE_ID = DOOR_INSTANCE;
