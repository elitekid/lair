// Prepend delegation rules to app context once per request only when the caller attaches delegate.
// Always use ResolvedPolicy. Ignore policy.active so unsaved policy produces identical text.
import type { EngineId } from '../../shared/core-types';
import { ENGINE_IDS, ENGINE_LABELS } from '../../shared/contracts';
import { isAcpEngine } from '../../logic/engines';
import { FOLLOWUP_LIMIT } from '../../shared/delegation-types';
import { engineText, type InstructionLanguage } from '../../shared/engine-text';
import { roleDefaultMode } from '../../logic/role-policy-core';
import { DEV_RULES_MARKER, ROLE_IDS, type ResolvedPolicy, type RoleId, type RoleTarget, type WorkerModeId } from '../../shared/role-policy';
import type { WorkerCapabilities } from '../../shared/worker-capabilities';
import { abilityLine, effectiveCapabilities } from './capabilities';
import { DELEGATION_TEXT } from './texts';
import { targetAccountId } from '../role-policy-resolve';
import { appToolName } from '../app-tool-names';

/**
 * Match adapter filtering to determine whether delegate is available on this request.
 * ACP engines (opencode, kiro, qwen) require HTTP MCP support in initialize. Pass provisional rules via appToolsContext for acp/engine.ts to use only on attachment.
 * Exclude temporary conversations because callers omit app tools for every engine.
 */
export function delegateOffered(input: { engine: EngineId; temporary?: boolean }): boolean {
  if (input.temporary) return false;
  if (input.engine === 'claude' || input.engine === 'grok' || input.engine === 'agy') return true;
  if (input.engine === 'codex') return true;
  // ACP support depends on initialize. Prepare appToolsContext for use only when the adapter attaches app tools.
  if (isAcpEngine(input.engine)) return true;
  return false;
}

export function screenAvailable(appActions: boolean): boolean {
  return appActions;
}

type WorkerModes = (id: EngineId, target?: RoleTarget, delegation?: Partial<Record<EngineId, string | null>>) => readonly WorkerModeId[] | undefined;

export function activeWorkerModes(accounts: () => ReadonlyMap<EngineId, string[]>, modes: WorkerModes, main?: { engine: EngineId; account?: string }): WorkerModes {
  let active: ReadonlyMap<EngineId, string[]> | undefined;
  return (id, target, delegation) => {
    active ??= accounts();
    const account = targetAccountId(target ?? { engine: id, model: '' }, main, delegation);
    return active.get(id)?.includes(account ?? 'default') ? modes(id) : undefined;
  };
}

/**
 * Build the prefix only for engines receiving delegate among their app tools. Skip policyInvalid conversations.
 * Only resolve policy and assemble text using supplied values without a service object.
 */
export function requestRulesBlock(input: { appTools: { name: string }[] | undefined; requestEngine?: EngineId; temporary?: boolean; policyInvalid: boolean;
  main?: { engine: EngineId; model: string; effort?: string }; resolve: (engine: EngineId) => ResolvedPolicy; language: InstructionLanguage; speedLabel?: SpeedLabel;
  /** Supported worker modes from EngineCapabilities.workerModes, matching ai_targets. */
  workerModesOf?: WorkerModes }): string | undefined {
  const { main, requestEngine } = input;
  if (!main || !requestEngine || input.policyInvalid || !input.appTools?.some(tool => tool.name === 'delegate')) return undefined;
  if (!delegateOffered({ engine: requestEngine, temporary: input.temporary })) return undefined;
  return delegationRulesBlock({ policy: input.resolve(requestEngine),
    screen: screenAvailable(input.appTools.some(tool => tool.name === 'run_app_action')), main, language: input.language, capabilitiesOf: effectiveCapabilities, engine: requestEngine, ...(input.speedLabel ? { speedLabel: input.speedLabel } : {}), ...(input.workerModesOf ? { workerModesOf: input.workerModesOf } : {}) });
}

/** Look up speed labels in the target account's model list, returning undefined on misses. Include policy delegation account defaults for resolution. */
type SpeedLabel = (target: RoleTarget, delegationAccounts: Partial<Record<EngineId, string | null>> | undefined) => string | undefined;

/** Show engine label, model, effort and speed, omitting account and empty fields. */
function targetLabel(engine: EngineId, model: string, effort?: string, speed?: string): string {
  const base = [ENGINE_LABELS[engine], model, effort].filter(Boolean).join(' ');
  return speed ? `${base} · ${speed}` : base;
}

