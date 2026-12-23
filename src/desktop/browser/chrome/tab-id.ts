// Centralize creation and recognition of extension tab IDs 'chrome:<browserId>:<tabId>'. Avoid imports to prevent cycles.
const PREFIX = 'chrome:';

export const isChromeTabId = (tabId: string): boolean => tabId.startsWith(PREFIX);
export const chromeTabId = (browserId: string, tabId: number): string => `${PREFIX}${browserId}:${tabId}`;
/** Common prefix for all tab IDs on this browser connection. */
export const chromeBrowserPrefix = (browserId: string): string => `${PREFIX}${browserId}:`;
export function parseChromeTabId(id: unknown): { browserId: string; tabId: number } | null {
  if (typeof id !== 'string' || !isChromeTabId(id)) return null;
  const rest = id.slice(PREFIX.length);
  const at = rest.lastIndexOf(':');
  if (!rest.slice(0, at).trim() || !/^(0|[1-9]\d*)$/.test(rest.slice(at + 1))) return null;
  const tabId = Number(rest.slice(at + 1));
  return at > 0 && Number.isSafeInteger(tabId) && tabId >= 0 ? { browserId: rest.slice(0, at), tabId } : null;
}
