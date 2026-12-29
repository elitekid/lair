// Public settings keys for comparison and synchronization. Ignore unlisted keys for both operations.
// Each key defines how to read a stored value, validate and normalize input or return undefined, and write to a draft.
// Match setter and inputs/settings.ts validation. Exclude account IDs, paths, secrets and device-specific values.
// Copy nested objects before writing because the settings draft is a shallow copy.
import { AUTO_COMPACT_MAX_TOKENS, AUTO_COMPACT_MIN_TOKENS, ENGINE_IDS, type AutoCompactTokens, type EngineId, type RecoverySettings } from '../../shared/contracts';
import { ANSWER_LANGUAGE_SETTINGS, type AnswerLanguageSetting } from '../../shared/engine-text';
import { EMPTY_PANE_OPENS } from '../../shared/requests/view-options';
import { BUDGET_UNIT_RANGE, type BudgetLimits } from '../../shared/request-budget';
import type { SettingsGroup, SettingsValue } from '../../shared/requests/settings-compare';
import { COMPUTER_USE_CHOICES, COMPUTER_USE_ENGINES, type ComputerUseChoices } from '../../shared/computer-use';
import { savedComputerChoice } from '../computer-tool';
import { effectiveAutoCompact } from '../context-cap';
import { validEffort, validModel } from '../inputs/common';
import { isSubSessionRunning } from '../inputs/settings';
import { recoverySettingOf, recoverySettingsOf, type AppSettings } from '../store';
import { runningSettingOf } from '../sub-sessions';

/** Only the settings fields needed for reads. */
export type SettingsReadView = Readonly<Pick<AppSettings, 'osNotifications' | 'answerLanguage' | 'changeMarks' | 'tokenUsage' | 'emptyPaneOpen' | 'subSessionRunning' | 'autoCompactTokens' | 'outputFolderOff' | 'requestBudget' | 'recovery' | 'releaseNotes' | 'appActionsEnabled' | 'computerUse' | 'newChat'>>;
type Stored = SettingsReadView;
type StringMap = Record<string, string>;

export interface SettingKeySpec {
  group: SettingsGroup;
  /** Read the current stored value with defaults applied. */
  read(settings: Stored): SettingsValue;
  /** Return the normalized value if shape and range match this key, otherwise undefined. */
  parse(value: unknown): SettingsValue | undefined;
  /** Engine required on the receiving device to apply this value. */
  needs?(value: SettingsValue): string[];
  /** Write to the shallow draft. Remove fields matching defaults to preserve storage format. */
  write(draft: AppSettings, value: SettingsValue): void;
}

const bool = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);
const oneOf = <T extends string>(list: readonly T[]) => (value: unknown): T | undefined => (typeof value === 'string' && (list as readonly string[]).includes(value) ? value as T : undefined);
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Map engine IDs to strings. Return undefined for any unknown ID or malformed value. */
function engineMap(value: unknown, valid: (item: string) => boolean): StringMap | undefined {
  if (!isRecord(value)) return undefined;
  const out: StringMap = {};
  for (const [engine, item] of Object.entries(value)) {
    if (!ENGINE_IDS.includes(engine as EngineId) || typeof item !== 'string' || !valid(item)) return undefined;
    out[engine] = item;
  }
  return out;
}
/** Extract only string values for known engines from the stored map. */
function savedMap(map: Partial<Record<EngineId, string | null>> | Record<string, string> | undefined): StringMap {
  return Object.fromEntries(Object.entries(map ?? {}).filter((entry): entry is [string, string] => ENGINE_IDS.includes(entry[0] as EngineId) && typeof entry[1] === 'string' && entry[1] !== ''));
}
const mapEngines = (value: SettingsValue): string[] => (isRecord(value) ? Object.keys(value) : []);

/** Copy a validated engine map into storage format. */
const engineValues = (value: SettingsValue): Partial<Record<EngineId, string>> => ({ ...value as unknown as Partial<Record<EngineId, string>> });

/** Base new-session defaults, empty if missing. Preserve account and approval mode. */
const newChatBase = (draft: AppSettings): NonNullable<AppSettings['newChat']> => draft.newChat ?? { models: {} };

function setRecovery(draft: AppSettings, change: Partial<Pick<RecoverySettings, 'autoResume' | 'onLimit' | 'overloadFallback'>>): void {
  const stored = recoverySettingOf({ ...recoverySettingsOf(draft.recovery), ...change });
  if (stored) draft.recovery = stored; else delete draft.recovery;
}

function parseBudget(value: unknown): SettingsValue | undefined {
  if (value === null) return null;
  if (!isRecord(value) || Object.keys(value).length !== 5) return undefined;
  const out: Record<string, number> = {};
  for (const key of Object.keys(BUDGET_UNIT_RANGE) as (keyof BudgetLimits)[]) {
    const item = value[key];
    if (typeof item !== 'number' || !Number.isInteger(item) || item < BUDGET_UNIT_RANGE[key].min || item > BUDGET_UNIT_RANGE[key].max) return undefined;
    out[key] = item;
  }
  return out;
}

