import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { engineShellPrefix } from '../engine-choice';
import { spawnEngine } from '../engine-children';
import { stdinGone } from '../engine-command';
import type { AppRulesDelivery } from '../engine-contract';
import type { AcpEngineId, EngineModel, LocalProviderView } from '../../shared/contracts';
import { opencodeProviderConfig } from '../local-providers';
import { captureStartId } from '../process-tree';
import { ENGINE_COMMANDS } from '../../shared/engine-command-data';
import { wire, WireError } from '../../shared/i18n/wire';
import { abortError, closeEngineProcess, object, type RpcObject, type RpcError } from './rpc';

/** generate denies all tools including reads. Research workers (worker) allow only read tools. */
export type AcpMode = 'run' | 'worker' | 'generate';
export interface AcpAgentSpec {
  id: AcpEngineId; command: string; args: string[]; npm?: string;
  install: { unix: string; windows: string }; minimumVersion: string; loginCommand: string;
  status(env: NodeJS.ProcessEnv, home: string, bin: string, signal?: AbortSignal): Promise<'ready' | 'login-required' | 'unverified'>;
  listModels(bin: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<EngineModel[] | null>;
  /** Engines without a list command (Qwen) use the live ACP model list for engine status. */
  liveModels?: true;
  fallbackModels: EngineModel[]; defaultModel: string;
  /** Run mode ID and selection method when the engine omits its list of modes. */
  runMode: string; modeMethod: 'set_mode' | 'config-option'; modelMethod: 'set_model' | 'config-option';
  /** worker marks delegated runs. Workers block web tools in every mode. */
  /** rulesFile points to managed app instructions for OpenCode. Prepare it asynchronously before launch and omit it for workers or on failure. */
  /** folders holds canonical extra project paths for main runs. OpenCode uses them as external_directory allow patterns. */
  envFor(mode: AcpMode, views: LocalProviderView[], env?: NodeJS.ProcessEnv, worker?: boolean, rulesFile?: string, folders?: string[]): NodeJS.ProcessEnv;
  /** Qwen appends appRulesText from launch arguments to system instructions. Workers omit it. Only main runs receive extra project folders. */
  argsFor?(mode: AcpMode, appRulesText?: string, folders?: string[]): string[];
  /** How this engine receives app instructions (AppRulesDelivery in engine-contract.ts). */
  appRules: AppRulesDelivery;
  /** If true, envFor receives instructions via rulesFile in the app data directory. */
  appRulesFile?: true;
  targetsOf(call: RpcObject): { tool: string; paths: string[] } | undefined;
  readOnly: boolean;
  /** Generation requires native settings that disable all tools including reads. */
  generateNoTools?: boolean;
  approvalsEnforced: boolean;
  /** ACP authenticate method required before session creation. Without cursor_login, Cursor rejects session/new with Authentication required. */
  authMethod?: string;
  isSessionMissing(error: RpcError): boolean;
  deleteSession?(bin: string, id: string, cwd: string): Promise<void>;
  /**
   * Extension for copying imported conversations instead of session/fork (Qwen uses qwen/control/session/branch).
   * Only when fork is unadvertised, session/load the original, call this method with {sessionId}, then session/load its newSessionId.
   * Report copying as unsupported on Method not found or when neither fork nor an extension is available.
   */
  forkExtension?: string;
  /** Why some worker modes are unavailable when native settings cannot enforce approvals or read-only access. */
  workerNote?: string;
}

/** CLI queries close stdin and wait up to the timeout without calling the model. */
export async function runCommand(engine: AcpEngineId, bin: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string, signal?: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string; cleanupError?: string }> {
  if (signal?.aborted) throw abortError();
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  const effectiveEnv = { ...env, [pathKey]: [...engineShellPrefix(engine), dirname(bin), env[pathKey] ?? ''].join(delimiter) };
  const child = spawnEngine(engine, bin, args, { env: effectiveEnv, cwd, shell: false, detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const spawnedPid = child.pid;
  const startId = captureStartId(spawnedPid);
  child.stdin.end();
  let stdout = ''; let stderr = ''; let failure: Error | undefined;
  let outcome: { code: number | null; stdout: string; stderr: string; cleanupError?: string } | undefined;
  let rejectDeadline: ((error: Error) => void) | undefined;
  const stop = (error: Error) => { failure ??= error; if (child.pid && process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* Already exited */ } } else child.kill('SIGTERM'); rejectDeadline?.(error); };
  const abort = () => stop(abortError()); signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let stdinError: Error | undefined;
  const timer = setTimeout(() => stop(stdinError ?? new Error('엔진 명령 응답 시간이 초과되었습니다.')), 15_000);

  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (s: string) => { stdout += s; if (Buffer.byteLength(stdout) > 2 * 1024 * 1024) stop(new Error('엔진 명령 응답이 너무 큽니다.')); });
  child.stderr.on('data', (s: string) => { stderr = (stderr + s).slice(-4096).replace(/^[\uDC00-\uDFFF]/, ''); });
  try {
    return await new Promise((resolve, reject) => {
      rejectDeadline = reject; if (failure) { reject(failure); return; }
      // If the process exits before stdin closes, ignore write errors and return the close status and output. Otherwise enforce the 15-second timeout above.
      child.stdin.on('error', error => { if (stdinGone(error)) stdinError ??= error; else stop(error); });
      for (const stream of [child.stdout, child.stderr]) stream.on('error', error => stop(error));
      child.on('error', reject);
      child.on('close', code => failure ? reject(failure) : resolve(outcome = { code, stdout, stderr }));
    });
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
    throw failure;
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', abort);
    try { await closeEngineProcess(child, spawnedPid, startId); }
    catch (error) {
      const cleanupError = error instanceof Error ? error.message : String(error);
      if (failure) Object.assign(failure, { cleanupError });
      else if (outcome) outcome.cleanupError = cleanupError;
      else throw error;
    }
  }
}

function merge(base: RpcObject, over: RpcObject): RpcObject {
  const result: RpcObject = { ...base };
  for (const [key, value] of Object.entries(over)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    result[key] = value && typeof value === 'object' && !Array.isArray(value) ? merge(object(base[key]), value) : value;
  }
  return result;
}
function settings(home: string, folder: string): RpcObject {
  try { return object(JSON.parse(readFileSync(join(home, folder, 'settings.json'), 'utf8'))); } catch { return {}; }
}
const fallback: EngineModel[] = [{ id: 'default', label: '기본 모델', labelI18n: wire('wireEngine.model.default') }];
const noModels = async () => null;
const noTargets = () => undefined;
const noEnv = () => ({});
/** Qwen generation workers disable all tools via the native permissions.deny setting using the 0.24 tool list. */
const QWEN_ALL_TOOLS = ['read_file', 'read_many_files', 'list_directory', 'glob', 'grep_search', 'search_file_content', 'write_file', 'edit', 'replace', 'run_shell_command',
  'web_fetch', 'web_search', 'google_web_search', 'todo_write', 'save_memory', 'task', 'agent', 'exit_plan_mode'];
/** For workers, system permissions.deny blocks Qwen web tools (0.24), overriding user allows and covering calls that skip approval. */
const QWEN_WEB_TOOLS = ['web_fetch', 'web_search', 'google_web_search'];
function restrictedSystemSettings(engine: 'qwen', mode?: AcpMode, worker = false): NodeJS.ProcessEnv {
  const generate = mode === 'generate';
  const blockWeb = worker && !generate;
  const path = join(tmpdir(), `lair-acp-${engine}-system-settings${generate ? '-generate' : blockWeb ? '-worker' : ''}.json`);
  const content = generate ? JSON.stringify({ tools: { allowed: [] }, permissions: { deny: QWEN_ALL_TOOLS } })
    : blockWeb ? JSON.stringify({ tools: { allowed: [] }, permissions: { deny: QWEN_WEB_TOOLS } }) : '{"tools":{"allowed":[]}}';
  let previous: string | undefined;
  try { previous = readFileSync(path, 'utf8'); } catch { /* First configuration write */ }
  if (previous !== content) writeFileSync(path, content, { mode: 0o600 });
  return { QWEN_CODE_SYSTEM_SETTINGS_PATH: path };
}
const QWEN_KEY_ENV: Record<string, string> = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY', 'vertex-ai': 'GOOGLE_API_KEY' };
/** Check for a nonempty Qwen key named name in the environment, settings.json env or ~/.qwen/.env. */
function hasQwenVar(home: string, env: NodeJS.ProcessEnv, conf: RpcObject, name: string): boolean {
  if (env[name]?.trim()) return true;
  const own = object(conf.env)[name];
  if (typeof own === 'string' && own.trim()) return true;
  try { return new RegExp('^\\s*(?:export\\s+)?' + name.replace(/\W/g, '\\$&') + '\\s*=\\s*["\']?[^\\s"\'#]', 'm').test(readFileSync(join(home, '.qwen', '.env'), 'utf8')); } catch { return false; }
}
const OPENCODE_READ_ONLY = true; // Change only after live verification.
const QWEN_READ_ONLY = true; // Change only after live verification.

export const AGENTS: Record<AcpEngineId, AcpAgentSpec> = {
  opencode: {
    id: 'opencode', command: 'opencode', args: ['acp'], npm: 'opencode-ai', install: ENGINE_COMMANDS.opencode.install,
    minimumVersion: '1.18.0', loginCommand: 'opencode auth login', status: async () => 'unverified',
    async listModels(bin, env, signal) {
      const result = await runCommand('opencode', bin, ['models'], env, undefined, signal);
      const unknown = () => new WireError(wire('wireEngine.detail.authCheckNeeded', { name: 'OpenCode' }));
      if (result.code !== 0) throw unknown();
      const ids = result.stdout.split(/\r?\n/).map(s => s.trim()).filter(s => /^[^\s/]+\/[^\s]+$/.test(s));
      if (!ids.length) throw unknown();
      return [...fallback, ...Array.from(new Set(ids)).map(id => ({ id, label: id }))];
    },
    fallbackModels: fallback, defaultModel: 'default', runMode: 'build', modeMethod: 'config-option', modelMethod: 'config-option',
    appRules: 'system', appRulesFile: true,
    envFor(mode, views, env = process.env, worker = false, rulesFile, folders) {
      let previous = {}; try { previous = object(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}')); } catch { /* Use app settings alone */ }
      const readOnly = mode !== 'run';
      const none = mode === 'generate';
      // Allow extra folders through per-path external_directory patterns. Preserve native separators. Windows backslash support in OpenCode is unverified.
      const allowFolders = Object.fromEntries((folders ?? []).map(folder => [`${folder}/**`, 'allow']));
      const external = (rest: string) => folders?.length ? { '*': rest, ...allowFolders } : rest;
      // ConfigV1 in binary 1.18.34 supports tools as Record<string, boolean> and permission values ask/allow/deny.
      const permission = none ? { '*': 'deny', read: 'deny', glob: 'deny', grep: 'deny', list: 'deny', edit: 'deny', bash: 'deny', webfetch: 'deny', external_directory: 'deny', doom_loop: 'deny' }
        : readOnly ? { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow', edit: 'deny', bash: 'deny', webfetch: 'deny', external_directory: external('deny'), doom_loop: 'deny' }
        : { '*': 'ask', edit: 'ask', bash: 'ask', webfetch: worker ? 'deny' : 'ask', external_directory: external('ask'), doom_loop: 'ask' };
      const config = merge(previous, { provider: opencodeProviderConfig(views), permission,
        ...(readOnly ? { tools: none ? { '*': false, read: false, glob: false, grep: false, list: false } : { '*': false, read: true, glob: true, grep: true, list: true }, mcp: Object.fromEntries(Object.keys(object(object(previous).mcp)).map(id => [id, { enabled: false }])) } : {}) });
      // Disable known MCP servers and block remaining user tools with a wildcard.
      if (readOnly) {
        config.tools = { ...Object.fromEntries(Object.keys(object(object(previous).tools)).map(key => [key, false])), '*': false, read: !none, glob: !none, grep: !none, list: !none };
        config.permission = permission;
        config.agent = { ...object(config.agent), plan: { ...object(object(config.agent).plan), permission, tools: config.tools } };
      } else {
        config.permission = permission;
        // Let the model try another tool after a denial (e.g. bash blocked for write delegation). The default immediately sends end_turn.
        config.experimental = { ...object(config.experimental), continue_loop_on_deny: true };
      }
      if (rulesFile) {
        // Merge replaces arrays, so read user instructions first and append the app instructions file.
        const own = object(previous).instructions;
        const kept = typeof own === 'string' ? [own] : Array.isArray(own) ? own : [];
        config.instructions = kept.includes(rulesFile) ? kept : [...kept, rulesFile];
      }
      return { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
    },
    targetsOf(call) {
      const title = typeof call.title === 'string' ? call.title : '';
      const raw = object(call.rawInput); const tool = /^(write|edit)(?:\b|$)/i.exec(title)?.[1]?.toLowerCase();
      return tool && typeof raw.filePath === 'string' && raw.filePath ? { tool, paths: [raw.filePath] } : undefined;
    },
    readOnly: OPENCODE_READ_ONLY, generateNoTools: true, approvalsEnforced: true,
    isSessionMissing: error => error.code === -32603 && object(error.data).service === 'session',
    async deleteSession(bin, id, cwd) { const r = await runCommand('opencode', bin, ['session', 'delete', id], process.env, cwd); if (r.code !== 0) throw new Error('OpenCode 작업자 대화를 삭제하지 못했습니다.'); if (r.cleanupError) throw new Error(r.cleanupError); },
  },
  kiro: {
    id: 'kiro', command: 'kiro-cli', args: ['acp', '--trust-tools='], install: { unix: 'curl -fsSL https://cli.kiro.dev/install | bash', windows: "irm 'https://cli.kiro.dev/install.ps1' | iex" },
    minimumVersion: '2.27.0', loginCommand: 'kiro-cli login',
    async status(env, _home, bin, signal) {
      const r = await runCommand('kiro', bin, ['whoami'], env, undefined, signal); const out = r.stdout + r.stderr;
      // Only explicit signed-out status requires login. Throw other failures so readiness stays unknown.
      if (/not logged in|not signed in|please (?:log|sign) ?in/i.test(out)) return 'login-required';
      if (r.code === 0 && /Logged in/i.test(out)) return 'ready';
      throw new WireError(wire('wireEngine.detail.authCheckNeeded', { name: 'Kiro' }));
    },
    async listModels(bin, env, signal) {
      const r = await runCommand('kiro', bin, ['chat', '--list-models'], env, undefined, signal); if (r.code !== 0) return null;
      const ids = r.stdout.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map(line => /^\s*(?:[│|]\s*)?\*?\s*(auto|(?:claude|deepseek|minimax|glm|qwen)[a-zA-Z0-9_.-]*)\b/.exec(line)?.[1]).filter((id): id is string => !!id);
      return ids.length ? [...fallback, ...Array.from(new Set(ids)).map(id => ({ id, label: id }))] : null;
    },
    fallbackModels: fallback, defaultModel: 'default', runMode: 'kiro_default', modeMethod: 'set_mode', modelMethod: 'set_model', envFor: noEnv, targetsOf: noTargets, readOnly: true, approvalsEnforced: true,
    appRules: 'prefix',
    isSessionMissing: error => typeof error.data === 'string' && error.data.includes('Session not found'),
  },
  qwen: {
    id: 'qwen', command: 'qwen', args: ['--acp', '--allowed-mcp-server-names', 'lair_app'], npm: '@qwen-code/qwen-code', install: ENGINE_COMMANDS.qwen.install,
    minimumVersion: '0.24.0', loginCommand: 'qwen', forkExtension: 'qwen/control/session/branch',
    async status(env, home) {
      const conf = settings(home, '.qwen');
      const auth = object(object(conf.security).auth); const type = auth.selectedType;
      if (typeof type !== 'string' || !type) return hasQwenVar(home, env, conf, 'OPENAI_API_KEY') ? 'ready' : 'login-required';
      if (type === 'qwen-oauth') return 'login-required'; // Free Qwen OAuth access ended and new requests are rejected.
      if (typeof auth.apiKey === 'string' && auth.apiKey.trim()) return 'ready';
      const list = object(conf.modelProviders)[type];
      const names = [Object.hasOwn(QWEN_KEY_ENV, type) ? QWEN_KEY_ENV[type] : undefined, ...(Array.isArray(list) ? list : []).map(entry => object(entry).envKey)];
      if (names.some(name => typeof name === 'string' && !!name && hasQwenVar(home, env, conf, name))) return 'ready';
      if (type === 'vertex-ai') return 'unverified'; // ADC cannot be verified locally.
      throw new WireError(wire('wireEngine.detail.authCheckNeeded', { name: 'Qwen' }));
    },
    listModels: noModels, liveModels: true, fallbackModels: fallback, defaultModel: 'default', runMode: 'default', modeMethod: 'set_mode', modelMethod: 'set_model', envFor: (mode, _views, _env, worker) => restrictedSystemSettings('qwen', mode, worker),
    appRules: 'system',
    argsFor(mode, appRulesText, folders) {
      return ['--acp', '--allowed-mcp-server-names', 'lair_app', '--approval-mode', mode === 'run' ? 'default' : 'plan', ...(mode === 'run' ? [] : ['--safe-mode', '--mcp-config', '{"mcpServers":{}}']),
        // Include extra folders in every mode for reads. approval-mode and safe-mode restrict writes.
        ...(folders ?? []).flatMap(folder => ['--include-directories', folder]),
        ...(appRulesText ? ['--append-system-prompt', appRulesText] : [])];
    },
    targetsOf: noTargets, readOnly: QWEN_READ_ONLY, generateNoTools: true, approvalsEnforced: true,
    isSessionMissing: error => error.code === -32002 && typeof object(error.data).uri === 'string' && object(error.data).uri.startsWith('session:'),
    // In 0.24.7, sessions --help lists only list/ps/controllers. Disable workers without targeted deletion.
  },
  // For gemini, copilot and cursor, approval enforcement and read-only access remain unverified. Both flags are false, disabling workers.
  gemini: {
    id: 'gemini', command: 'gemini', args: ['--acp'], npm: '@google/gemini-cli', install: ENGINE_COMMANDS.gemini.install,
    minimumVersion: '0.62.0', loginCommand: 'gemini', status: async () => 'unverified', // No login check command exists. Report login requirements on session/new rejection (authFailure).
    listModels: noModels, fallbackModels: [{ id: 'gemini-2.5-flash-lite', label: 'gemini-2.5-flash-lite' }, { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash' }], defaultModel: 'gemini-2.5-flash',
    runMode: 'default', modeMethod: 'set_mode', modelMethod: 'set_model', envFor: noEnv, appRules: 'prefix',
    // tool_call may arrive after approval is requested. Use only the permission payload (kind, locations and diff), ignoring cached tools.
    targetsOf(call) {
      const diffs = (Array.isArray(call.content) ? call.content : []).map(object).filter(item => item.type === 'diff');
      const paths = [...(Array.isArray(call.locations) ? call.locations : []).map(item => object(item).path), ...diffs.map(item => item.path), ...[object(call.rawInput).path, object(call.rawInput).file_path]]
        .filter((path, index, list): path is string => typeof path === 'string' && !!path && list.indexOf(path) === index);
      const kind = typeof call.kind === 'string' ? call.kind : diffs.length ? 'edit' : undefined;
      return paths.length && kind && ['edit', 'delete', 'move'].includes(kind) ? { tool: kind, paths } : undefined;
    },
    readOnly: false, approvalsEnforced: false,
    isSessionMissing: error => /session.*not found|unknown session|invalid session/i.test(error.message),
  },
  copilot: {
    id: 'copilot', command: 'copilot', args: ['--acp', '--stdio'], npm: '@github/copilot', install: ENGINE_COMMANDS.copilot.install,
    minimumVersion: '1.0.78', loginCommand: 'copilot login', status: async () => 'unverified', // No login check command is known. Report login requirements on session/new rejection (authFailure).
    listModels: noModels, fallbackModels: fallback, defaultModel: 'default',
    // The ACP mode ID is unverified. acp/engine.ts leaves the mode unchanged if the advertised list omits it.
    runMode: 'https://agentclientprotocol.com/protocol/session-modes#agent', modeMethod: 'set_mode', modelMethod: 'set_model', envFor: noEnv, appRules: 'prefix',
    targetsOf: noTargets, readOnly: false, approvalsEnforced: false,
    isSessionMissing: error => /session.*not found|unknown session|invalid session/i.test(error.message),
  },
  cursor: {
    id: 'cursor', command: 'cursor-agent', args: ['acp'], install: ENGINE_COMMANDS.cursor.install,
    // Date versions have three numeric parts. compareVersions ranks 2026.08.11-<hash> below the same day's release, so append -0 to accept tagged builds.
    minimumVersion: '2026.08.11-0', loginCommand: 'cursor-agent login', authMethod: 'cursor_login',
    async status(env, _home, bin, signal) {
      const r = await runCommand('cursor', bin, ['status'], env, undefined, signal); const out = (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, '');
      // Check explicit logout first because "Not logged in" contains "logged in". Throw other failures so readiness stays unknown.
      if (/not logged in|not signed in|not authenticated|please (?:log|sign) ?in|login required/i.test(out)) return 'login-required';
      if (r.code === 0 && /Login successful|logged in|signed in|authenticated/i.test(out)) return 'ready';
      throw new WireError(wire('wireEngine.detail.authCheckNeeded', { name: 'Cursor' }));
    },
    async listModels(bin, env, signal) {
      // Output format is unverified. Parse only "id - name" lines and return null to use fallbackModels if none match.
      const r = await runCommand('cursor', bin, ['models'], env, undefined, signal); if (r.code !== 0) return null;
      const found = r.stdout.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map(line => /^\s*([A-Za-z0-9][\w.:/-]*)\s+-\s+(\S.*?)\s*$/.exec(line)).filter((m): m is RegExpExecArray => !!m);
      return found.length ? [...fallback, ...Array.from(new Map(found.map((m): [string, EngineModel] => [m[1], { id: m[1], label: m[2] }])).values())] : null;
    },
    fallbackModels: [{ id: 'auto', label: 'auto' }], defaultModel: 'auto',
    runMode: 'agent', modeMethod: 'set_mode', modelMethod: 'set_model', envFor: noEnv, appRules: 'prefix',
    targetsOf: noTargets, readOnly: false, approvalsEnforced: false,
    isSessionMissing: error => /session.*not found|unknown session|invalid session/i.test(error.message),
  },
};
