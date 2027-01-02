// Build engine inputs and invoke engines. Moved from runEngine, priorAttachmentsFor, collectWeb and runEngineWith in service.ts.
import { selectedLocalModel, type ProviderLink } from './provider-accounts';
import { warmLinkContextFor, localCompactTokens, localLightRun, lightAppTools, contextFits, recommendedContext, readModelMaxContext } from './local-context';
import type { Attachment, EngineId, Session, SessionWebPolicy, Turn } from '../shared/contracts';
import type { InstructionLanguage } from '../shared/engine-text';
import { wire, WireError } from '../shared/i18n/wire';
import type { WebEngineEvent } from '../shared/web-sources';
import { EngineFailure } from './engine-contract';
import type { AccountRef, AppTool, ApprovalDecision, CodingEngine, ElicitationDecision, EngineApproval, EngineConnection, EngineElicitation, EngineEvent, EngineInput, EngineLaunch, EngineQuestion, EngineResult, EngineWebEvent, QuestionDecision, SteerOutcome, SteerRequest } from './engine-contract';
import type { EngineKeepalive, KeptScope } from './engine-keepalive';
import { appInstructionsInfo, appRulesPending } from './app-rules-delivery';
import { sheetAttachments } from './clip-sheets';
import type { AppliedAutoCompact } from './context-cap';
import { canReadMoreOn } from './delivery-queue';
import type { ImageFit } from './engine-image-fit';
import { engineRequestText, type EngineInputDeps } from './engine-input';
import { threadInput } from './engine-thread-binding';
import { threadsOf } from './live-copies';
import { runFoldersOf } from './output-folder';
import { setMemory, setRules } from './turn-state';
import { OWN_LOCAL_ACCOUNT_NAME } from '../shared/local-model-ports';
import { listModels, SCAN_TIMEOUT_MS, unreachable } from './requests/local-model-scan';

// Re-export for the steer path to use the existing service.ts import.
export { sheetAttachments };

/** Limit on reattaching earlier turn files to temporary session inputs. See temporaryReattach in engine-text-service.ts for the message. */
const TEMPORARY_REATTACH_MAX_COUNT = 10;
const TEMPORARY_REATTACH_MAX_BYTES = 20 * 1024 * 1024;
/** Cap distinct web events per collector to bound memory use. */
const WEB_COLLECT_EVENTS = 1000;

/** Minimal functions and values supplied on each service call. This module has no access to the full service or settings objects. */
export interface EngineRunDeps {
  /** Passed unchanged to engine-input.ts to build prompt and context. */
  engineInput: EngineInputDeps;
  /** Active session entry. Only turn and attempt IDs, canReadMore and steer are used here. */
  activeRun(sessionId: string): { turnId: string; attemptId: string; canReadMore?: boolean; imageFit?: ImageFit; steer?: (request: SteerRequest) => Promise<SteerOutcome> } | undefined;
  /** In-memory web collector per turn. */
  webCollectors: Map<string, { policy?: SessionWebPolicy; events: Map<string, WebEngineEvent>; overflow: boolean }>;
  engineFor(engine: EngineId): CodingEngine;
  /** Service-owned table that briefly retains engine connections after turns finish. */
  keepalive: EngineKeepalive;
  appActionsOn(): boolean;
  claudeUserMcp(): boolean;
  codexUserMcp(): boolean;
  /** Auto-compaction threshold of this session for the model that runs. Resolve once during preparation in session, project, global order. */
  autoCompact(session: Session, run: { engine: EngineId; account?: string; model: string }): AppliedAutoCompact;
  /** run: session ID to resume, which determines core or full instructions. memoryOff: version for runs omitting shared memory (lightweight local runs). */
  appRulesInfo(session: Session, engine: EngineId, run: { threadId: string | undefined }, memoryOff?: boolean): ReturnType<typeof appInstructionsInfo>;
  appToolsFor(session: Session, turn: Turn): AppTool[] | undefined;
  textLanguageOf(session: Pick<Session, 'instructionLanguage'> | undefined): InstructionLanguage;
  engineLanguageOf(session: Pick<Session, 'instructionLanguage'> | undefined): InstructionLanguage;
  turnSlot(turn: Turn): string;
  refOf(id: string | undefined, turnId?: string): AccountRef | undefined;
  worktreeEnvFor(path: string): Record<string, string>;
  /** Prepare write access for temporary sessions. */
  writableFilesFor(sessionId: string): Promise<unknown>;
  /** Validate attachments through the same file access resolver as the initial request. Throw on failure. */
  resolveAttachment(sessionId: string, file: Attachment): Promise<unknown>;
  /** Where files attached to this conversation are stored. */
  attachmentFolder(sessionId: string): Promise<string>;
  /** The folder that holds this conversation's stored copies, for records written elsewhere. */
  copyHome(sessionId: string): string | undefined;
  changed(sessionId?: string): void;
  steerOpened(session: Session): void;
  markDispatched(session: Session, turn: Turn, controller: AbortController): void;
  onEngineEvent(session: Session, turn: Turn, event: EngineEvent): void;
  requestApproval(session: Session, turn: Turn, request: EngineApproval): Promise<ApprovalDecision>;
  requestQuestion(session: Session, turn: Turn, request: EngineQuestion): Promise<QuestionDecision>;
  requestElicitation(session: Session, turn: Turn, request: EngineElicitation): Promise<ElicitationDecision>;
}

