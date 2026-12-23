import { tickProgressRows } from './work-delegation-line.js';
import { syncChatFold } from './chat-folds.js';
import { t as policyText } from '../shared/i18n/policy.js';
// Delegation cards and delivery rows follow earlier tray conventions for headers, timing and delays
// (including 3- and 7-minute thresholds and delay and extended delay labels). Place cards under the originating turn
// to connect delegations to their requests.
import { DELEGATION_LONG_SECONDS, type NativeAgent, type AppRequest, type Delegation, type DelegationApplyOp, type DelegationAttempt, type DelegationChangeResult, type EngineId, type QueuedRequest, type Session, type Steer, type Turn } from '../shared/contracts.js';
import { engineDisplayName } from './engine-label.js';
import { delegationLongSeconds, delegationWarnAt } from '../logic/delegation-time.js';
import { undoSources } from '../logic/write-undo.js';
import { engineBrand, engineMarkColor } from './brand.js';
import { icon } from './icon-render.js';
import { createBusyGroup, type BusyStep } from './busy.js';
import { openChanges } from './changes.js';
import { confirmDialog, toast } from './modals.js';
import { targetLabel } from './model-picker.js';
import { showTextPanel, tokenLabel, type TextMeta } from './panels.js';
import { delegationChangeBlock } from './direct-delegation.js';
import { choiceText } from './start-choice-view.js';
import { jumpToTurnMessage } from './chat.js';
import { openPopover, type PopoverHandle } from './popover.js';
import { active, app, openSession, paneSession, refreshAllAndWait, scheduleRender, sessionPanes, type Pane } from './state.js';
import { } from './view-only.js';
import { answerDetail } from './answer-detail.js';
import { flashMessage, formatElapsed, formatRelativeTime, messageOf, node } from './util.js';
import { reviveTurns } from './turn-park.js';
import { activitySection, autoReadIds, commandOutput, delegationResult, resultMarkdown, saveDelegationFile } from './delegation-result.js';
import { FOLLOWUP_LIMIT } from '../shared/delegation-types.js';
import { wire, wireLocal } from '../shared/i18n/wire.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as resultText } from '../shared/i18n/result.js';
import { t as fpText } from '../shared/i18n/file-preview.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as panesText } from '../shared/i18n/panes.js';

const WARN_SEC = 180;
/**
 * Delay thresholds in seconds. Workers warn at 80% of the runtime timeout (delegationWarnAt) without an extended stage.
 * Commands keep the three-minute warning and shared backend 30-minute extended threshold. Count from acceptance (createdAt).
 */
type DelayItem = Pick<Delegation, 'mode' | 'timeoutMinutes' | 'createdAt' | 'deadlineAt'>;
const longSec = (item: DelayItem): number => item.mode === 'command' ? delegationLongSeconds(item) : Infinity;
const warnSec = (item: DelayItem): number => {
  if (item.mode === 'command') return WARN_SEC;
  const at = (delegationWarnAt(item) - Date.parse(item.createdAt)) / 1000;
  return Number.isFinite(at) ? Math.max(0, at) : Infinity;
};
// Store status codes only and call t() at display time.
const modeLabel = (mode: Delegation['mode']): string => resultText(`result.deleg.mode.${mode}`);
// Label completed partial, blocked or unstructured reports and failed empty results by outcome code. Preserve is-status classes.
const endedLabel = (status: Exclude<Delegation['status'], 'running'>, outcome: Delegation['outcome'], waitingApply = false): string => {
  const shown = status === 'completed' && (outcome === 'partial' || outcome === 'blocked' || outcome === 'unstructured') ? outcome
    : status === 'failed' && outcome === 'empty' ? outcome : undefined;
  return resultText(shown ? `result.deleg.outcome.${shown}` : status === 'completed' && waitingApply ? 'result.deleg.ended.applyWaiting' : `result.deleg.ended.${status}`);
};
/** Write results awaiting application get a header label based only on backend snapshot display fields. */
const applyWaiting = (item: Delegation): boolean => item.applyWaiting === true;
const attemptLabel = (status: DelegationAttempt['status']): string => resultText(`result.deleg.attempt.${status}`);
const FILE_ROWS = 200;

/** Delegations with stop requests in flight. */
const stopping = new Set<string>();

/** Assignee engine for the icon (none for shell) and display name. */
function targetInfo(item: Delegation): { engine?: EngineId; name: string } {
  if (item.mode !== 'command' && item.engine && item.model) return { engine: item.engine, name: targetLabel(item.engine, item.model, item.account && item.account.id !== 'default' ? item.account.id : undefined) };
  return { name: resultText('result.deleg.shell') };
}

function target(item: Delegation): string {
  return targetInfo(item).name;
}

/** Split trailing parenthesized model tags like (1M context) from names and move tags into tooltips. */
function splitTag(name: string): { name: string; tag: string } {
  const found = /^(.*\S)\s*(\([^()]*\))$/.exec(name);
  return found ? { name: found[1], tag: found[2] } : { name, tag: '' };
}

/** Title assignee combines a decorative engine-colored icon (secondary text color for shell) with the untagged name. */
function targetNode(item: Delegation): HTMLElement {
  const info = { ...targetInfo(item), name: splitTag(targetInfo(item).name).name };
  const mark = node('span', 'ld-target-icon');
  mark.setAttribute('aria-hidden', 'true');
  mark.style.color = info.engine ? engineMarkColor(info.engine) : 'var(--text-secondary)';
  mark.innerHTML = info.engine ? engineBrand(info.engine, 14) : icon('terminal-window', 14);
  const wrap = node('span', 'ld-target');
  wrap.append(mark, info.name);
  return wrap;
}

/**
 * Show muted icon, model and effort on the title's right. Append account names only for nondefault accounts.
 * Include full engine, account and speed details in the tooltip.
 */
function whoNode(item: Delegation): HTMLElement {
  const wrap = targetNode(item);
  wrap.classList.add('ld-who');
  const account = item.account && item.account.id !== 'default' ? item.account.name : '';
  // Keep text in one span so narrow layouts ellipsize.
  const text = node('span', 'ld-who-text', [wrap.lastChild?.textContent ?? '', item.effort ?? '', account].filter(Boolean).join(' · '));
  wrap.lastChild?.remove();
  wrap.append(text);
  wrap.title = [targetInfo(item).name, item.effort ?? '', item.account?.name ?? '', item.speed ? speedText(item) : ''].filter(Boolean).join(' · ');
  return wrap;
}

/** Header speed uses the account's model list label (default account if absent), falling back to the ID. */
function speedText(item: Delegation): string {
  if (!item.speed) return '';
  const info = item.engine ? app.snapshot?.engines[item.engine] : undefined;
  const models = item.account && item.account.id !== 'default' ? info?.accounts?.find(account => account.id === item.account!.id)?.models : info?.models;
  return models?.find(model => model.id === item.model)?.speeds?.find(speed => speed.id === item.speed)?.label ?? item.speed;
}

function firstLine(text: string): string {
  return text.split('\n').map(line => line.trim()).find(Boolean) ?? '';
}

/** Show the approaching deadline label only within this many seconds. */
const DEADLINE_SOON_SEC = 300;

/** Approaching or overdue label, empty for unknown or distant deadlines. */
function deadlineText(left: number): string {
  if (!Number.isFinite(left) || left > DEADLINE_SOON_SEC) return '';
  return left > 0 ? resultText('result.deleg.card.deadlineSoon', { time: formatElapsed(left) }) : resultText('result.deleg.card.deadlinePassed');
}

function runningText(seconds: number, warnAt: number, longAt: number, time = formatElapsed(seconds)): string {
  return resultText(seconds >= longAt ? 'result.deleg.runningLong' : seconds >= warnAt ? 'result.deleg.runningWarn' : 'result.deleg.running', { time });
}

/** Delay stage tooltip, empty during normal operation. */
function slowTip(seconds: number, warnAt: number, longAt: number): string {
  if (seconds >= longAt) return resultText('result.deleg.slowLongTip', { time: formatElapsed(longAt) });
  return seconds >= warnAt ? resultText('result.deleg.slowTip', { time: formatElapsed(warnAt) }) : '';
}

/** Omit command exit code suffixes when withExit is false for path row facts. */
function stateText(item: Delegation, withExit = true): string {
  if (item.status === 'running') return runningText(Math.max(0, (Date.now() - Date.parse(item.createdAt)) / 1000), warnSec(item), longSec(item));
  const took = item.completedAt ? (Date.parse(item.completedAt) - Date.parse(item.createdAt)) / 1000 : NaN;
  const exit = withExit && item.mode === 'command' && typeof item.exitCode === 'number' && !(item.exitCode === 0 && item.status === 'completed') ? resultText('result.deleg.exitSuffix', { code: item.exitCode }) : '';
  const label = item.mode === 'write' && item.mainApply?.state === 'conflict' && item.mainApply.conflicts
    ? convoText('convo.progress.merge', { n: item.mainApply.conflicts })
    : endedLabel(item.status, item.outcome, applyWaiting(item));
  return `${Number.isFinite(took) && took >= 0 ? resultText('result.deleg.endedTook', { label, time: formatElapsed(Math.max(1, took)) }) : label}${exit}`;
}

/** correctedAt exists without a correction delivery record yet. */
const correctionPending = (item: Delegation): boolean => item.correctedAt !== undefined && item.correctionDeliveredTurnId === undefined;

/** Check delivery to the main model via queue, sending turn and delivery history in order. */
// Derive batch wait reasons from state. Prefer running siblings on this turn (waitGroup), then a running main turn (waitMain).
function waitReason(session: Session, item: Delegation): 'waitMain' | 'waitGroup' {
  const turn = session.turns.find(entry => entry.id === item.turnId);
  const siblingRunning = (session.delegations ?? []).some(other => other.id !== item.id && other.turnId === item.turnId && other.status === 'running' && !other.deliveryCanceled);
  return !siblingRunning && turn && active(turn.status) ? 'waitMain' : 'waitGroup';
}

function deliveryText(session: Session, item: Delegation): string {
  if (item.status === 'running') return '';
  // After reporting an unknown outcome show pending correction even after interruption recovery until sent.
  if (item.status === 'interrupted' && !(item.deliveredTurnId && correctionPending(item))) return resultText('result.deleg.delivery.interrupted');
  // After reporting an unknown outcome show pending correction instead of delivered until sent.
  if (item.deliveredTurnId) return resultText(correctionPending(item) ? 'result.deleg.delivery.correctionPending' : 'result.deleg.delivery.delivered');
  // Prefer current queue state, otherwise the latest steering state, including older rejected or deferred instructions returned to the queue.
  const queued = session.queue?.find(entry => entry.delivery?.includes(item.id));
  if (queued) return resultText(queued.state === 'held' ? 'result.deleg.delivery.held' : 'result.deleg.delivery.queued');
  // For results sent as steering on a running turn show that instruction's status.
  const steered = session.turns.flatMap(turn => turn.steers ?? []).filter(steer => steer.delivery?.includes(item.id)).at(-1);
  if (steered) return steered.status === 'delivered' ? resultText('result.deleg.delivery.delivered') : steerStateText(steered.status);
  if (session.turns.some(turn => turn.delivery?.delegationIds.includes(item.id))) return resultText('result.deleg.delivery.sendingTurn');
  if (item.deliveryWait === true) return resultText(`result.deleg.delivery.${waitReason(session, item)}`);
  return resultText('result.deleg.delivery.cancelled');
}

