import type { ScheduleDefault } from '../shared/new-chat-default.js';
import type { ModelTier } from '../shared/role-policy.js';
import { SCHEDULE_MODEL_TIERS } from '../shared/schedules.js';
import { t as settingsText } from '../shared/i18n/settings.js';
import { t as workText } from '../shared/i18n/work-panels.js';
import { t as recoveryText } from '../shared/i18n/recovery.js';
import { panelSeg } from './panel-kit.js';
import { t as acpText } from '../shared/i18n/acp-engines.js';
import { t as policyText } from '../shared/i18n/policy.js';
// The composer's model button opens an engine and model picker in the form of a model bar.
// Show the current selection in the header, engine tabs and model choices, using a select for more than eight models.
// Choose engine and model for new and existing chats. Existing chats apply changes on the next request.
// Attach handoff text to that request when switching engines.
import { t as shellText } from '../shared/i18n/shell.js';
import { t as modelsText } from '../shared/i18n/models.js';
import { engineBrand, engineLabelHtml, engineMarkColor } from './brand.js';
import { runRowSave, settleRowSave } from './inline-save.js';
import { ENGINE_IDS, type ApprovalMode, type EngineAccountView, type EngineCapabilities, type EngineId, type EngineInfo, type EngineModel, type EngineSpeed, type LimitWindow, type SessionView as Session, type SessionUsage } from '../shared/contracts.js';
import { engineDisplayName } from './engine-label.js';
import { displayedModel, engineListedModel, sameListedModel, withStored } from './listed-model-browser.js';
import { scopeMatchesModel } from '../logic/limit-scope.js';
import { isAcpEngine, isEngineOn, shownAccounts, visibleEngineIds } from '../logic/engines.js';
import { engineIdOf } from './engine-label.js';
import { threadSlot } from '../logic/records.js';
import { stricterApprovalCount } from '../logic/approval-override.js';
import { importedLeftFor } from '../logic/import-summary.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { sessionMcpServers } from './session-mcp.js';
import { sessionMcpLocked } from '../logic/session-mcp-servers.js';
import { uiLocale } from '../shared/i18n/core.js';
import { parseSites } from '../shared/web-sources.js';
import { WEB_SITES_HELP } from './evidence.js';
import { engineStateBadge, engineStateLabel } from './first-run.js';
import { limitLevel, limitNotes, limitsHead, olderNote, passed, percentLabel, refreshLimits, sortedWindows, subscription, topWindow, windowLabel, windowText } from './limits-view.js';
import { chooseFolder } from './host-folder.js';
import { hostSupports, onHostFeaturesChange } from './host-features.js';
import { confirmDialog, toast } from './modals.js';
import { tokenLabel } from './panels.js';
import { openPopover, type PopoverHandle } from './popover.js';
import { revealSetting } from './settings-view.js';
import { inputBlockReason, inputOpen, onInputOpenChange } from './view-only.js';
import { temporaryGrokNote, app, approvalUnchosen, chooseNewChatTarget, focusedPane, newChatAccount, newChoice, newChatAccountId, paneSession, refreshAllAndWait, scheduleRender, type Pane } from './state.js';
import { GUEST_FEATURE_ACCOUNTS_V2, GUEST_FEATURE_COMMAND_ALLOWS, GUEST_FEATURE_SESSION_APPROVAL } from '../remote/shared.js';
import { keepPickedConsent, setSessionApproval } from './session-approval.js';
import { autoCompactOverOf, COMPACT_CUSTOM, compactInputHtml, compactOverText, compactRangeText, compactSelectHtml, effectiveAutoCompact, exactTokens, inheritedAutoCompact, overrideSupported, readCompactInput, saveAutoCompactOverride, sessionChoice, sessionCompactRange } from './auto-compact-settings.js';
import { closeContextMenuIn, registerContextMenu } from './context-menu.js';
import { renderBudgetSizeChip } from './budget-size-chip.js';
import { escapeHtml, messageOf, node } from './util.js';
import { icon } from './icon-render.js';
import { wireKo, wireLocal } from '../shared/i18n/wire.js';
import { isLocalAccount, localClose, localConnect, localCurrentLabel, localEnsure, localKey, localOpen, localPanelHtml, localPick, localRecheck, localRows, localSummary, localTabHtml, localTabShown, localViewing, setLocalView } from './model-picker-local.js';
import { ownClick, ownInput, ownKeepFocus, ownKeydown } from './model-picker-local-server.js';

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
let popover: HTMLElement | null = null;
/** Engine tab being viewed. Clicking a tab alone does not change the model. */
let viewing: EngineId | null = null;
/** Viewed account tab (additional account ID or empty string for default). null means the viewed engine's current account. */
let viewingAccount: string | null = null;
let saving = false;
let renderedKey = '';
/** The toggle handler preserves expansion of usage limits and chat usage across picker renders. */
const foldOpen = { limits: false, usage: false, allows: false, approval: false, switch: false, engineProblem: false, localRunner: false, localGuide: true, localAdd: false };
/** Does data-fold identify a saved expansion state? Expand localGuide only initially and respect subsequent collapse. */
function isFoldKey(key: string | undefined): key is keyof typeof foldOpen { return key !== undefined && Object.prototype.hasOwnProperty.call(foldOpen, key); }

/** account identifies an additional account or defaults to engine login. accountPicked records explicit new chat selection separately from no default (state.newChatAccount). */
interface Target { pane: Pane; session: Session | null; engine: EngineId; model: string; account?: string; accountPicked?: boolean; effort: string | null; speed: string | null }

function engineOfSession(session: Session): EngineId { return engineIdOf(session.engine); }

function target(): Target {
  const pane = focusedPane();
  const session = pane.showingNew ? null : paneSession(pane);
  // Resolve implicit new chat accounts against that engine's current settings default (state.newChatAccountId).
  // Never create new chat choices while loading an existing chat without a session body. Avoid consuming choices left by closed panes.
  if (!session) { const chat = pane.showingNew ? newChoice(pane) : pane.newChoice ?? app.newChat; return { pane, session: null, engine: chat.engine, model: chat.model, account: newChatAccountId(chat), accountPicked: chat.accountPicked, effort: chat.effort ?? null, speed: chat.speed ?? null }; }
  return { pane, session, engine: engineOfSession(session), model: session.model, account: session.account, effort: session.effort ?? null, speed: session.speed ?? null };
}

/** Is this an existing or new temporary chat? Temporary chats cannot select Grok. */
function targetTemporary(session: Session | null): boolean { return session ? session.temporary === true : focusedPane().newTemporary === true; }

function infoOf(engine: EngineId): EngineInfo | undefined { return app.snapshot?.engines?.[engine]; }

/** Read update notices from the engine's default row even for additional accounts. Omit when the latest version is unknown. */
function newerEngineNote(engine: EngineId): { text: string; key: [string, string] } | null {
  const info = infoOf(engine);
  const latest = info?.latest;
  if (!info || !latest?.newer || !latest.version) return null;
  const now = info.versionFull ?? info.version;
  return { text: modelsText('models.engineNewer', { engine: engineDisplayName(engine), version: latest.version, now: now ?? '' }), key: [latest.version, now ?? ''] };
}

function modelsOf(engine: EngineId): EngineModel[] { return infoOf(engine)?.models ?? []; }

/** Look up the model in the viewed account's list since lists can differ. */
function entryOf(engine: EngineId, account: string | undefined, model: string): EngineModel | undefined {
  return engineListedModel(engine, modelsFor(engine, account), model);
}

function accountsOf(engine: EngineId): EngineAccountView[] { return infoOf(engine)?.accounts ?? []; }

function accountOf(engine: EngineId, id: string | undefined): EngineAccountView | undefined {
  return id ? accountsOf(engine).find(item => item.id === id) : undefined;
}

/** Alias for the engine's own login on this computer, or an empty string. */
function loginName(engine: EngineId): string { return app.snapshot?.engineLogins?.[engine]?.name ?? ''; }

/** Was the engine login removed from Lair? Removed logins cannot be selected again. */
function loginRemoved(engine: EngineId): boolean { return app.snapshot?.engineLogins?.[engine]?.removed === true; }

/** Does this engine explicitly have no new chat default (null)? An absent field means engine login. */
function defaultNone(engine: EngineId): boolean { return app.snapshot?.newChatDefault.accounts?.[engine] === null; }

/** Short tab and chip label. Use the engine login alias or Default, and Deleted account for unlisted additional accounts. */
export function accountLabel(engine: EngineId, id: string | undefined): string {
  if (!id) return loginName(engine) || modelsText('models.account.default');
  return accountOf(engine, id)?.name ?? modelsText('models.account.removed');
}

/** Display No default instead of the engine login name for new chats awaiting account selection without a default. */
function targetAccountLabel(current: { session: Session | null; engine: EngineId; account?: string; accountPicked?: boolean }): string {
  if (!current.session && newChatAccount(current).kind === 'none') return modelsText('models.account.none');
  return accountLabel(current.engine, current.account);
}

/**
 * Show account fields in tabs, headers and chips when the engine has additional accounts.
 * Also show them without extra accounts to indicate removed engine login or no new chat default.
 */
function accountsShown(engine: EngineId): boolean { return accountsOf(engine).length > 0 || loginRemoved(engine) || defaultNone(engine); }

/** Return selected account status in engine format. Use engine status directly for default and no status for missing accounts. */
function targetInfo(engine: EngineId, account: string | undefined): EngineInfo | undefined {
  const info = infoOf(engine);
  if (!account || !info) return info;
  const view = accountOf(engine, account);
  if (!view) return undefined;
  return { ...info, available: view.available, state: view.state, detail: view.detail, detailI18n: view.detailI18n, limits: view.limits, limitResetsAt: view.limitResetsAt,
    account: { kind: view.state === 'login-required' ? 'none' : 'other', ...(view.email ? { email: view.email } : {}), ...(view.plan ? { plan: view.plan } : {}) },
    ...(view.models?.length ? { models: view.models } : {}) };
}

/**
 * Look up reported speed tiers only in the selected account's list. Return none if an additional account reports no list.
 * Unlike modelsFor, never fall back to the engine list here.
 */
function speedsOf(engine: EngineId, account: string | undefined, model: string): EngineSpeed[] {
  const models = account ? accountOf(engine, account)?.models : modelsOf(engine);
  return sameListedModel(models, model)?.speeds ?? [];
}

/** Available models, using the additional account's list when reported. */
function modelsFor(engine: EngineId, account: string | undefined): EngineModel[] {
  const models = targetInfo(engine, account)?.models;
  return models?.length ? models : modelsOf(engine);
}

/** Display the engine-provided name or raw model name if unlisted. Use local account model names to hide internal Grok 'lair-…' IDs. */
export function modelLabel(engine: EngineId, model: string, account?: string): string {
  const own = engine === 'claude' || isLocalAccount(engine, account) ? accountOf(engine, account)?.models : undefined;
  const found = engine === 'claude'
    ? displayedModel(engine, own?.length ? own : modelsOf(engine), model)
    : displayedModel(engine, own, model) ?? displayedModel(engine, modelsOf(engine), model);
  return (found ? wireLocal(found.labelI18n, found.label) : '') || model;
}

/** Localize model button names and descriptions when the backend provides keys, otherwise use supplied text. Keep raw labels for checks such as scope matching. */
function itemLabel(item: EngineModel): string { return wireLocal(item.labelI18n, item.label); }
function itemNote(item: EngineModel): string | undefined { return item.note === undefined ? undefined : wireLocal(item.noteI18n, item.note); }

/**
 * Combine engine and model names without repeating the engine prefix
 * when the display name already includes it (e.g. Grok 4.7).
 */
export function targetLabel(engine: EngineId, model: string, account?: string): string {
  const engineLabel = engineDisplayName(engine) ?? engine;
  const label = modelLabel(engine, model, account);
  return label.toLowerCase().startsWith(engineLabel.toLowerCase()) ? label : `${engineLabel} ${label}`;
}

/** Store only capability label keys and call t() at use time. */
const CAPABILITY_LABELS: [keyof EngineCapabilities, 'models.cap.images' | 'models.cap.approvals' | 'models.cap.steer' | 'models.cap.stop' | 'models.cap.resume' | 'models.cap.compaction' | 'models.cap.summary' | 'models.cap.questions' | 'models.cap.worker'][] = [
  ['images', 'models.cap.images'], ['approvals', 'models.cap.approvals'], ['steer', 'models.cap.steer'], ['stop', 'models.cap.stop'], ['resume', 'models.cap.resume'],
  ['compaction', 'models.cap.compaction'], ['summary', 'models.cap.summary'], ['questions', 'models.cap.questions'],
  ['worker', 'models.cap.worker'],
];

/** Summarize engine connection capabilities using the same table as the backend. */
export function capabilityText(engine: EngineId, mode: ApprovalMode | null = 'full'): string {
  const caps = infoOf(engine)?.capabilities;
  if (!caps) return '';
  // null means no selection yet.
  const approvals = modelsText(mode === null ? 'models.cap.approvalsUnset' : mode === 'full' ?'models.cap.approvalsFull' : mode === 'workspace' ? 'models.cap.approvalsWorkspace' : 'models.cap.approvals');
  const supported = CAPABILITY_LABELS.filter(([key]) => caps[key] === true).map(([key, label]) => key === 'approvals' ? approvals : modelsText(label));
  const missing = CAPABILITY_LABELS.filter(([key]) => caps[key] === false).map(([, label]) => modelsText(label));
  return [supported.length ? modelsText('models.cap.supported', { list: supported.join(' · ') }) : '', missing.length ? modelsText('models.cap.missing', { list: missing.join(' · ') }) : ''].filter(Boolean).join(' / ');
}

/** Approval mode names for settings. */
// Preserve the object shape read by sidebar.ts and schedule-panel.ts and call t() on access.
export const APPROVAL_NAMES: Record<ApprovalMode, string> = {
  get ask() { return modelsText('models.approval.ask'); },
  get workspace() { return modelsText('models.approval.workspace'); },
  get full() { return modelsText('models.approval.full'); },
};
const APPROVAL_MODES: ApprovalMode[] = ['ask', 'workspace', 'full'];

/** Show the selected engine's entry verbatim on one line to expose engine differences. */
export function approvalLine(engine: EngineId, mode: ApprovalMode): string {
  // Use identical guidance across approval modes for ACP engines where the app cannot enforce engine approval.
  if (isAcpEngine(engine) && infoOf(engine)?.capabilities?.approvals === false) return modelsText('models.sandbox.noApprovals');
  return modelsText(`models.approvalLine.${isAcpEngine(engine) ? 'acp' : engine}.${mode}`);
}

/** Distinguish app approvals from engine OS isolation in command guidance. Missing mode defaults to full access. */
export function sandboxText(engine: EngineId, mode: ApprovalMode = 'full'): string {
  const caps = infoOf(engine)?.capabilities;
  if (!caps) return '';
  const label = engineDisplayName(engine);
  const runs = modelsText(caps.sandbox === 'read-only' ? 'models.sandbox.readOnly' : 'models.sandbox.open', { engine: label });
  if (!caps.approvals) return `${runs} ${modelsText('models.sandbox.noApprovals')}`;
  if (mode !== 'ask') return modelsText('models.sandbox.mode', { engine: label, name: APPROVAL_NAMES[mode], line: approvalLine(engine, mode) });
  // Scope of Grok approval hook prompts.
  const ask = modelsText(engine === 'claude' ? 'models.sandbox.ask.claude' : engine === 'grok' ? 'models.sandbox.ask.grok' : 'models.sandbox.ask.other');
  return `${runs} ${ask}`;
}

/** Return the blocking reason (missing installation, unsupported version, login required or checking). Use additional account status when supplied. */
function engineProblem(engine: EngineId, account?: string): string {
  const info = infoOf(engine);
  if (!info) return modelsText('models.problem.loading');
  if (account) {
    const view = accountOf(engine, account);
    if (!view) return modelsText('models.problem.accountMissing', { engine: engineDisplayName(engine) });
    if (view.state === 'checking') return modelsText('models.problem.accountChecking', { name: view.name });
    if (!view.available) return modelsText('models.problem.accountUnavailable', { name: view.name, state: engineStateBadge(view.state)[1], detail: wireLocal(view.detailI18n, view.detail) });
    return '';
  }
  if (info.state === 'checking') return modelsText('models.problem.engineChecking', { engine: engineDisplayName(engine) });
  if (!info.available) return modelsText('models.problem.engineUnavailable', { engine: engineDisplayName(engine), state: engineStateLabel(info), detail: wireLocal(info.detailI18n, info.detail) });
  return '';
}

/** Explain what transfers and what stays behind when switching an existing chat to another engine. */
function switchNote(session: Session, to: EngineId, account?: string): { text: string; more?: string } {
  // Switching accounts also switches to that account's engine conversation.
  const label = accountsShown(to) ? modelsText('models.switch.accountLabel', { engine: engineDisplayName(to), account: accountLabel(to, account) }) : engineDisplayName(to);
  // State includes only recent requests. Count earlier requests outside the window by index.
  const older = app.panes.find(pane => pane.session === session)?.olderTurnIds ?? [];
  const total = older.length + session.turns.length;
  if (!total) return { text: modelsText('models.switch.empty', { label }) };
  // Count transferable requests using the backend's handoff criteria.
  const binding = session.engineThreads?.[threadSlot(to, account)];
  const last = binding?.threadId ? binding.lastTurnId : undefined;
  const inWindow = last ? session.turns.findIndex(turn => turn.id === last) : -1;
  const index = inWindow >= 0 ? older.length + inWindow : last ? older.indexOf(last) : -1;
  // Exclude terminal imports from handoff counts since they never transfer. Only imports within the received window are known.
  const importedAfter = session.turns.filter((turn, at) => turn.imported && older.length + at > index).length;
  const later = (index >= 0 ? total - index - 1 : total) - importedAfter;
  const head = modelsText('models.switch.head', { label });
  if (index >= 0 && !later) return { text: `${head} ${modelsText('models.switch.caughtUp', { label })}` };
  // Never transfer imported terminal history beyond its originating engine and account.
  const importedLeft = importedLeftFor(session, to, account);
  // Move transfer limits, rules and tool history details into the expanded paragraph only.
  // Generate summaries of overflowing earlier history only on click.
  return {
    text: `${head} `
      + (importedLeft ? `${chatText('chat.import.engineSwitch')} ` : '')
      + (index >= 0 ? modelsText('models.switch.resume', { label, n: later }) : modelsText('models.switch.fresh', { n: later })),
    more: `${modelsText('models.switch.limit')} ${modelsText('models.switch.rules')} ${modelsText('models.switch.tools')}`,
  };
}

