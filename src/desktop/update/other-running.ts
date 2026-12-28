// Before updating, check for other Lair instances running this installation. See windows.ts for Windows.
import { execFile } from 'node:child_process';
import { access, readFile, readdir, readlink } from 'node:fs/promises';
import { t } from '../../shared/i18n/desktop';
import { otherWindowsLairRunning } from './windows';
import { argvRunsBridgeHost, otherMacCommands } from './bridge-host';
import { requireAssets } from '../assets-native';
import { appImageMounts, appImagePath } from '../app-executable';

/** Read the Linux parent PID from /proc/<pid>/stat or return null on failure. */
async function linuxParentOf(pid: number): Promise<number | null> {
  try {
    const text = await readFile(`/proc/${pid}/stat`, 'utf8');
    const parent = Number(text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/)[1]);
    return Number.isInteger(parent) && parent >= 0 ? parent : null;
  } catch { return null; }
}

/** Check /proc/<pid>/exe for other Linux instances under this installation. Exclude this process, descendants and unreadable executables of other users or zombies. */
async function otherLinuxLairRunning(installPath: string): Promise<string | null> {
  let names: string[];
  try { names = await readdir('/proc'); } catch { return t('desktop.update.psFailed'); }
  const pids = names.filter(name => /^\d+$/.test(name) && Number(name) !== process.pid);
  const paths = await Promise.all(pids.map(name => readlink(`/proc/${name}/exe`).catch(() => '')));
  const api = requireAssets();
  const image = appImagePath() === installPath;
  // Every launch of an image has its own mount.
  const dirs = image ? [process.env.APPDIR!, ...appImageMounts(installPath, await readFile('/proc/mounts', 'utf8').catch(() => ''))] : [];
  const mounts = image ? paths.map(exe => dirs.find(dir => exe.startsWith(dir + '/'))) : null;
  const indices = mounts ? mounts.flatMap((dir, i) => dir ? [i] : []) : api.procCandidates(paths, `${installPath}/`);
  for (const i of indices) {
    const pid = Number(pids[i]);
    // Exclude Chrome's extension host from app instances. The helper stops it before replacement.
    const argv = await readFile(`/proc/${pid}/cmdline`, 'utf8').then(text => text.split('\0'), () => []);
    if (argvRunsBridgeHost(argv, mounts?.[i] ?? installPath, process.platform, api)) continue;
    // Trace parents to identify descendants. Skip exited candidates and treat unreadable ancestry as another instance.
    const first = await linuxParentOf(pid);
    const live = first === null && await access(`/proc/${pid}`).then(() => true, () => false);
    let at = first;
    for (let depth = 1; depth < 64 && at !== null && at > 1 && at !== process.pid; depth++) {
      at = await linuxParentOf(at);
    }
    const other = api.otherLinux(first !== null, live, at ?? 0, process.pid);
    if (other) return t('desktop.update.otherRunning');
  }
  return null;
}

/** Return a reason for another macOS or Linux instance of this installation, excluding this process, descendants and extension hosts. Otherwise return null. See windows.ts for Windows. */
export function otherLairRunning(installPath: string): Promise<string | null> {
  if (process.platform === 'win32') return otherWindowsLairRunning(installPath);
  if (process.platform === 'linux') return otherLinuxLairRunning(installPath);
  const api = requireAssets();
  return new Promise((resolveCheck, reject) => {
    // Use UTF-8 for both ps calls because the C locale escapes non-ASCII paths such as Korean names, preventing installation matches.
    const psEnv = { ...process.env, LC_ALL: 'en_US.UTF-8' };
    execFile('/bin/ps', ['-axo', 'pid=,ppid=,comm='], { maxBuffer: 8 * 1024 * 1024, env: psEnv }, (error, stdout) => {
      if (error) { resolveCheck(t('desktop.update.psFailed')); return; }
      const rows: Array<{ pid: number; ppid: number; comm: string }> = [];
      for (const line of stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
        if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), comm: match[3]! });
      }
      const prefix = `${installPath}/`;
      let indices: number[] | null;
      try {
        indices = api.otherProcesses(rows, process.pid, prefix);
      } catch (error) {
        reject(error);
        return;
      }
      if (!indices) { resolveCheck(t('desktop.update.psFailed')); return; }
      const others = indices.map(index => rows[index]);
      if (!others.length) { resolveCheck(null); return; }
      // Read arguments only for candidates to exclude Chrome's extension host. Exited candidates disappear from the list.
      execFile('/bin/ps', ['-ww', '-o', 'pid=,args=', '-p', others.map(row => row.pid).join(',')], { maxBuffer: 8 * 1024 * 1024, env: psEnv }, (argsError, argsOut, argsErr) => {
        // ps may exit 1 without diagnostics and list only survivors or none. Treat launch failure, signals or diagnostic output as check failures.
        if (argsError && !(argsError.code === 1 && !argsError.signal && !argsErr.trim())) { resolveCheck(t('desktop.update.psFailed')); return; }
        const lines = argsOut.split('\n').filter(line => line.trim());
        const live = lines.map(line => /^\s*(\d+)\s+(.*)$/.exec(line));
        if (live.some(match => match === null)) { resolveCheck(t('desktop.update.psFailed')); return; }
        const commOf = new Map(others.map(row => [row.pid, row.comm]));
        try {
          const other = otherMacCommands(live.map(match => match![2]!), live.map(match => commOf.get(Number(match![1])) ?? ''), installPath);
          resolveCheck(other ? t('desktop.update.otherRunning') : null);
        } catch (error) {
          reject(error);
        }
      });
    });
  });
}