/** Send one turn to its engine. Read the engine session from its binding and handoff text from turn history. */
export async function runEngine(deps: EngineRunDeps, session: Session, turn: Turn, controller: AbortController, prepared?: PreparedEngineRun): Promise<EngineResult> {
  await localServerReady(deps, turn, controller.signal);
  if (prepared) {
    if (prepared.error !== undefined) throw prepared.error;
    const launch = prepared.launch!;
    const base = await engineInputFor(deps, session, turn, controller);
    // Retained connections (regular Claude and Codex sessions) also send video scenes as contact sheets, as in runEngineWith. Sheet files are cached.
    const sheets = await sheetAttachments(base.attachments, deps.copyHome(session.id));
    const input = sheets === base.attachments ? base : { ...base, attachments: sheets };
    const reuse = prepared.reuse;
    prepared.reuse = undefined;
    const { result, connection } = await launch.run(input, reuse);
    if (launch.parkable) prepared.connection = connection;
    // Close unretained connections before returning so the engine exits before the post-run checkpoint.
    else await connection.close().catch(() => undefined);
    return result;
  }
  if (!session.temporary) return runEngineWith(deps, session, turn, controller);
  await deps.writableFilesFor(session.id);
  const reattached = await priorAttachmentsFor(deps, session, turn);
  return runEngineWith(deps, session, turn, controller, reattached);
}

/**
 * For local accounts, query the saved server's model list once before launch. If unreachable, throw a non-retryable server-offline failure
 * to prevent automatic retries for engine connection errors classified as server issues. Leave malformed responses to the engine. Human, AI and remote sends all pass here.
 */
async function localServerReady(deps: EngineRunDeps, turn: Turn, signal: AbortSignal): Promise<void> {
  await localLinkReady(turn.execution!.engine, deps.refOf(turn.execution!.account?.id, turn.id)?.provider, turn.execution!.model, signal);
}

/** Check server and context for local connections only. Shared by session sends and delegated workers (preparedWorker in write-run.ts). */
export async function localLinkReady(engine: string, provider: ProviderLink | undefined, model: string, signal?: AbortSignal): Promise<void> {
  const config = provider?.config;
  if (!provider || config?.kind !== 'local' || !config.baseUrl) return;
  const url = config.baseUrl;
  try { await listModels(engine as EngineId, url, SCAN_TIMEOUT_MS); }
  catch (error) {
    // The app's own server changes its port at each start, so a saved address that does not answer means it is off.
    if (unreachable(error) && (provider.name === OWN_LOCAL_ACCOUNT_NAME || provider.name.startsWith(`${OWN_LOCAL_ACCOUNT_NAME} `))) {
      throw new EngineFailure('앱의 로컬 모델이 꺼져 있습니다. 모델 선택의 로컬 탭에서 켠 뒤 다시 보내세요.', 'other', undefined, wire('wireEngine.localConnect.ownOff'));
    }
    if (unreachable(error)) throw new EngineFailure(`로컬 서버에 닿지 않습니다(${url}). 그 컴퓨터에서 서버를 먼저 켜야 합니다. 앱은 서버를 켜거나 끄지 않습니다.`, 'other', undefined, wire('wireEngine.localConnect.serverDown', { url }));
  }
  // Recheck once if cached capacity is insufficient in case the user just increased it and resubmitted.
  await warmLinkContextFor(engine, provider, selectedLocalModel(provider, model), signal);
  // Without room for base input and compaction headroom, the engine repeatedly compacts and stalls. Report the required server setting before launch if known, otherwise defer to the engine.
  if (signal?.aborted || !provider.context || contextFits(engine, provider.context)) return;
  const context = provider.context, need = recommendedContext(engine);
  // Recommend another model if the model's own limit is too low for a server increase to help.
  const max = await readModelMaxContext(url, provider.contextModel ?? '', signal);
  if (max !== undefined && !contextFits(engine, max)) throw new EngineFailure(`이 모델이 받을 수 있는 최대 context(${max})가 이 엔진에 필요한 ${need}보다 작습니다. 최대 context가 ${need} 이상인 모델을 고르세요.`, 'other', undefined,
    wire('wireEngine.localConnect.contextModelTooSmall', { max, need }));
  throw new EngineFailure(`이 모델의 context 길이(${context})가 엔진 기본 지시와 도구 출력을 담기에 작습니다. 서버의 context 길이를 ${need} 이상으로 늘린 뒤 다시 보내세요.`, 'other', undefined,
    wire('wireEngine.localConnect.contextTooSmall', { context, need }));
}

