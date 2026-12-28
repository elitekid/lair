import { homedir, userInfo } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveDataDirectory } from '../host/data-lock.js';
import { describeInstall, readBuildInfo } from './buildinfo.js';
import { queryManagementSocket } from './data-life.js';
import { checkChange, serviceNative, serviceText, type ServiceBuild, type ServiceHost, type Status } from './service-native.js';

export const SERVICE_UNIT_NAME = 'lair-host.service';

function host(): ServiceHost {
  return { home: homedir(), xdg: process.env.XDG_CONFIG_HOME ?? '', user: userInfo().username };
}

function build(): ServiceBuild {
  const info = readBuildInfo();
  const install = describeInstall(info);
  return {
    root: info?.root ?? '', installDir: install?.installDir ?? '',
    current: install?.currentTarget ?? '', running: install?.runningFolder ?? '',
  };
}

export function serializeExecStart(words: string[]): string {
  return serviceText(serviceNative().ssvSerialize(words));
}

export function parseExecStart(value: string): string[] | null {
  return serviceNative().ssvParse(value);
}

export function servicePathValue(pathEnv: string | undefined = process.env.PATH): string {
  return serviceNative().ssvPathValue(pathEnv ?? '');
}

export interface UnitInput {
  /** ExecStart prefix containing the executable and optional arguments, followed by host serve --data-dir. */
  execWords: string[];
  dataDir: string;
  pathValue: string;
}

export function renderUnit(input: UnitInput): string {
  return serviceText(serviceNative().ssvRender(input.execWords, input.dataDir, input.pathValue));
}

export function unitPath(): string {
  return serviceNative().ssvUnitPath(homedir(), process.env.XDG_CONFIG_HOME ?? '');
}

export function readUnitFile(path?: string): { exists: boolean; dataDir: string | null; execStart: string[] | null } {
  const file = serviceNative().ssvReadUnit(path === undefined ? homedir() : '', process.env.XDG_CONFIG_HOME ?? '', path !== undefined, path ?? '');
  return { exists: file.present, dataDir: file.hasDir ? file.dataDir : null, execStart: file.parsed ? file.execStart : null };
}

export async function detectSystemdUser(): Promise<{ supported: true } | { supported: false; reason: string }> {
  const reason = await serviceNative().ssvDetect();
  return reason ? { supported: false, reason } : { supported: true };
}

type Linger = Status['linger'];

export interface ServiceStatus {
  unit: string;
  exists: boolean;
  dataDir: string | null;
  enabled: string;
  active: string;
  nRestarts: number | null;
  linger: Linger;
  /** Only when linger is disabled. */
  lingerWarning?: string;
}

function details(status: Status): ServiceStatus {
  const { unit, present, hasDir, dataDir, enabled, active, counted, nRestarts, linger, lingerWarning } = status;
  return {
    unit, exists: present, dataDir: hasDir ? dataDir : null, enabled, active,
    nRestarts: counted ? nRestarts : null, linger, ...(lingerWarning ? { lingerWarning } : {}),
  };
}

export async function readServiceStatus(): Promise<ServiceStatus | null> {
  const status = await serviceNative().ssvStatus(host(), false);
  return status.reason ? null : details(status);
}

export interface SetupStep { step: 'install' | 'service' | 'linger'; state: 'ok' | 'todo' | 'unknown' | 'na'; text: string; next?: string }

async function resolvedOr(path: string, fallback: string): Promise<string> {
  return path ? resolveDataDirectory(path).then(r => r.path, () => fallback) : fallback;
}

export async function describeSetupSteps(dataDir: string): Promise<SetupStep[]> {
  const info = build();
  const context = host();
  const api = serviceNative();
  const status = await api.ssvStatus(context, false);
  const pointed = status.reason ? '' : await resolvedOr(status.dataDir, '');
  return api.ssvSteps(info, status, context.user, dataDir, pointed)
    .map(({ next, ...step }) => next ? { ...step, next } : step);
}

