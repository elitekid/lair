/**
 * Role-based delegation policy types, merging and presets.
 * Types, constants and preset data only. See src/logic/role-policy-core.ts for decisions and src/backend/role-policy-resolve.ts for target availability and selection.
 * UI strings live in src/shared/i18n/policy.ts. Only IDs appear here.
 */
import type { EngineId } from './core-types';

/** Seven standard and three optional roles in UI table order. */
export const ROLE_IDS = ['research', 'design', 'implement', 'verify', 'review', 'chores', 'debate', 'docs', 'translate', 'screen'] as const;
export const SCREEN_ENGINES: readonly EngineId[] = ['codex', 'claude', 'grok', 'agy'];
export type RoleId = typeof ROLE_IDS[number];
export const OPTIONAL_ROLES: ReadonlySet<RoleId> = new Set<RoleId>(['debate', 'docs', 'translate']);

/** delegate assigns a worker, main reserves the role for the main session (delegation rejected), off disables an optional role. */
export type RoleUse = 'delegate' | 'main' | 'off';
export const ROLE_USES: readonly RoleUse[] = ['delegate', 'main', 'off'];

/** Worker mode strings match the backend WorkerMode. */
export type WorkerModeId = 'research' | 'generate' | 'write' | 'check';

/** A lower layer replaces engine, model, effort and account together. account identifies an extra engine account or defaults as specified in role-policy-resolve. */
export interface RoleTarget { engine: EngineId; model: string; effort?: string; account?: string; /** Speed tier ID from speeds reported by the account's model. Excluded from TargetMatcher. Defaults to engine speed. */ speed?: string }

/** Undefined roles inherit from above. Null explicitly clears a role at this layer. */
/** targets lists fallbacks in order without a count limit. Lower layers replace the whole list or clear it with null. */
/** Serialized policy byte limit, independent of list length. set-role-policy rejects oversized requests and the loader marks the whole policy unreadable without truncating. */
export const ROLE_POLICY_MAX_BYTES = 256 * 1024;

/** Allowed target. Only engine is required. Omitted model, effort and account match any value. */
export interface TargetMatcher { engine: EngineId; model?: string; effort?: string; account?: string }
export interface RoleEntry {
  use?: RoleUse;
  // MAX_DEPTH in scripts/build-app-actions.mjs hides the array item schema in AI action arguments, so the doc comment lists RoleTarget fields.
  /** Ordered fallback targets. Each entry contains {engine, model, effort?, account?, speed?}. */
  targets?: RoleTarget[] | null;
  /** Targets by main engine take precedence over targets at the same scope. null selects automatically. */
  byMainEngine?: Partial<Record<EngineId, RoleTarget[] | null>>;
  /**
   * Legacy storage with first and second choices. For each slot, omission inherits from above, null clears it and a value replaces it.
   * Resolve slots independently from higher scopes down. Convert to targets only when editing shared targets directly. Ignore legacy slots if targets exists.
   */
  first?: RoleTarget | null;
  second?: RoleTarget | null;
}

/** targets replaces the whole list. Legacy first and second slots inherit when undefined and clear individually on null. */
export interface LayerSlots<T> { targets?: readonly T[] | null; first?: T | null; second?: T | null }

export type DelegationFrequency = 'low' | 'normal' | 'high';
export interface RoleRules {
  /** Delegation frequency affects only the strength of guidance given to the main agent. */
  frequency: DelegationFrequency;
  /** Audits per batch. Two means one audit and one check of fixes. Used only in guidance. */
  reviewRounds: 0 | 1 | 2;
  /** Allow write delegations. The runtime rejects them when disabled. */
  allowWrite: boolean;
  /** Compatibility field for older policies and phones. The main chat always handles write results. */
  mainApplies: boolean;
  /** Project or session startup fallback settings. Omission inherits the higher layer or app recovery settings. */
  startFallback?: boolean;
  /** Eligible delegation targets. 'all' allows any, an empty array blocks all and a list requires a match. Omit to inherit. */
  allowedTargets: 'all' | TargetMatcher[];
  /** User rule text appended verbatim to the main agent's guidance. */
  notes: string;
  /**
   * Preferred delegation account by engine. Missing keys inherit. null cancels the inherited preference and restores normal selection.
   * 'default' pins the engine login and an account ID selects that account. Override per engine, not per key. Explicit accounts on target rows take precedence.
   */
  delegationAccounts?: Partial<Record<EngineId, string | null>>;
}
export const BASE_RULE_KEYS: readonly (keyof Omit<RoleRules, 'startFallback'>)[] = ['frequency', 'reviewRounds', 'allowWrite', 'mainApplies', 'allowedTargets', 'notes', 'delegationAccounts'];
export const RULE_KEYS: readonly (keyof RoleRules)[] = [...BASE_RULE_KEYS, 'startFallback'];
export const NOTES_MAX = 2000;

export type PresetId = 'save' | 'balanced' | 'best' | 'lair-dev';
export const PRESET_IDS: readonly PresetId[] = ['save', 'balanced', 'best', 'lair-dev'];

/** Policy stored at global, project or session scope. Only specified fields belong to this layer. */
export interface RolePolicy {
  /** Last applied preset for display only. Manual edits set it to custom. */
  preset?: PresetId | 'custom';
  roles: Partial<Record<RoleId, RoleEntry>>;
  /** Sending null for startFallback on save clears this scope's value. */
  rules: Partial<Omit<RoleRules, 'startFallback'>> & { startFallback?: boolean | null };
}