/**
 * Show chat usage per engine. On the following line show only engine-reported list-price estimates with a billing disclaimer.
 * State how many requests have costs if coverage is partial. End with exclusions (context compaction) and the limitation to records retained here.
 */
function usageNote(usage: SessionUsage | null): string | null {
  if (!usage || !usage.engines.length && !usage.delegationRoles?.length) return null;
  const lines = [modelsText('models.usage.head')];
  const cachedOf = (tokens: number | undefined) => tokens ? modelsText('models.usage.cached', { n: tokenLabel(tokens) }) : '';
  const tokensOf = (input: number, cachedInput: number | undefined, output: number) => modelsText('models.usage.tokens', { input: tokenLabel(input), cached: cachedOf(cachedInput), output: tokenLabel(output), outputN: output });
  const usd = (value: number) => value.toFixed(4);
  for (const row of usage.engines) {
    const unknown = row.requests - row.known;
    lines.push([modelsText('models.usage.requests', { engine: engineDisplayName(row.engine), n: row.requests }),
      row.known ? tokensOf(row.inputTokens, row.cachedInputTokens, row.outputTokens) : '',
      unknown ? modelsText('models.usage.unknownRequests', { n: unknown }) : ''].filter(Boolean).join(' · '));
    if (row.costUsd !== undefined) {
      const partial = row.costKnown! < row.requests ? modelsText('models.usage.costPartialRequests', { n: row.costKnown! }) : '';
      lines.push(modelsText('models.usage.cost', { engine: engineDisplayName(row.engine), usd: usd(row.costUsd), partial }));
    }
  }
  // Report delegated worker usage separately by worker engine.
  // Exclude it from engine totals.
  for (const delegated of usage.delegations ?? []) {
    const label = engineDisplayName(delegated.engine) ?? delegated.engine;
    const unknown = delegated.count - delegated.known;
    lines.push(`${[modelsText('models.usage.delegationRow', { engine: label, n: delegated.count }),
      delegated.known ? tokensOf(delegated.inputTokens, delegated.cachedInputTokens, delegated.outputTokens) : '',
      unknown ? modelsText('models.usage.unknownDelegations', { n: unknown }) : ''].filter(Boolean).join(' · ')}${modelsText('models.usage.separate')}`);
    if (delegated.costUsd !== undefined) {
      const partial = delegated.costKnown! < delegated.count ? modelsText('models.usage.costPartialDelegations', { n: delegated.costKnown! }) : '';
      lines.push(modelsText('models.usage.delegationCost', { engine: label, usd: usd(delegated.costUsd), partial }));
    }
  }
  if (usage.delegationRoles?.length) {
    lines.push(policyText('policy.usage.heading'));
    for (const row of usage.delegationRoles) {
      const parts = [row.role === 'none' ? policyText('policy.usage.none') : policyText(`policy.role.${row.role}`),
        policyText('policy.usage.runs', { n: row.runs }), tokensOf(row.inputTokens, row.cachedInputTokens, row.outputTokens)];
      if (row.costKnown === row.runs && row.costUsd !== undefined) parts.push(`$${usd(row.costUsd)}`);
      else if ((row.costKnown ?? 0) > 0) parts.push(policyText('policy.usage.partialCost'));
      if (row.known < row.runs) parts.push(policyText('policy.usage.unknown', { n: row.runs - row.known }));
      lines.push(parts.join(' · '));
    }
  }
  if (usage.delegationAccounts?.length) {
    lines.push(policyText('policy.usage.accountsHeading'));
    for (const row of usage.delegationAccounts) {
      const parts = [`${engineDisplayName(row.engine) ?? row.engine} · ${row.name ?? policyText('policy.accountDefault')}`,
        policyText('policy.usage.runs', { n: row.runs }), tokensOf(row.inputTokens, row.cachedInputTokens, row.outputTokens)];
      if (row.costKnown === row.runs && row.costUsd !== undefined) parts.push(`$${usd(row.costUsd)}`);
      else if ((row.costKnown ?? 0) > 0) parts.push(policyText('policy.usage.partialCost'));
      if (row.known < row.runs) parts.push(policyText('policy.usage.unknown', { n: row.runs - row.known }));
      lines.push(parts.join(' · '));
    }
  }
  // Report handoff summary usage separately and exclude it from engine totals too.
  const summaries = usage.summaries;
  if (summaries) {
    const unknown = summaries.count - summaries.known;
    lines.push(`${[modelsText('models.usage.summaryRow', { n: summaries.count }),
      summaries.known ? tokensOf(summaries.inputTokens, summaries.cachedInputTokens, summaries.outputTokens) : '',
      unknown ? modelsText('models.usage.unknownSummaries', { n: unknown }) : ''].filter(Boolean).join(' · ')}${modelsText('models.usage.separate')}`);
    if (summaries.costUsd !== undefined) {
      const partial = summaries.costKnown! < summaries.count ? modelsText('models.usage.costPartialSummaries', { n: summaries.costKnown! }) : '';
      lines.push(modelsText('models.usage.summaryCost', { usd: usd(summaries.costUsd), partial }));
    }
  }
  lines.push(modelsText('models.usage.footer', { compactions: usage.compactions ?? 0 }));
  return lines.join('\n');
}

/**
 * Summarize engine request counts, known tokens and list-price totals in one line. Keep delegation and summaries in expanded usageNote.
 * Show only the heading for delegation roles without engine rows.
 */
function usageSummary(usage: SessionUsage): string {
  if (!usage.engines.length) return modelsText('models.usage.head');
  let requests = 0;
  let input = 0;
  let output = 0;
  let known = 0;
  let cost = 0;
  let costKnown = 0;
  let costed = false;
  for (const row of usage.engines) {
    requests += row.requests;
    if (row.known) {
      input += row.inputTokens;
      output += row.outputTokens;
      known += row.known;
    }
    if (row.costUsd !== undefined) {
      cost += row.costUsd;
      costKnown += row.costKnown ?? row.requests;
      costed = true;
    }
  }
  // Disclose partial token or cost coverage so totals reflect only requests with known values, matching expanded details.
  const partial = (known > 0 && known < requests) || (costed && costKnown < requests);
  // Distinguish amounts below $0.01 from zero and show cents below $100.
  const costText = !costed ? ''
    : cost > 0 && cost < 0.01 ? modelsText('models.usage.shortCostTiny')
      : modelsText('models.usage.shortCost', { usd: cost.toLocaleString(uiLocale(), { maximumFractionDigits: cost < 100 ? 2 : 0 }) });
  return modelsText('models.usage.short', {
    n: requests,
    count: requests.toLocaleString(uiLocale()),
    input: known ? tokenLabel(input) : '',
    output: known ? tokenLabel(output) : '',
    cost: costText,
    partial,
  });
}

/**
 * Show only engine-reported usage limits in the picker, including retrieval time and query failures.
 * Leave empty for unready engines since details below explain readiness. See limits-view.ts for wording and colors.
 */
function limitsHtml(engine: EngineId, info: EngineInfo | undefined): string {
  if (!info?.available || info.state === 'checking' || !subscription(info)) return '';
  const label = engineDisplayName(engine);
  const limits = info.limits;
  const windows = limits ? sortedWindows(limits) : [];
  const head = limitsHead(engine, limits, windows);
  const lines = windows.map(window => {
    const level = passed(window) ? 'ok' : limitLevel(window.usedPercent);
    return `<li class="lair-limit-line${level === 'ok' ? '' : ` is-${level}`}">${escapeHtml(windowText(window, label) + olderNote(limits!, window))}</li>`;
  });
  const notes = limitNotes(engine, info, windows);
  // Append each window's name and percentage to the heading using row colors. Flag guidance with an exclamation mark (has-note).
  const segs = windows.map(window => {
    const level = passed(window) ? 'ok' : limitLevel(window.usedPercent);
    // After a window's reset time, indicate reset only and omit stale percentages, matching expanded windowText.
    const text = passed(window) ? modelsText('models.limits.shortPassed', { label: windowLabel(window) }) : `${windowLabel(window)} ${percentLabel(window.usedPercent)}`;
    return `<span class="lair-limit-seg${level === 'ok' ? '' : ` is-${level}`}">${escapeHtml(text)}</span>`;
  });
  const summary = segs.length ? [escapeHtml(modelsText('models.limits.short')), ...segs].join(' · ') : escapeHtml(head);
  return `<div class="lair-limits" role="group" aria-label="${escapeHtml(modelsText('models.limits.aria', { engine: label }))}">`
    + `<details class="lair-fold" data-fold="limits"><summary class="lair-fold-sum${notes.length ? ' has-note' : ''}"><span class="lair-fold-text">${summary}</span>${notes.length ? icon('exclamation-mark', 12, 'lair-fold-note') : ''}</summary>`
    + (segs.length ? `<p class="lair-limits-head">${escapeHtml(head)}</p>` : '')
    + (lines.length ? `<ul class="lair-limit-lines">${lines.join('')}</ul>` : '')
    + notes.map(note => `<p class="lair-model-note">${escapeHtml(note)}</p>`).join('') + '</details></div>';
}

/**
 * Follow WAI-ARIA tab navigation. Left and right arrows wrap between adjacent tabs.
 * Home and End select first and last via click delegation as for pointer clicks. Account tabs move focus only.
 * Preserve focus on the same tab across element replacement. Return true for handled keys.
 */
function tabKeydown(event: KeyboardEvent, container: HTMLElement): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return false;
  const current = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('[role="tab"]') : null;
  const list = current?.closest('[role="tablist"]');
  if (!current || !list) return false;
  const tabs = Array.from(list.querySelectorAll<HTMLButtonElement>('[role="tab"]')).filter(tab => !tab.disabled);
  const at = tabs.indexOf(current);
  if (at < 0) return false;
  const next = event.key === 'ArrowRight' ? tabs[(at + 1) % tabs.length] : event.key === 'ArrowLeft' ? tabs[(at - 1 + tabs.length) % tabs.length]
    : event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[tabs.length - 1] : null;
  if (!next) return false;
  event.preventDefault();
  // Account selection saves to the chat and renders asynchronously. Use manual activation with arrows for focus and Enter or Space for selection.
  if (next.classList.contains('skills-account-tab')) {
    // A render during saving may leave another entry point. Set all tabs in this list to -1, then only the next tab to 0.
    list.querySelectorAll<HTMLButtonElement>('[role="tab"]').forEach(tab => { tab.tabIndex = -1; });
    next.tabIndex = 0; next.focus(); return true;
  }
  // Find the local tab separately by data-local. It lacks data-engine and must stay out of EngineId lookups.
  const selector = next.dataset.engine !== undefined ? `.${next.classList[0]}[data-engine="${CSS.escape(next.dataset.engine)}"]`
    : next.dataset.local !== undefined ? `.${next.classList[0]}[data-local]`
      : `.${next.classList[0]}[data-account="${CSS.escape(next.dataset.account ?? '')}"]`;
  next.click();
  (container.querySelector<HTMLElement>(selector) ?? next).focus();
  return true;
}

/**
 * Account tabs below engine tabs are account chips. Show additional accounts alongside default only when present.
 * Disable unready accounts and explain why in tooltips.
 */
function accountTabsHtml(engine: EngineId, selected: string | undefined, label: string, none = false, hideLocal = false): string {
  // With hideLocal in the main popover, omit local accounts from this row because the Local tab handles them. Keep all accounts in new chat defaults.
  // Skip the row if filtering leaves no accounts. Leave accountsShown unchanged for headers and chips.
  const accounts = hideLocal ? accountsOf(engine).filter(item => item.provider?.kind !== 'local') : shownAccounts(accountsOf(engine));
  if (!(accounts.length > 0 || loginRemoved(engine) || defaultNone(engine))) return '';
  const info = infoOf(engine);
  // Use the engine login alias if present. Disable removed logins and indicate removal from Lair.
  const removed = loginRemoved(engine);
  const loginLabel = loginName(engine) || modelsText('models.account.default');
  const tabs = [{ id: '', name: removed ? `${loginLabel} · ${modelsText('models.account.loginRemoved')}` : loginLabel,
    title: removed ? modelsText('models.account.loginRemovedTitle', { name: loginLabel }) : [modelsText('models.account.defaultTitle'), info?.account?.email].filter(Boolean).join(' · '),
    ok: !removed, removed, limits: removed ? undefined : info?.limits },
    ...accounts.map(item => {
      const state = item.available ? '' : `${engineStateBadge(item.state)[1]} · ${wireLocal(item.detailI18n, item.detail)}`;
      const status = item.login
        ? item.login.state === 'failed'
          ? [state, (item.login.error ? wireLocal(item.login.errorI18n, item.login.error) : '') || modelsText('models.account.loginFailed')].filter(Boolean).join(' · ')
          : modelsText('models.account.loggingIn')
        : state;
      return { id: item.id, name: item.name, ok: item.available, removed: false, limits: item.limits,
        title: [item.name, item.email, status].filter(Boolean).join(' · ') };
    })];
  // Select no tab when there is no default.
  const activeOf = (tab: typeof tabs[number]) => !none && (tab.id || undefined) === selected;
  const disabledOf = (tab: typeof tabs[number]) => tab.removed || (!tab.ok && !activeOf(tab));
  // Use the selected tab as Tab entry if enabled, otherwise the first enabled tab (no default or removed login). Keep this separate from aria-selected.
  const entry = tabs.find(tab => activeOf(tab) && !disabledOf(tab)) ?? tabs.find(tab => !disabledOf(tab));
  const buttons = tabs.map(tab => {
    const active = activeOf(tab);
    const top = topWindow(tab.limits);
    const pct = top ? `<span class="skills-account-pct skills-account-pct-${limitLevel(top.usedPercent)}" aria-hidden="true">${percentLabel(top.usedPercent)}</span>` : '';
    const title = top ? `${tab.title} · ${windowText(top, engineDisplayName(engine))}` : tab.title;
    return `<button type="button" class="skills-account-tab${active ? ' active' : ''}" data-account="${escapeHtml(tab.id)}" role="tab" aria-selected="${active}" tabindex="${tab === entry ? 0 : -1}"`
      + ` title="${escapeHtml(title)}"${disabledOf(tab) ? ' disabled' : ''}><span class="skills-account-name">${escapeHtml(tab.name)}</span>${pct}</button>`;
  }).join('');
  return `<div class="skills-account-tabs" role="tablist" aria-label="${escapeHtml(label)}">${buttons}</div>`;
}

/** Use any model-specific limit window (e.g. Claude weekly Fable limit) for that model's button badge. */
function scopedWindow(item: EngineModel, windows: LimitWindow[]): LimitWindow | undefined {
  return windows.find(window => window.scope && !passed(window) && scopeMatchesModel(window.scope, item));
}

function running(session: Session | null): boolean {
  const status = session?.turns.at(-1)?.status;
  return status === 'running' || status === 'waiting-approval' || status === 'stopping';
}

/**
 * The composer chip already shows the engine beside the model. Strip a leading engine name followed by a space
 * so Grok appears beside 4.7.
 */
function chipModelLabel(engine: EngineId, model: string, account?: string): string {
  const engineLabel = engineDisplayName(engine);
  const label = modelLabel(engine, model, account);
  return label.startsWith(`${engineLabel} `) ? label.slice(engineLabel.length + 1) : label;
}

// Web search row and chip.

type WebSites = 'enforced' | 'search-only' | 'none';
const webOffHelp = (): string => modelsText('models.web.offHelp');
const webUnknownHelp = (): string => modelsText('models.web.unknownHelp');

/** Pending web search settings for a new chat. Pass to create-session in composer.ts on creation and then clear. */
let newWeb: Session['web'] | undefined;
export function newChatWeb(): Session['web'] | undefined { return newWeb; }
export function clearNewChatWeb() { newWeb = undefined; newMemoryOff = false; webDraft = null; webError = null; }
/** Use the target chat's web settings or pending choices in a new chat pane. */
function currentWeb(): Session['web'] | undefined { const { session } = target(); return session ? session.web : newWeb; }

/** Pending shared memory opt-out for new chats, with the same lifetime as web search settings. */
let newMemoryOff = false;
export function newChatMemoryOff(): boolean { return newMemoryOff; }
/** Shared memory opt-out for the current target. Always off in temporary chats. */
function currentMemoryOff(): boolean {
  const { session } = target();
  return targetTemporary(session) || (session ? session.memoryOff === true : newMemoryOff);
}

/** Preserve draft site scopes and backend rejection messages per chat across renders. */
let webDraft: { sessionId: string; text: string } | null = null;
let webError: { sessionId: string; text: string } | null = null;

function webCapability(engine: EngineId): { off: boolean; sites: WebSites } | undefined {
  return infoOf(engine)?.capabilities?.web;
}

