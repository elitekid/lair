import { isAbsolute } from 'node:path';
import type { WebContents } from 'electron';
import { offsetOf, pageOf } from '../backend/requests/ai-result';
import type { Snapshot } from '../shared/contracts';
import type { PreviewProfileInput, PreviewCodeInput } from '../shared/preview-tab';
import { BROWSER_FILL_LIMITS } from '../shared/browser-origins';
import type { BrowserImportInput } from '../shared/browser-import';
import { t } from '../shared/i18n/desktop';
import { WireError, wire } from '../shared/i18n/wire';
import type { PreviewBrowser } from './preview-browser';
import type { PageEntry } from './targets/window-registry';
import { redactAttachText } from './browser/net-redact';
import { attachTabCopy, projectKeyOf, type TabCopies } from './browser/tab-copy';
import type { BrowserImportMethods } from './browser/import/job';

function invalid(): never {
  throw new Error(t('desktop.browser.badRequest'));
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : invalid();
}

function bounded(value: unknown, limit: number): string {
  const result = text(value);
  return result.length <= limit ? result : invalid();
}

function oneOf<T extends string>(value: unknown, choices: readonly T[]): T {
  return choices.find(choice => choice === value) ?? invalid();
}

function flag(value: unknown): boolean {
  return typeof value === 'boolean' ? value : invalid();
}

export function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 500 || !value.every((item): item is string => typeof item === 'string')) return invalid();
  return value;
}

export function codeInput(input: unknown): PreviewCodeInput {
  const value = (input ?? {}) as { source?: unknown; text?: unknown; tabId?: unknown; itemId?: unknown; username?: unknown; origin?: unknown };
  const request: PreviewCodeInput = { source: oneOf(value.source, ['text', 'tab', 'file'] as const) };
  if (value.text !== undefined) request.text = bounded(value.text, 4096);
  if (value.tabId !== undefined) request.tabId = bounded(value.tabId, 200);
  if (value.itemId !== undefined) request.itemId = bounded(value.itemId, 200);
  if (value.username !== undefined) request.username = bounded(value.username, 256);
  if (value.origin !== undefined) request.origin = bounded(value.origin, 2048);
  return request;
}

export function profileFillInput(section: unknown, on: unknown): { section: number; on: number[] } {
  if (typeof section !== 'number' || !Number.isInteger(section) || section < 0 || section > BROWSER_FILL_LIMITS.fields) return invalid();
  if (!Array.isArray(on) || on.length > BROWSER_FILL_LIMITS.fields || !on.every((item): item is number => typeof item === 'number' && Number.isInteger(item) && item >= 0 && item < BROWSER_FILL_LIMITS.fields)) return invalid();
  return { section, on };
}

export function profileInput(input: unknown): PreviewProfileInput {
  const value = (input ?? {}) as { id?: unknown; rev?: unknown; label?: unknown; values?: unknown };
  const values = value.values as Record<string, unknown> | null | undefined;
  if (!values || typeof values !== 'object' || Array.isArray(values) || Object.keys(values).length > 32) throw new Error(t('desktop.browser.badRequest'));
  const safe: Record<string, string> = {};
  for (const [key, each] of Object.entries(values)) safe[key] = bounded(each, 1000);
  const request: PreviewProfileInput = { label: bounded(value.label, 400), values: safe };
  if (value.id !== undefined) request.id = bounded(value.id, 200);
  if (value.rev !== undefined) {
    if (typeof value.rev !== 'number' || !Number.isInteger(value.rev)) throw new Error(t('desktop.browser.badRequest'));
    request.rev = value.rev;
  }
  return request;
}

export function importInput(input: unknown): BrowserImportInput {
  const value = (input ?? {}) as { source?: unknown; passwords?: unknown; cookies?: unknown; conflict?: unknown; primaryPassword?: unknown };
  const from = (value.source ?? {}) as { kind?: unknown; browserId?: unknown; profileId?: unknown; token?: unknown };
  const request: BrowserImportInput = {
    source: oneOf(from.kind, ['browser', 'file'] as const) === 'browser'
      ? { kind: 'browser', browserId: bounded(from.browserId, 2000), profileId: bounded(from.profileId, 2000) }
      : { kind: 'file', token: bounded(from.token, 200) },
    passwords: flag(value.passwords),
    cookies: flag(value.cookies),
    conflict: oneOf(value.conflict, ['skip', 'overwrite'] as const),
  };
  if (value.primaryPassword !== undefined) request.primaryPassword = bounded(value.primaryPassword, 1024);
  return request;
}

export interface BrowserActionExtras {
  copies: TabCopies;
  pages(targetId: string): PageEntry[];
  lastFocused(targetId: string): PageEntry | null;
  previewBrowserFor(contents: WebContents): BrowserActionTarget | undefined;
}

