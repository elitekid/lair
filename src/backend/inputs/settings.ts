// Validate 22 settings requests. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { SCHEDULE_MODEL_TIERS } from '../../shared/schedules';
import { AUTO_COMPACT_LEGACY, ENGINE_IDS, type AppRequest, type AutoCompactTokens, type EngineId, type RecoveryStep } from '../../shared/contracts';
import { RECOVERY_ORDER_MAX } from '../../shared/recovery-types';
import { COMPUTER_USE_CHOICES, COMPUTER_USE_ENGINES, type ComputerUseChoice, type ComputerUseEngine } from '../../shared/computer-use';
import { ANSWER_LANGUAGE_SETTINGS, type AnswerLanguageSetting } from '../../shared/engine-text';
import { EMPTY_PANE_OPENS, type EmptyPaneOpen } from '../../shared/requests/view-options';
import { SHELL_SCRIPT_MAX, SHELL_SCRIPT_NAME } from '../../shared/delegation-types';
import { WireError, wire } from '../../shared/i18n/wire';
import { BUDGET_UNIT_RANGE, type BudgetLimits } from '../../shared/request-budget';
import { ROLE_POLICY_MAX_BYTES } from '../../shared/role-policy';
import { SUB_SESSION_LIMITS, SUB_SESSION_UNLIMITED, type SubSessionRunning } from '../../shared/sub-session-types';
import { validAccountId } from '../accounts';
import { autoCompactFromPhone } from '../context-cap';
import { autoCompactTokensSchema } from './auto-compact';
import { normalizeLocalProviderSettings } from '../local-providers';
import { readRolePolicy } from '../store';
import { RELEASE_VERSION_PATTERN } from '../release-notes-state';
import { approvalModeSchema, BY_MAX, engineSchema, fits, idSchema, modelSchema, optionalAccountSchema, optionalEffortSchema, pathTextSchema, plainObjectSchema, validEffort, validId, validModel, type InputReaders } from './common';

type SettingsInputKind = 'open-settings-assistant' | 'settings-proposal' | 'quick-setup' | 'check-local-providers' | 'set-local-providers'
  | 'set-role-policy' | 'role-policy-read' | 'new-chat-default-read' | 'set-delegation'
  | 'set-notifications' | 'set-app-actions' | 'set-computer-use' | 'set-output-folder' | 'set-save-locations' | 'set-answer-language' | 'set-answer-detail' | 'set-view-options' | 'set-auto-compact'
  | 'set-new-chat-default' | 'set-engine-enabled' | 'set-engine-auto-update' | 'set-new-chat-approval' | 'set-approval-consent'
  | 'first-run' | 'set-recovery' | 'recovery-read' |'set-sub-session-running' | 'set-request-budget'
  | 'release-notes-seen' | 'set-release-notes-after-update';

const booleanSchema = v.boolean();
const answerLanguageSchema = v.picklist(ANSWER_LANGUAGE_SETTINGS);

const openSettingsAssistantSchema = v.object({ fromSessionId: v.optional(idSchema) });

// Check length, entries and duplicates in order. Use every to skip sparse holes instead of v.array.
const proposalItemsSchema = v.custom<number[]>(value => Array.isArray(value) && value.length >= 1 && value.length <= 12
  && value.every(i => Number.isInteger(i) && i >= 0 && i < 12) && new Set(value).size === value.length);
const settingsProposalSchema = v.object({
  sessionId: idSchema,
  proposalId: idSchema,
  action: v.picklist(['apply', 'revert', 'decline']),
  items: v.optional(proposalItemsSchema),
  by: v.optional(v.pipe(v.string(), v.maxLength(BY_MAX))),
  remoteDevice: v.optional(v.picklist(['phone', 'other'])),
});

const quickSetupSkipSchema = v.optional(v.boolean());
const QUICK_SETUP_KEYS = ['workStyle', 'engine', 'delegationPreset', 'remote', 'answerLanguage'];
const quickSetupAnswersSchema = v.object({
  workStyle: v.optional(v.picklist(['review', 'autonomous'])),
  delegationPreset: v.optional(v.picklist(['none', 'save', 'balanced', 'best', 'lair-dev'])),
  remote: v.optional(booleanSchema),
  answerLanguage: v.optional(answerLanguageSchema),
});