type TokenUsage = { inputTokens: number; outputTokens: number; cachedInputTokens?: number | null };

/** Split fresh input and cached reads when known, otherwise show total input only. */
export function usageText(usage: TokenUsage): string {
  const cached = usage.cachedInputTokens;
  if (cached == null || cached > usage.inputTokens) return resultText('result.deleg.usage.plain', { input: tokenLabel(usage.inputTokens), output: tokenLabel(usage.outputTokens), outputN: usage.outputTokens });
  const fresh = tokenLabel(Math.max(0, usage.inputTokens - cached));
  return cached > 0 ? resultText('result.deleg.usage.cached', { input: fresh, cached: tokenLabel(cached), output: tokenLabel(usage.outputTokens), outputN: usage.outputTokens })
    : resultText('result.deleg.usage.plain', { input: fresh, output: tokenLabel(usage.outputTokens), outputN: usage.outputTokens });
}

/** Usage tooltip shows totals and breakdown when cache reads are known, otherwise append unknownCache after input. */
export function usageTitle(usage: TokenUsage, unknownCache = ''): string {
  const cached = usage.cachedInputTokens;
  const full = (value: number) => value.toLocaleString(uiLocale());
  const output = resultText('result.deleg.usage.output', { n: full(usage.outputTokens), count: usage.outputTokens });
  // Cache reads exceeding total input indicate an unusable breakdown despite reported data.
  if (cached != null && cached > usage.inputTokens) return resultText('result.deleg.usage.noSplit', { input: full(usage.inputTokens), inputN: usage.inputTokens, output });
  if (cached == null) return resultText('result.deleg.usage.inputUnknownCache', { input: full(usage.inputTokens), inputN: usage.inputTokens, extra: unknownCache, output });
  return resultText('result.deleg.usage.split', { input: full(usage.inputTokens), inputN: usage.inputTokens, fresh: full(Math.max(0, usage.inputTokens - cached)), cached: full(cached), output });
}

/** Worker usage and tooltip. */
function usageLine(item: Delegation): { text: string; title: string; short: string } | null {
  // Show write usage per candidate. A separate unknown delegation total would conflict with candidate values.
  if (item.status === 'running' || item.mode === 'command' || item.mode === 'write') return null;
  // For multiple runs use the backend sum of known runs and append the number of unknown runs if any. Show single runs directly.
  const total = item.usageTotal;
  const multi = total && total.runs > 1 ? total : undefined;
  const usage = multi ? (multi.known > 0 ? multi : undefined) : item.usage;
  const cost = multi ? (multi.costKnown ? multi.costUsd : undefined) : item.costUsd;
  const cacheWrite = multi ? multi.cacheWriteTokens : item.usage?.cacheWriteTokens;
  const missing = multi ? multi.runs - multi.known : 0;
  const tokens = usage ? usageText(usage) : resultText('result.deleg.usage.workerUnknown');
  const suffix = usage && multi && missing > 0 ? ` ${resultText('result.deleg.usage.someUnknown', { runs: multi.runs, missing })}` : '';
  const text = usage ? resultText('result.deleg.usage.worker', { usage: tokens }) + suffix : tokens;
  const short = tokens + suffix;
  const title = [
    usage ? usageTitle(usage) : resultText('result.deleg.usage.workerNotReported'),
    cacheWrite ? resultText('result.deleg.usage.cacheWrite', { n: cacheWrite.toLocaleString(uiLocale()) }) : '',
    item.engineModels?.length ? resultText('result.deleg.usage.models', { models: item.engineModels.join(', ') }) : '',
    cost !== undefined ? resultText('result.deleg.usage.costWorker', { engine: item.engine ? engineDisplayName(item.engine) ?? item.engine : resultText('result.deleg.shell'), cost: cost.toFixed(4) }) : '',
    resultText('result.deleg.usage.notAdded'),
  ].filter(Boolean).join('\n');
  return { text, title, short };
}

async function stop(session: Session, item: Delegation, button: HTMLButtonElement) {
  if (stopping.has(item.id) || app.backendUnavailable) return;
  stopping.add(item.id);
  button.disabled = true;
  button.textContent = resultText('result.deleg.stopping');
  scheduleRender();
  try { await window.lair.request({ kind: 'stop-delegation', sessionId: session.id, delegationId: item.id }); }
  catch (reason) { toast(resultText('result.deleg.stopFailed', { reason: messageOf(reason) }), 5000); }
  finally { stopping.delete(item.id); scheduleRender(); /* Redraw immediately after clearing progress without waiting for a full refresh. */ await refreshAllAndWait(); scheduleRender(); }
}

const answering = new Set<string>();
/** Pending approvals for verification commands and command retries share item rows, collapsed full details and one-time allow or deny controls. */
export function approvalLine(session: Session, item: Delegation, pending: NonNullable<Delegation['pendingApproval']>, blockWhy = delegationChangeBlock()): HTMLElement {
  const box = node('section', 'lair-approval is-pending ld-approval');
  box.dataset.approvalId = pending.id;
  const head = node('div', 'lair-approval-head');
  head.append(node('span', 'lair-approval-title', resultText(item.status === 'running' ? 'result.deleg.card.approval.head' : 'result.deleg.card.approval.retryHead')));
  const fields = node('dl', 'lair-approval-fields');
  for (const [label, value] of [
    [chatText('chat.approval.field.action'), firstLine(pending.command)],
    [chatText('chat.approval.field.folder'), pending.cwd],
    [chatText('chat.approval.field.reason'), pending.reason || chatText('chat.approval.noReason')],
  ]) {
    const dd = node('dd');
    dd.append(node('code', '', value));
    fields.append(node('dt', '', label), dd);
  }
  const details = node('details', 'lair-approval-details');
  details.append(node('summary', '', resultText('result.deleg.card.approval.full')), node('pre', '', pending.command));
  box.append(head, fields, details);
  if (blockWhy) { box.append(node('p', 'ld-delivery', blockWhy)); return box; }
  const actions = node('div', 'lair-approval-actions');
  for (const decision of ['accept', 'decline'] as const) {
    const button = node('button', decision === 'accept' ? 'btn btn-primary' : 'btn btn-ghost', decision === 'accept' ? chatText('chat.approval.allowOnce') : chatText('chat.approval.deny'));
    button.type = 'button';
    button.disabled = answering.has(pending.id) || app.backendUnavailable;
    button.addEventListener('click', () => { void answerApproval(session, item, pending.id, decision); });
    actions.append(button);
  }
  box.append(actions);
  return box;
}
async function answerApproval(session: Session, item: Delegation, approvalId: string, decision: 'accept' | 'decline') {
  if (answering.has(approvalId) || app.backendUnavailable) return;
  answering.add(approvalId);
  scheduleRender();
  try { await window.lair.request({ kind: 'delegation-approval', sessionId: session.id, delegationId: item.id, approvalId, decision }); }
  catch (reason) { toast(`${resultText('result.deleg.card.approval.failed')} ${messageOf(reason)}`, 7000); }
  finally { answering.delete(approvalId); scheduleRender(); await refreshAllAndWait(); scheduleRender(); }
}

/** Report manual confirmation of process termination. Keep outcome unknown and lift only retry, restart and occupancy restrictions. */
const releasing = new Set<string>();
async function releaseDelegation(session: Session, item: Delegation, button: HTMLButtonElement) {
  if (releasing.has(item.id) || app.backendUnavailable) return;
  const ok = await confirmDialog({ title: resultText('result.deleg.card.releaseConfirmTitle'), body: resultText('result.deleg.card.releaseConfirmBody'), confirmLabel: resultText('result.deleg.card.release'), cancelLabel: resultText('result.deleg.write.cancel') });
  if (!ok) return;
  releasing.add(item.id);
  button.disabled = true;
  button.textContent = resultText('result.deleg.card.releasing');
  scheduleRender();
  try { await window.lair.request({ kind: 'delegation-release', sessionId: session.id, delegationId: item.id }); }
  catch (reason) { toast(`${resultText('result.deleg.card.releaseFailed')} ${messageOf(reason)}`, 7000); }
  finally { releasing.delete(item.id); scheduleRender(); await refreshAllAndWait(); scheduleRender(); }
}

// Older entries lack source keys. Mask only Node executable path patterns in startup errors there.
const LEGACY_ELECTRON_SPAWN = /\bspawn\s+(?:[^\r\n]*[\\/])?Electron(?:\.exe)?\s+E[A-Z]+\b/i;

function delegationErrorText(item: Delegation): string {
  const text = wireLocal(item.errorI18n, item.error ?? '');
  if (item.mode !== 'command' || (item.status !== 'failed' && !commandEndUnreported(item)) || item.exitCode !== undefined || item.errorI18n?.args?.failureKey) return text;
  if (!LEGACY_ELECTRON_SPAWN.test(text)) return text;
  return wireLocal(wire('wireWork.command.supervisorFailed'), '');
}

function commandEndUnreported(item: Delegation): boolean {
  return item.mode === 'command' && item.status === 'unknown' && item.unknownReasonI18n?.key === 'wireWork.unknown.noReport';
}

/** Command results include full command, working directory, exit code, absolute output path and output tail. */
function commandPanel(item: Delegation, head: string, task: string, result: string, missing?: true): { nodes: HTMLElement[]; meta: TextMeta } {
  const exit = item.status === 'running' ? '' : item.exitCode === undefined ? '' : item.exitCode === null ? resultText('result.deleg.panel.exitNone') : resultText('result.deleg.panel.exit', { code: item.exitCode });
  // Put target, mode, status and exit code in the header and directory and output file in the info panel.
  const meta: TextMeta = { parts: [target(item), modeLabel(item.mode), stateText(item, false)], ...(exit ? { status: exit } : {}), chip: fpText('filePreview.info.delegation'), path: item.directory,
    lines: [stateText(item, false), resultText('result.deleg.panel.folder', { path: item.directory }), exit,
      item.outputFile ? resultText(item.outputTruncated ? 'result.deleg.panel.outputCut' : 'result.deleg.panel.outputFile', { path: item.outputFile }) : '',
      item.outputFileError ? resultText('result.deleg.panel.outputFileError', { error: wireLocal(item.outputFileErrorI18n, item.outputFileError).slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '') }) : ''].filter(Boolean) };
  const nodes: HTMLElement[] = [];
  nodes.push(node('div', 'lair-rules-heading', resultText('result.deleg.panel.command')), node('pre', 'lair-preview-text', item.command ?? task));
  const unreported = commandEndUnreported(item);
  if (unreported && (result || missing) && item.error) nodes.push(node('p', 'lair-preview-notice', delegationErrorText(item)));
  if (result) nodes.push(...commandOutput(result));
  else nodes.push(node('p', 'lair-preview-notice', missing ? resultText('result.deleg.panel.resultMissing') : item.status === 'running' ? resultText('result.deleg.panel.notDone')
    : item.error ? resultText('result.deleg.panel.noResultError', { error: delegationErrorText(item) }).trimEnd()
    : unreported ? resultText('result.deleg.panel.unknownNoResult', { reason: '' }).trim()
    : resultText('result.deleg.panel.noOutput')));
  return { nodes, meta };
}

