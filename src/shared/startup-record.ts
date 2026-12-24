/** Startup record: fixed limits and the shapes exchanged between the desktop, the backend and the report. */

/** How long pauses are recorded once the app is up. */
export const STARTUP_WATCH_MS = 180_000;
/** Shorter pauses are not recorded. */
export const STARTUP_STALL_MS = 200;

export type StartupStage = 'open' | 'backup' | 'convert' | 'compact' | 'load' | 'prepare' | 'ready';
/** What a start that updates the records is doing now. An empty string means none of these. */
export const UPGRADE_STEPS = ['backup', 'convert', 'compact', 'index'] as const;
export type UpgradeStep = typeof UPGRADE_STEPS[number] | '';
export type StallPlace = 'screen' | 'main' | 'backend';

/** What the desktop tells the backend. Times are epoch milliseconds. */
export type StartupMark =
  | { name: 'first-paint' | 'input-ready'; at: number }
  | { name: 'stall'; place: 'screen' | 'main'; at: number; ms: number }
  | { name: 'memory'; bytes: number };

/** `at` counts from the process start. `work` is a request kind. */
export interface StartupStall { place: StallPlace; at: number; ms: number; work?: string }

/** One startup. Holds numbers, versions and fixed codes only: no paths, titles, file names or accounts. Every time except `at` counts in milliseconds from the process start. */
export interface StartupRecord {
  /** Process start, epoch milliseconds. */
  at: number;
  version: string;
  previous?: string;
  afterUpdate: boolean;
  /** Storage format before and after. */
  format?: { from: number; to: number };
  appCode: number;
  backend: number;
  stages: Partial<Record<StartupStage, number>>;
  firstPaint?: number;
  inputReady?: number;
  stalls: { count: number; ms: number; list: StartupStall[] };
  cleanup?: { start: number; end?: number; files: number; matched?: number };
  chats?: number;
  requests?: number;
  memory?: { app?: number; backend: number; free: number; total: number };
  diskFree?: number;
}
