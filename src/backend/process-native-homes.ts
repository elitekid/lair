export type HomeKind = 'grok' | 'agy' | 'codex';
export type AgyAction = 'read' | 'save' | 'rules' | 'hooks' | 'add' | 'remove';
export type AuthProbe = 'ready' | 'fresh' | 'damaged';

export interface HomeResult {
  code: number;
  call: number;
  os: number;
  name: string;
  path: string;
  dest: string;
}

export interface HomesNative {
  homeOwned(win: boolean, uid: number, user: number): boolean;
  prepareHome(kind: HomeKind, base: string, home: string, mode: string, session: string, toml: string, skills: string, terminal: string): Promise<HomeResult>;
  agyConfig(action: AgyAction, home: string, payload: string, extra: string): Promise<HomeResult>;
  codexAuthState(home: string, probe: AuthProbe, started: number): Promise<HomeResult>;
  sameCodexHome(home: string, host: string, dot: string): boolean;
  accountHomeCheck(dir: string, base: string, parent: string, home: string, create: boolean): Promise<HomeResult>;
}

export const HOMES_NATIVE: (keyof HomesNative)[] = ['homeOwned', 'prepareHome', 'agyConfig', 'codexAuthState', 'sameCodexHome', 'accountHomeCheck'];
