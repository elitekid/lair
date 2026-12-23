import type { BrowserPrefill, BrowserPrefillResult } from '../../../shared/cli-bridge';
import { sharedImageData } from '../../file-input';
import { BridgeRequestError, type BridgeConnectionInfo, type BridgeServer } from './server';
import { beginChromeTransfer, chromeConversation, chromeOwnerSession, chromeTabId, rememberTransferredTab, type TabInfo } from './tabs';

export type BrowserPrefillCall = (request: BrowserPrefill, expiresAt: number) => Promise<BrowserPrefillResult | undefined>;

function invalid(): never { throw new BridgeRequestError('bad_params', 'share'); }
function line(input: unknown): string {
  return typeof input === 'string' ? input.replace(/\s+/g, ' ').trim().slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '') : '';
}
function address(input: unknown): string {
  if (typeof input !== 'string' || input.length > 8192 || !URL.canParse(input)) return invalid();
  const url = new URL(input);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return invalid();
  url.username = '';
  url.password = '';
  return url.href;
}

/** Pass only quoted values. For pages send a tab ID for tool lookup instead of the page body. */
function content(params: Record<string, unknown>, id: string) {
  const source = [line(params.title), address(params.url)];
  let selection: string | undefined;
  let image: Extract<BrowserPrefill, { op: 'append' }>['image'];
  switch (params.kind) {
    case 'page':
      source.push(id);
      break;
    case 'selection':
      if (typeof params.markdown !== 'string' || !params.markdown.trim() || params.markdown.length > 200_000) return invalid();
      source.push(line(params.heading));
      selection = params.markdown + (params.truncated === true ? '\n[…]' : '');
      break;
    case 'link': {
      const link = params.link as Record<string, unknown> | undefined;
      source.push(line(link?.text), address(link?.url));
      break;
    }
    case 'image':
    case 'screenshot': {
      const file = params.image as Record<string, unknown> | undefined;
      if (typeof file?.mime !== 'string' || typeof file.data !== 'string') return invalid();
      const dataUrl = `data:${file.mime};base64,${file.data}`;
      if (!sharedImageData(dataUrl)) return invalid();
      image = { dataUrl, name: `browser-share.${file.mime.slice(6)}` };
      source.push(line(file.alt));
      if (typeof file.src === 'string' && /^https?:/i.test(file.src)) source.push(address(file.src));
      break;
    }
    default: return invalid();
  }
  return { source: source.filter(Boolean).join('\n'), selection, image };
}

export async function receiveShare(
  server: Pick<BridgeServer, 'connections' | 'request'>, connection: BridgeConnectionInfo,
  params: Record<string, unknown>, prefill: BrowserPrefillCall, expiresAt: number,
): Promise<void> {
  const { browserId } = connection;
  const { tabId } = params;
  if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId < 0) return invalid();
  const id = chromeTabId(browserId, tabId);
  const draft = content(params, id);
  const page = params.kind === 'page';
  const live = () => server.connections().includes(connection);
  const remaining = () => {
    const ms = expiresAt - Date.now();
    if (ms <= 0) throw new BridgeRequestError('timeout', 'share');
    return ms;
  };
  const readTab = async () => {
    if (!live()) throw new BridgeRequestError('no_connection', 'share');
    const list = await server.request(browserId, 'tabs.list', {}, Math.min(3000, remaining())) as { tabs?: TabInfo[] };
    const tab = list.tabs?.find(t => t.tabId === tabId);
    if (!tab || !live()) throw new BridgeRequestError('no_tab', 'share');
    if (page && address(tab.url) !== address(params.url)) throw new BridgeRequestError('document_changed', 'share');
    return tab;
  };
  const release = page ? beginChromeTransfer(id) : undefined;
  if (page && !release) throw new BridgeRequestError('busy', 'share');
  try {
    const tab = await readTab();
    const owner = await prefill({ op: 'resolve', target: tab.conversation && chromeOwnerSession(tab.conversation) }, expiresAt);
    if (owner && 'refused' in owner) throw new BridgeRequestError(owner.refused, 'share');
    if (!owner || !('sessionId' in owner) || !live()) throw new BridgeRequestError('busy', 'share');
    const { sessionId } = owner;
    const conversation = page ? chromeConversation(owner) : undefined;
    if (page) {
      const latest = await readTab();
      if (latest.conversation !== tab.conversation || latest.attached !== tab.attached) {
        throw new BridgeRequestError('document_changed', 'share');
      }
    }
    const attach = conversation && !(tab.conversation === conversation && (tab.lairOwned || tab.attached));
    if (attach) await server.request(browserId, 'tab.attach', { tabId, conversation }, remaining());
    try {
      if (!live()) throw new BridgeRequestError('no_connection', 'share');
      const result = await prefill({ op: 'append', sessionId, ...draft }, expiresAt);
      if (!result || !('appended' in result)) throw new BridgeRequestError('busy', 'share');
    } catch (error) {
      // Restore the previous conversation and debugger state if draft insertion fails.
      if (attach && live()) {
        if (tab.conversation) await server.request(browserId, 'tab.attach', { tabId, conversation: tab.conversation });
        else {
          await server.request(browserId, 'tab.detach', { tabId });
          if (tab.attached && live()) await server.request(browserId, 'tab.attach', { tabId });
        }
      }
      throw error;
    }
    if (attach && live()) rememberTransferredTab(connection, id, owner, !tab.lairOwned);
  } finally { release?.(); }
}
