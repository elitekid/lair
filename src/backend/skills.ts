// Read skill lists reported by three engines without model calls and merge by resolved SKILL.md path.
import { claudeConfigDir } from './claude-config-dir';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { lstat, open, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { SkillBody, SkillEngine, SkillEngineEntry, SkillRow, SkillsEngineStatus, SkillSourceKind } from '../shared/contracts';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import { channelSettings } from './claude-channels';
import { claudeEnvironment, findClaudeBinary } from './claude-engine';
import { childEnvironment, findCodex } from './codex-engine';
import { spawnEngine } from './engine-children';
import { systemTaskkillPath } from './windows-system';
import { withEngineFolders } from './engine-path';
import { engineShellPrefix } from './engine-choice';
import { findGrokBinary } from './grok-engine';
import { grokHomeOf, prepareGrokHome } from './grok-home';

export interface SkillsCollectOptions { dataDir: string; cwd: string; signal: AbortSignal }
export interface SkillsCollected {
  engines: Record<SkillEngine, SkillsEngineStatus>;
  skills: SkillRow[];
  /** Row ID → engine → disable key reported by that engine before merging. */
  keys: Map<string, Partial<Record<SkillEngine, string>>>;
}

const ENGINE_DEADLINE = 20_000;
const MAX_OUTPUT = 2 * 1024 * 1024;
const TERM_WAIT = 2_000;
const MAX_BODY = 256 * 1024;
const MAX_DESCRIPTION = 600;
const OUTPUT_LIMIT_MESSAGE = '엔진 출력이 너무 커서 목록을 읽지 못했어.';

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function text(value: unknown): string { return typeof value === 'string' ? value : ''; }
function clip(value: string): string { return value.length > MAX_DESCRIPTION ? value.slice(0, MAX_DESCRIPTION).replace(/[\uD800-\uDBFF]$/, '') : value; }

/** Empty working directory for listing outside sessions. Create if missing. */
export function emptySkillsFolder(dataDir: string): string {
  const folder = join(dataDir, 'skills-empty');
  mkdirSync(folder, { recursive: true });
  return folder;
}

// ───────────────────────── Processes ─────────────────────────

class EngineStop extends Error {}

interface Session {
  child: ChildProcess;
  /** Called per line. Return true to finish. */
  lines(handler: (line: string) => boolean | void): void;
  write(line: string): void;
  done: Promise<void>;
}

/** Launch one engine and clean up its process group on deadline, signal or completion, as in mcp-client. */
async function runSession(start: (launch: (binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, engine: 'claude' | 'codex' | 'grok') => Session) => Promise<void>,
  outer: AbortSignal): Promise<void> {
  const active: ChildProcess[] = [];
  const timeout = AbortSignal.timeout(ENGINE_DEADLINE);
  const signal = AbortSignal.any([outer, timeout]);
  let finish: (() => Promise<void>) | undefined;
  const launch = (binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, engine: 'claude' | 'codex' | 'grok'): Session => {
    const child = spawnEngine(engine, binary, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true, detached: process.platform !== 'win32' });
    active.push(child);
    let exited = false;
    const exitWaiters: Array<() => void> = [];
    let handler: ((line: string) => boolean | void) | undefined;
    let size = 0;
    let settle: (error?: Error) => void = () => undefined;
    const done = new Promise<void>((ok, fail) => { settle = error => (error ? fail(error) : ok()); });
    done.catch(() => undefined);
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) settle(new WireError(wire('wireRequests.skillsList.outputLimit'), OUTPUT_LIMIT_MESSAGE));
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', () => undefined);
    createInterface({ input: child.stdout }).on('line', line => {
      if (!handler) return;
      try { if (handler(line) === true) settle(); } catch (error) { settle(error instanceof Error ? error : new Error(String(error))); }
    });
    child.stdin.on('error', () => undefined);
    child.once('error', error => {
      const code = (error as NodeJS.ErrnoException).code;
      settle(code === 'ENOENT' ? new WireError(wire('wireRequests.skillsList.binaryNotFound'), '엔진 실행 파일을 찾지 못했어.')
        : new WireError(wire('wireRequests.skillsList.startFailed'), '엔진을 시작하지 못했어.'));
    });
    child.once('exit', () => { exited = true; for (const w of exitWaiters.splice(0)) w(); if (handler) settle(new WireError(wire('wireRequests.skillsList.exitedEarly'), '엔진이 목록을 주기 전에 끝났어.')); });
    const waitExit = (ms: number) => new Promise<void>(ok => {
      if (exited) { ok(); return; }
      const timer = setTimeout(() => ok(), ms);
      exitWaiters.push(() => { clearTimeout(timer); ok(); });
    });
    const killGroup = (sig: NodeJS.Signals) => {
      const pid = child.pid;
      if (pid === undefined) return;
      try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch { /* Already gone. */ } }
    };
    const stop = async () => {
      try { child.stdin.end(); } catch { /* Already closed. */ }
      if (process.platform === 'win32') {
        if (child.pid !== undefined && !exited) {
          await new Promise<void>(ok => {
            try {
              const killer = spawn(systemTaskkillPath(), ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
              killer.once('error', () => ok());
              killer.once('exit', () => ok());
            } catch { ok(); }
          });
        }
        await waitExit(TERM_WAIT);
        return;
      }
      killGroup('SIGTERM');
      await waitExit(TERM_WAIT);
      killGroup('SIGKILL');
      if (!exited) await waitExit(TERM_WAIT);
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const previous = finish;
    finish = async () => { await previous?.(); await stop(); };
    const onAbort = () => settle(new EngineStop(timeout.aborted ? '엔진이 20초 안에 답하지 않았어.' : '목록 읽기를 멈췄어.'));
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    return {
      child, done,
      lines(next) { handler = next; },
      write(line) { try { child.stdin.write(`${line}\n`); } catch { /* Process exited. */ } },
    };
  };
  try { await start(launch); } finally { await finish?.(); }
}

