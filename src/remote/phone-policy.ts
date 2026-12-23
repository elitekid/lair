// Translate policy.get and policy.set calls from phone.ts.
// Reuse resolvePolicy in logic/role-policy for inherited and effective policies and delegation-policy for revisions and pre-save checks.
// Get reads and writes through PolicyHost to avoid a circular import with phone.ts.
import * as v from 'valibot';
import { RolePolicy, ResolvedPolicy, type PolicyScope } from './phone-contract';
import { resolvePolicy } from '../logic/role-policy';
import type { PolicyLayers, ResolvedPolicy as PcResolved, RolePolicy as PcPolicy } from '../shared/role-policy';
import { wireOf } from '../shared/i18n/wire';
import type { Snapshot, EngineId } from '../shared/contracts';
import type { RemoteMeta, RemoteOpen, RemoteRows } from './shared';

type Json = Record<string, unknown>;
type LayerName = 'global' | 'project' | 'session';
type ReadState = 'retired' | 'unknown' | 'invalid' | undefined;

/** Layer read reason codes from phone-contract POLICY_TEXT_*. */
const UNREADABLE = 'policy-unreadable';
const MISMATCH = 'policy-mismatch';
/** Placeholder for unavailable revisions. Editing is disabled, so the phone never sends it back. */
const NO_REVISION = 'unavailable';
/** Wire key thrown on a save revision mismatch by setRolePolicy in backend/requests/delegation-policy.ts. */
const CONFLICT_KEY = 'wireWork.request.policyConflict';

export interface PolicyHost {
  /** Global layer from remote-meta. */
  meta(): Promise<RemoteMeta>;
  /** Project layer from projects in remote-rows. */
  rows(): Promise<RemoteRows>;
  /** Session layer from remote-open. */
  open(sessionId: string): Promise<RemoteOpen>;
  /** Should this error, such as device revocation or refusal, propagate unchanged instead of marking a layer unreadable? */
  fatal(error: unknown): boolean;
  notFound(kind: 'project' | 'session'): Error;
  conflict(): Error;
  /** Whether this device can edit. Read-only devices see editing disabled. */
  canChange(): boolean;
  /** The PC checks expectedRevision immediately before saving in set-role-policy. */
  save(fields: Json): Promise<Snapshot>;
}

export type PolicySetArgs = (
  | { scope: 'global' }
  | { scope: 'project'; projectId: string }
  | { scope: 'session'; sessionId: string }
) & { policy: RolePolicy | null; expectedRevision: string };

interface Layer {
  /** Contract representation of PolicyLayerWire. */
  wire: Json;
  /** PC policy used for resolution. Meaningful only for readable layers. */
  pc: PcPolicy | null;
  ok: boolean;
  reason?: string;
}

const unavailable = (): Layer => ({ wire: { state: 'unavailable', reason: UNREADABLE }, pc: null, ok: false, reason: UNREADABLE });

/**
 * Convert a stored value to a layer. Mark discarded (retired or unknown), unreadable (invalid) and unsupported PC-only values
 * as invalid to prevent editing or replacing them with an empty policy.
 */
function layerOf(policy: PcPolicy | undefined, state: ReadState): Layer {
  if (state === 'invalid') return { wire: { state: 'invalid', reason: UNREADABLE }, pc: null, ok: false, reason: UNREADABLE };
  if (state) return { wire: { state: 'invalid', reason: MISMATCH }, pc: null, ok: false, reason: MISMATCH };
  if (policy === undefined || policy === null) return { wire: { state: 'ok', policy: null }, pc: null, ok: true };
  const parsed = v.safeParse(RolePolicy, policy);
  if (!parsed.success) return { wire: { state: 'invalid', reason: UNREADABLE }, pc: null, ok: false, reason: UNREADABLE };
  return { wire: { state: 'ok', policy: parsed.output }, pc: policy, ok: true };
}

/** Omit non-contract fields accountSources and rules.delegationAccounts. These are empty when all layers fit the contract. */
function wireResolved(resolved: PcResolved): Json {
  const rules = resolved.rules;
  const sources = resolved.ruleSources;
  const startFallback = rules.startFallback;
  return {
    active: resolved.active,
    roles: resolved.roles,
    rules: { frequency: rules.frequency, reviewRounds: rules.reviewRounds, allowWrite: rules.allowWrite, mainApplies: rules.mainApplies, allowedTargets: rules.allowedTargets, notes: rules.notes, ...(startFallback !== undefined ? { startFallback } : {}) },
    ruleSources: { frequency: sources.frequency, reviewRounds: sources.reviewRounds, allowWrite: sources.allowWrite, mainApplies: sources.mainApplies, allowedTargets: sources.allowedTargets, notes: sources.notes, ...(startFallback !== undefined ? { startFallback: sources.startFallback } : {}) },
  };
}

/** Resolve layers with the PC resolver. Return unavailable if any layer is unreadable. */
function resolution(order: Array<[LayerName, Layer]>, appStartFallback?: boolean, mainEngine?: EngineId): Json {
  if (order.some(([, layer]) => !layer.ok)) return { state: 'unavailable', reason: UNREADABLE };
  const layers: PolicyLayers = {};
  for (const [name, layer] of order) layers[name] = layer.pc;
  const value = wireResolved(resolvePolicy(layers, appStartFallback, mainEngine));
  return v.safeParse(ResolvedPolicy, value).success ? { state: 'ok', value } : { state: 'unavailable', reason: UNREADABLE };
}

