import { wire, WireError } from '../shared/i18n/wire';
import { writeIoError } from './checkpoint-native';
import { processes } from './process-native';
import type { HomeKind, HomeResult } from './process-native-homes';

/** System call names by the ES_ numbers in setup.pruv. */
export const homeCalls = ['', 'open', 'write', 'rename', 'lstat', 'read', 'mkdir', 'chmod', 'unlink', 'scandir', 'realpath'];

export function homeError(kind: HomeKind, { code, path, call, name, os, dest }: HomeResult): NodeJS.ErrnoException {
  if (kind === 'grok' && code === 2) return new WireError(wire('wireEngine.grok.home.notFolder', { path }), `앱 Grok 폴더 자리에 폴더가 아닌 것이 있어: ${path}`);
  if (kind === 'grok' && code === 3) return new WireError(wire('wireEngine.grok.home.notOwner', { path }), `앱 Grok 폴더의 주인이 이 사용자가 아니야: ${path}`);
  if (kind === 'grok' && code === 4) return new WireError(wire('wireEngine.grok.home.notFile', { path }), `앱이 관리하는 Grok 파일 자리에 다른 것이 있어: ${path}`);
  if (kind === 'agy' && code === 2) return new WireError(wire('wireEngine.agy.folder.notFolder', { path }), `앱 agy 폴더 자리에 폴더가 아닌 것이 있습니다: ${path}`);
  if (kind === 'agy' && code === 3) return new WireError(wire('wireEngine.agy.folder.notOwner', { path }), `앱 agy 폴더의 주인이 이 사용자가 아닙니다: ${path}`);
  if (kind === 'agy' && code === 4) return new WireError(wire('wireEngine.agy.folder.managedFileOther', { path }), `앱이 관리하는 agy 파일 자리에 다른 것이 있습니다: ${path}`);
  if (kind === 'codex' && code === 2) return new WireError(wire('wireEngine.account.folder.codexNotFolder', { path }), `Codex 계정 폴더 자리에 폴더가 아닌 것이 있어: ${path}`);
  if (kind === 'codex' && code === 3) return new WireError(wire('wireEngine.account.folder.codexWrongOwner', { path }), `Codex 계정 폴더의 주인이 이 사용자가 아니야: ${path}`);
  if (kind === 'agy' && code === 5) return new WireError(wire('wireEngine.agy.mcpConfigUnreadable', { path }), `agy MCP 설정 파일을 읽지 못해 고치지 않았습니다: ${path}`);
  const error = writeIoError({ os, errorName: name }, homeCalls[call], path);
  if (dest) {
    Object.assign(error, { dest });
    error.message += ` -> '${dest}'`;
  }
  return error;
}

// Parent failures precede account validation errors.
export async function prepareFolders(kind: HomeKind, base: string, accountPath: () => string,
  grok?: { mode: string; session: string; toml: string; skills: string; terminal: string }) {
  let home: string;
  try { home = accountPath(); }
  catch (error) {
    const parent = await processes().prepareHome(kind, base, '', '', '', '', '', '');
    if (parent.code) throw homeError(kind, parent);
    throw error;
  }
  const result = await processes().prepareHome(kind, base, home, grok?.mode ?? '', grok?.session ?? '',
    grok?.toml ?? '', grok?.skills ?? '', grok?.terminal ?? '');
  if (result.code > 10) return { home, vendor: homeError(kind, { ...result, code: result.code - 10 }) };
  if (result.code) throw homeError(kind, result);
  return { home };
}
