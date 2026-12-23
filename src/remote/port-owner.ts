/**
 * For each preview connection, check that every process listening on the loopback port belongs to the OS user running the host app.
 * Use lsof on macOS and Get-NetTCPConnection with Win32_Process GetOwner on Windows.
 * Throw the reason if ownership cannot be determined. Concurrent checks for the same port share one lookup.
 */
import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { systemPowerShellPath } from '../backend/windows-system';
import { wire, type WireText } from '../shared/i18n/wire';

/** User-facing refusal with an i18n wire key and arguments alongside the original message. */
export class PortOwnerError extends Error {
  constructor(message: string, readonly i18n?: WireText) { super(message); }
}

export interface PortListener { pid: number; name: string; user: string }

const LOOKUP_MS = 8000;

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: LOOKUP_MS, windowsHide: true, maxBuffer: 256 * 1024 }, (error, stdout) => {
      // With no listener, lsof exits with status 1 and no output. Treat this as an empty result and report no listener.
      if (error && !stdout && (error as { code?: unknown }).code !== 1) reject(error); else resolve(stdout ?? '');
    });
  });
}

/** lsof -Fpcu emits one field per line for process ID (p), command (c) and user ID (u). */
export function parseLsof(text: string): PortListener[] {
  const found: PortListener[] = [];
  let current: Partial<PortListener> | null = null;
  const flush = () => { if (current && current.pid !== undefined) found.push({ pid: current.pid, name: current.name ?? '', user: current.user ?? '' }); };
  for (const line of text.split('\n')) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'p') { flush(); current = { pid: Number(value) }; }
    else if (tag === 'c' && current) current.name = value;
    else if (tag === 'u' && current) current.user = value;
  }
  flush();
  return found;
}

async function lookupUnix(port: number): Promise<PortListener[]> {
  const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof';
  return parseLsof(await run(lsof, ['-nP', '+c', '0', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpcu']));
}

async function lookupWindows(port: number): Promise<PortListener[]> {
  // The caller validated the port as an integer, so it is safe to interpolate.
  const script = `$ErrorActionPreference='SilentlyContinue'; Get-NetTCPConnection -State Listen -LocalPort ${port} | ForEach-Object { `
    + '$p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $_.OwningProcess); $o = $null; if ($p) { $o = Invoke-CimMethod -InputObject $p -MethodName GetOwner }; '
    + '"{0}`t{1}`t{2}`t{3}" -f $_.OwningProcess, $p.Name, $o.Domain, $o.User }';
  const text = await run(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script]);
  const found: PortListener[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [pid, name, domain, user] = line.split('\t');
    if (!pid || !/^\d+$/.test(pid)) continue;
    found.push({ pid: Number(pid), name: (name ?? '').replace(/\.exe$/i, ''), user: user ? `${domain ?? ''}\\${user}`.toLowerCase() : '' });
  }
  return found;
}

function mine(): string | null {
  if (process.platform === 'win32') {
    const name = userInfo().username;
    const domain = process.env.USERDOMAIN;
    return name && domain ? `${domain}\\${name}`.toLowerCase() : null;
  }
  return typeof process.getuid === 'function' ? String(process.getuid()) : null;
}

const pending = new Map<number, Promise<string>>();

async function check(port: number): Promise<string> {
  const self = mine();
  if (!self) throw new PortOwnerError('연결한 컴퓨터의 Lair 앱을 돌리는 사용자를 알아내지 못해 그 포트를 듣는 프로세스를 확인할 수 없어.', wire('wireDoor.port.selfUnknown'));
  let listeners: PortListener[];
  try {
    listeners = process.platform === 'win32' ? await lookupWindows(port) : process.platform === 'darwin' || process.platform === 'linux' ? await lookupUnix(port) : [];
  } catch (error) {
    throw new PortOwnerError(`그 포트를 듣는 프로세스를 확인하지 못했어(${(error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? error}).`, wire('wireDoor.port.checkFailed', { reason: String((error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? error) }));
  }
  if (process.platform !== 'win32' && process.platform !== 'darwin' && process.platform !== 'linux') throw new PortOwnerError('이 운영체제에서는 그 포트를 듣는 프로세스를 확인할 수 없어.', wire('wireDoor.port.osUnsupported'));
  if (listeners.length === 0) throw new PortOwnerError(`연결한 컴퓨터의 포트 ${port}에서 듣는 프로그램이 없어. 개발 서버가 떠 있는지 확인해 줘.`, wire('wireDoor.port.noListener', { port }));
  for (const item of listeners) {
    if (!item.user) throw new PortOwnerError(`연결한 컴퓨터의 포트 ${port}을(를) 듣는 프로세스(${item.name || item.pid})의 소유 사용자를 알아내지 못해 거절했어.`, wire('wireDoor.port.userUnknown', { port, process: String(item.name || item.pid) }));
    if (item.user !== self) throw new PortOwnerError(`연결한 컴퓨터의 포트 ${port}은(는) 다른 사용자 계정의 프로세스(${item.name || item.pid})가 듣고 있어 거절했어.`, wire('wireDoor.port.otherUser', { port, process: String(item.name || item.pid) }));
  }
  return listeners[0]!.name || String(listeners[0]!.pid);
}

/** Return the first process name if all listeners belong to the app user. Otherwise throw PortOwnerError with the reason. */
export function checkPortOwner(port: number): Promise<string> {
  let work = pending.get(port);
  if (!work) {
    work = check(port).finally(() => { pending.delete(port); });
    pending.set(port, work);
  }
  return work;
}