function failure(error: unknown): string {
  if (error instanceof Error && error.message) return error.message.split('\n')[0].slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
  return '목록을 읽지 못했어.';
}

// ───────────────────────── Path resolution ─────────────────────────

async function frontName(file: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(file, 'r');
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead).toString('utf8').replace(/^﻿/, '');
    const lines = head.split(/\r?\n/);
    if (lines[0]?.trim() !== '---') return undefined;
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i].trim() === '---') break;
      const match = /^name:\s*(.*?)\s*$/.exec(lines[i]);
      if (match) return match[1].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch { /* Unreadable. */ } finally { await handle?.close().catch(() => undefined); }
  return undefined;
}

async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

const LOOKUP_BATCH = 8;

// Use only within one Claude collection. Read headers in sorted order only when direct lookup misses a name.
// Continue from the previous position for subsequent names.
function createFolderLookup(signal: AbortSignal) {
  const folders = new Map<string, ReturnType<typeof scanFolder>>();
  // Allow only one header batch at a time across the collection even if lookups fail concurrently in different directories.
  let pending: Promise<void> | undefined;
  function scanFolder(folder: string) {
    const names = new Map<string, string>();
    let entries: string[] | undefined;
    let offset = 0;
    async function advance() {
      entries ??= (await readdir(folder).catch(() => [])).sort();
      signal.throwIfAborted();
      const batch = entries.slice(offset, offset + LOOKUP_BATCH).map(entry => join(folder, entry, 'SKILL.md'));
      const headers = await Promise.all(batch.map(async file => await isFile(file) ? frontName(file) : undefined));
      headers.forEach((name, i) => {
        if (name !== undefined && !names.has(name)) names.set(name, batch[i]);
      });
      offset += batch.length;
      pending = undefined;
    }
    return async (name: string) => {
      while (!names.has(name) && (!entries || offset < entries.length)) {
        signal.throwIfAborted();
        await (pending ??= advance());
      }
      return names.get(name);
    };
  }
  return async (folder: string, name: string) => {
    signal.throwIfAborted();
    const direct = join(folder, name, 'SKILL.md');
    if (!name.includes('/') && !name.includes('\\') && name !== '..' && await isFile(direct)) return direct;
    let lookup = folders.get(folder);
    if (!lookup) {
      lookup = scanFolder(folder);
      folders.set(folder, lookup);
    }
    return lookup(name);
  };
}

