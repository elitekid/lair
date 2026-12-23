/**
 * Merge role delegation policies and populate presets. Types, constants and preset data live in shared.
 */
import type { EngineId } from '../shared/core-types';
import {
  APP_RULES, BASE_RULE_KEYS, OPTIONAL_ROLES, PRESETS, ROLE_IDS, RULE_KEYS,
  type AvailableModel, type LayerSlots, type ModelTier, type PolicyLayer, type PolicyLayers, type PresetId, type PresetSlot,
  type ResolvedPolicy, type ResolvedRole, type ResolvedSlot, type RoleEntry, type RoleId, type RolePolicy, type RoleRules, type RoleTarget, type RoleUse, type WorkerModeId,
} from '../shared/role-policy';

/**
 * Merge layers top-down, preserving empty slots until final list conversion. Shared by runtime resolvePolicy and editor conversions.
 * A layer with targets replaces all slots. Legacy fields alone override only slots 0 and 1.
 */
export function mergeRoleSlots<T>(base: readonly T[], layers: readonly LayerSlots<T>[]): T[] {
  let slots: (T | null)[] = [...base];
  for (const layer of layers) {
    if (layer.targets !== undefined) { slots = [...(layer.targets ?? [])]; continue; }
    if (layer.first !== undefined) slots[0] = layer.first;
    if (layer.second !== undefined) slots[1] = layer.second;
  }
  for (let index = 0; index < slots.length; index++) slots[index] ??= null;
  return Array.from(slots).filter((slot): slot is T => slot !== null && slot !== undefined);
}

/** The app layer assigns design and execution checks to the main agent, disables optional roles and delegates the rest. The editor allows delegating checks because Claude and Codex workers can run approved commands. */
export function appUse(role: RoleId): RoleUse {
  if (OPTIONAL_ROLES.has(role)) return 'off';
  return role === 'design' || role === 'verify' || role === 'screen' ? 'main' : 'delegate';
}

/** Default mode when only the role is specified. */
export function roleDefaultMode(role: RoleId): WorkerModeId {
  if (role === 'implement') return 'write';
  // verify defaults to read-only review. Execution requires explicit 'check' mode.
  if (role === 'chores' || role === 'docs' || role === 'translate') return 'generate';
  return 'research';
}

/**
 * Apply three layers in order over app defaults. Empty app targets select the main agent's engine, account, model and effort automatically.
 * Override use and targets independently per role, replacing targets as a whole. null clears a value at that layer.
 */
export function resolvePolicy(layers: PolicyLayers, mainEngine?: EngineId): ResolvedPolicy {
  const order: [PolicyLayer, RolePolicy | null | undefined][] = [['global', layers.global], ['project', layers.project], ['session', layers.session]];
  // Default delegation accounts alone do not enable role policy. Empty policies still enable it for compatibility.
  const active = order.some(([, policy]) => Boolean(policy) && !accountsOnly(policy!));
  const roles = {} as Record<RoleId, ResolvedRole>;
  for (const role of ROLE_IDS) {
    const resolved: ResolvedRole = { use: appUse(role), useSource: 'app', targets: [] };
    // Inherit use independently. Clone only target slots surviving the last list replacement.
    let targets: readonly RoleTarget[] = [];
    let source: PolicyLayer = 'app';
    let legacy: LayerSlots<ResolvedSlot>[] | undefined;
    for (const [layer, policy] of order) {
      const entry = policy?.roles?.[role];
      if (!entry) continue;
      if (entry.use !== undefined) { resolved.use = entry.use; resolved.useSource = layer; }
      const specific = mainEngine && entry.byMainEngine?.[mainEngine];
      const selected = specific === undefined ? entry.targets : specific;
      if (selected !== undefined) {
        targets = selected ?? [];
        source = layer;
        legacy = undefined;
      } else if (entry.first !== undefined || entry.second !== undefined) {
        (legacy ??= []).push({
          first: entry.first && { target: entry.first, source: layer },
          second: entry.second && { target: entry.second, source: layer },
        });
      }
    }
    if (legacy) {
      resolved.targets = mergeRoleSlots(targets.map(target => ({ target, source })), legacy);
      for (const slot of resolved.targets) slot.target = { ...slot.target };
    } else {
      resolved.targets = targets.map(target => ({ target: { ...target }, source }));
    }
    roles[role] = resolved;
  }
  const rules = { ...APP_RULES };
  const ruleSources = Object.fromEntries(RULE_KEYS.map(key => [key, 'app'])) as Record<keyof RoleRules, PolicyLayer>;
  // Override default delegation accounts per engine in a fresh map to preserve the originals.
  const delegationAccounts: Partial<Record<EngineId, string | null>> = {};
  const accountSources: Partial<Record<EngineId, PolicyLayer>> = {};
  for (const [layer, policy] of order) {
    for (const key of BASE_RULE_KEYS) {
      const value = policy?.rules?.[key];
      if (value === undefined || key === 'mainApplies') continue;
      if (key === 'delegationAccounts') {
        for (const [engine, account] of Object.entries(value as Record<string, string | null | undefined>)) {
          if (account === undefined) continue;
          delegationAccounts[engine as EngineId] = account;
          accountSources[engine as EngineId] = layer;
          ruleSources.delegationAccounts = layer;
        }
        continue;
      }
      (rules as unknown as Record<string, unknown>)[key] = Array.isArray(value) ? value.map(item => ({ ...item })) : value;
      ruleSources[key] = layer;
    }
  }
  rules.delegationAccounts = delegationAccounts;
  return { active, roles, rules, ruleSources, accountSources };
}

