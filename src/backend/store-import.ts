// Delegation records of a session package import (store_import.pruv). Pruv picks and rewrites them; this encodes values and parses.
import type { Delegation } from '../shared/delegation-types';
import { storeNative } from './store-native';

interface ImportNative {
  sdImportRecords(records: string[], newIds: string[], turnFrom: string[], turnTo: string[], append: boolean,
    added: string[], referenced: string[], present: string[]): { picked: number[]; records: string[] };
  sdKeptRows(keys: readonly string[], drop: string[]): number[];
}
const runNative = () => storeNative<ImportNative>();

const encoded = (ids: Iterable<string>): string[] => Array.from(ids, id => JSON.stringify(id));

/** 'picked' are positions in 'source'. A picked delegation whose turn is unknown has no record. */
export function importedRecords(input: {
  source: readonly Delegation[]; newIds: readonly string[]; turnIds: ReadonlyArray<readonly [string, string]>;
  append?: { added: ReadonlySet<string>; referenced: ReadonlySet<string>; present: ReadonlySet<string> };
}): { picked: number[]; records: Delegation[] } {
  const { append } = input;
  const result = runNative().sdImportRecords(input.source.map(item => JSON.stringify(item)), encoded(input.newIds),
    encoded(input.turnIds.map(([from]) => from)), encoded(input.turnIds.map(([, to]) => to)), append !== undefined,
    encoded(append?.added ?? []), encoded(append?.referenced ?? []), encoded(append?.present ?? []));
  return { picked: result.picked, records: result.records.map(record => JSON.parse(record) as Delegation) };
}

/** Positions of the keys that are not in 'drop'. */
export function keptRows(keys: readonly string[], drop: ReadonlySet<string>): number[] {
  return runNative().sdKeptRows(keys, [...drop]);
}