const shellScriptsSchema = v.custom<string[]>(value => Array.isArray(value) && value.length <= SHELL_SCRIPT_MAX
  && value.every(item => typeof item === 'string' && SHELL_SCRIPT_NAME.test(item)));
const setDelegationSchema = v.object({
  enabled: booleanSchema,
  model: v.optional(modelSchema),
  engine: v.optional(engineSchema),
  shellScripts: v.optional(shellScriptsSchema),
});

const setNotificationsSchema = v.object({ os: booleanSchema });
const enabledSchema = v.object({ enabled: booleanSchema });
const setComputerUseSchema = v.object({ engine: v.picklist(COMPUTER_USE_ENGINES), choice: v.picklist(COMPUTER_USE_CHOICES) });
const saveRootSchema = v.optional(v.nullable(pathTextSchema));
const saveLocationsSchema = v.object({ outputRoot: saveRootSchema, worktreeRoot: saveRootSchema });
const setAnswerLanguageSchema = v.object({ value: answerLanguageSchema });
// Deprecated request: accept any string so older views and phones get no error.
const setAnswerDetailSchema = v.object({ value: v.string() });
// Update only supplied view fields. The reader requires at least one.
const setViewOptionsSchema = v.object({
  changeMarks: v.optional(booleanSchema),
  tokenUsage: v.optional(booleanSchema),
  emptyPaneOpen: v.optional(v.picklist(EMPTY_PANE_OPENS)),
});
const subSessionRunningSchema = v.union([v.literal(SUB_SESSION_UNLIMITED), v.pipe(v.number(), v.integer(), v.minValue(SUB_SESSION_LIMITS.runningMin), v.maxValue(SUB_SESSION_LIMITS.runningMax))]);
const setSubSessionRunningSchema = v.object({ limit: subSessionRunningSchema });
/** The one check of a concurrent sub-chat choice, shared with settings comparison. */
export const isSubSessionRunning = (value: unknown): value is SubSessionRunning => v.is(subSessionRunningSchema, value);
// Each request budget batch setting requires an integer within its policy range.
const budgetUnitSchema = (key: keyof BudgetLimits) => v.pipe(v.number(), v.integer(), v.minValue(BUDGET_UNIT_RANGE[key].min), v.maxValue(BUDGET_UNIT_RANGE[key].max));
const setRequestBudgetSchema = v.object({
  limits: v.nullable(v.object({ timeMinutes: budgetUnitSchema('timeMinutes'), delegations: budgetUnitSchema('delegations'), commands: budgetUnitSchema('commands'),
    reviews: budgetUnitSchema('reviews'), checks: budgetUnitSchema('checks') })),
});
const releaseNotesSeenSchema = v.object({ version: v.pipe(v.string(), v.regex(RELEASE_VERSION_PATTERN)) });
const setAutoCompactSchema = v.object({ tokens: v.nullable(autoCompactTokensSchema) });
const setAutoCompactPhoneSchema = v.object({ percent: v.nullable(v.picklist(AUTO_COMPACT_LEGACY.map(([percent]) => percent))) });
const scheduleDefaultSchema = v.strictObject({
  engine: v.optional(engineSchema),
  any: v.optional(v.picklist(SCHEDULE_MODEL_TIERS)),
});
const setNewChatDefaultSchema = v.object({
  engine: engineSchema,
  model: modelSchema,
  account: optionalAccountSchema,
  scheduleDefault: v.optional(v.nullable(scheduleDefaultSchema)),
  effort: optionalEffortSchema,
  effortStrict: v.optional(v.literal(true)),
  speed: v.optional(v.nullable(v.custom<string>(validEffort))),
});
const setEngineEnabledSchema = v.object({ engine: engineSchema, enabled: booleanSchema });
// Update only supplied automatic update fields. The reader requires on or a complete engine and enabled pair.
const setEngineAutoUpdateSchema = v.object({ on: v.optional(booleanSchema), engine: v.optional(engineSchema), enabled: v.optional(booleanSchema) });
const setNewChatApprovalSchema =v.object({ approval: approvalModeSchema });
const offsetSchema = v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)));