function repoRoot(cwd: string): string {
  let at = resolve(cwd);
  for (;;) {
    if (existsSync(join(at, '.git'))) return at;
    const up = dirname(at);
    if (up === at) return resolve(cwd);
    at = up;
  }
}

async function findClaudePath(kind: SkillSourceKind, name: string, cwd: string, findInSkillsFolder: ReturnType<typeof createFolderLookup>): Promise<string | undefined> {
  const config = claudeConfigDir();
  if (kind === 'personal') return findInSkillsFolder(join(config, 'skills'), name);
  if (kind === 'project') {
    const root = repoRoot(cwd);
    let at = resolve(cwd);
    for (;;) {
      const found = await findInSkillsFolder(join(at, '.claude', 'skills'), name);
      if (found) return found;
      if (at === root) return undefined;
      const up = dirname(at);
      if (up === at) return undefined;
      at = up;
    }
  }
  if (kind === 'synced') {
    const base = join(config, 'skills', 'synced');
    let groups: string[];
    try { groups = await readdir(base); } catch { return undefined; }
    for (const group of groups.sort()) {
      const found = await findInSkillsFolder(join(base, group), name);
      if (found) return found;
    }
  }
  if (kind === 'plugin' && name.includes(':')) {
    // For plugin:skill names, find skills under the installation's skills directory using the plugin@market entry in plugins/installed_plugins.json.
    // isOfficialSkillSource in skill-catalog.ts examines this path because it contains the marketplace name.
    const plugin = name.slice(0, name.indexOf(':'));
    const skill = name.slice(name.indexOf(':') + 1);
    let installed: Record<string, unknown> = {};
    try { installed = object(object(JSON.parse(await readFile(join(config, 'plugins', 'installed_plugins.json'), 'utf8')))?.plugins) ?? {}; } catch { return undefined; }
    // Consider project and local installs only for enclosing projects. Prefer the nearest project install over user installs to avoid reading another project's version.
    const here = resolve(cwd);
    const candidates: Array<{ folder: string; rank: number }> = [];
    for (const key of Object.keys(installed).sort()) {
      if (!key.startsWith(`${plugin}@`) || !Array.isArray(installed[key])) continue;
      for (const install of installed[key] as unknown[]) {
        const record = object(install);
        const folder = text(record?.installPath);
        if (!folder) continue;
        const scope = text(record?.scope);
        if (scope === 'project' || scope === 'local') {
          const project = text(record?.projectPath);
          if (!project) continue;
          const root = resolve(project);
          if (here !== root && !here.startsWith(root.endsWith(sep) ? root : root + sep)) continue;
          candidates.push({ folder, rank: root.length });
        } else candidates.push({ folder, rank: 0 });
      }
    }
    for (const { folder } of candidates.sort((a, b) => b.rank - a.rank)) {
      const found = await findInSkillsFolder(join(folder, 'skills'), skill);
      if (found) return found;
    }
  }
  return undefined;
}

// ───────────────────────── Claude ─────────────────────────

interface Parsed { skills: Draft[]; note?: string; noteI18n?: WireText }
interface Draft { engine: SkillEngine; path?: string; key?: string; entry: SkillEngineEntry }

const CLAUDE_TAIL = /\s*\(([^()]+)\)\s*$/;

