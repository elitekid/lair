/**
 * For initial login, launch ssh via node-pty and enter the user-supplied password once at the prompt.
 * Open a temporary -L tunnel and install the public key after registration. Keep the password local and out of logs, state, errors and return values.
 */
import type { IPty } from 'node-pty';
import {
  buildSshCommandArgs, buildSshTunnelArgs, classifySshFailure, windowsAdminAclScript,
  type SshConnectInput, type SshFailureCode, type SshPlatform,
} from '../../remote/ssh-route';
import { parseAuthorizedKeyLines } from './ssh-authorized-keys';
import { canConnectLocal } from './tunnels';

export type FirstLoginCode = 'done' | SshFailureCode | 'cancelled' | 'invalid' | 'forbidden-remote-port' | 'unavailable';

export interface FirstLoginInput {
  sshPath: string;
  user: string;
  host: string;
  port: number;
  identityFile: string;
  knownHostsFile: string;
  localPort: number;
  /** External listening port from the link (remote end of the tunnel). */
  remotePort: number;
  tailscalePort: number | null;
  /** Host OS account password entered in the UI and used only in this function. */
  password: string;
  loadPty: () => typeof import('node-pty');
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface FirstLoginSession {
  localPort: number;
  /** Run ssh again with the same connection settings and password, execute a fixed remote command and send the line on stdin. 'done' means success. */
  installKey(publicKeyLine: string, platform: SshPlatform): Promise<FirstLoginCode>;
  /** Terminate all session PTYs and wait up to 3 seconds. Shutdown also calls this via input.signal cancellation. */
  close(): Promise<void>;
}

export type OpenFirstLoginResult = { ok: true; session: FirstLoginSession } | { ok: false; code: FirstLoginCode };

const LIMIT_MS = 30_000;
const POLL_MS = 250;
const KILL_WAIT_MS = 3000;
const MARKER = 'LAIR-READY-7f3a';
// Windows ConPTY may include cursor movement and title escapes in the same chunk immediately after the password prompt.
const PROMPT = /password:\s*(?=$|\x1b)|Password for/i;

/** POSIX host prints a login marker before the client sends the line, then appends it to authorized_keys. */
const POSIX_REMOTE = `printf '${MARKER}\\n'; umask 077; mkdir -p ~/.ssh && IFS= read -r line && printf '\\n%s\\n' "$line" >> ~/.ssh/authorized_keys`;

/** Fixed Windows host PowerShell checks Match Group administrators and group membership remotely, appends to the selected file and sets ACLs by SID. */
const WINDOWS_REMOTE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `[Console]::Out.WriteLine('${MARKER}')`,
  '$u = New-Object System.Text.UTF8Encoding($false)',
  'try { [Console]::InputEncoding = $u } catch { }',
  '$l = ([Console]::In.ReadLine()).Trim()',
  'if (-not $l) { exit 2 }',
  "$cfg = Join-Path $env:ProgramData 'ssh\\sshd_config'",
  '$m = (Test-Path -LiteralPath $cfg) -and (@(Get-Content -LiteralPath $cfg | Where-Object { $_ -match \'^\\s*Match\\s+Group\\s+administrators\' }).Count -gt 0)',
  "$a = $m -and ((& whoami.exe /groups) -match 'S-1-5-32-544')",
  "if ($a) { $p = Join-Path $env:ProgramData 'ssh\\administrators_authorized_keys' } else { $d = Join-Path $env:USERPROFILE '.ssh'; New-Item -ItemType Directory -Force -Path $d | Out-Null; $p = Join-Path $d 'authorized_keys' }",
  // Append only the new UTF-8 line without a BOM to preserve concurrent changes by other devices or the host app.
  '$nl = [string][char]10',
  '$lead = \'\'',
  'if (Test-Path -LiteralPath $p) { $b = [System.IO.File]::ReadAllBytes($p); if ($b.Length -gt 0 -and $b[$b.Length - 1] -ne 10) { $lead = $nl } }',
  '[System.IO.File]::AppendAllText($p, $lead + $l + $nl, $u)',
  // For the administrator file, restrict and verify the ACL using only SYSTEM and Administrators SIDs. Throw on failure for a nonzero exit.
  'if ($a) {',
  ...windowsAdminAclScript('$p').map(line => `  ${line}`),
  '}',
].join('\n');