/** Show full instructions and results in file preview. Read on opening since UI state omits full text. */
export function openDelegation(session: Session, item: Delegation, opener: HTMLElement) {
  const turn = session.turns.find(entry => entry.id === item.turnId);
  const head = resultText('result.deleg.panel.head', { target: target(item), mode: modeLabel(item.mode) });
  void showTextPanel(resultText(item.hasResult ? 'result.deleg.panel.titleResult' : 'result.deleg.panel.titleTask'), { sessionId: session.id, turnId: item.turnId, jumpKind: 'result',
    sourceLabel: head, prompt: turn?.prompt }, opener, resultText('result.deleg.panel.loading'), async () => {
    const { task, result, missing, activity } = await window.lair.readDelegation(session.id, item.id);
    if (item.mode === 'command') {
      const command = commandPanel(item, head, task, result, missing);
      return { nodes: [...command.nodes, ...activitySection(activity)], meta: command.meta };
    }
    const usage = usageLine(item);
    // Separate the requested header target from the worker's actual reported model and cost.
    // Place model, mode and status on the path row, tokens at right and directory and cost in the info panel.
    const label = item.engine ? engineDisplayName(item.engine) ?? item.engine : resultText('result.deleg.shell');
    const meta: TextMeta = { parts: [item.engineModels?.length ? item.engineModels.join(', ') : target(item), ...(item.effort ? [item.effort] : []), modeLabel(item.mode), stateText(item)],
      ...(usage ? { status: usage.short, statusTitle: usage.title } : {}), chip: fpText('filePreview.info.delegation'), path: item.directory,
      lines: [stateText(item), resultText('result.deleg.panel.folder', { path: item.directory }), usage?.text ?? '',
        item.engineModels?.length ? resultText('result.deleg.panel.runModels', { models: item.engineModels.join(', ') }) : '',
        item.costUsd !== undefined ? resultText('result.deleg.panel.workerCost', { engine: label, cost: item.costUsd.toFixed(4) }) : ''].filter(Boolean),
      // The header icon saves existing result text to a file.
      ...(result ? { action: { icon: 'download-simple', label: resultText('result.deleg.save'), run: () => { void saveDelegationFile(session.id, item.id); } } } : {}) };
    const nodes: HTMLElement[] = [];
    // Show progress while active, read once on opening. Also show the results section below if text already exists.
    if (item.status === 'running') {
      const left = item.deadlineAt ? (Date.parse(item.deadlineAt) - Date.now()) / 1000 : NaN;
      nodes.push(node('div', 'lair-rules-heading', resultText('result.deleg.panel.progressHeading')),
        node('p', 'lair-preview-notice', [item.progress ? resultText('result.deleg.card.progress', { tools: item.progress.tools, last: item.progress.last ?? '' }) : '',
          Number.isFinite(left) ? (left > 0 ? resultText('result.deleg.card.deadlineLeft', { time: formatElapsed(left) }) : resultText('result.deleg.card.deadlinePassed')) : ''].filter(Boolean).join(' · ')
          || panesText('panes.deleg.stageRunning')),
        node('p', 'lair-preview-notice', resultText('result.deleg.panel.progressNote')));
    }
    if (result) {
      const body = node('div', 'message-content ld-result-body');
      body.dataset.replySession = session.id;
      body.dataset.replyTurn = item.turnId;
      body.dataset.replyDelegation = item.id;
      body.innerHTML = resultMarkdown(result);
      nodes.push(node('div', 'lair-rules-heading', resultText(item.resultTruncated ? 'result.deleg.panel.resultCutHeading' : 'result.deleg.panel.resultHeading')), body);
    } else if (missing) {
      // Backend missing indicates the stored result text file could not be found.
      nodes.push(node('p', 'lair-preview-notice', resultText('result.deleg.panel.resultMissing')));
    } else if (item.status !== 'running') {
      nodes.push(node('p', 'lair-preview-notice', item.status === 'unknown' ? resultText('result.deleg.panel.unknownNoResult', { reason: item.unknownReason ? wireLocal(item.unknownReasonI18n, item.unknownReason) : '' }).trim()
        : item.error ? resultText('result.deleg.panel.noResultError', { error: wireLocal(item.errorI18n, item.error) }) : item.status === 'stopped' ? resultText('result.deleg.panel.stoppedNoResult') : resultText('result.deleg.panel.noResultText')));
    }
    nodes.push(...activitySection(activity));
    // Collapse original task text at the bottom.
    const taskFold = node('details', 'ld-activity-output');
    taskFold.append(node('summary', '', resultText('result.deleg.panel.taskOriginal')), node('pre', 'lair-preview-text', task));
    nodes.push(taskFold);
    return { nodes, meta };
  }, resultText('result.deleg.panel.loadFailed'));
}

/** Full delegation result text prepended to the request. */
export function openDelivery(session: Session, turn: Turn, opener: HTMLElement) {
  const count = turn.delivery?.delegationIds.length ?? 0;
  void showTextPanel(resultText('result.deleg.delivery.panelTitle'), { sessionId: session.id, turnId: turn.id, jumpKind: 'attachment',
    sourceLabel: resultText('result.deleg.delivery.panelSource', { engine: engineDisplayName(turn.execution?.engine ?? 'claude'), n: count }), prompt: turn.prompt || undefined },
  opener, resultText('result.deleg.delivery.panelLoading'), async () => {
    const { text } = await window.lair.readDelivery(session.id, turn.id);
    // Split app-generated headers by line only for display. Use line one for path facts and the rest for the info panel.
    const [headLine, ...restLines] = resultText('result.deleg.delivery.panelHead', { n: count, chars: text.length.toLocaleString(uiLocale()) }).split('\n');
    return { nodes: [node('pre', 'lair-preview-text', text)], meta: { parts: [headLine], lines: restLines.filter(Boolean), chip: fpText('filePreview.info.delivery') } };
  }, resultText('result.deleg.delivery.panelFailed'));
}

// ---------------------------------------------------------------------------
// Write cards support candidate rows, change previews, application confirmation, undo and discard all.
// Reuse confirmDialog and list classes from isolated copy application in worktree-ui.ts.
// ---------------------------------------------------------------------------

/** Send apply, undo or discard requests and refresh UI state. Notify on thrown rejections and return null. */
async function changeRequest(request: Extract<AppRequest, { kind: 'delegation-change' }>, failure: string, step?: BusyStep): Promise<DelegationChangeResult | null> {
  const send = async (): Promise<DelegationChangeResult | null> => {
    try { return await window.lair.request(request); }
    catch (reason) { toast(`${failure} ${messageOf(reason)}`, 7000); return null; }
    finally { await refreshAllAndWait(); scheduleRender(); }
  };
  return step ? step('', send()) : send();
}

/** Group apply, discard, undo, cancel scheduling and apply now by delegation ID. Run one action per delegation at a time. */
const changeBusy = createBusyGroup();

async function dropCopies(session: Session, item: Delegation, step?: BusyStep) {
  const ok = await confirmDialog({ title: resultText('result.deleg.write.dropKept'),
    // Warn that new ignored files exist only in the retained copy and will disappear with it.
    body: resultText('result.deleg.write.dropKeptConfirm')
      + (item.write?.attempts.some(attempt => attempt.place && attempt.ignoredNew?.length) ? ` ${resultText('result.deleg.write.discardIgnoredNote')}` : ''),
    confirmLabel: resultText('result.deleg.write.dropKept'), danger: true, defaultCancel: true });
  if (!ok) return;
  const result = await changeRequest({ kind: 'delegation-change', action: 'discard', sessionId: session.id, delegationId: item.id }, resultText('result.deleg.write.discardFailed'), step);
  if (result) toast(wireLocal(result.messageI18n, result.message), 5000);
}

async function undoApply(session: Session, item: Delegation, index: number, step?: BusyStep) {
  const ok = await confirmDialog({ title: resultText('result.deleg.write.undoTitle'), body: resultText('result.deleg.write.undoBody', { index }),
    confirmLabel: resultText('result.deleg.write.undoConfirm'), danger: true, defaultCancel: true });
  if (!ok) return;
  const result = await changeRequest({ kind: 'delegation-change', action: 'undo', sessionId: session.id, delegationId: item.id }, resultText('result.deleg.write.undoFailed'), step);
  if (result) toast(wireLocal(result.messageI18n, result.message), 7000);
}

function attemptUsage(attempt: DelegationAttempt): { text: string; title: string } | null {
  if (attempt.status === 'running' || attempt.status === 'preparing') return null;
  const usage = attempt.usage;
  if (!usage && !attempt.workerStarted && attempt.status !== 'completed' && attempt.costUsd === undefined && !attempt.engineModels?.length) return null;
  const title = [usage ? usageTitle(usage) : resultText('result.deleg.usage.workerNotReported'), attempt.engineModels?.length ? resultText('result.deleg.usage.models', { models: attempt.engineModels.join(', ') }) : '',
    attempt.costUsd !== undefined ? resultText('result.deleg.usage.costAttempt', { engine: engineDisplayName(attempt.engine) ?? attempt.engine, cost: attempt.costUsd.toFixed(4) }) : '',
    resultText('result.deleg.usage.notAdded')].filter(Boolean).join('\n');
  return { text: usage ? resultText('result.deleg.usage.worker', { usage: usageText(usage) }) : resultText('result.deleg.usage.workerUnknown'), title };
}

function attemptRow(session: Session, item: Delegation, attempt: DelegationAttempt): HTMLElement {
  const row = node('div', `ld-attempt is-${attempt.status}`);
  const files = attempt.files ?? [];
  const added = files.reduce((sum, file) => sum + (file.added ?? 0), 0);
  const removed = files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
  const stopped = attempt.status === 'timeout' || attempt.status === 'stopped' || attempt.status === 'interrupted';
  const line = node('div', 'ld-foot');
  const label = [
    item.write!.attempts.length > 1 ? resultText('result.deleg.write.attemptLabel', { index: attempt.index }) : '',
    attempt.status === 'completed' ? '' : attemptLabel(attempt.status),
    stopped && files.length ? resultText('result.deleg.write.stoppedResult') : '',
    attempt.account && attempt.account.id !== item.account?.id ? attempt.account.name : '',
  ].filter(Boolean).join(' · ');
  const done = attempt.status !== 'running' && attempt.status !== 'preparing';
  // Candidate retained because the worker created files in ignored folders. Hover for paths.
  const ignoredKept = !files.length && done && !attempt.filesError && attempt.place && attempt.ignoredNew?.length ? attempt.ignoredNew : undefined;
  const changed = files.length
    ? resultText('result.deleg.write.changedFiles', { n: files.length, added, removed })
    : ignoredKept ? resultText('result.deleg.write.noChangeIgnoredKept', { n: ignoredKept.length })
    : done && !attempt.filesError ? resultText(attempt.placeRemoved ? attempt.placeRemoved.reason === 'no-changes-ignored' ? 'result.deleg.write.noChangeIgnoredRemoved' : 'result.deleg.write.noChangeRemoved' : 'result.deleg.write.noChange') : '';
  if (label || changed) {
    const span = node('span', 'ld-usage', [label, changed].filter(Boolean).join(' · '));
    if (ignoredKept) span.title = ignoredKept.join('\n');
    line.append(span);
  }
  const usage = attemptUsage(attempt);
  if (usage) { const text = node('span', 'ld-usage', usage.text); text.title = usage.title; line.append(text); }
  const actions = node('span', 'ld-actions');
  // Keep change previews available in view-only mode.
  if (files.length) {
    const view = node('button', 'lair-handoff-open', resultText('result.deleg.write.viewChanges'));
    view.type = 'button';
    view.disabled = app.backendUnavailable || app.restarting;
    view.addEventListener('click', () => { void openChanges(item.directory, view, undefined, { delegation: { sessionId: session.id, delegationId: item.id, attemptId: attempt.id, index: attempt.index } }); });
    actions.append(view);
  }
  if (actions.childElementCount) line.append(actions);
  if (line.childElementCount) row.append(line);
  // Localize cleanup failures by code without parsing backend messages.
  const why = attempt.reapFailed ? resultText('result.deleg.attempt.reapFailed')
    : attempt.blocked !== undefined ? wireLocal(attempt.blockedI18n, attempt.blocked).slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '')
    : attempt.filesError !== undefined ? wireLocal(attempt.filesErrorI18n, attempt.filesError).slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '') : undefined;
  if (why) row.append(node('p', 'ld-delivery', why));
  if ((attempt.status === 'failed' || attempt.status === 'timeout') && attempt.error) row.append(node('p', 'ld-error', firstLine(wireLocal(attempt.errorI18n, attempt.error))));
  return row;
}

