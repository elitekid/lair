import { checkpoints, writeIoError } from '../backend/checkpoint-native.js';

export interface ServiceHost { home: string; xdg: string; user: string }
export interface ServiceBuild { root: string; installDir: string; current: string; running: string }
interface TextResult { text: string; error: string }
interface UnitFile { present: boolean; hasDir: boolean; dataDir: string; parsed: boolean; execStart: string[] }
interface ServiceIo { os: number; errorName: string; call: string; path: string; dest: string }
interface Change { unit: string; error: string; io: ServiceIo }
interface LingerInfo { linger: 'yes' | 'no' | 'unknown'; lingerWarning: string }
export interface Status extends LingerInfo {
  reason: string; unit: string; present: boolean; hasDir: boolean; dataDir: string;
  enabled: string; active: string; counted: boolean; nRestarts: number;
}
interface Step { step: 'install' | 'service' | 'linger'; state: 'ok' | 'todo' | 'unknown' | 'na'; text: string; next: string }
interface Apply {
  dir: string; previous: string; resolved: string; env: string; pid: number;
  replace: boolean; noStart: boolean; responding: boolean; service: string;
}
interface Applied extends Change, LingerInfo { replaced: boolean; started: boolean; deadline: number }
interface Poll extends LingerInfo { retry: boolean; confirmed: boolean; error: string }
interface Removal extends Change { removed: boolean; message: string }

interface ServiceNative {
  ssvSerialize(words: string[]): TextResult;
  ssvParse(value: string): string[] | null;
  ssvPathValue(env: string): string;
  ssvRender(words: string[], dir: string, path: string): TextResult;
  ssvPrint(build: ServiceBuild, executable: string, script: string, dir: string, env: string): TextResult;
  ssvUnitPath(home: string, xdg: string): string;
  ssvReadUnit(home: string, xdg: string, custom: boolean, path: string): UnitFile;
  ssvDetect(): Promise<string>;
  ssvStatus(host: ServiceHost, includeUnsupported: boolean): Promise<Status>;
  ssvSteps(build: ServiceBuild, status: Status, user: string, dir: string, pointed: string): Step[];
  ssvPrepare(host: ServiceHost, rootUser: boolean, build: ServiceBuild): Promise<TextResult>;
  ssvApply(host: ServiceHost, build: ServiceBuild, ask: Apply): Promise<Applied>;
  ssvConfirm(user: string, responding: boolean, pid: number, deadline: number): Promise<Poll>;
  ssvUninstall(home: string, xdg: string): Promise<Removal>;
}

export function serviceNative(): ServiceNative {
  return checkpoints() as unknown as ServiceNative;
}

export function serviceText({ text, error }: TextResult): string {
  if (error) throw new Error(error);
  return text;
}

// Use the same errno names and descriptions as Node's synchronous file calls.
export function checkChange({ error, io }: Change): void {
  if (error) throw new Error(error);
  if (!io.call) return;
  const failure = writeIoError(io, io.call, io.path);
  if (io.dest) {
    Object.assign(failure, { dest: io.dest });
    failure.message += ` -> '${io.dest}'`;
  }
  throw failure;
}