function windowsRemoteCommand(): string {
  const encoded = Buffer.from(WINDOWS_REMOTE_SCRIPT, 'utf16le').toString('base64');
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

interface PtyHandle {
  exit: Promise<number>;
  write(data: string): void;
  kill(): void;
  exited(): boolean;
  authFailed(): boolean;
  markerSeen(): boolean;
  failure(): SshFailureCode;
}

/** Launch ssh in a PTY. Enter the password once and fail with auth on a second prompt. Keep only the last 2 KB with the password redacted. */
function startPty(params: { loadPty: FirstLoginInput['loadPty']; sshPath: string; args: string[]; password: string; onMarker?: () => void }): PtyHandle | null {
  let pty: IPty;
  try {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === 'string' && key !== 'SSH_ASKPASS' && key !== 'SSH_ASKPASS_REQUIRE') env[key] = value;
    }
    pty = params.loadPty().spawn(params.sshPath, params.args, { name: 'xterm', cols: 160, rows: 30, env });
  } catch {
    return null;
  }
  const password = params.password;
  let tail = '';
  let prompt = '';
  let passwordSent = false;
  let authFailed = false;
  let markerSeen = false;
  let exited = false;
  const data = pty.onData(chunk => {
    const text = password ? chunk.split(password).join('') : chunk;
    tail = (tail + text).slice(-2048).replace(/^[\uDC00-\uDFFF]/, '');
    prompt = (prompt + text).slice(-256);
    if (!markerSeen && tail.includes(MARKER)) {
      markerSeen = true;
      params.onMarker?.();
    }
    if (!markerSeen && PROMPT.test(prompt)) {
      prompt = '';
      if (!passwordSent) {
        passwordSent = true;
        pty.write(`${password}\r`);
      } else {
        authFailed = true;
        try { pty.kill(); } catch { /* Already exited. */ }
      }
    }
  });
  const exit = new Promise<number>(resolve => {
    const done = pty.onExit(event => {
      exited = true;
      data.dispose();
      done.dispose();
      resolve(event.exitCode);
    });
  });
  return {
    exit,
    write: text => { if (!exited) pty.write(text); },
    kill: () => { if (!exited) { try { pty.kill(); } catch { /* Already exited. */ } } },
    exited: () => exited,
    authFailed: () => authFailed,
    markerSeen: () => markerSeen,
    failure: () => (authFailed ? 'auth' : classifySshFailure(tail)),
  };
}

/** Terminate PTYs and wait up to KILL_WAIT_MS for all to exit. Always clear the timer. */
async function killAndWait(handles: PtyHandle[]): Promise<void> {
  for (const handle of handles) handle.kill();
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, KILL_WAIT_MS); });
  try { await Promise.race([Promise.all(handles.map(handle => handle.exit)).then(() => undefined), limit]); } finally { if (timer) clearTimeout(timer); }
}

/** Wait for ms or wake, whichever comes first. Always clear the timer. */
function pause(ms: number, wake: Promise<unknown>): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    void wake.then(() => { clearTimeout(timer); resolve(); });
  });
}

/**
 * Open ssh -N -L with password authentication and wait up to 30 seconds for the local listener. Kill the PTY and return a code on cancellation or timeout.
 * Require the host key in known_hosts beforehand (StrictHostKeyChecking=yes).
 */
