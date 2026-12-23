// Query only the official latest-version endpoint for the installed engine's update channel.
// Use a five-second timeout and six-hour memory cache. Send only engine version and type, with no user data in URLs. Failures must not block status checks.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

interface SemVer { core: number[]; pre: string[] }

function parseSemver(text: string | undefined): SemVer | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec((text ?? '').trim());
  return match ? { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ? match[4].split('.') : [] } : undefined;
}

/** Compare semver versions. A suffixed version sorts below the same release without a suffix. Return undefined on parse failure. */
export function compareVersions(a: string | undefined, b: string | undefined): number | undefined {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return undefined;
  for (let i = 0; i < 3; i++) if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1;
  if (!left.pre.length || !right.pre.length) return left.pre.length === right.pre.length ? 0 : left.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) < Number(y) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

type ChannelRead = { channel: string } | { unknown: true };

function readChannelFile(path: string): ChannelRead | 'none' {
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : { unknown: true }; }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { unknown: true };
    const value = (parsed as Record<string, unknown>).autoUpdatesChannel;
    if (value === undefined) return 'none';
    return value === 'latest' || value === 'stable' ? { channel: value } : { unknown: true };
  } catch { return { unknown: true }; }
}

/** Read the same Claude configuration directory as `claude update`, which honors CLAUDE_CONFIG_DIR in the app environment. */
export function claudeConfigDir(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CLAUDE_CONFIG_DIR?.trim();
  return dir ? dir : join(home, '.claude');
}

/** Resolve the Claude channel from managed settings, then user settings, then latest. Return undefined if uncertain, including on read errors. */
export function claudeChannel(platform: NodeJS.Platform = process.platform, home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string | undefined {
  const managed = platform === 'win32' ? 'C:\\Program Files\\ClaudeCode\\managed-settings.json'
    : platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json'
      : '/etc/claude-code/managed-settings.json';
  for (const path of [managed, join(claudeConfigDir(home, env), 'settings.json')]) {
    const read = readChannelFile(path);
    if (read === 'none') continue;
    return 'channel' in read ? read.channel : undefined;
  }
  return 'latest';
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

function json(text: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { throw new WireError(wire('wireEngine.latest.invalidFormat')); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new WireError(wire('wireEngine.latest.invalidFormat'));
  return parsed as Record<string, unknown>;
}

function pick(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!parseSemver(text)) throw new WireError(wire('wireEngine.latest.invalidFormat'));
  return text.replace(/^v/, '');
}

interface Plan { key: string; from: string; fromI18n?: WireText; url: string; read(text: string): string }

/** Lookup URL and parser. Types without lookups have no plan. An unresolved channel yields a problem message. */
type Problem = { problem: string; problemI18n: WireText; from: string; fromI18n?: WireText };
function planFor(input: EngineLatestInput): Plan | Problem {
  const { engine, target } = input;
  if (engine === 'kiro') return { problem: 'Kiro의 최신 버전 조회는 아직 지원하지 않습니다.', problemI18n: wire('wireEngine.latest.kiroUnsupported'), from: '공식 설치기', fromI18n: wire('wireEngine.latest.fromInstaller') };
  const packages = { opencode: 'opencode-ai', qwen: '@qwen-code/qwen-code', gemini: '@google/gemini-cli', copilot: '@github/copilot' };
  const npm = (name: string): Plan => ({
    key: `${engine}|npm||${name}`, from: 'npm', url: `https://registry.npmjs.org/-/package/${name}/dist-tags`,
    read: text => pick(json(text).latest),
  });
  if (engine in packages) return npm(packages[engine as keyof typeof packages]);
  if (target.kind === 'npm' && target.packageName) return npm(target.packageName);
  if (target.kind === 'brew' && target.cask) {
    return { key: `${engine}|brew||${target.cask}`, from: 'Homebrew', url: `https://formulae.brew.sh/api/cask/${target.cask}.json`,
      read: text => pick(String(json(text).version ?? '').split(',')[0]) };
  }
  if (target.kind === 'official') {
    if (engine === 'claude') {
      const channel = claudeChannel(input.platform, input.home, input.env);
      const from = `공식 설치기 ${channel ?? '?'} 채널`;
      if (!channel) return { problem: `${PROBLEM}(Claude 업데이트 채널을 확정하지 못했어)`, problemI18n: wire('wireEngine.latest.claudeChannelUnknown'), from: '공식 설치기', fromI18n: wire('wireEngine.latest.fromInstaller') };
      return { fromI18n: wire('wireEngine.latest.fromInstallerChannel', { channel }), key: `claude|official|${channel}|${claudeConfigDir(input.home, input.env)}`, from, url: `https://downloads.claude.ai/claude-code-releases/${channel}`, read: text => pick(text.trim().split(/\s+/)[0]) };
    }
    if (engine === 'codex') {
      return { key: 'codex|official|latest|', from: '공식 설치기 latest 채널', fromI18n: wire('wireEngine.latest.fromInstallerChannel', { channel: 'latest' }), url: 'https://releases.openai.com/codex/channels/latest',
        read: text => pick(String(json(text).tag_name ?? '').replace(/^rust-v/, '')) };
    }
    if (engine === 'agy') {
      // Use the URL and platform names from the official install.sh and install.ps1 scripts.
      const system = input.platform ?? process.platform;
      const os = system === 'win32' ? 'windows' : system === 'darwin' ? 'darwin' : 'linux';
      const platform = `${os}_${process.arch === 'arm64' ? 'arm64' : 'amd64'}`;
      return { key: `agy|official|manifest|${platform}`, from: '공식 설치기', fromI18n: wire('wireEngine.latest.fromInstaller'), url: `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${platform}.json`,
        read: text => pick(json(text).version) };
    }
    if (!input.channel) return { problem: `${PROBLEM}(Grok 채널을 확인하지 못했어)`, problemI18n: wire('wireEngine.latest.grokChannelUnknown'), from: '공식 설치기', fromI18n: wire('wireEngine.latest.fromInstaller') };
    return { key: `grok|official|${input.channel}|`, fromI18n: wire('wireEngine.latest.fromInstallerChannel', { channel: input.channel }), from: `공식 설치기 ${input.channel} 채널`, url: `https://x.ai/cli/${input.channel}`,
      read: text => pick(text.trim().split(/\r?\n/)[0]) };
  }
  return { problem: '최신 버전은 여기서 알 수 없어', problemI18n: wire('wireEngine.latest.unknownHere'), from: '조회하지 않음', fromI18n: wire('wireEngine.latest.fromNone') };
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
