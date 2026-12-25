declare const jobState: unique symbol;
export type WinJob = { readonly [jobState]: true };

export interface JobsNative {
  readonly WinJob: Function;
  joAttach(pid: number): WinJob;
  /** Consumes the job and leaves its processes running. Zero on success, otherwise the Win32 error. */
  joRelease(state: WinJob): number;
  /** Zero on success, otherwise the Win32 error. */
  joError(state: WinJob): number;
  joKill(state: WinJob): void;
  /** Consumes the job. Negative counts mean unknown. */
  joStop(state: WinJob): Promise<{ zero: boolean; tree: number; unbound: number }>;
}

export const JOBS_NATIVE: readonly (keyof JobsNative)[] = ['WinJob', 'joAttach', 'joRelease', 'joError', 'joKill', 'joStop'];
