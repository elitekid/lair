// Check shape and length for settings-read and settings-write. settings-compare/requests.ts validates public key membership and value ranges.
import * as v from 'valibot';
import type { SettingsRequest, SettingsValue } from '../../shared/requests/settings-compare';
import { fits, type InputReaders } from './common';

/** Per-request key limit with room beyond the public key list. */
const CHANGES_MAX = 64;
const changesSchema = v.pipe(v.array(v.object({ key: v.pipe(v.string(), v.maxLength(100)), value: v.custom<SettingsValue>(() => true) })), v.maxLength(CHANGES_MAX));

export const SETTINGS_COMPARE_INPUTS: InputReaders<SettingsRequest['kind']> = {
  'settings-read': r => ({ kind: 'settings-read', autoCompactFree: r.autoCompactFree === true, subSessionFree: r.subSessionFree === true }),
  'settings-write': r => fits(v.object({ changes: changesSchema, confirmed: v.literal(true) }), r)
    ? { kind: 'settings-write', changes: (r.changes as { key: string; value: SettingsValue }[]).map(change => ({ key: change.key, value: change.value })), confirmed: true } : undefined,
};
