import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from '../shared/contracts';
import { TERMINAL_NATIVE, type TerminalNative } from '../terminal/process-native';
import { ACCOUNTS_NATIVE, type AccountsNative } from './process-native-accounts';
import { DIAGNOSTICS_NATIVE, type DiagnosticsNative } from './process-native-diagnostics';
import { FINDS_NATIVE, type FindsNative } from './process-native-finds';
import { HOMES_NATIVE, type HomesNative } from './process-native-homes';
import { INSTALLS_NATIVE, type InstallsNative } from './process-native-installs';
import { JOBS_NATIVE, type JobsNative } from './process-native-jobs';
import { SANDBOX_NATIVE, type SandboxNative } from './process-native-sandbox';
import { LIMITS_NATIVE, type LimitsNative } from './process-native-limits';
import { LOCATES_NATIVE, type LocatesNative } from './process-native-locates';
import { LOGIN_NATIVE, type LoginNative } from './process-native-login';
import { CAPTURE_NATIVE, type CaptureNative } from './process-native-capture';
import { DOOR_CLI_NATIVE, type DoorCliNative } from './process-native-door';
import { DESKTOP_NATIVE, type DesktopNative } from './process-native-desktop';
import { GUEST_NATIVE, type GuestNative } from './process-native-guest';
import { HOST_SETTINGS_NATIVE, type HostSettingsNative } from './process-native-host-settings';
import { LIFE_NATIVE, type LifeNative } from './process-native-life';
import { PROC_NATIVE, type ProcNative } from './process-native-proc';
import { REMOTE_NATIVE, type RemoteNative } from './process-native-remote';
import { SOURCES_NATIVE, type SourcesNative } from './process-native-sources';
import { SYSTEM_NATIVE, systemReaders, type SystemNative } from './process-native-system';
import { TAILSCALE_NATIVE, type TailscaleNative } from './process-native-tailscale';

export interface ProviderMask {
  properties(values: string[]): string[];
  tail(value: string, cap: number, maximum: number): string;
  apply(value: string, cut?: number, edge?: number): string;
}

export interface Processes {
  sessionMarkdown(projection: string, labels: Record<string, string>, engines: Record<string, string>): Uint8Array;
  sessionExportName(title: string, now: number, fallback: string): Uint8Array;
  ProviderMask: new (forms: readonly string[], mark: string) => ProviderMask;
  PropertyNames: new () => { name(key: string): string };
  ProviderWalk: new () => { enter(json: boolean, depth: number): number };
  recoveryCarried(rows: number[]): number[];
  recoveryDelivery(rows: number[], ids: number[], maximum: number, limit: number): number[];
  recoveryEligible(last: boolean, status: string, failure: string, temporary: boolean, unsaved: boolean, copied: boolean): boolean;
  recoveryEffort(effort: string, choices: string[]): boolean;
  recoveryTargets(data: Float64Array, groups: number, quota: boolean, header: number, width: number): number[];
  startRules(): number[];
  refreshDue(unusable: boolean, metered: boolean, checking: boolean, checked: number, attempted: number, now: number, interval: number): boolean;
  tierOrder(tier: string, ids: string[], folded: string[]): number[];
  limitInspectWindowsInto(ids: string, rows: Float64Array, length: number, now: number, mode: number, stamps?: string[]): number;
  limitMergeInto(ids: string[], scopes: string[], stamps: string[], meta: Float64Array, evidence: Float64Array,
    incoming: number, full: boolean, now: number, mode: number, output: Float64Array): number;
  providerLiterals(text: string, forms: string[], tables: Int32Array[], mark: string): string;
  providerFailureTable(pattern: string): Int32Array;
  providerUrl(raw: string, maximum: number, fields: string[], local: boolean): string;
  providerConfig(engine: string, kind: string, need: number, addressed: boolean, count: number, auth: string, api: string): number;
  providerKeys(ids: string[], old: string[], values: string[], cols: Float64Array, maximum: number, extra: boolean): number[];
  providerLaunch(engine: string, kind: string, fields: string[], request: boolean, hasKey: boolean): string[];
  responsePolicy(status: number, ok: boolean): number;
  recordFailure(mask: ProviderMask, kind: string, message: string, home: string, row: Float64Array, ko?: string, en?: string): string;
  diagnosticRows(rows: Float64Array, ids: string[]): void;
  diagnosticBatch(mask: ProviderMask, parts: string | string[], rows: number, home: string, language: string, data: Float64Array): string;
  /** 1 indicates metered authentication, 2 indicates startup is unavailable. */
  startAccountFlags(engine: string, kind: string, state: string): number;
}