const opResultLabel = (result: DelegationApplyOp['files'][number]['result']): string => resultText(`result.deleg.write.op.${result}`);
const applyStageLabel = (stage: DelegationApplyOp['stage']): string => resultText(`result.deleg.write.applyStage.${stage}`);
const undoStageLabel = (stage: DelegationApplyOp['stage']): string => resultText(`result.deleg.write.undoStage.${stage}`);

function opFiles(op: DelegationApplyOp, title: string): HTMLElement {
  // Reserve warning colors for incomplete writes (partial, failed or stopped). Use normal file list text for completed work.
  const detail = node('details', `ld-partial-detail${op.stage === 'done' && !op.files.some(file => file.result === 'failed') ? '' : ' is-warn'}`);
  detail.append(node('summary', '', title));
  const list = node('ul', 'lair-wt-files');
  for (const file of op.files.slice(0, FILE_ROWS)) {
    const row = node('li', 'lair-wt-file');
    row.append(node('span', 'lair-wt-file-path', file.path), node('span', 'lair-wt-file-size', `${file.merged === true && file.result === 'written' ? resultText('result.deleg.write.op.merged') : opResultLabel(file.result)}${file.reason ? ` · ${wireLocal(file.reasonI18n, file.reason)}` : ''}`));
    list.append(row);
  }
  if (op.files.length > FILE_ROWS) list.append(node('li', 'lair-wt-file', resultText('result.deleg.write.more', { n: (op.files.length - FILE_ROWS).toLocaleString(uiLocale()) })));
  detail.append(list);
  if (op.error) detail.append(node('p', 'ld-error', wireLocal(op.errorI18n, op.error)));
  return detail;
}

/**
 * Footer includes discard all and apply or undo history. Show ops independently of outcome, retaining partial, interrupted and undone operations.
 * Only done applications produce applied. Show applied then undone when the latest undo is done.
 */
function writeFoot(session: Session, item: Delegation, write: NonNullable<Delegation['write']>, blockWhy: string): HTMLElement | null {
  const outcome = write.outcome;
  const ops = write.ops ?? [];
  const live = write.attempts.some(attempt => attempt.status === 'running' || attempt.status === 'preparing');
  const unavailable = app.backendUnavailable || app.restarting;
  const busy = ops.some(op => op.stage === 'preparing' || op.stage === 'writing');
  /** Recheck action availability when the group finishes using render-time application state and current server state. */
  const canAct = (): boolean => !(app.backendUnavailable || app.restarting || busy);
  const lastApply = ops.filter(op => op.kind === 'apply').at(-1);
  const lastUndo = ops.filter(op => op.kind === 'undo').at(-1);
  const sources = undoSources(write);
  const attemptIndex = (id: string) => write.attempts.find(attempt => attempt.id === id)?.index ?? '';
  const count = (op: DelegationApplyOp, ...results: string[]) => op.files.filter(file => results.includes(file.result)).length;
  if (!outcome && (live || !write.attempts.length) && !ops.length) return null;
  const wrap = node('div', 'ld-partial');
  const foot = node('div', 'ld-foot');
  const actions = node('span', 'ld-actions');
  const details: HTMLElement[] = [];
  if (outcome?.kind === 'discarded') foot.append(node('span', 'ld-delivery', resultText('result.deleg.write.discarded', { time: formatRelativeTime(outcome.at) })));
  if (lastApply) {
    const undoneAfter = lastUndo?.stage === 'done' && ops.indexOf(lastUndo) > ops.indexOf(lastApply);
    // Show only application results here since undo gets a separate following row.
    const stage = applyStageLabel(lastApply.stage);
    foot.append(node('span', `ld-delivery${lastApply.stage === 'done' && !undoneAfter ? ' is-done' : ''}`,
      resultText('result.deleg.write.applyLine', { index: attemptIndex(lastApply.attemptId), stage, time: formatRelativeTime(lastApply.completedAt ?? lastApply.startedAt),
        written: count(lastApply, 'written'), deleted: count(lastApply, 'deleted'), skipped: count(lastApply, 'skipped'), failed: count(lastApply, 'failed') })));
    if (lastApply.by === 'main' && item.mainApply?.by !== 'auto' && item.mainApply?.state !== 'done') foot.append(node('span', 'ld-delivery', resultText('result.deleg.card.appliedByMain')));
    details.push(opFiles(lastApply, resultText('result.deleg.write.applyDetail')));
  }
  if (lastUndo && (ops.indexOf(lastUndo) > ops.indexOf(lastApply ?? lastUndo) || !lastApply)) {
    foot.append(node('span', `ld-delivery${lastUndo.stage === 'done' ? ' is-done' : ''}`,
      resultText('result.deleg.write.undoLine', { stage: undoStageLabel(lastUndo.stage), time: formatRelativeTime(lastUndo.completedAt ?? lastUndo.startedAt),
        reverted: count(lastUndo, 'written', 'deleted'), skipped: count(lastUndo, 'skipped'), failed: count(lastUndo, 'failed') })));
    details.push(opFiles(lastUndo, resultText('result.deleg.write.undoDetail')));
  }
  // Hide blocked undo and discard buttons since the gate rejects them. Show the reason once below the card.
  if (!blockWhy && sources.length && !live) {
    const undo = node('button', 'lair-handoff-open', resultText('result.deleg.write.undo'));
    undo.type = 'button';
    undo.disabled = unavailable || busy;
    undo.addEventListener('click', () => { void changeBusy.run(item.id, 'undo', step => undoApply(session, item, sources.length > 1 ? 0 : Number(attemptIndex(sources[0].attemptId)) || 0, step), { manual: true }); });
    changeBusy.paint(item.id, 'undo', undo, canAct);
    actions.append(undo);
  }
  if (!blockWhy && outcome?.kind === 'applied' && !live && write.attempts.some(attempt => attempt.place)) {
    const dropKept = node('button', 'lair-handoff-open', resultText('result.deleg.write.dropKept'));
    dropKept.type = 'button';
    dropKept.disabled = unavailable || busy;
    dropKept.title = resultText('result.deleg.write.dropKeptTip');
    dropKept.addEventListener('click', () => { void changeBusy.run(item.id, 'discard', step => dropCopies(session, item, step), { manual: true }); });
    changeBusy.paint(item.id, 'discard', dropKept, canAct);
    actions.append(dropKept);
  }
  if (actions.childElementCount) foot.append(actions);
  if (!details.length) return foot.childElementCount ? foot : null;
  wrap.append(foot, ...details);
  return wrap;
}

function writeBody(session: Session, item: Delegation, card: HTMLElement, blockWhy: string) {
  const write = item.write;
  if (!write) return;
  const list = node('div', 'ld-attempts');
  for (const attempt of write.attempts) {
    const row = attemptRow(session, item, attempt);
    if (row.childElementCount) list.append(row);
  }
  if (list.childElementCount) card.append(list);
  const foot = writeFoot(session, item, write, blockWhy);
  if (foot) card.append(foot);
}

export function progressDelegationName(item: Delegation) {
  return (item.mode === 'command' ? item.description : item.task)?.trim().split('\n', 1)[0] || convoText('convo.work.deleg.commandTitle');
}

