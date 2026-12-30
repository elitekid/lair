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
declare const doorState: unique symbol;
export type DoorStateHandle = { readonly [doorState]: true };

export interface RemoteNative {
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
  readonly PhoneState: Function;
  phoneNew(epoch: string): PhoneStateHandle;
  phoneStep(state: PhoneStateHandle, eventJson: string, payload: string): Uint8Array;
  phoneGeneration(state: PhoneStateHandle, sessionJson: string): number;
  /** UTF-8 body of the session.turns result; empty on failure. */
  phoneTurnsAt(state: PhoneStateHandle, turnsJson: string, openJson: string, sessionJson: string, structured: boolean, browser: boolean): Uint8Array;
  /** UTF-16 ranges for key type, base64, id and each name token. -1 ends a row. */
  parseAuthorizedKeyLines(text: string): number[];
  /** One [start, end) UTF-16 range per removed line, including its separator. */
  removeAuthorizedKeyLines(text: string, deviceId: string): number[];
  /** Reads one ssh config file. Host, user and port token, each ending in a line break.
   *  A linked file reads as empty: read it in Node and use sshConfigText. */
  sshConfigFile(path: string): Promise<string>;
  sshConfigText(text: string): string;
}

export const REMOTE_NATIVE: readonly (keyof RemoteNative)[] = [
  'parseAuthorizedKeyLines', 'removeAuthorizedKeyLines', 'sshConfigFile', 'sshConfigText',
  'registryLoad', 'registryWrite', 'registryReplace', 'registryFinish',
  'DoorState', 'doorNew', 'doorStep', 'doorFront', 'doorAuth', 'doorCheck', 'doorRefusal', 'doorView',
  'PushState', 'pushNew', 'pushStep', 'phoneMeta',
  'PhoneState', 'phoneNew', 'phoneStep', 'phoneGeneration', 'phoneTurnsAt',
];
