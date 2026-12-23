// Engine AI screen command handler for engine-detail. See src/shared/screen-ai-commands.ts.
// Open engines and accounts as for settings-engines, then show engine details or expand secondary rows. Skip login and updates.
import { type EngineId } from '../shared/contracts.js';
import { PUBLIC_ENGINE_IDS } from '../shared/engine-release-data.js';
import { t } from '../shared/i18n/app-actions.js';
import { openEngineEntry } from './acp-engines-view.js';
import { revealSetting, settingsHasPage } from './settings-view.js';
import { done, fail, invalid, str, type Handler, st } from './screen-ai-result.js';

export const engineDetail: Handler = async args => {
  const engine = str(args, 'engine');
  if (!engine || !(PUBLIC_ENGINE_IDS as readonly string[]).includes(engine)) return invalid('engine', PUBLIC_ENGINE_IDS);
  if (!settingsHasPage('engines')) return fail('hidden', st('appActions.screen.hidden'));
  revealSetting({ page: 'engines' });
  openEngineEntry(engine as EngineId);
  return done({ engine });
};
