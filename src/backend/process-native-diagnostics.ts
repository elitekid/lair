export interface DiagnosticsNative {
  readLogTail(folder: string, names: readonly string[], count: number): {
    files: { name: string; bytes: number }[]; lines: string[];
    call: string; path: string; os: number; name: string;
  };
  redactFailure(
    text: string, home: string, storedLog: boolean, secrets: number, emails: number, paths: number,
  ): { text: string; secrets: number; emails: number; paths: number };
  recordFailure(kind: string, message: string, home: string, row: Float64Array,
    ko?: string, en?: string, provider?: (line: string) => string): string;
  diagnosticSections(selected: readonly unknown[], direct: boolean): number;
  diagnosticBatch(parts: string | string[], rows: number, home: string, language: string, data: Float64Array,
    provider?: (values: string[]) => string[]): string;
}

export const DIAGNOSTICS_NATIVE: readonly (keyof DiagnosticsNative)[] = [
  'readLogTail', 'redactFailure', 'recordFailure', 'diagnosticSections', 'diagnosticBatch',
];