interface NativeProcesses extends Processes, TerminalNative, SandboxNative, SystemNative, Omit<DiagnosticsNative, 'recordFailure' | 'diagnosticBatch'>, AccountsNative, Omit<LimitsNative, 'limitInspectWindowsInto'>, ProcNative,
  InstallsNative, JobsNative, SourcesNative, HomesNative, FindsNative, LocatesNative, LoginNative, RemoteNative, TailscaleNative, LifeNative, DoorCliNative, CaptureNative, GuestNative, HostSettingsNative, DesktopNative {}

type ProcessApi = NativeProcesses & ReturnType<typeof systemReaders>;
let loaded: ProcessApi | undefined;
let failure: 'missing' | 'invalid' | undefined;

export function processNativeStatus(): 'ready' | 'missing' | 'invalid' {
  try {
    processes();
    return 'ready';
  } catch {
    return failure ?? 'invalid';
  }
}

/** Native processes module. Throw if missing or incompatible. No TypeScript fallback. */
export function processes(): ProcessApi {
  if (loaded !== undefined) return loaded;
  const file = join(__dirname, '../documents/native', `processes-${process.platform}-${process.arch}.node`);
  let cause: unknown;
  try {
    const api: NativeProcesses = require(file);
    // Check exports to avoid calling older versions with incompatible arguments or return types.
    const entries: (keyof NativeProcesses)[] = [
      'sessionMarkdown', 'sessionExportName',
      'recoveryCarried', 'recoveryDelivery', 'recoveryEligible', 'recoveryEffort', 'recoveryTargets',
      'diagnosticRows', 'startRules', 'refreshDue', 'tierOrder',
      'limitMergeInto', 'providerUrl', 'providerConfig', 'providerKeys', 'providerLaunch', 'responsePolicy',
      'startAccountFlags', 'ProviderMask', 'PropertyNames', 'ProviderWalk', 'providerFailureTable', 'providerLiterals',
      ...SANDBOX_NATIVE, ...SYSTEM_NATIVE, ...DIAGNOSTICS_NATIVE, ...ACCOUNTS_NATIVE,
      ...LIMITS_NATIVE, ...PROC_NATIVE, ...TERMINAL_NATIVE, ...REMOTE_NATIVE,
      ...INSTALLS_NATIVE, ...JOBS_NATIVE, ...SOURCES_NATIVE, ...HOMES_NATIVE, ...FINDS_NATIVE, ...LOCATES_NATIVE, ...LOGIN_NATIVE, ...TAILSCALE_NATIVE,
      ...LIFE_NATIVE, ...DOOR_CLI_NATIVE, ...CAPTURE_NATIVE, ...GUEST_NATIVE, ...HOST_SETTINGS_NATIVE, ...DESKTOP_NATIVE,
    ];
    if (Object.getOwnPropertyNames(api).length === entries.length
      && entries.every(name => Object.hasOwn(api, name) && typeof api[name] === 'function')) {
      const adapter: NativeProcesses = Object.create(api);
      return loaded = Object.assign(adapter, systemReaders(api));
    }
  } catch (error) {
    cause = error;
    if ((error as NodeJS.ErrnoException | null)?.code === 'MODULE_NOT_FOUND') {
      // Check the module path itself to distinguish missing dependencies from broken links.
      try {
        if (lstatSync(file, { throwIfNoEntry: false }) === undefined) failure = 'missing';
      } catch { /* Keep access errors classified as invalid. */ }
    }
  }
  failure ??= 'invalid';
  throw new Error(`processes native module ${failure}: ${file}`, { cause });
}

