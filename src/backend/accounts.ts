// Derive each additional account's directory from its engine and ID without storing the path.
import { processes } from './process-native';
import { writeIoError } from './checkpoint-native';
import { homeCalls } from './engine-homes';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type EngineAccount, type EngineId, type EngineLoginSetting } from '../shared/contracts';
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

async function checkedHome(dir: string, engine: EngineId, home: string, create: boolean): Promise<boolean> {
  const base = join(dir, 'engine-homes');
  const { code, call, os, name, path } = await processes().accountHomeCheck(dir, base, join(base, engine), home, create);
  switch (code) {
    case 0: return true;
    case 1: throw writeIoError({ os, errorName: name }, homeCalls[call], path);
    case 2: throw new WireError(wire('wireEngine.account.folder.engineNotFolder'), '엔진 계정 폴더 자리가 폴더가 아니야. 앱 데이터 폴더를 확인해 줘.');
    case 3: throw new WireError(wire('wireEngine.account.folder.notFolder'), '계정 폴더 자리가 폴더가 아니야. 앱 데이터 폴더를 확인해 줘.');
    case 4: return false;
    case 5: throw new WireError(wire('wireEngine.account.folder.removeNotFolder'), '계정 폴더 자리가 폴더가 아니라 지우지 않았어.');
    case 6: throw new WireError(wire('wireEngine.account.folder.dataDirMissing'), '앱 데이터 폴더를 찾지 못해 지우지 않았어.');
    case 7: throw new WireError(wire('wireEngine.account.folder.dataDirNotFolder'), '앱 데이터 폴더 자리가 폴더가 아니라 지우지 않았어.');
    case 8: throw new WireError(wire('wireEngine.account.folder.removeEngineNotFolder'), '엔진 계정 폴더 자리가 폴더가 아니라 지우지 않았어.');
    case 9: throw new WireError(wire('wireEngine.account.folder.engineOutside'), '엔진 계정 폴더가 앱 데이터 폴더 밖에 있어 지우지 않았어.');
    case 10: throw new WireError(wire('wireEngine.account.folder.outside'), '계정 폴더가 앱 데이터 폴더 밖에 있어 지우지 않았어.');
    default: throw new Error('Invalid account folder result');
  }
}

/** Create the account directory (0700). Reject symlinks and non-directories. */
export async function ensureAccountHome(dataDir: string, engine: EngineId, id: string): Promise<string> {
  const home = accountHome(dataDir, engine, id);
  await checkedHome(dataDir, engine, home, true);
  return home;
}

/** Ignore missing folders and reject links before the callback. */
export async function removeAccountHome(dataDir: string, engine: EngineId, id: string, beforeRemove?: () => void): Promise<void> {
  const home = accountHome(dataDir, engine, id);
  if (!await checkedHome(dataDir, engine, home, false)) return;
  beforeRemove?.();
  await rm(home, { recursive: true, force: true });
}