async function collectClaude(opts: SkillsCollectOptions): Promise<Parsed> {
  const binary = await findClaudeBinary();
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--permission-prompt-tool', 'stdio',
    '--strict-mcp-config', '--settings', JSON.stringify(channelSettings(undefined, undefined))];
  let commands: unknown[] | undefined;
  let refused: string | undefined;
  await runSession(async launch => {
    const session = launch(binary, args, opts.cwd, claudeEnvironment(), 'claude');
    session.lines(line => {
      let message: RecordValue | undefined;
      try { message = object(JSON.parse(line)); } catch { return; }
      if (message?.type !== 'control_response') return;
      const response = object(message.response);
      if (response?.request_id !== 'lair-skills') return;
      if (response.subtype === 'error') refused = typeof response.error === 'string' ? response.error : '초기화를 거절했어.';
      else {
        const body = object(response.response) ?? {};
        commands = Array.isArray(body.commands) ? body.commands : [];
      }
      return true;
    });
    session.write(JSON.stringify({ type: 'control_request', request_id: 'lair-skills', request: { subtype: 'initialize' } }));
    await session.done;
  }, opts.signal);
  if (refused) throw new WireError(wire('wireRequests.skillsList.claudeRefused', { detail: refused.slice(0, 150).replace(/[\uD800-\uDBFF]$/, '') }), `Claude Code가 초기화를 거절했어. ${refused}`.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''));
  if (!commands) throw new WireError(wire('wireRequests.skillsList.claudeNoReply'), 'Claude Code가 초기화에 응답하지 않았어.');
  const skills: Draft[] = [];
  for (const raw of commands) {
    const command = object(raw);
    const name = text(command?.name);
    if (!command || !name || command.builtin === true) continue;
    let description = text(command.description).trim();
    let kind: SkillSourceKind = 'other';
    let label: string | undefined;
    const tail = CLAUDE_TAIL.exec(description);
    if (tail) {
      const word = tail[1].trim();
      description = description.slice(0, tail.index).trim();
      if (word === 'user') kind = 'personal';
      else if (word === 'project') kind = 'project';
      else if (word === 'claude.ai sync') kind = 'synced';
      else { kind = 'plugin'; label = word; }
    }
    // Claude Code 2.1.289 prefixes descriptions with "(plugin) " instead of a suffix, as in "(telegram) Manage …" for telegram:access.
    // If it matches the plugin: name prefix, classify as a plugin and strip it for official catalog hashes based on unprefixed text. Still accept legacy suffixes.
    if (kind === 'plugin' || kind === 'other') {
      const plugin = label ?? (name.includes(':') ? name.slice(0, name.indexOf(':')) : undefined);
      const head = /^\(([^()]+)\)\s+/.exec(description);
      if (head && plugin && head[1].trim() === plugin) {
        description = description.slice(head[0].length).trim();
        kind = 'plugin';
        label = plugin;
      }
    }
    const canDisable = kind === 'personal' || kind === 'project' || kind === 'synced';
    const aliases = Array.isArray(command.aliases) ? command.aliases.filter((item): item is string => typeof item === 'string') : [];
    const key = aliases.find(item => item.startsWith('anthropic-skills:'))
      ?? (name.startsWith('anthropic-skills:') ? name : kind === 'synced' ? `anthropic-skills:${name}` : name);
    skills.push({
      engine: 'claude', key,
      entry: {
        name, description: clip(description), source: { kind, ...(label ? { label } : {}) }, state: 'on', canDisable,
        ...(canDisable ? {} : { why: 'Claude에는 플러그인 스킬을 하나씩 끄는 설정이 없습니다.' }),
      },
    });
  }
  const lookup = createFolderLookup(opts.signal);
  for (let i = 0; i < skills.length; i += LOOKUP_BATCH) {
    opts.signal.throwIfAborted();
    await Promise.all(skills.slice(i, i + LOOKUP_BATCH).map(async draft => {
      const { name, source: { kind } } = draft.entry;
      // Strip the prefix for synced skills colliding with built-in names only during directory lookup.
      const path = await findClaudePath(kind, kind === 'synced' ? name.replace(/^anthropic-skills:/, '') : name, opts.cwd, lookup);
      if (path) draft.path = path;
    }));
  }
  return { skills };
}

// ───────────────────────── Codex ─────────────────────────

