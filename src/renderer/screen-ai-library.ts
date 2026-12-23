// File library AI handlers for library-state, library-hide-broken and library-notice. See src/shared/screen-ai-commands.ts.
// Read on demand without watchers or timers. Use the same file-library.ts functions as chips and notice buttons without moving keyboard focus.
import { t } from '../shared/i18n/app-actions.js';
import { SCREEN_AI_COMMANDS } from '../shared/screen-ai-commands.js';
import { libraryAiState, libraryFilterOwner, noticeAction, setHideBroken, setLibraryFilterForAi, setLibraryLayoutForAi, type LibraryNoticeAction } from './file-library.js';
import { done, fail, invalid, shown, str, type Handler, st } from './screen-ai-result.js';
import { favoritesOverview } from './file-favorites.js';

const NOTICE_ACTIONS: readonly LibraryNoticeAction[] = SCREEN_AI_COMMANDS['library-notice'].args.action.values;

export const libraryState: Handler = async () => {
  const state = libraryAiState();
  return done({ ...state, query: shown(state.query, 80), favorites: favoritesOverview() });
};

export const libraryHideBroken: Handler = async args => {
  const hidden = args.hidden;
  if (typeof hidden !== 'boolean') return invalid('hidden');
  let changed: boolean;
  try { changed = setHideBroken(hidden, { fromAi: true }); }
  catch { return fail('failed', st('appActions.screen.notSaved')); }
  return done({ hidden, changed });
};

export const libraryFilter: Handler = async (args, _pane, context) => {
  const query = str(args, 'query');
  const source = str(args, 'source');
  const kind = str(args, 'kind');
  if (query === undefined && source === undefined && kind === undefined) return fail('failed', st('appActions.screen.noChange'));
  const sources: readonly string[] = SCREEN_AI_COMMANDS['library-filter'].args.source.values;
  const kinds: readonly string[] = SCREEN_AI_COMMANDS['library-filter'].args.kind.values;
  if (source !== undefined && !sources.includes(source)) return invalid('source', sources);
  if (kind !== undefined && !kinds.includes(kind)) return invalid('kind', kinds);
  // Each library has one filter. Reject requests if the current or next-open chat differs from the caller to avoid changing another chat's library.
  const owner = libraryFilterOwner();
  if (owner !== null && context?.sessionId && owner !== context.sessionId) return fail('target-not-visible', st('appActions.screen.libraryOtherChat'));
  // 'all' maps to the empty value used by the All chip and menu.
  const result = setLibraryFilterForAi({
    ...(query !== undefined ? { query } : {}), ...(source !== undefined ? { source: source === 'all' ? '' : source } : {}), ...(kind !== undefined ? { kind: kind === 'all' ? '' : kind } : {}),
  });
  // Validate view and source and save even when hidden. Apply on next display and return visible false.
  if (result === 'unsupported') return fail('failed', st('appActions.screen.libraryViewUnsupported'));
  const state = libraryAiState();
  return done({ view: state.view, query: shown(state.query, 80), source: state.source || 'all', kind: state.kind || 'all', visible: state.visible });
};

export const libraryLayout: Handler = async args => {
  const layout = str(args, 'layout');
  if (layout !== 'grid' && layout !== 'list') return invalid('layout', ['grid', 'list']);
  let changed: boolean;
  try { changed = setLibraryLayoutForAi(layout); }
  catch { return fail('failed', st('appActions.screen.notSaved')); }
  return done({ layout, changed });
};

export const libraryNotice: Handler = async args => {
  const action = str(args, 'action');
  if (!action || !NOTICE_ACTIONS.includes(action as LibraryNoticeAction)) return invalid('action', NOTICE_ACTIONS);
  const result = noticeAction(action as LibraryNoticeAction);
  if (result === 'hidden') return fail('hidden', st('appActions.screen.libraryClosed'));
  if (result === 'none') return fail('failed', st('appActions.screen.libraryNoNotice'));
  return done({ action, done: true });
};