export type PolicyLayer = 'app' | 'global' | 'project' | 'session';
export interface ResolvedSlot { target: RoleTarget; source: PolicyLayer }
export interface ResolvedRole { use: RoleUse; useSource: PolicyLayer; targets: ResolvedSlot[] }
export interface ResolvedPolicy {
  /** Indicates a saved layer for display only. Execution and text are unaffected. */
  active: boolean;
  roles: Record<RoleId, ResolvedRole>;
  rules: RoleRules;
  ruleSources: Record<keyof RoleRules, PolicyLayer>;
  /** Layer setting each engine's default delegation account, including explicit null overrides. Keys match rules.delegationAccounts. */
  accountSources: Partial<Record<EngineId, PolicyLayer>>;
}

export interface PolicyLayers { global?: RolePolicy | null; project?: RolePolicy | null; session?: RolePolicy | null }

/** App defaults (layer 'app'). */
export const APP_RULES: RoleRules = { frequency: 'normal', reviewRounds: 0, allowWrite: true, mainApplies: true, allowedTargets: 'all', notes: '', delegationAccounts: {} };

/** Model tier inferred from the name and labeled as an estimate in the UI. */
export const MODEL_TIERS = ['cheap', 'mid', 'strong'] as const;
export type ModelTier = typeof MODEL_TIERS[number];
/** Per-role preset with tier, effort level and examples. Templates leave the model open. */
export interface PresetSlot {
  tier: ModelTier;
  effort?: 'low' | 'medium' | 'high';
  /** Fill only if an available model on this engine contains pattern in its name. Unused by the general development preset. */
  example?: { engine: EngineId; pattern: string };
  /** Choose the second option from a different engine than the first. */
  otherEngine?: boolean;
}
export interface PresetRole { use: RoleUse; first?: PresetSlot; second?: PresetSlot }
/** Presets omit allowed targets to preserve lower-layer values. */
export interface PresetDef { roles: Record<RoleId, PresetRole>; rules: Omit<RoleRules, 'allowedTargets'> }

const main: PresetRole = { use: 'main' };
const off: PresetRole = { use: 'off' };
/** Extra rule marker for newly selected development presets. Engine rules-text localizes it to the instruction language. Keep 'lair-dev' for saved policies. */
export const DEV_RULES_MARKER = 'dev-rules';

export const PRESETS: Record<PresetId, PresetDef> = {
  save: {
    roles: {
      research: { use: 'delegate', first: { tier: 'cheap', effort: 'low' }, second: { tier: 'cheap', effort: 'low', otherEngine: true } },
      design: main,
      screen: main,
      implement: { use: 'delegate', first: { tier: 'mid', effort: 'medium' } },
      verify: { use: 'delegate', first: { tier: 'cheap', effort: 'low' } },
      review: main,
      chores: { use: 'delegate', first: { tier: 'cheap', effort: 'low' } },
      debate: off, docs: off, translate: off,
    },
    rules: { frequency: 'low', reviewRounds: 0, allowWrite: true, mainApplies: true, notes: '' },
  },
  balanced: {
    roles: {
      research: { use: 'delegate', first: { tier: 'cheap', effort: 'low' }, second: { tier: 'mid', effort: 'medium', otherEngine: true } },
      design: main,
      screen: main,
      implement: { use: 'delegate', first: { tier: 'mid', effort: 'medium' } },
      verify: { use: 'delegate', first: { tier: 'mid', effort: 'medium' } },
      review: { use: 'delegate', first: { tier: 'strong', effort: 'high' } },
      chores: { use: 'delegate', first: { tier: 'cheap', effort: 'low' } },
      debate: off, docs: off, translate: off,
    },
    rules: { frequency: 'normal', reviewRounds: 1, allowWrite: true, mainApplies: true, notes: '' },
  },
  best: {
    roles: {
      research: { use: 'delegate', first: { tier: 'mid', effort: 'medium' } },
      design: main,
      screen: main,
      implement: { use: 'delegate', first: { tier: 'strong', effort: 'high' } },
      verify: { use: 'delegate', first: { tier: 'mid', effort: 'high' } },
      review: { use: 'delegate', first: { tier: 'strong', effort: 'high' }, second: { tier: 'strong', effort: 'high', otherEngine: true } },
      chores: { use: 'delegate', first: { tier: 'cheap', effort: 'low' } },
      debate: { use: 'delegate', first: { tier: 'strong', effort: 'high' }, second: { tier: 'strong', effort: 'high', otherEngine: true } },
      docs: off, translate: off,
    },
    rules: { frequency: 'normal', reviewRounds: 2, allowWrite: true, mainApplies: true, notes: '' },
  },
  // General development preset. Keep 'lair-dev' for compatibility. notes stores only a marker and the UI supplies localized rules.
  'lair-dev': {
    roles: {
      research: { use: 'delegate', first: { tier: 'cheap' } },
      design: main,
      screen: main,
      implement: { use: 'delegate', first: { tier: 'mid', effort: 'medium' } },
      verify: { use: 'delegate', first: { tier: 'mid', effort: 'medium' } },
      review: { use: 'delegate', first: { tier: 'strong', effort: 'high' } },
      chores: { use: 'delegate', first: { tier: 'cheap', effort: 'low' } },
      debate: { use: 'delegate', first: { tier: 'strong', effort: 'high' } },
      docs: off, translate: off,
    },
    rules: { frequency: 'normal', reviewRounds: 2, allowWrite: true, mainApplies: true, notes: DEV_RULES_MARKER },
  },
};

/** Available preset candidate from the engine's default account model list, assembled by the UI. */
export interface AvailableModel { engine: EngineId; model: string; efforts?: string[]; modes: WorkerModeId[] }
