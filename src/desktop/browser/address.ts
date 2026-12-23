import { t } from '../../shared/i18n/desktop-browser';
import { WireError, wire, type WireKey, type WireText } from '../../shared/i18n/wire';
import { fileAddressOf, fileInside } from './local-file';

/** Local WHATWG-normalized hosts include localhost, 127.0.0.0/8, ::1 and names ending in .localhost. */
export function isLocalUrl(url: string): boolean {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.endsWith('.')) host = host.slice(0, -1);
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Shared input error for engine tools and UI. message uses the local display dictionary.
 * describeError uses code and params to render text in the engine call language.
 */
const INPUT_ERROR_KEYS = {
  badAddress: 'desktopBrowser.error.badAddress', projectTabLimit: 'desktopBrowser.error.projectTabLimit', tabLimit: 'desktopBrowser.error.tabLimit',
  proxyDown: 'desktopBrowser.error.proxyDown', tabCreateFailed: 'desktopBrowser.error.tabCreateFailed', remoteKey: 'desktopBrowser.error.remoteKey',
  remoteTextLong: 'desktopBrowser.error.remoteTextLong',
  localOutside: 'desktopBrowser.error.localOutside', localGuest: 'desktopBrowser.error.localGuest',
} as const;
export class BrowserInputError extends Error {
  constructor(readonly code: keyof typeof INPUT_ERROR_KEYS, readonly params: Record<string, string | number>, readonly inner?: unknown) {
    super(t(INPUT_ERROR_KEYS[code], params as never));
    this.name = 'BrowserInputError';
  }
}

/** Map input codes to wire keys for remote localization. tsc catches missing entries for new codes. */
const INPUT_ERROR_WIRE_KEYS: Record<keyof typeof INPUT_ERROR_KEYS, WireKey> = {
  badAddress: 'wireRemote.browser.input.badAddress', projectTabLimit: 'wireRemote.browser.input.projectTabLimit', tabLimit: 'wireRemote.browser.input.tabLimit',
  proxyDown: 'wireRemote.browser.input.proxyDown', tabCreateFailed: 'wireRemote.browser.input.tabCreateFailed', remoteKey: 'wireRemote.browser.input.remoteKey',
  remoteTextLong: 'wireRemote.browser.input.remoteTextLong',
  localOutside: 'wireRemote.browser.input.localOutside', localGuest: 'wireRemote.browser.input.localGuest',
};

/** For renderer IPC and remote clients, rethrow input errors as WireError with key and local fallback. Preserve other errors. */
export function localizeBrowserInputError(error: unknown): unknown {
  if (!(error instanceof BrowserInputError)) return error;
  const text: WireText = Object.keys(error.params).length ? { key: INPUT_ERROR_WIRE_KEYS[error.code], args: { ...error.params } } : { key: INPUT_ERROR_WIRE_KEYS[error.code] };
  return new WireError(text, error.message);
}

/** Localizable missing tab error for remote clients. */
export function tabMissingError(): WireError {
  return new WireError(wire('wireRemote.browser.tabMissing'), t('desktopBrowser.error.tabMissing'));
}

/** Localizable image attachment validation error for remote clients. */
export function imageAttachError(kind: 'tooBig' | 'unreadable'): WireError {
  return kind === 'tooBig'
    ? new WireError(wire('wireRemote.browser.imageTooBig'), t('desktopBrowser.error.imageTooBig'))
    : new WireError(wire('wireRemote.browser.imageUnreadable'), t('desktopBrowser.error.imageUnreadable'));
}

/** Convert address bar input to an HTTP or HTTPS URL. The caller handles about:blank separately. */
export function normalizeAddress(input: string): string {
  const text = input.trim();
  const refuse = () => new BrowserInputError('badAddress', { address: text.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') });
  if (!text || text.length > 2048) throw refuse();
  let full = text;
  if (/^\d{1,5}$/.test(text)) full = `http://localhost:${text}`;
  else if (!(/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/\s:]+:\d+(?:[/?#]|$)/.test(text))) {
    // Default to HTTP locally and HTTPS elsewhere.
    full = isLocalUrl(`http://${text}`) ? `http://${text}` : `https://${text}`;
  }
  let url: URL;
  try { url = new URL(full); } catch { throw refuse(); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw refuse();
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
  else if (url.hostname === '[::]') url.hostname = '[::1]';
  return url.toString();
}

/**
 * Resolve file URLs and absolute paths to canonical file URLs only for regular files inside the conversation workspace. Otherwise use normalizeAddress.
 * Guest windows connected to another computer cannot open local files.
 */
export function openAddress(input: string, folder: string, guest: boolean, outputFolder?: string): string {
  const address = fileAddressOf(input);
  if (address === null) return normalizeAddress(input);
  if (guest) throw new BrowserInputError('localGuest', {});
  const inside = fileInside(address, folder) ?? (outputFolder ? fileInside(address, outputFolder) : null);
  if (inside === null) throw new BrowserInputError('localOutside', { address: input.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') });
  return inside;
}
