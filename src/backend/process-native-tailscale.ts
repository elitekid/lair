/** Tailscale Serve, login and local query functions of native/processes/tailscale.pruv. Text crosses as JSON. */
export interface TailscaleNative {
  /** Stop flag of one asynchronous call. Teardown of the environment sets it and ends the running CLI. */
  PruvCancel: new () => object;
  /** Fixed-path executable, or an empty string when none exists. */
  tsBinary(): string;
  /** Read Serve state. Input {port, markerPath, socket, settingsServePort?, viewPort?}. */
  tsState(flag: object, input: string): Promise<string>;
  /** Run one enable or disable request up to, but not including, the settings save. */
  tsChange(flag: object, input: string): Promise<string>;
  /** Decide the settings patch of a finished change from the settings read after it. */
  tsPatch(result: string, view: string): string;
  /** Ownership record JSON, or an empty string when missing or corrupt. */
  tsMark(markerPath: string): string;
  /** One read-only CLI call. {json} holds the first JSON object of stdout; {error} or {key} reports a failure. */
  tsRead(flag: object, socket: string, args: string[]): Promise<string>;
  tsOwner(flag: object, socket: string): Promise<string>;
  tsPeers(flag: object, socket: string): Promise<string>;
  tsApprovalUrl(value: string): boolean;
  /** First approval URL in CLI output, or an empty string. */
  tsLoginUrl(out: string, err: string): string;
  /** Failure decided from `up` output alone, or an empty string when the daemon state is needed. */
  tsUpOutput(out: string, err: string): string;
  tsUpResult(state: string, timedOut: boolean, out: string, err: string, code: string): string;
}

export const TAILSCALE_NATIVE = [
  'tsBinary', 'tsState', 'tsChange', 'tsPatch', 'tsMark', 'tsRead', 'tsOwner', 'tsPeers',
  'tsApprovalUrl', 'tsLoginUrl', 'tsUpOutput', 'tsUpResult', 'PruvCancel',
] as const;
