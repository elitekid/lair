// Phone approval adapter called by the phone.ts dispatch table.
// Forward session.setApproval, commandAllows.list and remove, approval response fields (raiseToFull, scope, handoff) and handback request IDs to the PC.
// The PC enforces full access eligibility, fixed modes, allowlist limits and scope. Propagate its errors for wire key conversion.
// Also project stored PC activity, input (continuation, cancellation, multi-session sends, budgets) and session settings (speed, MCP) and forward requests.
// Avoid circular imports from phone.ts and phone-shapes.ts. ChatMoreHost supplies only the required operations.
import type { ChatRefRecord, NativeAgent, Session } from '../shared/contracts';
import type { ApprovalMode } from '../shared/core-types';
import type { BudgetSize, RequestBudget } from '../shared/request-budget';
import type { LastCanceled } from '../shared/send-cancel-types';
import type { CommandAllowList } from '../shared/requests/command-allows';
import type { McpServerSummary } from '../shared/mcp-types';
import { sessionMcpLocked, sessionMcpServersOf } from '../logic/session-mcp-servers';
import { budgetDisplayParts } from '../logic/budget-display';
import type { MultiSendResult } from '../shared/requests/multi-send';

type Json = Record<string, unknown>;

/** Include optional contract fields only when present. */
function put(target: Json, key: string, value: unknown): void {
  if (value !== undefined && value !== null) target[key] = value;
}

// The contract defines scopes, risk types, actions, elicitation and wait lists. PC types derive from generated src/shared/schedule-lists.ts, so no assignment check is needed.

/** Special approval features the phone advertises in hello and the feature header. Both require phone support. */
export interface PhoneMore {
  /** elicitation-answer supports responses to MCP approval forms. */
  elicitation: boolean;
  /** browser-approvals supports external URLs, risky actions, browser takeover and handback cards. */
  browser: boolean;
  /** common-memory-expiry recognizes expired memories and candidates. Otherwise phone.ts filters them from both lists. */
  memoryExpiry?: boolean;
}
export const NO_MORE: PhoneMore = { elicitation: false, browser: false };

/** PC request interface. change modifies state and rejects view-only devices. view handles reads. */
export interface ChatMoreHost {
  change(kind: string, fields: Json): Promise<unknown>;
  view(kind: string, fields: Json): Promise<unknown>;
  /** Current stored session or a not-found error from the host. Only the Pick fields below are read. */
  session(sessionId: string): Promise<Pick<Session, 'engine' | 'projectId' | 'mcpOff' | 'temporary' | 'settingsAssistant' | 'turns'>>;
  /** Mask paths and URLs in outgoing free text, matching scrub without importing phone-shapes. */
  scrub(text: string): string;
}

/** Set or clear (null) session approval mode. The PC rejects fixed modes, missing initial full access consent and missing sessions. */
export async function setSessionApproval(args: { sessionId: string; approval: ApprovalMode | null }, host: ChatMoreHost): Promise<undefined> {
  await host.change('set-session-approval', { sessionId: args.sessionId, approval: args.approval });
  return undefined;
}

/** Flatten one page of persistent command permissions from the PC. Continue via offset and nextOffset. */
export async function listCommandAllows(args: { sessionId: string; offset?: number }, host: ChatMoreHost): Promise<Json> {
  const list = await host.view('command-allows-list', { sessionId: args.sessionId, ...(args.offset !== undefined ? { offset: args.offset } : {}) }) as CommandAllowList;
  const out: Json = {
    items: list.items.map(item => {
      const line: Json = { id: item.id, engine: item.engine, tool: item.tool, command: item.command, cwd: item.cwd, at: item.at };
      if (item.from) line.from = item.from;
      return line;
    }),
    total: list.total,
  };
  if (list.nextOffset !== undefined) out.nextOffset = list.nextOffset;
  return out;
}

/** Remove a persistent permission. The PC rejects missing entries. */
export async function removeCommandAllow(args: { sessionId: string; allowId: string }, host: ChatMoreHost): Promise<undefined> {
  await host.change('command-allow-remove', { sessionId: args.sessionId, allowId: args.allowId });
  return undefined;
}

/**
 * Extra fields approval.respond forwards to respond-approval. The PC rejects raiseToFull without initial full access consent.
 * Forward scope and handoff only with browser-approvals. Without elicitation-answer, set noElicitation so the PC blocks tool prompts.
 */
