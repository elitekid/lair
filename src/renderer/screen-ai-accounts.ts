// AI handlers for account-notice-dismiss and account-cli-guide in src/shared/screen-ai-commands.ts.
// Change only the same accounts-view.ts state as postponing or toggling headings. Never focus inner buttons, log in, set defaults or open terminals.
import { t } from '../shared/i18n/app-actions.js';
import { dismissAccountNotice, setCliGuideOpen } from './accounts-view.js';
import { done, fail, invalid, str, type Handler, st } from './screen-ai-result.js';

export const accountNoticeDismiss: Handler = async args => {
  const accountId = str(args, 'accountId');
  if (!accountId) return invalid('accountId');
  if (!dismissAccountNotice(accountId)) return fail('hidden', st('appActions.screen.accountNoticeNone'));
  return done({ accountId, dismissed: true });
};

export const accountCliGuide: Handler = async args => {
  const engine = str(args, 'engine');
  const open = args.open;
  if (!engine) return invalid('engine');
  if (typeof open !== 'boolean') return invalid('open');
  const result = setCliGuideOpen(engine, open);
  if (result === 'hidden') return fail('hidden', st('appActions.screen.accountCliHidden'));
  return done({ engine, open, changed: result === 'changed' });
};