/**
 * Temporary sessions lack engine history, so reattach files from earlier turns to the engine input.
 * Select newest first up to TEMPORARY_REATTACH_MAX_COUNT and TEMPORARY_REATTACH_MAX_BYTES, deduplicating against current attachments.
 * Validate via filesFor.resolve as for the initial request and omit failures. Leave turn.attachments unchanged and return oldest first.
 */
export async function priorAttachmentsFor(deps: EngineRunDeps, session: Session, turn: Turn): Promise<Attachment[]> {
  const index = session.turns.findIndex(item => item.id === turn.id);
  const prior = index < 0 ? [] : session.turns.slice(0, index);
  const seen = new Set((turn.attachments ?? []).map(file => file.id));
  const seenKeys = new Set((turn.attachments ?? []).map(file => `${file.path}\0${file.sha256 ?? ''}`));
  const picked: Attachment[] = [];
  let bytes = 0;
  for (let i = prior.length - 1; i >= 0 && picked.length < TEMPORARY_REATTACH_MAX_COUNT; i--) {
    const list = prior[i].attachments ?? [];
    for (let j = list.length - 1; j >= 0 && picked.length < TEMPORARY_REATTACH_MAX_COUNT; j--) {
      const file = list[j];
      const key = `${file.path}\0${file.sha256 ?? ''}`;
      if (seen.has(file.id) || seenKeys.has(key) || bytes + file.size > TEMPORARY_REATTACH_MAX_BYTES) continue;
      try { await deps.resolveAttachment(session.id, file); }
      catch { continue; }
      seen.add(file.id); seenKeys.add(key); bytes += file.size; picked.push(file);
    }
  }
  return picked.reverse();
}

/** Collect one engine web event. Last event wins per itemId. Treat more than 1000 distinct IDs as reaching the retention limit to bound memory. */
export function collectWeb(deps: EngineRunDeps, turnId: string, event: EngineWebEvent): void {
  const collector = deps.webCollectors.get(turnId);
  if (!collector || !event || typeof event.itemId !== 'string') return;
  if (!collector.events.has(event.itemId) && collector.events.size >= WEB_COLLECT_EVENTS) { collector.overflow = true; return; }
  collector.events.set(event.itemId, event);
}

export async function runEngineWith(deps: EngineRunDeps, session: Session, turn: Turn, controller: AbortController, reattached: Attachment[] = []): Promise<EngineResult> {
  const input = await engineInputFor(deps, session, turn, controller, reattached);
  // Send video scenes as contact sheets without changing stored turn.attachments.
  const attachments = await sheetAttachments(input.attachments, deps.copyHome(session.id));
  return deps.engineFor(turn.execution!.engine).run(attachments === input.attachments ? input : { ...input, attachments });
}

/**
 * Build engine input. With launchOnly, populate only launch fields, leave prompt empty and avoid side effects such as canReadMore.
 * prepare reads no request text, handoff text or attachments.
 */