export function respondFields(args: { raiseToFull?: true; scope?: string; handoff?: 'agent' }, more: PhoneMore): Json {
  return {
    ...(args.raiseToFull === true ? { raiseToFull: true } : {}),
    ...(more.browser && args.scope ? { scope: args.scope } : {}),
    ...(more.browser && args.handoff ? { handoff: args.handoff } : {}),
    ...(more.elicitation ? {} : { noElicitation: true }),
  };
}

/**
 * For turn.send, use the handback card waitId when supplied by a phone advertising browser-approvals.
 * Sharing the PC browser-wait-card ID deduplicates submissions. Otherwise use the phone request ID.
 */
export function sendRequestId(waitId: string | undefined, more: PhoneMore, requestId: string): string {
  return more.browser && waitId ? waitId : requestId;
}

// ---------------------------------------------------------------------------
// Project stored PC values and forward actions. The PC enforces rules and limits.
// ---------------------------------------------------------------------------

/** Codex subagents (Turn.nativeAgents, activity-more). Send only hasResult. Read the full result via record.delegation with native:<turnId>:<agentId>. */
export function nativeAgentsOf(agents: NativeAgent[]): Json[] {
  return agents.map(agent => {
    const out: Json = { id: agent.id, state: agent.state, startedAt: agent.startedAt };
    for (const key of ['parentThreadId', 'callId', 'path', 'task', 'requestedModel', 'requestedEffort', 'model', 'configuredModel', 'configuredEffort', 'error', 'completedAt'] as const) put(out, key, agent[key]);
    // Preserve hasResult in view summaries and infer it from result in full records. Omit the result text.
    const hasResult = agent.hasResult ?? (agent.result ? true : undefined);
    if (hasResult !== undefined) out.hasResult = hasResult;
    if (agent.resultTruncated) out.resultTruncated = true;
    return out;
  });
}

/**
 * App auto-approval (Turn.autoApprovals). Copy only id, kind, command, cwd, timestamp and summary from the original phone-shapes approvalBaseOf projection.
 * Include rowless only when true as determined by src/logic/approval-rows.ts (auto-approval-rowless).
 */
export function autoApprovalOf(base: Json, rowless = false): Json {
  const out: Json = { id: base.id, kind: base.kind, cwd: base.cwd, at: base.createdAt, summary: base.summary };
  put(out, 'command', base.command);
  if (rowless) out.rowless = true;
  return out;
}

/** Other sessions referenced by the request (Turn.chatRefs), copied as stored on the PC. */
export function chatRefsOf(refs: ChatRefRecord[]): Json[] {
  return refs.map(ref => {
    const out: Json = { id: ref.id, title: ref.title, readAt: ref.readAt };
    put(out, 'excerpt', ref.excerpt);
    put(out, 'chars', ref.chars);
    if (ref.trimmed) out.trimmed = true;
    put(out, 'missing', ref.missing);
    return out;
  });
}


/** Last canceled message (SessionView.lastCanceled, send-cancel). Omit checkpoint data. */
export function lastCanceledOf(item: LastCanceled): Json {
  const out: Json = { id: item.id, at: item.at, title: item.title, files: item.files };
  if (item.freshThread) out.freshThread = true;
  if (item.steer) out.steer = true;
  return out;
}

/**
 * Request budget (SessionView.budget, budget). Omit closed budgets as the PC budget row does.
 * parts follows PC bar order (src/logic/budget-display.ts, budget-parts). Use long format when paused and compute running minutes at projection time (now).
 */
export function budgetViewOf(budget: RequestBudget, now: number): Json | undefined {
  if (budget.state === 'closed') return undefined;
  const { limits, used } = budget;
  const out: Json = { id: budget.id, openedAt: budget.openedAt, state: budget.state,
    limits: { timeMinutes: limits.timeMinutes, delegations: limits.delegations, commands: limits.commands, reviews: limits.reviews, checks: limits.checks },
    used: { activeMs: used.activeMs, delegations: used.delegations, commands: used.commands, reviews: used.reviews, checks: used.checks, tools: used.tools, failures: used.failures, retries: used.retries } };
  if (budget.unlimited) out.unlimited = true;
  put(out, 'activeSince', budget.activeSince);
  if (budget.halt) out.halt = { reason: budget.halt.reason, at: budget.halt.at };
  if (budget.autoContinue) out.autoContinue = { count: budget.autoContinue.count, ...(budget.autoContinue.stopped ? { stopped: true } : {}) };
  out.parts = budgetDisplayParts(budget, budget.state === 'halted', now).parts.map(part => ({ kind: part.kind, used: part.used, ...(part.limit !== undefined ? { limit: part.limit } : {}) }));
  return out;
}


