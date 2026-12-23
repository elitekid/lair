// Browser handoff and takeover wait records and desktop notifications.
// The request ends at handoff. Only turn.browser.waits remains in history. src/backend/browser-wait.ts handles decisions.
import { BROWSER_GIVE_BACK_AUTOS, type BROWSER_WAIT_KINDS, type BROWSER_WAIT_STATES } from './schedule-lists';

/** One pending tab return in request history. */
export interface BrowserWait {
  id: string;
  /** handoff follows browser_handoff. takeover indicates an AI action reached a tab under manual user control. */
  kind: (typeof BROWSER_WAIT_KINDS)[number];
  tabId: string;
  /** First line of the handoff reason, up to 300 characters (handoff only). */
  reason?: string;
  /** URL at handoff without username, password, query or hash. */
  url?: string;
  at: string;
  /** waiting awaits return. returned follows manual return, a new message or the next request reclaiming the tab. closed follows tab closure or unsharing. */
  state: (typeof BROWSER_WAIT_STATES)[number];
  endedAt?: string;
  /** Automatic return after interaction stopped (idle) or without interaction (untouched). */
  auto?: BrowserGiveBackAuto;
}

/**
 * Desktop informs the backend that user control ended after handoff (human) or takeover.
 * returned means manual return, taken means another request reclaimed the tab, closed and unshared indicate closure and unsharing, and ended follows a backend stop.
 */
export interface BrowserHumanEnd {
  kind: 'browser-human-end';
  sessionId: string;
  tabId: string;
  why: (typeof BROWSER_HUMAN_END_WHYS)[number];
  /** Present only for automatic return due to inactivity. */
  auto?: BrowserGiveBackAuto;
}

/** Desktop signals user takeover of an AI tab. A user message in that chat reclaims the tab regardless of attempt. */
export interface BrowserHumanStart {
  kind: 'browser-human-start';
  sessionId: string;
  tabId: string;
}

/** Two desktop notifications to the backend about user control. */
export type BrowserHumanNote = BrowserHumanStart | BrowserHumanEnd;

/** Return control to the AI after this period without user input. Define the two-minute timeout only here. */
export const BROWSER_GIVE_BACK_IDLE_MS = 120_000;

/** idle follows interaction and untouched indicates none. Derive from generated schedule-lists based on the phone contract. */
export { BROWSER_GIVE_BACK_AUTOS };
export type BrowserGiveBackAuto = (typeof BROWSER_GIVE_BACK_AUTOS)[number];

/** Canonical end reasons shared by desktop TakeoverEnd and backend validation. */
export const BROWSER_HUMAN_END_WHYS = ['returned', 'taken', 'closed', 'unshared', 'ended'] as const;

/** Maximum wait records per request. */
export const BROWSER_WAIT_LIMIT = 10;
