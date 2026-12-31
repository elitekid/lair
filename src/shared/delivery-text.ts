// The backend and delivery preview use the same formatter for delegation result bundles.
import { ENGINE_LABELS, type Delegation } from './contracts';
import { engineText, ENGINE_TEXT, NO_TRANSLATE, type InstructionLanguage } from './engine-text.js';

// Assemble unchanged fragments from the delivery table in src/shared/engine-text.ts.

/** For completed delegations excluding command and write modes, send only DELIVERY_RESULT_HEAD characters above this limit and direct readers to the result action for the rest. */
export const DELIVERY_RESULT_FULL = 8000;
export const DELIVERY_RESULT_HEAD = 6000;

/** Build the bundle header in the chat's instruction language at call time to avoid freezing it during module initialization. */
export function deliveryHead(language: InstructionLanguage): string { return engineText(ENGINE_TEXT.delivery, language).head; }
/** Final line for bundles sent as steering instructions to an active request. */
export function deliverySteerTail(language: InstructionLanguage): string { return engineText(ENGINE_TEXT.delivery, language).steerTail; }

export function delegationStatusLabels(language: InstructionLanguage): Record<Delegation['status'], string> { return engineText(ENGINE_TEXT.delivery, language).status; }

/** Delegating request label. A person's direct delegation has no matching turn, so name the human source and include direct.requestId. */
export function deliveryTurnLabel(item: Delegation, turnNumber: number, language: InstructionLanguage): string {
  const T = engineText(ENGINE_TEXT.delivery, language);
  // An AI can hand work off through the same path. Label that one by its request like any other delegation.
  const from = item.direct?.sentFrom;
  if (item.origin === 'direct' && item.direct && from?.via !== 'ai' && !(from?.via === 'remote' && from.ai)) return T.turnDirect(item.direct.requestId);
  return turnNumber > 0 ? T.turnNth(turnNumber) : T.turnUnknown;
}

/**
 * One delegation section. Receive full task and result separately because snapshots omit them. turnNumber is one-based or nonpositive if unknown.
 */
export function deliveryBlock(item: Delegation, task: string, result: string, turnNumber: number, language: InstructionLanguage,
  activityLine?: string, cutLong = false, reportLine?: string): string {
  const T = engineText(ENGINE_TEXT.delivery, language);
  const TAG = NO_TRANSLATE.deliveryTag;
  const command = item.mode === 'command';
  const attrs = [`${T.attrId}="${item.id.slice(0, 8)}"`, command ? `${T.attrTarget}="${T.targetShell}"` : `${T.attrTarget}="${ENGINE_LABELS[item.engine!] ?? item.engine} ${item.model}"`,
    `${T.attrMode}="${command ? T.modeCommand : item.mode === 'research' ? T.modeResearch : item.mode === 'write' ? T.modeWrite : item.mode === 'check' ? T.modeCheck : T.modeGenerate}"`, `${T.attrState}="${T.status[item.status]}"`,
    `${T.attrTurn}="${deliveryTurnLabel(item, turnNumber, language)}"`].join(' ');
  if (command) {
    // Include command, exit status, output file and output tail for completion, failure, timeout and cancellation. Escape only closing markers so output cannot masquerade as instructions.
    const exit = item.status === 'timeout' ? T.exitTimeout(item.timeoutMinutes) : item.status === 'stopped' ? T.exitStopped : item.status === 'unknown' ? T.exitUnknown
      : item.exitCode === null || item.exitCode === undefined ? T.exitSignal : T.exitCode(item.exitCode);
    const lines = [T.commandLine((item.command ?? '').slice(0, 500).replace(/[\uD800-\uDBFF]$/, ''), (item.command ?? '').length > 500), exit];
    if (item.outputFile && !item.outputFileError) lines.push(T.outputFile(item.outputFile, !!item.outputTruncated));
    if (item.outputFileError) lines.push(T.outputFileError(item.outputFileError));
    if (item.error) lines.push(T.note(item.error));
    if (item.status === 'interrupted') lines.push(T.restartNotice);
    if (item.status === 'unknown') lines.push(T.unknownBody(item.unknownReason ?? ''));
    lines.push(T.outputTail(result.length ? result : T.noOutput));
    return `<${TAG} ${attrs}>\n${lines.join('\n').replaceAll(`</${TAG}`, `<\\/${TAG}`)}\n</${TAG}>`;
  }
  // Shorten long completed non-write results only when follow-up read actions are enabled (cutLong). Drop a trailing high surrogate to avoid splitting a pair.
  const cut = cutLong && item.status === 'completed' && item.mode !== 'write' && result.length > DELIVERY_RESULT_FULL;
  const shown = cut && (result.charCodeAt(DELIVERY_RESULT_HEAD - 1) & 0xFC00) === 0xD800 ? DELIVERY_RESULT_HEAD - 1 : DELIVERY_RESULT_HEAD;
  const base = item.status === 'completed'
    ? `${cut ? `${result.slice(0, shown)}${T.resultHead(result.length, shown, item.id)}` : result}${item.resultTruncated ? T.resultTruncated : ''}`
    : item.status === 'stopped' ? T.stoppedBody : item.status === 'interrupted' ? T.restartNotice
      : item.status === 'unknown' ? T.unknownBody(item.unknownReason ?? '') : T.failedBody(item.error ?? '');
  // Include partial replies and tool failure diagnostics for incomplete delegations. Completed ones already have result text and need only diagnostics.
  const failures = item.toolFailures?.length
    ? T.failuresLine(item.toolFailures.slice(0, 5).map(entry => `${entry.tool}/${entry.stage}/${entry.kind}: ${entry.message.slice(0, 100).replace(/[\uD800-\uDBFF]$/, '')}`).join(' | ')
      + (item.toolFailures.length > 5 ? ` (+${item.toolFailures.length - 5})` : '')) : '';
  const partial = item.status !== 'completed' && item.partialResult?.trim() ? T.partialBody(item.partialResult) : '';
  const body = [base, partial, activityLine, failures].filter(Boolean).join('\n');
  // Escape only closing markers so result text cannot end the block and appear to be instructions.
  // Insert the backend report unchanged after the first task line, applying the same closing marker escaping to its worker summary.
  const safe = [reportLine, body].filter(Boolean).join('\n').replaceAll(`</${TAG}`, `<\\/${TAG}`);
  return `<${TAG} ${attrs}>\n${T.taskFirstLine(task.split('\n')[0].slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''))}\n${safe}\n</${TAG}>`;
}

/** Join the header and sections with blank lines. Set steerTail to append the final steering line. */
export function deliveryText(blocks: string[], steerTail: boolean, language: InstructionLanguage): string {
  const text = [deliveryHead(language), ...blocks].join('\n\n');
  return steerTail ? `${text}\n\n${deliverySteerTail(language)}` : text;
}