async function collectCodex(opts: SkillsCollectOptions): Promise<Parsed> {
  const install = await findCodex();
  let result: RecordValue | undefined;
  let rpcError: string | undefined;
  await runSession(async launch => {
    const session = launch(install.binary, ['app-server'], opts.cwd, childEnvironment(install), 'codex');
    let next = 1;
    const pending = new Map<number, (value: RecordValue) => void>();
    session.lines(line => {
      let message: RecordValue | undefined;
      try { message = object(JSON.parse(line)); } catch { return; }
      if (!message || typeof message.id !== 'number' || message.method) return;
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    });
    const request = (method: string, params: unknown) => new Promise<RecordValue>((ok, fail) => {
      const id = next++;
      pending.set(id, ok);
      session.done.catch(fail);
      session.write(JSON.stringify({ id, method, params }));
    });
    const init = await Promise.race([
      request('initialize', { clientInfo: { name: 'lair', title: 'Lair', version: '0.0.1' }, capabilities: { experimentalApi: true, requestAttestation: false } }),
      session.done.then(() => ({} as RecordValue)),
    ]);
    if (init.error) { rpcError = text(object(init.error)?.message) || '초기화를 거절했어.'; return; }
    session.write(JSON.stringify({ method: 'initialized', params: {} }));
    const list = await Promise.race([
      request('skills/list', { cwds: [opts.cwd], forceReload: true }),
      session.done.then(() => ({} as RecordValue)),
    ]);
    if (list.error) rpcError = text(object(list.error)?.message) || '스킬 목록을 거절했어.';
    else result = object(list.result);
  }, opts.signal);
  if (rpcError) throw new WireError(wire('wireRequests.skillsList.codexRefused', { detail: rpcError.slice(0, 150).replace(/[\uD800-\uDBFF]$/, '') }), `Codex 가 목록을 거절했어. ${rpcError}`.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''));
  if (!result) throw new WireError(wire('wireRequests.skillsList.codexNoReply'), 'Codex 가 스킬 목록에 응답하지 않았어.');
  const skills: Draft[] = [];
  let errorCount = 0;
  let firstError = '';
  for (const group of Array.isArray(result.data) ? result.data : []) {
    const bucket = object(group);
    for (const error of Array.isArray(bucket?.errors) ? bucket.errors : []) {
      errorCount += 1;
      if (!firstError) firstError = text(object(error)?.message) || (typeof error === 'string' ? error : '');
    }
    for (const raw of Array.isArray(bucket?.skills) ? bucket.skills : []) {
      const item = object(raw);
      const name = text(item?.name);
      if (!item || !name) continue;
      const path = text(item.path) || undefined;
      const scope = text(item.scope);
      const pluginId = text(item.pluginId);
      let kind: SkillSourceKind = 'other';
      let label: string | undefined;
      if (scope === 'user') { if (pluginId) { kind = 'plugin'; label = pluginId; } else kind = 'personal'; }
      else if (scope === 'repo') kind = 'project';
      else if (scope === 'system') kind = 'system';
      else if (scope === 'admin') kind = 'admin';
      else label = scope || undefined;
      const off = item.enabled === false;
      skills.push({
        engine: 'codex', key: path, ...(path ? { path } : {}),
        entry: {
          name, description: clip(text(item.description).trim()), source: { kind, ...(label ? { label } : {}) },
          state: off ? 'off-engine' : 'on', canDisable: Boolean(path),
          ...(off ? { why: 'Codex 설정에서 꺼짐' } : {}),
          ...(!path ? { why: 'SKILL.md 경로를 알 수 없습니다.' } : {}),
        },
      });
    }
  }
  return { skills, ...(errorCount ? { note: `SKILL.md 오류 ${errorCount}개${firstError ? `: ${firstError.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '')}` : ''}`,
    noteI18n: firstError ? wire('wireRequests.skillsList.noteErrorsFirst', { count: errorCount, first: firstError.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '') }) : wire('wireRequests.skillsList.noteErrors', { count: errorCount }) } : {}) };
}

// ───────────────────────── Grok ─────────────────────────

/** Match prepareGrokHome environment rules. Remove GROK_, XAI_ and markers, then supply GROK_HOME and empty channel directories. */
function grokListEnvironment(dataDir: string, home: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^LAIR_(SESSION_ID|PARENT_SESSION_ID|DELEG_.*)$/.test(key) || key === 'CLAUDECODE' || key === 'CLAUDE_CODE_ENTRYPOINT'
      || /^GROK_/.test(key) || /^XAI_/.test(key) || /^(TELEGRAM|DISCORD|IMESSAGE)_/.test(key)) delete env[key];
  }
  const channels = join(dataDir, 'engine-homes', 'grok', 'channels-empty');
  env.GROK_HOME = home;
  env.TELEGRAM_STATE_DIR = channels;
  env.TELEGRAM_BOT_TOKEN = '';
  env.DISCORD_STATE_DIR = channels;
  env.DISCORD_BOT_TOKEN = '';
  env.IMESSAGE_STATE_DIR = channels;
  env.IMESSAGE_DB_PATH = join(channels, 'none.db');
  return withEngineFolders(env, [join(homedir(), '.grok', 'bin')], engineShellPrefix('grok'));
}