// IDs are for transport. Reuse a previous position's ID only when its name still matches.
class AccountBuffer {
  readonly names = [''];
  readonly codes = new Map<string, number>([['', 0]]);
  words = new Uint32Array(1024);
  rows = -1;
  // Return the last aggregation unchanged for identical rows. Expose it read-only to prevent mutation.
  result: ReadonlyMap<string, number> | undefined;
  bytes = Buffer.from(this.words.buffer);
  textSize = 0;

  encode(name: string): number {
    let code = this.codes.get(name);
    if (code === undefined) {
      code = this.names.length;
      this.textSize += Buffer.byteLength(name);
      this.names.push(name);
      this.codes.set(name, code);
    }
    return code;
  }

  // Write the name ID at the row index and return the possibly expanded column.
  put(row: number, name: string): Uint32Array<ArrayBuffer> {
    if (row === this.words.length) this.grow(row + 1);
    this.words[row] = this.encode(name);
    return this.words;
  }

  grow(size: number): void {
    const words = new Uint32Array(Math.max(size, this.words.length * 2));
    words.set(this.words);
    this.words = words;
    this.bytes = Buffer.from(words.buffer);
  }
}

let accountBuffer: AccountBuffer | undefined;

// Build the result from native first-seen order after order and per-name counts after rows.
function countMap(names: readonly string[], words: Uint32Array, rows: number, order: number, unique: number): Map<string, number> {
  const result = new Map<string, number>();
  for (let i = 0; i < unique; i++) {
    const code = words[order + i];
    result.set(names[code], words[rows + code]);
  }
  return result;
}

export function accountUseCountsFromSessions(
  sessions: Iterable<Pick<Session, 'account'>> | Map<string, Pick<Session, 'account'>>,
): ReadonlyMap<string, number> {
  const buffer = accountBuffer ?? new AccountBuffer();
  // Never share in-progress columns even if a custom iterator reenters.
  accountBuffer = undefined;
  const { names } = buffer;
  const known = names.length;
  const size = sessions instanceof Map ? sessions.size : Array.isArray(sessions) ? sessions.length : 0;
  if (size > buffer.words.length) buffer.grow(size + Math.max(256, names.length * 2));
  let words = buffer.words;
  let rows = 0;
  let unchanged = true;
  // Index arrays directly. Linux x64 measurements show iterator overhead exceeds this function's cache-hit cost.
  if (Array.isArray(sessions)) {
    for (; rows < sessions.length; rows++) {
      const name = sessions[rows].account ?? '';
      if (names[words[rows]] !== name) {
        unchanged = false;
        words = buffer.put(rows, name);
      }
    }
  } else {
    for (const session of sessions instanceof Map ? sessions.values() : sessions) {
      const name = session.account ?? '';
      if (names[words[rows]] !== name) {
        unchanged = false;
        words = buffer.put(rows, name);
      }
      rows++;
    }
  }
  // Identical row counts and names yield the same native aggregation.
  const order = rows + names.length;
  if (unchanged && rows === buffer.rows && buffer.result) {
    accountBuffer = buffer;
    return buffer.result;
  }
  // For new names append UTF-8 end offsets and original text together after the output.
  const codes = names.length;
  const offsets = order + codes;
  const start = (offsets + codes) * 4;
  const sizeNeeded = known === codes ? offsets : Math.ceil((start + buffer.textSize) / 4);
  if (sizeNeeded > words.length) {
    buffer.grow(sizeNeeded);
    words = buffer.words;
  }
  let count: ReturnType<AccountsNative['accountDictionary']>;
  if (known === codes) {
    count = processes().accountUseCounts(buffer.bytes, rows, codes);
  } else {
    let end = start;
    for (let i = 0; i < codes; i++) {
      end += buffer.bytes.write(names[i], end);
      words[offsets + i] = end - start;
    }
    count = processes().accountDictionary(buffer.bytes, rows, codes, start, end);
  }
  if (typeof count !== 'number') {
    const result = new Map<string, number>();
    for (let i = 0; i < count.names.length; i++) result.set(count.names[i], count.counts[i]);
    return result;
  }
  const result = countMap(names, words, rows, order, count);
  buffer.rows = rows;
  buffer.result = result;
  // Avoid retaining large inputs or dictionaries accumulated over long periods.
  if (names.length <= 512 && words.length <= 262144) accountBuffer = buffer;
  return result;
}
