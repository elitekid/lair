// Settings assistant and quick setup handle context, targets, model views, tools, catalog context, proposals, recovery and session creation.
// Access service state only via narrow deps without service or runtime imports. settingsHelperHandlers dispatches requests with service callbacks for validation, session creation and account status.
import { autoCompactOfRequest } from '../context-cap';
import { type SettingsProposalItem, type Session, type EngineId, type EngineInfo, ENGINE_IDS, type Turn, type SettingsProposal, type AppRequest, type ApprovalMode, type AutoCompactTokens, type RecoveryPatch, type RecoverySettings, type Snapshot, ENGINE_LABELS, type Project } from '../../shared/contracts';
import { type SettingContext, readSetting, modelValues, settingValueAllowed, sameSetting, trimProposals, catalogText, policyModels, pendingQuickSetup, usableEngine, markQuickSetup, settingRisk, refreshDoneTopics, withoutScreenRole } from '../settings-assistant';
import { topicOfTurn, topicsOf } from '../../logic/settings-topics';
import { engineEnabledMap } from '../../logic/engines';
import type { EngineEnabled } from '../../shared/engine-release-data';
import { SETTINGS_TOPICS } from '../../shared/settings-topics';
import { SETTINGS, SETTING_IDS, isSettingId, NEW_CHAT_EFFORT_SEP, type SettingValue } from '../../shared/settings-catalog';
import type { AppTool } from '../engine-contract';
import { engineText, ENGINE_TEXT, type AnswerLanguageSetting, type InstructionLanguage } from '../../shared/engine-text';
import type { AnswerDetail } from '../../shared/requests/answer-detail';
import type { EmptyPaneOpen } from '../../shared/requests/view-options';
import { randomUUID } from 'node:crypto';
import type { RolePolicy, PresetId } from '../../shared/role-policy';
import { fillPreset } from '../../logic/role-policy-core';
import { hasOpenTurn } from '../turn-facts';
import type { AppSettings } from '../store';
import { message, TEMPORARY_UNAVAILABLE } from './common';
import { wire, WireError } from '../../shared/i18n/wire';
import { uiLanguage, setUiLanguage, languageFromPreferred } from '../../shared/i18n/core';
import { t as settingsAiText } from '../../shared/i18n/settings-ai';
import type { AppSettingRequests } from './app-settings';
import type { McpRequests } from './mcp';
import type { DelegationPolicy } from './delegation-policy';
import type { AppRequestHandlers } from './types';

/** Drop the third field from 'engine/model|effort|speed' and the separator for empty effort. Leave inputs without a third field unchanged. */
function withoutSpeedColumn(value: string): string {
  const [model, effort, speed] = value.split(NEW_CHAT_EFFORT_SEP);
  if (speed === undefined) return value;
  return effort ? `${model}${NEW_CHAT_EFFORT_SEP}${effort}` : model;
}

/** Settings fields read by the assistant and quick setup. The service passes settings directly. */
export type SettingsHelperView = Readonly<Pick<AppSettings, 'answerLanguage' | 'answerDetail' | 'changeMarks' | 'emptyPaneOpen' | 'autoCompactTokens' | 'claudeUserMcp' | 'codexUserMcp' | 'delegation' | 'newChat' | 'osNotifications' | 'recovery' | 'quickSetup' | 'approvalConsent' | 'engineEnabled'>>;