async function realDataDir(flags: Map<string, string | true>, mustExist: boolean): Promise<string> {
  const value = flags.get('data-dir');
  if (typeof value !== 'string' || !value.trim()) throw new Error('--data-dir=<절대 경로> 를 지정하세요.');
  if (!isAbsolute(value.trim())) throw new Error('--data-dir 는 절대 경로만 사용할 수 있습니다.');
  try { return (await resolveDataDirectory(value.trim())).path; } catch (error) {
    if (mustExist) throw error;
    return resolve(value.trim());
  }
}

async function socketStatus(dataDir: string) {
  const response = await queryManagementSocket(dataDir, 'status');
  return response.ok === true && 'running' in response ? response : null;
}

async function installService(flags: Map<string, string | true>): Promise<void> {
  const api = serviceNative();
  const context = host();
  const root = process.getuid?.() === 0;
  const info = root ? { root: '', installDir: '', current: '', running: '' } : build();
  const previous = serviceText(await api.ssvPrepare(context, root, info));
  const dataDir = await realDataDir(flags, true);
  const live = await socketStatus(dataDir);
  const applied = await api.ssvApply(context, info, {
    dir: dataDir, previous, resolved: await resolvedOr(previous, previous),
    env: process.env.PATH ?? '', pid: process.pid, replace: flags.get('replace') === true,
    noStart: flags.get('no-start') === true, responding: live !== null, service: live?.service ?? '',
  });
  checkChange(applied);

  let { linger, lingerWarning } = applied;
  let confirmed: { phase: string; pid: number } | undefined;
  let error = '';
  while (applied.started) {
    const response = await socketStatus(dataDir);
    const pid = typeof response?.pid === 'number' ? response.pid : NaN;
    const poll = await api.ssvConfirm(context.user, response !== null, pid, applied.deadline);
    if (poll.retry) { await sleep(500); continue; }
    if (poll.confirmed) confirmed = { phase: String(response?.phase ?? ''), pid };
    ({ error, linger, lingerWarning } = poll);
    break;
  }
  console.log(JSON.stringify({
    ok: !error, unit: applied.unit, dataDir, replaced: applied.replaced, started: applied.started, confirmed,
    ...(error ? { error } : {}), linger, ...(lingerWarning ? { lingerWarning } : {}),
  }, null, 2));
  if (error) process.exitCode = 1;
}

async function statusService(): Promise<void> {
  const status = await serviceNative().ssvStatus(host(), true);
  const { reason, unit, present, hasDir, dataDir } = status;
  console.log(JSON.stringify(reason
    ? { ok: true, supported: false, reason, unit, exists: present, dataDir: hasDir ? dataDir : null }
    : { ok: true, supported: true, ...details(status) }, null, 2));
}

async function uninstallService(): Promise<void> {
  const result = await serviceNative().ssvUninstall(homedir(), process.env.XDG_CONFIG_HOME ?? '');
  checkChange(result);
  const { removed, unit, message } = result;
  console.log(JSON.stringify({ ok: true, removed, unit, ...(removed ? { dataFolderTouched: false } : { message }) }, null, 2));
}

/** lair host service install|status|uninstall --data-dir=<absolute> [--print] [--replace] [--no-start]. Only install and --print need the data directory. */
export async function cmdService(flags: Map<string, string | true>, subcommand: string | undefined): Promise<void> {
  if (flags.get('print') === true) {
    const dataDir = await realDataDir(flags, false);
    process.stdout.write(serviceText(serviceNative().ssvPrint(build(), process.execPath, __filename, dataDir, process.env.PATH ?? '')));
    return;
  }
  switch (subcommand) {
    case 'install': await installService(flags); return;
    case 'status': await statusService(); return;
    case 'uninstall': await uninstallService(); return;
    default: throw new Error('사용법: host service <install|status|uninstall> --data-dir=<절대> [--print] [--replace] [--no-start]');
  }
}