/** Does this layer specify only default delegation accounts? Completely empty policies retain their enabled behavior. */
function accountsOnly(policy: RolePolicy): boolean {
  const rules = policy.rules ?? {};
  if (rules.delegationAccounts === undefined) return false;
  if (Object.keys(policy.roles ?? {}).length) return false;
  return !BASE_RULE_KEYS.some(key => key !== 'delegationAccounts' && rules[key] !== undefined);
}

/** Model tier from the shared MODEL_TIERS. */
export function tierOf(model: string): ModelTier {
  const name = model.toLowerCase();
  if (/haiku|luna|mini|flash|fast|terra|small|lite/.test(name)) return 'cheap';
  if (/opus|fable|astra|ultra|max/.test(name)) return 'strong';
  return 'mid';
}


/** Map the effort level to a value advertised by the model. Leave it unset if none are advertised. */
export function pickEffort(level: 'low' | 'medium' | 'high' | undefined, efforts: string[] | undefined): string | undefined {
  if (!level || !efforts?.length) return undefined;
  if (efforts.includes(level)) return level;
  if (level === 'low') return efforts[0];
  if (level === 'high') return efforts[efforts.length - 1];
  return efforts[Math.floor(efforts.length / 2)];
}

/** Fill a preset slot with an eligible model. Return undefined if none match so the UI can indicate unavailability. */
export function fillSlot(slot: PresetSlot, mode: WorkerModeId, models: AvailableModel[], avoidEngine?: EngineId): RoleTarget | undefined {
  const usable = models.filter(item => item.modes.includes(mode) && (!slot.otherEngine || item.engine !== avoidEngine));
  const example = slot.example
    ? usable.find(item => item.engine === slot.example?.engine && item.model.toLowerCase().includes(slot.example.pattern)) : undefined;
  const chosen = example ?? usable.find(item => tierOf(item.model) === slot.tier)
    ?? (slot.tier === 'cheap' ? usable.find(item => tierOf(item.model) === 'mid') : undefined)
    ?? (slot.tier === 'strong' ? usable.find(item => tierOf(item.model) === 'mid') : undefined);
  if (!chosen) return undefined;
  const effort = pickEffort(slot.effort, chosen.efforts);
  return { engine: chosen.engine, model: chosen.model, ...(effort ? { effort } : {}) };
}

/** Populate a draft for preview before saving. The UI localizes DEV_RULES_MARKER ('dev-rules') in notes. Saved policies may still contain the legacy 'lair-dev' marker. */
export function fillPreset(id: PresetId, models: AvailableModel[], existing?: RolePolicy | null): RolePolicy {
  const def = PRESETS[id];
  const roles: Partial<Record<RoleId, RoleEntry>> = {};
  for (const role of ROLE_IDS) {
    const item = def.roles[role];
    const mode = roleDefaultMode(role);
    const first = item.first ? fillSlot(item.first, mode, models) : undefined;
    const second = item.second ? fillSlot(item.second, mode, models, first?.engine) : undefined;
    const targets = [first, second].filter((target): target is RoleTarget => Boolean(target));
    const byMainEngine = existing?.roles[role]?.byMainEngine;
    roles[role] = { use: item.use, targets: item.use === 'delegate' && targets.length ? targets : null,
      ...(byMainEngine ? { byMainEngine: structuredClone(byMainEngine) } : {}) };
  }
  // Presets omit allowed targets and default delegation accounts, so preserve copies of the layer's existing values.
  const rules: Partial<RoleRules> = { ...def.rules };
  const kept = existing?.rules;
  if (kept?.allowedTargets !== undefined) rules.allowedTargets = kept.allowedTargets === 'all' ? 'all' : kept.allowedTargets.map(item => ({ ...item }));
  if (kept?.delegationAccounts !== undefined) rules.delegationAccounts = { ...kept.delegationAccounts };
  return { preset: id, roles, rules };
}
