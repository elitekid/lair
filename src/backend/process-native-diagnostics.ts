import type { DiagnosticsSection } from '../shared/contracts';

interface DiagCount {
  code: string; count: number; formatted: string;
}
interface DiagStorage {
  dataDir: string; version: string; size: string; wal: string; check: string; sessions: string; turns: string;
  folders: string; queued: string; held: string; pending: string; error: string; statuses: DiagCount[]; kinds: DiagCount[];
}
interface DiagSettings {
  newChat: string; compact: string; delegation: boolean; claude: boolean; notifications: boolean; mcp: boolean;
  servers: string; enabled: string; codex: boolean;
}
interface DiagFile {
  name: string; size: string;
}
interface DiagLog {
  directory: string; files: DiagFile[]; error: string; lines: string[];
}
interface DiagWindow {
  id: string; minutes: number; remainder: number; scope: string; used: string; reset: string | null;
}
interface DiagEngine {
  label: string; state: string; version: string; minimum: string; account: string; plan: string;
  reset: string | null; checked: string | null; windows: DiagWindow[]; error: string; detail: string | null; searched: string[];
}
interface DiagStall {
  at: string; place: string; duration: string; work: string;
}
interface DiagStartup {
  time: string; version: string; previous: string; updated: boolean; paint: string; input: string; count: string;
  stalled: string; steps: string[]; before: string; after: string; stalls: DiagStall[]; start: string; end: string;
  files: string; matched: string; chats: string; requests: string; app: string; backend: string; free: string;
  total: string; disk: string;
}
interface DiagApp {
  version: string; packaged: boolean; chrome: string; node: string; platform: string; osVersion: string;
  release: string; arch: string; locale: string; uptime: number; remainder: number; startups: DiagStartup[];
}

export interface DiagnosticState<Mask> {
  recordError(mask: Mask, at: number, kind: string, message: string, home: string, ko?: string, en?: string): void;
  dates(): number[];
}

interface DiagnosticDocument<Mask> {
  sections(): DiagnosticsSection[];
  nextSection(): DiagnosticsSection | null;
  app(value: DiagApp): void;
  engines(values: DiagEngine[]): void;
  storage(value: DiagStorage): void;
  failure(at: string, what: string, source: string | null, model: string, status: string, kind: string, error: string): void;
  errors(state: DiagnosticState<Mask>, dates: string[]): void;
  settings(value: DiagSettings): void;
  workspace(current: string | null, pending: string): void;
  log(value: DiagLog): void;
  finish(mask: Mask, home: string, time: string, zone: string): MaskedText;
}

interface MaskedText { text: string; secrets: number; emails: number; paths: number }

export interface DiagnosticsNative<Mask> {
  readLogTail(folder: string, names: readonly string[], count: number): {
    files: { name: string; bytes: number }[]; lines: string[];
    call: string; path: string; os: number; name: string;
  };
  redactFailure(text: string, home: string, storedLog: boolean, secrets: number, emails: number, paths: number): MaskedText;
  DiagnosticState: new () => DiagnosticState<Mask>;
  DiagnosticDocument: { prototype: DiagnosticDocument<Mask> };
  diagnosticBegin(selected: readonly unknown[], direct: boolean, order: DiagnosticsSection[],
    language: string, labels: Record<string, string>): DiagnosticDocument<Mask> | null;
  diagnosticSize(bytes: number, optionalMemory: boolean): { unit: number; amount: number };
  diagnosticSpans(times: number[]): number[];
}

export const DIAGNOSTICS_NATIVE: readonly (keyof DiagnosticsNative<unknown>)[] = [
  'readLogTail', 'redactFailure', 'DiagnosticState', 'DiagnosticDocument', 'diagnosticBegin', 'diagnosticSize', 'diagnosticSpans',
];