async function collectGrok(opts: SkillsCollectOptions): Promise<Parsed> {
  const binary = await findGrokBinary();
  const home = grokHomeOf(opts.dataDir);
  const env = existsSync(join(home, 'config.toml')) ? grokListEnvironment(opts.dataDir, home) : (await prepareGrokHome(opts.dataDir)).env;
  let output = '';
  await runSession(async launch => {
    const session = launch(binary, ['inspect', '--json'], opts.cwd, env, 'grok');
    session.child.stdout!.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    session.child.stdin!.end();
    await Promise.race([new Promise<void>(ok => session.child.once('close', () => ok())), session.done]);
  }, opts.signal);
  let parsed: RecordValue | undefined;
  try { parsed = object(JSON.parse(output)); } catch {
    const start = output.indexOf('{');
    if (start >= 0) { try { parsed = object(JSON.parse(output.slice(start))); } catch { /* Reject below. */ } }
  }
  if (!parsed) throw new WireError(wire('wireRequests.skillsList.grokUnreadable'), 'Grok 점검 결과를 읽지 못했어.');
  const skills: Draft[] = [];
  for (const raw of Array.isArray(parsed.skills) ? parsed.skills : []) {
    const item = object(raw);
    const name = text(item?.name);
    if (!item || !name) continue;
    const source = object(item.source);
    const path = text(source?.path) || undefined;
    const type = text(source?.type);
    let kind: SkillSourceKind = 'other';
    let label: string | undefined;
    if (type === 'user') kind = 'personal';
    else if (type === 'project') kind = 'project';
    else if (type === 'plugin') kind = 'plugin';
    else label = type || undefined;
    if (text(item.vendor) === 'claude') label = label ? `${label} · Claude 스킬 폴더` : 'Claude 스킬 폴더';
    const compat = text(item.compatibilityStatus);
    // In the app Grok home, [skills] disabled reflects only Lair settings. Ignore it for engine-level status since the service uses Lair's disabled list.
    const off = compat !== '' && compat !== 'enabled';
    const entry: SkillEngineEntry = {
      name, description: clip(text(item.description).trim()), source: { kind, ...(label ? { label } : {}) },
      state: off ? 'off-engine' : 'on', canDisable: true,
      ...(compat !== '' && compat !== 'enabled' ? { why: compat } : {}),
      ...(typeof item.userInvocable === 'boolean' ? { userInvocable: item.userInvocable } : {}),
    };
    skills.push({ engine: 'grok', key: name, ...(path ? { path } : {}), entry });
  }
  return { skills, ...(parsed.projectTrusted === false ? { note: 'Grok 이 이 폴더를 아직 신뢰하지 않아 저장소 스킬을 안 읽어', noteI18n: wire('wireRequests.skillsList.grokUntrusted') } : {}) };
}

// ───────────────────────── Merge ─────────────────────────

const ORDER: SkillSourceKind[] = ['project', 'personal', 'synced', 'plugin', 'system', 'admin', 'other'];
const hash16 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);