function delegationCard(session: Session, item: Delegation, auto: ReadonlySet<string>, progress?: 'row' | 'child'): HTMLElement {
  const card = node('div', `lair-delegation is-${item.status}${item.pendingApproval ? ' is-approval' : ''}`);
  card.dataset.msgId = `delegation:${item.id}`;
  card.dataset.ts = item.createdAt;
  card.dataset.sessionId = session.id;
  if ((item.hasResult || (item.status !== 'completed' && (item.partialResult || item.archived?.partialResult))) && item.mode !== 'command') card.dataset.delegSave = '1';
  const head = node('div', 'ld-head');
  const title = node('span', 'ld-title');
  // The title shows only the role, or the mode when the role is missing (direct or explicitly targeted delegations).
  // Move mode, account, speed and model tags into the tooltip.
  // whoNode shows the engine icon, model and effort at the right of the header.
  title.append(item.role ? policyText(`policy.role.${item.role}`) : modeLabel(item.mode));
  const modeTip = item.mode === 'check' ? resultText('result.deleg.mode.checkTip') : '';
  const detailLine = [modeLabel(item.mode), item.account?.name ?? '', item.speed ? speedText(item) : '', splitTag(targetInfo(item).name).tag].filter(Boolean).join(' · ');
  const followupTip = item.followupOf ? resultText('result.deleg.card.followupLine', { n: item.followupCount ?? 1, limit: FOLLOWUP_LIMIT, from: item.followupOf.slice(0, 8) }) : '';
  // With resolved.by show explicit target, role, mode default role or settings default plus parenthesized policy layer. Older records show only the layer.
  const decided = item.resolved ? resultText('result.deleg.card.resolvedLine', { by: resultText(`result.deleg.card.resolvedBy.${item.resolved.by}`) })
    + (item.policySource ? ` (${policyText(`policy.source.${item.policySource}`)})` : '')
    : item.policySource ? policyText('policy.sourceLine', { source: policyText(`policy.source.${item.policySource}`) }) : '';
  const filledTitle = item.resolved?.filled?.length ? resultText('result.deleg.card.filledTitle', { fields: item.resolved.filled.map(name => ['engine', 'model', 'effort', 'account'].includes(name) ? resultText(`result.deleg.card.filled.${name as 'engine' | 'model' | 'effort' | 'account'}`) : name).join(', ') }) : '';
  const policyLine = (item.role || item.resolved) && item.mode !== 'command' ? [decided, item.account?.name ?? policyText('policy.accountDefault')].filter(Boolean).join(' · ') : '';
  // Start with the full title so narrow panes still expose truncated text.
  title.title = [`${title.textContent ?? ''} · ${target(item)}${item.effort ? ` · ${item.effort}` : ''}`, detailLine, policyLine, filledTitle, followupTip, modeTip].filter(Boolean).join('\n');
  head.append(node('span', 'ld-dot'), title, whoNode(item));
  title.classList.add('has-who');
  const state = node('span', 'ld-state', stateText(item));
  state.setAttribute('role', 'status');
  if (item.status === 'running') {
    const seconds = (Date.now() - Date.parse(item.createdAt)) / 1000;
    state.dataset.delegStarted = String(Date.parse(item.createdAt));
    startDelegationTicker();
    state.dataset.delegWarn = String(warnSec(item));
    state.dataset.delegLong = String(longSec(item));
    state.classList.toggle('is-warn', seconds >= warnSec(item) && seconds < longSec(item));
    state.classList.toggle('is-long', seconds >= longSec(item));
    // Show only elapsed time during normal runs. Keep running text in accessible names and delay messages.
    state.setAttribute('aria-label', state.textContent ?? '');
    if (seconds < warnSec(item)) state.textContent = formatElapsed(seconds);
    state.title = slowTip(seconds, warnSec(item), longSec(item));
    state.dataset.delegSlow = seconds >= longSec(item) ? '2' : seconds >= warnSec(item) ? '1' : '0';
  }
  // Command task is a one-line description or command prefix. Keep the full command in title.
  const taskLine = firstLine(item.mode === 'command' ? item.description || item.task || item.command || '' : item.task);
  const task = node('p', 'ld-task', taskLine);
  task.title = item.mode === 'command' ? item.command ?? item.task : item.task;
  // Show the actual command on one monospace line with ellipsis and full hover text. Show execution directory only if different from the conversation's.
  const commandNodes: HTMLElement[] = [];
  // Always show the command. Without a description omit the redundant task prefix row to preserve whitespace and avoid duplication.
  const commandOnly = item.mode === 'command' && Boolean(item.command) && !item.description;
  if (item.mode === 'command' && item.command) {
    const line = node('p', 'ld-command', firstLine(item.command));
    line.title = item.command;
    commandNodes.push(line);
    if (item.directory && item.directory !== session.projectPath) {
      const dir = node('p', 'ld-command-dir', resultText('result.deleg.card.commandFolder', { path: item.directory }));
      dir.title = item.directory;
      commandNodes.push(dir);
    }
  }
  // Append additional task lines as text nodes hidden except in detailed view. Leave command delegations unchanged.
  if (item.mode !== 'command') {
    const lines = item.task.split('\n');
    const at = lines.findIndex(line => line.trim());
    const rest = at >= 0 ? lines.slice(at + 1).join('\n').trim() : '';
    if (rest) task.append(node('span', 'ld-task-rest', `\n${rest}`));
  }
  // Order task, result status, then necessary actions.
  const status = node('div', 'ld-status');
  status.append(state);
  card.append(head, ...(commandOnly ? [] : [task]), ...commandNodes, status);
  // Move resolution source into header tooltip. Retain one reason line only when limits or similar conditions change target or account.
  const fallback = item.fallback ? policyText('policy.fallback', { reason: wireLocal(item.fallbackI18n, item.fallback) }) : undefined;
  const choice = item.startChoice ? choiceText(item.startChoice, 'delegation') : undefined;
  if (fallback || choice) card.append(node('p', 'ld-delivery', [fallback, choice].filter(Boolean).join(' · ')));
  if (item.origin === 'direct') {
    const direct = node('p', 'ld-delivery dd-by-human', resultText('result.deleg.card.byHuman'));
    const first = firstLine(item.direct?.task ?? '');
    if (first && first !== taskLine) direct.append(` · ${resultText('result.deleg.card.directTask', { task: first })}`);
    if (item.direct?.task) direct.title = item.direct.task;
    card.append(direct);
  }
  // Show yellow text only from five minutes before deadline. tickDelegations updates it.
  if (item.status === 'running' && item.deadlineAt && Number.isFinite(Date.parse(item.deadlineAt))) {
    const line = node('p', 'ld-deadline', deadlineText((Date.parse(item.deadlineAt) - Date.now()) / 1000));
    line.dataset.delegDeadline = String(Date.parse(item.deadlineAt));
    line.hidden = !line.textContent;
    line.title = resultText('result.deleg.card.deadlineTitle', { at: new Date(item.deadlineAt).toLocaleString(uiLocale()) });
    card.append(line);
  }
  if (item.leftover) card.append(node('p', 'ld-delivery', resultText('result.deleg.card.leftover')));
  for (const handoff of item.handoffs ?? []) card.append(node('p', 'ld-delivery', resultText('result.deleg.card.handoff', handoff)));
  if (item.mainApply && item.mode === 'write' && item.mainApply.state !== 'conflict') {
    const owner = item.mainApply.by === 'user' ? 'userApply' : item.mainApply.by === 'auto' ? 'autoApply' : 'mainApply';
    const line = node('p', `ld-delivery${item.mainApply.state === 'done' ? ' is-done' : ''}`, resultText(`result.deleg.card.${owner}.${item.mainApply.state}`));
    if (item.mainApply.detail) line.title = item.mainApply.detail;
    card.append(line);
  }
  if ((item.status === 'failed' || item.status === 'timeout' || commandEndUnreported(item)) && item.error) card.append(node('p', 'ld-error', firstLine(delegationErrorText(item))));
  if (item.status === 'unknown' && item.unknownReason && !commandEndUnreported(item)) card.append(node('p', 'ld-error', firstLine(wireLocal(item.unknownReasonI18n, item.unknownReason))));
  const blockWhy = delegationChangeBlock();
  if (item.pendingApproval && progress !== 'row') card.append(approvalLine(session, item, item.pendingApproval, blockWhy));
  const resultArea = delegationResult(session, item, auto, Boolean(progress));
  if (resultArea) card.append(resultArea);
  const foot = node('div', 'ld-foot');
  const delivery = deliveryText(session, item);
  if (delivery) foot.append(node('span', 'ld-delivery', delivery));
  const usage = usageLine(item);
  if (usage && !item.usage && !item.usageTotal?.known) {
    const text = node('span', 'ld-usage', usage.text);
    text.title = usage.title;
    foot.append(text);
  }
  const actions = node('span', 'ld-actions');
  if (!progress) {
    const view = node('button', 'ld-open-detail', '›');
    view.type = 'button';
    const label = resultText('result.deleg.card.view');
    view.setAttribute('aria-label', label);
    view.title = usage ? `${label}\n${usage.text}\n${usage.title}` : label;
    view.disabled = app.backendUnavailable || app.restarting;
    head.append(view);
  }
  // Offer stop, termination confirmation and command approval only locally or on full-access remote devices. request-gate rejects view-only access.
  // When blocked replace controls with one reason per card.
  let blockShown = Boolean(item.pendingApproval && blockWhy);
  const showBlock = (): void => {
    if (blockShown) return;
    blockShown = true;
    actions.append(node('span', 'ld-delivery', blockWhy));
  };
  if (item.status === 'running') {
    if (blockWhy) showBlock();
    else {
      const halt = node('button', 'lair-handoff-open ld-stop', stopping.has(item.id) ? resultText('result.deleg.stopping') : resultText('result.deleg.stop'));
      halt.type = 'button';
      halt.title = resultText('result.deleg.stopTitle');
      halt.disabled = stopping.has(item.id) || app.backendUnavailable;
      halt.addEventListener('click', () => { void stop(session, item, halt); });
      actions.append(halt);
    }
  }
  // For unknown outcomes with a live or unverifiable process, users can manually confirm termination to lift restrictions.
  if (item.status === 'unknown' && item.mode !== 'write' && !item.unknownReleasedAt && item.unknownProcess !== 'gone' && blockWhy) {
    showBlock();
  } else if (item.status === 'unknown' && item.mode !== 'write' && !item.unknownReleasedAt && item.unknownProcess !== 'gone') {
    const release = node('button', 'lair-handoff-open', releasing.has(item.id) ? resultText('result.deleg.card.releasing') : resultText('result.deleg.card.release'));
    release.type = 'button';
    release.title = resultText('result.deleg.card.releaseTitle');
    release.disabled = releasing.has(item.id) || app.backendUnavailable || app.restarting;
    release.addEventListener('click', () => { void releaseDelegation(session, item, release); });
    actions.append(release);
  }
  if (actions.childElementCount) foot.append(actions);
  if (foot.childElementCount) card.append(foot);
  if (item.mode === 'write') writeBody(session, item, card, blockWhy);
  return card;
}

// Handle turn and direct delegations once per group. Cards added on expansion use the same opening path.
function bindDelegationOpen(group: HTMLElement, session: Session, items: Delegation[]) {
  group.addEventListener('click', event => {
    const target = event.target;
    if (!(target instanceof Element) || event.defaultPrevented) return;
    const card = target.closest<HTMLElement>('.lair-delegation[data-msg-id]');
    if (!card) return;
    const view = card.querySelector<HTMLButtonElement>(':scope > .ld-head > .ld-open-detail');
    if (!view || view.disabled || app.backendUnavailable || app.restarting) return;
    if (target !== view) {
      if (event.detail > 1) return;
      if (target.closest('button, a, input, textarea, select, label, summary, [role="button"], [role="link"], [contenteditable]')) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(card, true)) return;
    }
    const id = card.dataset.msgId?.slice('delegation:'.length);
    const item = items.find(entry => entry.id === id);
    if (!item) return;
    openDelegation(session, item, view);
  });
}

/** Return this turn's delegations and their list for card keys. */
export function delegationsOf(session: Session, turn: Turn): Delegation[] {
  return (session.delegations ?? []).filter(item => item.turnId === turn.id);
}

/** Compact view folds only successful completed delegations with normal reports, no pending approvals and fully applied writes into the work line. */
export function quietDelegation(item: Delegation): boolean {
  // Keep startChoice and fallback reasons ungrouped so users need not open both group and card to see why.
  return item.status === 'completed' && !item.pendingApproval && !item.startChoice && !item.fallback && (item.mode !== 'write' || item.mainApply?.state === 'done')
    && item.outcome !== 'partial' && item.outcome !== 'blocked' && item.outcome !== 'unstructured' && item.outcome !== 'empty';
}

/**
 * Attach one turn's cards together without inter-turn spacing. Groups preceding steering instructions take a suffix
 * based on the first delegation ID to distinguish groups.
 */
export function delegationCards(session: Session, items: Delegation[], groupTail?: string, progress?: 'row' | 'child'): HTMLElement[] {
  if (!items.length) return [];
  const group = node('div', 'lair-delegations');
  if (!progress) bindDelegationOpen(group, session, items);
  group.dataset.msgId = groupTail ? `delegations:${items[0].turnId}:${groupTail}` : `delegations:${items[0].turnId}`;
  group.dataset.ts = items[0].createdAt;
  const auto = autoReadIds(session.delegations ?? items);
  // Bundle two or more successful completions with normal reports, no pending approvals and fully applied writes. Build regular cards on expansion.
  // Leave single cards ungrouped to avoid collapsing a lone success while cards with reasons remain expanded.
  // Partition bundled and remaining cards in one pass.
  const quiet: Delegation[] = [];
  const rest: Delegation[] = [];
  const quietFlags = items.map(quietDelegation);
  const bundled = quietFlags.filter(Boolean).length >= 2;
  items.forEach((item, at) => (bundled && quietFlags[at] ? quiet : rest).push(item));
  // Key expansion by group ID independent of membership so completion changing the first delegation preserves expansion.
  if (quiet.length) group.append(bundleRow(session, quiet, auto, `${session.id}:${group.dataset.msgId}`));
  group.append(...rest.map(item => delegationCard(session, item, auto, progress)));
  return [group];
}