export async function engineInputFor(deps: EngineRunDeps, session: Session, turn: Turn, controller: AbortController, reattached: Attachment[] = [], launchOnly = false): Promise<EngineInput> {
  const engine = turn.execution!.engine;
  const language = deps.engineLanguageOf(session);
  // Prepend the new-task reminder once at turn start only for runs with the fresh-start tool and history above the threshold. Scan history only.
  // Lightweight runs omit app tools such as delegation and browsing. Use the same filtered list for prompts and read-more decisions.
  // Retain browser tools when resuming an engine session started with them (browserTools binding).
  const binding = threadsOf(session)?.[deps.turnSlot(turn)];
  const provider = deps.refOf(turn.execution!.account?.id, turn.id)?.provider;
  const appTools = lightAppTools(provider, deps.appToolsFor(session, turn), !session.temporary && Boolean(binding?.threadId && binding.browserTools));
  const startedRun = deps.activeRun(session.id);
  // Use the same app action tool availability check for result truncation (canReadMore) and core app instructions (appGuides).
  const guideRun = { threadId: threadsOf(session)?.[deps.turnSlot(turn)]?.threadId };
  const appGuides = canReadMoreOn(deps.appActionsOn(), session, engine, { ...guideRun, appTools });
  if (!launchOnly && startedRun?.turnId === turn.id) startedRun.canReadMore = appGuides;
  const resumeThreadId = session.temporary ? undefined : threadsOf(session)?.[deps.turnSlot(turn)]?.threadId;
  const text = launchOnly ? undefined : await engineRequestText(deps.engineInput, { session, turn, language, appTools, reattached, resumeThreadId });
  const prompt = text?.prompt ?? '', context = text?.context, appToolsContext = text?.appToolsContext;
  const compact = deps.autoCompact(session, { engine, account: turn.execution!.account?.id, model: turn.execution!.model }); // Resolve precedence once.
  return { requestId: turn.id, attemptId: turn.attemptId!, ...(engine === 'agy' ? { attachmentFolder: await deps.attachmentFolder(session.id) } : {}), instructionLanguage: language, textLanguage: deps.textLanguageOf(session), appActions: deps.appActionsOn(), appGuides, commonMemory: !session.temporary && !session.memoryOff && !localLightRun(provider),
    projectPath: turn.execution!.projectPath, ...(runFoldersOf(turn.execution) ? { folders: runFoldersOf(turn.execution)! } : {}), model: turn.execution!.model,
    approval: session.settingsAssistant ? 'ask' : turn.execution!.approval ?? 'ask', approvalNow: () => session.settingsAssistant ? 'ask' : turn.execution?.approval ?? 'ask', ...(turn.execution!.effort ? { effort: turn.execution!.effort } : {}),
    ...(turn.execution!.speed ? { speed: turn.execution!.speed } : {}),
    prompt, context, ...(appToolsContext ? { appToolsContext } : {}),
    // Load current attachments first so older images cannot consume the engine's image allowance ahead of them.
    attachments: reattached.length ? [...(turn.attachments ?? []), ...reattached] : turn.attachments, signal: controller.signal,
    // Reduced image copies come only from this run's in-memory decision and stay out of persisted types.
    ...(!launchOnly && startedRun?.turnId === turn.id && startedRun.imageFit?.copies.size ? { imageCopies: startedRun.imageFit.copies } : {}),
    ...(session.temporary ? { ephemeral: true as const } : threadInput(threadsOf(session)?.[deps.turnSlot(turn)])),
    appRulesPending: appRulesPending(deps.engineFor(engine).appRules, threadsOf(session)?.[deps.turnSlot(turn)], session.turns, deps.appRulesInfo(session, engine, guideRun, localLightRun(provider)).version),
    ...(Object.keys(deps.worktreeEnvFor(turn.execution!.projectPath)).length ? { extraEnv: deps.worktreeEnvFor(turn.execution!.projectPath) } : {}),
    ...(compact.tokens ? { autoCompactTokens: localCompactTokens(compact.tokens, deps.refOf(turn.execution!.account?.id, turn.id)?.provider), ...(compact.max ? { autoCompactMax: compact.max } : {}) } : {}),
    account: deps.refOf(turn.execution!.account?.id, turn.id),
    // Claude's quiet-turn notice uses this turn's effective response language.
    ...(turn.answerLanguage ? { answerLanguage: { code: turn.answerLanguage.code, name: turn.answerLanguage.name } } : {}),
    // The assistant uses only suggestion tools, with no external MCP.
    appTools, userMcp: session.settingsAssistant ? false : deps.claudeUserMcp(),
    // Route app MCP only through the mcp_find and mcp_call gateway tools. Never attach the relay directly to the engine.
    codexUserMcp: session.settingsAssistant ? false : deps.codexUserMcp(),
    // Use the web policy snapshot pinned to the collector at turn start for new turns, resumes, resends after engine session loss and temporary sessions.
    ...(deps.webCollectors.get(turn.id)?.policy ? { web: structuredClone(deps.webCollectors.get(turn.id)!.policy!) } : {}),
    onWeb: event => collectWeb(deps, turn.id, event),
    onEvent: event => deps.onEngineEvent(session, turn, event),
    onApproval: request => deps.requestApproval(session, turn, request),
    onQuestion: request => deps.requestQuestion(session, turn, request),
    onElicitation: request => deps.requestElicitation(session, turn, request),
    onDispatch: () => deps.markDispatched(session, turn, controller),
    onSteerReady: steer => {
      const entry = deps.activeRun(session.id);
      // Notify the UI so the send-now action appears immediately for queued items.
      if (entry && entry.turnId === turn.id && entry.attemptId === turn.attemptId) {
        entry.steer = steer;
        deps.changed(session.id);
        // Now hand over what arrived before the channel opened.
        deps.steerOpened(session);
      }
    } };
}

