/** Web-only connection status observed by this browser. Missing values are unknown and do not indicate success. */
export interface WebConnectionState {
  address: string;
  secure: boolean;
  tunnel: string;
  /** External login check. login means a non-Lair 401, redirect means redirected, reached means Lair responded and null means unchecked. */
  gate: 'login' | 'redirect' | 'reached' | null;
  register: { at: string; expiresAt: string; permission: string } | null;
  /** Protocol compatibility after the app WebSocket hello, null before the handshake. */
  contract: boolean | null;
  socket: 'connecting' | 'connected' | 'reconnecting' | 'revoked' | 'failed';
  /** Last successful request through the backend (ISO), or null if none. */
  runnerAt: string | null;
  /** Video codec probe results and whether this window has rendered its first frame. */
  screenVideo: 'unknown' | 'none' | 'no-candidate' | 'candidate' | 'seen';
  /** Workspace engine status summary from Snapshot.engines, null until received. */
  engines: { ready: number; total: number; detail: string } | null;
}