/** Expanded bundles keyed by conversation ID and group ID survive redraws. */
const openBundles = new Set<string>();
/** Explicit user collapses override detailed view's default expansion as with opened and closed in delegation-result.ts. */
const closedBundles = new Set<string>();
const BUNDLE_MEMORY = 50;
/** Expansion sync per visible bundle button, released with the button. */
const bundlePainters = new WeakMap<HTMLElement, () => void>();

/** Evict oldest insertions first above the limit. */
function remember(set: Set<string>, key: string): void {
  set.delete(key);
  set.add(key);
  if (set.size > BUNDLE_MEMORY) set.delete(set.values().next().value as string);
}

const bundleOpen = (key: string): boolean => openBundles.has(key) || (answerDetail() === 'full' && !closedBundles.has(key));

/** On reply detail changes sync only visible bundle expansion without recreating elements. */
export function repaintBundleFolds(): void {
  document.querySelectorAll<HTMLElement>('.lair-delegations .ld-bundle').forEach(button => bundlePainters.get(button)?.());
}

/** Show completed delegation count and per-mode counts in first appearance order, e.g. two research and one write. */
function bundleLabel(items: Delegation[]): string {
  const counts = new Map<Delegation['mode'], number>();
  for (const item of items) counts.set(item.mode, (counts.get(item.mode) ?? 0) + 1);
  return [resultText('result.deleg.bundle.label', { n: items.length }), ...[...counts].map(([mode, n]) => `${modeLabel(mode)} ${n}`)].join(' · ');
}

/** The successful bundle button is .ld-bundle with space-separated data-delegation-ids for budget-bar and attention DOM activation. */
function bundleRow(session: Session, items: Delegation[], auto: ReadonlySet<string>, key: string): HTMLElement {
  const wrap = node('div', 'ld-bundle-wrap');
  const button = node('button', 'ld-bundle');
  button.type = 'button';
  button.dataset.delegationIds = items.map(item => item.id).join(' ');
  const label = node('span', 'ld-bundle-label', bundleLabel(items));
  const toggle = node('span', 'ld-bundle-toggle');
  const list = node('div', 'ld-bundle-cards');
  const paint = () => {
    const open = bundleOpen(key);
    toggle.textContent = resultText(open ? 'result.deleg.bundle.hide' : 'result.deleg.bundle.show');
    if (open && !list.childElementCount) list.append(...items.map(item => delegationCard(session, item, auto)));
    if (!open) list.replaceChildren();
    list.hidden = !open;
    syncChatFold(button, open, list);
  };
  button.addEventListener('click', () => {
    // Invert visible state so a hidden pane missing detail changes still responds correctly on first click despite stale memory.
    const open = button.getAttribute('aria-expanded') !== 'true';
    // Remember collapses regardless of detail level.
    if (open) { remember(openBundles, key); closedBundles.delete(key); } else { openBundles.delete(key); remember(closedBundles, key); }
    // On expansion release bottom following and preserve the clicked row's screen position as in delegation-result.ts toggleResultOpen.
    const scroller = button.closest<HTMLElement>('.chat-container');
    const paneId = button.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId;
    const pane = paneId ? app.panes.find(item => item.id === paneId) : undefined;
    const before = open && scroller ? button.getBoundingClientRect().top : 0;
    if (open && pane) pane.follow = false;
    paint();
    if (open && scroller) {
      const shift = button.getBoundingClientRect().top - before;
      if (shift) scroller.scrollTop += shift;
    }
  });
  bundlePainters.set(button, paint);
  button.append(label, toggle);
  paint();
  wrap.append(button, list);
  return wrap;
}

/** User-created delegations (origin 'direct') lack matching turns. Collect them oldest first at conversation end. */
export function directDelegationsOf(session: Session): Delegation[] {
  return (session.delegations ?? []).filter(item => item.origin === 'direct');
}

/** Direct delegation groups reuse turn cards for approval, stop and results. */
export function directDelegationCards(session: Session, items: Delegation[]): HTMLElement[] {
  if (!items.length) return [];
  const group = node('div', 'lair-delegations dd-direct-group');
  bindDelegationOpen(group, session, items);
  group.dataset.msgId = 'delegations:direct';
  group.dataset.ts = items[0].createdAt;
  const auto = autoReadIds(session.delegations ?? items);
  group.append(node('p', 'dd-direct-title', resultText('result.deleg.card.directGroup')), ...items.map(item => delegationCard(session, item, auto)));
  return [group];
}

/** Include stop, release and approval reply progress sets in the top conversation render key to redraw on click and completion even after rejections without record changes. */
export function delegationBusyKey(): string {
  return [stopping, releasing, answering].map(set => [...set].sort().join(',')).join('|');
}

/** Include card dependencies (delivery queue items and stopping state) in the turn fragment key. */
export function delegationKey(session: Session, items: Delegation[]): unknown {
  if (!items.length) return null;
  // Include detail level since hidden panes may miss repaints on changes.
  // Include batch wait text because sibling delegations and main turn state affect it.
  // Include the folder since moving conversations affects the execution row comparison of item.directory and session.projectPath in delegationCard.
  return [session.projectPath, items, items.filter(item => item.deliveryWait === true).map(item => waitReason(session, item)), delegationChangeBlock(), answerDetail() === 'full', (session.queue ?? []).filter(entry => entry.delivery).map(entry => [entry.delivery, entry.state]),
    session.turns.flatMap(turn => turn.steers ?? []).filter(steer => steer.delivery).map(steer => [steer.delivery, steer.status]),
    items.filter(item => stopping.has(item.id) || releasing.has(item.id) || (item.pendingApproval && answering.has(item.pendingApproval.id))).map(item => [item.id, stopping.has(item.id), releasing.has(item.id)])];
}

/** Count delivery IDs in session.childResults as child results. Label child-only deliveries accordingly and split mixed counts. */
export function deliveryLabel(session: Session, ids: string[], kind: keyof typeof DELIVERY_LABELS, state = '', childIds?: string[]): string {
  // Prefer child result IDs retained on turns so types survive result cleanup.
  const subIds = new Set(childIds ?? (session.childResults ?? []).map(entry => entry.id));
  const sub = ids.filter(id => subIds.has(id)).length;
  const n = ids.length - sub;
  const [only, subOnly, mixed] = DELIVERY_LABELS[kind];
  if (!sub) return only(n, state);
  return n ? mixed(n, sub, state) : subOnly(sub, state);
}

/** Delivery labels for delegation only, child only and mixed. Use functions since argument shapes differ by key. */
const DELIVERY_LABELS = {
  arrived: [
    (n: number) => resultText('result.deleg.card.arrived', { n }),
    (n: number) => resultText('result.deleg.card.arrivedSub', { n }),
    (n: number, sub: number) => resultText('result.deleg.card.arrivedMixed', { n, sub }),
  ],
  sentWith: [
    (n: number) => resultText('result.deleg.card.sentWith', { n }),
    (n: number) => resultText('result.deleg.card.sentWithSub', { n }),
    (n: number, sub: number) => resultText('result.deleg.card.sentWithMixed', { n, sub }),
  ],
  queued: [
    (n: number) => resultText('result.deleg.card.queued', { n }),
    (n: number) => resultText('result.deleg.card.queuedSub', { n }),
    (n: number, sub: number) => resultText('result.deleg.card.queuedMixed', { n, sub }),
  ],
  queuedWaiting: [
    (n: number) => resultText('result.deleg.card.queuedWaiting', { n }),
    (n: number) => resultText('result.deleg.card.queuedWaitingSub', { n }),
    (n: number, sub: number) => resultText('result.deleg.card.queuedWaitingMixed', { n, sub }),
  ],
  steer: [
    (n: number, state: string) => resultText('result.deleg.card.steer', { n, state }),
    (n: number, state: string) => resultText('result.deleg.card.steerSub', { n, state }),
    (n: number, sub: number, state: string) => resultText('result.deleg.card.steerMixed', { n, sub, state }),
  ],
} satisfies Record<string, [(n: number, state: string) => string, (n: number, state: string) => string, (n: number, sub: number, state: string) => string]>;

/** True for turns carrying delegation results without user text. Replace the user bubble with an arrival row. */
export function deliveryOnly(turn: Turn): boolean {
  return Boolean(turn.delivery) && !turn.prompt && !turn.attachments?.length;
}

/** Queued delegation result label. Omit send timing for separately marked paused items. */
export function queuedDeliveryText(session: Session, item: QueuedRequest): string {
  return deliveryLabel(session, item.delivery ?? [], item.state === 'held' ? 'queued' : 'queuedWaiting');
}

export const steerStateText = (status: Steer['status']): string => resultText(status === 'delivered' ? 'result.deleg.delivery.steerDelivered'
  : status === 'sending' ? 'result.deleg.delivery.sending' : status === 'accepted' ? 'result.deleg.delivery.accepted' : 'result.deleg.delivery.unknown');

/** Exclude only application notices for write results already delivered on this turn. Command corrections reuse original IDs. */
export function steerDeliveryIds(steer: Steer, delivered: ReadonlySet<string>, items?: readonly Delegation[], history?: readonly Delegation[]): string[] {
  return (steer.delivery ?? []).filter(id => {
    if (!delivered.has(id)) return true;
    const item = items?.find(entry => entry.id === id) ?? history?.find(entry => entry.id === id);
    return item?.mode !== 'write' || !item.mainApply || item.mainApply.state === 'scheduled';
  });
}

export function openSteerDelivery(session: Session, turn: Turn, steer: Steer, opener: HTMLElement) {
  const ids = steer.delivery ?? [];
  void showTextPanel(resultText('result.deleg.delivery.panelTitle'), { sessionId: session.id, turnId: turn.id, jumpKind: 'attachment',
    sourceLabel: resultText('result.deleg.delivery.panelSteerSource', { engine: engineDisplayName(turn.execution?.engine ?? 'claude'), n: ids.length }), prompt: turn.prompt || undefined },
  opener, resultText('result.deleg.delivery.panelLoading'), async () => {
    // Backend reconstructs results with the same function used for engine input. Leave report lines and recipient rules to the backend.
    const subLines: HTMLElement[] = [];
    for (const id of ids) {
      if (session.delegations?.some(entry => entry.id === id)) continue;
      // For IDs absent from delegations but matching child results show a link to the child conversation.
      const child = session.childResults?.find(entry => entry.id === id);
      if (!child) continue;
      const line = node('button', 'lair-handoff-open', resultText('result.deleg.card.subResultLine', { title: child.childTitle || resultText('result.cross.untitled') }));
      line.type = 'button';
      line.addEventListener('click', () => openSession(child.childSessionId, undefined, 'human'));
      subLines.push(line);
    }
    const { text, blocks, missing, estimated } = await window.lair.request({ kind: 'delegation-steer-text', sessionId: session.id, turnId: turn.id, steerId: steer.id });
    if (missing) return { nodes: [node('p', 'lair-preview-notice', resultText('result.deleg.panel.resultMissing')), ...subLines] };
    // Split app-generated headers by line only for display. Put line one in path facts and remaining lines in the info panel.
    const [headLine, ...restLines] = resultText('result.deleg.delivery.panelSteerHead', { n: blocks + subLines.length, chars: text.length.toLocaleString(uiLocale()) }).split('\n');
    // First disclose estimates based on current settings for older records missing send-time settings.
    return { nodes: [...(estimated ? [node('p', 'lair-preview-notice', resultText('result.deleg.delivery.panelEstimated'))] : []),
      node('pre', 'lair-preview-text', text), ...subLines], meta: { parts: [headLine], lines: restLines.filter(Boolean), chip: fpText('filePreview.info.delivery') } };
  }, resultText('result.deleg.delivery.panelFailed'));
}

