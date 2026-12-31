// Native command door and installer calls (native/processes/desktop_door.pruv), used by src/desktop.

export interface DoorCliRules {
  protocol: number;
  ops: string[];
  engines: string[];
  /** UTF-16 length limits of the folder, engine and model arguments. */
  folder: number;
  engine: number;
  model: number;
  /** Default and maximum list limit. */
  listed: number;
  most: number;
  /** '1' at each character code allowed in a session ID, and its length range. */
  alphabet: string;
  shortest: number;
  longest: number;
}

export interface DoorCliRequest {
  action: 'drop' | 'reply' | 'run';
  code: string;
  op: string;
  wait: boolean;
  valid: boolean;
  limit: number;
  /** folder, text, model and session are JSON string tokens, empty when absent. */
  folder: string;
  text: string;
  engine: string;
  model: string;
  session: string;
  link: boolean;
}

/** call is empty on success. */
export interface DoorCliFail { call: string; os: number; name: string }

/** listed is onPath: -1 omitted, 0 false, 1 true. */
export interface CliPlace { state: string; path: string; listed: number; reason: string }

export interface DoorCliNative {
  doorCliRequest(line: string, token: string, rules: DoorCliRules, closing: boolean): DoorCliRequest;
  doorCliTextOk(text: string, limit: number): boolean;
  doorCliRefusal(reason: string): { valid: boolean; code: string; message: string };
  doorCliOverview(op: string, overview: string, limit: number): string;
  doorCliFit(line: string, maximum: number): string;
  doorCliSocketFits(path: string, platform: string): boolean;
  doorCliRuntime(env: string, uid: number): { candidate: string; fallback: string };
  doorCliMkdir(path: string): DoorCliFail;
  doorCliProtect(path: string): DoorCliFail;
  doorCliRemove(path: string): boolean;
  doorCliRemoveStale(record: string): boolean;
  doorCliWriteRecord(record: string, body: string): DoorCliFail;
  doorCliRemoveOwn(record: string, nonce: string): boolean;
  doorCliRealFolder(path: string): Promise<string>;
  cliRoute(platform: string, image: boolean, packaged: boolean, argument: boolean, env: string): 'unsupported' | 'dev' | 'windows' | 'unix';
  cliGate(platform: string, packaged: boolean, argument: boolean, env: string): { allowed: boolean; reason: string };
  cliUnix(action: 'status' | 'install' | 'uninstall', link: string, shell: string, packaged: string, platform: string, search: string, cwd: string): Promise<CliPlace>;
  cliWindows(directory: string, ok: boolean, output: string, change: '' | 'changed' | 'failed'): CliPlace;
  cliFileExists(path: string): Promise<boolean>;
  cliHandlerProbe(desktop: string, expected: string, data: string, dirs: string, home: string, exec: string): Promise<{ mine: boolean; name: string }>;
  cliPackageInstalled(file: string, exec: string): Promise<boolean>;
  cliDropPlan(file: string, name: string, data: string, dirs: string, home: string, exec: string): Promise<string>;
  cliDropHandler(stale: string, token: string, name: string, data: string, home: string): Promise<string>;
  cliWriteHandler(data: string, home: string, name: string, token: string, args: string[], mime: string, pid: number): Promise<string>;
}

export const DOOR_CLI_NATIVE: (keyof DoorCliNative)[] = [
  'doorCliRequest', 'doorCliTextOk', 'doorCliRefusal', 'doorCliOverview', 'doorCliFit', 'doorCliSocketFits', 'doorCliRuntime',
  'doorCliMkdir', 'doorCliProtect', 'doorCliRemove', 'doorCliRemoveStale', 'doorCliWriteRecord', 'doorCliRemoveOwn', 'doorCliRealFolder',
  'cliRoute', 'cliGate', 'cliUnix', 'cliWindows', 'cliFileExists', 'cliHandlerProbe', 'cliPackageInstalled', 'cliDropPlan', 'cliDropHandler', 'cliWriteHandler',
];
