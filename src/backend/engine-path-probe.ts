// Validate a manually specified engine executable before saving.
// Run only the candidate with --version without changing global selection, engine status or child tracking.
// Check file type and access (missing, directory, link, executable permission and Windows .exe), version output, engine marker and minimum version in order.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { type EngineId, type EnginePathReason } from '../shared/contracts';
import { isAcpEngine } from '../logic/engines';
import { wire, type WireText } from '../shared/i18n/wire';
import { AGENTS } from './acp/agents';
import { MINIMUM_VERSION as AGY_MINIMUM } from './agy-engine';
import { agyCommonEnvironment } from './agy-home';
import { MINIMUM_VERSION as CLAUDE_MINIMUM } from './claude-engine';
import { MINIMUM_VERSION as CODEX_MINIMUM } from './codex-engine';
import { MINIMUM_VERSION as GROK_MINIMUM } from './grok-engine';
import { realPathWithoutTraversal } from './codex-install';
import { engineShellPrefix, interpreterMissing } from './engine-choice';
import { compareVersions } from './engine-latest';
import { readLoginShell, resolveChosenBinary } from './engine-locate';
import { enginePathKey, withEngineFolders } from './engine-path';
import { usableEnginePath } from './engine-paths';

const VERSION_TIMEOUT = 15_000;
const OUTPUT_LIMIT = 64 * 1024;

/** Minimum non-ACP versions taken directly from each engine's MINIMUM_VERSION. */
const MINIMUM_VERSIONS: Partial<Record<EngineId, readonly number[]>> = {
  codex: CODEX_MINIMUM,
  claude: CLAUDE_MINIMUM,
  grok: GROK_MINIMUM,
  agy: AGY_MINIMUM,
};

/** Require a name marker only when version output includes one. agy, opencode and qwen report only numbers, so check just the version. */
const NAME_MARK: Partial<Record<EngineId, RegExp>> = {
  codex: /codex/i,
  claude: /Claude Code/i,
  grok: /grok/i,
  kiro: /kiro/i,
};

/**
 * Paths inside version directories (versions/<version>, Cellar/<version> or releases/<version>) may break after updates. Inspect the selected path itself
 * so a stable symlink location triggers no warning when its target version changes.
 */
const VERSION_FOLDER = [/[\\/]versions[\\/]v?\d/i, /[\\/]Cellar[\\/][^\\/]+[\\/]v?\d/, /[\\/]releases[\\/]v?\d/i];

type ProbeReason = Exclude<EnginePathReason, 'installing' | 'env-locked' | 'not-absolute' | 'write-failed'>;

export type EngineProbe =
  | { ok: true; binary: string; version: string; warning?: 'version-folder' }
  | { ok: false; reason: ProbeReason; version?: string; minimum?: string };

function fail(reason: ProbeReason, extra: { version?: string; minimum?: string } = {}): EngineProbe {
  return { ok: false, reason, ...extra };
}

class ProbeSpawnError extends Error {
  readonly code: string | undefined;
  constructor(code: string | undefined, message: string) {
    super(message);
    this.code = code;
  }
}

function abortError(): Error { return Object.assign(new Error('엔진 경로 검사를 멈췄어.'), { name: 'AbortError' }); }

/** For probes remove markers of another session that launched this app and add the engine directory to PATH. This environment is separate from discovery logging. */
function probeEnv(engine: EngineId, binary: string, home: string | undefined, extraFolders: string[]): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^LAIR_(SESSION_ID|PARENT_SESSION_ID|DELEG_.*)$/.test(key) || /^CODEX_(THREAD_ID|SESSION_ID)$/.test(key)
      || key === 'CLAUDECODE' || key === 'CLAUDE_CODE_ENTRYPOINT') delete env[key];
  }
  if (home) {
    // Run engines that write home state (agy and grok) in temporary homes to protect user and app account directories.
    env.HOME = home;
    if (process.platform === 'win32') env.USERPROFILE = home;
    delete env.GROK_HOME;
  }
  if (engine === 'agy') agyCommonEnvironment(env);
  return withEngineFolders(env, [dirname(binary)], [...extraFolders, ...engineShellPrefix(engine)]);
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try { process.kill(-pid, signal); } catch { /* No process group */ }
}

