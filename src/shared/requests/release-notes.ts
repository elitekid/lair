// Versioned release note request and snapshot types. src/backend/release-notes-state.ts handles policy.

/** Snapshot status. A null seen indicates no stored field after upgrading from before this feature. An empty string marks a new data folder silently recorded at first launch. */
export interface ReleaseNotesView { seen: string | null; showAfterUpdate: boolean }

/** Release note request. */
export type ReleaseNotesRequest =
  /** Record the version whose release notes card was shown (x.y.z only, scoped to the data directory). The UI sends this internal request on display. Block AI app actions. Returns Snapshot. */
  | { kind: 'release-notes-seen'; version: string }
  /** Toggle the release notes card after updates (app setting, default on). Returns Snapshot. */
  | { kind: 'set-release-notes-after-update'; enabled: boolean };