type RolePolicyTarget = { scope: 'global' } | { scope: 'project'; projectId: string } | { scope: 'session'; sessionId: string };

/** Resolve set-role-policy and role-policy-read scopes. Require projectId for project and sessionId for session. Return undefined for callers to reject invalid inputs. */
function rolePolicyTarget(r: Readonly<Record<string, unknown>>): RolePolicyTarget | undefined {
  if (r.scope === 'global') return { scope: 'global' };
  if (r.scope === 'project' && validId(r.projectId)) return { scope: 'project', projectId: r.projectId as string };
  if (r.scope === 'session' && validId(r.sessionId)) return { scope: 'session', sessionId: r.sessionId as string };
  return undefined;
}

// First-run actions have distinct fields. Check go, trust, finish, skip and route in order.
const firstRunGoSchema = v.object({ action: v.literal('go'), step: v.picklist([1, 2, 3]), engine: v.optional(engineSchema) });
const firstRunTrustSchema = v.object({ action: v.literal('trust'), path: pathTextSchema });
const firstRunSkipSchema = v.object({ action: v.literal('skip'), later: v.optional(v.literal(true)) });
const firstRunRouteSchema = v.object({ action: v.literal('route'), route: v.nullable(v.picklist(['local', 'remote'])) });

// For recovery order, check length before entries using every to skip holes. Accept arrays as object entries.
const recoveryOrderSchema = v.custom<RecoveryStep[]>(value => Array.isArray(value) && value.length <= RECOVERY_ORDER_MAX
  && value.every(step => step && typeof step === 'object' && ENGINE_IDS.includes((step as RecoveryStep).engine) && validModel((step as RecoveryStep).model)
    && ((step as RecoveryStep).account === undefined || validAccountId((step as RecoveryStep).account))));
// All partial update fields are optional. order replaces the list and orderAdd/orderRemove edit rows. The handler checks combinations.
const recoveryShapeSchema = v.object({
  autoResume: v.optional(v.boolean()),
  onLimit: v.optional(v.picklist(['stop', 'wait', 'fallback'])),
  overloadFallback: v.optional(v.boolean()),
  startFallback: v.optional(v.boolean()), // Omission preserves the setting. False disables it.
  chatAccountSwitch: v.optional(v.boolean()),
  order: v.optional(recoveryOrderSchema),
  orderAdd: v.optional(recoveryOrderSchema),
  orderRemove: v.optional(v.pipe(v.array(v.object({ engine: v.picklist(ENGINE_IDS), model: v.pipe(v.string(), v.minLength(1), v.maxLength(200)) })), v.maxLength(RECOVERY_ORDER_MAX))), // Allow model names up to the storage read limit of 200 characters for removal.
});
const setRecoverySchema = v.object({
  recovery: v.custom<Record<string, unknown>>(value => fits(plainObjectSchema, value) && fits(recoveryShapeSchema, value)),
});