function runVersion(engine: EngineId, binary: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<{ code: number | null; text: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) { rejectPromise(abortError()); return; }
    let file = binary;
    let args = ['--version'];
    // On Windows run ACP npm .js launchers via node as in engine-children.ts spawnEngine, including global tracking.
    if (process.platform === 'win32' && isAcpEngine(engine) && /\.[cm]?js$/i.test(binary)) {
      const pathKey = enginePathKey(env);
      const folders = [dirname(binary), ...(env[pathKey] ?? '').split(delimiter), dirname(dirname(dirname(dirname(binary))))];
      const node = folders.filter(Boolean).map(folder => join(folder, 'node.exe')).find(existsSync);
      if (!node) { rejectPromise(new ProbeSpawnError('ENOENT', 'node 를 찾지 못했어.')); return; }
      args = [binary, '--version'];
      file = node;
    }
    let settled = false;
    let text = '';
    const child = spawn(file, args, {
      cwd: tmpdir(), env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });
    const kill = () => {
      if (process.platform === 'win32') { try { child.kill(); } catch { /* Already exited */ } return; }
      signalGroup(child.pid, 'SIGTERM');
      setTimeout(() => signalGroup(child.pid, 'SIGKILL'), 500).unref();
    };
    const done = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      finish();
    };
    const onAbort = () => { kill(); done(() => rejectPromise(abortError())); };
    const timer = setTimeout(() => { kill(); done(() => rejectPromise(new ProbeSpawnError('ETIMEDOUT', '버전 확인 시간이 지났어.'))); }, VERSION_TIMEOUT);
    signal?.addEventListener('abort', onAbort, { once: true });
    const collect = (chunk: Buffer) => { if (text.length < OUTPUT_LIMIT) text += chunk.toString('utf8'); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', error => done(() => rejectPromise(new ProbeSpawnError((error as NodeJS.ErrnoException).code, error.message))));
    child.on('close', code => done(() => resolvePromise({ code, text: text.slice(0, OUTPUT_LIMIT) })));
  });
}

/**
 * Probe one path and return the resolved executable and version on success without saving.
 * Read minimum versions from the agent table for ACP (opencode, kiro, qwen) and exported MINIMUM_VERSION for Codex, Claude, Grok and agy.
 */
export async function probeEngineBinary(engine: EngineId, chosen: string, signal?: AbortSignal): Promise<EngineProbe> {
  if (!usableEnginePath(chosen)) return fail('missing');
  const real = realPathWithoutTraversal(chosen);
  if (!real) {
    let link = false;
    try { link = lstatSync(chosen).isSymbolicLink(); } catch { /* Missing path */ }
    return fail(link ? 'broken-link' : 'missing');
  }
  let info;
  try { info = statSync(real); } catch { return fail('missing'); }
  if (info.isDirectory()) return fail('directory');
  if (!info.isFile()) return fail('missing');
  const picked = resolveChosenBinary(engine, chosen);
  if (!picked.binary) {
    if (picked.result === 'broken-link') return fail('broken-link');
    if (picked.result === 'no-exec') return fail('not-executable');
    if (picked.result === 'not-exe' || picked.result === 'shim') return fail('windows-exe');
    return fail('missing');
  }
  const binary = picked.binary;

  // Remove temporary homes for agy and grok after probing.
  let home: string | undefined;
  if (engine === 'agy' || engine === 'grok') {
    try { home = mkdtempSync(join(tmpdir(), 'lair-engine-probe-')); } catch { home = undefined; }
  }
  try {
    const attempt = async (extra: string[]): Promise<{ code: number | null; text: string }> => runVersion(engine, binary, probeEnv(engine, binary, home, extra), signal);
    let output: { code: number | null; text: string };
    try {
      output = await attempt([]);
      // If the npm launcher cannot find node, retry once with the login shell PATH without setting global fallback state.
      if (output.code !== 0 && interpreterMissing(output.text) && (process.platform === 'darwin' || process.platform === 'linux')) {
        const shell = await readLoginShell();
        if ('folders' in shell && shell.folders.length) output = await attempt(shell.folders);
      }
    } catch (error) {
      if (signal?.aborted || (error as Error).name === 'AbortError') throw error;
      const code = error instanceof ProbeSpawnError ? error.code : undefined;
      // ENOENT for an existing file means the shebang interpreter (node) is missing.
      if (code === 'ENOENT' && (process.platform === 'darwin' || process.platform === 'linux')) {
        try {
          const shell = await readLoginShell();
          if ('folders' in shell && shell.folders.length) output = await attempt(shell.folders);
          else return fail('wrong-program');
        } catch (again) {
          if (signal?.aborted || (again as Error).name === 'AbortError') throw again;
          return fail('wrong-program');
        }
      } else {
        return fail(code === 'EACCES' || code === 'EPERM' || code === 'ENOEXEC' ? 'not-executable' : 'wrong-program');
      }
    }
    const version = /\b\d+\.\d+\.\d+(?:-[\w.-]+)?/.exec(output.text)?.[0];
    if (output.code !== 0 || !version) return fail('wrong-program');
    const mark = NAME_MARK[engine];
    if (mark && !mark.test(output.text)) return fail('wrong-program');
    const minimum = isAcpEngine(engine) ? AGENTS[engine].minimumVersion : MINIMUM_VERSIONS[engine]?.join('.');
    if (minimum && (compareVersions(version, minimum) ?? -1) < 0) return fail('too-old', { version, minimum });
    const warn = VERSION_FOLDER.some(pattern => pattern.test(chosen));
    return { ok: true, binary, version, ...(warn ? { warning: 'version-folder' as const } : {}) };
  } finally {
    if (home) { try { rmSync(home, { recursive: true, force: true }); } catch { /* Ignore temporary directory cleanup failures */ } }
  }
}