export async function openFirstLoginSession(input: FirstLoginInput): Promise<OpenFirstLoginResult> {
  const connect: SshConnectInput = {
    user: input.user, host: input.host, port: input.port, identityFile: input.identityFile, knownHostsFile: input.knownHostsFile,
    batchMode: false, passwordAuth: true,
  };
  const built = buildSshTunnelArgs({ ...connect, localPort: input.localPort, remotePort: input.remotePort, tailscalePort: input.tailscalePort });
  if (!built.ok) return { ok: false, code: built.code === 'invalid-input' ? 'invalid' : built.code };
  if (typeof input.password !== 'string' || input.password.length === 0 || /[\r\n\0]/.test(input.password)) return { ok: false, code: 'invalid' };
  const password = input.password;
  const limit = input.timeoutMs ?? LIMIT_MS;

  const tunnel = startPty({ loadPty: input.loadPty, sshPath: input.sshPath, args: built.args, password });
  if (!tunnel) return { ok: false, code: 'unavailable' };

  let aborted = input.signal?.aborted ?? false;
  let wakeAbort: () => void = () => undefined;
  const abortPromise = new Promise<void>(resolve => { wakeAbort = resolve; });
  const onAbort = (): void => { aborted = true; wakeAbort(); };
  input.signal?.addEventListener('abort', onAbort, { once: true });
  const wake = Promise.race([tunnel.exit, abortPromise]);
  const deadline = Date.now() + limit;
  let opened = false;
  let failure: FirstLoginCode = 'timeout';
  try {
    for (;;) {
      if (aborted) { failure = 'cancelled'; break; }
      if (tunnel.exited()) { failure = tunnel.failure(); break; }
      if (await canConnectLocal(input.localPort, POLL_MS)) { opened = true; break; }
      if (Date.now() >= deadline) { failure = 'timeout'; break; }
      await pause(POLL_MS, wake);
    }
  } finally {
    input.signal?.removeEventListener('abort', onAbort);
  }
  if (!opened) {
    await killAndWait([tunnel]);
    return { ok: false, code: failure };
  }

  const running = new Set<PtyHandle>([tunnel]);
  let closed = false;
  const session: FirstLoginSession = {
    localPort: input.localPort,
    async close() {
      closed = true;
      const handles = [...running];
      running.clear();
      await killAndWait(handles);
    },
    async installKey(publicKeyLine, platform) {
      if (closed) return 'cancelled';
      if (typeof publicKeyLine !== 'string' || /[\r\n]/.test(publicKeyLine) || parseAuthorizedKeyLines(publicKeyLine).length !== 1) return 'invalid';
      const command = buildSshCommandArgs(connect, platform === 'win32' ? windowsRemoteCommand() : POSIX_REMOTE);
      if (!command.ok) return command.code === 'invalid-input' ? 'invalid' : command.code;
      // Send the line only after the login marker signals that the remote command can read stdin. Password input would discard earlier writes.
      // Windows consoles do not treat ^D as EOF. The server reads one line and handles separation from existing contents.
      let handle: PtyHandle | null = null;
      let early = false;
      const send = (): void => { if (handle) handle.write(publicKeyLine + (process.platform === 'win32' ? '\r' : '\n')); else early = true; };
      handle = startPty({ loadPty: input.loadPty, sshPath: input.sshPath, args: command.args, password, onMarker: send });
      if (!handle) return 'unavailable';
      if (early) send();
      running.add(handle);
      const started = handle;
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), limit); });
      try {
        const outcome = await Promise.race([started.exit, timedOut]);
        if (outcome === 'timeout') { started.kill(); return closed ? 'cancelled' : 'timeout'; }
        if (closed) return 'cancelled';
        if (started.authFailed()) return 'auth';
        if (outcome === 0 && started.markerSeen()) return 'done';
        const code = started.failure();
        return code === 'auth' || code === 'hostkey' || code === 'refused' || code === 'timeout' || code === 'forward' ? code : 'other';
      } finally {
        if (timer) clearTimeout(timer);
        running.delete(started);
        started.kill();
      }
    },
  };
  // Remove sessions from the list even when they disconnect on their own.
  void tunnel.exit.then(() => running.delete(tunnel));
  return { ok: true, session };
}
