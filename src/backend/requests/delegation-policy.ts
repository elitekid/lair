// Delegation settings and role policy storage.
// delegationPolicyHandlers uses narrow service callbacks for settings, projects and delegation scripts without importing the service or runtime.
import { type Snapshot, type EngineId, COMMAND_CONSENT_VERSION, ACP_ENGINE_IDS, type Session, type Project, type AppRequest, type RolePolicyReadResult } from '../../shared/contracts';
import { DELEGATION_TEXT } from '../delegation/texts';
import type { AppSettings } from '../store';
import { shellScriptKey } from '../shell-delegation-check';
import { hash } from 'node:crypto';
import { WireError, wire } from '../../shared/i18n/wire';
import { markQuickSetup, policyModels } from '../settings-assistant';
import type { EngineInfo } from '../../shared/contracts';
import { TEMPORARY_UNAVAILABLE } from './common';
import { engineEnabledMap } from '../../logic/engines';
import { fillPreset, resolvePolicy } from '../../logic/role-policy';
import { ROLE_POLICY_MAX_BYTES, type RolePolicy } from '../../shared/role-policy';
import { assertEngineOn } from '../engine-switch';
import type { AppRequestHandlers } from './types';
import { alignOffset, fitSlice, offsetOf } from './ai-result';
import { redactProviderKeys } from '../provider-accounts';

/** Editable delegation settings. Saving global role policy also records the quick settings indicator. */
export type DelegationDraft = Pick<AppSettings, 'delegation' | 'quickSetup'>;

/** Call synchronous service-supplied arrow functions on demand and return values unchanged. */
export interface DelegationPolicyDeps {
  /** Current delegation and engine enablement settings. */
  settings(): Readonly<Pick<AppSettings, 'delegation' | 'engineEnabled' | 'quickSetup'>>;
  /** Replace in-memory settings only after store.saveSettings succeeds. */
  commitSettings(edit: (draft: DelegationDraft) => void): void;
  /** Whether engines[engine]?.runWorker supports delegation. */
  canRunWorker(engine: EngineId): boolean;
  /** Read a registered project via projects.get. */
  project(id: string): Project | undefined;
  /** Project inherited by an unassigned conversation via its workspace (policyProject). */
  inheritedProject(session: Session): Project | undefined;
  /** Call store.saveProject before projects.set. */
  commitProject(next: Project): void;
  /** Look up a conversation via sessions.get. */
  session(id: string): Session | undefined;
  /** Save a conversation via store.save. */
  saveSession(session: Session): void;
  /** Check store.isTemporary. */
  isTemporary(id: string): boolean;
  /** On delegation script name changes, call configureShellScripts then prepareShellDelegationGuard. */
  shellScriptsChanged(names: string[]): void;
  /** Notify via changed. */
  changed(sessionId?: string): void;
  /** Current snapshot for the conversation ID only. */
  snapshot(sessionId?: string): Snapshot;
}

/** Engines named in role policy targets and legacy first and second fields. */
function policyEngines(policy: RolePolicy | null | undefined): Set<EngineId> {
  const found = new Set<EngineId>();
  for (const entry of Object.values(policy?.roles ?? {})) {
    for (const target of [...(entry?.targets ?? []), entry?.first, entry?.second, ...Object.values(entry.byMainEngine ?? {}).flat()]) if (target?.engine) found.add(target.engine);
  }
  return found;
}

const acpEngines: readonly EngineId[] = ACP_ENGINE_IDS;