export type BrowserActionTarget = Pick<PreviewBrowser,
  'imageBytes' | 'copyView' | 'continueCertificate' | 'share' | 'takeover' | 'allowBlockedOrigin' | 'answerPermission' |
  'loginAnswer' | 'loginStates' | 'vaultList' | 'vaultDelete' | 'vaultCode' | 'vaultCodeRemove' | 'profileGet' |
  'profileSave' | 'profileRemove' | 'profileFillPreview' | 'profileFill' | 'importSources' | 'importStart' |
  'importDeleteFile' | 'importCancel' | 'setStorageMode'> & Partial<Pick<BrowserImportMethods, 'importPick' | 'importRunning' | 'importFileName'>>;

/** The calling conversation's browser project key, as the UI vault computes it. */
export async function conversationProjectKey(send: (input: Record<string, unknown>) => Promise<unknown>, sessionId: string): Promise<string> {
  const state = await send({ kind: 'snapshot', sessionId }) as Snapshot;
  const { session } = state;
  if (session?.id !== sessionId) return invalid();
  return projectKeyOf(session.projectPath, state, session.noFolder === true);
}

export async function browserAppAction(request: Record<string, unknown>, sessionId: string, pageId: number | undefined,
  extras: BrowserActionExtras, send: (input: Record<string, unknown>) => Promise<unknown>): Promise<unknown> {
  const { tabId } = request;
  const pages = extras.pages('local');
  const browserOf = (page: PageEntry) => extras.previewBrowserFor(page.contents);
  const tabPage = (id: string) => pages.find(each => browserOf(each)?.copyView?.(id));
  if (request.kind === 'browser-attach-check') {
    return extras.copies.check(id => {
      const owner = tabPage(id);
      return owner ? browserOf(owner)?.copyView?.(id) ?? null : null;
    }, sessionId, strings(request.attachmentIds));
  }
  if (request.kind === 'browser-login-states') {
    const browsers = [...new Set(pages.map(browserOf))];
    const states = await Promise.all(browsers.map(browser => browser?.loginStates?.() ?? []));
    return pageOf(states.flat(), offsetOf(request.offset));
  }
  let page: PageEntry | null | undefined;
  if ((request.kind === 'browser-import-start' && request.source === 'file') || request.kind === 'browser-import-delete-file') {
    const token = bounded(request.token, 200);
    page = pages.find(each => browserOf(each)?.importFileName?.(token) !== undefined);
  } else if (request.kind === 'browser-import-cancel') {
    const token = request.token === undefined ? undefined : bounded(request.token, 200);
    const active = pages.filter(each => browserOf(each)?.importRunning?.(token));
    if (active.length !== 1) return invalid();
    page = active[0];
  } else {
    page = typeof tabId === 'string' ? tabPage(tabId)
      : pageId === undefined ? extras.lastFocused('local') : pages.find(each => each.ctx.pageId === pageId);
  }
  const b = page && extras.previewBrowserFor(page.contents);
  // Deletion also reports a reason code for expired or replaced selection tokens missing from all views.
  if (!b && request.kind === 'browser-import-delete-file') return { ok: false, deleted: false, code: 'not-selected' };
  if (!b && typeof tabId === 'string' && (request.kind === 'browser-allow-blocked' || request.kind === 'browser-permission-answer')) {
    throw new WireError(wire('wireExtra.browser.staleTarget'), undefined, 'stale');
  }
  if (!b) throw new Error(t('desktop.browser.noWindow'));
  const project = () => bounded(request.projectKey, 4096);
  // Only listing and importing default projectKey to the calling conversation's key using the UI vault calculation. Deletion requires an explicit key.
  const projectOrOwn = async () => {
    if (request.projectKey !== undefined) return project();
    return conversationProjectKey(send, sessionId);
  };
  const tab = () => bounded(request.tabId, 200);
  const id = () => bounded(request.id, 200);
  const available = async () => {
    const state = await send({ kind: 'snapshot', sessionId }) as Snapshot;
    if (state.session?.id !== sessionId || state.sessionRun?.block || (state.sessionRun?.attachSlots ?? 0) < 1) return invalid();
    return state;
  };
  switch (request.kind) {
    case 'browser-storage-mode': return b.setStorageMode(oneOf(request.mode, ['project', 'shared'] as const));
    case 'browser-attach-image': {
      await available();
      const bytes = await b.imageBytes({ tabId: tab() });
      await available();
      await send({ kind: 'import-image', sessionId, bytes });
      return { attached: true };
    }
    case 'browser-attach-tab': {
      const result = await attachTabCopy({ copies: extras.copies, copyView: b.copyView?.bind(b) }, tab(), undefined,
        async make => {
          const state = await available();
          const before = new Set(state.session?.pendingAttachments?.map(item => item.id));
          const built = await make(state);
          await available();
          await send({ kind: 'import-text', sessionId, ...built, text: redactAttachText(built.text) });
          const snapshot = await send({ kind: 'snapshot', sessionId }) as Snapshot;
          const added = snapshot.session?.pendingAttachments?.filter(item => !before.has(item.id) && item.name === built.name);
          return { snapshot, attachmentId: added?.length === 1 ? added[0].id : null };
        });
      return { attachmentId: result.attachmentId };
    }
    case 'browser-continue-certificate': return b.continueCertificate(tab());
    case 'browser-share': return b.share(tab(), flag(request.on) ? sessionId : null);
    case 'browser-takeover': return b.takeover(tab(), flag(request.on));
    case 'browser-allow-blocked':
      if (typeof request.id !== 'number' || !Number.isInteger(request.id)) return invalid();
      return b.allowBlockedOrigin(tab(), request.id, oneOf(request.scope, ['once', 'project'] as const), send);
    case 'browser-permission-answer':
      return b.answerPermission?.(tab(), id(), oneOf(request.answer, ['once', 'allow', 'block', 'dismiss'] as const)) ?? invalid();
    case 'browser-login-answer':
      return b.loginAnswer?.(tab(), bounded(request.offerId, 200), oneOf(request.answer, ['save', 'skip', 'never'] as const)) ?? invalid();
    case 'browser-vault-list': {
      const { state, backend, items, profiles, never } = await (b.vaultList?.(await projectOrOwn()) ?? invalid());
      const section = oneOf(request.section ?? 'items', ['items', 'profiles', 'never'] as const);
      const list = section === 'profiles' ? profiles ?? [] : section === 'never' ? never : items;
      return { state, backend, section, ...pageOf<unknown>(list, offsetOf(request.offset)) };
    }
    case 'browser-vault-delete': return b.vaultDelete?.(project(), strings(request.ids)) ?? invalid();
    case 'browser-vault-code': {
      const input = codeInput(request);
      const path = input.source === 'file' && request.path !== undefined ? text(request.path) : undefined;
      if (path !== undefined && !isAbsolute(path)) return invalid();
      const result = await (b.vaultCode?.(project(), input, path) ?? invalid());
      return result.ok ? { ok: true, id: result.id } : result;
    }
    case 'browser-vault-code-remove': return b.vaultCodeRemove?.(project(), id()) ?? invalid();
    case 'browser-profile-get': return b.profileGet?.(project(), id()) ?? invalid();
    case 'browser-profile-save': return b.profileSave?.(project(), profileInput(request)) ?? invalid();
    case 'browser-profile-remove': return b.profileRemove?.(project(), strings(request.ids)) ?? invalid();
    case 'browser-profile-fill-preview': return b.profileFillPreview?.(tab(), bounded(request.profileId, 200)) ?? invalid();
    case 'browser-profile-fill': {
      const { on, section } = profileFillInput(request.section, request.on);
      return b.profileFill?.(tab(), bounded(request.planId, 200), section, on) ?? invalid();
    }
    case 'browser-import-sources': {
      const { browsers, platform, target } = await (b.importSources?.(await projectOrOwn()) ?? invalid());
      const sources = browsers.flatMap(browser => browser.profiles.map(profile => ({
        browserId: browser.id, browser: browser.label, family: browser.family, profile,
      })));
      return { platform, target, ...pageOf(sources, offsetOf(request.offset)) };
    }
    case 'browser-import-pick': return await (b.importPick?.(await projectOrOwn(), text(request.path)) ?? invalid()) ?? invalid();
    case 'browser-import-start': {
      if (!page) return invalid();
      const source = { kind: request.source, browserId: request.browserId, profileId: request.profileId, token: request.token };
      const input = importInput({ ...request, source });
      const result = await (b.importStart?.(await projectOrOwn(), input, page.contents) ?? invalid());
      const failed = [result.passwords, result.cookies].filter(part => part.requested && part.error);
      const saved = result.passwords.added + result.passwords.updated + result.cookies.added;
      const outcome = failed.length && saved ? 'partial' : failed.length || result.status !== 'done' ? 'failed' : 'done';
      return { ...result, outcome };
    }
    case 'browser-import-cancel':
      if (!b.importCancel || !b.importRunning?.()) return invalid();
      await b.importCancel();
      return { cancelRequested: true };
    case 'browser-import-delete-file': {
      if (b.importFileName?.(bounded(request.token, 200)) !== text(request.fileName)) return { ok: false, deleted: false, code: 'name-mismatch' };
      let code: string | undefined;
      const deleted = await (b.importDeleteFile?.(bounded(request.token, 200), value => { code = value; }) ?? invalid());
      return { ok: deleted, deleted, ...(code ? { code } : {}) };
    }
    default: return invalid();
  }
}