/** Block sending with a reason if enabled web search has a scope the engine cannot enforce. Ignore unused scopes when off, matching backend webRefusal. */
export function webBlockReason(): string {
  if (focusedPane().terminal) return '';
  const { session, engine } = target();
  const web = session ? session.web : newWeb;
  if (!web?.sites?.length || web.off) return '';
  return webCapability(engine)?.sites === 'none' ? modelsText('models.web.sitesBlocked', { engine: engineDisplayName(engine) }) : '';
}

function webChipText(web: Session['web']): string {
  if (web?.off) return modelsText('models.web.chipOff');
  return web?.sites?.length ? modelsText('models.web.chipSites', { n: web.sites.length }) : '';
}

/** Show the web chip beside the model button only when off or scoped. Open the picker on click. Hide and clear text at defaults. */
let webChip: HTMLButtonElement | null = null;
function renderWebChip(hidden: boolean) {
  if (!webChip) {
    webChip = document.createElement('button');
    webChip.type = 'button';
    webChip.id = 'web-chip';
    webChip.className = 'composer-mode-chip composer-web-chip hidden';
    webChip.addEventListener('click', event => {
      event.stopPropagation();
      if (popover && !popover.classList.contains('hidden')) closeModelPicker();
      else open();
    });
    el('model-btn').after(webChip);
  }
  const text = hidden ? '' : webChipText(currentWeb());
  putClass(webChip, 'hidden', !text);
  if (!text) {
    putText(webChip, '');
    if (webChip.title) webChip.title = '';
    if (webChip.hasAttribute('aria-label')) webChip.removeAttribute('aria-label');
    putClass(webChip, 'is-warn', false);
    return;
  }
  const web = currentWeb();
  const block = webBlockReason();
  putClass(webChip, 'is-warn', Boolean(block));
  putText(webChip, `${block ? '! ' : ''}${text}`);
  const title = block || modelsText('models.web.chipTitle', { help: web?.off ? webOffHelp() : modelsText('models.web.sitesHelp', { sites: web?.sites?.join(', ') ?? '' }) });
  if (webChip.title !== title) webChip.title = title;
  putAttr(webChip, 'aria-label', `${block ? modelsText('models.mode.warningPrefix') : ''}${title}`);
}

/** The memory-off chip shares the web chip's style and location and opens the picker. Omit in temporary chats where memory is always off. */
let memoryChip: HTMLButtonElement | null = null;
function renderMemoryChip(hidden: boolean) {
  if (!memoryChip) {
    memoryChip = document.createElement('button');
    memoryChip.type = 'button';
    memoryChip.id = 'memory-chip';
    memoryChip.className = 'composer-mode-chip composer-web-chip hidden';
    memoryChip.addEventListener('click', event => {
      event.stopPropagation();
      if (popover && !popover.classList.contains('hidden')) closeModelPicker();
      else open();
    });
    (webChip ?? el('model-btn')).after(memoryChip);
  }
  const { session } = target();
  const show = !hidden && !targetTemporary(session) && currentMemoryOff();
  putClass(memoryChip, 'hidden', !show);
  putText(memoryChip, show ? modelsText('models.memory.chip') : '');
  const title = show ? modelsText('models.memory.chipTitle') : '';
  if (memoryChip.title !== title) memoryChip.title = title;
  if (show) putAttr(memoryChip, 'aria-label', title); else if (memoryChip.hasAttribute('aria-label')) memoryChip.removeAttribute('aria-label');
}

/** MCP row with per-server switches effective next request. Flag OAuth servers requiring login in small text. */
function mcpRowHtml(session: Session | null, disabled: boolean): string {
  const servers = sessionMcpServers(session);
  if (!session || !servers.length) return '';
  const replying = running(session);
  disabled = disabled || sessionMcpLocked(session);
  const off = new Set(session.mcpOff ?? []);
  const rows = servers.map(server => {
    const login = server.auth && server.auth.state !== 'signed-in' && server.auth.state !== 'signing-in';
    return `<div class="lair-mcp-row"><span class="lair-mcp-name" title="${escapeHtml(server.label)}">${escapeHtml(server.label)}</span>`
      + (login ? `<span class="lair-mcp-login">${escapeHtml(modelsText('models.mcp.loginRequired'))}</span>` : '')
      + `<label class="toggle"><input type="checkbox" data-mcp-server="${escapeHtml(server.id)}"${off.has(server.id) ? '' : ' checked'}${disabled ? ' disabled' : ''}`
      + ` aria-label="${escapeHtml(modelsText('models.mcp.useAria', { label: server.label }))}"><span class="toggle-slider"></span></label></div>`;
  }).join('');
  return `<div class="lair-web-row lair-mcp-rows"><div class="lair-mode-line"><span class="se-cap">MCP</span></div>${rows}`
    + `<p class="lair-model-note lair-web-desc">${escapeHtml(replying ? modelsText('models.mcp.runningNote') : modelsText('models.fromNextRequest'))}</p></div>`;
}

/** Save MCP server switches for this chat only. */
async function saveSessionMcp(serverId: string, off: boolean) {
  const current = target();
  const session = current.session;
  if (!session || saving || shownIsOther(current)) return;
  saving = true; renderPopover();
  try {
    await window.lair.request({ kind: 'set-session-mcp', sessionId: session.id, serverId, off });
  } catch (reason) {
    toast(modelsText('models.error.mcp', { reason: messageOf(reason) }), 5000);
  } finally { saving = false; await refreshAllAndWait(); renderedKey = ''; renderPopover(); scheduleRender(); }
}

/** Shared memory switch effective next request. Lock off for temporary chats. */
function memoryRowHtml(session: Session | null, disabled: boolean): string {
  const temporary = targetTemporary(session);
  const off = currentMemoryOff();
  const locked = disabled || temporary;
  const opt = (value: 'on' | 'off', label: string, active: boolean) => `<button type="button" class="se-opt${active ? ' active' : ''}" data-memory="${value}"`
    + ` aria-pressed="${active}"${locked ? ' disabled' : ''}>${label}</button>`;
  const help = temporary ? modelsText('models.memory.temporaryHelp') : modelsText('models.fromNextRequest');
  return `<div class="lair-web-row lair-memory-row"><div class="lair-mode-line"><span class="se-cap">${escapeHtml(modelsText('models.memory.label'))}</span>`
    + `<div class="skills-model-options ux-seg lair-web-options" role="group" aria-label="${escapeHtml(modelsText('models.memory.label'))}">${opt('on', escapeHtml(modelsText('models.memory.use')), !off)}${opt('off', escapeHtml(modelsText('models.memory.off')), off)}</div></div>`
    + `<p class="lair-model-note lair-web-desc">${escapeHtml(help)}</p></div>`;
}

/** Chat approval summary. Omit without the feature flag on older hosts or for new and settings assistant chats where the backend rejects changes. */
function sessionApprovalSummary(session: Session | null) {
  if (!session || session.settingsAssistant || !hostSupports(GUEST_FEATURE_SESSION_APPROVAL)) return undefined;
  const summary = app.snapshot?.sessions.find(item => item.id === session.id);
  return summary;
}

/** One engine-specific line for the choice. Highlighting shows the source, so describe the source only for unknown values. */
function sessionApprovalDesc(summary: NonNullable<ReturnType<typeof sessionApprovalSummary>>, engine: EngineId): string {
  // When inherited settings remain unselected, omit the full access explanation.
  const unchosen = !summary.approvalOverride && summary.approval === 'full' && app.snapshot && approvalUnchosen(app.snapshot);
  const now = unchosen ? undefined : summary.approval ?? summary.approvalOverride;
  if (now) return `${APPROVAL_NAMES[now]}: ${approvalLine(engine, now)}`;
  return modelsText(`models.sessionApproval.source.${summary.approvalOverride ? 'session' : 'app'}`);
}

/** Offer ask, automatic within workspace, full access and inherit settings. Keep enabled while running and apply next request. */
function sessionApprovalRowHtml(session: Session | null, engine: EngineId, disabled: boolean): string {
  const summary = sessionApprovalSummary(session);
  if (!summary) return '';
  const picked = summary.approvalOverride ?? null;
  // Include current settings on the inherit button so new chats clearly indicate full access when applicable.
  const followed = app.snapshot && approvalUnchosen(app.snapshot) ? modelsText('models.approval.unset') : APPROVAL_NAMES[app.snapshot?.newChatDefault.approval ?? 'full'];
  const opt = (value: ApprovalMode | null, label: string) => `<button type="button" class="se-opt${value === picked ? ' active' : ''}" data-sa="${value ?? ''}"`
    + ` aria-pressed="${value === picked}"${disabled ? ' disabled' : ''}>${escapeHtml(label)}</button>`;
  const chips = [...APPROVAL_MODES.map(item => opt(item, APPROVAL_NAMES[item])), opt(null, modelsText('models.sessionApproval.followValue', { mode: followed }))].join('');
  const label = modelsText('models.sessionApproval.label');
  return `<div class="lair-web-row lair-session-approval-row"><div class="lair-mode-line"><span class="se-cap">${escapeHtml(label)}</span>`
    + `<div class="skills-model-options ux-seg lair-web-options" role="group" aria-label="${escapeHtml(label)}">${chips}</div></div>`
    + `<details class="lair-fold lair-wrap-fold" data-fold="approval"><summary class="lair-fold-sum"><span class="lair-fold-text">${escapeHtml(sessionApprovalDesc(summary, engine))}</span></summary>`
    + `<p class="lair-model-note">${escapeHtml(modelsText('models.sessionApproval.next'))}</p></details></div>`;
}

/** Save chat approval via session-approval.ts, which handles requests and errors. Redraw the popover afterward. */
async function saveSessionApproval(value: ApprovalMode | null) {
  const current = target();
  const session = current.session;
  if (saving || !session || shownIsOther(current) || !sessionApprovalSummary(session)) return;
  if ((sessionApprovalSummary(session)?.approvalOverride ?? null) === value) {
    if (value === 'full' && app.snapshot?.approvalConsented) keepPickedConsent();
    return;
  }
  saving = true; renderPopover();
  try { await setSessionApproval(session.id, value); }
  finally { saving = false; renderedKey = ''; renderPopover(); scheduleRender(); }
}

/** Show automatic compaction thresholds for saved chats regardless of engine or web state. Exclude older hosts, settings assistants and temporary chats. */
function compactRowShown(session: Session | null): session is Session {
  return Boolean(session && !session.settingsAssistant && !session.temporary && overrideSupported());
}

/** Free threshold entry that is open but not saved. */
let compactDraft: { sessionId: string; text: string; error?: string } | null = null;

/** Threshold dropdown with inherit (show current value), engine default, suggestions and free entry, plus the range of the current model. */
function sessionCompactRowHtml(session: Session | null, disabled: boolean): string {
  if (!compactRowShown(session)) return '';
  const label = shellText('shell.autoCompact.override.label');
  const range = sessionCompactRange(session), over = autoCompactOverOf(session), draft = compactDraft?.sessionId === session.id ? compactDraft : null;
  const chosen = Number(sessionChoice(session)) || inheritedAutoCompact(session.projectId ?? session.policyProjectId);
  const select = compactSelectHtml(sessionChoice(session), inheritedAutoCompact(session.projectId ?? session.policyProjectId), { className: 'skills-model-select lair-effort-select', label, attrs: 'data-compact-select', disabled, max: range?.max, custom: Boolean(draft) });
  const input = draft ? compactInputHtml(draft.text, { className: 'lair-web-sites lair-compact-input', attrs: 'data-compact-input', disabled, range }) : '';
  const notes = [
    ...(draft?.error ? [draft.error] : []),
    ...(over && !draft?.error ? [compactOverText(over)] : []),
    ...(range && chosen && chosen < range.min && effectiveAutoCompact(session) === range.min ? [shellText('shell.autoCompact.under', { min: exactTokens(range.min) })] : []),
    ...(over ? [] : [compactRangeText(range)]), shellText('shell.autoCompact.override.next'),
  ];
  return `<div class="skills-model-options lair-effort-options lair-effort-select-row lair-session-compact-row"><span class="se-cap">${escapeHtml(label)}</span><div class="skills-model-select-wrap">${select}</div>${input}</div>`
    + `<p class="lair-model-note"${draft?.error ? ' role="alert"' : ''}>${escapeHtml(notes.join('\n'))}</p>`;
}

/** Save the chat's automatic compaction threshold and redraw the popover afterward. */
async function saveSessionCompact(choice: string) {
  const current = target();
  const session = current.session;
  if (saving || !compactRowShown(session)) return;
  if (choice === COMPACT_CUSTOM) {
    const stored = sessionChoice(session);
    compactDraft = { sessionId: session.id, text: Number(stored) ? stored : '' };
    renderPopover(); popover?.querySelector<HTMLInputElement>('[data-compact-input]')?.focus();
    return;
  }
  compactDraft = null;
  if (choice === sessionChoice(session)) { renderPopover(); return; }
  saving = true; renderPopover();
  try { await saveAutoCompactOverride({ sessionId: session.id }, choice); }
  finally { saving = false; renderedKey = ''; renderPopover(); scheduleRender(); popover?.querySelector<HTMLSelectElement>('select[data-compact-select]')?.focus(); }
}

/** Save a typed threshold, or keep the field open with the reason when the current model does not accept it. */
function saveCompactInput(text: string) {
  const { session } = target();
  if (!session || compactDraft?.sessionId !== session.id) return;
  const read = readCompactInput(text, sessionCompactRange(session));
  if ('tokens' in read) { void saveSessionCompact(String(read.tokens)); return; }
  compactDraft = { sessionId: session.id, text, error: read.error };
  renderPopover(); popover?.querySelector<HTMLInputElement>('[data-compact-input]')?.focus();
}

/** Allow removing approved commands remotely only when this computer advertises command-allows and input is enabled. */
function allowsRemovable(): boolean { return hostSupports(GUEST_FEATURE_COMMAND_ALLOWS) && inputOpen(); }

/** Collapsible count of persistently allowed commands for this chat, empty if none. Apply foldOpen.allows after rendering. */
function allowsHtml(session: Session | null, removable: boolean, disabled: boolean): string {
  const allows = session?.commandAllows ?? [];
  if (!allows.length) return '';
  const rows = allows.map(item => `<li class="lair-allow-row" data-allow-id="${escapeHtml(item.id)}"><span class="lair-allow-cmd" title="${escapeHtml(item.command)}">${escapeHtml(item.command)}</span>`
    + `<span class="lair-allow-cwd" title="${escapeHtml(item.cwd)}">${escapeHtml(item.cwd)}</span>`
    + (removable ? `<button type="button" class="btn btn-ghost lair-allow-remove" data-allow-id="${escapeHtml(item.id)}" aria-label="${escapeHtml(modelsText('models.allows.removeAria', { command: item.command }))}"${disabled ? ' disabled' : ''}>${escapeHtml(modelsText('models.allows.remove'))}</button>` : '')
    + '</li>').join('');
  return `<details class="lair-fold lair-allows-fold" data-fold="allows"><summary class="lair-fold-sum"><span class="lair-fold-text">${escapeHtml(modelsText('models.allows.summary', { n: allows.length }))}</span></summary>`
    + `<ul class="lair-allow-list" aria-label="${escapeHtml(modelsText('models.allows.list'))}">${rows}</ul></details>`;
}

/** Remove one allowed command from the chat list and redraw via the existing refresh flow. */
async function removeCommandAllow(allowId: string) {
  const current = target();
  const session = current.session;
  if (!session || saving || shownIsOther(current) || !allowsRemovable()) return;
  saving = true; renderPopover();
  try {
    await window.lair.request({ kind: 'command-allow-remove', sessionId: session.id, allowId });
  } catch (reason) {
    toast(modelsText('models.error.allowRemove', { reason: messageOf(reason) }), 5000);
  } finally { saving = false; await refreshAllAndWait(); renderedKey = ''; renderPopover(); scheduleRender(); }
}

/** Unregister the allowed command context menu before redraw and on close. Register again after rendering if rows exist. */
let allowsMenuOff: (() => void) | null = null;

function dropAllowsMenu() {
  allowsMenuOff?.();
  allowsMenuOff = null;
  if (popover) closeContextMenuIn(popover);
}

function bindAllowsMenu() {
  allowsMenuOff = registerContextMenu({
    selector: '.lair-allow-row[data-allow-id]',
    longPress: true,
    build: el => {
      const allowId = (el as HTMLElement).dataset.allowId;
      if (!allowId || !popover?.contains(el) || saving || !allowsRemovable()) return null;
      return [[{ label: modelsText('models.allows.remove'), danger: true, run: () => { void removeCommandAllow(allowId); } }]];
    },
  });
}

/** Save shared memory settings. New chat panes only update pending choices passed to create-session. */
async function saveMemory(off: boolean) {
  const current = target();
  const session = current.session;
  if (saving || shownIsOther(current) || targetTemporary(session)) return;
  if (off === currentMemoryOff()) return;
  if (!session) { newMemoryOff = off; renderedKey = ''; renderPopover(); scheduleRender(); return; }
  saving = true; renderPopover();
  try {
    await window.lair.request({ kind: 'set-session-memory', sessionId: session.id, off });
    if (running(session)) toast(modelsText('models.toast.memoryNext'), 3000);
  } catch (reason) {
    toast(modelsText('models.error.memory', { reason: messageOf(reason) }), 5000);
  } finally { saving = false; await refreshAllAndWait(); renderedKey = ''; renderPopover(); scheduleRender(); }
}

