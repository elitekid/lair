// Classify the current document once per tool result and report denial, human verification, login or rate limits by code to the model and user.
// Use visible evidence without inferring causes or manipulating UA, headers or fingerprints. Omit the field via undefined for normal pages.
// Inject two request record fields and an evaluator without service or settings dependencies.
import type { PageAccess } from '../../shared/preview-agent';
import { isCaptchaUrl } from './captcha';
import type { NetRecord } from './network-records';

/** Treat bodies up to this length as short denial or login candidates. Limit body reads to twice this length. */
const SHORT_BODY = 1500;
const BODY_CAP = SHORT_BODY * 2;
/** Skip body reads above this raw length, including scripts and hidden text. */
const RAW_CAP = 20000;
/** Report inconclusive abnormal statuses as unknown. Exclude ordinary 404, 410 and 5xx errors. */
/** Korean denial and login regex fragments for in-page checks. */
const DENIED_KO = /* i18n-keep: Preserve the original site text pattern for matching. */ '사용권한이 없습니다|접근이 거부';
const LOGIN_KO = /* i18n-keep: Preserve the original site text pattern for matching. */ '로그인\\s*후\\s*(이용|사용)|로그인(이|을)?\\s*(필요(?!\\s*(없|하지\\s*않))|해\\s*주|하셔야)';
const ODD_STATUS: ReadonlySet<number> = new Set([405, 406, 407, 418, 451, 503]);
/** Share short-document body patterns between in-page checks and Chrome extension signal classification. */
const DENIED_SOURCE = `access denied|don't have permission to access|${DENIED_KO}`;
const REF_SOURCE = String.raw`reference\s*#|\bref:|errors\.edgesuite\.net`;
const LOGIN_SOURCE = String.raw`${LOGIN_KO}|please\s+(log|sign)\s*in|(log|sign)\s*in\s+(is\s+)?(required|to\s+continue)|login required`;

export interface PageAccessRecords { net: readonly NetRecord[]; docLoaderId: string | null }
export interface PageAccessSource {
  /** When absent, use only DOM evidence as for task tabs. */
  records?: PageAccessRecords;
  /** Evaluate one expression in the isolated world or the page world for task tabs. */
  evaluate(expression: string): Promise<unknown>;
}

interface MainDocument { status: number; captchaUrl: boolean; cfChallenge: boolean }
/** Return only lengths, flags and a few overlay frame URLs. Exclude raw body text, cookies and headers. */
interface DomProbe { short: boolean; denied: boolean; ref: boolean; login: boolean; covers: string[]; captcha?: boolean }

/** Latest answered top-level Document request for the current loader or undefined. */
export function pickMainDocument(records: PageAccessRecords | undefined): MainDocument | undefined {
  if (!records?.docLoaderId) return undefined;
  let found: NetRecord | undefined;
  for (const record of records.net) {
    if (!record.main || record.type !== 'Document' || record.loaderId !== records.docLoaderId || record.status === undefined) continue;
    if (!found || record.n > found.n) found = record;
  }
  if (!found || found.status === undefined) return undefined;
  const mitigated = Object.entries(found.resHeaders ?? {}).find(([name]) => name.toLowerCase() === 'cf-mitigated')?.[1];
  return { status: found.status, captchaUrl: isCaptchaUrl(found.url), cfChallenge: mitigated?.trim().toLowerCase() === 'challenge' };
}

// Inspect only the body prefix and return markers. Consider only visible topmost frames covering at least 40% of the viewport as overlays.
// Skip layout-triggering innerText on large documents. Denial and login notices already have short source text.
// Count text node lengths up to the limit without building a full string. Keep Korean comments out of the page script.
// Check the first 20 iframes with URLs so addressless ads cannot consume slots.
const PROBE = String.raw`(() => { try {
  const body = document.body;
  let big = !body;
  if (body) {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let raw = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      raw += (node.nodeValue || '').length;
      if (raw > ${RAW_CAP}) { big = true; break; }
    }
  }
  const text = big ? '' : String(body.innerText || '').slice(0, ${BODY_CAP});
  const short = !big && text.length <= ${SHORT_BODY};
  const area = innerWidth * innerHeight;
  const covers = [];
  const frames = document.querySelectorAll('iframe[src]');
  for (let index = 0; index < Math.min(frames.length, 20); index++) {
    const frame = frames[index];
    const rect = frame.getBoundingClientRect();
    if (rect.width * rect.height < area * 0.4) continue;
    const style = getComputedStyle(frame);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
    const x = Math.min(Math.max(rect.left + rect.width / 2, 0), innerWidth - 1);
    const y = Math.min(Math.max(rect.top + rect.height / 2, 0), innerHeight - 1);
    if (document.elementFromPoint(x, y) === frame) covers.push(String(frame.src).slice(0, 300));
    if (covers.length >= 3) break;
  }
  return {
    short,
    denied: short && /${DENIED_SOURCE}/i.test(text),
    ref: short && /${REF_SOURCE}/i.test(text),
    login: short && /${LOGIN_SOURCE}/i.test(text),
    covers,
  };
} catch { return null; } })()`;

