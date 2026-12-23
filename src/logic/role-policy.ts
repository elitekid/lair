import type { EngineId } from '../shared/core-types';
import { RULE_KEYS, type AvailableModel, type PolicyLayers, type PresetId, type ResolvedPolicy, type RolePolicy } from '../shared/role-policy';
import { resolvePolicy as resolveBasePolicy, fillPreset as fillBasePreset } from './role-policy-core';

/** A layer specifying only startup handoff leaves role policy disabled. */
function roleLayer(policy: RolePolicy | null | undefined): RolePolicy | null | undefined {
  if (policy?.rules?.startFallback == null || Object.keys(policy.roles ?? {}).length) return policy;
  return RULE_KEYS.some(key => key !== 'startFallback' && policy.rules[key] !== undefined) ? policy : undefined;
}

export function resolvePolicy(layers: PolicyLayers, appStartFallback?: boolean, mainEngine?: EngineId): ResolvedPolicy {
  const resolved = resolveBasePolicy({
    global: roleLayer(layers.global), project: roleLayer(layers.project), session: roleLayer(layers.session),
  }, mainEngine);
  const session = layers.session?.rules?.startFallback;
  const project = layers.project?.rules?.startFallback;
  const startFallback = session ?? project ?? appStartFallback;
  if (startFallback !== undefined) {
    resolved.rules.startFallback = startFallback;
    resolved.ruleSources.startFallback = session != null ? 'session' : project != null ? 'project' : 'app';
  }
  return resolved;
}

export function fillPreset(id: PresetId, models: AvailableModel[], existing?: RolePolicy | null): RolePolicy {
  const preset = fillBasePreset(id, models, existing);
  const startFallback = existing?.rules.startFallback;
  if (startFallback != null) preset.rules.startFallback = startFallback;
  return preset;
}
