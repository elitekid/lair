// Query only the official latest-version endpoint for the installed engine's update channel.
// Use a five-second timeout and six-hour memory cache. Send only engine version and type, with no user data in URLs. Failures must not block status checks.
import { processes } from './process-native';
import { homedir } from 'node:os';
import type { EngineId, EngineLatestView } from '../shared/contracts';
import type { EngineLatestTarget } from './engine-source';
import { wire, WireError, type WireText } from '../shared/i18n/wire';

const FETCH_TIMEOUT = 5_000;
const CACHE_MS = 6 * 60 * 60 * 1000;
// The official Codex response lists assets before tag_name at the very end (about 97 KB). A 64 KB cutoff breaks JSON, so read up to 1 MiB.
const BODY_LIMIT = 1024 * 1024;
const PROBLEM = '최신 버전을 확인하지 못했어';

export interface EngineLatestInput {
  engine: EngineId;
  target: EngineLatestTarget;
  /** Current version including any suffix (versionFull). Without a current version, newer is false. */
  current?: string;
  /** Channel reported by Grok version output. */
  channel?: 'stable' | 'alpha';
  /** Bypass the cache for user-initiated rechecks. */
  force?: boolean;
  /** For tests. */
  fetcher?: typeof fetch;
  platform?: NodeJS.Platform;
  home?: string;
  /** Environment supplying CLAUDE_CONFIG_DIR. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

interface Cached { version: string; from: string; fromI18n?: WireText; checkedAt: string; at: number; seq: number }
/** Increment on each lookup so late results from earlier requests cannot overwrite newer cache entries. */
let startSeq = 0;
const cache = new Map<string, Cached>();
const pending = new Map<string, Promise<Cached>>();
/** Sequence number of the last lookup started per key. */
const latestStart = new Map<string, number>();

export function compareVersions(a: string | undefined, b: string | undefined): number | undefined {
  const order = processes().versionOrder(a ?? '', b ?? '');
  return order === 2 ? undefined : order;
}

export function claudeConfigDir(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  return processes().latestPlan('claude', 'directory', '', '', '', process.platform, process.arch, home, env.CLAUDE_CONFIG_DIR ?? '').directory;
}

export function claudeChannel(platform: NodeJS.Platform = process.platform, home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string | undefined {
  return processes().latestPlan('claude', 'official', '', '', '', platform, process.arch, home, env.CLAUDE_CONFIG_DIR ?? '').channel || undefined;
}

/** Throw distinct keys for lookup failures. The final catch passes them on via problem and problemI18n. */
function httpError(status: number): WireError {
  if (status === 403) return new WireError(wire('wireEngine.latest.httpForbidden'));
  if (status === 429) return new WireError(wire('wireEngine.latest.httpRateLimited'));
  return new WireError(wire('wireEngine.latest.httpStatus', { status }));
}

async function body(url: string, fetcher: typeof fetch): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const response = await fetcher(url, { signal: controller.signal, headers: { accept: 'application/json, text/plain' } });
    if (!response.ok) throw httpError(response.status);
    return (await response.text()).slice(0, BODY_LIMIT);
  } catch (error) {
    if (error instanceof WireError) throw error;
    // Only our five-second deadline counts as a timeout. Treat other transport exceptions as connection failures.
    throw new WireError(wire(controller.signal.aborted ? 'wireEngine.latest.timeout' : 'wireEngine.latest.network'));
  } finally { clearTimeout(timer); }
}

interface Plan { key: string; from: string; fromI18n?: WireText; url: string; read(text: string): string }

