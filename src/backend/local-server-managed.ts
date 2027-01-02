// The server the app itself turned on, if any. Its port and key change at every start and are never saved.
// No imports, so that account preparation and context lookup can both read it.

export interface ManagedServer {
  /** Server root without /v1, as a local account stores it. */
  baseUrl: string;
  apiKey: string;
  /** Codex model catalog file written by the helper. */
  catalog: string;
  context: number;
}

let current: ManagedServer | undefined;

export const setManagedServer = (server: ManagedServer | undefined): void => { current = server; };
export const managedServer = (baseUrl: string | undefined): ManagedServer | undefined => current && baseUrl === current.baseUrl ? current : undefined;
