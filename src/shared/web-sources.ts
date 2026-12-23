// Pure web source matching functions shared by backend collection, evaluation and trimming and renderer site validation.
// Keep marked lexer options (gfm and breaks) aligned with src/renderer/markdown.ts so displayed links match checked URLs.
import { Lexer, type Token } from 'marked';
import { WEB_EVIDENCE_LIMITS, type SessionWebPolicy, type WebCite, type WebEvidence, type WebSearchRecord, type WebSourceRecord } from './contracts.js';
import { wire, type WireText } from './i18n/wire.js';

const L = WEB_EVIDENCE_LIMITS;

// Site scope

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Validate one hostname and return lowercase or a wireWork.request.site.* error key and arguments. Reject schemes, ports, paths, wildcards and IP literals. */
export function checkSite(input: unknown): { site: string } | { error: WireText } {
  if (typeof input !== 'string') return { error: wire('wireWork.request.site.notText') };
  const site = input.trim().toLowerCase();
  if (!site) return { error: wire('wireWork.request.site.empty') };
  if (site.length > 253) return { error: wire('wireWork.request.site.tooLong', { site: `${site.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '')}…` }) };
  if (/[/:?#@*\s]/.test(site)) return { error: wire('wireWork.request.site.notHost', { site }) };
  const labels = site.split('.');
  if (labels.some(label => !HOST_LABEL.test(label))) return { error: wire('wireWork.request.site.badName', { site }) };
  if (/^\d+(?:\.\d+)*$/.test(site)) return { error: wire('wireWork.request.site.ip', { site }) };
  return { site };
}

/** Lowercase and deduplicate up to WEB_EVIDENCE_LIMITS.sites. Any invalid entry returns only error (key and arguments). Empty input returns neither sites nor error. */
export function parseSites(input: unknown): { sites?: string[]; error?: WireText } {
  if (input === undefined || input === null) return {};
  if (!Array.isArray(input)) return { error: wire('wireWork.request.site.notList') };
  const sites: string[] = [];
  for (const item of input) {
    const checked = checkSite(item);
    if ('error' in checked) return { error: checked.error };
    if (!sites.includes(checked.site)) sites.push(checked.site);
  }
  if (sites.length > L.sites) return { error: wire('wireWork.request.site.tooMany', { max: L.sites }) };
  return sites.length ? { sites } : {};
}

/** Return sites only or undefined for invalid or empty input. Use parseSites for error details. */
export function normalizeSites(input: unknown): string[] | undefined {
  const parsed = parseSites(input);
  return parsed.error ? undefined : parsed.sites;
}

/** Whether host matches a scoped site or its subdomain. */
export function hostWithin(host: string, sites: readonly string[]): boolean {
  const h = host.toLowerCase();
  return sites.some(site => h === site || h.endsWith(`.${site}`));
}

// URL keys and extraction

const TRACKING = /^(?:utm_.*|fbclid|gclid)$/i;

/**
 * Lowercase scheme and host, remove default ports, preserve paths including trailing slashes and drop only utm_*, fbclid and gclid while retaining query order.
 * Keep fragments starting with "#/" or "#!" only. Return undefined for malformed URLs, non-HTTP(S) schemes or lengths over 2048 characters.
 */
export function webKey(url: string): string | undefined {
  if (typeof url !== 'string' || url.length > L.url) return undefined;
  let u: URL;
  try { u = new URL(url); } catch { return undefined; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  if (!u.hostname) return undefined;
  const query = u.search.startsWith('?') ? u.search.slice(1).split('&').filter(part => part && !TRACKING.test(part.split('=')[0])) : [];
  const hash = u.hash.startsWith('#/') || u.hash.startsWith('#!') ? u.hash : '';
  return `${u.protocol}//${u.host}${u.pathname}${query.length ? `?${query.join('&')}` : ''}${hash}`;
}

/** Non-web hosts include localhost, 127.0.0.0/8, [::1], 0.0.0.0, *.localhost, private and link-local ranges (10/8, 172.16/12, 192.168/16, 169.254/16, fc00::/7, fe80::/10) and *.local. Use URL hostname syntax with bracketed IPv6. */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '[::1]' || host === '0.0.0.0' || /^127(\.\d{1,3}){3}$/.test(host)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  // URL returns compressed bracketed IPv6. Check the first group for fc00::/7 (fc or fd) and fe80::/10 (fe80–febf).
  const v6 = /^\[([0-9a-f:.]+)\]$/.exec(host);
  if (v6) {
    const first = parseInt(v6[1].split(':')[0] || '0', 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return false;
}

/** Whether an HTTP(S) URL points to a local host. */
export function isLocalUrl(text: string): boolean {
  let url: URL;
  try { url = new URL(text); } catch { return false; }
  return (url.protocol === 'http:' || url.protocol === 'https:') && isLocalHost(url.hostname);
}

/** Lowercase URL host or undefined if parsing fails. */
export function webHost(url: string): string | undefined {
  try { return new URL(url).hostname.toLowerCase() || undefined; } catch { return undefined; }
}

/**
 * Collect unique reply URLs in first-seen order excluding isLocalUrl. Use only link token hrefs with the same lexer settings as markdown.ts (gfm and breaks).
 * Skip code (including indented blocks), codespan, image and their contents. Accept only HTTP(S) URLs up to 2048 characters.
 */
export function extractAnswerUrls(text: string): string[] {
  let tokens: Token[];
  try { tokens = new Lexer({ gfm: true, breaks: true, async: false }).lex(String(text ?? '')); } catch { return []; }
  const urls: string[] = [];
  const seen = new Set<string>();
  const walk = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const token of list as Array<Record<string, unknown>>) {
      if (!token || typeof token !== 'object') continue;
      const type = token.type;
      if (type === 'code' || type === 'codespan' || type === 'image') continue;
      if (type === 'link') {
        const href = typeof token.href === 'string' ? token.href : '';
        if (href && href.length <= L.url && webKey(href) !== undefined && !isLocalUrl(href) && !seen.has(href)) { seen.add(href); urls.push(href); }
        continue;
      }
      walk(token.tokens);
      walk(token.items);
      walk(token.header);
      if (Array.isArray(token.rows)) for (const row of token.rows) walk(row);
    }
  };
  walk(tokens);
  return urls;
}

// Collection

/** Mirror EngineEvent 'web' from src/backend/engine-contract.ts to avoid importing backend code into shared modules. */
export interface WebEngineEvent {
  itemId: string; action: 'search' | 'open' | 'find'; query?: string; url?: string; finalUrl?: string;
  results?: Array<{ url: string; title?: string; snippet?: string }>; status: 'ok' | 'empty' | 'failed' | 'unknown'; code?: number; error?: string;
}

/** Cap collection to bound memory use. Set trimmed on overflow. */
const COLLECT_MAX = { searches: 200, sources: 500 };
const clip = (text: string | undefined, max: number): string | undefined => {
  if (text === undefined) return undefined;
  const t = String(text);
  return t.length > max ? t.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : t;
};

/**
 * Build search and source records from engine web events in arrival order.
 * Replace repeated itemId events in place so the latest state wins.
 * Merge matching keys or known redirect URLs into one source and accumulate search IDs in from.
 * open reflects the latest open event. alias stores up to 2 engine-reported finalUrl values.
 * With policy.sites, mark hosts outside the scope as outOfScope.
 */
export function collectWebRecords(events: readonly WebEngineEvent[], policy?: SessionWebPolicy): { searches: WebSearchRecord[]; sources: WebSourceRecord[]; trimmed: boolean } {
  const latest = new Map<string, WebEngineEvent>();
  for (const event of events) latest.set(event.itemId, event);
  const searches: WebSearchRecord[] = [];
  const sources: WebSourceRecord[] = [];
  const byKey = new Map<string, WebSourceRecord>();
  let trimmed = false;

  const find = (url: string): WebSourceRecord | undefined => {
    const key = webKey(url);
    return key === undefined ? undefined : byKey.get(key);
  };
  const add = (url: string, extra: { title?: string; snippet?: string }, from?: number): WebSourceRecord | undefined => {
    const key = webKey(url);
    const host = webHost(url);
    if (key === undefined || host === undefined) return undefined;
    let source = byKey.get(key);
    if (!source) {
      if (sources.length >= COLLECT_MAX.sources) { trimmed = true; return undefined; }
      source = { n: sources.length + 1, url, host, from: [] };
      if (policy?.sites?.length && !hostWithin(host, policy.sites)) source.outOfScope = true;
      sources.push(source);
      byKey.set(key, source);
    }
    const title = clip(extra.title, L.title);
    const snippet = clip(extra.snippet, L.snippet);
    if (title && !source.title) source.title = title;
    if (snippet && !source.snippet) source.snippet = snippet;
    if (from !== undefined && !source.from.includes(from)) source.from.push(from);
    return source;
  };

  for (const event of latest.values()) {
    if (event.action === 'search') {
      if (searches.length >= COLLECT_MAX.searches) { trimmed = true; continue; }
      const record: WebSearchRecord = { i: searches.length + 1, q: clip(event.query, L.query) ?? '', status: event.status };
      const error = clip(event.error, L.error);
      if (error) record.error = error;
      searches.push(record);
      for (const result of event.results ?? []) add(result.url, result, record.i);
      continue;
    }
    // open and find are opening events and require a URL.
    if (!event.url) continue;
    const source = find(event.url) ?? (event.finalUrl ? find(event.finalUrl) : undefined) ?? add(event.url, {});
    if (!source) continue;
    source.open = event.status === 'ok' ? 'ok' : event.status === 'failed' ? 'failed' : 'unknown';
    if (event.code !== undefined) source.code = event.code; else delete source.code;
    const error = clip(event.error, L.error);
    if (error) source.error = error; else delete source.error;
    // Preserve differing original and final URLs as aliases even on reused sources so citations of the original URL count as opened.
    const ownKey = webKey(source.url);
    const alias = source.alias ?? [];
    for (const known of [event.url, event.finalUrl]) {
      if (!known) continue;
      const knownKey = webKey(known);
      if (knownKey === undefined) continue;
      byKey.set(knownKey, source);
      if (knownKey !== ownKey && alias.length < 2 && !alias.some(a => webKey(a) === knownKey)) alias.push(known);
    }
    if (alias.length) source.alias = alias;
    // Use matching result URLs for the opened page title. Other URLs are results seen through this event, like search results.
    for (const result of event.results ?? []) {
      const same = webKey(result.url) !== undefined && byKey.get(webKey(result.url) as string) === source;
      if (same) {
        const title = clip(result.title, L.title);
        if (title && !source.title) source.title = title;
      } else add(result.url, result);
    }
  }
  return { searches, sources, trimmed };
}

// Matching

function findSourceByKey(sources: readonly WebSourceRecord[], key: string): WebSourceRecord | undefined {
  return sources.find(source => webKey(source.url) === key || (source.alias ?? []).some(alias => webKey(alias) === key));
}

function stateOf(source: WebSourceRecord): WebCite['state'] {
  return source.open === 'ok' ? 'opened' : source.open === 'failed' ? 'open-failed' : source.open === 'unknown' ? 'open-unknown' : 'listed';
}

/**
 * Match reply URLs against engine records before fitWebEvidence. Supply prior web records from this session oldest first.
 * Scan prior newest first. Use current sites for WebCite.outOfScope. Check exact keys then hosts, current before prior each time, then trimmed and unknown.
 * trimmed covers current.trimmed or prior retention losses in dropped.searches or dropped.sources.
 */
export function judgeCitations(urls: readonly string[], current: { searches: readonly WebSearchRecord[]; sources: readonly WebSourceRecord[]; trimmed: boolean },
  prior: ReadonlyArray<{ turnId: string; web: WebEvidence }> = [], sites?: readonly string[]): WebCite[] {
  const recent = [...prior].reverse();
  const anyTrimmed = current.trimmed || prior.some(p => (p.web.dropped?.sources ?? 0) > 0 || (p.web.dropped?.searches ?? 0) > 0);
  const cites: WebCite[] = [];
  for (const url of urls) {
    const key = webKey(url);
    if (key === undefined) continue;
    let cite: WebCite | undefined;
    const own = findSourceByKey(current.sources, key);
    if (own) cite = { url, state: stateOf(own), ref: { n: own.n } };
    if (!cite) for (const p of recent) {
      const hit = findSourceByKey(p.web.sources, key);
      if (hit) { cite = { url, state: stateOf(hit), ref: { turnId: p.turnId, n: hit.n } }; break; }
    }
    if (!cite) {
      const host = webHost(url);
      if (host) {
        const near = current.sources.find(source => source.host === host);
        if (near) cite = { url, state: 'same-host', ref: { n: near.n } };
        else for (const p of recent) {
          const hit = p.web.sources.find(source => source.host === host);
          if (hit) { cite = { url, state: 'same-host', ref: { turnId: p.turnId, n: hit.n } }; break; }
        }
      }
    }
    const out = cite ?? { url, state: anyTrimmed ? 'trimmed' : 'unknown' };
    // Evaluate the citation against current request scope independently of prior source outOfScope flags.
    const citeHost = webHost(url);
    if (sites?.length && citeHost && !hostWithin(citeHost, sites)) out.outOfScope = true;
    cites.push(out);
  }
  return cites;
}

// Retention limits

const byteLength = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * After matching, return a new record within storage limits without changing input. Drop sources with oversized URLs instead of truncating URLs.
 * Limit searches to 20, sources to 60 and citations to 30. Trim from the end while prioritizing cited sources, failed opens and successful opens.
 * Above 32 KiB remove uncited excerpts first, then uncited search-only sources from the end, tracking dropped counts. If still oversized,
 * discard whole citations, remaining sources and searches in order from the end. Repeated trimming yields the same result.
 */
export function fitWebEvidence(web: WebEvidence): WebEvidence {
  const dropped = { searches: web.dropped?.searches ?? 0, sources: web.dropped?.sources ?? 0, cited: web.dropped?.cited ?? 0 };
  const cut = (text: string | undefined, max: number): string | undefined => (text !== undefined && text.length > max ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : text);

  let searches = web.searches.map(s => {
    const out: WebSearchRecord = { ...s, q: cut(s.q, L.query) ?? '' };
    if (s.error !== undefined) out.error = cut(s.error, L.error);
    return out;
  });
  if (searches.length > L.searches) { dropped.searches += searches.length - L.searches; searches = searches.slice(0, L.searches); }
  const searchIds = new Set(searches.map(s => s.i));

  let sources: WebSourceRecord[] = [];
  for (const s of web.sources) {
    if (s.url.length > L.url) { dropped.sources++; continue; }
    const out: WebSourceRecord = { ...s, from: s.from.filter(i => searchIds.has(i)) };
    if (s.title !== undefined) out.title = cut(s.title, L.title);
    if (s.snippet !== undefined) out.snippet = cut(s.snippet, L.snippet);
    if (s.error !== undefined) out.error = cut(s.error, L.error);
    if (s.alias) out.alias = s.alias.filter(a => a.length <= L.url).slice(0, 2);
    sources.push(out);
  }

  let cited = web.cited.slice();
  if (cited.length > L.cited) { dropped.cited += cited.length - L.cited; cited = cited.slice(0, L.cited); }
  const citedNow = (): Set<number> => new Set(cited.filter(c => c.ref && !c.ref.turnId).map(c => (c.ref as { n: number }).n));

  const dropSource = (n: number): void => {
    sources = sources.filter(s => s.n !== n);
    dropped.sources++;
    // Detach citations pointing to removed sources and mark unverifiable due to retention limits. Citation protection normally prevents this.
    cited = cited.map(c => (c.ref && !c.ref.turnId && c.ref.n === n ? { url: c.url, state: 'trimmed' as const } : c));
  };
  const build = (): WebEvidence => {
    const out: WebEvidence = { policy: web.policy, searches, sources, cited };
    const d: NonNullable<WebEvidence['dropped']> = {};
    if (dropped.searches) d.searches = dropped.searches;
    if (dropped.sources) d.sources = dropped.sources;
    if (dropped.cited) d.cited = dropped.cited;
    if (Object.keys(d).length) out.dropped = d;
    return out;
  };

  // Trim uncited search results first, then uncited successful or unknown opens, uncited failed opens and finally cited sources. Work backward within each group.
  const rank = (s: WebSourceRecord, keep: Set<number>): number => (keep.has(s.n) ? 3 : s.open === undefined ? 0 : s.open === 'failed' ? 2 : 1);
  const pick = (maxRank: number): WebSourceRecord | undefined => {
    const keep = citedNow();
    let best: WebSourceRecord | undefined; let bestRank = 4;
    for (const s of [...sources].reverse()) { const r = rank(s, keep); if (r < bestRank) { best = s; bestRank = r; } }
    return best && bestRank <= maxRank ? best : undefined;
  };
  while (sources.length > L.sources) dropSource((pick(3) as WebSourceRecord).n);
  // Byte limit step 1 removes excerpts.
  for (const s of [...sources].reverse()) {
    if (byteLength(build()) <= L.bytes) break;
    const keep = citedNow();
    if (!keep.has(s.n) && s.snippet !== undefined) { const index = sources.findIndex(x => x.n === s.n); const { snippet: _drop, ...rest } = sources[index]; sources[index] = rest; }
  }
  // Step 2 removes uncited search-only sources.
  while (byteLength(build()) > L.bytes) {
    const victim = pick(0);
    if (!victim) break;
    dropSource(victim.n);
  }
  // Step 3 removes uncited successful, unknown and failed opens before dropping protected citations from the end, freeing their sources for removal on the next pass.
  while (byteLength(build()) > L.bytes) {
    const victim = pick(2);
    if (victim) { dropSource(victim.n); continue; }
    if (cited.length) { cited.pop(); dropped.cited++; continue; }
    const last = pick(3);
    if (!last) break;
    dropSource(last.n);
  }
  while (byteLength(build()) > L.bytes && searches.length) {
    const gone = searches.pop()!;
    dropped.searches++;
    sources = sources.map(s => (s.from.includes(gone.i) ? { ...s, from: s.from.filter(i => i !== gone.i) } : s));
  }
  return build();
}
