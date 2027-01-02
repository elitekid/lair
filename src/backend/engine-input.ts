// Assemble engine prompts and context, formerly part of runEngineWith in service.ts.
import type { Attachment, EngineId, SentFrom, Session, Turn } from '../shared/contracts';
import { answerLanguageLine, engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import type { AppTool } from './engine-contract';
import { isAcpEngine } from '../logic/engines';
import { wire, wireLocal } from '../shared/i18n/wire';
import { deliveryOnlyText } from './delegation/contract';
import { restartLines } from './handoff';
import type { ContextBlocks } from './sent-context';
import { publishMemoryReused } from './turn-state';

/** Additional instructions heading below the edited text in a branch carrying the first request. */
export const BRANCH_EXTRA_HEAD = /* i18n-keep: Korean variant of engine input selected by reply language */ '추가 지시:';
/** Use the caller's conversation reply language because the heading becomes part of the branch prompt. */
export const branchExtraHead = (language: InstructionLanguage): string => wireLocal(wire('wireExtra.branch.extraHead'), BRANCH_EXTRA_HEAD, language);

/** Notice prepended to the first request after moving the working directory. */
function relocationNotice(turn: Turn, language: InstructionLanguage): string | undefined {
  if (!turn.relocated) return undefined;
  return engineText(ENGINE_TEXT.relocation, language).notice(turn.relocated.from, turn.relocated.to);
}

/**
 * Tell the first request after a lost one that the previous work broke off midway. Skip turns the engine never received.
 * Nothing is recorded: the next request sees this turn as the previous one.
 */
function brokenOffNotice(session: Session, turn: Turn, language: InstructionLanguage): string | undefined {
  const at = session.turns.findIndex(item => item.id === turn.id);
  const previous = (at < 0 ? session.turns : session.turns.slice(0, at)).filter(item => item.dispatch !== 'pending').at(-1);
  // A lost turn waiting for automatic recovery counts too. The recovery itself carries its own instruction.
  return previous?.status === 'unknown' || (previous?.failureCause === 'backend-exit' && !turn.recovery) ? engineText(ENGINE_TEXT.brokenOff, language) : undefined;
}

/** Narrow callbacks created once by the service. This module has no dependency on the service object. */
export interface EngineInputDeps {
  chatRefContext(turn: Turn, session: Session): string | undefined;
  sourceText(turnId: string): string | undefined;
  commonRules(engine: EngineId, folder: string, account?: string, memoryOff?: boolean): Promise<{
    text: string | undefined;
    active: ReadonlyMap<EngineId, string[]>;
  } | undefined>;
  memoryText(turn: Turn, session: Session): string | undefined;
  catalogContext(session: Session): string | undefined;
  stopContext(session: Session, turn: Pick<Turn, 'id'>, language: InstructionLanguage): string | undefined;
  appActionsOn(): boolean;
  restartLong(session: Session, turn: Turn): boolean;
  /** Delegation rules only when delegate is attached to this request's engine, otherwise undefined. */
  delegationRules(session: Session, turn: Turn, appTools: AppTool[] | undefined, active?: ReadonlyMap<EngineId, string[]>): string | undefined;
  /** Select unsent blocks from the three candidates and reserve pending fingerprints for this request. */
  pickBlocks(session: Session, turn: Turn, resumeThreadId: string | undefined, blocks: ContextBlocks): ContextBlocks;
}

export interface EngineInputRequest {
  preview?(before: (string | undefined)[], after: (string | undefined)[]): void;
  session: Session;
  turn: Turn;
  language: InstructionLanguage;
  appTools: AppTool[] | undefined;
  reattached: Attachment[];
  /** Engine conversation ID to resume. Absent for new conversations, including temporary ones. */
  resumeThreadId?: string;
}

/** Tell the engine that another chat's AI wrote this text. */
function relayedLine(from: SentFrom | undefined, sessionId: string, language: InstructionLanguage): string | undefined {
  return (from?.via === 'ai' && from.sessionId !== sessionId) || (from?.via === 'remote' && from.ai)
    ? engineText(ENGINE_TEXT.relayedApproval, language)(from.via === 'ai' ? from.sessionId : undefined) : undefined;
}

/** Ask for an answer that sounds right read aloud. */
const spokenLine = (spoken: true | undefined, language: InstructionLanguage) => spoken ? engineText(ENGINE_TEXT.spokenReply, language) : undefined;

/** Text added to a running request, preceded by the same schedule stop line, chat excerpts, voice chat line and sender line a new request would carry. */
export function steerText(text: string, from: SentFrom | undefined, spoken: true | undefined, sessionId: string, language: InstructionLanguage, stopLine: string | undefined, chatRefs: string | undefined): string {
  return [stopLine, chatRefs, spokenLine(spoken, language), relayedLine(from, sessionId, language), text].filter(Boolean).join('\n\n');
}

/** Build the engine run prompt and context. Invoke context callbacks only as needed. */
export async function engineRequestText(deps: EngineInputDeps, input: EngineInputRequest): Promise<{ prompt: string; context: string | undefined; appToolsContext: string | undefined }> {
  const { session, turn, language, appTools, reattached } = input;
  const common = turn.execution ? await deps.commonRules(turn.execution.engine, turn.execution.projectPath, turn.execution.account?.id, session.memoryOff) : undefined;
  const answerLine = turn.answerLanguage ? answerLanguageLine(turn.answerLanguage, language) : undefined;
  // Tell child conversations about their parent and forwarding status on every request. Include reporting only when its app channel is enabled.
  const childT = session.parent && deps.appActionsOn() ? engineText(ENGINE_TEXT.childLine, language) : undefined;
  const childLine = childT && (turn.noParentReport ? childT.fromUser : childT.fromParent)(session.parent!.sessionId);
  // Approvals relayed by another chat's AI need the user's own words. A remote AI's chat lives on another computer, so no link.
  // Later turns inherit an origin: skip it when the first turn carrying it only delivered results, since no AI wrote a request here.
  const sent = deps.appActionsOn() && turn.prompt ? turn.sentFrom : undefined;
  const first = sent && session.turns.find(item => JSON.stringify(item.sentFrom) === JSON.stringify(sent));
  const from = first && first.delivery && !first.prompt.trim() ? undefined : sent;
  const relayed = relayedLine(from, session.id, language);
  // Include only when the request receives the fresh-start tool. For delegation results without user text, also include the continuation check.
  const restartTool = Boolean(appTools?.some(tool => tool.name === 'restart_and_continue'));
  const longLine = restartLines(language, { long: restartTool && deps.restartLong(session, turn), deliveryOnly: restartTool && !turn.prompt.trim() && Boolean(turn.delivery) });
  // Result-only requests have no user text. Prepend the delegation results and handoff text.
  const prompt = turn.prompt || (turn.delivery ? deliveryOnlyText(language) : '');
  // End context with the reply language immediately before the prompt for all three engines. Grok gets it every time even with session-only rules.
  // ACP tool availability depends on this request's initialize response. Pass delegation rules to the engine connection via appToolsContext outside context.
  const rules = deps.delegationRules(session, turn, appTools, common?.active);
  const acpRules = rules !== undefined && Boolean(turn.execution) && isAcpEngine(turn.execution!.engine);
  // Skip shared memory, delegation rules and output directory guidance already delivered successfully to this engine conversation (sent-context.ts).
  const outputLine = turn.execution?.outputFolder ? engineText(ENGINE_TEXT.outputFolder, language)(turn.execution.outputFolder) : undefined;
  const memory = deps.memoryText(turn, session);
  const blocks: ContextBlocks = deps.pickBlocks(session, turn, input.resumeThreadId, { memory, rules: acpRules ? undefined : rules, output: outputLine });
  if (turn.memory?.state === 'sent') publishMemoryReused(turn.memory, Boolean(memory) && blocks.memory === undefined);
  const stopLine = deps.appActionsOn() ? deps.stopContext(session, turn, language) : undefined;
  const before = [turn.handoff?.text, brokenOffNotice(session, turn, language), relocationNotice(turn, language),
    // List additional folders fixed at request start (as in EngineInput.folders) on one line per request.
    turn.execution?.folders?.length ? engineText(ENGINE_TEXT.additionalFolders, language)(turn.execution.folders.join(', ')) : undefined,
    // Separate output directory for the source conversation, fixed at request start.
    blocks.output, turn.delivery?.text, deps.chatRefContext(turn, session), deps.sourceText(turn.id)];
  const after = [
    session.settingsAssistant ? deps.catalogContext(session) : undefined, longLine,
    // Prefix for scheduled request completion conditions. Keep it out of the user prompt.
    stopLine, blocks.rules, childLine, relayed, spokenLine(turn.requestSource?.spoken, language), answerLine,
    reattached.length ? engineText(SERVICE_ENGINE_TEXT.temporaryReattach, language)(reattached.length) : undefined];
  input.preview?.(before, after);
  const context = [...before, common?.text, blocks.memory, ...after]
    .filter(Boolean).join('\n\n') || undefined;
  return { prompt, context, appToolsContext: acpRules ? rules : undefined };
}
