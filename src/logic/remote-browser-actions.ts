// Build the gateway's remote browser view set once at module initialization from REMOTE_BROWSER_ACTION_GROUPS access values. Keep conditional logic here because src/shared excludes it.
import { REMOTE_BROWSER_ACTION_GROUPS } from '../shared/preview-bridge';

/** These actions require view access at the gateway. All others require change access. View-only devices can search because searching leaves the page unchanged. */
export const REMOTE_BROWSER_VIEW_ACTIONS: ReadonlySet<string> = new Set(Object.entries(REMOTE_BROWSER_ACTION_GROUPS).filter(([, row]) => row.access === 'view').map(([action]) => action));