/** Web search row with switch, site scope, engine capabilities and backend refusal. Keep disabled with a reason when capabilities are unreported. */
function webRowHtml(session: Session | null, engine: EngineId, disabled: boolean): string {
  const capability = webCapability(engine);
  const web = session ? session.web : newWeb;
  const off = Boolean(web?.off);
  const draftId = session?.id ?? '';
  const draft = webDraft?.sessionId === draftId ? webDraft.text : (web?.sites ?? []).join(', ');
  const locked = disabled || !capability;
  const offLocked = locked || !capability?.off;
  const sitesLocked = locked || off;
  const opt = (value: 'on' | 'off', label: string, active: boolean) => `<button type="button" class="se-opt${active ? ' active' : ''}" data-web="${value}"`
    + ` aria-pressed="${active}"${offLocked ? ' disabled' : ''}>${label}</button>`;
  const help = !capability ? webUnknownHelp() : off ? webOffHelp() : WEB_SITES_HELP[capability.sites];
  const error = webError?.sessionId === draftId ? webError.text : '';
  return `<div class="lair-web-row"><div class="lair-mode-line"><span class="se-cap">${escapeHtml(modelsText('models.web.label'))}</span>`
    + `<div class="skills-model-options ux-seg lair-web-options" role="group" aria-label="${escapeHtml(modelsText('models.web.label'))}">${opt('on', escapeHtml(modelsText('models.web.on')), !off)}${opt('off', escapeHtml(modelsText('models.web.off')), off)}</div></div>`
    + `<div class="lair-mode-line"><span class="se-cap">${escapeHtml(modelsText('models.web.sitesLabel'))}</span>`
    + `<input type="text" class="lair-web-sites" value="${escapeHtml(draft)}" placeholder="${escapeHtml(modelsText('models.web.sitesPlaceholder'))}" spellcheck="false" autocomplete="off" autocapitalize="off"`
    + ` aria-label="${escapeHtml(modelsText('models.web.sitesAria'))}"${sitesLocked ? ' disabled' : ''}></div>`
    + `<p class="lair-model-note lair-web-desc">${escapeHtml(help)}</p>`
    + (error ? `<p class="lair-model-note lair-web-error" role="alert">${escapeHtml(error)}</p>` : '')
    + '</div>';
}

/** Save switch or scope for an existing chat effective next request. Show backend refusals below the row. */
async function saveWeb(change: { off?: boolean; sitesText?: string }) {
  const current = target();
  const session = current.session;
  if (saving || shownIsOther(current)) return;
  const draftId = session?.id ?? '';
  const before = session ? session.web : newWeb;
  const off = change.off ?? Boolean(before?.off);
  let sites = before?.sites;
  if (change.sitesText !== undefined) {
    const parsed = parseSites(change.sitesText.split(/[,\s]+/).filter(Boolean));
    if (parsed.error) { webDraft = { sessionId: draftId, text: change.sitesText }; webError = { sessionId: draftId, text: wireLocal(parsed.error, wireKo(parsed.error)) }; renderedKey = ''; renderPopover(); return; }
    sites = parsed.sites;
  }
  const next = off || sites?.length ? { ...(off ? { off: true as const } : {}), ...(sites?.length ? { sites } : {}) } : null;
  if (JSON.stringify(next) === JSON.stringify(before ?? null)) { webDraft = null; webError = null; renderedKey = ''; renderPopover(); return; }
  // New chat panes update pending choices without requests and pass them to create-session on creation.
  if (!session) { newWeb = next ?? undefined; webDraft = null; webError = null; renderedKey = ''; renderPopover(); scheduleRender(); return; }
  saving = true; webError = null; renderPopover();
  try {
    await window.lair.request({ kind: 'set-session-web', sessionId: session.id, web: next });
    webDraft = null;
    if (running(session)) toast(modelsText('models.toast.webNext'), 3000);
  } catch (reason) {
    webDraft = change.sitesText !== undefined ? { sessionId: draftId, text: change.sitesText } : webDraft;
    webError = { sessionId: draftId, text: messageOf(reason) };
  } finally { saving = false; await refreshAllAndWait(); renderedKey = ''; renderPopover(); scheduleRender(); }
}

// Potentially called per character. Avoid identical writes since even unchanged text or attributes invalidate styles in large documents.
function putText(node: HTMLElement, text: string) { if (node.textContent !== text) node.textContent = text; }
function putAttr(node: HTMLElement, name: string, value: string) { if (node.getAttribute(name) !== value) node.setAttribute(name, value); }
function putHidden(node: HTMLElement, hidden: boolean) { if (node.hidden !== hidden) node.hidden = hidden; }
function putDisabled(node: HTMLButtonElement, disabled: boolean) { if (node.disabled !== disabled) node.disabled = disabled; }
function putClass(node: HTMLElement, name: string, on: boolean) { if (node.classList.contains(name) !== on) node.classList.toggle(name, on); }

/** Composer model chip text and button state are independent of typed text. composer.ts skips per-character calls. */
export function renderModelSummary() {
  const role = document.querySelector<HTMLElement>('#model-btn .composer-model-role');
  // Selecting a terminal pane targets that terminal for input. Disable model selection.
  const terminal = focusedPane().terminal;
  if (role) putText(role, terminal ? shellText('shell.modelBtn.composerModelRoleTerminal') : shellText('shell.modelBtn.composerModelRole'));
  if (terminal) {
    closeModelPicker();
    putText(el('main-engine-summary'), modelsText('models.terminal.label', { shell: terminal.shellLabel || modelsText('models.terminal.shell') }));
    putHidden(el('main-account-summary'), true);
    putText(el('main-model-summary'), '');
    const button = el<HTMLButtonElement>('model-btn');
    putClass(button, 'is-terminal-target', true);
    putDisabled(button, true);
    const terminalTitle = shellText('shell.modelBtn.terminalTitle');
    if (button.title !== terminalTitle) button.title = terminalTitle;
    putAttr(button, 'aria-label', terminalTitle);
    renderWebChip(true);
    renderMemoryChip(true);
    renderBudgetSizeChip(memoryChip ?? webChip ?? el('model-btn'), true);
    return;
  }
  const { session, engine, model, pane, account, accountPicked, effort } = target();
  const loading = !pane.showingNew && !session;
  // For local accounts show Local as engine and server name as account.
  const local = loading ? null : localSummary(engine, account);
  const engineText = local?.engine ?? engineDisplayName(engine);
  putText(el('main-engine-summary'), loading ? '' : engineText);
  // For engines with additional accounts place the account between engine and model.
  const showAccount = !loading && (local !== null || accountsShown(engine));
  const accountText = local?.account ?? (showAccount ? targetAccountLabel({ session, engine, account, accountPicked }) : '');
  const accountSlot = el('main-account-summary');
  putHidden(accountSlot, !showAccount);
  putText(accountSlot, accountText);
  const effortText = !loading && effort && entryOf(engine, account, model)?.efforts?.some(item => item.value === effort) ? ` · ${effort}` : '';
  putText(el('main-model-summary'), loading ? (pane.loadFailed ? shellText('shell.mainModelSummaryFailed') : shellText('shell.mainModelSummary')) : `${chipModelLabel(engine, model, account)}${effortText}`);
  const button = el<HTMLButtonElement>('model-btn');
  putClass(button, 'is-terminal-target', false);
  putDisabled(button, loading || app.creating || app.backendUnavailable);
  const summary = loading ? shellText('shell.modelBtn.title') : shellText('shell.modelBtn.summary', { engine: engineText, account: showAccount ? ` · ${accountText}` : '', model: modelLabel(engine, model, account), effort: effortText });
  if (button.title !== summary) button.title = summary;
  putAttr(button, 'aria-label', shellText('shell.modelBtn.ariaSummary', { summary }));
  putAttr(button, 'aria-expanded', String(Boolean(popover && !popover.classList.contains('hidden'))));
  renderWebChip(loading);
  renderMemoryChip(loading);
  renderBudgetSizeChip(memoryChip ?? webChip ?? el('model-btn'), loading);
  if (popover && !popover.classList.contains('hidden')) renderPopover();
}

function localModelLabel(item: EngineModel): string {
  return item.local ? `${itemLabel(item)} · ${acpText('local.badge')}` : itemLabel(item);
}
function localBadgeHtml(item: EngineModel): string {
  return item.local ? `<span class="lpv-badge">${escapeHtml(acpText('local.badge'))}</span>` : '';
}
function localModelWarning(item: EngineModel | undefined): string {
  return item?.local?.warn ? `<p class="lair-model-note lpv-warning">${escapeHtml(acpText(item.local.warn === 'context-tight' ? 'local.warn.tightShort' : item.local.warn === 'context-small' ? 'local.warn.smallShort' : 'local.warn.unknownShort'))}</p>` : '';
}
function optionHtml(item: EngineModel, current: string, disabled: boolean, limit?: LimitWindow, engine = ''): string {
  const active = item.id === current;
  const title = [itemNote(item) ? `${itemNote(item)} · ${item.id}` : item.id, limit ? windowText(limit, engine) : ''].filter(Boolean).join(' · ');
  const badge = limit ? `<span class="se-usage se-usage-${limitLevel(limit.usedPercent)}">${percentLabel(limit.usedPercent)}</span>` : '';
  return `<button type="button" class="se-opt${active ? ' active' : ''}" data-m="${escapeHtml(item.id)}" title="${escapeHtml(title)}"`
    + ` aria-pressed="${active}"${disabled ? ' disabled' : ''}>${escapeHtml(itemLabel(item))}${localBadgeHtml(item)}${badge}</button>${localModelWarning(item)}`;
}

/** Use engine effort names verbatim. Hide if no levels are reported. First chip uses engine defaults. */
function effortRowHtml(entry: EngineModel | undefined, current: string | null, disabled: boolean, label: string, attribute: string): string {
  if (!entry?.efforts?.length) return '';
  const active = current !== null && entry.efforts.some(item => item.value === current) ? current : null;
  const base = entry.defaultEffort ? modelsText('models.effort.baseWith', { value: entry.defaultEffort }) : modelsText('models.effort.base');
  const baseTitle = modelsText('models.effort.baseTitle');
  const values = [{ value: '', text: base, title: baseTitle }, ...entry.efforts.map(item => ({ value: item.value, text: item.value, title: item.description ?? item.value }))];
  const selected = active ?? '';
  // Use a select for four or more values and segments for two or three. Keep selection and behavior identical, handling change for selects.
  if (values.length >= 4) {
    const options = values.map(item => `<option value="${escapeHtml(item.value)}" title="${escapeHtml(item.title)}"${item.value === selected ? ' selected' : ''}>${escapeHtml(item.text)}</option>`).join('');
    return `<div class="skills-model-options lair-effort-options lair-effort-select-row"><span class="se-cap">${label}</span>`
      + `<div class="skills-model-select-wrap"><select class="skills-model-select lair-effort-select" ${attribute}-select aria-label="${label}"${disabled ? ' disabled' : ''}>${options}</select></div></div>`;
  }
  const chip = (value: string, text: string, title: string) => `<button type="button" class="se-opt${value === selected ? ' active' : ''}" ${attribute}="${escapeHtml(value)}"`
    + ` title="${escapeHtml(title)}" aria-pressed="${value === selected}"${disabled ? ' disabled' : ''}>${escapeHtml(text)}</button>`;
  return `<div class="skills-model-options ux-seg lair-effort-options" role="group" aria-label="${label}"><span class="se-cap">${label}</span>`
    + values.map(item => chip(item.value, item.text, item.title)).join('') + '</div>';
}

/**
 * Show speed only for model tiers reported by that account. Start with engine default and retain engine names and descriptions.
 * Show increased usage warnings both below the row and in chip titles. Display default for unlisted saved speeds.
 */
function speedRowHtml(speeds: EngineSpeed[], current: string | null, disabled: boolean, attribute = 'data-sp'): string {
  if (!speeds.length) return '';
  const label = escapeHtml(modelsText('models.speed.label'));
  const selected = current !== null && speeds.some(item => item.id === current) ? current : '';
  // Prefer engine descriptionI18n when available. Keep label untranslated.
  const texts = speeds.map(item => ({ item, text: item.descriptionI18n ? wireLocal(item.descriptionI18n, item.description ?? '') : item.description ?? '' }));
  const values = [{ value: '', text: modelsText('models.speed.base'), title: modelsText('models.speed.baseTitle') },
    ...texts.map(({ item, text }) => ({ value: item.id, text: item.label, title: text || item.label }))];
  const described = texts.filter(entry => entry.text).map(entry => `${entry.item.label}: ${entry.text}`).join(' · ');
  const note = described ? `<p class="lair-model-note lair-mode-desc">${escapeHtml(described)}</p>` : '';
  // Like effort, use a select for four or more values and segments for two or three.
  if (values.length >= 4) {
    const options = values.map(item => `<option value="${escapeHtml(item.value)}" title="${escapeHtml(item.title)}"${item.value === selected ? ' selected' : ''}>${escapeHtml(item.text)}</option>`).join('');
    return `<div class="lair-mode-row lair-speed-row"><div class="lair-mode-line"><span class="se-cap">${label}</span>`
      + `<div class="skills-model-select-wrap"><select class="skills-model-select lair-effort-select" ${attribute}-select aria-label="${label}"${disabled ? ' disabled' : ''}>${options}</select></div></div>${note}</div>`;
  }
  const chip = (value: string, text: string, title: string) => `<button type="button" class="se-opt${value === selected ? ' active' : ''}" ${attribute}="${escapeHtml(value)}"`
    + ` title="${escapeHtml(title)}" aria-pressed="${value === selected}"${disabled ? ' disabled' : ''}>${escapeHtml(text)}</button>`;
  // Keep the label outside the group and chips on one line.
  return `<div class="lair-mode-row lair-speed-row"><div class="lair-mode-line"><span class="se-cap">${label}</span>`
    + `<div class="skills-model-options ux-seg lair-mode-options" role="group" aria-label="${label}">`
    + values.map(item => chip(item.value, item.text, item.title)).join('') + `</div></div>${note}</div>`;
}

/** Lock existing chats on view-only devices. New chat panes without sessions change only local draft values and remain unlocked. */
function chatLocked(): boolean { return Boolean(target().session) && !inputOpen(); }

/**
 * Keep the selected engine and account tab selector for focus restoration through both the start and completion renders of existing chat saves.
 * Discard on engine change, popover close or unchanged account selection.
 */
let popoverRefocus: { engine: EngineId; selector: string } | null = null;

