// Note channels for src/host/request-gate.ts, connected forwarding in src/desktop/guest-mode.ts and src/web/bridge.ts.
// Note export (remote:export-note) uses a separate route.
export const NOTE_CHANNELS = {
  'lair:notes-list': 'view',
  'lair:note-read': 'view',
  'lair:notes-search': 'view',
  'lair:note-save': 'change',
  'lair:note-delete': 'change',
} as const satisfies Record<string, 'view' | 'change'>;