export const SETTINGS_INPUTS = {
  // Accept only required value shapes for setup helpers and questionnaires.
  'open-settings-assistant': r => {
    if (!fits(openSettingsAssistantSchema, r)) return undefined;
    return { kind: 'open-settings-assistant', ...(r.fromSessionId ? { fromSessionId: r.fromSessionId as string } : {}) };
  },
  'settings-proposal': r => {
    if (!fits(settingsProposalSchema, r)) return undefined;
    if (r.action === 'apply' && r.items === undefined) return undefined;
    return { kind: 'settings-proposal', sessionId: r.sessionId as string, proposalId: r.proposalId as string,
      action: r.action as 'apply' | 'revert' | 'decline', ...(r.items ? { items: r.items as number[] } : {}),
      ...(typeof r.by === 'string' ? { by: r.by } : {}), ...(r.remoteDevice ? { remoteDevice: r.remoteDevice as 'phone' | 'other' } : {}) };
  },
  'check-local-providers': () => ({ kind: 'check-local-providers' }),
  'set-local-providers': r => {
    if (r.providers === undefined) throw new WireError(wire('wireWork.request.providersMissing'), '로컬 모델 공급처 목록을 확인하세요.');
    return { kind: 'set-local-providers', providers: normalizeLocalProviderSettings(r.providers) };
  },
  'quick-setup': (r, input) => {
    if (!fits(quickSetupSkipSchema, r.skip)) return undefined;
    const answers = r.answers;
    if (answers !== undefined && (!answers || typeof answers !== 'object' || Array.isArray(answers))) throw new WireError(wire('wireWork.request.answersInvalid'), '질문지 답을 확인해 줘.');
    const a = (answers ?? {}) as Record<string, unknown>;
    // Check engine list state after shape validation. All invalid answers share one rejection.
    if (Object.keys(a).some(key => !QUICK_SETUP_KEYS.includes(key)) || !fits(quickSetupAnswersSchema, a)
      || (a.engine !== undefined && !input.visibleEngineIds().includes(a.engine as EngineId))) throw new WireError(wire('wireWork.request.answersInvalid'), '질문지 답을 확인해 줘.');
    return { kind: 'quick-setup', ...(r.skip !== undefined ? { skip: r.skip as boolean } : {}), ...(typeof r.by === 'string' ? { by: r.by.slice(0, BY_MAX).replace(/[\uD800-\uDBFF]$/, '') } : {}),
      ...(answers !== undefined ? { answers: a as NonNullable<Extract<AppRequest, { kind: 'quick-setup' }>['answers']> } : {}) };
  },
  'set-role-policy': r => {
    // Limit request size instead of count. Reject oversized requests because the loader also preserves full input.
    if (r.policy && Buffer.byteLength(JSON.stringify(r.policy), 'utf8') > ROLE_POLICY_MAX_BYTES) throw new WireError(wire('wireWork.request.policyTooLarge', { kb: ROLE_POLICY_MAX_BYTES / 1024 }), `위임 정책이 너무 커(최대 ${ROLE_POLICY_MAX_BYTES / 1024}KB).`);
    const policy = r.policy === null ? null : readRolePolicy(r.policy, true);
    if (!policy && policy !== null) throw new WireError(wire('wireWork.request.policyShape'), '위임 정책의 형식이 올바르지 않아.');
    if (r.expectedRevision !== undefined && (typeof r.expectedRevision !== 'string' || r.expectedRevision.length > 128)) throw new WireError(wire('wireWork.request.policyShape'), '위임 정책의 형식이 올바르지 않아.');
    const expected = typeof r.expectedRevision === 'string' ? { expectedRevision: r.expectedRevision } : {};
    const target = rolePolicyTarget(r);
    // Keep the existing policyScope rejection key for storage because baseline values record it.
    if (!target) throw new WireError(wire('wireWork.request.policyScope'), '위임 정책을 저장할 범위가 올바르지 않아.');
    // For projects and conversations, omission preserves, booleans override and null inherits.
    if (target.scope === 'global' && policy?.rules.startFallback !== undefined) throw new WireError(wire('wireWork.request.policyShape'));
    return { kind: 'set-role-policy', ...target, policy, ...expected };
  },
  // Reuse rolePolicyTarget from set-role-policy. Reads omit policy bodies and use offset to resume reading policy JSON.
  'role-policy-read': r => {
    const target = rolePolicyTarget(r);
    if (!target) throw new WireError(wire('wireWork.request.policyTarget'), '위임 정책의 범위가 올바르지 않아.');
    if (!fits(offsetSchema, r.offset)) return undefined;
    return { kind: 'role-policy-read', ...target, ...(r.offset !== undefined ? { offset: r.offset as number } : {}) };
  },
  'new-chat-default-read': () => ({ kind: 'new-chat-default-read' }),
  'set-delegation': r => {
    if (!fits(setDelegationSchema, r)) return undefined;
    return { kind: 'set-delegation', enabled: r.enabled as boolean, ...(r.model !== undefined ? { model: r.model as string } : {}),
      ...(r.engine !== undefined ? { engine: r.engine as EngineId } : {}),
      ...(r.shellScripts !== undefined ? { shellScripts: r.shellScripts as string[] } : {}),
      ...(typeof r.acceptCommandConsent === 'number' && Number.isInteger(r.acceptCommandConsent) ? { acceptCommandConsent: r.acceptCommandConsent } : {}) };
  },
  'set-notifications': r => {
    if (!fits(setNotificationsSchema, r)) return undefined;
    return { kind: 'set-notifications', os: r.os as boolean };
  },
  'set-app-actions': r => {
    if (!fits(enabledSchema, r)) return undefined;
    return { kind: 'set-app-actions', enabled: r.enabled as boolean };
  },
  'set-computer-use': r => {
    if (!fits(setComputerUseSchema, r)) return undefined;
    return { kind: 'set-computer-use', engine: r.engine as ComputerUseEngine, choice: r.choice as ComputerUseChoice };
  },
  'set-output-folder': r => {
    if (!fits(enabledSchema, r)) return undefined;
    return { kind: 'set-output-folder', enabled: r.enabled as boolean };
  },
  'set-save-locations': r => {
    if (!fits(saveLocationsSchema, r)) return undefined;
    return { kind: 'set-save-locations', ...(r.outputRoot !== undefined ? { outputRoot: r.outputRoot as string | null } : {}), ...(r.worktreeRoot !== undefined ? { worktreeRoot: r.worktreeRoot as string | null } : {}) };
  },
  'release-notes-seen': r => {
    if (!fits(releaseNotesSeenSchema, r)) return undefined;
    return { kind: 'release-notes-seen', version: r.version as string };
  },
  'set-release-notes-after-update': r => {
    if (!fits(enabledSchema, r)) return undefined;
    return { kind: 'set-release-notes-after-update', enabled: r.enabled as boolean };
  },
  'set-answer-language': r => {
    if (!fits(setAnswerLanguageSchema, r)) return undefined;
    return { kind: 'set-answer-language', value: r.value as AnswerLanguageSetting };
  },
  'set-answer-detail': r => {
    if (!fits(setAnswerDetailSchema, r)) return undefined;
    return { kind: 'set-answer-detail', value: r.value as string };
  },
  'set-view-options': r => {
    if (!fits(setViewOptionsSchema, r) || (r.changeMarks === undefined && r.tokenUsage === undefined && r.emptyPaneOpen === undefined)) return undefined;
    return { kind: 'set-view-options', ...(r.changeMarks !== undefined ? { changeMarks: r.changeMarks as boolean } : {}),
      ...(r.tokenUsage !== undefined ? { tokenUsage: r.tokenUsage as boolean } : {}),
      ...(r.emptyPaneOpen !== undefined ? { emptyPaneOpen: r.emptyPaneOpen as EmptyPaneOpen } : {}) };
  },
  'set-auto-compact': r => {
    if (fits(setAutoCompactSchema, r)) return { kind: 'set-auto-compact', tokens: r.tokens as AutoCompactTokens | null };
    // The phone sends legacy percent values 50 and 70. context-cap.ts handles conversion.
    if (fits(setAutoCompactPhoneSchema, r)) return { kind: 'set-auto-compact', tokens: autoCompactFromPhone(r.percent as number | null) };
    return undefined;
  },
  'set-new-chat-default': r => {
    const parsed = v.safeParse(setNewChatDefaultSchema, r);
    if (!parsed.success || (parsed.output.scheduleDefault?.engine && parsed.output.scheduleDefault.any)) return undefined;
    return { kind: 'set-new-chat-default', ...parsed.output };
  },
  'set-engine-enabled': r => {
    if (!fits(setEngineEnabledSchema, r)) return undefined;
    return { kind: 'set-engine-enabled', engine: r.engine as EngineId, enabled: r.enabled as boolean };
  },
  'set-engine-auto-update': r => {
    const pair = r.engine !== undefined && r.enabled !== undefined;
    if (!fits(setEngineAutoUpdateSchema, r) || (r.engine === undefined) !== (r.enabled === undefined) || (r.on === undefined) === !pair) return undefined;
    return { kind: 'set-engine-auto-update', ...(r.on !== undefined ? { on: r.on as boolean } : {}),
      ...(pair ? { engine: r.engine as EngineId, enabled: r.enabled as boolean } : {}) };
  },
  'set-new-chat-approval': r => {
    if (!fits(setNewChatApprovalSchema, r)) return undefined;
    return { kind: 'set-new-chat-approval', approval: r.approval as 'ask' | 'workspace' | 'full', ...(r.consent === true ? { consent: true } : {}), ...(r.applyAll === true ? { applyAll: true } : {}), ...(typeof r.by === 'string' ? { by: r.by.slice(0, BY_MAX).replace(/[\uD800-\uDBFF]$/, '') } : {}) };
  },
  'set-approval-consent': r => ({ kind: 'set-approval-consent', ...(typeof r.on === 'boolean' ? { on: r.on } : {}), ...(typeof r.by === 'string' ? { by: r.by.slice(0, BY_MAX).replace(/[\uD800-\uDBFF]$/, '') } : {}) }),
  'set-sub-session-running': r => {
    if (!fits(setSubSessionRunningSchema, r)) return undefined;
    return { kind: 'set-sub-session-running', limit: r.limit as SubSessionRunning };
  },
  'set-request-budget': r => {
    if (!fits(setRequestBudgetSchema, r)) return undefined;
    if (r.limits === null) return { kind: 'set-request-budget', limits: null };
    const { timeMinutes, delegations, commands, reviews, checks } = r.limits as BudgetLimits;
    return { kind: 'set-request-budget', limits: { timeMinutes, delegations, commands, reviews, checks } };
  },
  // Resume after interruption.
  'set-recovery': r => {
    if (!fits(setRecoverySchema, r)) return undefined;
    const value = r.recovery as Record<string, unknown>;
    const line = (step: RecoveryStep) => ({ engine: step.engine, model: step.model, ...(step.account !== undefined ? { account: step.account } : {}) });
    return { kind: 'set-recovery', recovery: {
      ...(typeof value.autoResume === 'boolean' ? { autoResume: value.autoResume } : {}),
      ...(value.onLimit !== undefined ? { onLimit: value.onLimit as 'stop' | 'wait' | 'fallback' } : {}),
      ...(typeof value.overloadFallback === 'boolean' ? { overloadFallback: value.overloadFallback } : {}),
      ...(typeof value.startFallback === 'boolean' ? { startFallback: value.startFallback } : {}),
      ...(typeof value.chatAccountSwitch === 'boolean' ? { chatAccountSwitch: value.chatAccountSwitch } : {}),
      ...(value.order !== undefined ? { order: (value.order as RecoveryStep[]).map(line) } : {}),
      ...(value.orderAdd !== undefined ? { orderAdd: (value.orderAdd as RecoveryStep[]).map(line) } : {}),
      ...(value.orderRemove !== undefined ? { orderRemove: (value.orderRemove as Array<{ engine: EngineId; model: string }>).map(gone => ({ engine: gone.engine, model: gone.model })) } : {}),
    } };
  },
  'recovery-read': () => ({ kind: 'recovery-read' }),
  'first-run': r => {
    if (fits(firstRunGoSchema, r)) return { kind: 'first-run', action: 'go', step: r.step as 1 | 2 | 3, ...(r.engine ? { engine: r.engine as EngineId } : {}) };
    if (fits(firstRunTrustSchema, r)) return { kind: 'first-run', action: 'trust', path: r.path as string };
    if (r.action === 'finish') return { kind: 'first-run', action: 'finish' };
    if (r.action === 'terms') return { kind: 'first-run', action: 'terms' };
    if (fits(firstRunSkipSchema, r)) return { kind: 'first-run', action: 'skip', ...(r.later ? { later: true as const } : {}) };
    if (fits(firstRunRouteSchema, r)) return { kind: 'first-run', action: 'route', route: r.route as 'local' | 'remote' | null };
    return undefined;
  },
} satisfies InputReaders<SettingsInputKind>;
