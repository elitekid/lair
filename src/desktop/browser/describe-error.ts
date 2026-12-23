import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { WireError, wireLocal } from '../../shared/i18n/wire';
import type { BrowserCall } from '../../shared/preview-agent';
import { BrowserInputError } from './address';
import { DebuggerTimeout } from './debugger-timeout';

/** Format input errors and debugger timeouts in the call language for the engine. Preserve other messages. */
export function describeError(error: unknown, language: BrowserCall['language']): string {
  if (error instanceof BrowserInputError) {
    const { params } = error;
    switch (error.code) {
      case 'badAddress': return engineText(RT.badAddress, language)(String(params.address));
      case 'projectTabLimit': return engineText(RT.projectTabLimit, language)(Number(params.max));
      case 'tabLimit': return engineText(RT.tabLimit, language)(Number(params.max));
      case 'proxyDown': return engineText(RT.proxyDown, language);
      case 'localOutside': return engineText(RT.localOutside, language)(String(params.address));
      case 'localGuest': return engineText(RT.localGuest, language);
      case 'tabCreateFailed': return engineText(RT.tabCreateFailed, language)(error.inner === undefined ? String(params.reason) : describeError(error.inner, language));
    }
  }
  if (error instanceof DebuggerTimeout) {
    return engineText(RT.timedOut, language)(typeof error.label === 'string' ? error.label : engineText(error.label, language));
  }
  if (error instanceof WireError) return wireLocal(error.i18n, error.message, language);
  return (error as Error)?.message ?? String(error);
}