export function delegationRulesBlock(input: {
  policy: ResolvedPolicy;
  main: { engine: EngineId; model: string; effort?: string };
  language: InstructionLanguage;
  capabilitiesOf: (engine: EngineId, mode: WorkerModeId) => WorkerCapabilities;
  /** Use the request engine or selected main engine to choose tool call names. */
  engine?: EngineId;
  speedLabel?: SpeedLabel;
  screen?: boolean;
  workerModesOf?: WorkerModes;
}): string {
  const { policy, main, language } = input;
  const readerEngine = input.engine ?? main.engine;
  const text = engineText(DELEGATION_TEXT.rules, language);
  const rolesWith = (use: string): RoleId[] => ROLE_IDS.filter(role => policy.roles[role].use === use && (role !== 'screen' || input.screen !== false));
  const names = text.names;
  const named = (use: string): string => rolesWith(use).map(role => `${role}: ${names[role]}`).join(', ') || text.none;

  // Resolve each role target, defaulting to the main selection. Retain engine and label for matching capability lines.
  const delegated = rolesWith('delegate').flatMap(role => {
    const configured = policy.roles[role].targets;
    const targets = configured.filter(({ target }) => !input.workerModesOf || input.workerModesOf(target.engine, target, policy.rules.delegationAccounts) !== undefined);
    if (!targets.length && (configured.length || input.workerModesOf && !input.workerModesOf(main.engine, undefined, policy.rules.delegationAccounts))) return [];
    const first = targets[0]?.target;
    const engine = first?.engine ?? main.engine;
    const label = first ? targetLabel(first.engine, first.model, first.effort, first.speed ? input.speedLabel?.(first, policy.rules.delegationAccounts) ?? first.speed : undefined) : targetLabel(main.engine, main.model, main.effort);
    const shown = first ? label + (targets.length > 1 ? text.more(targets.length - 1) : '') : text.auto(label);
    return { role, engine, workerLabel: targetLabel(engine, first ? first.model : main.model), line: `- ${text.roleTarget(role, names[role], shown)}`, mode: roleDefaultMode(role) };
  });

  const lines = [
    text.head,
    text.frequency[policy.rules.frequency],
    text.contractHow,
    text.receiveHow(appToolName(readerEngine, 'delegate')),
    text.followupHow(FOLLOWUP_LIMIT, appToolName(readerEngine, 'delegate')),
    delegated.length ? `${text.delegateRoles}:\n${delegated.map(item => item.line).join('\n')}` : `${text.delegateRoles}: ${text.none}`,
    `${text.mainRoles}: ${named('main')}`,
    `${text.offRoles}: ${named('off')}`,
    `${text.reviewRounds}: ${policy.rules.reviewRounds} (${text.reviewRoundsMeaning(policy.rules.reviewRounds)})`,
    `${text.writeDelegation}: ${policy.rules.allowWrite ? text.allow : text.deny}`,
  ];
  if (delegated.some(item => item.role === 'screen')) lines.push(engineText(DELEGATION_TEXT.screen, language).guide);
  lines.push(text.mainApplies(appToolName(readerEngine, 'apply_delegation')));
  if (policy.rules.notes) lines.push(`${text.userRules}: ${policy.rules.notes === 'lair-dev' ? text.lairDevRules : policy.rules.notes === DEV_RULES_MARKER ? text.devRules : policy.rules.notes}`);
  if (policy.rules.allowedTargets !== 'all') lines.push(text.targetsLimited);

  // Group modes sharing engine, model label and capabilities on one line.
  const merged = new Map<string, { label: string; modes: WorkerModeId[]; caps: WorkerCapabilities }>();
  for (const item of delegated) {
    if (item.role === 'screen') continue;
    const caps = input.capabilitiesOf(item.engine, item.mode);
    const key = `${item.workerLabel}\n${JSON.stringify(caps)}`;
    const entry = merged.get(key);
    if (!entry) merged.set(key, { label: item.workerLabel, modes: [item.mode], caps });
    else if (!entry.modes.includes(item.mode)) entry.modes.push(item.mode);
  }
  if (merged.size) {
    lines.push(`${text.workers}:`);
    for (const entry of merged.values()) lines.push(`- ${abilityLine(entry, language)}`);
  }
  // List supported modes per allowed engine including those outside role targets. Omit write when forbidden.
  const modeNames = engineText(DELEGATION_TEXT.ability, language).modeNames;
  const allowed = policy.rules.allowedTargets;
  const engineLines = input.workerModesOf ? ENGINE_IDS.flatMap(engine => {
    if (allowed !== 'all' && !allowed.some(matcher => matcher.engine === engine)) return [];
    const modes = (input.workerModesOf!(engine, undefined, policy.rules.delegationAccounts) ?? []).filter(mode => mode !== 'write' || policy.rules.allowWrite);
    return modes.length ? [`- ${ENGINE_LABELS[engine]}: ${modes.map(mode => modeNames[mode]).join(', ')}`] : [];
  }) : [];
  if (engineLines.length) lines.push(`${text.engineModes}:`, ...engineLines);
  return lines.join('\n');
}
