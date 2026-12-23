// Capture board channels for src/host/request-gate.ts, connected forwarding in src/desktop/guest-mode.ts and src/web/bridge.ts.
// Separate routes handle lair:board-add-image, lair:board-add-clip (backend 'board-add-clip' { boardId, file: '<uuid>.clip' }), thumbnails and lair:board-attach-image.
export const BOARD_CHANNELS = {
  'lair:boards-list': 'view',
  'lair:board-read': 'view',
  'lair:board-create': 'change',
  'lair:board-rename': 'change',
  'lair:board-duplicate': 'change',
  'lair:board-delete': 'change',
  'lair:board-add-text': 'change',
  'lair:board-move': 'change',
  'lair:board-save-text': 'change',
  'lair:board-delete-cards': 'change',
  'lair:board-restore-cards': 'change',
  'lair:board-transfer': 'change',
  'lair:board-attach': 'change',
  'lair:board-clip-frames': 'view',
} as const satisfies Record<string, 'view' | 'change'>;
// Thumbnail saves come from rendering. Keep them outside BoardAppAction and BOARD_CHANNELS and encode bytes as base64 only in transit.
export const BOARD_THUMB_CHANNELS = {
  'lair:board-set-thumb': 'change',
} as const satisfies Record<string, 'view' | 'change'>;