/** Prepare before the initial checkpoint. One turn consumes this and settleEngineRun releases it once. */
export interface PreparedEngineRun {
  key: string;
  scope: KeptScope;
  launch?: EngineLaunch;
  /** Retained connection assigned to this turn. Clear on transfer to run, which handles closing on failure. */
  reuse?: EngineConnection;
  /** Error thrown by prepare or take. Rethrow at engine invocation. */
  error?: unknown;
  /** Live connection still held after this turn ended. */
  connection?: EngineConnection;
}

/** For eligible runs, build the launch spec and take the retained connection. Otherwise return undefined. Capture failures in error without throwing. */
export async function prepareEngineRun(deps: EngineRunDeps, session: Session, turn: Turn, controller: AbortController): Promise<PreparedEngineRun | undefined> {
  const engine = turn.execution!.engine;
  const adapter = deps.engineFor(engine);
  // Read actual local context before input and run preparation so even the first run has compaction and output limits. Includes engines without preparation (Grok).
  const provider = deps.refOf(turn.execution!.account?.id, turn.id)?.provider;
  // Refresh insufficient cached capacity so the first run after a server increase does not build a spec with stale limits.
  await warmLinkContextFor(engine, provider, selectedLocalModel(provider, turn.execution!.model), controller.signal);
  // Small local contexts omit shared memory (commonMemory in engineInputFor). Update the turn record to reflect that omission.
  // Record the instruction version without memory so resuming later with a larger context triggers resending instructions with memory.
  if (localLightRun(provider) && turn.memory?.state === 'sent') setMemory(turn, { state: 'off', reason: 'empty' });
  if (localLightRun(provider) && turn.rules?.app) setRules(turn, { ...turn.rules, app: { ...deps.appRulesInfo(session, engine, { threadId: threadsOf(session)?.[deps.turnSlot(turn)]?.threadId }, true), ...(turn.rules.app.narration ? { narration: true as const } : {}) } });
  if (!adapter.prepare || session.temporary) return undefined;
  const prepared: PreparedEngineRun = { key: `${session.id}:${deps.turnSlot(turn)}`, scope: { sessionId: session.id, engine, accountId: turn.execution!.account?.id, projectPath: turn.execution!.projectPath } };
  try {
    const input = await engineInputFor(deps, session, turn, controller, [], true);
    if (input.forkThread) return undefined;
    prepared.launch = await adapter.prepare(input);
    prepared.reuse = await deps.keepalive.take(prepared.key, prepared.launch, input.threadId, controller.signal);
  } catch (error) { prepared.error = error; }
  return prepared;
}

/** Release the completed connection exactly once. Retain it for keep, otherwise close it. Also close retained connections never transferred to run. */
export function settleEngineRun(deps: EngineRunDeps, prepared: PreparedEngineRun | undefined, keep: boolean): void {
  if (!prepared) return;
  const { connection, reuse, launch } = prepared;
  prepared.connection = undefined;
  prepared.reuse = undefined;
  if (reuse) void deps.keepalive.discard(prepared.scope, reuse);
  if (!connection) return;
  if (keep && launch) deps.keepalive.park(prepared.key, prepared.scope, launch, connection);
  else void deps.keepalive.discard(prepared.scope, connection);
}
