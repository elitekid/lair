// Re-export storage, checkpoint vault and change collection for write delegation fixtures in the test process. Bundle as dist/char/write-fixture.cjs.
// Use in the test process while the backend is closed to seed delegation records and snapshots.
export { delegationsOf } from '../../../src/backend/live-copies.ts';
export { SessionStore } from '../../../src/backend/store.ts';
export { CheckpointVault } from '../../../src/backend/checkpoints.ts';
export { collectChanges, placeDir, createPlace, aggregateStatus, writeDeliveryBlock, writeResultBody } from '../../../src/backend/delegation-write.ts';
export { buildHandoff } from '../../../src/backend/handoff.ts';