/** Rejections and warnings include one Korean line plus a wireEngine.path.* localization key and arguments from src/shared/i18n/wire-engine.ts. */
export function enginePathText(reason: EnginePathReason | 'version-folder', vars: { name: string; path?: string; version?: string; minimum?: string; env?: string; cause?: string }): { text: string; textI18n: WireText } {
  const { name } = vars;
  const cause = vars.cause ?? '';
  const path = vars.path ?? '';
  const version = vars.version ?? '';
  const minimum = vars.minimum ?? '';
  const env = vars.env ?? '';
  // Include only arguments used by placeholders. A mismatch causes the receiver to display the original wire message.
  switch (reason) {
    case 'missing': return { text: `이 경로에 파일이 없어(${path}). 경로를 확인한 뒤 다시 시도해 줘.`, textI18n: wire('wireEngine.path.reason.missing', { path }) };
    case 'directory': return { text: `이 경로는 폴더이거나 앱 묶음(.app)이야(${path}). 실행 파일 자체를 골라 줘.`, textI18n: wire('wireEngine.path.reason.directory', { path }) };
    case 'broken-link': return { text: `이 경로는 끊어진 링크야(${path}). 링크가 가리키는 파일이 있는지 확인해 줘.`, textI18n: wire('wireEngine.path.reason.brokenLink', { path }) };
    case 'not-executable': return { text: `이 파일에는 실행 권한이 없어(${path}). 실행할 수 있는 파일을 골라 줘.`, textI18n: wire('wireEngine.path.reason.notExecutable', { path }) };
    case 'windows-exe': return { text: `Windows 에서는 .exe 파일이 필요해(${path}). 명령 셈 옆의 npm 패키지에서 실제 실행 파일을 찾지 못했어.`, textI18n: wire('wireEngine.path.reason.windowsExe', { path }) };
    case 'wrong-program': return { text: `이 파일은 ${name}이 아니거나 버전 출력을 읽지 못했어(${path}).`, textI18n: wire('wireEngine.path.reason.wrongProgram', { name, path }) };
    case 'too-old': return { text: `이 ${name} 버전(${version})이 최소 버전(${minimum})보다 낮아. 업데이트한 파일을 골라 줘.`, textI18n: wire('wireEngine.path.reason.tooOld', { name, version, minimum }) };
    case 'installing': return { text: `${name}을 설치하거나 업데이트하는 중이라 지금은 실행 파일을 바꿀 수 없어. 끝난 뒤 다시 시도해 줘.`, textI18n: wire('wireEngine.path.reason.installing', { name }) };
    case 'env-locked': return { text: `환경 변수 ${env}로 지정돼 있어 여기서 바꿀 수 없어.`, textI18n: wire('wireEngine.path.reason.envLocked', { env }) };
    case 'not-absolute': return { text: `전체 경로를 넣어 줘(${path}). 예: /usr/local/bin/claude 또는 D:\\tools\\claude.exe`, textI18n: wire('wireEngine.path.reason.notAbsolute', { path }) };
    case 'write-failed': return { text: `설정 파일을 쓰지 못해 저장하지 않았어. ${cause}`, textI18n: wire('wireEngine.path.reason.writeFailed', { cause }) };
    case 'version-folder': return { text: '이 경로는 버전 폴더 안이라 업데이트 뒤에 끊길 수 있어. 가능하면 업데이트해도 바뀌지 않는 경로(예: 링크)를 골라 줘.', textI18n: wire('wireEngine.path.warning.versionFolder') };
  }
}