function renderPopover() {
  if (!popover) return;
  const { session, engine, model, account, accountPicked, effort, speed } = target();
  // Build local rows once per render for reuse below.
  const localList = localRows();
  // Query local server status once on opening. Request only previously unqueried addresses here.
  localEnsure(localList);
  const localView = localViewing(localList);
  // Base local guidance and controls on the actual chat engine and account, ignoring temporary previews from regular tabs.
  // Replace a disabled preview engine with the current engine unless it belongs to the saved chat.
  const shown = !localView && viewing && (isEngineOn(viewing, app.snapshot?.engineEnabled) || (session && viewing === engine)) ? viewing : engine;
  const viewed = localView ? account : viewedAccount(shown, engine, account, session, accountPicked);
  // Track no default (null) separately from additional accounts and render no selected account tab.
  const shownAccount = viewed ?? undefined;
  const shownNone = viewed === null;
  const problem = engineProblem(shown, shownAccount);
  const current = shown === engine && shownAccount === account ? model : '';
  const models = withStored(modelsFor(shown, shownAccount), current, shown);
  const notes: { text: string; more?: string; fold?: string }[] = [];
  // Omit engine tab login and account transfer guidance in local view.
  // For unready engines show only name and status on one line and collapse version and diagnostic details.
  const shownEngineInfo = infoOf(shown);
  const unready = !shownAccount && shownEngineInfo && !shownEngineInfo.available && shownEngineInfo.state !== 'checking';
  if (problem && !localView) {
    if (unready && shownEngineInfo) {
      const more = [shownEngineInfo.versionFull ?? shownEngineInfo.version, wireLocal(shownEngineInfo.detailI18n, shownEngineInfo.detail)].filter(Boolean).join(' · ');
      notes.push({ text: modelsText('models.problem.engineShort', { engine: engineDisplayName(shown), state: engineStateLabel(shownEngineInfo) }), more: more || undefined, fold: 'engineProblem' });
    } else notes.push({ text: problem });
  }
  // Place noneHint below account tabs.
  if (!localView && !shownNone && !session && !shownAccount && loginRemoved(shown)) notes.push({ text: modelsText('models.account.loginRemovedTitle', { name: loginName(shown) || modelsText('models.account.default') }) });
  const shownInfo = targetInfo(shown, shownAccount);
  if (!localView) refreshLimits(shown, shownInfo, shownAccount);
  const limits = localView ? '' : limitsHtml(shown, shownInfo);
  const scoped = shownInfo?.available ? (shownInfo.limits?.windows ?? []).filter(window => window.scope) : [];
  if (!localView && session && (shown !== engine || shownAccount !== account)) notes.push(switchNote(session, shown, shownAccount));
  if (session && running(session)) notes.push({ text: modelsText('models.note.running') });
  const paneUsage = session ? focusedPane().usage : null;
  const usage = session ? usageNote(paneUsage) : null;
  const usageHtml = usage && paneUsage
    ? `<details class="lair-fold lair-usage-fold" data-fold="usage"><summary class="lair-fold-sum"><span class="lair-fold-text">${escapeHtml(usageSummary(paneUsage))}</span></summary><p class="lair-model-note">${escapeHtml(usage)}</p></details>`
    : '';
  // Check once per render whether another tab is being previewed. Local view uses the actual chat target.
  const other = !localView && shownIsOther({ pane: focusedPane(), session, engine, model, account, effort, speed });
  const temporaryTarget = targetTemporary(session);
  const webOn = !other;
  const newer = newerEngineNote(shown);
  // Retain disabled engine tabs only for the actual engine of a saved chat. Filter new chat selections and preview tabs (shown) by enabled state.
  const keptEngine = session ? engine : undefined;
  const key = JSON.stringify([visibleEngineIds(app.snapshot?.engines, keptEngine, app.snapshot?.engineEnabled), ENGINE_IDS.map(id => app.snapshot?.engines?.[id]?.state), newer?.key ?? null, temporaryTarget, webOn, currentWeb() ?? null, webCapability(engine) ?? null, webError, currentMemoryOff(), (() => { const approval = sessionApprovalSummary(session); return approval ? [approval.approvalOverride ?? null, approval.approval ?? null, app.snapshot?.newChatDefault.approval ?? null, app.snapshot?.approvalConsented ?? null] : null; })(), compactRowShown(session) ? [sessionChoice(session), inheritedAutoCompact(session.projectId ?? session.policyProjectId), effectiveAutoCompact(session), autoCompactOverOf(session) ?? null, sessionCompactRange(session) ?? null, compactDraft && [compactDraft.sessionId, compactDraft.error]] : null, (session?.commandAllows ?? []).map(item => item.id), allowsRemovable(), sessionMcpServers(session).map(item => [item.id, item.label, item.auth?.state ?? null]), session?.mcpOff ?? null, running(session), session?.id, engine, model, account, accountPicked ?? false, effort, speed, shown, shownAccount, shownNone, app.snapshot?.engineLogins?.[shown] ?? null, accountsOf(shown), models, problem, notes, usage, limits, scoped, saving, chatLocked(), inputBlockReason(), localKey(localList), localView ? localList.map(row => localBlock(row.engine, row.account.id, session, engine)) : null]);
  if (key === renderedKey) return;
  renderedKey = key;
  const disabled = Boolean(problem) || saving;
  const tabs = visibleEngineIds(app.snapshot?.engines, keptEngine, app.snapshot?.engineEnabled).map(id => {
    const active = id === shown && !localView;
    const info = infoOf(id);
    const state = info && info.state !== 'ready' ? ` · ${engineStateLabel(info)}` : '';
    const grokBlocked = temporaryTarget && id === 'grok';
    return `<button type="button" class="skills-engine-tab${active ? ' active' : ''}" data-engine="${id}" data-label="${escapeHtml(engineDisplayName(id))}" role="tab" aria-selected="${active}" tabindex="${active ? 0 : -1}"${grokBlocked ? ' disabled' : ''}`
      + ` title="${escapeHtml(grokBlocked ? temporaryGrokNote() : `${engineDisplayName(id)}${state}`)}">${engineDisplayName(id)}</button>`;
  }).join('') + (localTabShown(localList) ? localTabHtml(localView) : '');
  const choices = models.length > 8
    ? `<div class="skills-model-select-wrap"><select class="skills-model-select" aria-label="${escapeHtml(modelsText('models.aria.model', { engine: engineDisplayName(shown) }))}"${disabled ? ' disabled' : ''}>`
      + `<option value=""${models.some(item => item.id === current) ? '' : ' selected'} disabled>${escapeHtml(modelsText('models.choose'))}</option>`
      + models.map(item => `<option value="${escapeHtml(item.id)}"${item.id === current ? ' selected' : ''} title="${escapeHtml(itemNote(item) ?? item.id)}">${escapeHtml(localModelLabel(item))}</option>`).join('')
      + `</select><span class="skills-model-count">${escapeHtml(modelsText('models.count', { n: models.length }))}</span></div>`
    : `<div class="skills-model-options" role="group" aria-label="${escapeHtml(modelsText('models.aria.model', { engine: engineDisplayName(shown) }))}">${models.map(item => optionHtml(item, current, disabled, scopedWindow(item, scoped), engineDisplayName(shown))).join('')}</div>`;
  const effortRow = current ? effortRowHtml(entryOf(shown, shownAccount, current), effort, disabled, modelsText('models.effort.label'), 'data-e') : '';
  // Place speed directly below effort only when the selected account's own list reports tiers.
  const speedRow = current ? speedRowHtml(speedsOf(shown, shownAccount, current), speed, disabled) : '';
  const webRow = webOn ? webRowHtml(session, engine, saving) + memoryRowHtml(session, saving) + sessionApprovalRowHtml(session, engine, saving) + allowsHtml(session, allowsRemovable(), saving) + mcpRowHtml(session, saving) : '';
  // Keep automatic compaction outside webOn so it stays visible across engine previews.
  const compactRow = sessionCompactRowHtml(session, saving);
  // With additional accounts use the header order engine · account · model.
  const accountPart = accountsShown(engine) ? ` · ${escapeHtml(targetAccountLabel({ session, engine, account, accountPicked }))}` : '';
  // Show guidance above the list for new chats awaiting accounts without defaults and existing chats previewing other engines.
  const noneHint = shownNone && !session ? `<p class="lair-model-note">${escapeHtml(modelsText('models.account.noneNote', { engine: engineDisplayName(shown) }))}</p>` : '';
  const otherEngineHint = session && shown !== engine ? `<p class="lair-model-note">${escapeHtml(modelsText('models.viewOtherEngine'))}</p>` : '';
  const localLabel = localCurrentLabel(engine, account, modelLabel(engine, model, account));
  const currentLabel = localLabel !== null ? escapeHtml(localLabel) : `${engineDisplayName(engine)}${accountPart} · ${escapeHtml(modelLabel(engine, model, account))}`;
  // Replace engine accounts, models, effort and limits with local controls in local view. Keep the web row.
  const body = localView ? `${localPanelHtml({ session, engine, account, model, disabled: saving || chatLocked(), rows: localList, blocked: (rowEngine, accountId) => localBlock(rowEngine, accountId, session, engine) })}${webRow}${compactRow}`
    : `${accountTabsHtml(shown, shownAccount, modelsText('models.main.account'), shownNone, true)}${noneHint}${otherEngineHint}${choices}${models.length > 8 ? localModelWarning(models.find(item => item.id === current)) : ''}${newer ? newerHtml(newer.text) : ''}${effortRow}${speedRow}${webRow}${compactRow}${limits}`;
  // Check focus before replacement. Discard pending focus on engine change or focus outside even while saving. Prefer new focus inside.
  if (popoverRefocus) {
    const kept = popoverRefocus.engine === shown ? refocusBeforeRender(popover, popoverRefocus.selector) : null;
    popoverRefocus = kept ? { engine: shown, selector: kept } : null;
  }
  dropAllowsMenu();
  const refocusOwn = ownKeepFocus(popover);
  popover.innerHTML = `<div class="skills-bars"><div class="skills-model skills-main-model" role="group" aria-label="${escapeHtml(modelsText('models.main.group'))}">`
    + `<div class="skills-model-heading"><span class="se-cap">${escapeHtml(modelsText('models.main.heading'))}</span><span class="skills-model-current">${currentLabel}</span></div>`
    + `<div class="skills-engine-tabs" role="tablist" aria-label="${escapeHtml(modelsText('models.main.engine'))}">${tabs}</div>${body}`
    + notes.map(note => note.more
      ? `<details class="lair-fold lair-wrap-fold" data-fold="${note.fold ?? 'switch'}"><summary class="lair-fold-sum"><span class="lair-fold-text">${escapeHtml(note.text)}</span></summary><p class="lair-model-note">${escapeHtml(note.more)}</p></details>`
      : `<p class="lair-model-note">${escapeHtml(note.text)}</p>`).join('') + usageHtml + '</div></div>';
  // Apply expansion after rendering and exclude it from the comparison key (limits HTML) to avoid full redraw and focus loss on expansion.
  popover.querySelectorAll<HTMLDetailsElement>('details[data-fold]').forEach(fold => {
    const key = fold.dataset.fold;
    if (isFoldKey(key)) fold.open = foldOpen[key];
  });
  refocusOwn();
  if (popover.querySelector('.lair-allow-row') && allowsRemovable()) bindAllowsMenu();
  // For view-only access to existing chats disable saving controls with reasons in title. Keep view-only engine tabs enabled.
  if (chatLocked()) {
    const why = inputBlockReason();
    popover.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement>('.se-opt[data-m], .se-opt[data-e], select[data-e-select], .se-opt[data-sp], select[data-sp-select], .skills-model-select, .se-opt[data-memory], .se-opt[data-sa], .se-opt[data-web], .lair-web-sites, input[data-mcp-server], .skills-account-tab')
      .forEach(control => { control.disabled = true; control.title = why; });
  }
  if (popoverRefocus) {
    const waiting = restoreFocusIn(popover, popoverRefocus.selector);
    if (!saving && !waiting) popoverRefocus = null;
  }
  placePopover();
}

function newerHtml(text: string): string {
  return `<p class="lair-model-note lair-engine-newer">${escapeHtml(text)} <button type="button" class="btn btn-ghost lair-engine-newer-btn" data-engine-settings>${escapeHtml(modelsText('models.engineSettings'))}</button></p>`;
}

/**
 * Use the clicked account tab or the current account for the current engine. For another engine, new chats use that engine's new chat default,
 * while existing chats use engine login unless an account is chosen during the switch.
 * null means a new chat awaits selection without a default. undefined means engine login.
 */
function viewedAccount(shown: EngineId, engine: EngineId, account: string | undefined, session: Session | null, picked = false): string | null | undefined {
  // View and select local accounts in the local panel. Regular Claude, Codex and Grok tabs always display them as engine login (default) regardless of origin.
  const general = (id: string | undefined): string | undefined => isLocalAccount(shown, id) ? undefined : id;
  if (viewingAccount !== null) return general(viewingAccount || undefined);
  if (shown === engine) return !session && newChatAccount({ engine, account, accountPicked: picked }).kind === 'none' ? null : general(account);
  const saved = session ? undefined : app.snapshot?.newChatDefault.accounts?.[shown];
  return saved === null ? null : general(saved);
}

/**
 * Check local model eligibility like regular selection. Match visibleEngineIds for disabled engines,
 * choose for Grok restrictions in temporary chats and engineProblem for account readiness. Return a blocking reason or an empty string.
 */
function localBlock(rowEngine: EngineId, accountId: string, session: Session | null, engine: EngineId): string {
  if (!isEngineOn(rowEngine, app.snapshot?.engineEnabled) && !(session && rowEngine === engine)) return modelsText('models.local.engineOff', { engine: engineDisplayName(rowEngine) });
  if (rowEngine === 'grok' && targetTemporary(session)) return temporaryGrokNote();
  return engineProblem(rowEngine, accountId);
}

/** Engine tabs pass effortOverride and speedOverride for direct new chat defaults. When undefined, retain current values only if supported. */
async function choose(model: string, effortOverride?: string | null, speedOverride?: string | null) {
  const current = target();
  const engine = viewing ?? current.engine;
  // Leave no default (null) out of the additional account field since nothing was chosen. New chats reread defaults and retain no default.
  const account = viewedAccount(engine, current.engine, current.account, current.session, current.accountPicked) ?? undefined;
  if (saving || engineProblem(engine, account)) return;
  if (engine === 'grok' && targetTemporary(current.session)) { toast(temporaryGrokNote(), 4000); return; }
  if (!current.session) {
    // Apply only to this new chat without changing settings defaults.
    const keepPicked = engine === current.engine && Boolean(current.accountPicked);
    // Pin only explicit choices. Otherwise leave account empty to follow future default changes.
    const picked = viewingAccount !== null || keepPicked;
    // Keep supported effort or revert to the engine default.
    const wanted = effortOverride === undefined ? current.effort : effortOverride;
    const kept = wanted && entryOf(engine, account, model)?.efforts?.some(item => item.value === wanted) ? wanted : null;
    // Keep speed only when the new model reports the current tier in this account's own list.
    const wantedSpeed = speedOverride === undefined ? current.speed : speedOverride;
    const speed = wantedSpeed && speedsOf(engine, account, model).some(item => item.id === wantedSpeed) ? wantedSpeed : null;
    chooseNewChatTarget({ engine, model, account: picked ? account : undefined, accountPicked: picked, effort: kept, speed }, current.pane);
    viewingAccount = null;
    scheduleRender();
    return;
  }
  const switching = engine !== current.engine;
  const accountChanged = account !== current.account;
  if (model === current.session.model && !switching && !accountChanged) return;
  saving = true; renderPopover();
  try {
    await window.lair.request({ kind: 'set-session-model', sessionId: current.session.id, model, ...(switching ? { engine } : {}),
      ...(switching || accountChanged ? { account: account ?? null } : {}) });
    viewingAccount = null;
    if (switching || accountChanged) {
      viewing = null;
      const who = accountsShown(engine) ? modelsText('models.switch.accountLabel', { engine: engineDisplayName(engine), account: accountLabel(engine, account) }) : engineDisplayName(engine);
      toast(modelsText('models.toast.switched', { who, model: modelLabel(engine, model), handoff: current.session.turns.length > 0 }), 3500);
    } else if (running(current.session)) toast(modelsText('models.toast.modelNext', { model: modelLabel(engine, model) }), 3000);
  } catch (reason) { toast(modelsText(switching ? 'models.error.engine' : accountChanged ? 'models.error.account' : 'models.error.model', { reason: messageOf(reason) }), 5000); }
  finally { saving = false; await refreshAllAndWait(); scheduleRender(); }
}

/**
 * For existing chats selecting a local model, local-model-connect reuses the account, adds the model and switches the chat in one request.
 * For new chats add the model only if missing, then use new chat selection. Match choose for saving indicators and failure notices.
 */
async function chooseLocal(engine: EngineId, accountId: string, name: string) {
  const current = target();
  if (saving || chatLocked() || !name) return;
  // Repeat regular model checks on click, including new chats skipping connection for registered models.
  const blocked = localBlock(engine, accountId, current.session, current.engine);
  if (blocked) { toast(blocked, 4000); return; }
  // Another new chat may open while awaiting a response. Apply only if pane and new chat marker still match the click. Existing chats use sessionId.
  const { pane } = current;
  const ticket = pane.ticket;
  const sameDraft = (): boolean => focusedPane() === pane && pane.showingNew && !pane.sessionId && pane.ticket === ticket;
  let refreshed = false;
  saving = true; renderPopover();
  try {
    const picked = await localConnect(engine, accountId, name, current.session?.id);
    refreshed = picked.refreshed;
    if (!current.session) {
      if (sameDraft() && picked.model !== undefined) chooseNewChatTarget({ engine: picked.engine, model: picked.model, account: picked.account, accountPicked: true, effort: null, speed: null }, pane);
    } else if (picked.engine !== current.engine || picked.account !== current.account || picked.model === undefined || picked.model !== current.session.model) {
      const who = modelsText('models.switch.accountLabel', { engine: engineDisplayName(engine), account: accountLabel(engine, accountId) });
      toast(modelsText('models.toast.switched', { who, model: picked.name, handoff: current.session.turns.length > 0 }), 3500);
    }
  } catch (reason) { toast(modelsText('models.error.model', { reason: messageOf(reason) }), 5000); }
  finally { saving = false; if (!refreshed) await refreshAllAndWait(); scheduleRender(); }
}

/** Apply effort only to this new chat without changing settings, or from the next request for existing chats. */
async function chooseEffort(value: string) {
  const current = target();
  const next = value || null;
  if (saving || (shownIsOther(current))) return;
  if (!current.session) { chooseNewChatTarget({ effort: next }, current.pane); scheduleRender(); return; }
  if (next === current.effort) return;
  saving = true; renderPopover();
  try {
    await window.lair.request({ kind: 'set-session-effort', sessionId: current.session.id, effort: next });
    if (running(current.session)) toast(modelsText('models.toast.effortNext'), 3000);
  } catch (reason) { toast(modelsText('models.error.effort', { reason: messageOf(reason) }), 5000); }
  finally { saving = false; await refreshAllAndWait(); scheduleRender(); }
}

/**
 * Store speed only for this new chat until creation or apply next request for existing chats. Keep separate from choose
 * so an unchanged model's early return cannot prevent speed changes.
 */
async function chooseSpeed(value: string) {
  const current = target();
  const next = value || null;
  if (saving || shownIsOther(current)) return;
  if (!current.session) { chooseNewChatTarget({ speed: next }, current.pane); scheduleRender(); return; }
  if (next === current.speed) return;
  saving = true; renderPopover();
  try {
    await window.lair.request({ kind: 'set-session-speed', sessionId: current.session.id, speed: next });
    if (running(current.session)) toast(modelsText('models.toast.speedNext'), 3000);
  } catch (reason) { toast(modelsText('models.error.speed', { reason: messageOf(reason) }), 5000); }
  finally { saving = false; await refreshAllAndWait(); scheduleRender(); }
}

/** Skip effort selection when previewing another engine or account since no effort row exists. */
function shownIsOther(current: Target): boolean {
  // Local view uses the actual chat target and keeps the web row, so it is not another tab preview.
  if (localViewing()) return false;
  return (viewing ?? current.engine) !== current.engine || (viewedAccount(current.engine, current.engine, current.account, current.session, current.accountPicked) ?? undefined) !== current.account;
}

/** Change only account for the current engine. For another engine apply account together with model selection. */
async function chooseAccount(account: string | undefined) {
  const current = target();
  const shown = viewing ?? current.engine;
  if (shown !== current.engine) { viewingAccount = account ?? ''; renderPopover(); return; }
  viewingAccount = null;
  // Pin explicit clicks in new chats even when matching the inherited default. Skip only identical explicit choices.
  const unchanged = account === current.account && (current.session !== null || Boolean(current.accountPicked));
  // Discard pending focus when an unchanged render key prevents redraw. For clicks during saving restore that tab after saving.
  if (saving || unchanged) { if (!saving) popoverRefocus = null; renderPopover(); return; }
  if (!current.session) {
    // Keep speed only if the new account's own list reports the current tier.
    const speed = current.speed && speedsOf(current.engine, account, current.model).some(item => item.id === current.speed) ? current.speed : null;
    chooseNewChatTarget({ account, accountPicked: true, speed }, current.pane);
    scheduleRender();
    return;
  }
  saving = true; renderPopover();
  try {
    await window.lair.request({ kind: 'set-session-model', sessionId: current.session.id, model: current.model, account: account ?? null });
    toast(modelsText('models.toast.accountSwitched', { who: modelsText('models.switch.accountLabel', { engine: engineDisplayName(shown), account: accountLabel(shown, account) }), handoff: current.session.turns.length > 0 }), 3500);
  } catch (reason) { toast(modelsText('models.error.account', { reason: messageOf(reason) }), 5000); }
  finally { saving = false; await refreshAllAndWait(); scheduleRender(); }
}

