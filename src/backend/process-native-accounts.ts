export interface ProcessDecisions {
  replace(index: number, text: string, data: Float64Array): number;
  replaceTokens(slots: Float64Array, text: string, count: number): void;
  bindModels(account: number, models: number): void;
  modelChoice(list: number, engine: number, id: number, mode: number): number;
  limitBlocks(index: number, now: number, creditUse: boolean, mode: number): number;
  resetTime(index: number, now: number): number;
  scheduleEngine(engine: number): boolean;
  spendState(engine: number, index: number, now: number): number;
  enginePositions(data: Float64Array, changes: number, count: number, prefix: number): number;
  roleSingle(count: number, check: boolean, preferred: boolean): number;
  decide(data: Float64Array, groups: number, excluded: number): number;
  decideFresh(data: Float64Array, groups: number, excluded: number, text: string, count: number, offset: number): number;
  steps(data: Float64Array, engine: number, mode: number, now: number): number;
}

/** Native functions for accounts, models, limits and engine updates. */
export interface AccountsNative {
  ProcessDecisions: new () => ProcessDecisions;
  providerResponse(bytes: Uint8Array, length: number, maximum: number): number;
  localSlots(names: readonly string[], positions: Float64Array): void;
  accountDictionary(bytes: Uint8Array, rows: number, codes: number, start: number, end: number): number | {
    names: string[]; counts: Float64Array;
  };
  CodexChildKeys: new () => { slots(fresh: readonly string[], data: Float64Array): number };
  providerModelError(rows: readonly string[]): number;
  viewTable(): number[];
  updateTable(): number[];
  updateRelease(owner: number, updateOwner: number): number;
  /** Per account, 1 indicates metered authentication and 2 indicates startup unavailable. Return an empty array if kinds and states differ in length. */
  startAccountFlagsBatch(engine: string, kinds: readonly string[], states: readonly string[]): number[];
  /** Model index lookup modes are 0 for direct or alias, 1 for capabilities, 2 for display and 3 for stored.
   * Ignore empty aliases and fallbacks. Return -1 if absent. */
  listedModelIndex(
    engine: string, id: string, ids: readonly string[], aliases: readonly string[],
    fallback: string, baseFallback: string, mode: 0 | 1 | 2 | 3,
  ): number;
  /** Return indices in query order from the same list. An empty fallback column disables all fallbacks.
   * Return an empty array for invalid query column lengths or modes. */
  listedModelIndices(
    engine: string, ids: readonly string[], aliases: readonly string[], queries: readonly string[],
    fallbacks: readonly string[], baseFallbacks: readonly string[], modes: Float64Array,
  ): number[];
  accountUseCounts(bytes: Uint8Array, rows: number, codes: number): number;
  sameModels(a: string, b: string, previous: number, count: number): boolean;
  /** In row order, remove, ignore, keep models, or keep models and version. */
  savedModelRows(keys: string[], values: unknown[], accounts: readonly string[]): (-1 | 0 | 1 | 2)[];
  forgottenModelKeys(keys: string[], account: string): number[];
}

/** Export names used to verify module composition. */
export const ACCOUNTS_NATIVE: readonly (keyof AccountsNative)[] = [
  'ProcessDecisions',
  'localSlots', 'CodexChildKeys', 'accountDictionary',
  'providerResponse', 'providerModelError', 'viewTable', 'updateTable',
  'updateRelease', 'startAccountFlagsBatch',
  'listedModelIndex',
  'listedModelIndices',
  'accountUseCounts', 'sameModels', 'savedModelRows', 'forgottenModelKeys',
];
