// AI handler for account-notice-dismiss in src/shared/screen-ai-commands.ts.
// Change only the same accounts-view.ts state as postponing. Never focus inner buttons, log in, set defaults or open terminals.
import { dismissAccountNotice } from './accounts-view.js';
import { done, fail, invalid, str, type Handler, st } from './screen-ai-result.js';

export const accountNoticeDismiss: Handler = async args => {
  const accountId = str(args, 'accountId');
  if (!accountId) return invalid('accountId');
  if (!dismissAccountNotice(accountId)) return fail('hidden', st('appActions.screen.accountNoticeNone'));
  return done({ accountId, dismissed: true });
};