const PICKER_WIDTH = 340;
const PICKER_EDGE = 8;

/**
 * Position the picker above or below the model button relative to the viewport. Limit width to 340px or viewport width minus 16px and clamp sides to 8px margins.
 * Limit height to available space on the chosen side and scroll internally when needed.
 * Open toward the larger space. Always opening upward showed only three rows near the top of empty new chats.
 */
function placePopover() {
  if (!popover || popover.classList.contains('hidden')) return;
  const button = el('model-btn').getBoundingClientRect();
  const viewW = document.documentElement.clientWidth;
  const viewH = document.documentElement.clientHeight;
  const width = Math.min(PICKER_WIDTH, viewW - PICKER_EDGE * 2);
  const left = Math.max(PICKER_EDGE, Math.min(button.left, viewW - PICKER_EDGE - width));
  popover.style.width = `${width}px`;
  popover.style.left = `${left}px`;
  const above = button.top - PICKER_EDGE * 2;
  const below = viewH - button.bottom - PICKER_EDGE * 2;
  if (below > above) {
    popover.dataset.place = 'below';
    popover.style.top = `${button.bottom + PICKER_EDGE}px`;
    popover.style.bottom = 'auto';
    popover.style.maxHeight = `${Math.max(0, Math.min(480, below))}px`;
    return;
  }
  popover.dataset.place = 'above';
  popover.style.top = 'auto';
  popover.style.bottom = `${viewH - button.top + PICKER_EDGE}px`;
  popover.style.maxHeight = `${Math.max(0, Math.min(480, above))}px`;
}

/** Shared popover handle manages outside clicks, Esc with model button focus restoration, and repositioning on window or composer resize. */
let pickerHandle: PopoverHandle | null = null;

function closeModelPicker() {
  pickerHandle?.close();
}

function open() {
  if (!popover) {
    popover = document.createElement('div');
    popover.id = 'skills-popover';
    popover.className = 'skills-popover lair-model-picker hidden';
    popover.tabIndex = -1;
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', modelsText('models.aria.picker'));
    popover.addEventListener('click', event => {
      if ((event.target as HTMLElement).closest('[data-engine-settings]')) {
        event.stopPropagation();
        closeModelPicker();
        revealSetting({ page: 'engines' });
        return;
      }
      const tab = (event.target as HTMLElement).closest<HTMLButtonElement>('.skills-engine-tab');
      if (tab) {
        event.stopPropagation();
        if (tab.disabled) return;
        // Local tab changes only the view. Server rows and model buttons handle selection.
        if (tab.dataset.local !== undefined) {
          // Clear temporary engine and account previews and return to the actual chat target.
          viewing = null; viewingAccount = null;
          setLocalView(true); renderPopover();
          popover?.querySelector<HTMLButtonElement>('.skills-engine-tab[data-local]')?.focus();
          return;
        }
        const engine = tab.dataset.engine as EngineId;
        const current = target();
        setLocalView(false);
        viewing = engine; viewingAccount = null; renderPopover();
        // New chats immediately adopt another clicked engine's default model and effort, inheriting its account implicitly. Existing chats only preview.
        const base = app.snapshot?.newChatDefault;
        const model = base?.models?.[engine];
        // Restore focus to the clicked tab after rendering for keyboard continuity.
        const refocus = () => popover?.querySelector<HTMLButtonElement>(`.skills-engine-tab[data-engine="${CSS.escape(engine)}"]`)?.focus();
        refocus();
        if (!current.session && engine !== current.engine && model && !chatLocked()) void choose(model, base?.efforts?.[engine] ?? null, base?.speeds?.[engine] ?? null).then(() => { renderPopover(); refocus(); });
        return;
      }
      const accountTab = (event.target as HTMLElement).closest<HTMLButtonElement>('.skills-account-tab');
      if (accountTab) {
        event.stopPropagation();
        // Restore selected account tab focus because saving redraws the popover before and after.
        if (!accountTab.disabled && !chatLocked()) {
          popoverRefocus = { engine: viewing ?? target().engine, selector: `.skills-account-tab[data-account="${CSS.escape(accountTab.dataset.account ?? '')}"]` };
          void chooseAccount(accountTab.dataset.account || undefined);
        }
        return;
      }
      if ((event.target as HTMLElement).closest('[data-local-recheck]')) { event.stopPropagation(); localRecheck(); return; }
      if (ownClick(event.target as HTMLElement, (id, name) => { if (!chatLocked()) void chooseLocal('codex', id, name); })) { event.stopPropagation(); return; }
      const localModel = (event.target as HTMLElement).closest<HTMLButtonElement>('.se-opt[data-local-m]');
      if (localModel) {
        event.stopPropagation();
        if (!localModel.disabled && !chatLocked()) void chooseLocal(localModel.dataset.localEngine as EngineId, localModel.dataset.localId ?? '', localModel.dataset.localM ?? '');
        return;
      }
      const allowRemove = (event.target as HTMLElement).closest<HTMLButtonElement>('.lair-allow-remove');
      if (allowRemove) { event.stopPropagation(); if (!allowRemove.disabled && !chatLocked()) void removeCommandAllow(allowRemove.dataset.allowId ?? ''); return; }
      const mcpSwitch = (event.target as HTMLElement).closest<HTMLInputElement>('input[data-mcp-server]');
      if (mcpSwitch) { if (!mcpSwitch.disabled && !chatLocked()) void saveSessionMcp(mcpSwitch.dataset.mcpServer!, !mcpSwitch.checked); return; }
      const option = (event.target as HTMLElement).closest<HTMLButtonElement>('.se-opt');
      if (option && chatLocked()) return;
      if (option && !option.disabled && option.dataset.memory) { void saveMemory(option.dataset.memory === 'off'); return; }
      if (option && !option.disabled && option.dataset.sa !== undefined) { void saveSessionApproval((option.dataset.sa || null) as ApprovalMode | null); return; }
      if (option && !option.disabled && option.dataset.web) { void saveWeb({ off: option.dataset.web === 'off' }); return; }
      if (option && !option.disabled && option.dataset.e !== undefined) { void chooseEffort(option.dataset.e); return; }
      if (option && !option.disabled && option.dataset.sp !== undefined) { void chooseSpeed(option.dataset.sp); return; }
      if (option && !option.disabled && option.dataset.m) void choose(option.dataset.m);
    });
    // Capture non-bubbling toggle events and persist expansion in foldOpen across renders.
    popover.addEventListener('toggle', event => {
      const fold = event.target instanceof HTMLDetailsElement ? event.target : null;
      const key = fold?.dataset.fold;
      if (fold && isFoldKey(key)) foldOpen[key] = fold.open;
    }, true);
    popover.addEventListener('input', event => {
      if (ownInput(event.target as HTMLElement)) return;
      const compactInput = (event.target as HTMLElement).closest<HTMLInputElement>('[data-compact-input]');
      if (compactInput) { if (compactDraft) compactDraft.text = compactInput.value; return; }
      const input = (event.target as HTMLElement).closest<HTMLInputElement>('.lair-web-sites');
      if (input) webDraft = { sessionId: target().session?.id ?? '', text: input.value };
    });
    popover.addEventListener('keydown', event => {
      // The browser reports Enter in the threshold field as a change.
      if ((event.target as HTMLElement).closest('[data-compact-input]') || ownKeydown(event)) return;
      const input = (event.target as HTMLElement).closest<HTMLInputElement>('.lair-web-sites');
      if (input && event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); if (!chatLocked()) void saveWeb({ sitesText: input.value }); }
      else tabKeydown(event, event.currentTarget as HTMLElement);
    });
    popover.addEventListener('change', event => {
      // Server selection changes only the view and works in view-only mode. Process model dropdown saves after the lock check below.
      const localServer = (event.target as HTMLElement).closest<HTMLInputElement>('input[data-local-id]');
      if (localServer) {
        // Restore focus to the server radio reached by arrow keys since rendering replaces all popover content.
        popoverRefocus = { engine: target().engine, selector: localRadioSelector(localServer) };
        localPick(localServer.dataset.localEngine as EngineId, localServer.dataset.localId ?? '');
        renderPopover();
        return;
      }
      if (chatLocked()) return;
      const localSelect = (event.target as HTMLElement).closest<HTMLSelectElement>('select[data-local-select]');
      if (localSelect) { if (localSelect.value) void chooseLocal(localSelect.dataset.localEngine as EngineId, localSelect.dataset.localId ?? '', localSelect.value); return; }
      const compactInput = (event.target as HTMLElement).closest<HTMLInputElement>('[data-compact-input]');
      if (compactInput) { saveCompactInput(compactInput.value); return; }
      const sites = (event.target as HTMLElement).closest<HTMLInputElement>('.lair-web-sites');
      if (sites) { void saveWeb({ sitesText: sites.value }); return; }
      const compactSelect = (event.target as HTMLElement).closest<HTMLSelectElement>('select[data-compact-select]');
      if (compactSelect) { void saveSessionCompact(compactSelect.value); return; }
      const effortSelect = (event.target as HTMLElement).closest<HTMLSelectElement>('select[data-e-select]');
      if (effortSelect) { void chooseEffort(effortSelect.value); return; }
      const speedSelect = (event.target as HTMLElement).closest<HTMLSelectElement>('select[data-sp-select]');
      if (speedSelect) { void chooseSpeed(speedSelect.value); return; }
      const select = (event.target as HTMLElement).closest<HTMLSelectElement>('.skills-model-select');
      if (select?.value) void choose(select.value);
    });
    // Mount directly under body for viewport positioning via placePopover independent of composer width.
    document.body.appendChild(popover);
  }
  viewing = null;
  viewingAccount = null;
  compactDraft = null;
  renderedKey = '';
  // Refresh local server status on each open. Show local view first for chats with local accounts.
  const opening = target();
  localOpen(opening.engine, opening.account);
  renderPopover();
  const box = popover;
  const button = el('model-btn');
  box.classList.remove('hidden');
  button.setAttribute('aria-expanded', 'true');
  const handle = openPopover({
    anchor: button, content: box, place: placePopover, returnFocus: button,
    // Exclude chips toggling this popover from outside clicks because they close it directly.
    inside: [webChip, memoryChip].filter((chip): chip is HTMLButtonElement => chip !== null),
    // Composer height (line count or narrow layouts) and model button size affect button position.
    observe: [button, document.querySelector('.input-wrapper')].filter((node): node is Element => node !== null),
    onClose: () => {
      box.classList.add('hidden');
      dropAllowsMenu();
      localClose();
      popoverRefocus = null;
      pickerHandle = null;
      button.setAttribute('aria-expanded', 'false');
    },
  });
  if (!handle) {
    box.classList.add('hidden');
    button.setAttribute('aria-expanded', 'false');
    return;
  }
  pickerHandle = handle;
  box.focus({ preventScroll: true });
}

// Redraw open pickers on permission or blocking reason changes. Subscribe once per module.
onInputOpenChange(() => { if (popover && !popover.classList.contains('hidden')) renderPopover(); });

/** Open the model picker for account selection guidance unless already open. */
export function openModelPicker() {
  if (!popover || popover.classList.contains('hidden')) open();
}

export function wireModelPicker() {
  onHostFeaturesChange(() => { renderedKey = ''; });
  el('model-btn').addEventListener('click', event => {
    event.stopPropagation();
    if (popover && !popover.classList.contains('hidden')) closeModelPicker();
    else open();
  });
}

/** Engine, model and reasoning effort selected for a response from another model. */
export interface ModelChoice { engine: EngineId; model: string; effort: string | null; /** Optional additional account for scheduling. Defaults to the primary account. */ account?: string }

/**
 * Choose engine, model and reasoning effort for another response in one box using the composer's engine tabs, model choices and effort chips.
 * Return choices without changing the current chat model. problem explains any engine readiness issue.
 */
export function modelChoiceBox(initial: ModelChoice, heading = modelsText('models.choice.heading'), fixedEngine = false,
  initialAuto = false, keepSaved = false): { el: HTMLElement; get: () => ModelChoice & { problem: string }; setAccount: (account: string | undefined, auto?: boolean) => void } {
  const box = document.createElement('div');
  box.className = 'skills-model lair-compare-pick';
  const choice: ModelChoice = { ...initial };
  let automatic = initialAuto;
  let unchanged = keepSaved;
  let autoModels: { engine: EngineId; models?: EngineModel[]; accounts?: EngineAccountView[]; list: EngineModel[] } | undefined;
  const modelList = (): EngineModel[] => {
    if (!automatic) return modelsFor(choice.engine, choice.account);
    const { models, accounts } = infoOf(choice.engine) ?? {};
    if (autoModels?.engine === choice.engine && autoModels.models === models && autoModels.accounts === accounts) return autoModels.list;
    const entries = new Map<string, EngineModel>();
    for (const list of [models ?? [], ...(accounts ?? []).map(account => account.models ?? [])]) {
      for (const model of list) {
        const existing = entries.get(model.id);
        if (!existing) entries.set(model.id, model);
        else if (model.efforts?.length) {
          const efforts = new Map((existing.efforts ?? []).map(effort => [effort.value, effort]));
          for (const effort of model.efforts) if (!efforts.has(effort.value)) efforts.set(effort.value, effort);
          entries.set(model.id, { ...existing, efforts: [...efforts.values()] });
        }
      }
    }
    autoModels = { engine: choice.engine, models, accounts, list: [...entries.values()] };
    return autoModels.list;
  };
  const entry = () => engineListedModel(choice.engine, modelList(), choice.model);
  const problemOf = (model: EngineModel | undefined): string => {
    const prepared = automatic ? '' : engineProblem(choice.engine, choice.account);
    if (prepared) return prepared;
    if (!(automatic && unchanged && choice.model) && !model) return modelsText('models.choice.pick');
    return '';
  };
  const paint = () => {
    const list = modelList();
    const model = engineListedModel(choice.engine, list, choice.model);
    const models = withStored(list, choice.model, choice.engine);
    const problem = problemOf(model);
    const tabs = fixedEngine ? '' : visibleEngineIds(app.snapshot?.engines, choice.engine, app.snapshot?.engineEnabled).map(id => {
      const info = infoOf(id);
      const state = info && info.state !== 'ready' ? ` · ${engineStateLabel(info)}` : '';
      return `<button type="button" class="skills-engine-tab${id === choice.engine ? ' active' : ''}" data-engine="${id}" role="tab" aria-selected="${id === choice.engine}" tabindex="${id === choice.engine ? 0 : -1}"`
        + ` title="${escapeHtml(`${engineDisplayName(id)}${state}`)}">${engineDisplayName(id)}</button>`;
    }).join('');
    const choices = models.length > 8
      ? `<div class="skills-model-select-wrap"><select class="skills-model-select" aria-label="${escapeHtml(modelsText('models.aria.model', { engine: engineDisplayName(choice.engine) }))}">`
        + `<option value=""${models.some(item => item.id === choice.model) ? '' : ' selected'} disabled>${escapeHtml(modelsText('models.choose'))}</option>`
        + models.map(item => `<option value="${escapeHtml(item.id)}"${item.id === choice.model ? ' selected' : ''}>${escapeHtml(localModelLabel(item))}</option>`).join('')
        + `</select><span class="skills-model-count">${escapeHtml(modelsText('models.count', { n: models.length }))}</span></div>`
      : `<div class="skills-model-options" role="group" aria-label="${escapeHtml(modelsText('models.aria.model', { engine: engineDisplayName(choice.engine) }))}">${models.map(item => optionHtml(item, choice.model, false, undefined, engineDisplayName(choice.engine))).join('')}</div>`;
    const effortRow = effortRowHtml(model, choice.effort, false, modelsText('models.effort.label'), 'data-e');
    box.innerHTML = `<div class="skills-model-heading"><span class="se-cap">${escapeHtml(heading)}</span><span class="skills-model-current">${escapeHtml(targetLabel(choice.engine, choice.model, choice.account))}</span></div>`
      + (tabs ? `<div class="skills-engine-tabs" role="tablist" aria-label="${escapeHtml(modelsText('models.choice.engineAria'))}">${tabs}</div>` : '') + `${choices}${models.length > 8 ? localModelWarning(model) : ''}${effortRow}`
      + (problem ? `<p class="lair-model-note lair-restore-warn">${escapeHtml(problem)}</p>` : '');
  };
  const clearUnsupportedEffort = () => {
    if (choice.effort && !entry()?.efforts?.some(item => item.value === choice.effort)) choice.effort = null;
  };
  const pickModel = (model: string) => {
    if (model === choice.model) return;
    unchanged = false;
    choice.model = model;
    clearUnsupportedEffort();
    paint();
  };
  box.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    const tab = target?.closest<HTMLElement>('[data-engine]');
    const option = target?.closest<HTMLElement>('[data-m]');
    const effort = target?.closest<HTMLElement>('[data-e]');
    if (tab) {
      const engine = tab.dataset.engine as EngineId;
      if (engine === choice.engine) return;
      unchanged = false;
      choice.engine = engine;
      // Reset to default on engine change since the account belongs to another engine. The picker reports again via setAccount.
      delete choice.account;
      choice.model = modelsOf(engine)[0]?.id ?? '';
      choice.effort = null;
      paint();
    } else if (option?.dataset.m) pickModel(option.dataset.m);
    else if (effort && effort.dataset.e !== undefined) { choice.effort = effort.dataset.e || null; paint(); }
  });
  box.addEventListener('keydown', event => { tabKeydown(event, box); });
  box.addEventListener('change', event => {
    const select = event.target instanceof HTMLSelectElement ? event.target : null;
    if (select?.hasAttribute('data-e-select')) { choice.effort = select.value || null; paint(); return; }
    if (select?.value) pickModel(select.value);
  });
  paint();
  const setAccount = (account: string | undefined, auto = false) => {
    if (automatic === auto && (choice.account ?? '') === (account ?? '')) return;
    unchanged = false;
    automatic = auto;
    if (account) choice.account = account; else delete choice.account;
    clearUnsupportedEffort();
    paint();
  };
  return { el: box, get: () => ({ ...choice, problem: problemOf(entry()) }), setAccount };
}

