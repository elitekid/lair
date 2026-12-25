export type LocateResult = 'missing' | 'not-exe' | 'broken-link' | 'shim' | 'no-exec' | 'found';

export interface LoFound {
  binary: string;
  candidate: string;
  npmRoot: string;
  result: LocateResult;
  source: '' | 'setting' | 'env';
  official: number;
  pathCount: number;
  extra: number;
  wrapper: number;
  /** Whether the search went on to the shell folders. */
  shell: boolean;
  /** Diagnostic lines: verdict code digit, then the path. */
  lines: string[];
}

/** Native verdict codes in order. */
export const LOCATE_RESULTS: readonly LocateResult[] = ['missing', 'not-exe', 'broken-link', 'shim', 'no-exec', 'found'];

const SOURCES = ['', 'env', 'setting'] as const;

/** Read the reply written by lo_reply in locates.pruv: a head of digits, three paths, then the diagnostic lines. */
export function locateReply(text: string): LoFound {
  const parts = text.split('\0'), head = parts[0];
  return { result: LOCATE_RESULTS[+head[0]], source: SOURCES[+head[1]], wrapper: +head[2], official: +head[3], extra: +head[4],
    shell: head[5] === '1', pathCount: +head.slice(6), binary: parts[1], candidate: parts[2], npmRoot: parts[3], lines: parts.slice(4) };
}

export interface LocatesNative {
  /** query: NUL-separated fields in the order of lo_ask in locates.pruv. search: PATH. */
  engineFind(query: string, search: string): string;
  locateShellFolders(raw: string): string[];
}

export const LOCATES_NATIVE: readonly (keyof LocatesNative)[] = [
  'engineFind', 'locateShellFolders',
];