/** Lookup URL and parser. Types without lookups have no plan. An unresolved channel yields a problem message. */
type Problem = { problem: string; problemI18n: WireText; from: string; fromI18n?: WireText };
function planFor(input: EngineLatestInput): Plan | Problem {
  const { engine, target } = input;
  const { reader, key, url, channel } = processes().latestPlan(engine, target.kind, target.packageName ?? '', target.cask ?? '',
    input.channel ?? '', input.platform ?? process.platform, process.arch, input.home ?? homedir(), (input.env ?? process.env).CLAUDE_CONFIG_DIR ?? '');
  const installer = { from: '공식 설치기', fromI18n: wire('wireEngine.latest.fromInstaller') };
  switch (reader) {
    case 'kiroUnsupported': return { ...installer, problem: 'Kiro의 최신 버전 조회는 아직 지원하지 않습니다.', problemI18n: wire('wireEngine.latest.kiroUnsupported') };
    case 'claudeChannelUnknown': return { ...installer, problem: `${PROBLEM}(Claude 업데이트 채널을 확정하지 못했어)`, problemI18n: wire('wireEngine.latest.claudeChannelUnknown') };
    case 'grokChannelUnknown': return { ...installer, problem: `${PROBLEM}(Grok 채널을 확인하지 못했어)`, problemI18n: wire('wireEngine.latest.grokChannelUnknown') };
    case 'unknownHere': return { problem: '최신 버전은 여기서 알 수 없어', problemI18n: wire('wireEngine.latest.unknownHere'), from: '조회하지 않음', fromI18n: wire('wireEngine.latest.fromNone') };
  }
  const origin = reader === 'npm' ? { from: 'npm' } : reader === 'brew' ? { from: 'Homebrew' } : channel
    ? { from: `공식 설치기 ${channel} 채널`, fromI18n: wire('wireEngine.latest.fromInstallerChannel', { channel }) } : installer;
  return { key, url, ...origin, read(text) {
    const version = processes().latestRead(reader, text);
    if (!version) throw new WireError(wire('wireEngine.latest.invalidFormat'));
    return version;
  } };
}

/** Fetch the latest version. Report all failures in problem without throwing. */
export async function fetchEngineLatest(input: EngineLatestInput): Promise<EngineLatestView> {
  const plan = planFor(input);
  const now = new Date().toISOString();
  if ('problem' in plan) return { from: plan.from, ...(plan.fromI18n ? { fromI18n: plan.fromI18n } : {}), checkedAt: now, problem: plan.problem, problemI18n: plan.problemI18n, newer: false, compare: 'unknown' };
  const view = (found: Cached): EngineLatestView => {
    const order = compareVersions(input.current, found.version);
    const compare = order === undefined ? 'unknown' : order < 0 ? 'newer' : order === 0 ? 'same' : 'older';
    return { version: found.version, from: found.from, ...(found.fromI18n ? { fromI18n: found.fromI18n } : {}), checkedAt: found.checkedAt, newer: order !== undefined && order < 0, compare };
  };
  // Prefer an in-flight lookup over the cache since a forced refresh may have started. pending always holds the latest lookup started for this key.
  let running = input.force ? undefined : pending.get(plan.key);
  const hit = cache.get(plan.key);
  if (!running && !input.force && hit && Date.now() - hit.at < CACHE_MS) return view(hit);
  if (!running) {
    const fetcher = input.fetcher ?? fetch;
    const seq = ++startSeq;
    latestStart.set(plan.key, seq);
    const started: Promise<Cached> = body(plan.url, fetcher).then(text => {
      const found: Cached = { version: plan.read(text), from: plan.from, fromI18n: plan.fromI18n, checkedAt: new Date().toISOString(), at: Date.now(), seq };
      // If a newer lookup started for this key, never overwrite the cache with this result, even if the newer lookup failed or is still pending.
      if (latestStart.get(plan.key) === seq) cache.set(plan.key, found);
      return found;
    }).finally(() => { if (pending.get(plan.key) === started) pending.delete(plan.key); });
    pending.set(plan.key, started);
    running = started;
  }
  try { return view(await running); }
  catch (error) {
    // Preserve classified causes and use generic wording only for unexpected errors. Cache successes only and retain the previous success on failure.
    const classified = error instanceof WireError ? error : undefined;
    return { from: plan.from, ...(plan.fromI18n ? { fromI18n: plan.fromI18n } : {}), checkedAt: new Date().toISOString(),
      problem: classified?.message ?? PROBLEM, problemI18n: classified?.i18n ?? wire('wireEngine.latest.problem'), newer: false, compare: 'unknown' };
  }
}

/** Clear the cache for tests. */
export function clearEngineLatestCache(): void {
  cache.clear();
  pending.clear();
  latestStart.clear();
}
