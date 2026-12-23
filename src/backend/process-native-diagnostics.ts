import type { LocateResult } from './engine-choice';

interface SearchResult {
  result: LocateResult;
  real?: string;
  pick: boolean;
  inspect: boolean;
  firstManifest: boolean;
  deferShim: boolean;
  rootShim: boolean;
  trace: boolean;
  shim: boolean;
  wrapper: number;
  stop: boolean;
}

export interface DiagnosticsNative {
  redactFailure(
    text: string, home: string, storedLog: boolean, secrets: number, emails: number, paths: number,
  ): { text: string; secrets: number; emails: number; paths: number };
  recordFailure(kind: string, message: string, home: string, row: Float64Array,
    ko?: string, en?: string, provider?: (line: string) => string): string;
  diagnosticSections(selected: readonly unknown[], direct: boolean): number;
  diagnosticBatch(parts: string | string[], rows: number, home: string, language: string, data: Float64Array,
    provider?: (values: string[]) => string[]): string;
  searchExecutables(paths: string[], flags: Uint8Array,
    advance?: (action: number, trace: LocateResult | '') => string[]): SearchResult;
  searchGrok(paths: string[], windows: boolean, previous: number,
    path: (index: number, slot: number, name: string) => string,
    output: Float64Array): string | null;
}

export const DIAGNOSTICS_NATIVE: readonly (keyof DiagnosticsNative)[] = [
  'redactFailure', 'recordFailure', 'diagnosticSections', 'diagnosticBatch',
  'searchExecutables', 'searchGrok',
];