/** Propagate errors such as device revocation. Other failures return undefined for this layer. */
async function soft<T>(host: PolicyHost, work: () => Promise<T>): Promise<T | undefined> {
  try { return await work(); }
  catch (error) { if (host.fatal(error)) throw error; return undefined; }
}

/**
 * policy.get includes global for all scopes, project for projects and applicable sessions, and session for sessions only.
 * The PC revision for the target scope covers underlying layers. Read the revision-bearing result first, then the other layers.
 * Displayed values may be newer than the revision, but stale values cannot be saved with a newer revision. Mismatches conflict on save.
 */
export async function policyGet(target: PolicyScope, host: PolicyHost): Promise<Json> {
  let projectId: string | null = target.scope === 'project' ? target.projectId : null;
  let session: RemoteOpen['state']['session'] = null;
  if (target.scope === 'session') {
    const open = await host.open(target.sessionId);
    if (!open.state.session || !open.row) throw host.notFound('session');
    session = open.state.session;
    projectId = session.projectId ?? session.policyProjectId ?? null;
  }
  const rows = projectId === null ? undefined : await soft(host, () => host.rows());
  const meta = await soft(host, () => host.meta());

  const globalSetting = meta?.settings.delegation;
  const appStartFallback = meta?.settings.recovery?.startFallback;
  const global = globalSetting ? layerOf(globalSetting.policy, globalSetting.policyInvalid ? 'invalid' : globalSetting.policyState) : unavailable();
  let project: Layer | undefined;
  let projectRevision: string | undefined;
  if (projectId !== null) {
    const projects = rows?.projects;
    if (!projects) project = unavailable();
    else {
      const found = projects.find(item => item.id === projectId);
      if (!found && target.scope === 'project') throw host.notFound('project');
      project = found ? layerOf(found.rolePolicy, found.rolePolicyState) : layerOf(undefined, undefined);
      projectRevision = found?.rolePolicyRevision;
    }
  }
  const own = session ? layerOf(session.rolePolicy, session.rolePolicyState) : undefined;

  const layers: Json = { global: global.wire, ...(project ? { project: project.wire } : {}), ...(own ? { session: own.wire } : {}) };
  const parents: Array<[LayerName, Layer]> = target.scope === 'global' ? [] : [['global', global], ...(project && target.scope === 'session' ? [['project', project] as [LayerName, Layer]] : [])];
  const all: Array<[LayerName, Layer]> = [...parents, ...(target.scope === 'global' ? [['global', global] as [LayerName, Layer]] : target.scope === 'project' && project ? [['project', project] as [LayerName, Layer]] : own ? [['session', own] as [LayerName, Layer]] : [])];
  const blocked = all.find(([, layer]) => !layer.ok)?.[1];
  const revision = (target.scope === 'global' ? globalSetting?.policyRevision : target.scope === 'project' ? projectRevision : session?.rolePolicyRevision) ?? NO_REVISION;
  const editable = blocked === undefined && revision !== NO_REVISION && host.canChange();
  return {
    target,
    projectId,
    layers,
    inherited: resolution(parents, appStartFallback, session?.engine),
    effective: resolution(all, appStartFallback, session?.engine),
    editable,
    ...(blocked?.reason ? { reason: blocked.reason } : {}),
    revision,
  };
}

/**
 * policy.set uses set-role-policy. The PC checks expectedRevision synchronously just before saving and reports conflict on mismatch.
 * A null policy removes the layer. Return the post-save revision. The PC's changed handler notifies the UI and other phones.
 */
export async function policySet(args: PolicySetArgs, host: PolicyHost): Promise<Json> {
  const target: PolicyScope = args.scope === 'global' ? { scope: 'global' } : args.scope === 'project' ? { scope: 'project', projectId: args.projectId } : { scope: 'session', sessionId: args.sessionId };
  if (args.scope === 'project') {
    const wanted = args.projectId;
    const projects = (await host.rows()).projects;
    if (!projects?.some(item => item.id === wanted)) throw host.notFound('project');
  } else if (args.scope === 'session') {
    const open = await host.open(args.sessionId);
    if (!open.state.session || !open.row) throw host.notFound('session');
  }
  const fields: Json = { scope: args.scope, policy: args.policy, expectedRevision: args.expectedRevision,
    ...(args.scope === 'project' ? { projectId: args.projectId } : {}), ...(args.scope === 'session' ? { sessionId: args.sessionId } : {}) };
  let snapshot: Snapshot;
  try { snapshot = await host.save(fields); }
  catch (error) {
    if (wireOf(error)?.key === CONFLICT_KEY) throw host.conflict();
    throw error;
  }
  // Read the new revision from the returned UI state, fetching it again if missing.
  const ownerId = args.scope === 'project' ? args.projectId : args.scope === 'session' ? args.sessionId : undefined;
  const scoped = args.scope === 'project' ? snapshot.projects?.find(item => item.id === ownerId)
    : args.scope === 'session' && snapshot.session?.id === ownerId ? snapshot.session : undefined;
  const saved = args.scope === 'global' ? snapshot.delegation?.policyRevision : scoped?.rolePolicyRevision;
  const revision = saved ?? String((await policyGet(target, host)).revision);
  const startFallback = scoped?.rolePolicy?.rules.startFallback;
  const stored = args.policy && typeof startFallback === 'boolean'
    ? { ...args.policy, rules: { ...args.policy.rules, startFallback } } : args.policy;
  return { target, stored, appliesFrom: 'next-request', revision };
}
