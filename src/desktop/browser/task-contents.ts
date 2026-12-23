import type { WebContents } from 'electron';

// Mark script task webContents. Task tabs share the user partition but lack a session-runtime.ts owner.
// The runtime lets marked downloads proceed. The task lease saves them via will-download.
// Keep this separate to avoid importing task-lease.ts from session-runtime.ts. Entries expire with webContents.
export const taskContents = new WeakSet<WebContents>();