// The new chat default model picker in settings adapts the chat defaults controls
// into a picker with current selection, engine tabs and model choices (dropdown above eight).
let defaultView: EngineId | null = null;
/** Viewed settings account tab. Empty means default account and null means that engine's saved new chat default. */
let defaultAccountView: string | null = null;
let defaultSaving = false;
let defaultKey = '';
/** Is the picker below the summary expanded? Initially collapsed. */
let defaultPickerOpen = false;
/** Keep engine and selector for focus restoration across redraws. Wait for the next render while disabled during saving. Discard on engine change. */
let defaultRefocus: { engine: EngineId; selector: string } | null = null;

/** Schedule focus for the currently viewed settings engine only when a selector exists. */
function reserveDefaultRefocus(selector: string | null) {
  const engine = defaultView ?? app.snapshot?.newChatDefault.engine;
  defaultRefocus = engine && selector ? { engine, selector } : null;
}

/** Restore pending focus inside the rendered host. Defer disabled targets until next render and return null on success. */
export function restoreFocusIn(host: HTMLElement, selector: string | null): string | null {
  if (!selector) return null;
  // Skip restoration if the user moved to another control while saving. Focus lost through rendering lands on body.
  const active = document.activeElement;
  if (active && active !== document.body && !host.contains(active)) return null;
  const target = host.querySelector<HTMLButtonElement | HTMLSelectElement>(selector);
  if (!target) return null;
  if (target.disabled) return selector;
  // Make the restored tab the Tab entry by setting the remaining tabs in its list to -1.
  const list = target.matches('[role="tab"]') ? target.closest('[role="tablist"]') : null;
  if (list) { list.querySelectorAll<HTMLElement>('[role="tab"]').forEach(tab => { tab.tabIndex = -1; }); target.tabIndex = 0; }
  target.focus();
  return null;
}

/**
 * Choose the pending selector before replacing host since replacement moves focus to body and loses movement information.
 * Return null for moves outside, the new selector or null if unavailable for moves inside, otherwise retain it.
 */
function refocusBeforeRender(host: HTMLElement, selector: string): string | null {
  const active = document.activeElement;
  if (!active || active === document.body) return selector;
  if (!host.contains(active)) return null;
  if (!(active instanceof HTMLElement) || active.matches(selector)) return selector;
  if (active.matches('.skills-engine-tab[data-local]')) return '.skills-engine-tab[data-local]';
  if (active.matches('input[data-local-id]')) return localRadioSelector(active);
  if (active.matches('.skills-account-tab')) return `.skills-account-tab[data-account="${CSS.escape(active.dataset.account ?? '')}"]`;
  if (active.matches('.skills-engine-tab, .sp-model-engine') && active.dataset.engine !== undefined) {
    return `.${active.classList[0]}[data-engine="${CSS.escape(active.dataset.engine)}"]`;
  }
  return focusSelectorOf(active);
}

/** Find local server radios by engine and account ID. */
function localRadioSelector(radio: HTMLElement): string {
  return `input[data-local-engine="${CSS.escape(radio.dataset.localEngine ?? '')}"][data-local-id="${CSS.escape(radio.dataset.localId ?? '')}"]`;
}

/** Selector to recover this picker control when focused inside host. */
export function focusSelectorOf(element: HTMLElement): string | null {
  if (element instanceof HTMLSelectElement) {
    if (element.matches('select[data-de-select]')) return 'select[data-de-select]';
    if (element.matches('.sp-chat-model-select')) return '.sp-chat-model-select';
    return null;
  }
  for (const name of ['v', 'de']) {
    const value = element.dataset[name];
    if (value !== undefined) return `.se-opt[data-${name}="${CSS.escape(value)}"]`;
  }
  return null;
}

/** Viewed default settings account. null means saved no default and undefined means engine login. */
function defaultAccountShown(engine: EngineId): string | null | undefined {
  return defaultAccountView !== null ? defaultAccountView || undefined : app.snapshot?.newChatDefault.accounts?.[engine];
}

/**
 * Approval row in chat defaults settings: three choices on the right and, under the row name, the one line
 * for the chosen mode on the default engine. View-only guests cannot change it.
 */
function renderDefaultApproval() {
  const host = document.getElementById('new-chat-approval');
  const saved = app.snapshot?.newChatDefault;
  if (!host) return;
  const label = host.closest('#row-new-chat-approval')?.querySelector('.sp-label');
  let desc = label?.querySelector<HTMLElement>('[data-cv-appr-desc]') ?? null;
  if (!saved) { host.replaceChildren(); delete host.dataset.key; desc?.remove(); return; }
  // Leave all unselected initially. Clicking full access opens confirmation through requestApproval.
  const unchosen = Boolean(app.snapshot && approvalUnchosen(app.snapshot));
  const mode = unchosen ? null : saved.approval ?? 'full';
  const disabled = defaultApprovalSaving || app.backendUnavailable || !inputOpen();
  const line = mode === null ? modelsText('models.default.approvalUnset') : approvalLine(saved.engine, mode);
  const key = JSON.stringify([mode, line, app.snapshot?.approvalConsented, disabled, inputBlockReason()]);
  if (host.dataset.key === key) return;
  host.dataset.key = key;
  if (label && !desc) {
    desc = node('span', 'cv-desc');
    desc.dataset.cvApprDesc = '';
    label.append(desc);
  }
  if (desc) { desc.textContent = line; desc.classList.toggle('is-warn', unchosen); }
  const options = APPROVAL_MODES.map(item => `<button type="button" class="se-opt${item === mode ? ' active' : ''}" data-da="${item}"`
    + ` aria-pressed="${item === mode}"${disabled ? ' disabled' : ''}${!inputOpen() ? ` title="${escapeHtml(inputBlockReason())}"` : ''}>${APPROVAL_NAMES[item]}</button>`).join('');
  const block = !inputOpen() ? `<p class="lair-model-note">${escapeHtml(inputBlockReason())}</p>` : '';
  host.innerHTML = `<div class="sp-seg ux-seg lair-approval-options" role="group" aria-label="${escapeHtml(modelsText('models.default.approvalAria'))}">${options}</div>${block}`;
}

let defaultApprovalSaving = false;

/** Count chats whose approval mode changes when full access clears overrides. */
function overriddenChats(): number {
  return stricterApprovalCount(app.snapshot?.sessions ?? []);
}

/** reset counts chats released together by changes without confirmation. Notify after saving. */
async function saveDefaultApproval(mode: ApprovalMode, consent = false, reset = 0) {
  if (defaultApprovalSaving || app.backendUnavailable || !inputOpen()) return;
  const applyAll = mode === 'full';
  if (!consent && (app.snapshot?.newChatDefault.approval ?? 'full') === mode && !(applyAll && overriddenChats())) { settleRowSave('row-new-chat-approval'); return; }
  defaultApprovalSaving = true; renderDefaultApproval();
  await runRowSave('row-new-chat-approval', () => window.lair.request({ kind: 'set-new-chat-approval', approval: mode, ...(consent ? { consent: true } : {}), ...(applyAll ? { applyAll: true } : {}) }), async () => {
    // Redraw immediately after clearing the flag to unlock buttons and again at completion even if refreshing stalls or fails.
    defaultApprovalSaving = false; renderDefaultApproval();
    try { await refreshAllAndWait(); } finally { scheduleRender(); }
    if (reset && !overriddenChats()) toast(modelsText('models.cv.approvalResetDone', { count: reset }), 6000);
  }, () => saveDefaultApproval(mode, consent, reset));
}

/** Prepend a heading like dialogEyebrow in panels.ts. Call immediately after confirmDialog while the dialog exists. */
function dialogEyebrow(title: string, eyebrow: string): void {
  const modal = Array.from(document.querySelectorAll<HTMLElement>('.modal-overlay[data-confirm] .modal')).find(item => item.getAttribute('aria-label') === title);
  if (!modal) return;
  const head = document.createElement('div');
  head.className = 'cv-dialog-eyebrow';
  head.textContent = eyebrow;
  modal.insertBefore(head, modal.firstChild);
}

/** Confirm only full access before consent. Cancel or Esc changes nothing. Restore focus to the redrawn full access button on close. */
async function requestApproval(mode: ApprovalMode) {
  if (defaultApprovalSaving || app.backendUnavailable || !inputOpen()) return;
  const now = app.snapshot?.newChatDefault.approval ?? 'full';
  const needsConsent = mode === 'full' && app.snapshot?.approvalConsented === false;
  const overridden = mode === 'full' ? overriddenChats() : 0;
  // Record the OS user even on repeated clicks of selected full access.
  if (mode === 'full' && !needsConsent) keepPickedConsent();
  if (mode === now && !needsConsent && !overridden) return;
  if (mode !== 'full') { void saveDefaultApproval(mode); return; }
  const refocus = () => document.querySelector<HTMLButtonElement>('#new-chat-approval [data-da="full"]')?.focus();
  if (!needsConsent) {
    await saveDefaultApproval('full', false, overridden);
    refocus();
    return;
  }
  const title = modelsText('models.cv.approvalDialogTitle');
  const content = document.createElement('div');
  const swap = document.createElement('div');
  swap.className = 'cv-dialog-swap';
  const span = (label: string, name: string) => {
    const item = document.createElement('span');
    const bold = document.createElement('b');
    bold.textContent = name;
    item.append(`${label} `, bold);
    return item;
  };
  const arrow = document.createElement('span');
  arrow.setAttribute('aria-hidden', 'true');
  arrow.innerHTML = icon('arrow-right', 14);
  swap.append(span(modelsText('models.cv.approvalNow'), APPROVAL_NAMES[now]), arrow, span(modelsText('models.cv.approvalAfter'), APPROVAL_NAMES.full));
  const when = document.createElement('p');
  when.textContent = modelsText('models.cv.approvalWhen');
  const sub = document.createElement('p');
  const subBold = document.createElement('b');
  subBold.textContent = modelsText('models.cv.approvalPerEngine');
  sub.append(subBold);
  const list = document.createElement('ul');
  list.className = 'cv-dialog-list';
  for (const id of visibleEngineIds(app.snapshot?.engines, app.snapshot?.newChatDefault.engine, app.snapshot?.engineEnabled)) {
    const item = document.createElement('li');
    const name = document.createElement('b');
    name.textContent = engineDisplayName(id);
    item.append(name, ` ${approvalLine(id, 'full')}`);
    list.append(item);
  }
  const warn = document.createElement('div');
  warn.className = 'cv-dialog-warn';
  warn.textContent = modelsText('models.cv.approvalWarn');
  const reset = document.createElement('p');
  reset.textContent = modelsText('models.cv.approvalReset', { count: overridden });
  content.append(...(mode === now ? [] : [swap]), when, ...(overridden ? [reset] : []), sub, list, warn);
  const pending = confirmDialog({ title, body: '', defaultCancel: true, content, confirmLabel: modelsText('models.cv.approvalConfirm') });
  dialogEyebrow(title, modelsText('models.cv.approvalDialogEyebrow'));
  const confirmed = await pending;
  if (confirmed) await saveDefaultApproval('full', true);
  refocus();
}

/** New folder location under workspace and rules settings. View-only guests cannot change it. */
export function renderFolderRoot() {
  const host = document.getElementById('folder-root');
  const root = app.snapshot?.folderRoot;
  if (!host) return;
  if (!root) { host.replaceChildren(); delete host.dataset.key; return; }
  const disabled = folderRootSaving || app.backendUnavailable || !inputOpen();
  const key = JSON.stringify([root.path, root.custom, disabled, inputBlockReason()]);
  if (host.dataset.key === key) return;
  host.dataset.key = key;
  const block = !inputOpen() ? `<p class="lair-model-note">${escapeHtml(inputBlockReason())}</p>` : '';
  host.innerHTML = `<div class="lair-folder-row"><span class="lair-folder-path" title="${escapeHtml(root.path)}">${escapeHtml(root.path)}</span>`
    + `<button type="button" class="btn btn-ghost" data-folder-root${disabled ? ' disabled' : ''}${!inputOpen() ? ` title="${escapeHtml(inputBlockReason())}"` : ''}>${escapeHtml(modelsText('models.folderRoot.change'))}</button></div>${block}`;
}

let folderRootSaving = false;

async function changeFolderRoot() {
  if (folderRootSaving || app.backendUnavailable || !inputOpen()) return;
  folderRootSaving = true; renderFolderRoot();
  let path: string | null | undefined;
  try { path = await chooseFolder('folder-root', modelsText('models.folderRoot.pickTitle'), modelsText('models.folderRoot.pickHint')); }
  catch (reason) { toast(modelsText('models.error.folderRoot', { reason: messageOf(reason) }), 5000); }
  // On picker cancellation or opening failure restore state without inline feedback.
  if (!path) { await afterFolderRoot(); return; }
  await sendFolderRoot(path);
}

async function afterFolderRoot() { folderRootSaving = false; renderFolderRoot(); try { await refreshAllAndWait(); } finally { scheduleRender(); } }

/** Send the selected path with the save lock already held. */
function sendFolderRoot(chosen: string): Promise<boolean> {
  return runRowSave('row-folder-root', () => window.lair.request({ kind: 'set-folder-root', path: chosen }), afterFolderRoot, () => saveFolderRoot(chosen));
}

/** Retry saving the chosen path without reopening the folder picker. */
async function saveFolderRoot(chosen: string) {
  if (folderRootSaving || app.backendUnavailable || !inputOpen()) return;
  folderRootSaving = true; renderFolderRoot();
  await sendFolderRoot(chosen);
}

export function scheduleTierPicker(tier: ModelTier, change: (tier: ModelTier) => void): HTMLElement {
  const title = workText('workPanels.schedule.modelSize');
  const options = SCHEDULE_MODEL_TIERS.map(value => ({ value, label: workText(`workPanels.schedule.tier.${value}`) }));
  const group = panelSeg({ label: title, value: tier, options, onChange: value => change(value as ModelTier) });
  const box = node('div', 'cron-preview-meta-row');
  box.append(node('span', 'cron-preview-label', title), group.el);
  const wrap = node('div');
  wrap.append(box, node('div', 'cron-preview-hint', workText('workPanels.schedule.modelSizeHint')));
  return wrap;
}

let scheduleDefaultSaving: ScheduleDefault | null | undefined;
let scheduleDefaultKey = '';

async function saveScheduleDefault(value: ScheduleDefault | null) {
  if (scheduleDefaultSaving !== undefined || app.backendUnavailable || !inputOpen()) return;
  const saved = app.snapshot?.newChatDefault;
  if (!saved) return;
  const { engine, model } = saved;
  scheduleDefaultSaving = value;
  const host = document.getElementById('new-chat-default');
  if (host) renderScheduleDefault(host);
  await runRowSave('row-schedule-default', () => window.lair.request({ kind: 'set-new-chat-default', engine, model, scheduleDefault: value }), async () => {
    scheduleDefaultSaving = undefined;
    await refreshAllAndWait();
    scheduleRender();
  }, () => saveScheduleDefault(value));
}

function renderScheduleDefault(host: HTMLElement) {
  let row = document.getElementById('row-schedule-default');
  if (!row) {
    row = node('div', 'sp-row');
    row.id = 'row-schedule-default';
    host.closest('.sp-row')?.after(row);
    scheduleDefaultKey = '';
  }
  const snapshot = app.snapshot;
  if (!snapshot) { row.replaceChildren(); scheduleDefaultKey = ''; return; }
  const saving = scheduleDefaultSaving !== undefined;
  const current = saving ? scheduleDefaultSaving : snapshot.scheduleDefault;
  const engines = visibleEngineIds(snapshot.engines, current?.engine, snapshot.engineEnabled);
  const disabled = saving || app.backendUnavailable || !inputOpen();
  const label = settingsText('settings.scheduleDefault.engine');
  const warning = recoveryText('recovery.settings.order.warn');
  const key = JSON.stringify([current, engines, disabled, label, warning]);
  if (key === scheduleDefaultKey) return;
  scheduleDefaultKey = key;
  const select = node('select', 'sp-chat-model-select');
  select.setAttribute('aria-label', label);
  for (const [value, text] of [['any', workText('workPanels.schedule.engineAny')], ['', settingsText('settings.scheduleDefault.followChat')],
    ...engines.map(engine => [engine, engineDisplayName(engine)])]) {
    const option = node('option', '', text);
    option.value = value;
    select.append(option);
  }
  select.value = current?.any ? 'any' : current?.engine ?? '';
  select.disabled = disabled;
  select.addEventListener('change', () => {
    const value = select.value;
    void saveScheduleDefault(value === 'any' ? { any: 'mid' } : value ? { engine: value as EngineId } : null);
  });
  const title = node('div', 'sp-label');
  title.append(node('span', 'cv-name', label));
  const side = node('div', 'cv-side');
  side.append(select);
  row.replaceChildren(title, side);
  if (current?.any) {
    const sizes = scheduleTierPicker(current.any, any => { if (current.any !== any) void saveScheduleDefault({ any }); });
    sizes.querySelectorAll('button').forEach(button => { button.disabled = disabled; });
    const below = node('div', 'cv-below');
    below.append(node('p', 'sp-note', warning), sizes);
    row.append(below);
  }
}