/** Public keys in UI and response order. */
export const SETTING_KEYS: Readonly<Record<string, SettingKeySpec>> = {
  osNotifications: { group: 'notifications', read: s => s.osNotifications === true, parse: bool, write: (d, v) => { d.osNotifications = v as boolean; } },
  answerLanguage: {
    group: 'chat', read: s => s.answerLanguage ?? 'screen', parse: oneOf<AnswerLanguageSetting>(ANSWER_LANGUAGE_SETTINGS),
    write: (d, v) => { if (v === 'screen') delete d.answerLanguage; else d.answerLanguage = v as AnswerLanguageSetting; },
  },
  changeMarks: { group: 'chat', read: s => s.changeMarks !== false, parse: bool, write: (d, v) => { if (v) delete d.changeMarks; else d.changeMarks = false; } },
  tokenUsage: { group: 'chat', read: s => s.tokenUsage !== false, parse: bool, write: (d, v) => { if (v) delete d.tokenUsage; else d.tokenUsage = false; } },
  emptyPaneOpen: {
    group: 'chat', read: s => s.emptyPaneOpen ?? 'grow', parse: oneOf(EMPTY_PANE_OPENS),
    write: (d, v) => { if (v === 'grow') delete d.emptyPaneOpen; else d.emptyPaneOpen = v as AppSettings['emptyPaneOpen']; },
  },
  subSessionRunning: {
    group: 'run', read: s => runningSettingOf(s),
    parse: value => (isSubSessionRunning(value) ? value : undefined),
    write: (d, v) => { d.subSessionRunning = v as AppSettings['subSessionRunning']; },
  },
  autoCompactTokens: {
    group: 'run', read: s => effectiveAutoCompact(s.autoCompactTokens),
    parse: value => (value === null ? null : typeof value === 'number' && Number.isInteger(value) && value >= AUTO_COMPACT_MIN_TOKENS && value <= AUTO_COMPACT_MAX_TOKENS ? value : undefined),
    write: (d, v) => { d.autoCompactTokens = (v as AutoCompactTokens | null) ?? 0; },
  },
  outputFolderOff: { group: 'run', read: s => s.outputFolderOff === true, parse: bool, write: (d, v) => { if (v) d.outputFolderOff = true; else delete d.outputFolderOff; } },
  requestBudget: {
    group: 'run', read: s => (s.requestBudget ? { timeMinutes: s.requestBudget.timeMinutes, delegations: s.requestBudget.delegations, commands: s.requestBudget.commands, reviews: s.requestBudget.reviews, checks: s.requestBudget.checks } : null),
    parse: parseBudget,
    write: (d, v) => { if (v === null) delete d.requestBudget; else d.requestBudget = { ...v as unknown as BudgetLimits }; },
  },
  'recovery.autoResume': { group: 'recovery', read: s => s.recovery?.autoResume !== false, parse: bool, write: (d, v) => setRecovery(d, { autoResume: v as boolean }) },
  'recovery.onLimit': { group: 'recovery', read: s => s.recovery?.onLimit ?? 'stop', parse: oneOf(['stop', 'wait', 'fallback'] as const), write: (d, v) => setRecovery(d, { onLimit: v as RecoverySettings['onLimit'] }) },
  'recovery.overloadFallback': { group: 'recovery', read: s => s.recovery?.overloadFallback === true, parse: bool, write: (d, v) => setRecovery(d, { overloadFallback: v as boolean }) },
  'releaseNotes.showAfterUpdate': {
    group: 'app', read: s => s.releaseNotes?.showAfterUpdate !== false, parse: bool,
    write: (d, v) => {
      const { showAfterUpdate: _old, ...rest } = d.releaseNotes ?? {};
      const next = v ? rest : { ...rest, showAfterUpdate: false };
      if (Object.keys(next).length) d.releaseNotes = next; else delete d.releaseNotes;
    },
  },
  appActionsEnabled: { group: 'app', read: s => s.appActionsEnabled !== false, parse: bool, write: (d, v) => { if (v) delete d.appActionsEnabled; else d.appActionsEnabled = false; } },
  computerUse: {
    group: 'app', read: s => Object.fromEntries(COMPUTER_USE_ENGINES.map(engine => [engine, savedComputerChoice(s, engine)])),
    parse: value => {
      const map = engineMap(value, item => (COMPUTER_USE_CHOICES as readonly string[]).includes(item));
      return map && Object.keys(map).every(engine => (COMPUTER_USE_ENGINES as readonly string[]).includes(engine)) ? map : undefined;
    },
    write: (d, v) => { d.computerUse = { ...d.computerUse, ...v as ComputerUseChoices }; },
  },
  'newChat.engine': {
    group: 'newChat', read: s => s.newChat?.engine ?? null, parse: value => (value === null ? null : oneOf<EngineId>(ENGINE_IDS)(value)),
    needs: v => (typeof v === 'string' ? [v] : []),
    write: (d, v) => {
      const { engine: _old, ...rest } = newChatBase(d);
      d.newChat = v === null ? rest : { ...rest, engine: v as EngineId };
    },
  },
  'newChat.models': {
    group: 'newChat', read: s => savedMap(s.newChat?.models), parse: value => engineMap(value, validModel), needs: mapEngines,
    write: (d, v) => { d.newChat = { ...newChatBase(d), models: engineValues(v) }; },
  },
  'newChat.efforts': {
    group: 'newChat', read: s => savedMap(s.newChat?.efforts), parse: value => engineMap(value, validEffort), needs: mapEngines,
    write: (d, v) => {
      const { efforts: _old, ...rest } = newChatBase(d);
      d.newChat = mapEngines(v).length ? { ...rest, efforts: engineValues(v) } : rest;
    },
  },
};

/** requests.ts handles the reply summary model map separately because it lives in summary storage. Define only its key and group here. */
export const REPLY_SUMMARY_MODELS_KEY = 'replySummary.models';
export const parseReplySummaryModels = (value: unknown): StringMap | undefined => engineMap(value, validModel);
export { savedMap, mapEngines };

/** Compare values independently of map key order. */
export function sameValue(a: SettingsValue | undefined, b: SettingsValue | undefined): boolean {
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && a[key] === b[key]);
  }
  return a === b;
}
