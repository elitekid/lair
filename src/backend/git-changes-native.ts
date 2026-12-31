// The changes view and Git actions run in native/checkpoints/git_changes.pruv. This file converts values only.
import { checkpoints } from './checkpoint-native.js';
import { toolCall, withStop, type Stop, type ToolCall } from './github-native.js';

export interface GitAsk {
  op: string; top: string; folderRel: string; branch: string; head: boolean; headOid: string;
  path: string; oldPath: string; group: string; light: boolean; linux: boolean; matched: boolean;
  text: string; version: string; hasVersion: boolean;
  paths: string[]; versionKeys: string[]; versionValues: string[]; locale: string;
  remote: string; target: string; oid: string; urls: string[]; expectHead: string; expectUpstream: string;
}

/** json is the whole reply. original and current hold the two sides of a viewable diff. */
export interface GitReply { json: string; original: string; current: string }

interface ChangesNative {
  gcRun(flag: Stop, call: ToolCall, ask: GitAsk): Promise<GitReply>;
  gcPushKind(stderr: string, late: boolean): number;
}

const native = (): ChangesNative => checkpoints() as unknown as ChangesNative;

/** The sort language of JS localeCompare in this process. */
const locale = new Intl.Collator().resolvedOptions().locale;

export function gitFlow(git: string, folder: string, env: NodeJS.ProcessEnv, ask: Partial<GitAsk> & { op: string }): Promise<GitReply> {
  return withStop(undefined, flag => native().gcRun(flag, toolCall(git, folder, env), {
    top: '', folderRel: '', branch: '', head: false, headOid: '', path: '', oldPath: '', group: '', light: false,
    linux: process.platform === 'linux', matched: false, text: '', version: '', hasVersion: false,
    paths: [], versionKeys: [], versionValues: [], locale, remote: '', target: '', oid: '', urls: [], expectHead: '', expectUpstream: '',
    ...ask,
  }));
}

export function pushKindNative(stderr: string, late: boolean): number {
  return native().gcPushKind(stderr, late);
}
