declare const installState: unique symbol;
type InState = { readonly [installState]: true };

export interface OutputSnap {
  tail: string;
  raw: string;
  policy: boolean;
  blocked: boolean;
  omitted: boolean;
  line: string;
  lines: string;
}

/** Empty, download, execute, no-job, or another nonempty stage. */
export type InstallStage = 0 | 1 | 2 | 3 | 4;

export interface InstallsNative {
  /** Class of the opaque state that installStart returns. */
  readonly InState: Function;
  installStart(): InState;
  /** 0 stdout, 1 stderr. Null means unchanged. */
  installFeed(state: InState, stream: number, bytes: Uint8Array): string | null;
  /** 0 status only, 1 shared pull, 2 finish round. */
  installPoll(state: InState, base: string, status: string, mode: 0 | 1 | 2): {
    tail: string | null;
    stage: InstallStage;
    installing: boolean;
    download: boolean;
    more: boolean;
  };
  /** 0 flush, 1 clean a standalone error, 2 extract lines from a display tail. */
  installFinish(state: InState, note: string, text: string, mode: 0 | 1 | 2): OutputSnap;
  installFailure(raw: string, tail: string, detail: string): 0 | 1 | 2;
  installNpm(win: boolean, path: string): { file: string; cli: string; folder: string };
}

export const INSTALLS_NATIVE: readonly (keyof InstallsNative)[] = [
  'InState', 'installStart', 'installFeed', 'installPoll', 'installFinish', 'installFailure', 'installNpm',
];