export function renderDefaultPicker() {
  renderDefaultApproval();
  renderFolderRoot();
  const host = document.getElementById('new-chat-default');
  const saved = app.snapshot?.newChatDefault;
  if (!host) return;
  renderScheduleDefault(host);
  if (!saved) { host.replaceChildren(); defaultKey = ''; return; }
  const shown = defaultView ?? saved.engine;
  const shownRaw = defaultAccountShown(shown);
  const shownAccount = shownRaw ?? undefined;
  const shownNone = shownRaw === null;
  const current = saved.models[shown];
  const models = withStored(modelsFor(shown, shownAccount), current, shown);
  const problem = engineProblem(shown, shownAccount);
  const disabled = defaultSaving || app.backendUnavailable || !inputOpen();
  // Base the persistent summary on the saved default engine regardless of preview. Report status only without recovery, switching or saving.
  const se = saved.engine;
  const savedRaw = saved.accounts?.[se];
  // Detect missing saved account IDs even with no additional accounts. accountsShown controls only normal account name visibility.
  const kind: 'ok' | 'none' | 'removed' | 'missing' = savedRaw === null ? 'none'
    : savedRaw === undefined && loginRemoved(se) ? 'removed'
    : typeof savedRaw === 'string' && !accountOf(se, savedRaw) ? 'missing' : 'ok';
  const savedProblem = kind === 'ok' ? engineProblem(se, savedRaw ?? undefined) : '';
  const savedSpeedItems = speedsOf(se, savedRaw ?? undefined, saved.model);
  const savedLabel = modelLabel(se, saved.model, savedRaw ?? undefined);
  const savedEntry = engineListedModel(se, modelsFor(se, savedRaw ?? undefined), saved.model);
  const key = JSON.stringify([visibleEngineIds(app.snapshot?.engines, shown, app.snapshot?.engineEnabled), ENGINE_IDS.map(id => app.snapshot?.engines?.[id]?.state), saved, shown, shownAccount, shownNone, app.snapshot?.engineLogins?.[shown] ?? null, accountsOf(shown), models, problem, disabled, inputBlockReason(),
    speedsOf(shown, shownAccount, current), savedSpeedItems, defaultPickerOpen, kind, savedProblem, savedLabel, savedEntry ?? null, loginName(se), loginRemoved(se), accountsOf(se).map(item => item.name)]);
  const effortEntry = models.find(item => item.id === current);
  if (key === defaultKey) return;
  defaultKey = key;
  // Before replacement discard pending focus on engine change or movement outside and prefer new focus inside this picker.
  if (defaultRefocus) {
    const kept = defaultRefocus.engine === shown ? refocusBeforeRender(host, defaultRefocus.selector) : null;
    defaultRefocus = kept ? { engine: shown, selector: kept } : null;
  }
  const tabs = visibleEngineIds(app.snapshot?.engines, shown, app.snapshot?.engineEnabled).map(id => {
    const active = id === shown;
    const info = infoOf(id);
    const state = info && info.state !== 'ready' ? ` · ${engineStateLabel(info)}` : '';
    return `<button type="button" class="sp-model-engine${active ? ' active' : ''}" data-engine="${id}" role="tab" aria-selected="${active}" tabindex="${active ? 0 : -1}"`
      + ` title="${escapeHtml(`${engineDisplayName(id)}${state}`)}">${engineLabelHtml(id, engineDisplayName(id))}</button>`;
  }).join('');
  const isDefault = (id: string) => shown === saved.engine && id === current && shownRaw === saved.accounts?.[shown];
  const asSelect = models.length > 3;
  const choices = asSelect
    ? `<div class="sp-model-select-wrap"><select class="sp-chat-model-select" aria-label="${escapeHtml(modelsText('models.default.modelAria', { engine: engineDisplayName(shown) }))}"${disabled ? ' disabled' : ''}>`
      + `<option value=""${models.some(item => isDefault(item.id)) ? '' : ' selected'} disabled>${escapeHtml(modelsText('models.choose'))}</option>`
      + models.map(item => `<option value="${escapeHtml(item.id)}"${isDefault(item.id) ? ' selected' : ''}>${escapeHtml(localModelLabel(item))}</option>`).join('')
      + `</select><span class="sp-model-count">${escapeHtml(modelsText('models.count', { n: models.length }))}</span></div>`
    : `<div class="sp-seg sp-model-options ux-seg" role="group" aria-label="${escapeHtml(modelsText('models.default.modelAria', { engine: engineDisplayName(shown) }))}">`
      + models.map(item => `<button type="button" class="se-opt${isDefault(item.id) ? ' active' : ''}" data-v="${escapeHtml(item.id)}"`
        + ` title="${escapeHtml(itemNote(item) ?? item.id)}" aria-pressed="${isDefault(item.id)}"${disabled ? ' disabled' : ''}>${escapeHtml(itemLabel(item))}${localBadgeHtml(item)}</button>`).join('')
      + '</div>' + models.map(localModelWarning).join('');
  const note = (problem ? `<p class="lair-model-note">${escapeHtml(modelsText('models.default.note', { problem }))}</p>` : '')
    + (shownNone ? `<p class="lair-model-note">${escapeHtml(modelsText('models.account.noneNote', { engine: engineDisplayName(shown) }))}</p>` : '');
  const savedEffort = saved.efforts?.[se];
  // Show engine default like the first effortRowHtml chip when no effort is saved. Omit effort when unreported.
  const baseEffort = savedEntry?.defaultEffort ? modelsText('models.effort.baseWith', { value: savedEntry.defaultEffort }) : modelsText('models.effort.base');
  const title = savedEffort || savedEntry?.efforts?.length
    ? modelsText('models.cv.summaryTitle', { engine: engineDisplayName(se), model: savedLabel, effort: savedEffort ?? baseEffort })
    : modelsText('models.cv.summaryTitleNoEffort', { engine: engineDisplayName(se), model: savedLabel });
  // Append saved speed to the summary title. Standard speed has no saved value and is omitted.
  const savedSpeed = saved.speeds?.[se];
  const speedName = savedSpeed ? savedSpeedItems.find(item => item.id === savedSpeed)?.label ?? '' : '';
  const summaryTitle = speedName ? `${title} · ${speedName}` : title;
  // The row shows engine and model only. Effort and speed stay in the tooltip and in the picker.
  const shortTitle = modelsText('models.cv.summaryTitleNoEffort', { engine: engineDisplayName(se), model: savedLabel });
  let accountHtml = '';
  let problemHtml = '';
  if (kind === 'ok') {
    // The unnamed engine login is the plain default, so only a chosen or named account gets a line.
    if (accountsShown(se) && (savedRaw || loginName(se))) accountHtml = `<div class="cv-model-account">${escapeHtml(modelsText('models.cv.accountLine', { name: accountLabel(se, savedRaw ?? undefined) }))}</div>`;
  } else {
    const chip = kind === 'none' ? modelsText('models.account.none') : kind === 'removed' ? modelsText('models.account.loginRemoved') : modelsText('models.cv.accountMissingChip');
    const noteText = kind === 'none' ? modelsText('models.account.noneNote', { engine: engineDisplayName(se) })
      : kind === 'removed' ? modelsText('models.account.loginRemovedTitle', { name: loginName(se) || modelsText('models.account.default') })
      : modelsText('models.problem.accountMissing', { engine: engineDisplayName(se) });
    problemHtml = `<div class="cv-below cv-model-account"><span class="cv-chip is-warn">${escapeHtml(chip)}</span> ${escapeHtml(noteText)}`
      + `<div class="cv-model-actions"><button type="button" class="btn btn-sm btn-ghost" data-cv-pick-account>${escapeHtml(modelsText('models.cv.pickAccount'))}</button>`
      + `<button type="button" class="btn btn-sm sv2-link" data-cv-engines>${escapeHtml(modelsText('models.cv.fixInEngines'))}</button></div></div>`;
  }
  const summary = `<div class="cv-side cv-model-summary"><span class="cv-logo" style="color: ${engineMarkColor(se)}" aria-hidden="true">${engineBrand(se, 16)}</span>`
    + `<div class="cv-model-text" title="${escapeHtml(summaryTitle)}"><div class="cv-model-title">${escapeHtml(shortTitle)}</div>${accountHtml}</div>`
    + `<button type="button" class="btn btn-ghost" data-cv-toggle aria-expanded="${defaultPickerOpen}" aria-controls="new-chat-default-picker">${escapeHtml(modelsText('models.cv.change'))}</button></div>`
    + problemHtml
    + (savedProblem ? `<p class="cv-below cv-warn-line">${escapeHtml(modelsText('models.cv.notReady', { reason: savedProblem }))}</p>` : '');
  host.innerHTML = summary + `<div class="cv-below cv-picker" id="new-chat-default-picker"${defaultPickerOpen ? '' : ' hidden'}><div class="sp-model-picker">`
    + `<div class="sp-model-engines" role="tablist" aria-label="${escapeHtml(modelsText('models.default.engineAria'))}">${tabs}</div>${accountTabsHtml(shown, shownAccount, modelsText('models.default.accountAria'), shownNone)}${choices}${asSelect ? localModelWarning(effortEntry) : ''}${effortRowHtml(effortEntry, saved.efforts?.[shown] ?? null, disabled, modelsText('models.effort.defaultLabel'), 'data-de')}${speedRowHtml(speedsOf(shown, shownAccount, current), saved.speeds?.[shown] ?? null, disabled, 'data-ds')}${note}</div></div>`;
  // Disable saving controls (model, effort and account) for view-only access and explain in title. Keep preview engine tabs enabled.
  if (!inputOpen()) {
    const why = inputBlockReason();
    host.querySelectorAll<HTMLButtonElement | HTMLSelectElement>('select, .se-opt, .skills-account-tab').forEach(control => { control.disabled = true; control.title = why; });
  }
  // As in the composer retain selectors after restoring during saves so completion renders can restore again.
  const waiting = restoreFocusIn(host, defaultRefocus?.selector ?? null);
  if (defaultRefocus && !defaultSaving) defaultRefocus = waiting ? { engine: defaultRefocus.engine, selector: waiting } : null;
}

/**
 * Omit account to save the viewed account or pass null to save engine login as the new chat default.
 * For viewed no default (null), omit account to preserve it since set-new-chat-default interprets null as engine login.
 */
async function saveDefault(model: string, account?: string | null, effort?: string | null, speed?: string | null) {
  const engine = defaultView ?? app.snapshot?.newChatDefault.engine;
  if (!engine || defaultSaving || app.backendUnavailable || !inputOpen()) return;
  const shown = defaultAccountShown(engine);
  const accountPart: { account?: string | null } = account !== undefined ? { account } : shown === null ? {} : { account: shown ?? null };
  await saveDefaultValues(engine, model, accountPart, effort, speed);
}

/**
 * Save the exact engine, model, account, effort and speed from saveDefault. Since afterDefaultSave restores the preview engine after failure,
 * retry by passing the original values explicitly here.
 */
async function saveDefaultValues(engine: EngineId, model: string, accountPart: { account?: string | null }, effort?: string | null, speed?: string | null) {
  if (defaultSaving || app.backendUnavailable || !inputOpen()) return;
  defaultSaving = true; renderDefaultPicker();
  await runRowSave('row-new-chat-model', () => window.lair.request({ kind: 'set-new-chat-default', engine, model, ...accountPart, ...(effort !== undefined ? { effort } : {}), ...(speed !== undefined ? { speed } : {}) }), afterDefaultSave,
    () => saveDefaultValues(engine, model, accountPart, effort, speed));
}

async function afterDefaultSave() {
  defaultSaving = false; defaultView = null; defaultAccountView = null; await refreshAllAndWait(); scheduleRender();
}

/** For the saved default engine update account alone. For other engines save it with the model selection. */
function chooseDefaultAccount(account: string | undefined) {
  const saved = app.snapshot?.newChatDefault;
  if (!saved || defaultSaving) return;
  const shown = defaultView ?? saved.engine;
  if (shown !== saved.engine) { defaultAccountView = account ?? ''; renderDefaultPicker(); return; }
  defaultAccountView = null;
  if (account === saved.accounts?.[shown]) { defaultRefocus = null; renderDefaultPicker(); return; }
  // Use account-only saves when supported to preserve engine, model and effort. Older hosts save with the model as before.
  if (hostSupports(GUEST_FEATURE_ACCOUNTS_V2)) { void saveDefaultAccount(shown, account ?? 'default'); return; }
  void saveDefault(saved.models[shown], account ?? null);
}

async function saveDefaultAccount(engine: EngineId, account: string) {
  if (defaultSaving || app.backendUnavailable || !inputOpen()) return;
  defaultSaving = true; renderDefaultPicker();
  await runRowSave('row-new-chat-model', () => window.lair.request({ kind: 'set-default-account', engine, account }), afterDefaultSave, () => saveDefaultAccount(engine, account));
}

export function wireDefaultPicker() {
  document.getElementById('folder-root')?.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-folder-root]');
    if (button && !button.disabled) void changeFolderRoot();
  });
  document.getElementById('new-chat-approval')?.addEventListener('click', event => {
    const option = (event.target as HTMLElement).closest<HTMLButtonElement>('.se-opt');
    if (option && !option.disabled && option.dataset.da) void requestApproval(option.dataset.da as ApprovalMode);
  });
  const host = document.getElementById('new-chat-default');
  if (!host) return;
  host.addEventListener('click', event => {
    const target = event.target as HTMLElement;
    const toggle = target.closest<HTMLButtonElement>('[data-cv-toggle]');
    if (toggle) {
      defaultPickerOpen = !defaultPickerOpen;
      // Reset preview engine and account tabs to saved defaults on collapse.
      if (!defaultPickerOpen) { defaultView = null; defaultAccountView = null; }
      renderDefaultPicker();
      const next = defaultPickerOpen ? host.querySelector<HTMLElement>('.sp-model-engine.active') : host.querySelector<HTMLElement>('[data-cv-toggle]');
      next?.focus();
      return;
    }
    if (target.closest('[data-cv-pick-account]')) {
      defaultPickerOpen = true; defaultView = null; defaultAccountView = null;
      renderDefaultPicker();
      // If no account tab is enabled because only a removed engine login exists, focus the viewed engine tab to avoid losing focus to the page.
      (host.querySelector<HTMLElement>('.skills-account-tab[tabindex="0"]:not(:disabled)') ?? host.querySelector<HTMLElement>('.skills-account-tab:not(:disabled)')
        ?? host.querySelector<HTMLElement>('.sp-model-engine.active'))?.focus();
      return;
    }
    if (target.closest('[data-cv-engines]')) { revealSetting({ page: 'engines' }); return; }
    const tab = (event.target as HTMLElement).closest<HTMLButtonElement>('.sp-model-engine');
    if (tab) { defaultView = tab.dataset.engine as EngineId; defaultAccountView = null; renderDefaultPicker(); return; }
    const accountTab = (event.target as HTMLElement).closest<HTMLButtonElement>('.skills-account-tab');
    if (accountTab) {
      if (!accountTab.disabled) {
        reserveDefaultRefocus(`.skills-account-tab[data-account="${CSS.escape(accountTab.dataset.account ?? '')}"]`);
        chooseDefaultAccount(accountTab.dataset.account || undefined);
      }
      return;
    }
    const option = (event.target as HTMLElement).closest<HTMLButtonElement>('.se-opt');
    if (option && !option.disabled) reserveDefaultRefocus(focusSelectorOf(option));
    if (option && !option.disabled && option.dataset.de !== undefined) {
      const engine = defaultView ?? app.snapshot?.newChatDefault.engine;
      const model = engine ? app.snapshot?.newChatDefault.models[engine] : undefined;
      if (model) void saveDefault(model, undefined, option.dataset.de || null);
      return;
    }
    if (option && !option.disabled && option.dataset.ds !== undefined) {
      const engine = defaultView ?? app.snapshot?.newChatDefault.engine;
      const model = engine ? app.snapshot?.newChatDefault.models[engine] : undefined;
      if (model) void saveDefault(model, undefined, undefined, option.dataset.ds || null);
      return;
    }
    if (option && !option.disabled && option.dataset.v) void saveDefault(option.dataset.v);
  });
  host.addEventListener('keydown', event => { tabKeydown(event, host); });
  host.addEventListener('change', event => {
    const changed = (event.target as HTMLElement).closest<HTMLSelectElement>('select');
    if (changed) reserveDefaultRefocus(focusSelectorOf(changed));
    const effortSelect = (event.target as HTMLElement).closest<HTMLSelectElement>('select[data-de-select]');
    if (effortSelect) {
      const engine = defaultView ?? app.snapshot?.newChatDefault.engine;
      const model = engine ? app.snapshot?.newChatDefault.models[engine] : undefined;
      if (model) void saveDefault(model, undefined, effortSelect.value || null);
      return;
    }
    const speedSelect = (event.target as HTMLElement).closest<HTMLSelectElement>('select[data-ds-select]');
    if (speedSelect) {
      const engine = defaultView ?? app.snapshot?.newChatDefault.engine;
      const model = engine ? app.snapshot?.newChatDefault.models[engine] : undefined;
      if (model) void saveDefault(model, undefined, undefined, speedSelect.value || null);
      return;
    }
    const select = (event.target as HTMLElement).closest<HTMLSelectElement>('.sp-chat-model-select');
    if (select?.value) void saveDefault(select.value);
  });
}
