/** Outcome of a phone registry file call. kind is described in native/processes/registry.pruv. */
export interface RegistryResult {
  kind: number;
  /** wireDoor.status key of a blocked load, its parameter and the validation message. */
  key: string;
  reason: string;
  cause: string;
  /** JSON of a registry that was read. */
  registry: string;
  /** A failed file call when code is not 0. */
  code: number;
  call: number;
  os: number;
  name: string;
  path: string;
  dest: string;
}

declare const pushState: unique symbol;
export type PushState = { readonly [pushState]: true };
declare const phoneState: unique symbol;
export type PhoneStateHandle = { readonly [phoneState]: true };
declare const sshPty: unique symbol;
export type SshPtyHandle = { readonly [sshPty]: true };
declare const sshConnect: unique symbol;
export type SshConnectHandle = { readonly [sshConnect]: true };
declare const doorState: unique symbol;
export type DoorStateHandle = { readonly [doorState]: true };

export interface RemoteNative {
  serverAdmin(action: string, directory: string, inputJson: string): string;
  serverNumber(settingsJson: string, packaged: boolean, extraWebJson: string): string;
  registryLoad(folder: string, nowMs: number, until: string): Promise<RegistryResult>;
  registryWrite(folder: string, body: string, makeFolder: boolean): Promise<RegistryResult>;
  registryReplace(folder: string, stamp: string, at: string): Promise<RegistryResult>;
  registryFinish(folder: string): Promise<RegistryResult>;
  readonly DoorState: Function;
  doorNew(instance: string, now: number, configJson: string): DoorStateHandle;
  /** Decimal byte count, newline, UTF-8 effect array and trailing blob. */
  doorStep(state: DoorStateHandle, eventJson: string, payload: string): Uint8Array;
  doorFront(state: DoorStateHandle, tailscale: boolean, path: string, raw: string): string;
  doorAuth(state: DoorStateHandle, now: number, kind: number, tailscale: boolean, target: string, after: number, raw: string): string;
  doorCheck(state: DoorStateHandle, now: number, epoch: number, device: string, hash: string): number;
  doorRefusal(code: number): string;
  doorView(state: DoorStateHandle, now: number): string;
  readonly PushState: Function;
  pushNew(dataDir: string, textsJson: string): PushState;
  pushStep(state: PushState, inputJson: string): string;
  phoneMeta(kind: 'attention.list' | 'engines.status' | 'settings.get', answerJson: string, structured: boolean, browser: boolean, contract: number, screenJson: string): string;
  phoneAnswer(kind: string, inputJson: string): Uint8Array;
  phoneScrubText(text: string): string;
  phoneReread(before: number, current: number, attempt: number): boolean;
  readonly PhoneState: Function;
  phoneNew(epoch: string): PhoneStateHandle;
  phoneStep(state: PhoneStateHandle, eventJson: string, payload: string): Uint8Array;
  phoneGeneration(state: PhoneStateHandle, sessionJson: string): number;
  /** UTF-8 body of the session.turns result; empty on failure. */
  phoneTurnsAt(state: PhoneStateHandle, turnsJson: string, openJson: string, sessionJson: string, structured: boolean, browser: boolean): Uint8Array;
  /** Reads one ssh config file. Host, user and port token, each ending in a line break.
   *  A linked file reads as empty: read it in Node and use sshConfigText. */
  sshConfigFile(path: string): Promise<string>;
  sshConfigText(text: string): string;
  /** This computer's SSH server: the JSON of { state, firewall, blockedProfiles }. A flag (PruvCancel) on the calls
   *  that start a process lets the addon stop the process when the app quits. */
  shProbe(flag: object, platform: string, systemRoot: string): Promise<string>;
  /** JSON of { code: 'unavailable' } or { script, manager, unit, command }. */
  shLinuxPlan(flag: object): Promise<string>;
  /** Fixed elevation scripts: windows-enable, windows-allow, windows-admin, windows-client. */
  shScript(name: string): string;
  /** list, add or remove device keys; the caller runs them one at a time. { elevate: true, line } asks for the administrator script. */
  shKeys(flag: object, op: string, platform: string, systemRoot: string, programData: string, home: string,
    key: string, deviceId: string, deviceName: string, permitPort: number): Promise<string>;
  shParseKeys(text: string): string;
  shFindTool(name: string, windows: boolean, systemRoot: string, pathEnv: string, extensions: string): Promise<string>;
  shAppKey(flag: object, folder: string, key: string, deviceName: string, keygen: string,
    windows: boolean, systemRoot: string, pathEnv: string, extensions: string): Promise<string>;
  /** 'ssh-ed25519 base64' from ssh-keyscan, or empty. */
  shKeyscan(flag: object, tool: string, host: string, port: number): Promise<string>;
  shScanned(output: string): string;
  /** 'ok', 'failed' or 'unreadable'. */
  shKnownAdd(folder: string, path: string, host: string, port: number, key: string): Promise<string>;
  shKnownHas(path: string, host: string, port: number, type: string, base64: string): Promise<boolean>;
  shKeyLine(key: string, deviceId: string, deviceName: string, permitPort: number, windows: boolean): string;
  shKeyLineOk(line: string): boolean;
  /** JSON of { ok: true, args } or { ok: false, code }. */
  shSshArgs(targetOk: boolean, user: string, host: string, port: number, identity: string, knownHosts: string,
    batchMode: boolean, passwordAuth: boolean, localPort: number, remotePort: number, tailscalePort: number, command: string): string;
  shClassify(text: string): string;
  readonly ShPty: Function;
  shPtyNew(): SshPtyHandle;
  /** Bits: 1 send the password, 2 kill the terminal, 4 the login marker appeared. */
  shPtyFeed(state: SshPtyHandle, chunk: string, password: string): number;
  shPtyFailure(state: SshPtyHandle): string;
  shInstallCode(state: SshPtyHandle, timedOut: boolean, exit: number, closed: boolean): string;
  shPasswordOk(password: string): boolean;
  shRemoteCommand(windows: boolean): string;
  readonly ShConnect: Function;
  shConnectNew(aborted: boolean, kind: number, pairUrl: boolean, routeCount: number, hasHostKey: boolean, externalPort: number,
    tailscalePort: number, linkCode: string, pc: string, paramsCode: string, defaultPort: number, hasPassword: boolean): SshConnectHandle;
  /** JSON of the next effect; see native/processes/ssh_guest.pruv. */
  shConnectStep(state: SshConnectHandle, event: string, ok: boolean, code: string, tunnelState: string, failure: string): string;
}

export const REMOTE_NATIVE: readonly (keyof RemoteNative)[] = [
  'serverAdmin', 'serverNumber',
  'sshConfigFile', 'sshConfigText',
  'shProbe', 'shLinuxPlan', 'shScript', 'shKeys', 'shParseKeys', 'shFindTool', 'shAppKey', 'shKeyscan', 'shScanned', 'shKnownAdd', 'shKnownHas',
  'shKeyLine', 'shKeyLineOk', 'shSshArgs', 'shClassify', 'ShPty', 'shPtyNew', 'shPtyFeed', 'shPtyFailure', 'shInstallCode', 'shPasswordOk',
  'shRemoteCommand', 'ShConnect', 'shConnectNew', 'shConnectStep',
  'registryLoad', 'registryWrite', 'registryReplace', 'registryFinish',
  'DoorState', 'doorNew', 'doorStep', 'doorFront', 'doorAuth', 'doorCheck', 'doorRefusal', 'doorView',
  'PushState', 'pushNew', 'pushStep', 'phoneMeta', 'phoneAnswer', 'phoneScrubText', 'phoneReread',
  'PhoneState', 'phoneNew', 'phoneStep', 'phoneGeneration', 'phoneTurnsAt',
];
