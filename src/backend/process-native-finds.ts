interface FiAsk {
  explicit: string;
  stored: string;
  codexHome: string;
  install: string;
  local: string;
  appData: string;
  path: string;
  home: string;
  arch: string;
  cwd: string;
}

export interface FiFound {
  binary: string;
  source: 'env' | 'setting' | 'standalone' | 'npm' | 'other' | '';
  npm: string;
  chosen: string;
  visible: string;
  /** Success, override, saved, broken link, app only, wrapper only, absent. */
  code: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  stage: 'env' | 'setting' | 'official' | 'path' | 'extra';
  official: number;
  pathCount: number;
  extra: number;
  lines: { path: string; verdict: 'package' | 'found' | 'missing' | 'shim' | 'broken-link' | 'not-exe' }[];
}

export interface FindsNative {
  codexFind(input: FiAsk): FiFound;
  codexRealPath(input: string, cwd: string): string;
  codexBinFolder(install: string, local: string): string;
  codexTerminalBin(install: string, local: string, cwd: string): string;
}

export const FINDS_NATIVE: readonly (keyof FindsNative)[] = [
  'codexFind', 'codexRealPath', 'codexBinFolder', 'codexTerminalBin',
];