// Update live card elapsed times and delays every second without redrawing the list.
// Schedule only while targets exist. Skip hidden windows and stop when no targets remain.
let delegationTicker: ReturnType<typeof setInterval> | undefined;

function tickDelegations() {
  if (document.hidden) return;
  const now = Date.now();
  let patched = tickProgressRows();
  document.querySelectorAll<HTMLElement>('.ld-state[data-deleg-started]').forEach(state => {
    patched += 1;
    const seconds = Math.max(0, (now - Number(state.dataset.delegStarted)) / 1000);
    const warnAt = Number(state.dataset.delegWarn ?? WARN_SEC);
    const longAt = Number(state.dataset.delegLong) || DELEGATION_LONG_SECONDS;
    const time = formatElapsed(seconds);
    const label = runningText(seconds, warnAt, longAt, time);
    const text = seconds < warnAt ? time : label;
    if (state.getAttribute('aria-label') !== label) state.setAttribute('aria-label', label);
    if (state.textContent !== text) state.textContent = text;
    // Rebuild descriptions only on delay stage changes to avoid translating every second.
    const stage = seconds >= longAt ? '2' : seconds >= warnAt ? '1' : '0';
    if (state.dataset.delegSlow !== stage) { state.dataset.delegSlow = stage; state.title = slowTip(seconds, warnAt, longAt); }
    state.classList.toggle('is-warn', seconds >= warnAt && seconds < longAt);
    state.classList.toggle('is-long', seconds >= longAt);
  });
  // Use the same clock for approaching deadlines shown only within five minutes.
  document.querySelectorAll<HTMLElement>('.ld-deadline[data-deleg-deadline]').forEach(line => {
    const text = deadlineText((Number(line.dataset.delegDeadline) - now) / 1000);
    if (line.textContent !== text) line.textContent = text;
    line.hidden = !text;
  });
  // Update elapsed times below pane headers with the same timer only while lists are open.
  if (openPaneId) document.querySelectorAll<HTMLElement>('.ds-elapsed[data-started]').forEach(elapsed => {
    patched += 1;
    const text = panesText('panes.deleg.elapsed', { time: formatElapsed(Math.max(0, (now - Number(elapsed.dataset.started)) / 1000)) });
    if (elapsed.textContent !== text) elapsed.textContent = text;
  });
  if (!patched && delegationTicker) { clearInterval(delegationTicker); delegationTicker = undefined; }
}

/** Call at card creation. Start only the timer since elements may still be detached. */
export function startDelegationTicker() {
  if (!delegationTicker) delegationTicker = setInterval(tickDelegations, 1000);
}

/** After pane DOM reattachment or window visibility returns, update once and schedule if targets exist. */
export function ensureDelegationTicker() {
  if (delegationTicker) return;
  if (!document.querySelector('.ld-state[data-deleg-started], .ds-elapsed[data-started], [data-progress-since], .work-group.is-open .progress-child')) return;
  tickDelegations();
  startDelegationTicker();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (delegationTicker) tickDelegations(); else ensureDelegationTicker();
});

// ---------------------------------------------------------------------------
// Per-conversation delegation summary and list below each pane header. Read-only display works identically on view-only connections.
// Without separate read or parent review fields treat missing deliveredTurnId as awaiting parent review.
// ---------------------------------------------------------------------------
/** Pane with the open list. Only one can open at once. */
let openPaneId: string | null = null;
/** One shared popover handle suffices for the single open list. */
let summaryHandle: PopoverHandle | null = null;
const summaryState = new WeakMap<HTMLElement, { key: string; sessionId: string }>();
const summaryWired = new WeakSet<HTMLElement>();
const SUMMARY_LIST = 'delegation-summary-list';

/**
 * Whether a completed result is still en route and unseen by the parent. Follow deliveryText ordering.
 * Exclude canceled deliveries and older delegations ending in interruption recovery since the parent will never receive them.
 */
function awaitingParent(session: Session, item: Delegation): boolean {
  if (item.status === 'running') return false;
  if (item.status === 'interrupted' && !(item.deliveredTurnId && correctionPending(item))) return false;
  if (item.deliveredTurnId) return correctionPending(item);
  if (session.queue?.some(entry => entry.delivery?.includes(item.id))) return true;
  const steered = session.turns.flatMap(turn => turn.steers ?? []).filter(steer => steer.delivery?.includes(item.id)).at(-1);
  if (steered) return steered.status !== 'delivered';
  return session.turns.some(turn => turn.delivery?.delegationIds.includes(item.id));
}

/** Include all running tasks first, then finished results still being delivered to the parent. */
function summaryItems(session: Session): Delegation[] {
  const items = (session.delegations ?? []).filter(item => item.status === 'running' || awaitingParent(session, item));
  return [...items.filter(item => item.status === 'running'), ...items.filter(item => item.status !== 'running')];
}

/** Seconds from start until now for active tasks or finish otherwise. Unknown yields NaN as in card stateText. */
function elapsedSeconds(item: Delegation): number {
  const end = item.status === 'running' ? Date.now() : item.completedAt ? Date.parse(item.completedAt) : NaN;
  const seconds = (end - Date.parse(item.createdAt)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : NaN;
}

function delegLine(pane: Pane): HTMLElement | null {
  return pane.host?.querySelector<HTMLElement>('[data-role="pane-deleg"]') ?? null;
}

function applySummaryOpen(line: HTMLElement, pane: Pane): void {
  const open = openPaneId === pane.id;
  line.querySelector('.ds-btn')?.setAttribute('aria-expanded', String(open));
  const list = line.querySelector<HTMLElement>('.ds-list');
  list?.classList.toggle('is-open', open);
}

/** Limit list height to remaining pane space to avoid clipping. Recompute on window or split resizing while open. */
function placeSummary(pane: Pane): void {
  const line = delegLine(pane);
  const list = line?.querySelector<HTMLElement>('.ds-list');
  if (!line || !list || !pane.host) return;
  const room = pane.host.getBoundingClientRect().bottom - line.getBoundingClientRect().bottom - 8;
  list.style.maxHeight = `${Math.max(0, Math.min(320, room))}px`;
}

/** Toggle this pane's list, closing any other pane's list first. */
function setSummaryOpen(pane: Pane, open: boolean): void {
  if (!open) {
    dropSummary(pane);
    return;
  }
  const line = delegLine(pane);
  const anchor = line?.querySelector<HTMLElement>('.ds-btn');
  const content = line?.querySelector<HTMLElement>('.ds-list');
  if (!line || !anchor || !content) return;
  if (openPaneId === pane.id && summaryHandle?.open) return;
  openPaneId = pane.id;
  applySummaryOpen(line, pane);
  let mine: PopoverHandle | null = null;
  mine = openPopover({
    anchor,
    content,
    place: () => placeSummary(pane),
    observe: pane.host ? [pane.host] : [],
    onClose: () => {
      if (summaryHandle === mine) summaryHandle = null;
      if (openPaneId === pane.id) openPaneId = null;
      const closing = delegLine(pane);
      if (closing) applySummaryOpen(closing, pane);
    },
  });
  if (!mine) {
    if (openPaneId === pane.id) openPaneId = null;
    applySummaryOpen(line, pane);
    return;
  }
  summaryHandle = mine;
  // Closed lists skip elapsed updates. Sync immediately on opening and restart stopped timers.
  if (delegationTicker) tickDelegations(); else ensureDelegationTicker();
}

/** Close this pane's list if open. The registered onClose handles cleanup. */
export function dropSummary(pane: Pane): void {
  if (openPaneId !== pane.id) return;
  if (summaryHandle) summaryHandle.close(); else openPaneId = null;
}

function closeSummary(focusButton = false): void {
  const pane = sessionPanes().find(entry => entry.id === openPaneId);
  if (summaryHandle) summaryHandle.close(); else openPaneId = null;
  if (pane && focusButton) delegLine(pane)?.querySelector<HTMLElement>('.ds-btn')?.focus();
}

function wireSummary(line: HTMLElement, pane: Pane): void {
  summaryWired.add(line);
  line.addEventListener('click', event => {
    if (!(event.target as Element).closest('.ds-btn')) return;
    setSummaryOpen(pane, openPaneId !== pane.id);
  });
  line.addEventListener('keydown', event => {
    const from = event.target as HTMLElement;
    const onButton = from.classList.contains('ds-btn');
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || (!onButton && !from.closest('.ds-list'))) return;
    const buttons = Array.from(line.querySelectorAll<HTMLButtonElement>('.ds-list button:not(:disabled)'));
    if (!buttons.length) return;
    event.preventDefault();
    if (onButton) {
      if (event.key !== 'ArrowDown') return;
      setSummaryOpen(pane, true);
      buttons[0].focus();
      return;
    }
    const at = buttons.indexOf(from as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)));
    buttons[next].focus();
  });
}

/** Bring back the request holding this card if it was parked far from the viewport. */
export function reviveDelegation(pane: Pane, delegationId: string): void {
  const own = (item: Delegation) => item.id === delegationId;
  const item = paneSession(pane)?.delegations?.find(own) ?? pane.anchorRecords?.delegations.find(own);
  if (item) reviveTurns(pane, [item.turnId]);
}

/** Navigate to a rendered card and briefly highlight it. Expand a collapsed bundle once to search. Return false immediately if missing. */
function focusDelegationCard(pane: Pane, delegationId: string): boolean {
  reviveDelegation(pane, delegationId);
  const find = () => pane.host?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(`delegation:${delegationId}`)}"]`);
  let card = find();
  if (!card) {
    const bundle = pane.host?.querySelector<HTMLElement>(`.ld-bundle[data-delegation-ids~="${CSS.escape(delegationId)}"]`);
    if (bundle?.getAttribute('aria-expanded') === 'false') { bundle.click(); card = find(); }
  }
  if (!card || card.getClientRects().length === 0) return false; // Open in the panel if hidden inside a collapsed work line.
  const found = card;
  pane.follow = false;
  found.scrollIntoView({ block: 'center' });
  flashMessage(found);
  return true;
}

/** View delegation and delegation-show share navigation and highlighting. Fall back to the right panel for missing cards such as older history. */
export function showDelegation(pane: Pane, session: Session, item: Delegation, opener: HTMLElement): 'card' | 'panel' {
  if (focusDelegationCard(pane, item.id)) return 'card';
  openDelegation(session, item, opener);
  return 'panel';
}

/** delegation-bundle toggles the containing bundle like a user click. Return grouped IDs or null if absent from the pane. */
export function setDelegationBundle(pane: Pane, delegationId: string, open: boolean): string[] | null {
  reviveDelegation(pane, delegationId);
  const bundle = pane.host?.querySelector<HTMLElement>(`:is(.ld-bundle, .progress-fold)[data-delegation-ids~="${CSS.escape(delegationId)}"]`);
  if (!bundle) return null;
  const ids = bundle.dataset.delegationIds!.split(' ');
  if ((bundle.getAttribute('aria-expanded') === 'true') !== open) bundle.click();
  // Also open a collapsed enclosing work line as a user would so the expanded bundle is visible.
  if (open && bundle.getClientRects().length === 0) bundle.closest('.work-group')?.querySelector<HTMLElement>('button.work-line[aria-expanded="false"]')?.click();
  return ids;
}

