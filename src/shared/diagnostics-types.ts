/** Diagnostic sections. on marks defaults. The UI dictionary and src/backend/diagnostics.ts provide labels. */
export type DiagnosticsSection = 'app' | 'engines' | 'storage' | 'failures' | 'errors' | 'settings' | 'workspace' | 'log';
export const DIAGNOSTICS_SECTIONS: ReadonlyArray<{ id: DiagnosticsSection; on: boolean }> = [
  { id: 'app', on: true },
  { id: 'engines', on: true },
  { id: 'storage', on: true },
  { id: 'failures', on: true },
  { id: 'errors', on: true },
  { id: 'settings', on: true },
  { id: 'workspace', on: false },
  // Keep the long log tail last.
  { id: 'log', on: true },
];

/** Runtime diagnostic report. Saving by ID writes this exact text. Redactions are counted by category. */
export interface Diagnostics {
  id: string;
  text: string;
  sections: DiagnosticsSection[];
  redactions: { secrets: number; emails: number; paths: number };
}
