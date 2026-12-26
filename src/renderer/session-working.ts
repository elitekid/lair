// Shared chat activity checks for sidebar cards, list rows and pane headers, extracted unchanged from sidebar.ts.
import type { SessionSummary } from '../shared/contracts.js';
import { screenRunning } from './sub-session-strip.js';

export const BUSY = new Set(['running', 'waiting-approval', 'stopping']);
/** Show progress cards during replies and context compaction. */
export function isBusy(summary: SessionSummary) { return BUSY.has(summary.status) || summary.compacting === true; }
/** Keep chats with background delegations or delegated screen work in the working group even after requests finish. */
export function isWorking(summary: SessionSummary) { return isBusy(summary) || Boolean(summary.delegating) || screenRunning(summary.id).n > 0; }
/** Exclude approval waits from card shimmer and list elapsed time because they await user input. */
export function isRowWorking(summary: SessionSummary) { return isWorking(summary) && summary.status !== 'waiting-approval'; }