/** Cancel a sent message or just the steer identified by steerId. The PC reports via session state (lastCanceled and turns). */
export async function cancelSentSend(args: { sessionId: string; turnId: string; steerId?: string }, host: ChatMoreHost): Promise<undefined> {
  await host.change('send-cancel', { sessionId: args.sessionId, turnId: args.turnId, ...(args.steerId !== undefined ? { steerId: args.steerId } : {}) });
  return undefined;
}

/**
 * Send the same text to multiple sessions. Propagate PC validation errors for target count, duplicates and text length.
 * Omit stageId, terminal and paths on phones. Preserve each PC result's code and i18n and mask paths in message.
 */
export async function multiSendTargets(args: { text: string; targets: Array<{ sessionId: string; requestId: string; budgetSize?: BudgetSize }> }, host: ChatMoreHost): Promise<Json> {
  const result = await host.change('multi-send', { text: args.text,
    targets: args.targets.map(target => ({ sessionId: target.sessionId, requestId: target.requestId, ...(target.budgetSize !== undefined ? { budgetSize: target.budgetSize } : {}) })) }) as MultiSendResult;
  return { results: result.results.map((item): Json => {
    if (item.ok) return { sessionId: item.sessionId, ok: true };
    const line: Json = { sessionId: item.sessionId, ok: false, message: host.scrub(item.message) };
    put(line, 'code', item.code);
    if (item.i18n) line.i18n = { key: item.i18n.key, ...(item.i18n.args ? { args: Object.fromEntries(Object.entries(item.i18n.args).map(([name, value]) => [name, typeof value === 'string' ? host.scrub(value) : value])) } : {}) };
    return line;
  }) };
}

/** Set the send budget or extend or end a paused budget. The PC validates size and paused state. */
export async function decideBudget(args: { sessionId: string; budgetId: string; choice: 'extend' | 'end'; size?: BudgetSize }, host: ChatMoreHost): Promise<undefined> {
  await host.change('budget-decide', { sessionId: args.sessionId, budgetId: args.budgetId, choice: args.choice, ...(args.size !== undefined ? { size: args.size } : {}) });
  return undefined;
}

/** Speed tier for the next request, or null for engine default. The PC checks tiers advertised by the model. */
export async function setSessionSpeed(args: { sessionId: string; speed: string | null }, host: ChatMoreHost): Promise<undefined> {
  await host.change('set-session-speed', { sessionId: args.sessionId, speed: args.speed });
  return undefined;
}

/** Toggle an app MCP server for this session. The PC rejects temporary or running sessions and enforces the limit of 64. */
export async function setSessionMcp(args: { sessionId: string; serverId: string; off: boolean }, host: ChatMoreHost): Promise<undefined> {
  await host.change('set-session-mcp', { sessionId: args.sessionId, serverId: args.serverId, off: args.off });
  return undefined;
}

/**
 * Selectable app MCP servers including disabled ones. Use the PC model picker's src/logic/session-mcp-servers.ts with server summaries and session values.
 * Read mcp.servers from snapshot via view even on view-only devices. Keep the list for every session and mark it locked during requests as on the PC.
 * Include loginRequired only for unauthenticated servers with auth configured, matching the PC. Skip mcp-mentionable.
 */
export async function listSessionMcp(args: { sessionId: string }, host: ChatMoreHost): Promise<Json> {
  const session = await host.session(args.sessionId);
  const snapshot = await host.view('snapshot', {}) as { mcp?: { servers?: McpServerSummary[] } };
  const off = new Set(session.mcpOff ?? []);
  const servers = sessionMcpServersOf(snapshot.mcp?.servers ?? [], session).map(server => {
    const line: Json = { id: server.id, label: server.label, off: off.has(server.id) };
    if (server.auth && server.auth.state !== 'signed-in' && server.auth.state !== 'signing-in') line.loginRequired = true;
    return line;
  });
  return { servers, ...(sessionMcpLocked(session) ? { locked: true } : {}) };
}
