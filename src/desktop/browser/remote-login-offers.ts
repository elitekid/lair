// Handle remote:browser login-states and login-answer (remote-browser-login-offers) delegated before the default in remote-browser.ts.
// Reuse manager methods from local lair:browser-login-states and lair:browser-login-answer IPC. Reject remote 'never' suppression.
import type { PreviewLoginState } from '../../shared/preview-tab';
import { invalid } from './remote-library';
import type { PreviewBrowser } from '../preview-browser';

/** Required manager subset. Reject unavailable optional methods with browserInvalid. */
export type RemoteLoginManager = Pick<PreviewBrowser, 'allTabs'> & Partial<Pick<PreviewBrowser, 'loginStates' | 'loginAnswer'>>;

const str = (item: unknown, max = 200): string => {
  if (typeof item !== 'string' || !item || item.length > max) throw invalid();
  return item;
};

/** Return undefined for unrelated actions to let the caller continue normal handling. */
export async function runRemoteLoginOffers(action: string, request: Record<string, unknown>, manager: RemoteLoginManager): Promise<unknown> {
  switch (action) {
    case 'login-states': {
      if (!manager.loginStates) throw invalid();
      const projectKey = request.projectKey === undefined ? undefined : str(request.projectKey, 4096);
      // Include only current project tabs with save offers and unavailability flags. Set the saved login count to zero.
      const owned = new Set(manager.allTabs().filter(tab => projectKey === undefined || tab.projectKey === projectKey).map(tab => tab.id));
      const states: PreviewLoginState[] = [];
      for (const state of await manager.loginStates(true)) {
        if (!owned.has(state.tabId)) continue;
        const offer = state.offer ? { id: state.offer.id, origin: state.offer.origin, username: state.offer.username, update: state.offer.update, ...(state.offer.insecure === true ? { insecure: true } : {}) } : null;
        states.push({ tabId: state.tabId, logins: 0, offer, ...(state.unavailable ? { unavailable: state.unavailable } : {}) });
      }
      return states;
    }
    case 'login-answer': {
      if (!manager.loginAnswer) throw invalid();
      const tabId = str(request.tabId);
      const offerId = str(request.offerId);
      if (request.answer !== 'save' && request.answer !== 'skip') throw invalid();
      await manager.loginAnswer(tabId, offerId, request.answer);
      return { ok: true };
    }
    default: return undefined;
  }
}
