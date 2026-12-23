// Skill description translation plan and run result types re-exported by contracts.ts.
import type { EngineId } from './core-types';
import type { Usage } from './delegation-types';
import type { UiLanguage } from './i18n/core';
import type { WireText } from './i18n/wire';

/** Language-independent backend reason codes localized via skills.translate.code.* in the UI. */
export type SkillTranslateCode = 'delegation-off' | 'policy-invalid' | 'no-worker' | 'installing' | 'login-required' | 'usage-limit' | 'engine-missing' | 'engine-unsupported'
  | 'model-unknown' | 'not-allowed' | 'account-unavailable' | 'target-changed' | 'stopped' | 'timeout' | 'engine-failed' | 'busy' | 'closing' | 'list-stale' | 'nothing'
  | 'save-failed' | 'save-limit' | 'no-target';
/** Translation target. account is the display name, defaulting to the engine's primary account. */
export interface SkillTranslateTarget { engine: EngineId; model: string; effort?: string; account?: string }
/** Last run persisted in app settings across restarts. usage is null without engine data. */
export interface SkillTranslateLastRun {
  at: string;
  language: UiLanguage;
  target: SkillTranslateTarget;
  usage: Usage | null;
  /** True when usage sums only requests with known usage. */
  usagePartial?: boolean;
  costUsd?: number;
  /** Translations received and missing in this run. */
  added: number;
  failed: number;
  /** Early termination reason such as stop or failure. Absent on completion. */
  code?: SkillTranslateCode;
}
/** Translation plan. Missing or unavailable targets yield blocked reason codes without target. Send fingerprint with run to require the same target. */
export interface SkillTranslatePlan {
  language: UiLanguage;
  /** Distinct descriptions missing translations in the UI language. */
  missing: number;
  /** Characters to send. */
  chars: number;
  /** Received translations awaiting storage. If positive, retry saving before calling the engine. */
  pending: number;
  target?: SkillTranslateTarget;
  fingerprint?: string;
  blocked?: SkillTranslateCode;
  lastRun?: SkillTranslateLastRun;
}
export interface SkillTranslateResult {
  language: UiLanguage;
  requested: number;
  added: number;
  failed: number;
  /** Reason for stopping, hitting limits, failure or blocking. Absent on completion. */
  code?: SkillTranslateCode;
  /** Original engine or storage error in its own language. */
  detail?: string;
  /** New translations discarded due to storage limits (save-limit). */
  dropped?: number;
  /** Completed by retrying storage of retained translations without calling the engine. */
  saved?: boolean;
  /** Total engine-reported usage, null if unknown. */
  usage: Usage | null;
  /** True if usage sums known requests only because some reports are missing. */
  usagePartial?: boolean;
  costUsd?: number;
  target?: SkillTranslateTarget;
}
/** Stored translations in skillTranslations keyed by full hex SHA-256 of the displayed description. */
export interface SkillTranslations { v: 1; ko?: Record<string, string>; en?: Record<string, string>; lastRun?: SkillTranslateLastRun }

/**
 * Merge Claude initialize commands, Codex skills/list and Grok inspect results
 * by resolved SKILL.md path. Return only via skills-list, outside snapshots. Re-exported by contracts.ts.
 */
export type SkillEngine = 'claude' | 'codex' | 'grok';
/** Sources include personal, selected project repository, synced Claude account, plugin, engine system defaults, admin and other (engine tag in label). */
export type SkillSourceKind = 'personal' | 'project' | 'synced' | 'plugin' | 'system' | 'admin' | 'other';
/** on enables the skill, off-lair disables it in Lair sessions and off-engine requires enabling outside the app. */
export type SkillState = 'on' | 'off-lair' | 'off-engine';
export interface SkillEngineEntry {
  /** Engine-reported name (short for Claude sync, plugin:skill for Codex plugins). */
  name: string;
  /** Engine description without source tags, up to 600 characters. */
  description: string;
  source: { kind: SkillSourceKind; label?: string };
  state: SkillState;
  /** Whether Lair can toggle the skill for this engine. why explains restrictions. */
  canDisable: boolean;
  why?: string;
  /** Whether users can invoke /name, when reported by the engine. */
  userInvocable?: boolean;
}
export interface SkillRow {
  /** Row ID from the first 16 SHA-256 characters of the resolved SKILL.md path, falling back to engine and name. */
  id: string;
  /** Shortest engine-reported name for the row title. */
  name: string;
  /** Absolute SKILL.md path. Missing disables body viewing. Omit in remote copies. */
  path?: string;
  engines: Partial<Record<SkillEngine, SkillEngineEntry>>;
  /** Stored UI-language translation of the displayed first engine description, only when different from the original. */
  translated?: string;
  /** Source of translated when present, either bundled official translations or user-generated ones. */
  translatedBy?: 'official-catalog' | 'user-translation';
}
export interface SkillsEngineStatus { ok: boolean; count: number; message?: string; messageI18n?: WireText; note?: string; noteI18n?: WireText }
export interface SkillsView {
  /** List ID referenced by body viewing and disable requests. */
  listId: string;
  at: string;
  projectId?: string;
  /** Engine working directory for discovery, using the app's empty folder without a project. Omit remotely. */
  cwd?: string;
  /** Reference account description, empty for the default. Extra accounts are excluded. */
  account: string;
  engines: Record<SkillEngine, SkillsEngineStatus>;
  skills: SkillRow[];
  /** True for the last remote list copy without refreshing. */
  cached?: boolean;
}
