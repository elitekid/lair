// Derive each additional account's directory from its engine and ID without storing the path.
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { ENGINE_IDS, type EngineAccount, type EngineId, type EngineLoginSetting } from '../shared/contracts';
import { wire, WireError, type WireText } from '../shared/i18n/wire';

/** Maximum additional accounts per engine. */
export const MAX_ACCOUNTS = 8;
const ID = /^acc_[a-f\d]{16}$/;

export function newAccountId(): string { return `acc_${randomBytes(8).toString('hex')}`; }
export function validAccountId(value: unknown): value is string { return typeof value === 'string' && ID.test(value); }

/** Trim the name. Return null unless it has 1–40 characters and no line breaks or control characters. */
export function accountName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || [...name].length > 40 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) return null;
  return name;
}

/** Skip malformed engine login settings and normalize aliases like account names. Keep name conflicts on read. */
export function readEngineLogins(value: unknown): Partial<Record<EngineId, EngineLoginSetting>> {
  const out: Partial<Record<EngineId, EngineLoginSetting>> = {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out;
  for (const engine of ENGINE_IDS) {
    const item = (value as Record<string, unknown>)[engine];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const name = accountName((item as Record<string, unknown>).name);
    const removed = (item as Record<string, unknown>).removed === true;
    const creditUse = (item as Record<string, unknown>).creditUse === true;
    if (name || removed || creditUse) out[engine] = { ...(name ? { name } : {}), ...(removed ? { removed: true as const } : {}), ...(creditUse ? { creditUse: true as const } : {}) };
  }
  return out;
}

/**
 * Trim account names and engine login aliases to 1–40 characters with no control characters.
 * Enforce case-insensitive uniqueness per engine on write, including aliases of removed logins.
 * except identifies the entry being renamed.
 */
export function checkAccountName(engine: EngineId, raw: unknown, accounts: readonly EngineAccount[], engineLogins: Partial<Record<EngineId, EngineLoginSetting>> | undefined,
  except: { accountId?: string; engineLogin?: true } = {}): { name: string } | { error: string; errorI18n: WireText } {
  const name = accountName(raw);
  if (!name) return { error: '계정 이름은 앞뒤 공백을 빼고 1~40자여야 하고 줄바꿈·제어 문자는 쓸 수 없습니다.', errorI18n: wire('wireEngine.account.nameShape') };
  const key = name.toLowerCase();
  if (accounts.some(account => account.engine === engine && account.id !== except.accountId && account.name.toLowerCase() === key)
    || (!except.engineLogin && engineLogins?.[engine]?.name?.toLowerCase() === key)) return { error: '같은 엔진에 같은 이름의 계정이 있습니다.', errorI18n: wire('wireEngine.account.nameDuplicate') };
  return { name };
}

/** Build an additional account path only for a valid ID. */
export function accountHome(dataDir: string, engine: EngineId, id: string): string {
  if (!validAccountId(id)) throw new WireError(wire('wireEngine.account.invalidId'), '계정 번호 모양이 틀려.');
  return join(dataDir, 'engine-homes', engine, id);
}

/** Create the account directory (0700). Reject symlinks and non-directories. */
export async function ensureAccountHome(dataDir: string, engine: EngineId, id: string): Promise<string> {
  const home = accountHome(dataDir, engine, id);
  for (const folder of [join(dataDir, 'engine-homes'), join(dataDir, 'engine-homes', engine)]) {
    await mkdir(folder, { recursive: true });
    const info = await lstat(folder);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new WireError(wire('wireEngine.account.folder.engineNotFolder'), '엔진 계정 폴더 자리가 폴더가 아니야. 앱 데이터 폴더를 확인해 줘.');
  }
  await mkdir(home, { recursive: true, mode: 0o700 });
  const info = await lstat(home);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new WireError(wire('wireEngine.account.folder.notFolder'), '계정 폴더 자리가 폴더가 아니야. 앱 데이터 폴더를 확인해 줘.');
  if (process.platform !== 'win32') await chmod(home, 0o700);
  return home;
}

function underRoot(root: string, path: string): boolean {
  const prefix = root.endsWith(sep) ? root : root + sep;
  return path === root || path.startsWith(prefix);
}

/** Remove just this account directory, unlinking symlinks without following them. Ignore missing directories. */
export async function removeAccountHome(dataDir: string, engine: EngineId, id: string, beforeRemove?: () => void): Promise<void> {
  const home = accountHome(dataDir, engine, id);
  let info;
  try { info = await lstat(home); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new WireError(wire('wireEngine.account.folder.removeNotFolder'), '계정 폴더 자리가 폴더가 아니라 지우지 않았어.');
  let dataDirInfo;
  try { dataDirInfo = await lstat(dataDir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new WireError(wire('wireEngine.account.folder.dataDirMissing'), '앱 데이터 폴더를 찾지 못해 지우지 않았어.');
    throw error;
  }
  if (dataDirInfo.isSymbolicLink() || !dataDirInfo.isDirectory()) throw new WireError(wire('wireEngine.account.folder.dataDirNotFolder'), '앱 데이터 폴더 자리가 폴더가 아니라 지우지 않았어.');
  const dataRoot = await realpath(dataDir);
  for (const parent of [join(dataDir, 'engine-homes'), join(dataDir, 'engine-homes', engine)]) {
    try {
      const parentInfo = await lstat(parent);
      if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) throw new WireError(wire('wireEngine.account.folder.removeEngineNotFolder'), '엔진 계정 폴더 자리가 폴더가 아니라 지우지 않았어.');
      if (!underRoot(dataRoot, await realpath(parent))) throw new WireError(wire('wireEngine.account.folder.engineOutside'), '엔진 계정 폴더가 앱 데이터 폴더 밖에 있어 지우지 않았어.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  const resolvedHome = await realpath(home);
  if (!underRoot(dataRoot, resolvedHome)) throw new WireError(wire('wireEngine.account.folder.outside'), '계정 폴더가 앱 데이터 폴더 밖에 있어 지우지 않았어.');
  beforeRemove?.();
  await rm(home, { recursive: true, force: true });
}