export function createDelegationPolicy(deps: DelegationPolicyDeps) {
  /** Delegation defaults to disabled with Claude Sonnet as the target. */
  function delegationSetting(): Snapshot['delegation'] {
    const saved = deps.settings().delegation;
    return { enabled: Boolean(saved?.enabled), engine: saved?.engine ?? 'claude', model: saved?.model ?? 'sonnet',
      ...(saved?.policy ? { policy: saved.policy } : {}), ...(saved?.policyInvalid ? { policyInvalid: true } : {}),
      ...(saved?.policyState ? { policyState: saved.policyState } : {}), // Send only state and omit policyRaw.
      ...(saved?.commandConsentVersion ? { commandConsentVersion: saved.commandConsentVersion } : {}),
      shellScripts: saved?.shellScripts ?? [],
      policyRevision: rolePolicyRevision('global') };
  }

  /**
   * Set delegation, target engine and model. The UI requests consent before enabling delegation. Record the first enable time as the consent time.
   * Only worker-capable engines qualify. Changing engines also requires a model.
   */
  function setDelegation(enabled: boolean, model: string | undefined, engine: EngineId | undefined, acceptCommandConsent?: number, shellScripts?: string[]): Snapshot {
    const current = delegationSetting();
    // Record the command delegation consent version only after explicit acceptance of the displayed terms.
    // Changing models or engines and opening settings do not renew consent. Accept consent only when enabling delegation.
    if (acceptCommandConsent !== undefined && (!enabled || acceptCommandConsent !== COMMAND_CONSENT_VERSION)) {
      throw new WireError(wire('wireWork.request.commandConsentInvalid'), '명령 위임 동의는 지금 문구 버전으로 위임을 켤 때만 받을 수 있어.');
    }
    // Preserve the retired default target for legacy compatibility and reject attempts to change it.
    if ((engine !== undefined && engine !== current.engine) || (model !== undefined && model !== current.model)) throw new WireError(wire('wireWork.delegation.targetRemoved'), DELEGATION_TEXT.refuse.ko.targetRemoved, 'delegation-target-removed');
    const target = current.engine;
    const consentedAt = enabled ? deps.settings().delegation?.consentedAt ?? new Date().toISOString() : deps.settings().delegation?.consentedAt;
    const commandConsentVersion = acceptCommandConsent ?? current.commandConsentVersion;
    // Update script names only when supplied. An empty array clears them. Trim names and keep the first per lowercase extensionless key.
    // Compute names before saving. Removing the field for empty names resolves to [] so the notification matches names.
    let names: string[] = [];
    if (shellScripts !== undefined) {
      const seen = new Set<string>();
      names = shellScripts.map(name => name.trim()).filter(name => {
        const key = shellScriptKey(name);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
    deps.commitSettings(draft => {
      draft.delegation = { ...draft.delegation, enabled, engine: target, model: model ?? current.model,
        ...(consentedAt ? { consentedAt } : {}), ...(commandConsentVersion ? { commandConsentVersion } : {}) };
      if (shellScripts !== undefined) {
        if (names.length) draft.delegation = { ...draft.delegation, shellScripts: names }; else delete draft.delegation.shellScripts;
      }
    });
    if (shellScripts !== undefined) deps.shellScriptsChanged(names);
    deps.changed();
    return deps.snapshot();
  }

  /** Resolve again at request preparation and execution. Skip UI revision generation. */
  function forSession(session: Session) {
    const saved = deps.settings().delegation;
    const project = deps.inheritedProject(session);
    return {
      enabled: Boolean(saved?.enabled),
      policyInvalid: saved?.policyInvalid === true || session.rolePolicyState === 'invalid' || project?.rolePolicyState === 'invalid',
      resolve: (engine: EngineId = session.engine ?? 'codex') => resolvePolicy({ global: saved?.policy, project: project?.rolePolicy, session: session.rolePolicy }, undefined, engine),
    };
  }

  function revisionPrefix(layer: 'global' | 'project' | 'session'): string {
    const saved = deps.settings().delegation;
    const base = [saved?.engine ?? 'claude', saved?.model ?? 'sonnet', saved?.policy, saved?.policyRaw, saved?.policyInvalid, saved?.policyState];
    return JSON.stringify([layer, base]).slice(0, -1) + ',';
  }

  function projectLayer(project?: Project & { rolePolicyRaw?: unknown }) {
    return project ? [project.id, project.rolePolicy, project.rolePolicyRaw, project.rolePolicyState] : null;
  }

  function revisionHash(prefix: string, own: unknown): string {
    return hash('sha256', prefix + JSON.stringify(own) + ']').slice(0, 32);
  }

  /** Share global policy serialization only while building one list. */
  function projectViewMapper() {
    const prefix = revisionPrefix('project');
    return (project: Project & { rolePolicyRaw?: unknown }): Project => {
      const { rolePolicyRaw, ...rest } = project;
      return { ...rest, rolePolicyRevision: revisionHash(prefix, projectLayer(project)) };
    };
  }

  /**
   * Opaque per-layer revision for comparing the displayed policy with current storage before saving. Use raw data only in the calculation.
   * Include the default target and global layer in every revision because all layers resolve against them.
   */
  /** Pass inherited when the caller already resolved an unassigned conversation's project to avoid scanning projects twice per view. */
  function rolePolicyRevision(layer: 'global' | 'project' | 'session', id?: string, inherited?: Project | null): string {
    let own: unknown = null;
    if (layer === 'project') {
      own = projectLayer(id ? deps.project(id) : undefined);
    } else if (layer === 'session') {
      const session = id ? deps.session(id) as (Session & { rolePolicyRaw?: unknown }) | undefined : undefined;
      // Include workspace inheritance in unassigned conversation revisions to detect draft conflicts when the project or policy changes.
      if (session) {
        const project = session.projectId ? deps.project(session.projectId)
          : inherited !== undefined ? inherited ?? undefined : deps.inheritedProject(session);
        own = [session.id, session.projectId, projectLayer(project), session.rolePolicy, session.rolePolicyRaw, session.rolePolicyState];
      }
    }
    return revisionHash(revisionPrefix(layer), own);
  }

  /** Cache the last policy JSON with registered keys masked. Reuse it for consecutive reads of the same scope and revision. */
  let lastRead: { key: string; text: string } | undefined;

  /**
   * Read only the stored policy and revision for the selected layer without writes or raw data.
   * Use set-role-policy errors for missing targets. Pass revision directly as expectedRevision.
   * unreadable covers only the requested global, project or conversation layer (rolePolicyState). Read inherited layers separately to detect corruption.
   * Return scope, revision and readability first. Page policy JSON from offset within the AI budget and provide nextOffset when needed.
   * Mask registered keys before slicing to catch keys spanning pages. Measure policyTotal, offset and nextOffset on masked text.
   */
  function readRolePolicy(request: Extract<AppRequest, { kind: 'role-policy-read' }>): RolePolicyReadResult {
    const from = offsetOf(request.offset);
    const result = (head: Pick<RolePolicyReadResult, 'scope' | 'projectId' | 'sessionId' | 'revision' | 'unreadable'>, policy: RolePolicy | null | undefined): RolePolicyReadResult => {
      let text: string | null = null;
      if (policy) {
        const key = JSON.stringify([head.scope, head.projectId ?? head.sessionId, head.revision]);
        if (lastRead?.key !== key) lastRead = { key, text: redactProviderKeys(JSON.stringify(policy)) };
        text = lastRead.text;
      }
      const total = text?.length ?? 0;
      const start = text ? alignOffset(text, from) : 0;
      const build = (body: string | null, end: number): RolePolicyReadResult => ({ ...head, policyTotal: total, offset: start, ...(end < total ? { nextOffset: end } : {}), policyJson: body });
      if (text === null) return build(null, 0);
      const { body, end } = fitSlice(text, start, build);
      return build(body, end);
    };
    if (request.scope === 'project') {
      const project = request.projectId ? deps.project(request.projectId) : undefined;
      if (!project) throw new WireError(wire('wireWork.projectFolders.noProject'), '프로젝트를 찾을 수 없어.');
      return result({ scope: 'project', projectId: project.id, revision: rolePolicyRevision('project', project.id),
        ...(project.rolePolicyState === 'invalid' ? { unreadable: true as const } : {}) }, project.rolePolicy);
    }
    if (request.scope === 'session') {
      const session = request.sessionId ? deps.session(request.sessionId) : undefined;
      if (!session) throw new WireError(wire('wireWork.request.sessionMissing'), '대화를 찾을 수 없어.');
      return result({ scope: 'session', sessionId: session.id, revision: rolePolicyRevision('session', session.id),
        ...(session.rolePolicyState === 'invalid' ? { unreadable: true as const } : {}) }, session.rolePolicy);
    }
    const setting = delegationSetting();
    return result({ scope: 'global', revision: setting.policyRevision ?? rolePolicyRevision('global'),
      ...(setting.policyInvalid === true ? { unreadable: true as const } : {}) }, setting.policy);
  }

  function setRolePolicy(request: Extract<AppRequest, { kind: 'set-role-policy' }>): Snapshot {
    // Validate target and revision before writing. Keep checks and writes synchronous to prevent interleaved saves.
    if (request.scope === 'project' && !(request.projectId && deps.project(request.projectId))) throw new WireError(wire('wireWork.projectFolders.noProject'), '프로젝트를 찾을 수 없어.');
    if (request.scope === 'session' && !(request.sessionId && deps.session(request.sessionId))) throw new WireError(wire('wireWork.request.sessionMissing'), '대화를 찾을 수 없어.');
    if (request.expectedRevision !== undefined
      && request.expectedRevision !== rolePolicyRevision(request.scope, request.scope === 'project' ? request.projectId : request.scope === 'session' ? request.sessionId : undefined)) {
      throw new WireError(wire('wireWork.request.policyConflict'), '다른 화면이나 기기에서 이 위임 정책이 바뀌었어. 새로 읽은 내용을 확인한 뒤 다시 저장해 줘.');
    }
    // Reject newly targeted disabled engines. Allow previously listed engines when editing other fields in the same layer.
    const before = request.scope === 'global' ? deps.settings().delegation?.policy : request.scope === 'project' ? deps.project(request.projectId ?? '')?.rolePolicy : deps.session(request.sessionId ?? '')?.rolePolicy;
    let policy = request.policy;
    if (request.scope !== 'global' && policy) {
      const { startFallback, ...rules } = policy.rules;
      const keptFallback = startFallback === undefined ? before?.rules.startFallback : startFallback;
      if (keptFallback != null) policy = { ...policy, rules: { ...rules, startFallback: keptFallback } };
      else if (startFallback === null) {
        policy = before || Object.keys(policy.roles).length || Object.keys(rules).length ? { ...policy, rules } : null;
      }
      if (startFallback === undefined && keptFallback != null
        && Buffer.byteLength(JSON.stringify(policy), 'utf8') > ROLE_POLICY_MAX_BYTES) {
        throw new WireError(wire('wireWork.request.policyTooLarge', { kb: ROLE_POLICY_MAX_BYTES / 1024 }));
      }
    }
    const kept = policyEngines(before);
    const enabled = engineEnabledMap(deps.settings().engineEnabled);
    for (const engine of policyEngines(request.policy)) if (!kept.has(engine)) assertEngineOn(engine, enabled);
    if (request.scope === 'global') {
      deps.commitSettings(draft => {
        const delegation = { ...(draft.delegation ?? { enabled: false, engine: 'claude' as const, model: 'sonnet' }) };
        if (request.policy === null) delete delegation.policy; else delegation.policy = request.policy;
        delete delegation.policyInvalid; delete delegation.policyRaw; delete delegation.policyState; // Only explicit saves and clears overwrite raw policy.
        draft.delegation = delegation;
        markQuickSetup(draft, 'delegation-preset');
      });
    } else if (request.scope === 'project') {
      const project = request.projectId ? deps.project(request.projectId) : undefined;
      if (!project) throw new Error('프로젝트를 찾을 수 없습니다.');
      const next: Project & { rolePolicyRaw?: unknown } = { ...project };
      if (policy === null) delete next.rolePolicy; else next.rolePolicy = policy;
      delete next.rolePolicyRaw; delete next.rolePolicyState;
      deps.commitProject(next);
    } else {
      const session = request.sessionId ? deps.session(request.sessionId) : undefined;
      if (!session) throw new Error('대화를 찾을 수 없습니다.');
      if (session.temporary || deps.isTemporary(session.id)) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
      const next: Session & { rolePolicyRaw?: unknown } = { ...session };
      if (policy === null) delete next.rolePolicy; else next.rolePolicy = policy;
      delete next.rolePolicyRaw; delete next.rolePolicyState;
      deps.saveSession(next);
      const live: Session & { rolePolicyRaw?: unknown } = session;
      if (policy === null) delete live.rolePolicy; else live.rolePolicy = policy;
      delete live.rolePolicyRaw; delete live.rolePolicyState;
    }
    deps.changed();
    return deps.snapshot(request.scope === 'session' ? request.sessionId : undefined);
  }

  /**
   * Seed balanced role defaults from the first engine login. Delegation stays off without consentedAt until the person turns it on.
   * Apply only during unfinished or deferred firstRun onboarding. Upgrades preserve settings for users who completed onboarding.
   * Preserve any saved delegation field, including explicit disabling, as with a quick settings preset selection.
   * Later logins preserve user edits. commandConsentVersion requires separate explicit consent.
   * Return immediately unless ready. Use only ready engines' models and read views after all checks pass.
   */
  function applyFirstLoginDefaults(engine: EngineId, ready: boolean, firstRun: boolean, views: () => Record<EngineId, EngineInfo>): void {
    if (!ready || acpEngines.includes(engine) || !firstRun) return;
    const settings = deps.settings();
    if (settings.delegation || settings.quickSetup?.answered?.includes('delegation-preset')) return;
    const all = views();
    const models = policyModels(all, engineEnabledMap(settings.engineEnabled))
      .filter(item => !acpEngines.includes(item.engine) && all[item.engine].state === 'ready' && deps.canRunWorker(item.engine));
    if (!models.length) return;
    const policy = fillPreset('balanced', models, null);
    // If any delegated role lacks a target, wait for a model list refresh instead of saving an incomplete policy from fallback lists.
    if (Object.values(policy.roles).some(entry => entry?.use === 'delegate' && !entry.targets?.length)) return;
    const lead = policy.roles.implement?.targets?.[0];
    deps.commitSettings(draft => {
      if (draft.delegation) return; // Preserve a user choice made just before saving.
      draft.delegation = { enabled: false, engine: lead?.engine ?? 'claude', model: lead?.model ?? 'sonnet', policy };
      markQuickSetup(draft, 'delegation-preset');
    });
    deps.changed();
  }

  return { forSession, setting: delegationSetting, projectViewMapper, revision: rolePolicyRevision, setDelegation, setRolePolicy, readRolePolicy, applyFirstLoginDefaults };
}

export type DelegationPolicy = ReturnType<typeof createDelegationPolicy>;

export type DelegationPolicyKind = 'set-role-policy' | 'role-policy-read' | 'set-delegation';

/** Three request handlers for delegation settings and role policies. */
export function delegationPolicyHandlers(x: DelegationPolicy): AppRequestHandlers<DelegationPolicyKind> {
  return {
    'set-role-policy': request => x.setRolePolicy(request),
    'role-policy-read': request => x.readRolePolicy(request),
    'set-delegation': request => x.setDelegation(request.enabled, request.model, request.engine, request.acceptCommandConsent, request.shellScripts),
  };
}