function merge(drafts: Draft[]): { rows: SkillRow[]; keys: SkillsCollected['keys'] } {
  const ids = new Map<string, string>();
  const rows = new Map<string, SkillRow>();
  const keys: SkillsCollected['keys'] = new Map();
  for (const draft of drafts) {
    let id = draft.path && ids.get(draft.path);
    if (!id) {
      if (draft.path) {
        let real: string;
        try { real = realpathSync(draft.path); } catch { real = draft.path; }
        id = hash16(real);
        ids.set(draft.path, id);
      } else id = hash16(`${draft.engine}:${draft.entry.name}`);
    }
    const row = rows.get(id) ?? { id, name: draft.entry.name, ...(draft.path ? { path: draft.path } : {}), engines: {} };
    if (!rows.has(id)) rows.set(id, row);
    if (!row.engines[draft.engine]) {
      row.engines[draft.engine] = draft.entry;
      if (draft.key !== undefined) keys.set(id, { ...keys.get(id), [draft.engine]: draft.key });
    }
    if (draft.entry.name.length < row.name.length) row.name = draft.entry.name;
  }
  const rank = (row: SkillRow) => {
    const kinds = Object.values(row.engines).map(entry => ORDER.indexOf(entry.source.kind));
    return kinds.length ? Math.min(...kinds) : ORDER.length;
  };
  const ranked = [...rows.values()].map(row => ({ row, rank: rank(row) }));
  ranked.sort((a, b) => a.rank - b.rank || a.row.name.localeCompare(b.row.name));
  return { rows: ranked.map(item => item.row), keys };
}

export async function collectSkills(opts: SkillsCollectOptions): Promise<SkillsCollected> {
  const jobs: Record<SkillEngine, (signal: AbortSignal) => Promise<Parsed>> = {
    claude: signal => collectClaude({ ...opts, signal }), codex: signal => collectCodex({ ...opts, signal }), grok: signal => collectGrok({ ...opts, signal }),
  };
  const names = Object.keys(jobs) as SkillEngine[];
  const settled = await Promise.all(names.map(async (engine): Promise<Parsed | Error> => {
    // Use one deadline per engine for executable discovery, communication and path resolution. The signal cleans up launched processes.
    const controller = new AbortController();
    const forward = () => controller.abort();
    if (opts.signal.aborted) forward(); else opts.signal.addEventListener('abort', forward, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, fail) => { timer = setTimeout(() => { controller.abort(); fail(new WireError(wire('wireRequests.skillsList.deadline'), '20초 안에 목록을 주지 않았어.')); }, ENGINE_DEADLINE); });
    const job = jobs[engine](controller.signal);
    job.catch(() => undefined);
    try { return await Promise.race([job, late]); } catch (error) {
      // Even if the deadline wins, wait up to five more seconds after abort for process group cleanup (TERM then KILL two seconds later).
      // This keeps service tracking and app shutdown waits active through cleanup.
      if (controller.signal.aborted) await Promise.race([job.then(() => undefined, () => undefined), new Promise(done => setTimeout(done, 5_000))]);
      return error instanceof Error ? error : new Error(String(error));
    } finally {
      if (timer) clearTimeout(timer);
      opts.signal.removeEventListener('abort', forward);
    }
  }));
  const engines = {} as Record<SkillEngine, SkillsEngineStatus>;
  const drafts: Draft[] = [];
  names.forEach((engine, index) => {
    const result = settled[index];
    if (result instanceof Error) { engines[engine] = { ok: false, count: 0, message: failure(result), ...(result instanceof WireError ? { messageI18n: result.i18n } : {}) }; return; }
    engines[engine] = { ok: true, count: result.skills.length, ...(result.note ? { note: result.note } : {}), ...(result.noteI18n ? { noteI18n: result.noteI18n } : {}) };
    drafts.push(...result.skills);
  });
  const merged = merge(drafts);
  return { engines, skills: merged.rows, keys: merged.keys };
}

// ───────────────────────── Skill content ─────────────────────────

export async function readSkillBody(path: string): Promise<SkillBody> {
  let real: string;
  try {
    real = await realpath(path);
    const info = await lstat(real);
    if (!info.isFile() || basename(real) !== 'SKILL.md') throw new Error('not skill');
  } catch { throw new WireError(wire('wireRequests.skillsList.notSkillFile'), '스킬 파일이 아니야'); }
  const handle = await open(real, 'r');
  try {
    const buffer = Buffer.alloc(MAX_BODY + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const truncated = total > MAX_BODY;
    return { name: basename(dirname(real)), path: real, text: buffer.subarray(0, Math.min(total, MAX_BODY)).toString('utf8'), truncated };
  } finally { await handle.close().catch(() => undefined); }
}