function summaryRow(pane: Pane, session: Session, item: Delegation): HTMLElement {
  const row = node('div', `ds-row is-${item.status}`);
  const taskText = firstLine(item.mode === 'command' ? item.description || item.task || item.command || '' : item.task);
  const task = node('p', 'ds-task', taskText);
  task.title = item.mode === 'command' ? item.command ?? item.task : item.task;
  const who = node('span', 'ds-who');
  // Match card header role, model and effort plus status. Substitute mode for missing role.
  who.append(`${item.role ? policyText(`policy.role.${item.role}`) : modeLabel(item.mode)} · `, targetNode(item), item.effort ? ` · ${item.effort}` : '');
  const stage = node('span', 'ds-stage', item.status === 'running' ? panesText('panes.deleg.stageRunning') : endedLabel(item.status, item.outcome));
  const meta = node('p', 'ds-meta');
  meta.append(who, stage);
  const seconds = elapsedSeconds(item);
  if (Number.isFinite(seconds)) {
    const elapsed = node('span', 'ds-elapsed', panesText('panes.deleg.elapsed', { time: formatElapsed(item.status === 'running' ? seconds : Math.max(1, seconds)) }));
    if (item.status === 'running') { elapsed.dataset.started = String(Date.parse(item.createdAt)); startDelegationTicker(); }
    meta.append(elapsed);
  }
  const badge = node('span', `ds-badge${item.status === 'running' ? '' : ' is-fresh'}`, panesText(item.status === 'running' ? 'panes.deleg.badgeRunning' : 'panes.deleg.badgeFresh'));
  const actions = node('div', 'ds-actions');
  const view = node('button', 'lair-handoff-open', panesText('panes.deleg.view'));
  view.type = 'button';
  view.dataset.dsFocus = `result:${item.id}`;
  view.setAttribute('aria-label', panesText('panes.deleg.viewAria', { task: taskText }));
  view.disabled = app.backendUnavailable || app.restarting;
  // Opening delegation details preserves state without marking parent review complete.
  view.addEventListener('click', () => {
    if (showDelegation(pane, session, item, view) === 'card') closeSummary(true);
  });
  actions.append(view);
  const jump = node('button', 'lair-handoff-open', panesText('panes.deleg.jump'));
  jump.type = 'button';
  jump.dataset.dsFocus = `jump:${item.id}`;
  jump.setAttribute('aria-label', panesText('panes.deleg.jumpAria', { task: taskText }));
  jump.addEventListener('click', () => {
    closeSummary(true);
    // Go to the request bubble or the inline delegation card for offscreen requests and direct delegations.
    const turn = session.turns.find(entry => entry.id === item.turnId);
    jumpToTurnMessage(pane, item.turnId, turn ? turn.id : `delegation:${item.id}`);
  });
  actions.append(jump);
  row.append(task, meta, badge, actions);
  return row;
}

/** From status-bar.ts updates render active and undelivered delegations per conversation as a summary and list below each pane header. */
export function renderDelegationSummary(): void {
  const panes = sessionPanes();
  for (const pane of panes) {
    const line = delegLine(pane);
    if (!line) continue;
    const session = !pane.terminal ? paneSession(pane) : null;
    const items = session ? summaryItems(session) : [];
    if (!session || !items.length) {
      line.classList.add('hidden');
      summaryState.delete(line);
      dropSummary(pane);
      continue;
    }
    const state = summaryState.get(line) ?? { key: '', sessionId: '' };
    if (session.id !== state.sessionId) {
      state.sessionId = session.id;
      state.key = '';
      dropSummary(pane);
    }
    summaryState.set(line, state);
    line.classList.remove('hidden');
    const running = items.filter(item => item.status === 'running').length;
    const fresh = items.length - running;
    const last = session.turns.at(-1);
    // Prefix finished reply text when the main answer has ended but delegations still run. Omit for unknown state.
    const main = last && active(last.status) ? 'mainRunning' : last?.status === 'completed' && running ? 'mainDone' : '';
    const key = JSON.stringify([pane.id, session.id, main, uiLocale(), app.backendUnavailable, app.restarting,
      items.map(item => [item.id, item.status, item.turnId, item.task, item.description, item.command, item.mode, item.role, target(item), item.engine, item.effort, item.outcome, item.createdAt, item.completedAt])]);
    if (key === state.key) continue;
    state.key = key;
    const focusedEl = line.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const listId = `${SUMMARY_LIST}-${pane.id}`;
    const button = node('button', 'ds-btn');
    button.type = 'button';
    button.setAttribute('aria-controls', listId);
    const parts: [string, string][] = [];
    if (main) parts.push(['ds-main', panesText(`panes.deleg.${main}`)]);
    if (running) parts.push(['ds-count', panesText('panes.deleg.running', { n: running })]);
    if (fresh) parts.push(['ds-count', panesText('panes.deleg.fresh', { n: fresh })]);
    parts.push(['ds-open', panesText('panes.deleg.open')]);
    const full = parts.map(([, text]) => text).join(' · ');
    button.title = full;
    button.setAttribute('aria-label', full);
    const label = node('span', 'ds-label');
    label.append(...parts.map(([cls, text]) => node('span', `ds-part ${cls}`, text)));
    const caret = node('span', 'ds-caret');
    caret.setAttribute('aria-hidden', 'true');
    caret.innerHTML = icon('caret-down', 12);
    button.append(label, caret);
    const list = node('div', 'ds-list');
    list.id = listId;
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', panesText('panes.deleg.listAria'));
    list.append(...items.map(item => summaryRow(pane, session, item)));
    line.replaceChildren(button, list);
    applySummaryOpen(line, pane);
    // If open, swap replacement button and list elements into the component synchronously.
    if (openPaneId === pane.id && summaryHandle?.open) { summaryHandle.rebind(button, list); summaryHandle.reposition(); }
    if (!summaryWired.has(line)) wireSummary(line, pane);
    // Preserve focus on the active button across redraws.
    if (focusedEl?.classList.contains('ds-btn')) button.focus();
    else if (focusedEl?.dataset.dsFocus) line.querySelector<HTMLElement>(`[data-ds-focus="${CSS.escape(focusedEl.dataset.dsFocus)}"]`)?.focus();
  }
  if (openPaneId && !panes.some(pane => pane.id === openPaneId)) {
    if (summaryHandle) summaryHandle.close(); else openPaneId = null;
  }
}

/** Native Codex subagent cards share delegation layout without stop or retry. */
export function nativeAgentCard(session: Session, turn: Turn, agent: NativeAgent): HTMLElement {
  const live = agent.state === 'starting' || agent.state === 'running';
  const card = node('div', `lair-delegation is-native is-${live ? 'running' : agent.state}`);
  card.dataset.msgId = `native-agent:${agent.id}`;
  card.dataset.ts = agent.startedAt;
  const head = node('div', 'ld-head');
  const title = node('span', 'ld-title', resultText('result.native.title'));
  if (agent.path) title.append(` · ${agent.path}`);
  title.title = resultText('result.native.source');
  const state = node('span', 'ld-state', resultText(`result.native.state.${agent.state}`));
  state.setAttribute('role', 'status');
  if (agent.state === 'unconfirmed') state.title = resultText('result.native.stateTitle.unconfirmed');
  head.append(node('span', 'ld-dot'), title, state);
  const task = node('p', 'ld-task', firstLine(agent.task ?? ''));
  if (agent.task) task.title = agent.task;
  card.append(head);
  if (agent.task) card.append(task);
  // Use only runtime notifications for actual models. Label thread/read model and effort separately as settings and distinguish parent requests.
  const actual = agent.model ? [resultText('result.native.model', { model: agent.model }), agent.configuredEffort ? resultText('result.native.configuredEffortOnly', { effort: agent.configuredEffort }) : ''].filter(Boolean).join(' · ')
    : agent.configuredModel ? resultText(agent.configuredEffort ? 'result.native.configuredEffort' : 'result.native.configured', { model: agent.configuredModel, effort: agent.configuredEffort ?? '' })
    : agent.configuredEffort ? resultText('result.native.configuredEffortOnly', { effort: agent.configuredEffort })
    : resultText('result.native.modelUnknown');
  // Append parent-requested values only when supplied and different from observed or configured values.
  const requested = !agent.requestedModel && !agent.requestedEffort ? ''
    : (!agent.requestedModel || agent.requestedModel === (agent.model ?? agent.configuredModel)) && (!agent.requestedEffort || agent.requestedEffort === agent.configuredEffort) ? ''
    : [agent.requestedModel, agent.requestedEffort].filter(Boolean).join(' · ');
  const lines = [actual, requested ? resultText('result.native.requested', { value: requested }) : ''].filter(Boolean);
  card.append(node('p', 'ld-delivery', lines.join(' · ')));
  if ((agent.state === 'failed' || agent.state === 'interrupted') && agent.error) card.append(node('p', 'ld-error', firstLine(agent.error)));
  const foot = node('div', 'ld-foot');
  const actions = node('span', 'ld-actions');
  const view = node('button', 'lair-handoff-open', resultText(agent.hasResult ? 'result.native.viewResult' : 'result.native.viewTask'));
  view.type = 'button';
  view.disabled = app.backendUnavailable || app.restarting;
  view.addEventListener('click', () => openNative(session, turn, agent, view));
  actions.append(view);
  foot.append(actions);
  card.append(foot);
  return card;
}

function openNative(session: Session, turn: Turn, agent: NativeAgent, opener: HTMLElement) {
  const path = agent.path ? ` · ${agent.path}` : '';
  void showTextPanel(resultText(agent.hasResult ? 'result.native.viewResult' : 'result.native.viewTask'), { sessionId: session.id, turnId: turn.id, jumpKind: 'result',
    sourceLabel: resultText('result.native.panel.head', { path }) }, opener, resultText('result.deleg.panel.loading'), async () => {
    const { task, result } = await window.lair.readDelegation(session.id, `native:${turn.id}:${agent.id}`);
    // Show source and status on the path row and conversation ID and parent in the info panel.
    const meta: TextMeta = { parts: [resultText('result.native.panel.head', { path }), resultText(`result.native.state.${agent.state}`)],
      lines: [resultText('result.native.panel.id', { id: agent.id }), agent.parentThreadId ? resultText('result.native.panel.parent', { id: agent.parentThreadId }) : ''].filter(Boolean) };
    const nodes: HTMLElement[] = [];
    // The parent request is not the instruction. Show only instructions given to the subagent and indicate when unknown.
    nodes.push(node('div', 'lair-rules-heading', resultText('result.native.panel.task')));
    nodes.push(task ? node('pre', 'lair-preview-text', task) : node('p', 'lair-preview-notice', resultText('result.native.panel.noTask')));
    if (result) nodes.push(node('div', 'lair-rules-heading', resultText(agent.resultTruncated ? 'result.native.panel.resultCut' : 'result.native.panel.result')), node('pre', 'lair-preview-text', result));
    else nodes.push(node('p', 'lair-preview-notice', resultText(agent.state === 'starting' || agent.state === 'running' ? 'result.native.panel.noResultRunning' : 'result.native.panel.noResult')));
    return { nodes, meta };
  }, resultText('result.deleg.panel.loadFailed'));
}
