// Request types for comparing and syncing settings between two computers.
// src/backend/settings-compare/ selects public keys, normalizes values, checks engine readiness and saves changes.
// Only public backend settings qualify. Device-specific settings, accounts, logins, secrets and approval modes are excluded.

/** A scalar or string map (e.g. model or effort per engine). The backend defines the shape per key. */
export type SettingsValue = boolean | number | string | null | Record<string, string | number | boolean | null>;

/** Values accepted by settings-write before free entry. */
export const LEGACY_COMPACT_VALUES: readonly SettingsValue[] = [null, 150000, 200000, 250000];

/** Display group. The UI maps its name to a localization key. */
export type SettingsGroup = 'notifications' | 'chat' | 'run' | 'recovery' | 'app' | 'newChat' | 'replySummary';

/** Public setting. If needsEngine is set, the destination must have that engine ready before applying it. */
export interface SettingsRow { key: string; group: SettingsGroup; value: SettingsValue; needsEngine?: string[] }

/** Read response. engines lists ready engines on this computer. The backend checks destination readiness. */
export interface SettingsSnapshot { rows: SettingsRow[]; engines: string[] }

/** Comparison row for the UI and AI. local refers to this computer and remote to its peer. Highlight differences. */
export interface SettingsCompareRow { key: string; group: SettingsGroup; local: SettingsValue | undefined; remote: SettingsValue | undefined; same: boolean; blocked?: ('engine-missing-local' | 'engine-missing-remote' | 'missing')[] }

export type SettingsCompareError = 'peer-offline' | 'peer-outdated' | 'denied' | 'failed';
export type SettingsCompareResult = { ok: true; computerName: string; rows: SettingsCompareRow[] } | { ok: false; error: SettingsCompareError };

/** Sync row. toward selects the destination ('local' copies here from the peer, 'remote' copies from here to the peer). */
export interface SettingsApplyChoice { key: string; toward: 'local' | 'remote' }
export interface SettingsApplyItem { key: string; status: 'applied' | 'unchanged' | 'rejected'; reason?: 'unknown-key' | 'engine-missing' | 'invalid-value' | 'failed' | 'unconfirmed' }
export type SettingsApplyResult = { ok: true; items: SettingsApplyItem[] } | { ok: false; error: SettingsCompareError };

/** Comparison peer. online=false means disconnected. supported=false means the connected peer runs an older Lair without the settings-compare capability. */
export interface SettingsPeer { computer: string; name: string; online: boolean; supported: boolean }

/** Window bridge requests select one peer for comparison and a direction per row for syncing. */
export interface SettingsCompareStart { computer: string }
export interface SettingsApplyStart { computer: string; choices: SettingsApplyChoice[] }

/** Internal local backend requests, unavailable to AI. The desktop coordinator sends the same requests to the peer via remote lair:request. */
export type SettingsRequest =
  /** Read public settings without changes. Returns SettingsSnapshot. */
  /** The free flags say the caller and its writer take values from before-free-entry hosts would reject. Without them such rows are left out. */
  | { kind: 'settings-read'; autoCompactFree?: boolean; subSessionFree?: boolean }
  /** Save selected keys together after all validation passes. Reject the entire request for any unknown key. Returns SettingsApplyItem[]. */
  | { kind: 'settings-write'; changes: { key: string; value: SettingsValue }[]; confirmed: true };

/**
 * The desktop main process routes AI app actions (request.<kind>) to the coordinator. computer is the computer value from history.list-computers or a registered name.
 */
export type SettingsAppAction =
  /** Compare public settings with another computer without changes. Return differences and rows that cannot match due to engine differences. Pass nextOffset as offset to continue. */
  | { kind: 'settings-compare'; computer: string;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number }
  /** Apply the other computer's settings to this computer using keys from the comparison. Always require a user confirmation card. */
  | { kind: 'settings-apply-from'; computer: string;
      /** Setting keys to match. */
      keys: string[] };
