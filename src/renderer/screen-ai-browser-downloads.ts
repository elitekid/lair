// AI screen handlers for user downloads. browser-downloads reads and browser-download-control modifies.
// See src/shared/screen-ai-commands.ts. Return 50 items per page for the calling chat's project. Include name, URL and path only when sessionId matches that chat.
// Exclude show in folder because it requires shell evaluation. Mutations validate targets only in preview before approval and repeat validation at execution.
import { PREVIEW_DOWNLOAD_AI_ACTIONS, type PreviewDownloadEntry } from '../shared/preview-tab.js';
import { t as appText } from '../shared/i18n/app-actions.js';
import { t as browserText } from '../shared/i18n/browser.js';
import { downloadActionAllowed, downloadReasonText, downloadSource } from './browser-library.js';
import { browserFailed, callerOf } from './screen-ai-browser.js';
import { cut, done, edgeOrigin, fail, invalid, isFailure, isPreview, pageOffset, pagedData, previewDone, shown, str, type Handler, st, sk } from './screen-ai-result.js';

const PAGE_SIZE = 50;
type AiAction = typeof PREVIEW_DOWNLOAD_AI_ACTIONS[number];

const isAiAction = (value: string | undefined): value is AiAction => (PREVIEW_DOWNLOAD_AI_ACTIONS as readonly string[]).includes(value ?? '');

/** AI-visible entry. Expose name, URL and path only for downloads initiated by the calling chat. */
function entryOf(entry: PreviewDownloadEntry, sessionId: string) {
  const base = {
    id: cut(entry.id, 100), state: entry.state, origin: shown(edgeOrigin(entry.origin), 200), received: entry.received,
    ...(entry.total !== undefined ? { total: entry.total } : {}), startedAt: entry.startedAt,
    ...(entry.endedAt !== undefined ? { endedAt: entry.endedAt } : {}), live: entry.live, canResume: entry.canResume,
    ...(entry.missing ? { missing: true } : {}),
  };
  if (entry.sessionId !== sessionId) return base;
  return {
    ...base, name: shown(entry.name, 200),
    ...(entry.url ? { url: shown(entry.url, 300) } : {}),
    ...(entry.path ? { path: shown(entry.path, 300) } : {}),
  };
}

/** Read user downloads for this project, newest first in pages of 50. */
export const browserDownloads: Handler = async (args, _pane, context) => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const source = downloadSource(caller.target.key);
  if (!source) return fail('failed', sk('browser.tabs.unsupported'));
  const list = await source.list(true).catch((reason: unknown) => browserFailed(reason));
  if (isFailure(list)) return list;
  const entries = [...list].sort((a, b) => b.startedAt - a.startedAt).map(entry => entryOf(entry, caller.sessionId));
  const data = pagedData('downloads', entries.slice(0, offset + PAGE_SIZE), offset, { total: entries.length });
  if (!data) return fail('failed', st('appActions.screen.readFailed'));
  // Include a continuation offset if more items remain after limiting the page to 50.
  const next = offset + (data.downloads as unknown[]).length;
  if (data.nextOffset === undefined && next < entries.length) data.nextOffset = next;
  return done(data);
};

/** Pause, resume, cancel, remove or clear all completed downloads. Validate target and action against the local list and return rejection reasons as failures. */
export const browserDownloadControl: Handler = async (args, _pane, context) => {
  const id = str(args, 'id') ?? '';
  const action = str(args, 'action');
  if (!isAiAction(action)) return invalid('action');
  if (action !== 'clear-finished' && !id) return invalid('id');
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const source = downloadSource(caller.target.key);
  if (!source) return fail('failed', sk('browser.tabs.unsupported'));
  let target = '';
  if (action !== 'clear-finished') {
    const list = await source.list(false).catch((reason: unknown) => browserFailed(reason));
    if (isFailure(list)) return list;
    const entry = list.find(item => item.id === id);
    if (!entry) return fail('failed', sk('browser.library.reason.gone'));
    if (!downloadActionAllowed(entry, action)) return fail('failed', sk(`browser.library.reason.${action === 'remove' ? 'busy' : 'not-allowed'}`));
    // Approval cards show names only for downloads started by this chat. Show only the origin for others.
    target = shown(entry.sessionId === caller.sessionId ? entry.name : edgeOrigin(entry.origin), 100);
  }
  if (isPreview(args)) {
    const summary = action === 'pause' ? browserText('browser.library.aiPause', { target })
      : action === 'resume' ? browserText('browser.library.aiResume', { target })
      : action === 'cancel' ? browserText('browser.library.aiCancel', { target })
      : action === 'remove' ? browserText('browser.library.aiRemove', { target }) : browserText('browser.library.aiClear');
    return previewDone(summary);
  }
  try {
    const result = await source.control(action === 'clear-finished' ? '' : id, action);
    return result.ok ? done() : fail('failed', sk(`browser.library.reason.${result.reason}`));
  } catch (reason) { return browserFailed(reason); }
};
