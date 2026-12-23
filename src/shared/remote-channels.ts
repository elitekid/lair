// Remote request channel and door action names only.
// tsc requires each new channel here, in src/host/request-gate.ts and in src/shared/app-action-coverage.ts.
// Exclude notification-only events (remote:hello, permission, speech-status, attention-count, terminal-state, terminals-changed, restarting and pc-away).

/** Connected clients return UI command responses to the host as [callId, result]. */
export const REMOTE_APP_COMMAND_REPLY = 'remote:app-command-reply';

/** All remote:* and internal:* request channels from device to host. */
export const REMOTE_REQUEST_CHANNELS = [
  'remote:file-info',
  'remote:speech',
  'remote:export-session',
  'remote:export-delegation',
  'remote:export-note',
  'remote:export-browser-record',
  'remote:editors',
  'remote:open-in-editor',
  'remote:version-copy',
  'remote:host-admin',
  'remote:screen-settings',
  'remote:save-file',
  'remote:export-session-to',
  'remote:save-diagnostics',
  'remote:attach-pc-files',
  'remote:logs',
  'remote:restart',
  'remote:update',
  'remote:update-apply',
  'remote:browser',
  'remote:backup',
  'remote:restore-inspect',
  'remote:restore',
  'remote:last-restore',
  'remote:import-inspect',
  'remote:import-run',
  'remote:browse',
  'remote:pick',
  'remote:pc-presence',
  'remote:theme-asset-read',
  'remote:theme-read',
  'remote:theme-transfer',
  'remote:theme-request',
  'remote:theme-package',
  REMOTE_APP_COMMAND_REPLY,
  'internal:dictation',
  'internal:canvas-source',
  'internal:file-source',
  'internal:commit-upload',
] as const;

export type RemoteRequestChannel = typeof REMOTE_REQUEST_CHANNELS[number];

/** door:* actions handled by the remote door itself, matching keys in src/remote/runtime.ts. */
export const DOOR_ACTIONS = [
  'device.list',
  'device.rename',
  'device.rename-other',
  'device.lower-permission',
  'device.revoke',
  'remote.disable',
  'remote.status',
] as const;

export type DoorActionName = typeof DOOR_ACTIONS[number];