/** The service wraps synchronous callbacks at construction. Call them as needed and return their values unchanged. */
export interface SettingsHelperDeps {
  /** Read current service settings. */
  settings(): SettingsHelperView;
  /** Edit and persist settings via store.saveSettings before replacing in-memory values. Preserve memory on failure. */
  commitSettings(edit: (draft: Pick<AppSettings, 'newChat' | 'quickSetup'>) => void): void;
  /** New session defaults (newChatDefault). */
  newChatDefault(): Snapshot['newChatDefault'];
  /** Per-engine UI data (engineViews). */
  engineViews(): Record<EngineId, EngineInfo>;
  /** Per-account engine state (accountStatus.state). */
  accountState(account: string): EngineInfo;
  /** True if accountAuth.blocked returns a reason. */
  accountBlocked(account: string): boolean;
  /** Default model (engines[engine].defaultModel). */
  defaultModel(engine: EngineId): string;
  /** Recovery settings (recoverySettings). */
  recoverySettings(): RecoverySettings;
  /** Read one session (sessions.get). */
  session(id: string): Session | undefined;
  /** All sessions (sessions.values()). */
  sessions(): Iterable<Session>;
  /** Read a registered project (projects.get). */
  project(id: string): Project | undefined;
  /** Check for a temporary session (store.isTemporary). */
  isTemporary(id: string): boolean;
  /** Save a session (store.save). */
  saveSession(session: Session): void;
  /** Check active and preparing for a running or preparing session. */
  busy(id: string): boolean;
  /** Call createSessionFrom with only the instruction language and no extra creation arguments. */
  createSession(request: Extract<AppRequest, { kind: 'create-session' }>, language?: InstructionLanguage): Session;
  /** Choose title text using ko or en from the main process, falling back to the UI locale. */
  uiLocale(): string | undefined;
  /** Current workspace.path or null. */
  workspacePath(): string | null;
  /** Language for user-facing text and stored fields (conversation-language.ts). */
  textLanguageOf(session: Pick<Session, 'instructionLanguage'> | undefined): InstructionLanguage;
  /** Language for model-facing tool descriptions, results and context. */
  engineLanguageOf(session: Pick<Session, 'instructionLanguage'> | undefined): InstructionLanguage;
  /** Validate via readAppRequest (inputs/app-request.ts), assertRemoteVisible for remote callers, then assertTemporaryAllowed. Return the validated request. */
  checkAction(action: AppRequest, remote: boolean): AppRequest;
  /** Seven basic settings writes via appSettings. */
  appSettings: Pick<AppSettingRequests, 'setAnswerLanguage' | 'setAnswerDetail' | 'setViewOptions' | 'setNewChatDefault' | 'setNewChatApproval' | 'setNotifications' | 'setAutoCompact'>;
  /** Two user MCP settings writes via mcpRequests. */
  mcp: Pick<McpRequests, 'setClaudeUserMcp' | 'setCodexUserMcp'>;
  /** Two delegationPolicy operations for enabling delegation and saving role policies. */
  delegation: Pick<DelegationPolicy, 'setDelegation' | 'setRolePolicy'>;
  /** Update recovery settings via setRecovery. */
  setRecovery(value: RecoveryPatch): Snapshot;
  /** Toggle shared session memory using the service's setSessionMemory. */
  setSessionMemory(session: Session, off: boolean): Snapshot;
  /** Notify changes via changed. */
  changed(sessionId?: string): void;
  /** Current UI snapshot by session ID only. */
  snapshot(sessionId?: string): Snapshot;
}