async function readDom(evaluate: PageAccessSource['evaluate']): Promise<DomProbe | null> {
  let raw: unknown;
  try { raw = await evaluate(PROBE); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.short !== 'boolean' || !Array.isArray(value.covers)) return null;
  return { short: value.short, denied: value.denied === true, ref: value.ref === true, login: value.login === true,
    covers: value.covers.filter((item): item is string => typeof item === 'string').slice(0, 3) };
}

/** Apply in order, human verification, 429, 403 or denial document, login, unknown for anomalies alone, then normal (undefined). */
export function judgePageAccess(main: MainDocument | undefined, dom: DomProbe | null): PageAccess | undefined {
  if (main?.cfChallenge || main?.captchaUrl || dom?.captcha || dom?.covers.some(isCaptchaUrl)) return 'challenge';
  if (main?.status === 429) return 'rate_limited';
  if (main?.status === 403 || (dom?.short && dom.denied && dom.ref)) return 'blocked';
  if (main?.status === 401 || (dom?.short && dom.login && !dom.denied)) return 'login';
  // Treat denial context without markers and ambiguous status codes as inconclusive.
  if ((dom?.short && dom.denied) || (main && ODD_STATUS.has(main.status))) return 'unknown';
  return undefined;
}

/** Run once per tool result. Treat evaluation failure as missing DOM evidence. */
export async function pageAccessOf(source: PageAccessSource): Promise<PageAccess | undefined> {
  return judgePageAccess(pickMainDocument(source.records), await readDom(source.evaluate));
}

/** Chrome extension PageSignals use the shared judgePageAccess above. */
export interface BridgePageSignals {
  url: string; finalUrl: string; status?: number; title: string; textSample: string;
  hasPasswordField: boolean; hasCaptchaFrame: boolean; responseHeaders?: Record<string, string>;
  /** Count only actionable widgets. hasCaptchaFrame also includes scripts and hidden frames. */
  hasVisibleCaptcha?: boolean;
}

// Older versions report hasCaptchaFrame for scripts alone. Check clickable frames only when candidates exist.
// Omit queries and fragments and centralize provider checks in captcha.ts.
const VISIBLE_WIDGETS = String.raw`(() => {
  const frames = document.querySelectorAll('iframe[src]:not([srcdoc]),#recaptcha-anchor:not(iframe)');
  const urls = [];
  for (const frame of frames) {
    if (frame.closest('.grecaptcha-badge,[inert]') ||
        !frame.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})) continue;
    const r = frame.getBoundingClientRect();
    const left = Math.max(0, r.left), right = Math.min(innerWidth, r.right);
    const top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom);
    if (right - left < 16 || bottom - top < 16) continue;
    const hit = document.elementFromPoint((left+right)/2, (top+bottom)/2);
    if (!hit || !frame.contains(hit)) continue;
    const url = new URL(frame.tagName === 'IFRAME' ? frame.src : location.href);
    if (url.searchParams.get('size') !== 'invisible') urls.push((url.origin + url.pathname).slice(0,300));
  }
  return {url:location.href, urls};
})()`;

export async function bridgePageAccess(signals: BridgePageSignals | undefined, evaluate: PageAccessSource['evaluate']): Promise<PageAccess | undefined> {
  if (signals && typeof signals.hasVisibleCaptcha !== 'boolean' &&
      (signals.hasCaptchaFrame === true || isCaptchaUrl(signals.finalUrl))) {
    const probe = await evaluate(VISIBLE_WIDGETS) as { url?: string; urls?: unknown } | undefined;
    if (probe && probe.url === signals.finalUrl && Array.isArray(probe.urls) && probe.urls.some(isCaptchaUrl)) {
      return 'challenge';
    }
  }
  return pageAccessFromSignals(signals);
}

/** Bridge verification uses only visual evidence. Other HTTP status checks are shared. */
export function pageAccessFromSignals(signals: BridgePageSignals | undefined): PageAccess | undefined {
  if (!signals || typeof signals !== 'object') return undefined;
  const text = typeof signals.textSample === 'string' ? signals.textSample.slice(0, BODY_CAP) : '';
  const short = text.length <= SHORT_BODY;
  const test = (source: string) => short && new RegExp(source, 'i').test(text);
  const main: MainDocument | undefined = typeof signals.status === 'number'
    ? { status: signals.status, captchaUrl: false, cfChallenge: false }
    : undefined;
  return judgePageAccess(main, { short, denied: test(DENIED_SOURCE), ref: test(REF_SOURCE), login: test(LOGIN_SOURCE),
    covers: [], captcha: signals.hasVisibleCaptcha === true });
}
