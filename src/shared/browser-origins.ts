// Shared types and constants for external browser URL approvals and allowlist management. Keep logic and user-facing copy elsewhere.
// Used by approval types, response requests, input and restore validation and the UI. Included in the remote contract fingerprint.

// src/remote/phone-contract.ts defines scopes, risk categories and approval actions. Re-export generated schedule-lists.ts values and derive types here.
import { BROWSER_ACTION_RISKS, BROWSER_APPROVAL_OPS, BROWSER_ORIGIN_SCOPES } from './schedule-lists';
export { BROWSER_ACTION_RISKS, BROWSER_APPROVAL_OPS, BROWSER_ORIGIN_SCOPES };

/** External URL scope for one request, one site in this project or all sites in this project. */
export type BrowserOriginScope = typeof BROWSER_ORIGIN_SCOPES[number];

/**
 * Desktop classifies risk before external page clicks, keystrokes, submissions and dialog acceptance.
 * Prompt conservatively for unknown risk. Reuse origin scopes. once applies once and project suppresses future prompts for this category on this site in this project.
 */
export type BrowserActionRisk = typeof BROWSER_ACTION_RISKS[number];
/**
 * Approval modes for risky actions.
 * ask always prompts, site skips prompts only for remembered sites and allow permits all without prompting.
 */
export const BROWSER_RISK_MODES = ['ask', 'site', 'allow'] as const;
export type BrowserRiskMode = typeof BROWSER_RISK_MODES[number];
/** Per-category runtime defaults when no auto-approval rule matches. */
export const BROWSER_RISK_MODE_DEFAULTS: Readonly<Record<BrowserActionRisk, BrowserRiskMode>> = {
  payment: 'allow', delete: 'site', send: 'site', account: 'ask', submit: 'site', upload: 'site', unknown: 'ask', credential: 'ask',
};
/** Per-category approval modes for browser execution. */
export type BrowserRiskModes = Partial<Record<BrowserActionRisk, BrowserRiskMode>>;

/**
 * Agent actions requiring approval. Action types, storage validation and backend guards share this table.
 * fill-login uses saved logins, fill-code uses two-factor codes and fill-profile fills names, contacts and addresses. All use credential risk.
 */
export type BrowserApprovalOp = typeof BROWSER_APPROVAL_OPS[number];

/**
 * Profile field types shared by storage, fill plans and approval cards. Use only user-entered full names (name), never combine first and last names.
 * country is a two-letter ISO 3166-1 code. Join address-line1 and address-line2 for street-address fields.
 */
export const BROWSER_PROFILE_KINDS = ['name', 'given-name', 'family-name', 'organization', 'email', 'tel', 'country', 'postal-code', 'address-level1', 'address-level2', 'address-line1', 'address-line2'] as const;
export type BrowserProfileKind = typeof BROWSER_PROFILE_KINDS[number];
/** named indicates a section-* marker whose raw name stays off the approval card. none indicates no section marker. */
export const BROWSER_FILL_SECTIONS = ['shipping', 'billing', 'named', 'none'] as const;
export type BrowserFillSection = typeof BROWSER_FILL_SECTIONS[number];
/** Shared storage, planning and approval limits for fields per fill, profile count and field value lengths (street for address lines). */
export const BROWSER_FILL_LIMITS = { fields: 30, profiles: 20, label: 40, value: 200, street: 500 } as const;
/**
 * Structured fill approval data includes only predefined types, counts and section categories. Exclude raw page field names, labels and option text.
 * part is login, code or profile. kinds lists profile field types only for profile, count gives the field count and section identifies the target section type.
 */
export interface BrowserApprovalFill { part: 'login' | 'code' | 'profile'; kinds: BrowserProfileKind[]; count: number; section?: BrowserFillSection;
  /** Profile number in browser_profiles (1 through BROWSER_FILL_LIMITS.profiles). Identifies the profile without exposing labels or values. */
  index?: number }

/** Allowlist request. folder is an absolute registered project, chat working directory or worktree path. origin uses scheme://host[:port]. */
export type BrowserOriginsRequest =
  | { kind: 'browser-origins'; folder: string; action: 'list' }
  | { kind: 'browser-origins'; folder: string; action: 'remove'; origin: string }
  /** Remove one risky action from the list of actions allowed without prompting again. Humans only. */
  | { kind: 'browser-origins'; folder: string; action: 'remove-grant'; origin: string; risk: BrowserActionRisk }
  /**
   * Allow one blocked origin once or for this project. Desktop main derives values from the tab and active attempt. The AI app gate restricts this to users.
   * folder opened the tab. sessionId, turnId and attemptId identify the active attempt using it.
   */
  | { kind: 'browser-origins'; folder: string; action: 'allow-blocked'; origin: string; scope: BrowserAllowBlockedScope; sessionId: string; turnId: string; attemptId: string };

/** Allow blocked navigation once or for this site in this project. */
export type BrowserAllowBlockedScope = 'once' | 'project';

/**
 * projectOrigins lists all saved project entries and attemptOrigins lists one-time origins for this attempt.
 * effectiveScope reports the applied scope, falling back to once if saving to the project fails.
 */
export interface BrowserAllowBlockedResult { projectOrigins: string[]; attemptOrigins: string[]; effectiveScope: BrowserAllowBlockedScope }

/** Allowlist results list site origins in creation order. */
export type BrowserOriginsResult = { origins: string[];
  /** Only present for allow-blocked results. */
  allowed?: BrowserAllowBlockedResult;
  /** Remembered project risk approvals by origin and category in creation order. Absent for older peers. */
  grants?: Array<{ origin: string; risk: BrowserActionRisk }> };

/** Local browser storage defaults to per-project isolation or can be shared across projects. Switching returns busy during agent browser calls. */
export type BrowserStorageMode = 'project' | 'shared';
export type BrowserStorageSwitch = { ok: true } | { ok: false; reason: 'busy' };
