// Manage allowed external browser origins through the required ../browser-origins functions without importing the service or runtime.
import type { BrowserOriginsRequest, BrowserOriginsResult } from '../../shared/browser-origins';
import { WireError, wire } from '../../shared/i18n/wire';
import type { BrowserOrigins } from '../browser-origins';
import type { AppRequestHandlers } from './types';

export type BrowserOriginsKind = 'browser-origins';

/** Allowed origins and remembered actions for the current project. */
function view(origins: BrowserOrigins, key: string): BrowserOriginsResult {
  return { origins: origins.readOrigins(key), grants: origins.readGrants(key) };
}

/** Require an exact match with a registered project, conversation workspace or worktree directory. */
function knownKey(origins: BrowserOrigins, folder: string): string {
  if (!origins.folderKnown(folder)) throw new WireError(wire('wireWork.browserOrigins.folderUnknown'));
  return origins.projectKey(folder);
}

/**
 * Allow a blocked navigation origin only for known directories and active browser actions. Report one-time fallback via effectiveScope if project persistence fails.
 * Include the allowed outcome in the list view.
 */
function runAllowBlocked(origins: BrowserOrigins, request: Extract<BrowserOriginsRequest, { action: 'allow-blocked' }>): BrowserOriginsResult {
  const key = knownKey(origins, request.folder);
  if (origins.stopped(request.sessionId, request.turnId)) throw new WireError(wire('wireExtra.browser.stoppedNotice'));
  const granted = origins.grant(request.folder, request.attemptId, request.origin, request.scope);
  return { ...view(origins, key), allowed: { projectOrigins: origins.readOrigins(key), attemptOrigins: origins.attemptOriginsOf(request.attemptId), effectiveScope: granted.saved ? 'project' : 'once' } };
}

function run(origins: BrowserOrigins, request: BrowserOriginsRequest): BrowserOriginsResult {
  if (request.action === 'allow-blocked') return runAllowBlocked(origins, request);
  const key = knownKey(origins, request.folder);
  if (request.action === 'remove') origins.removeOrigin(key, request.origin);
  else if (request.action === 'remove-grant') origins.removeGrant(key, request.origin, request.risk);
  return view(origins, key);
}

/** Request handlers by kind. */
export function browserOriginHandlers(origins: BrowserOrigins): AppRequestHandlers<BrowserOriginsKind> {
  return {
    'browser-origins': request => run(origins, request),
  };
}