export function createSettingsHelper(deps: SettingsHelperDeps) {
  /** Record proposals without changing settings. */
  function settingsContext(item?: SettingsProposalItem, assistant?: Session): SettingContext {
    const id = item?.target?.sessionId ?? assistant?.settingsAssistant?.fromSessionId;
    const session = id ? deps.session(id) : undefined;
    const projectId = item?.target?.projectId ?? session?.projectId;
    return { settings: deps.settings(), defaults: deps.newChatDefault(), session,
      projectPolicy: projectId ? deps.project(projectId)?.rolePolicy : undefined };
  }

  function settingsTargetExists(item: SettingsProposalItem): boolean {
    const scope = SETTINGS[item.id].scope;
    return scope === 'global' || (scope === 'session' ? Boolean(item.target?.sessionId && deps.session(item.target.sessionId) !== undefined)
      : Boolean(item.target?.projectId && deps.project(item.target.projectId) !== undefined));
  }

  /** Exclude disabled engines from model candidates and preset targets. */
  const enabledNow = (): EngineEnabled => engineEnabledMap(deps.settings().engineEnabled);

  function settingsModelViews(): Record<EngineId, EngineInfo> {
    const views = deps.engineViews(), defaults = deps.newChatDefault();
    for (const engine of ENGINE_IDS) {
      const account = defaults.accounts[engine];
      const base = views[engine];
      if (!account || ['checking', 'missing', 'unsupported-version'].includes(base.state)) continue;
      const own = deps.accountState(account);
      views[engine] = { ...base, ...own, models: own.models?.length ? own.models : base.models,
        available: own.available && !deps.accountBlocked(account) };
    }
    return views;
  }

  /** Use only the default account's own speed list without falling back to the engine login. */
  function speedListed(engine: EngineId, model: string, speed: string): boolean {
    return speedIds(engine, model).includes(speed);
  }

  /** Speed IDs for the engine and model from the configured default account or, if absent, the engine login. */
  function speedIds(engine: EngineId, model: string): string[] {
    const account = deps.newChatDefault().accounts[engine] ?? undefined;
    const models = account ? deps.accountState(account).models : deps.engineViews()[engine].models;
    return models?.find(item => item.id === model)?.speeds?.map(item => item.id) ?? [];
  }

  function settingsTool(session: Session, turn: Turn): AppTool {
    const context = settingsContext(undefined, session);
    const start = new Map(SETTING_IDS.map(id => [id, readSetting(id, context)]));
    // Keep only rules in the description because Codex receives this tool once at session start. Supply lists and current values per request via settingsCatalogContext.
    const description = engineText(ENGINE_TEXT.settingsDescription, deps.engineLanguageOf(session));
    return { name: 'propose_settings', description, annotations: { readOnlyHint: true }, inputSchema: {
      type: 'object', additionalProperties: false, required: ['changes'], properties: {
        changes: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', additionalProperties: false, required: ['id', 'reason'],
          properties: { id: { type: 'string', enum: [...SETTING_IDS] }, value: { type: 'string' }, reason: { type: 'string' } } } },
        note: { type: 'string' },
      },
    }, call: async (args, signal) => {
      if (signal.aborted || deps.session(session.id) === undefined) return { text: engineText(ENGINE_TEXT.settingsInvalid, deps.engineLanguageOf(session)), isError: true };
      const changes = args.changes;
      if (!Array.isArray(changes) || changes.length < 1 || changes.length > 12 || (args.note !== undefined && typeof args.note !== 'string')) {
        return { text: engineText(ENGINE_TEXT.settingsInvalid, deps.engineLanguageOf(session)), isError: true };
      }
      const rejected: string[] = [], items: SettingsProposalItem[] = [];
      const reasons = engineText(ENGINE_TEXT.settingsRejected, deps.engineLanguageOf(session));
      const ids = changes.map(change => change && typeof change === 'object' ? change.id : undefined);
      const nowModels = modelValues(settingsModelViews(), enabledNow()).values;
      let changed = false;
      for (const raw of changes) {
        const id = raw?.id;
        const refuse = (reason: string) => rejected.push(`${typeof id === 'string' ? id.slice(0, 128) : '?'}: ${reason}`);
        if (!isSettingId(id)) { refuse(reasons.unknown); continue; }
        if (ids.filter(value => value === id).length > 1) { refuse(reasons.duplicate); continue; }
        const def = SETTINGS[id];
        const source = settingsContext(undefined, session).session;
        const target = def.scope === 'session' ? { sessionId: source?.id } : def.scope === 'project' ? { projectId: source?.projectId } : undefined;
        const item: SettingsProposalItem = { id, reason: typeof raw.reason === 'string' ? raw.reason.trim().slice(0, 400).replace(/[\uD800-\uDBFF]$/, '') : '',
          risk: 'normal', state: 'pending', ...(target ? { target } : {}) };
        if (!settingsTargetExists(item) || (def.scope !== 'global' && !source)) { refuse(reasons.target); continue; }
        // Use a single string for values because engines handle mixed input types differently. Encode toggles as "true" and "false".
        const value: unknown = def.type === 'bool' && (raw.value === 'true' || raw.value === 'false') ? raw.value === 'true' : raw.value;
        if (typeof raw.reason !== 'string' || !item.reason || !settingValueAllowed(id, value, nowModels, speedListed)) { refuse(reasons.value); continue; }
        const read = readSetting(id, settingsContext(item));
        if (!sameSetting(read, start.get(id)?.value, start.get(id)?.key)) changed = true;
        if (def.apply === 'request' && read.value === value) { refuse(reasons.same); continue; }
        item.from = read.value;
        item.to = value as SettingValue | undefined;
        if (read.key !== undefined) item.fromKey = read.key;
        item.risk = settingRisk(id, item.from, item.to);
        if ((id === 'recovery-on-limit' && item.to === 'fallback' || id === 'recovery-overload-fallback' && item.to === true)
          && !deps.recoverySettings().order.length) item.needs = 'recovery-order';
        items.push(item);
      }
      if (items.length) {
        // Proposals often follow a question on the next turn. Search backward from this turn for the nearest topic marker.
        const topic = topicOfTurn(session, turn.id) ?? topicsOf(turn)[0];
        const proposal: SettingsProposal = { id: randomUUID(), turnId: turn.id, createdAt: new Date().toISOString(), items,
          ...(typeof args.note === 'string' && args.note.trim() ? { note: args.note.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') } : {}), ...(topic ? { topic } : {}) };
        const previous = session.settingsProposals;
        session.settingsProposals = trimProposals([...(previous ?? []), proposal]);
        try { deps.saveSession(session); } catch (error) { session.settingsProposals = previous; throw error; }
        deps.changed(session.id);
      }
      return { text: engineText(ENGINE_TEXT.settingsResult, deps.engineLanguageOf(session))(items.length, rejected, changed) };
    } };
  }

  /** Include the settings catalog and current values in each assistant request's context. */
  function settingsCatalogContext(session: Session): string {
    const context = settingsContext(undefined, session);
    const models = modelValues(settingsModelViews(), enabledNow());
    const language = deps.engineLanguageOf(session);
    return [engineText(ENGINE_TEXT.settingsGuide, language), engineText(ENGINE_TEXT.settingsCatalogHead, language),
      catalogText(context, models.values, Boolean(session.settingsAssistant?.fromSessionId), speedIds),
      ...(models.truncated.length ? [engineText(ENGINE_TEXT.settingsTruncated, language)(models.truncated)] : [])].join('\n');
  }

  /** Call existing settings functions synchronously. */
  function writeProposedSetting(item: SettingsProposalItem, value: SettingValue | undefined, request: Extract<AppRequest, { kind: 'settings-proposal' }>, remote: boolean, restore = false): void {
    let action: AppRequest;
    switch (item.id) {
      case 'answer-language': action = { kind: 'set-answer-language', value: value as AnswerLanguageSetting }; break;
      case 'answer-detail': action = { kind: 'set-answer-detail', value: value as AnswerDetail }; break;
      case 'change-marks': action = { kind: 'set-view-options', changeMarks: value as boolean }; break;
      case 'empty-pane-open': action = { kind: 'set-view-options', emptyPaneOpen: value as EmptyPaneOpen }; break;
      case 'new-chat-model': {
        const [choice, effort, speed] = String(value).split('|'), slash = choice.indexOf('/');
        const engine = choice.slice(0, slash) as EngineId, model = choice.slice(slash + 1);
        // A missing third field preserves speed (undefined). An empty string restores default speed (null).
        action = { kind: 'set-new-chat-default', engine, model, effort: effort || null, effortStrict: true,
          ...(speed === undefined ? {} : { speed: speed || null }) }; break;
      }
      case 'approval': action = { kind: 'set-new-chat-approval', approval: value as ApprovalMode, consent: value === 'full', by: request.by }; break;
      case 'notifications': action = { kind: 'set-notifications', os: value as boolean }; break;
      case 'auto-compact': action = { kind: 'set-auto-compact', tokens: value === 'off' ? null : Number(value) as AutoCompactTokens }; break;
      case 'recovery-auto-resume': case 'recovery-on-limit': case 'recovery-overload-fallback': {
        const recovery = deps.recoverySettings();
        if (item.id === 'recovery-auto-resume') recovery.autoResume = value as boolean;
        else if (item.id === 'recovery-on-limit') recovery.onLimit = value as RecoverySettings['onLimit'];
        else recovery.overloadFallback = value as boolean;
        action = { kind: 'set-recovery', recovery }; break;
      }
      case 'delegation': action = { kind: 'set-delegation', enabled: value as boolean }; break;
      case 'claude-user-mcp': action = { kind: 'set-claude-user-mcp', enabled: value as boolean }; break;
      case 'codex-user-mcp': action = { kind: 'set-codex-user-mcp', enabled: value as boolean }; break;
      case 'delegation-preset': case 'project-delegation-preset': case 'session-delegation-preset': {
        // Clone the current policy to preserve allowed targets and the primary delegation account at that preset level.
        const scope = SETTINGS[item.id].scope;
        const layer = scope === 'global' ? deps.settings().delegation?.policy
          : scope === 'project' ? deps.project(item.target?.projectId ?? '')?.rolePolicy : deps.session(item.target?.sessionId ?? '')?.rolePolicy;
        const policy = restore ? withoutScreenRole(item.beforeRecord as RolePolicy | null) : value === 'none' ? null : fillPreset(value as PresetId, policyModels(deps.engineViews(), enabledNow()), layer);
        action = { kind: 'set-role-policy', scope: SETTINGS[item.id].scope, policy,
          ...item.target } as Extract<AppRequest, { kind: 'set-role-policy' }>; break;
      }
      case 'session-memory': action = { kind: 'set-session-memory', sessionId: item.target!.sessionId!, off: value !== true }; break;
      default: throw new Error('설정에서 직접 열어 주세요.');
    }
    action = deps.checkAction(action, remote);
    if (restore && item.id === 'new-chat-model') {
      // Restore original records while retaining the current approval mode.
      const proposedDefault = action.kind === 'set-new-chat-default' ? action : undefined;
      deps.commitSettings(draft => {
        const approval = draft.newChat?.approval;
        const before = structuredClone(item.beforeRecord) as AppSettings['newChat'] | null;
        if (before) { delete before.approval; draft.newChat = { ...before, ...(approval ? { approval } : {}) }; }
        else if (approval && proposedDefault) draft.newChat = { engine: proposedDefault.engine, models: {}, approval };
        else delete draft.newChat;
      });
      deps.changed();
      return;
    }
    switch (action.kind) {
      case 'set-answer-language': deps.appSettings.setAnswerLanguage(action.value); break;
      case 'set-answer-detail': deps.appSettings.setAnswerDetail(action.value); break;
      case 'set-view-options': deps.appSettings.setViewOptions({ changeMarks: action.changeMarks, emptyPaneOpen: action.emptyPaneOpen }); break;
      case 'set-new-chat-default': deps.appSettings.setNewChatDefault(action.engine, action.model, action.account, action.effort, true, action.speed); break;
      case 'set-new-chat-approval': deps.appSettings.setNewChatApproval(action.approval, action.consent, action.by); break;
      case 'set-notifications': deps.appSettings.setNotifications(action.os); break;
      case 'set-auto-compact': deps.appSettings.setAutoCompact(autoCompactOfRequest(action)); break;
      case 'set-recovery': deps.setRecovery(action.recovery); break;
      case 'set-delegation': deps.delegation.setDelegation(action.enabled, undefined, undefined); break;
      case 'set-claude-user-mcp': deps.mcp.setClaudeUserMcp(action.enabled); break;
      case 'set-codex-user-mcp': deps.mcp.setCodexUserMcp(action.enabled); break;
      case 'set-role-policy': deps.delegation.setRolePolicy(action); break;
      case 'set-session-memory': deps.setSessionMemory(deps.session(action.sessionId)!, action.off); break;
    }
  }

  function settingsProposal(request: Extract<AppRequest, { kind: 'settings-proposal' }>, remote: boolean): Snapshot {
    const session = deps.session(request.sessionId);
    if (!session || session.temporary || !session.settingsAssistant) throw new WireError(wire('wireRequests.settingsHelper.assistantMissing'), '설정 도우미 대화를 찾을 수 없어.');
    const proposal = session.settingsProposals?.find(p => p.id === request.proposalId);
    if (!proposal) throw new WireError(wire('wireRequests.settingsHelper.proposalMissing'), '설정 제안을 찾을 수 없어.');
    if (request.action === 'apply' && (!request.items?.length || request.items.some(i => !proposal.items[i]))) throw new WireError(wire('wireRequests.settingsHelper.selectItems'), '적용할 항목을 골라 줘.');
    if (request.action === 'apply' && request.items!.length !== 1 && request.items!.some(i => proposal.items[i].risk === 'caution')) throw new WireError(wire('wireRequests.settingsHelper.cautionOneAtATime'), '주의 항목은 하나씩 적용해 줘.');
    const selected = request.action === 'apply' ? request.items!.map(i => proposal.items[i]) : proposal.items;
    let reverted = false;
    for (const item of selected) {
      if (request.action === 'decline') { if (item.state === 'pending') { item.state = 'declined'; item.at = new Date().toISOString(); } continue; }
      const restore = request.action === 'revert';
      if (item.state !== (restore ? 'applied' : 'pending')) continue;
      const fail = (problem: NonNullable<SettingsProposalItem['problem']>, state: SettingsProposalItem['state'] = 'failed') => {
        item.problem = problem; if (!restore) item.state = state; item.at = new Date().toISOString();
      };
      // Older proposals may reference removed settings such as automatic recovery or tool prompts.
      if (!Object.prototype.hasOwnProperty.call(SETTINGS, item.id)) { fail('unavailable'); continue; }
      if (SETTINGS[item.id].apply === 'open') continue;
      if (!settingsTargetExists(item)) { fail('target'); continue; }
      const current = readSetting(item.id, settingsContext(item));
      if (!sameSetting(current, restore ? item.actual : item.from, restore ? item.actualKey : item.fromKey)) { fail('changed', 'stale'); continue; }
      const value = restore ? item.before : item.to;
      if (!restore && !settingValueAllowed(item.id, value, modelValues(settingsModelViews(), enabledNow()).values, speedListed)) { fail('unavailable'); continue; }
      if (!restore) {
        if ((item.id === 'recovery-on-limit' && value === 'fallback' || item.id === 'recovery-overload-fallback' && value === true)
          && !deps.recoverySettings().order.length) item.needs = 'recovery-order'; else delete item.needs;
        item.before = current.value; item.beforeRecord = current.record;
        item.applyingAt = new Date().toISOString();
        deps.saveSession(session);
      }
      try {
        writeProposedSetting(item, value, request, remote, restore);
        const actual = readSetting(item.id, settingsContext(item));
        if (restore) {
          if (!sameSetting(actual, value, item.fromKey)) { fail('mismatch'); }
          else { item.state = 'reverted'; reverted = true; delete item.problem; delete item.detail; }
        } else {
          item.actual = actual.value; item.actualKey = actual.key;
          // A default speed reset leaves no third field on readback. Strip the empty field from item.to before comparing.
          const toColumns = typeof item.to === 'string' ? item.to.split(NEW_CHAT_EFFORT_SEP) : [];
          const expected = item.id === 'new-chat-model' && typeof item.to === 'string' && toColumns[2] === '' ? withoutSpeedColumn(item.to) : item.to;
          item.state = (item.id === 'new-chat-model' && typeof item.to === 'string' && typeof actual.value === 'string' && toColumns.length < 3
            ? withoutSpeedColumn(actual.value) : actual.value) === expected ? 'applied' : 'failed';
          if (item.state === 'failed') item.problem = 'mismatch'; else { delete item.problem; delete item.detail; }
        }
      } catch (error) { fail('rejected'); item.detail = message(error).slice(0, 400).replace(/[\uD800-\uDBFF]$/, ''); }
      delete item.applyingAt;
      item.at = new Date().toISOString();
      deps.saveSession(session);
      deps.changed(session.id);
    }
    if (reverted) proposal.revertedAt = new Date().toISOString();
    refreshDoneTopics(session);
    deps.saveSession(session); deps.changed(session.id);
    return deps.snapshot(session.id);
  }

  /** Resolve applications interrupted between saves using actual values. */
  function recoverSettingsProposals(): void {
    for (const session of deps.sessions()) {
      let changed = false;
      for (const proposal of session.settingsProposals ?? []) for (const item of proposal.items) {
        // Mark pending or applying legacy proposals for removed items unavailable, including unapplied pending items.
        if (!Object.prototype.hasOwnProperty.call(SETTINGS, item.id)) {
          if (item.state === 'pending' || item.applyingAt) { item.state = 'failed'; item.problem = 'unavailable'; delete item.applyingAt; changed = true; }
          continue;
        }
        if (!item.applyingAt) continue;
        const current = readSetting(item.id, settingsContext(item));
        if (settingsTargetExists(item) && current.value === item.to) {
          item.state = 'applied'; item.actual = current.value; item.actualKey = current.key; delete item.problem;
        } else { item.state = 'pending'; delete item.problem; }
        delete item.applyingAt; item.at = new Date().toISOString(); changed = true;
      }
      if (changed) { refreshDoneTopics(session); deps.saveSession(session); }
    }
  }

  function openSettingsAssistant(fromSessionId?: string): Snapshot {
    let source = fromSessionId ? deps.session(fromSessionId) : undefined;
    if (fromSessionId && !source) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
    if (source && (source.temporary || deps.isTemporary(source.id))) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
    if (source?.settingsAssistant) {
      fromSessionId = source.settingsAssistant.fromSessionId;
      source = fromSessionId ? deps.session(fromSessionId) : undefined;
      if (fromSessionId && !source) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
    }
    if (source && (source.temporary || deps.isTemporary(source.id))) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
    const reused = [...deps.sessions()].filter(s => s.settingsAssistant && s.settingsAssistant.fromSessionId === fromSessionId
      && !s.temporary && !deps.busy(s.id) && !hasOpenTurn(s)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (reused) {
      // Reopening restores the remaining setup options on this last turn.
      const last = reused.turns.at(-1);
      if (last) { reused.settingsAssistant = { ...reused.settingsAssistant, topics: { turnId: last.id, show: true } }; deps.saveSession(reused); deps.changed(reused.id); }
      return deps.snapshot(reused.id);
    }
    const defaults = deps.newChatDefault();
    // Preserve an unset default (null) without substituting the engine login.
    if (defaults.accounts[defaults.engine] === null) throw new WireError(wire('wireRequests.settingsHelper.noDefaultAccount', { engine: ENGINE_LABELS[defaults.engine] }), `${ENGINE_LABELS[defaults.engine]} 새 대화 기본 계정이 없습니다. 설정의 엔진과 계정에서 계정을 고르세요.`);
    // Include default speed only if listed for the engine, model and account, as for ordinary new sessions.
    const defaultSpeed = defaults.speeds?.[defaults.engine];
    const session = deps.createSession({ kind: 'create-session', engine: defaults.engine, model: defaults.model,
      account: defaults.accounts[defaults.engine] ?? undefined, effort: defaults.efforts?.[defaults.engine],
      ...(defaultSpeed && speedListed(defaults.engine, defaults.model, defaultSpeed) ? { speed: defaultSpeed } : {}),
      projectPath: source?.projectPath ?? deps.workspacePath() ?? '', ...(source?.projectId ? { projectId: source.projectId } : {}), place: 'here' },
      source ? deps.textLanguageOf(source) : undefined);
    // Choose dictionary text using the UI locale supplied by the main process.
    const previousLanguage = uiLanguage();
    const locale = deps.uiLocale();
    setUiLanguage(languageFromPreferred(locale ? [locale] : undefined));
    try { session.title = settingsAiText('settingsAi.title'); } finally { setUiLanguage(previousLanguage); }
    session.settingsAssistant = { ...(fromSessionId ? { fromSessionId } : {}) };
    session.customTitle = true;
    deps.saveSession(session); deps.changed(); return deps.snapshot(session.id);
  }

  /**
   * Validate topic chips and return a send request bypassing the composer. The service sends normally and records the topic on turns and queued items.
   * Require a listed topic and an assistant session. Session-specific settings also require the original session.
   */
  function topicSend(request: Extract<AppRequest, { kind: 'settings-topic-start' }>): { send: Extract<AppRequest, { kind: 'send' }>; topic: string } {
    const session = deps.session(request.sessionId);
    if (!session || session.temporary || !session.settingsAssistant) throw new WireError(wire('wireRequests.settingsHelper.assistantMissing'), '설정 도우미 대화를 찾을 수 없어.');
    const topic = SETTINGS_TOPICS.find(item => item.id === request.topic);
    if (!topic || (topic.sessionOnly && !session.settingsAssistant.fromSessionId)) throw new WireError(wire('wireRequests.comments.badRequest'), '잘못된 요청이야.');
    return { send: { kind: 'send', sessionId: request.sessionId, requestId: request.requestId, text: request.text }, topic: topic.id };
  }

  /** Finish setup by hiding remaining options while this turn stays last. */
  function closeTopics(request: Extract<AppRequest, { kind: 'settings-topics-close' }>): Snapshot {
    const session = deps.session(request.sessionId);
    if (!session || session.temporary || !session.settingsAssistant) throw new WireError(wire('wireRequests.settingsHelper.assistantMissing'), '설정 도우미 대화를 찾을 수 없어.');
    const last = session.turns.at(-1);
    if (last) { session.settingsAssistant = { ...session.settingsAssistant, topics: { turnId: last.id, show: false } }; deps.saveSession(session); deps.changed(session.id); }
    return deps.snapshot(session.id);
  }

  /** Called when a tagged request ends. Finish the review topic when its turn is completed. */
  function topicTurnEnded(sessionId: string): void {
    const session = deps.session(sessionId);
    if (!session || !refreshDoneTopics(session)) return;
    deps.saveSession(session); deps.changed(session.id);
  }

  // Allow the owner's full-access remote clients to complete the questionnaire. Use the gateway-assigned by field for identity.
  function quickSetup(request: Extract<AppRequest, { kind: 'quick-setup' }>): Snapshot {
    if (request.skip) {
      deps.commitSettings(draft => { draft.quickSetup = { ...draft.quickSetup, skippedAt: new Date().toISOString() }; });
      deps.changed(); return deps.snapshot();
    }
    const pending = new Set(pendingQuickSetup(deps.settings())), answers = request.answers ?? {};
    if (pending.has('work-style') && answers.workStyle) deps.appSettings.setNewChatApproval(answers.workStyle === 'review' ? 'ask' : 'full', answers.workStyle === 'autonomous', request.by ?? '이 컴퓨터');
    if (pending.has('engine') && answers.engine && usableEngine(settingsModelViews()[answers.engine])) deps.appSettings.setNewChatDefault(answers.engine, deps.defaultModel(answers.engine));
    if (pending.has('delegation-preset') && answers.delegationPreset) deps.delegation.setRolePolicy({ kind: 'set-role-policy', scope: 'global',
      policy: answers.delegationPreset === 'none' ? null : fillPreset(answers.delegationPreset, policyModels(deps.engineViews(), enabledNow()), deps.settings().delegation?.policy) });
    if (pending.has('answer-language') && answers.answerLanguage) deps.appSettings.setAnswerLanguage(answers.answerLanguage);
    if (pending.has('remote') && answers.remote !== undefined) {
      deps.commitSettings(draft => { markQuickSetup(draft, 'remote'); });
      deps.changed();
    }
    return deps.snapshot();
  }

  return { tool: settingsTool, catalogContext: settingsCatalogContext, recover: recoverSettingsProposals, apply: settingsProposal, open: openSettingsAssistant, quickSetup, topicSend, closeTopics, topicTurnEnded };
}

export type SettingsHelper = ReturnType<typeof createSettingsHelper>;

export type SettingsHelperKind = 'settings-proposal' | 'quick-setup' | 'open-settings-assistant' | 'settings-topics-close';

/** Handlers for applying proposals, quick setup, opening the assistant and finishing setup. The service converts settings-topic-start into a send request. */
export function settingsHelperHandlers(x: SettingsHelper): AppRequestHandlers<SettingsHelperKind> {
  return {
    'settings-proposal': (request, remote) => x.apply(request, remote),
    'quick-setup': request => x.quickSetup(request),
    'open-settings-assistant': request => x.open(request.fromSessionId),
    'settings-topics-close': request => x.closeTopics(request),
  };
}
