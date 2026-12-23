import type { FrameParams } from './frames';
import { addressHeaderName, overNetLimit, redactNetUrl, redactText, secretHeaderName } from './net-redact';
import { networkSecretRedactor } from './secret-guard';

const NET_RING = 200;
const NET_RING_BYTES = 1024 * 1024;
const NET_URL_LIMIT = 2048;
export const NET_POST_LIMIT = 2048;

/** One request record per tab log. */
export interface NetRecord {
  n: number; id: string; doc: number; main: boolean; method: string; url: string; status?: number; failure?: string; failureCode?: 'canceled' | 'failed'; type?: string; mime?: string;
  t0: number; ms?: number; size?: number; redirects: number; reqHeaders: Record<string, string>; resHeaders?: Record<string, string>; post?: string; weight: number;
  /** Request body truncated at the limit. */
  postCut?: boolean;
  /** Request loaderId used to confirm the main document generation. */
  loaderId?: string;
  /** Sum of uncompressed Network.dataReceived dataLength values. */
  received: number;
  /** Network collection generation at recording (tab.netEpoch). A mismatch prevents body lookup. */
  epoch: number;
}

interface NetworkTab {
  net: NetRecord[];
  netById: Map<string, NetRecord>;
  netBytes: number;
  netSeq: number;
  netEpoch: number;
  mainFrameId: string | null;
  docLoaderId: string | null;
  doc: number;
}

/** Evict oldest requests when the ring exceeds 1 MB of text or 200 entries. */
/** Omit overNetLimit input before parsing or masking. Reapply masking before clipping oversized redacted output to avoid leaking partial keys. */
function clip(redact: (text: string) => string, text: string, limit: number): string {
  if (overNetLimit(text)) return '';
  const masked = redact(text);
  return masked.length > limit ? redactText(masked).slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') : masked;
}
/** Store *** for sensitive original header names. Otherwise pass the full value through clip. Redact URL headers at display time in headerLines. */
function trimHeaders(redact: (text: string) => string, headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers && typeof headers === 'object') for (const [name, value] of Object.entries(headers as Record<string, unknown>).slice(0, 60)) {
    if (overNetLimit(name)) {
      out[''] = '';
      continue;
    }
    out[clip(redact, name, 100)] = secretHeaderName(name) ? '***' : clip(redact, addressHeaderName(name) && !overNetLimit(String(value)) ? redactNetUrl(String(value)) : String(value), 1000);
  }
  return out;
}
function headerBytes(headers: Record<string, string>): number {
  let bytes = 0;
  for (const name in headers) {
    if (Object.hasOwn(headers, name)) bytes += Buffer.byteLength(name) + Buffer.byteLength(headers[name]!);
  }
  return bytes;
}

function touchNet(tab: NetworkTab, record: NetRecord): void {
  const weight = 200 + Buffer.byteLength(record.url) + Buffer.byteLength(record.post ?? '') + Buffer.byteLength(record.failure ?? '') + Buffer.byteLength(record.mime ?? '')
    + headerBytes(record.reqHeaders) + (record.resHeaders ? headerBytes(record.resHeaders) : 0);
  tab.netBytes += weight - record.weight;
  record.weight = weight;
  while (tab.net.length > NET_RING || (tab.netBytes > NET_RING_BYTES && tab.net.length > 1)) {
    const old = tab.net.shift()!;
    tab.netBytes -= old.weight;
    tab.netById.delete(old.id);
  }
}
/** Promote only the main frame Document request matching the committed loaderId to the current generation. Leave other earlier requests unchanged. */
export function confirmDocument(tab: NetworkTab): void {
  if (!tab.docLoaderId) return;
  for (const record of tab.net) if (record.main && record.type === 'Document' && record.loaderId === tab.docLoaderId) record.doc = tab.doc;
}
export function recordNet(tab: NetworkTab, method: string, params: FrameParams): void {
  if (method === 'Page.frameNavigated') {
    const frame = (params.frame ?? {}) as FrameParams;
    if (!frame.parentId && typeof frame.id === 'string') {
      tab.mainFrameId = frame.id;
      if (typeof frame.loaderId === 'string') { tab.docLoaderId = frame.loaderId; confirmDocument(tab); }
    }
    return;
  }
  const id = params.requestId;
  if (typeof id !== 'string') return;
  const existing = tab.netById.get(id);
  const redact = networkSecretRedactor(tab);
  if (method === 'Network.requestWillBeSent') {
    const request = (params.request ?? {}) as FrameParams;
    if (typeof request.url !== 'string') return;
    if (existing && params.redirectResponse) {
      existing.redirects++;
      existing.url = clip(redact, request.url, NET_URL_LIMIT);
      existing.method = clip(redact, String(request.method ?? existing.method), 16);
      existing.reqHeaders = trimHeaders(redact, request.headers);
      existing.status = undefined;
      existing.resHeaders = undefined;
      touchNet(tab, existing);
      return;
    }
    const record: NetRecord = { n: ++tab.netSeq, id, doc: tab.doc, main: tab.mainFrameId ? params.frameId === tab.mainFrameId : true,
      method: clip(redact, String(request.method ?? 'GET'), 16), url: clip(redact, request.url, NET_URL_LIMIT), type: typeof params.type === 'string' ? redact(params.type) : undefined,
      t0: Date.now(), redirects: 0, reqHeaders: trimHeaders(redact, request.headers), weight: 0, received: 0, epoch: tab.netEpoch,
      ...(typeof params.loaderId === 'string' ? { loaderId: params.loaderId } : {}),
      ...(typeof request.postData === 'string' ? { post: clip(redact, request.postData, NET_POST_LIMIT), ...(request.postData.length > NET_POST_LIMIT ? { postCut: true } : {}) } : {}) };
    confirmDocument(tab);
    tab.net.push(record);
    tab.netById.set(id, record);
    touchNet(tab, record);
  } else if (existing && method === 'Network.responseReceived') {
    const response = (params.response ?? {}) as FrameParams;
    if (typeof response.status === 'number') existing.status = response.status;
    if (typeof response.mimeType === 'string') existing.mime = clip(redact, response.mimeType, 100);
    if (typeof params.type === 'string') existing.type = redact(params.type);
    existing.resHeaders = trimHeaders(redact, response.headers);
    touchNet(tab, existing);
  } else if (existing && method === 'Network.dataReceived') {
    if (typeof params.dataLength === 'number' && params.dataLength > 0) existing.received += params.dataLength;
  } else if (existing && method === 'Network.loadingFinished') {
    // Transfer size and duration do not affect record size, so skip recounting headers.
    if (typeof params.encodedDataLength === 'number') existing.size = params.encodedDataLength;
    existing.ms = Date.now() - existing.t0;
  } else if (existing && method === 'Network.loadingFailed') {
    if (params.canceled === true) { existing.failure = 'canceled'; existing.failureCode = 'canceled'; }
    else if (typeof params.errorText === 'string' && params.errorText) existing.failure = clip(redact, params.errorText, 200);
    else { existing.failure = 'failed'; existing.failureCode = 'failed'; }
    existing.ms = Date.now() - existing.t0;
    touchNet(tab, existing);
  }
}
