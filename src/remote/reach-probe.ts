/**
 * Check an address from this computer for both the desktop address check and lair host check.
 * Classify a keyless request to /lair/hello at the saved address. Verify the TLS hostname, omit credentials and cookies, and disable redirects.
 * Limit connection through body completion to 8 seconds and 64 KB. Only the desktop supplies the development connectOverride.
 */
import https from 'node:https';
import type { ReachResult } from './shared';
import { wire, type WireText } from '../shared/i18n/wire';

const LIMIT_MS = 8000;
const BODY_LIMIT = 64 * 1024;

/** detailI18n carries the wire key and arguments for display via wireLocal(detailI18n, detail). */
export type ReachItem = { address: string; result: ReachResult; detail: string; detailI18n?: WireText };
export type ConnectOverride = (url: URL) => { host: string; port: number } | null;

export function reason(error: unknown): string { return reasonItem(error).detail; }

/** Message and wire key. Raw OS errors have no key. */
export function reasonItem(error: unknown): { detail: string; detailI18n?: WireText } {
  const code = String((error as NodeJS.ErrnoException)?.code ?? '');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { detail: '주소 이름을 찾지 못했습니다.', detailI18n: wire('wireDoor.reach.nameNotFound') };
  if (code === 'ECONNREFUSED') return { detail: '연결이 거부되었습니다.', detailI18n: wire('wireDoor.reach.refused') };
  if (code === 'ECONNRESET' || code === 'EPIPE') return { detail: '연결이 끊어졌습니다.', detailI18n: wire('wireDoor.reach.dropped') };
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return { detail: '그 주소에 연결할 수 없습니다.', detailI18n: wire('wireDoor.reach.unreachable') };
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/i.test(code)) return { detail: `인증서를 확인하지 못했습니다(${code}).`, detailI18n: wire('wireDoor.reach.certFailed', { code }) };
  return { detail: (error instanceof Error ? error.message : String(error)).slice(0, 160).replace(/[\uD800-\uDBFF]$/, '') };
}

/** Recognize Lair only when both the refusal shape and the missing-key code match. */
export function classify(address: string, status: number, headers: Record<string, string | string[] | undefined>, text: string): ReachItem {
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* Plain text. */ }
  const error = json && typeof json === 'object' && !Array.isArray(json) ? (json as { error?: unknown }).error : null;
  const lair = Boolean(error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string' && typeof (error as { message?: unknown }).message === 'string');
  const code = lair ? String((error as { code: string }).code) : '';
  if (status === 401 && code === 'no-key') return { address, result: 'lair', detail: '이 컴퓨터에서 Lair 응답을 확인했습니다(키 없는 요청을 거부함). Lair가 응답한 것으로 보이지만 이 컴퓨터가 맞다는 증명은 아닙니다.', detailI18n: wire('wireDoor.reach.lairAnswered') };
  const cloudflare = headers['cf-ray'] !== undefined || /cloudflare/i.test(String(headers.server ?? ''));
  // Only redirects to cloudflareaccess.com or its subdomains indicate an access gate. Ignore matches in paths and queries.
  let access = false;
  try { const target = new URL(String(headers.location ?? ''), address).hostname.toLowerCase(); access = target === 'cloudflareaccess.com' || target.endsWith('.cloudflareaccess.com'); }
  catch { access = false; }
  if (cloudflare && !lair && ((status >= 300 && status < 400 && access) || status === 401 || status === 403)) {
    return { address, result: 'guarded', detail: `클라우드플레어 보호 단계까지 응답(HTTP ${status}). Lair 연결은 확인 못 함.`, detailI18n: wire('wireDoor.reach.guarded', { status }) };
  }
  if (lair) return { address, result: 'other', detail: `Lair의 거부 응답 형식이지만 다른 이유입니다(HTTP ${status}, ${code}).`, detailI18n: wire('wireDoor.reach.lairOtherReason', { status, code }) };
  if (status >= 300 && status < 400) return { address, result: 'other', detail: `다른 주소로 이동시키려는 응답입니다(HTTP ${status}). 따라가지 않았습니다.`, detailI18n: wire('wireDoor.reach.redirected', { status }) };
  return { address, result: 'other', detail: `Lair가 아닌 응답입니다(HTTP ${status}).`, detailI18n: wire('wireDoor.reach.notLair', { status }) };
}

/** Send a keyless hello to one saved address. Allow 8 seconds through body completion and read at most 64 KB. */
export function probe(address: string, connectOverride?: ConnectOverride): Promise<ReachItem> {
  const url = new URL('/lair/hello', address);
  const override = connectOverride?.(url) ?? null;
  const body = '{}';
  return new Promise(resolve => {
    let done = false;
    let request: ReturnType<typeof https.request> | null = null;
    const finish = (item: ReachItem) => { if (done) return; done = true; clearTimeout(deadline); request?.destroy(); resolve(item); };
    const deadline = setTimeout(() => finish({ address, result: 'none', detail: '8초 안에 응답을 모두 받지 못했습니다.', detailI18n: wire('wireDoor.reach.timeout') }), LIMIT_MS);
    request = https.request({ host: override?.host ?? url.hostname, port: override?.port ?? (url.port || 443), servername: url.hostname, path: url.pathname, method: 'POST',
      agent: false, headers: { host: url.host, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      const settle = () => finish(classify(address, response.statusCode ?? 0, response.headers, Buffer.concat(chunks).toString('utf8')));
      response.on('data', (chunk: Buffer) => {
        if (size + chunk.length > BODY_LIMIT) { chunks.push(chunk.subarray(0, BODY_LIMIT - size)); size = BODY_LIMIT; settle(); return; }
        size += chunk.length; chunks.push(chunk);
      });
      response.on('end', settle);
      response.on('error', error => finish({ address, result: 'none', ...reasonItem(error) }));
    });
    request.on('error', error => finish({ address, result: 'none', ...reasonItem(error) }));
    request.end(body);
  });
}
