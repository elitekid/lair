// MCP settings, authentication and relay.
// mcpHandlers dispatches 18 requests through local functions, closures and narrowly scoped deps.
import { wire, WireError, wireLocal, wireOf, type WireText } from '../../shared/i18n/wire';
import type { UiLanguage } from '../../shared/i18n/core';
import type { AppRequestHandlers } from './types';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import type { AppRequest, Approval, EngineId, Project, Session, Snapshot, Turn } from '../../shared/contracts';
import { firstLine, message } from './common';
import { leanScope } from '../app-actions';
import { wireReason } from '../wire-reason';
import { failureTable, redactFoundValues, redactProviderKeys, redactedJson, redactedKeyNamer, registerRedactedValue } from '../provider-accounts';
import type { McpAuthRecord, McpCallDecision, McpCallErrorKind, McpCallList, McpCallResult, McpCheck, McpImportCandidates, McpLoginStart, McpOAuthOpenMessage, McpSecretKeysMessage, McpSecretStoredMessage, McpSecretStoreMessage, McpServerConfig, McpServerInput, McpView } from '../../shared/contracts';
import { MAX_MCP_SERVERS, judgeMcpTool, mcpConfigView, mcpOAuthSecretKey, mcpOverlapProblem, mcpSecretKey, mcpSecretKeysOf, prepareMcpServer, projectOfScope, scanMcpImport, summarizeMcpServer } from '../mcp-registry';
import { McpAuthFailure, McpFailure, McpUnknownOutcome, checkMcp, connectMcp, hurryMcpEnding, toolFingerprint, toolInfo, usableToolName, type McpLaunch, type McpSession } from '../mcp-client';
import { OAuthCallbackServer, McpOAuthError, authorizeUrl, canonicalResource, discoverOAuth, exchangeCode, newState, pkcePair, refreshAccess, registerClient, revokeToken, type OAuthClientRecord, type OAuthTokenRecord } from '../mcp-oauth';
import { mcpPreset } from '../../shared/mcp-presets';
import { autoApproves } from '../session-approval';
import { MCP_SOURCES, type McpImportCode, type McpImportOutcome } from '../../shared/mcp-types';
import { createServer as createNetServer } from 'node:net';
import { engineShellPrefix } from '../engine-choice';
import { withEngineFolders } from '../engine-path';
import { ACTIVITY_LIMIT, type AppTool, type ApprovalDecision } from '../engine-contract';
import { gatewayReason, gatewayToolDefinitions, mcpErrorResult, matchServer, pinnedServerIds, serverListText, toolListText, toolSchemaText, type GatewayCallInput, type GatewayFindInput, type GatewayReason, type GatewayServerEntry, type GatewayUnavailablePin, type GatewayWhere } from '../mcp-gateway';
import { engineText, type InstructionLanguage } from '../../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../../shared/engine-text-service';
import type { SessionStore, AppSettings } from '../store';
import type { Activity } from '../../shared/contracts';
import type { McpMentionableResult } from '../../shared/requests/mcp';
import { claudeEnvironment } from '../claude-engine';
import { activityList, countDroppedActivity, pushActivity, recountActivity } from '../turn-state';

/** No valid login for the connected server because the token is absent or the generation or address differs. */
class McpConfigChanged extends WireError {
  constructor() { super(wire('wireMcp.req.configChanged'), '이 서버 설정이 바뀌어 이 요청에서는 쓸 수 없어. 다음 요청부터 적용돼'); this.name = 'McpConfigChanged'; }
}

class McpLoginNeeded extends WireError {
  constructor() { super(wire('wireMcp.req.loginNeeded'), '로그인이 필요해. 설정 MCP 연결에서 로그인해 줘'); this.name = 'McpLoginNeeded'; }
}

/** Render wire errors in both languages for {reason} and {reasonEn}, falling back to raw text. Apply clean to both. */
function reasonArgs(error: unknown, limit = Infinity, clean: (text: string) => string = text => text): { reason: string; reasonEn: string } {
  const inner = wireOf(error);
  const raw = message(error);
  return { reason: clean(wireLocal(inner, raw, 'ko')).slice(0, limit).replace(/[\uD800-\uDBFF]$/, ''), reasonEn: clean(wireLocal(inner, raw, 'en')).slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') };
}

/** Convert existing reason text to bilingual {reason} and {reasonEn} arguments. */
function twoLanguages(i18n: WireText | undefined, text: string): { reason: string; reasonEn: string } {
  return { reason: wireLocal(i18n, text, 'ko'), reasonEn: wireLocal(i18n, text, 'en') };
}

/** Before saving, discard wire data if secret masking changes any string argument. Keep only masked text. */
function cleanWire(text: WireText | undefined): WireText | undefined {
  if (!text) return undefined;
  return Object.values(text.args ?? {}).every(item => typeof item !== 'string' || redactProviderKeys(item) === item) ? text : undefined;
}

/** MCP history stores app messages as text. Recover wire messages on read and preserve unknown or legacy text. */
const CALL_NOTES: ReadonlyMap<string, WireText> = new Map([
  ['로그인이 필요해서 연결하지 못했어.', wire('wireMcp.call.loginRequired')],
  ['서버에 연결하지 못했어.', wire('wireMcp.call.connectFailed')],
  ['이 도구는 MCP 설정에서 막혀 있어.', wire('wireMcp.call.toolBlocked')],
  ['도구가 오류를 돌려줬어.', wire('wireMcp.call.toolError')],
  ['요청이 멈춰서 결과를 확인하지 못했어.', wire('wireMcp.call.stoppedUnknown')],
  ['연결이 끊겨 결과를 확인하지 못했어.', wire('wireMcp.call.lostUnknown')],
  ['이 연결은 정한 권한만 요청해.', wire('wireMcp.call.scopeFixed')],
  ['권한이 더 필요해.', wire('wireMcp.call.scopeNeeded')],
  ['로그인이 풀렸어.', wire('wireMcp.call.loginLost')],
  ['도구 호출에 실패했어.', wire('wireMcp.call.callFailed')],
  ['요청이 끝나서 취소했어.', wire('wireMcp.call.requestEnded')],
  ['사용자가 거절했어.', wire('wireMcp.call.userDeclined')],
  ['설정이 바뀌어 실행하지 않았어.', wire('wireMcp.call.configChanged')],
  ['로그인이 바뀌어 실행하지 않았어.', wire('wireMcp.call.loginChanged')],
  ['승인을 마치지 못했어.', wire('wireMcp.call.approvalFailed')],
]);

/**
 * Each server and conversation pair owns a connection independent of individual turns.
 * linkCall handles decisions, approvals and logging using the calling session and turn.
 */
interface McpLink {
  server: McpServerConfig;
  engine: EngineId;
  folder: string | undefined;
  controller: AbortController;
  sessions: Set<McpSession>;
  /** Tools whose input schemas mcp_find supplied. mcp_call forwards only tools in this set. */
  schemaSeen: Set<string>;
  reset(): void;
  connect(turn: Turn): Promise<McpSession>;
  tools(signal: AbortSignal, turn: Turn): Promise<Record<string, unknown>[]>;
  staleGeneration(): void;
  failure(): string | undefined;
  failureKind(): McpCallErrorKind;
  /** First request ID to encounter connection failure. Recreate the link for other requests so failures cannot persist across the conversation. */
  failedTurn(): string | undefined;
  listed(): Promise<Record<string, unknown>[]> | undefined;
  close(): void;
}

/** Only settings fields this module reads and writes are visible through deps. */
type McpSettingKey = 'claudeUserMcp' | 'codexUserMcp' | 'mcpServers' | 'mcpOAuthPort';

/** Call narrow service-supplied arrow functions on demand. */
export interface McpRequestDeps {
  mcpSettings(): Readonly<Pick<AppSettings, McpSettingKey>>;
  consented(): boolean;
  /** Save one field before replacing settings. Undefined deletes it and failure preserves settings. */
  writeMcpSetting<K extends McpSettingKey>(key: K, value: AppSettings[K] | undefined): void;
  /** Expose only required methods and the data directory. Call methods directly on deps.store to preserve binding. */
  store: Pick<SessionStore, 'removeMcpCalls' | 'mcpCalls' | 'addMcpCall' | 'directory'>;
  /** Look up a project via projects.get. */
  project(id: string): Project | undefined;
  /** Check registration via projects.has. */
  hasProject(id: string): boolean;
  /** Look up a conversation via sessions.get. */
  session(id: string): Session | undefined;
  changed(): void;
  snapshot(): Snapshot;
  /** Conversation-focused snapshot(id). */
  sessionSnapshot(sessionId: string): Snapshot;
  /** Save the conversation header via saveHead. */
  saveHead(session: Session): void;
  /** Whether the conversation has active or preparing requests. */
  runBusy(sessionId: string): boolean;
  /** Read the service closing flag. */
  closing(): boolean;
  reportError(message: string, i18n?: WireText): void;
  /** Resolve the replaceable main process bridge on demand. Accept only the three outgoing MCP message types. */
  bridge(): ((message: McpSecretKeysMessage | McpSecretStoreMessage | McpOAuthOpenMessage) => void) | undefined;
  /** Engine connection tokens retained for this conversation. Empty means no engine is kept alive. */
  parkedEngines(sessionId: string): readonly object[];
  engineLanguageOf(session: Pick<Session, 'instructionLanguage'> | undefined): InstructionLanguage;
  approvalClosed(session: Session, turn: Turn, signal: AbortSignal): boolean;
  autoApprove(session: Session, turn: Turn, fields: Pick<Approval, 'kind' | 'itemId' | 'command' | 'cwd' | 'reason' | 'details' | 'mcp'>): ApprovalDecision;
  openApproval(session: Session, turn: Turn, signal: AbortSignal,
    fields: Pick<Approval, 'kind' | 'itemId' | 'command' | 'cwd' | 'reason' | 'details' | 'questions' | 'elicitation' | 'origin' | 'url' | 'tabId' | 'mcp' | 'appAction'>,
    body: string, bodyI18n?: WireText): { approval: Approval; decision: Promise<ApprovalDecision> };
  /** Share the service WeakMap for repeat counts on ordinary and MCP automatic approval entries. */
  toolAutoLines: WeakMap<Activity, { key: string; base: string; n: number }>;
}

export function createMcpRequests(deps: McpRequestDeps) {
  /** Keep main process secrets in memory only, keyed by <server ID>/<env|header>/<name>. */
  let mcpSecrets = new Map<string, string>();
  /** Map conversation IDs to server links. Never share links across conversations. Close all links when the conversation loses its owner. */
  const mcpLinks = new Map<string, Map<string, McpLink>>();
  /** Map each conversation to its active request ID or, after completion, retained engine tokens that control link lifetime. */
  const mcpOwners = new Map<string, { kind: 'turn'; turnId: string } | { kind: 'parked'; tokens: Set<object> }>();
  /** Track pending write acknowledgments by request ID and pending counts per key so incoming bundles cannot overwrite recent writes. */
  const mcpStoreWaits = new Map<string, (ok: boolean, error?: string, errorI18n?: WireText) => void>();
  const mcpStorePending = new Map<string, number>();
  /** Keep current and previous OAuth tokens, refresh tokens and client secrets per server to scrub relay results before returning them to engines. */
  const mcpOAuthValues = new Map<string, Set<string>>();
  /** Track one login per server ID with cancellation and completion. */
  const mcpLogins = new Map<string, { controller: AbortController; done: Promise<void>; state?: string; outcome?: { ok: true } | { ok: false; text: string; i18n?: WireText } }>();
  /** Share one active refresh per server ID and authGen. */
  const mcpRefreshes = new Map<string, Promise<OAuthTokenRecord | undefined>>();
  let mcpCallback: { port: number; server: OAuthCallbackServer } | undefined;
  /** Serialize port selection, listener startup and port changes. */
  let mcpListenWork: Promise<unknown> = Promise.resolve();
  const mcpTesting = new Set<string>();
  /** Track active tests for shutdown cancellation and completion, plus pending connection and cleanup promises. */
  const mcpTests = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const mcpPending = new Set<Promise<unknown>>();


  /** Apply the user's Claude Code MCP preference from the next request and compaction. */
  function setClaudeUserMcp(enabled: boolean): Snapshot {
    deps.writeMcpSetting('claudeUserMcp', enabled ? true : undefined);
    deps.changed();
    return deps.snapshot();
  }

  // App MCP connection registry.

  function mcpServers(): McpServerConfig[] { return deps.mcpSettings().mcpServers ?? []; }

  /** Build shared snapshot and gateway summary context to keep login status consistent. */
  function mcpSummaryContext() {
    return { projectName: (id: string) => deps.project(id)?.name, hasSecret: (key: string) => mcpSecrets.has(key),
      claudeUserMcp: deps.mcpSettings().claudeUserMcp === true, codexUserMcp: deps.mcpSettings().codexUserMcp !== false,
      hasValidToken: (server: McpServerConfig) => mcpTokenValid(server), signingIn: (id: string) => mcpLogins.has(id) };
  }

  /** Snapshot summaries omit commands, arguments, addresses, environment and headers. */
  function mcpView(): McpView {
    const context = mcpSummaryContext();
    return { servers: mcpServers().map(item => summarizeMcpServer(item, context)), codexUserMcp: context.codexUserMcp,
      ...(deps.mcpSettings().mcpOAuthPort ? { oauthPort: deps.mcpSettings().mcpOAuthPort } : {}) };
  }


  /**
   * Store full main process bundles in memory. Register values of at least four characters for masking until process exit, even after deletion.
   * Skip keys awaiting acknowledgment to prevent stale bundles from reverting writes. Register individual OAuth values too.
   */
  function acceptMcpSecrets(raw: unknown): boolean {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const next = new Map<string, string>();
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value !== 'string' || !value || value.length > 64 * 1024 || key.length > 400) continue;
      next.set(key, value);
      registerRedactedValue(value);
      noteOAuthSecret(key, value);
    }
    for (const key of mcpStorePending.keys()) {
      const mine = mcpSecrets.get(key);
      if (mine !== undefined) next.set(key, mine); else next.delete(key);
    }
    const before = mcpSecrets;
    const same = before.size === next.size && [...next].every(([key, value]) => before.get(key) === value);
    mcpSecrets = next;
    if (!same) closeLinksOfChangedSecrets([...before.keys(), ...next.keys()].filter(key => before.get(key) !== next.get(key)));
    if (!same && !deps.closing()) deps.changed();
    return true;
  }

  /** Close and remove all conversation links for servers with changed or deleted env or header secrets. Reset retains stale launch settings, so rebuild on next call. */
  function closeLinksOfChangedSecrets(keys: readonly string[]): void {
    const ids = new Set<string>();
    for (const key of keys) { const match = /^([^/]+)\/(?:env|header)\//.exec(key); if (match) ids.add(match[1]!); }
    for (const [sessionId, links] of [...mcpLinks]) {
      for (const id of ids) { const link = links.get(id); if (link) { link.close(); links.delete(id); } }
      if (!links.size) { mcpLinks.delete(sessionId); mcpOwners.delete(sessionId); }
    }
  }

  /** Main process secret storage acknowledgment (mcp-secret-stored). */
  function acceptMcpSecretStored(message: Partial<McpSecretStoredMessage> | null): void {
    if (message && typeof message.id === 'string') mcpStoreWaits.get(message.id)?.(message.ok === true, typeof message.error === 'string' ? message.error : undefined);
  }

  /** For <id>/oauth/... keys, register access tokens, refresh tokens and client secrets individually for server tracking and masking. */
  function noteOAuthSecret(key: string, value: string): void {
    const match = /^([^/]+)\/oauth\/(token|client|client-secret)$/.exec(key);
    if (!match || !value) return;
    const values: string[] = [];
    if (match[2] === 'client-secret') values.push(value);
    else {
      try {
        const parsed = JSON.parse(value) as Record<string, unknown>;
        for (const field of match[2] === 'token' ? ['access', 'refresh'] : ['clientSecret']) if (typeof parsed[field] === 'string') values.push(parsed[field] as string);
      } catch { /* Ignore malformed token JSON. */ }
    }
    const known = mcpOAuthValues.get(match[1]!) ?? new Set<string>();
    for (const item of values) {
      registerRedactedValue(item);
      if (item.length >= 4) { known.delete(item); known.add(item); }
    }
    // Evict oldest values first. scrubOAuth includes current server values separately.
    while (known.size > 64) known.delete(known.values().next().value as string);
    mcpOAuthValues.set(match[1]!, known);
  }

  /** Always include current access tokens, refresh tokens and client secrets even after eviction from the 64-entry history. */
  function mcpCurrentOAuthValues(serverId: string): string[] {
    const out: string[] = [];
    for (const part of ['token', 'client', 'client-secret'] as const) {
      const raw = mcpSecrets.get(mcpOAuthSecretKey(serverId, part));
      if (!raw) continue;
      if (part === 'client-secret') { out.push(raw); continue; }
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        for (const field of part === 'token' ? ['access', 'refresh'] : ['clientSecret']) if (typeof parsed[field] === 'string') out.push(parsed[field] as string);
      } catch { /* Ignore malformed token JSON. */ }
    }
    return out.filter(item => item.length >= 4);
  }

  /**
   * Remove known server OAuth values from every string and object key in model-facing tool lists, results and errors. Leave ordinary secrets unchanged here.
   * Replace content beyond depth 16 or 5,000 nodes with an omission marker.
   */
  function scrubOAuth<T>(serverId: string, value: T): T {
    const values = [...new Set([...(mcpOAuthValues.get(serverId) ?? []), ...mcpCurrentOAuthValues(serverId)])];
    if (!values.length) return value;
    let budget = 5000;
    // Reuse the failure table only within this call because OAuth values change on refresh.
    const tables = new Map<string, Int32Array>();
    const failOf = (form: string) => {
      let fail = tables.get(form);
      if (!fail) { fail = failureTable(form); tables.set(form, fail); }
      return fail;
    };
    const clean = (text: string) => {
      let found: string[] | undefined;
      for (const secret of values) if (text.includes(secret)) (found ??= []).push(secret);
      return found ? redactFoundValues(text, found, '[가림]', failOf) : text;
    };
    const walk = (item: unknown, depth: number): unknown => {
      if (typeof item === 'string') return clean(item);
      if (item === null || typeof item !== 'object') return item;
      if (budget-- <= 0 || depth > 16) return '[생략]';
      if (Array.isArray(item)) return item.map(entry => walk(entry, depth + 1));
      const entries = Object.entries(item as Record<string, unknown>);
      const names = entries.map(([key]) => clean(key));
      // Resolve name collisions only if masking changed any keys.
      const pick = names.some((name, index) => name !== entries[index][0]) ? redactedKeyNamer() : undefined;
      return Object.fromEntries(entries.map(([, entry], index) => [pick ? pick(names[index]) : names[index], walk(entry, depth + 1)]));
    };
    return walk(value, 0) as T;
  }

  /** Validate 403 insufficient_scope entries split on whitespace. Allow up to 50 printable items of 1–200 characters and discard items containing known secrets. */
  function mcpSafeScopes(raw: string | undefined): string[] {
    const secrets = new Set<string>();
    for (const known of mcpOAuthValues.values()) for (const value of known) secrets.add(value);
    for (const value of mcpSecrets.values()) if (value.length >= 4 && value.length <= 512) secrets.add(value);
    const out: string[] = [];
    for (const item of (raw ?? '').split(/\s+/)) {
      if (!/^[\x21-\x7e]{1,200}$/.test(item) || redactProviderKeys(item) !== item || [...secrets].some(secret => item.includes(secret))) continue;
      if (!out.includes(item)) out.push(item);
      if (out.length >= 50) break;
    }
    return out;
  }

  /**
   * Update memory immediately and wait 20 seconds for main process secure storage acknowledgment. Roll back on failure. Empty text deletes.
   * Reject when secure storage is unavailable on server edition or acknowledgment never arrives.
   */
  function storeMcpSecrets(entries: Record<string, string>): Promise<void> {
    const bridge = deps.bridge();
    if (!bridge) return Promise.reject(new WireError(wire('wireMcp.req.storeLocalOnly'), '이 컴퓨터의 Lair 앱에서만 로그인 값을 저장할 수 있어.'));
    const id = randomUUID();
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(entries)) {
      previous.set(key, mcpSecrets.get(key));
      mcpStorePending.set(key, (mcpStorePending.get(key) ?? 0) + 1);
      if (value) { mcpSecrets.set(key, value); registerRedactedValue(value); noteOAuthSecret(key, value); } else mcpSecrets.delete(key);
    }
    closeLinksOfChangedSecrets(Object.keys(entries).filter(key => previous.get(key) !== (entries[key] || undefined)));
    return new Promise<void>((resolve, reject) => {
      const finish = (ok: boolean, error?: string, errorI18n?: WireText) => {
        if (!mcpStoreWaits.delete(id)) return;
        clearTimeout(timer);
        for (const [key, value] of Object.entries(entries)) {
          const left = (mcpStorePending.get(key) ?? 1) - 1;
          if (left > 0) mcpStorePending.set(key, left); else mcpStorePending.delete(key);
          // Roll back only if no newer write exists.
          if (!ok && mcpSecrets.get(key) === (value || undefined)) {
            const before = previous.get(key);
            if (before === undefined) mcpSecrets.delete(key); else mcpSecrets.set(key, before);
            closeLinksOfChangedSecrets([key]);
          }
        }
        if (!deps.closing()) deps.changed();
        if (ok) resolve();
        else if (error) {
          const shown = error.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '');
          // Pass reasonEn via a variable as in wire-work because the dictionary type lacks the English placeholder.
          const args = { reason: wireLocal(errorI18n, shown, 'ko'), reasonEn: wireLocal(errorI18n, shown, 'en') };
          reject(new WireError(wire('wireMcp.req.storeFailedWhy', args), `로그인 값을 저장하지 못했어: ${shown}`));
        } else reject(new WireError(wire('wireMcp.req.storeFailed'), '로그인 값을 저장하지 못했어.'));
      };
      const timer = setTimeout(() => finish(false, '저장 확인이 20초 안에 오지 않았어.', wire('wireMcp.req.storeTimeout')), 20_000);
      timer.unref();
      mcpStoreWaits.set(id, finish);
      try { bridge({ kind: 'mcp-secret-store', entries, id }); } catch (error) { finish(false, message(error)); }
    });
  }

  /** Send live secret keys to the main process so it can remove ciphertext for absent keys. */
  function announceMcpSecretKeys(): void {
    // Always include all three OAuth token and client keys to prevent premature deletion before values arrive.
    const keys = mcpServers().flatMap(item => [...mcpSecretKeysOf(item),
      ...(item.auth ? (['token', 'client', 'client-secret'] as const).map(part => mcpOAuthSecretKey(item.id, part)) : [])]);
    deps.bridge()?.({ kind: 'mcp-secret-keys', keys });
  }

  /** Persist the list before updating memory. Leave memory unchanged on failure. */
  function saveMcpServers(servers: McpServerConfig[], announce = true): void {
    deps.writeMcpSetting('mcpServers', servers.length ? servers : undefined);
    if (announce) announceMcpSecretKeys();
    deps.changed();
  }

  function setCodexUserMcp(enabled: boolean): Snapshot {
    deps.writeMcpSetting('codexUserMcp', enabled ? undefined : false);
    deps.changed();
    return deps.snapshot();
  }

  function mcpProjectPath(scope: McpServerConfig['scope']): string | undefined {
    const id = projectOfScope(scope);
    return id ? deps.project(id)?.path : undefined;
  }

  function mcpServerOf(id: string): McpServerConfig {
    const server = mcpServers().find(item => item.id === id);
    if (!server) throw new WireError(wire('wireMcp.save.serverNotFound'), '이 MCP 서버를 찾지 못했어.');
    return server;
  }

  function mcpSave(input: McpServerInput): Snapshot {
    const list = mcpServers();
    const { server, created } = prepareMcpServer(input, { servers: list, projectExists: id => deps.hasProject(id) }, randomUUID);
    const overlap = mcpOverlapProblem(server.slug, mcpProjectPath(server.scope));
    if (overlap) throw new WireError(overlap.i18n, overlap.text);
    const before = created ? undefined : list.find(item => item.id === server.id);
    saveMcpServers(created ? [...list, server] : list.map(item => item.id === server.id ? server : item));
    // Cancel login, close connections and clear tokens when address or login changes advance the generation or login is disabled.
    if (before && ((before.authGen ?? 0) !== (server.authGen ?? 0) || (before.auth && !server.auth))) {
      mcpCancelLogin(server.id);
      mcpCloseRelays(server.id);
      mcpClearToken(server.id);
    }
    const shot = deps.snapshot();
    // For AI leanScope results, include saved server ID, slug and creation status for mcp-login, secret-store and mcp-set-enabled. Return full state to the UI.
    return leanScope.active() ? Object.assign(shot, { saved: { id: server.id, slug: server.slug, created } }) : shot;
  }

  /** Delete a server by canceling login, closing relays, saving, notifying about keys and clearing call history. */
  function mcpRemove(id: string): void {
    const server = mcpServerOf(id);
    mcpCancelLogin(server.id);
    mcpCloseRelays(server.id);
    saveMcpServers(mcpServers().filter(item => item.id !== server.id));
    deps.store.removeMcpCalls(server.id);
  }

  function mcpDelete(id: string): Snapshot {
    mcpRemove(id);
    return deps.snapshot();
  }

  function mcpSetEnabled(id: string, enabled: boolean): Snapshot {
    const server = mcpServerOf(id);
    if (enabled) {
      const overlap = mcpOverlapProblem(server.slug, mcpProjectPath(server.scope));
      if (overlap) throw new WireError(overlap.i18n, overlap.text);
    }
    saveMcpServers(mcpServers().map(item => item.id === server.id ? { ...item, enabled } : item), false);
    return deps.snapshot();
  }

  function mcpSetPolicy(request: Extract<AppRequest, { kind: 'mcp-set-policy' }>): Snapshot {
    const server = mcpServerOf(request.id);
    const next: McpServerConfig = { ...server, tools: { ...server.tools } };
    if (request.defaultPolicy) next.defaultPolicy = request.defaultPolicy;
    if (request.tool !== undefined && request.policy !== undefined) {
      if (request.policy === null) delete next.tools[request.tool];
      else if (request.policy === 'allow') {
        // Bind permission to the tool definition fingerprint from the last test. Retest after settings changes or if the tool was absent.
        const check = server.lastCheck;
        const tool = check && check.revision === server.revision ? check.tools.find(item => item.name === request.tool) : undefined;
        if (!tool) throw new WireError(wire('wireMcp.req.toolNeedsTest'), '이 도구를 허용하려면 먼저 연결을 시험해서 도구 목록을 받아 줘.');
        next.tools[request.tool] = { policy: 'allow', fingerprint: tool.fingerprint };
      } else next.tools[request.tool] = { policy: request.policy };
      if (Object.keys(next.tools).length > 500) throw new WireError(wire('wireMcp.req.toolRulesMax'), '도구별 정책은 500개까지야.');
    }
    saveMcpServers(mcpServers().map(item => item.id === server.id ? next : item), false);
    return deps.snapshot();
  }

  function mcpGet(id: string): McpServerConfig {
    return mcpConfigView(mcpServerOf(id), key => mcpSecrets.has(key));
  }

  /** Share launch resolution between tests and relays. Return missing secret field names. */
  function mcpLaunch(server: McpServerConfig, engine: EngineId, folder?: string): McpLaunch | { missing: string[] } {
    const missing: string[] = [];
    const fill = (items: McpServerConfig['env'], kind: 'env' | 'header'): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const item of items) {
        if (!item.secret) { out[item.name] = item.value ?? ''; continue; }
        const value = mcpSecrets.get(mcpSecretKey(server.id, kind, item.name));
        if (value === undefined) missing.push(item.name); else out[item.name] = value;
      }
      return out;
    };
    const env = fill(server.env, 'env');
    const headers = fill(server.headers, 'header');
    if (missing.length) return { missing };
    const cwd = (server.transport.kind === 'stdio' ? server.transport.cwd : undefined) ?? mcpProjectPath(server.scope) ?? folder ?? homedir();
    return { transport: server.transport, env, headers, cwd, baseEnv: withEngineFolders(claudeEnvironment(), [], engineShellPrefix(engine)) };
  }

  /** Test only after UI confirmation of command, arguments and workspace or address. Record results in lastCheck. */
  async function mcpTest(id: string): Promise<McpServerConfig> {
    const server = mcpServerOf(id);
    if (mcpTesting.has(id)) throw new WireError(wire('wireMcp.req.testing'), '이 서버를 시험하고 있어. 끝난 뒤 다시 눌러 줘.');
    const launch = mcpLaunch(server, 'claude');
    if ('missing' in launch) throw new WireError(wire('wireMcp.req.secretsMissing', { names: launch.missing.join(', ') }), `비밀 값이 비어 있어: ${launch.missing.join(', ')}. 값을 채운 뒤 시험해 줘.`);
    if (deps.closing()) throw new WireError(wire('wireMcp.req.closing'), '앱을 끝내는 중이야.');
    mcpTesting.add(id);
    const controller = new AbortController();
    const run = (async (): Promise<McpServerConfig> => {
      await mcpPrepareAuth(server, launch);
      const result = await checkMcp(launch, 15_000, controller.signal);
      // Fingerprints use originals. Mask all text in storage and display copies before truncation.
      // Exclude tools whose names contain registered secrets from both lists and relays to keep policy keys consistent.
      const tools = result.tools.filter(tool => redactProviderKeys(tool.name) === tool.name).slice(0, 500).map(tool => ({ ...tool,
        ...(tool.title !== undefined ? { title: redactProviderKeys(tool.title).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') } : {}),
        ...(tool.description !== undefined ? { description: redactProviderKeys(tool.description).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') } : {}) }));
      // If masking changed text, retain only the masked message because wire arguments such as stderr lines may contain secrets.
      const redacted = result.message ? redactProviderKeys(result.message) : undefined;
      const shownI18n = redacted === result.message ? cleanWire(result.messageI18n) : undefined;
      const check: McpCheck = { at: new Date().toISOString(), ok: result.ok, stage: result.stage, revision: server.revision, tools,
        ...(redacted ? { message: redacted.slice(0, 1200).replace(/[\uD800-\uDBFF]$/, '') } : {}), ...(shownI18n ? { messageI18n: shownI18n } : {}) };
      const current = mcpServers().find(item => item.id === id);
      if (current && !deps.closing()) saveMcpServers(mcpServers().map(item => item.id === id ? { ...item, lastCheck: check } : item), false);
      return mcpGet(id);
    })();
    mcpTests.set(id, { controller, done: run.then(() => undefined, () => undefined) });
    try { return await run; } finally { mcpTesting.delete(id); mcpTests.delete(id); }
  }

  // OAuth for app connections.

  function mcpTokenOf(server: Pick<McpServerConfig, 'id'>): OAuthTokenRecord | undefined {
    const raw = mcpSecrets.get(mcpOAuthSecretKey(server.id, 'token'));
    if (!raw) return undefined;
    try {
      const value = JSON.parse(raw) as Record<string, unknown>;
      const text = (name: string) => typeof value[name] === 'string' && (value[name] as string).length > 0;
      if (!text('access') || !text('issuer') || !text('resource') || !text('clientId') || !text('redirectUri') || !text('tokenEndpoint') || typeof value.authGen !== 'number') return undefined;
      return value as unknown as OAuthTokenRecord;
    } catch { return undefined; }
  }

  /** Whether the token matches the current server generation and address. */
  function mcpTokenValid(server: McpServerConfig, token = mcpTokenOf(server)): boolean {
    return server.auth !== undefined && server.transport.kind === 'http' && token !== undefined
      && token.authGen === (server.authGen ?? 0) && token.resource === canonicalResource(server.transport.url);
  }

  function mcpClientRecordOf(serverId: string): OAuthClientRecord | undefined {
    const raw = mcpSecrets.get(mcpOAuthSecretKey(serverId, 'client'));
    if (!raw) return undefined;
    try {
      const value = JSON.parse(raw) as Record<string, unknown>;
      return typeof value.issuer === 'string' && typeof value.redirectUri === 'string' && typeof value.clientId === 'string' && value.clientId
        ? value as unknown as OAuthClientRecord : undefined;
    } catch { return undefined; }
  }

  /** Client secret for token exchange, refresh and revocation from user input or automatic registration. */
  function mcpClientSecretOf(server: McpServerConfig): string | undefined {
    return server.auth?.clientId ? mcpSecrets.get(mcpOAuthSecretKey(server.id, 'client-secret')) : mcpClientRecordOf(server.id)?.clientSecret;
  }

  function mcpSetAuth(id: string, change: (server: McpServerConfig) => McpServerConfig | undefined): void {
    const list = mcpServers();
    if (!list.some(item => item.id === id)) return;
    saveMcpServers(list.map(item => item.id === id ? change(item) ?? item : item), false);
  }

  function mcpClearToken(id: string): void {
    if (!mcpSecrets.has(mcpOAuthSecretKey(id, 'token'))) return;
    storeMcpSecrets({ [mcpOAuthSecretKey(id, 'token')]: '' }).catch(error => deps.reportError(`MCP 로그인 값을 지우지 못했어: ${message(error)}`, wire('wireWork.notice.mcpTokenNotCleared', { reason: message(error) })));
  }

  /** Clear only the exact token written by this operation to preserve concurrent logins. */
  function mcpClearTokenIf(id: string, written: string): void {
    if (mcpSecrets.get(mcpOAuthSecretKey(id, 'token')) !== written) return;
    mcpClearToken(id);
  }

  /** Close active relays for this server. Reconnect with the new login on the next call. */
  function mcpCloseRelays(serverId: string): void {
    for (const links of mcpLinks.values()) links.get(serverId)?.reset();
  }

  /** Before tests and relay connections, validate token settings, refresh near expiry and return a valid token or signal McpLoginNeeded. */
  async function mcpEnsureAuth(server: McpServerConfig): Promise<OAuthTokenRecord> {
    let token = mcpTokenOf(server);
    if (!token || !mcpTokenValid(server, token)) throw new McpLoginNeeded();
    if (token.refresh && token.expiresAt !== undefined && token.expiresAt - Date.now() < 60_000) token = await mcpRefresh(server) ?? token;
    return token;
  }

  /** Share one refresh per server and generation through storage acknowledgment. Return undefined on failure and record lost login. */
  function mcpRefresh(server: McpServerConfig): Promise<OAuthTokenRecord | undefined> {
    const generation = server.authGen ?? 0;
    const key = `${server.id}:${generation}`;
    const running = mcpRefreshes.get(key);
    if (running) return running;
    const run = (async (): Promise<OAuthTokenRecord | undefined> => {
      const current = mcpTokenOf(server);
      if (!current?.refresh || !mcpTokenValid(server, current)) return undefined;
      try {
        const reply = await refreshAccess({ tokenEndpoint: current.tokenEndpoint, clientId: current.clientId, clientSecret: mcpClientSecretOf(server), refresh: current.refresh,
          resource: current.resource, signal: AbortSignal.timeout(30_000) });
        // Discard results if the generation changed while waiting.
        const latest = mcpServers().find(item => item.id === server.id);
        if (!latest || (latest.authGen ?? 0) !== generation || deps.closing()) return undefined;
        const { expiresAt: _old, ...rest } = current;
        const next: OAuthTokenRecord = { ...rest, access: reply.access, refresh: reply.refresh ?? current.refresh,
          ...(reply.expiresIn ? { expiresAt: Date.now() + reply.expiresIn * 1000 } : {}), ...(reply.scope ? { scope: reply.scope } : {}) };
        const written = JSON.stringify(next);
        await storeMcpSecrets({ [mcpOAuthSecretKey(server.id, 'token')]: written });
        // If logout, login or settings changes advance the generation during storage acknowledgment, delete this token without returning it.
        const after = mcpServers().find(item => item.id === server.id);
        if (!after || (after.authGen ?? 0) !== generation || deps.closing()) { mcpClearTokenIf(server.id, written); return undefined; }
        if (next.expiresAt !== undefined) {
          const at = new Date().toISOString();
          mcpSetAuth(server.id, item => (item.authGen ?? 0) !== generation || !item.lastAuth?.ok ? undefined : { ...item, lastAuth: { ...item.lastAuth, at, expiresAt: new Date(next.expiresAt!).toISOString() } });
        }
        return next;
      } catch (error) {
        if (error instanceof McpOAuthError && error.code === 'invalid-grant') {
          mcpMarkAuth(server.id, generation, { ok: false, message: '로그인이 풀렸어. 다시 로그인해 줘', i18n: wire('wireWork.mcp.auth.loginLost') });
        } else deps.reportError(`MCP 로그인 갱신에 실패했어: ${redactProviderKeys(message(error)).slice(0, 160).replace(/[\uD800-\uDBFF]$/, '')}`,
          wire('wireMcp.req.refreshFailed', reasonArgs(error, 160, redactProviderKeys)));
        return undefined;
      }
    })();
    mcpRefreshes.set(key, run);
    void run.then(() => undefined, () => undefined).then(() => { if (mcpRefreshes.get(key) === run) mcpRefreshes.delete(key); });
    return run;
  }

  /** Record the last login result only for the matching generation. Skip repeated identical failures. */
  function mcpMarkAuth(id: string, generation: number, record: { ok: boolean; message: string; i18n?: WireText; needScopes?: string[] }): void {
    mcpSetAuth(id, item => {
      if ((item.authGen ?? 0) !== generation || !item.auth) return undefined;
      const last = item.lastAuth;
      const needScopes = record.needScopes ?? last?.needScopes;
      if (last && last.ok === record.ok && last.message === record.message && JSON.stringify(last.needScopes ?? []) === JSON.stringify(needScopes ?? [])) return undefined;
      const next: McpAuthRecord = { at: new Date().toISOString(), ok: record.ok, message: record.message, ...(cleanWire(record.i18n) ? { messageI18n: record.i18n } : {}), ...(last?.issuer ? { issuer: last.issuer } : {}),
        ...(last?.scopes ? { scopes: last.scopes } : {}), ...(needScopes?.length ? { needScopes } : {}) };
      return { ...item, lastAuth: next };
    });
  }

  /** Add auth headers and a 401 retry callback to launch. Signal McpLoginNeeded when necessary. */
  async function mcpPrepareAuth(server: McpServerConfig, launch: McpLaunch): Promise<void> {
    if (!server.auth) return;
    const token = await mcpEnsureAuth(server);
    launch.headers.Authorization = `Bearer ${token.access}`;
    // Capture the initial server address so a changed address cannot send new tokens to the old destination.
    let launched: string | undefined;
    try { launched = launch.transport.kind === 'http' ? canonicalResource(launch.transport.url) : undefined; } catch { launched = undefined; }
    launch.oauth = { refresh: async usedValue => {
      const latest = mcpServers().find(item => item.id === server.id);
      if (!latest || !mcpTokenValid(latest)) return false;
      if (latest.transport.kind !== 'http' || launched === undefined || canonicalResource(latest.transport.url) !== launched) return false;
      const now = mcpTokenOf(latest)!;
      // For a late POST 401, reuse the current token without refreshing if another branch already replaced the token used.
      const sent = usedValue ?? launch.headers.Authorization?.replace(/^Bearer /, '');
      const fresh = now.access !== sent ? now : await mcpForceRefresh(latest);
      if (!fresh) return false;
      launch.headers.Authorization = `Bearer ${fresh.access}`;
      return true;
    } };
  }

  async function mcpForceRefresh(server: McpServerConfig): Promise<OAuthTokenRecord | undefined> {
    return mcpRefresh(server);
  }

  /** Record connection or call auth failures and append a progress entry. A 401 means lost login and 403 insufficient_scope requires more scopes. */
  function mcpAuthFailed(server: McpServerConfig, error: McpAuthFailure, turn?: Turn): void {
    const latest = mcpServers().find(item => item.id === server.id);
    if (!latest?.auth) return;
    const generation = latest.authGen ?? 0;
    if (error.status === 403) {
      if (error.authError !== 'insufficient_scope') return;
      // Fixed-scope presets keep only the standard message without accumulating needScopes.
      if (mcpPreset(latest.auth.preset)?.fixedScopes) {
        mcpMarkAuth(latest.id, generation, { ok: false, message: '이 연결은 정한 권한만 요청해. 더 필요하면 읽기·쓰기 연결을 추가해 줘.', i18n: wire('wireWork.mcp.auth.scopeFixed') });
        if (turn) noteMcp(turn, `MCP 서버 ${latest.label} 은 정한 권한만 요청해. 더 필요하면 읽기·쓰기 연결을 추가해 줘`, 'failed', wire('wireWork.mcp.note.scopeFixed', { label: latest.label }));
        return;
      }
      const needScopes = [...new Set([...(latest.lastAuth?.needScopes ?? []), ...mcpSafeScopes(error.scope)])].slice(0, 50);
      mcpMarkAuth(latest.id, generation, { ok: false, message: '권한이 더 필요해. 다시 로그인해 줘', i18n: wire('wireWork.mcp.auth.scopeNeeded'), needScopes });
      if (turn) noteMcp(turn, `MCP 서버 ${latest.label} 권한이 더 필요해. 설정에서 다시 로그인해 줘`, 'failed', wire('wireWork.mcp.note.scopeNeeded', { label: latest.label }));
      return;
    }
    mcpMarkAuth(latest.id, generation, { ok: false, message: '로그인이 풀렸어. 다시 로그인해 줘', i18n: wire('wireWork.mcp.auth.loginLost') });
    if (turn) noteMcp(turn, `MCP 서버 ${latest.label} 로그인이 풀렸어. 설정에서 다시 로그인해 줘`, 'failed', wire('wireWork.mcp.note.loginLost', { label: latest.label }));
  }

  /** For missing or changed callback ports, briefly bind 127.0.0.1:0 and save the available port. Cancel active logins on changes. */
  async function mcpOAuthPortEnsure(change: boolean): Promise<number> {
    const saved = deps.mcpSettings().mcpOAuthPort;
    if (saved && !change) return saved;
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createNetServer();
      probe.once('error', reject);
      probe.listen({ port: 0, host: '127.0.0.1', exclusive: true }, () => {
        const address = probe.address();
        probe.close(() => typeof address === 'object' && address ? resolve(address.port) : reject(new WireError(wire('wireMcp.req.noFreePort'), '빈 포트를 얻지 못했어.')));
      });
    });
    if (change) {
      for (const id of [...mcpLogins.keys()]) mcpCancelLogin(id);
      mcpCallback?.server.close();
      mcpCallback = undefined;
    }
    deps.writeMcpSetting('mcpOAuthPort', port);
    deps.changed();
    return port;
  }

  async function mcpOAuthPortRequest(change: boolean): Promise<{ port: number }> {
    const run = mcpListenWork.catch(() => undefined).then(() => mcpOAuthPortEnsure(change));
    mcpListenWork = run;
    return { port: await run };
  }

  /** Serialize port selection and listener startup so concurrent logins cannot choose separate ports or bind twice. */
  function mcpListener(host: '127.0.0.1' | 'localhost'): Promise<{ port: number; callback: OAuthCallbackServer }> {
    const run = mcpListenWork.catch(() => undefined).then(async () => {
      const port = await mcpOAuthPortEnsure(false);
      const callback = mcpCallbackFor(port);
      await callback.listen(host);
      return { port, callback };
    });
    mcpListenWork = run;
    return run;
  }

  /** Close the listener when no logins remain active. */
  function mcpListenerIdle(): void {
    if (!mcpLogins.size) mcpCallback?.server.close();
  }

  function mcpCallbackFor(port: number): OAuthCallbackServer {
    if (!mcpCallback || mcpCallback.port !== port) {
      mcpCallback?.server.close();
      mcpCallback = { port, server: new OAuthCallbackServer(port) };
    }
    return mcpCallback.server;
  }

  function mcpCancelLogin(id: string): void {
    const login = mcpLogins.get(id);
    if (!login) return;
    mcpLogins.delete(id);
    login.controller.abort();
    mcpListenerIdle();
    deps.changed();
  }

  /**
   * Complete remote logins from pasted redirects. Accept only loopback HTTP on the current callback port at /oauth/callback.
   * OAuthCallbackServer.deliver shares browser callback handling. Keep pasted addresses and codes out of errors and logs.
   */
  async function mcpLoginFinish(id: string, raw: string): Promise<Snapshot> {
    const callback = mcpCallback;
    const entry = mcpLogins.get(id);
    if (!entry?.state || !callback) throw new WireError(wire('wireWork.mcp.oauth.finishNotWaiting'), '진행 중인 로그인이 없어. 로그인을 다시 시작해 줘.');
    const badUrl = () => new WireError(wire('wireWork.mcp.oauth.finishBadUrl'), '로그인을 돌려받는 주소가 아니야. 승인 뒤 브라우저 주소창의 주소 전체를 붙여 넣어 줘.');
    let parsed: URL;
    try { parsed = new URL(raw.trim()); } catch { throw badUrl(); }
    if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) || parsed.port !== String(callback.port) || parsed.pathname !== '/oauth/callback') throw badUrl();
    const noMatch = () => new WireError(wire('wireWork.mcp.oauth.finishNoMatch'), '기다리는 로그인과 맞지 않는 주소야. 이번 로그인의 승인 뒤 주소 전체를 그대로 붙여 넣어 줘.');
    // Reject redirects for another server before deliver by checking this login's state.
    if (parsed.searchParams.get('state') !== entry.state) throw noMatch();
    if (callback.server.deliver(parsed.searchParams) === 'unknown') throw noMatch();
    // Await background exchange and storage. Use only this attempt's entry because automatic refresh can change shared lastAuth.
    await entry.done;
    const outcome = entry.outcome;
    if (outcome?.ok) return deps.snapshot();
    throw new WireError(outcome?.i18n ?? wire('wireWork.mcp.auth.loginIncomplete'), outcome?.text ?? '로그인을 마치지 못했어.');
  }

  function mcpLoginCancel(id: string): Snapshot {
    mcpServerOf(id);
    mcpCancelLogin(id);
    return deps.snapshot();
  }

  /**
   * Start login with discovery, client selection and authorization URL construction. Return the URL immediately.
   * The main process opens the browser via mcp-oauth-open. Await callback and exchange tokens in the background. Report results via snapshot auth.
   */
  async function mcpLogin(id: string, remote = false, language?: UiLanguage): Promise<McpLoginStart> {
    const bridge = deps.bridge();
    if (!bridge) throw new WireError(wire('wireMcp.req.loginLocalOnly'), '이 컴퓨터의 Lair 앱에서 로그인해 줘.');
    if (deps.closing()) throw new WireError(wire('wireMcp.req.closing'), '앱을 끝내는 중이야.');
    const server = mcpServerOf(id);
    if (server.transport.kind !== 'http' || !server.auth) throw new WireError(wire('wireMcp.req.noOAuth'), '이 서버는 OAuth 로그인을 쓰지 않아.');
    const auth = server.auth;
    const url = server.transport.url;
    const generation = server.authGen ?? 0;
    mcpCancelLogin(id);
    const controller = new AbortController();
    const entry: { controller: AbortController; done: Promise<void>; state?: string; outcome?: { ok: true } | { ok: false; text: string; i18n?: WireText } } = { controller, done: Promise.resolve() };
    mcpLogins.set(id, entry);
    deps.changed();
    const cancelled = () => mcpLogins.get(id) !== entry || controller.signal.aborted;
    const stopped = () => { entry.outcome = { ok: false, text: '로그인을 멈췄어.', i18n: wire('wireWork.mcp.oauth.cancelled') }; };
    let background: Promise<void> | undefined;
    try {
      const host = auth.redirectHost ?? '127.0.0.1';
      const { port, callback } = await mcpListener(host);
      if (cancelled()) throw new McpOAuthError('cancelled', '로그인을 멈췄어.', wire('wireWork.mcp.oauth.cancelled'));
      const redirectUri = `http://${host}:${port}/oauth/callback`;
      const discovery = await discoverOAuth(url, { ...(auth.authServer ? { authServerHint: auth.authServer } : {}), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]) });
      const meta = discovery.meta;
      const sameIssuer = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
      let clientId: string;
      let clientSecret: string | undefined;
      if (auth.clientId) {
        // Send user client IDs only to the same authorization server. Check previous issuer and preset hints before sending secrets or codes.
        const known = server.lastAuth?.issuer ?? mcpTokenOf(server)?.issuer;
        if ((known && !sameIssuer(known, meta.issuer)) || (auth.authServer && !sameIssuer(auth.authServer, meta.issuer))) {
          throw new McpOAuthError('issuer-mismatch', '인가 서버가 바뀌었어. 클라이언트 ID 와 시크릿을 확인해 다시 저장한 뒤 로그인해 줘', wire('wireMcp.req.issuerChanged'));
        }
        clientId = auth.clientId;
        clientSecret = mcpSecrets.get(mcpOAuthSecretKey(id, 'client-secret'));
      } else {
        let client = mcpClientRecordOf(id);
        if (!client || client.issuer !== meta.issuer || client.redirectUri !== redirectUri || client.resource !== discovery.resource) {
          client = await registerClient(meta, redirectUri, AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]), discovery.resource);
          await storeMcpSecrets({ [mcpOAuthSecretKey(id, 'client')]: JSON.stringify(client) });
        }
        clientId = client.clientId;
        clientSecret = client.clientSecret;
      }
      if (clientSecret) registerRedactedValue(clientSecret);
      // Combine discovered or configured scopes with previous scopes for the same authorization server and newly required scopes.
      const last = server.lastAuth;
      // Use only preset scopes for fixedScopes.
      const fixedPreset = mcpPreset(auth.preset);
      const scopes = fixedPreset?.fixedScopes ? [...fixedPreset.scopes] : [...new Set([...(discovery.scopes.length ? discovery.scopes : auth.scopes ?? []),
        ...(last?.issuer && sameIssuer(last.issuer, meta.issuer) ? last.scopes ?? [] : []), ...(last?.needScopes ?? [])])];
      const pkce = pkcePair();
      const state = newState();
      entry.state = state;
      await callback.listen(host);
      if (cancelled()) throw new McpOAuthError('cancelled', '로그인을 멈췄어.', wire('wireWork.mcp.oauth.cancelled'));
      const timeout = AbortSignal.timeout(5 * 60_000);
      const waiting = callback.wait(state, AbortSignal.any([controller.signal, timeout]), language);
      waiting.catch(() => undefined);
      // Add preset parameters only when the discovered issuer matches the preset authorization server.
      const extraParams = fixedPreset?.authParams && fixedPreset.authServer && sameIssuer(fixedPreset.authServer, meta.issuer) ? fixedPreset.authParams : undefined;
      const authorize = authorizeUrl({ meta, clientId, redirectUri, challenge: pkce.challenge, state, scopes, resource: discovery.resource, ...(extraParams ? { extraParams } : {}) });
      background = (async () => {
        try {
          let reply: { code: string; iss?: string };
          try { reply = await waiting; } catch (error) {
            if (error instanceof McpOAuthError && error.code === 'cancelled' && timeout.aborted && !controller.signal.aborted) throw new McpOAuthError('timeout', '로그인 시간이 5분을 넘었어. 다시 눌러 줘.', wire('wireMcp.req.loginTimeout'));
            throw error;
          }
          if (meta.issParameter ? reply.iss !== meta.issuer : reply.iss !== undefined && reply.iss !== meta.issuer) throw new McpOAuthError('issuer-mismatch', '인가 서버가 달라서 로그인을 멈췄어.', wire('wireMcp.req.issuerDiffers'));
          const reply2 = await exchangeCode({ meta, clientId, ...(clientSecret ? { clientSecret } : {}), code: reply.code, verifier: pkce.verifier, redirectUri, resource: discovery.resource,
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]) });
          if (cancelled()) { stopped(); return; }
          const latest =mcpServers().find(item => item.id === id);
          if (!latest || (latest.authGen ?? 0) !== generation) throw new WireError(wire('wireWork.mcp.auth.configChanged'), '설정이 바뀌어 로그인을 마치지 못했어.');
          const granted = reply2.scope ? reply2.scope.split(/\s+/).filter(Boolean) : scopes;
          const expiresAt = reply2.expiresIn ? Date.now() + reply2.expiresIn * 1000 : undefined;
          const token: OAuthTokenRecord = { access: reply2.access, ...(reply2.refresh ? { refresh: reply2.refresh } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}),
            ...(reply2.scope ? { scope: reply2.scope } : {}), issuer: meta.issuer, resource: discovery.resource, clientId, redirectUri, tokenEndpoint: meta.tokenEndpoint,
            ...(meta.revocationEndpoint ? { revocationEndpoint: meta.revocationEndpoint } : {}), authGen: generation + 1 };
          const written = JSON.stringify(token);
          try { await storeMcpSecrets({ [mcpOAuthSecretKey(id, 'token')]: written }); }
          catch (error) { throw wireOf(error) ? new WireError(wireOf(error)!, message(error)) : new Error(message(error)); }
          // On cancellation, replacement login or generation change during storage acknowledgment, clear only this operation's token and skip recording success.
          const stillThere = mcpServers().find(item => item.id === id);
          if (cancelled() || !stillThere || (stillThere.authGen ?? 0) !== generation) {
            mcpClearTokenIf(id, written);
            if (cancelled()) { stopped(); return; }
            throw new WireError(wire('wireWork.mcp.auth.configChanged'), '설정이 바뀌어 로그인을 마치지 못했어.');
          }
          mcpSetAuth(id, item => {
            const { lastAuth: _last, ...rest } = item;
            return { ...rest, authGen: generation + 1, lastAuth: { at: new Date().toISOString(), ok: true, issuer: meta.issuer, ...(granted.length ? { scopes: granted.slice(0, 50) } : {}),
              ...(expiresAt !== undefined ? { expiresAt: new Date(expiresAt).toISOString() } : {}) } };
          });
          entry.outcome = { ok: true };
          mcpCloseRelays(id);
        } catch (error) {
          if (cancelled()) { stopped(); return; }
          const text = error instanceof McpOAuthError ? error.message : error instanceof WireError && error.i18n.key === 'wireWork.mcp.auth.configChanged' ? error.message : /* i18n-keep: Legacy fallback rendered via i18n and messageI18n */ '로그인을 마치지 못했어.';
          const textI18n = error instanceof McpOAuthError ? error.i18n : error instanceof WireError && error.i18n.key === 'wireWork.mcp.auth.configChanged' ? error.i18n : wire('wireWork.mcp.auth.loginIncomplete');
          const retryArgs = { reason: wireLocal(textI18n, text, 'ko'), reasonEn: wireLocal(textI18n, text, 'en') };
          entry.outcome = { ok: false, text, ...(textI18n ? { i18n: textI18n } : {}) };
          // Preserve active login state when another sign-in fails. Record only the message.
          mcpSetAuth(id, item => item.lastAuth?.ok && mcpTokenValid(item)
            ? { ...item, lastAuth: { ...item.lastAuth, message: /* i18n-keep: Legacy fallback rendered via messageI18n */ `다시 로그인하지 못했어: ${text} 지금 로그인은 그대로야.`,
              ...(cleanWire(wire('wireMcp.req.retryLoginFailed', retryArgs)) ? { messageI18n: wire('wireMcp.req.retryLoginFailed', retryArgs) } : {}) } }
            : { ...item, lastAuth: { at: new Date().toISOString(), ok: false, message: text, ...(cleanWire(textI18n) ? { messageI18n: textI18n } : {}),
              ...(item.lastAuth?.issuer ? { issuer: item.lastAuth.issuer } : {}), ...(item.lastAuth?.needScopes ? { needScopes: item.lastAuth.needScopes } : {}) } });
        } finally {
          if (mcpLogins.get(id) === entry) mcpLogins.delete(id);
          mcpListenerIdle();
          if (!deps.closing()) deps.changed();
        }
      })();
      entry.done = background;
      // For remote requests return the authorization URL for the remote UI to open. Receive redirects via mcp-login-finish.
      if (!remote) bridge({ kind: 'mcp-oauth-open', url: authorize });
      return { id, url: authorize, redirectUri };
    } catch (error) {
      if (!background && mcpLogins.get(id) === entry) mcpLogins.delete(id);
      mcpListenerIdle();
      deps.changed();
      throw error;
    }
  }

  /** On logout, attempt server revocation according to the preset, clear local tokens and advance the generation. */
  async function mcpLogout(id: string): Promise<Snapshot> {
    const server = mcpServerOf(id);
    if (!server.auth) throw new WireError(wire('wireMcp.req.noOAuth'), '이 서버는 OAuth 로그인을 쓰지 않아.');
    mcpCancelLogin(id);
    const token = mcpTokenOf(server);
    const preset = mcpPreset(server.auth.preset);
    const mode = preset?.revoke ?? 'metadata';
    if (token && mode !== 'local-only') {
      // Use local-only presets for services like Google that disconnect all links for the client. Use metadata revocation only for unshared issuer and client pairs.
      const shared = mcpServers().some(item => item.id !== id && item.auth && mcpTokenOf(item)?.issuer === token.issuer && mcpTokenOf(item)?.clientId === token.clientId);
      // Skip even fixed revocation URLs when another server shares the authorization server and client.
      const endpoint = shared ? undefined : typeof mode === 'object' ? mode.url : token.revocationEndpoint;
      if (endpoint) {
        // Revoke both tokens because refresh token revocation may leave access tokens active under RFC 7009.
        const secret = mcpClientSecretOf(server);
        for (const value of [token.refresh, token.access]) {
          if (value) await revokeToken({ endpoint, token: value, clientId: token.clientId, ...(secret ? { clientSecret: secret } : {}) });
        }
      }
    }
    if (mcpSecrets.has(mcpOAuthSecretKey(id, 'token'))) await storeMcpSecrets({ [mcpOAuthSecretKey(id, 'token')]: '' });
    mcpSetAuth(id, item => {
      const { lastAuth: _last, ...rest } = item;
      return { ...rest, authGen: (item.authGen ?? 0) + 1, lastAuth: { at: new Date().toISOString(), ok: true, message: '로그아웃했어', messageI18n: wire('wireWork.mcp.auth.loggedOut') } };
    });
    mcpCloseRelays(id);
    return deps.snapshot();
  }

  // Call history.

  function mcpCallList(id: string, limit?: number): McpCallList {
    mcpServerOf(id);
    const calls = deps.store.mcpCalls(id, Math.min(100, Math.max(1, limit ?? 50))).map(call => {
      const title = call.sessionId ? deps.session(call.sessionId)?.title.trim() : undefined;
      const noteI18n = call.message ? CALL_NOTES.get(call.message) : undefined;
      const shown = noteI18n ? { ...call, messageI18n: noteI18n } : call;
      return title ? { ...shown, sessionTitle: title } : shown;
    });
    return { serverId: id, calls };
  }

  /** Track the promise for shutdown until it settles. */
  function trackMcp(work: Promise<unknown>): void {
    const settled = work.then(() => undefined, () => undefined);
    mcpPending.add(settled);
    void settled.then(() => mcpPending.delete(settled));
  }

  /** Scan candidates using a directory path. Without a folder scan only user sources. */
  async function scanFolder(folder: string | undefined) {
    return scanMcpImport({ servers: mcpServers(), dataDir: deps.store.directory, ...(folder ? { projectPath: folder } : {}) });
  }

  async function mcpImportScan(projectId?: string): Promise<McpImportCandidates> {
    const projectPath = projectId ? deps.project(projectId)?.path : undefined;
    return (await scanFolder(projectPath)).result;
  }

  function mcpScanFolder(folder: string): Promise<McpImportCandidates> {
    return scanFolder(folder).then(scan => scan.result);
  }

  /** Summarize failed or previously imported entries with human-readable and wire reasons. */
  function importStopped(key: string, name: string, result: 'failed' | 'already', code: McpImportCode, reason: string, reasonI18n: WireText | undefined, server?: McpServerConfig): McpImportOutcome {
    return { key, name, result, code, reason, ...(reasonI18n ? { reasonI18n } : {}), ...(server ? { serverId: server.id, label: server.label } : {}) };
  }

  /**
   * Rescan selected candidate keys and add new servers disabled for all engines. Store values securely as secrets and skip values containing variables.
   * Save, call onCommitted to record the ledger in the same turn, then await secure storage. Mark affected results mcp-secret-failed but keep servers on failure.
   */
  async function importKeys(keys: string[], target: { folder?: string; projectId?: string }, onCommitted?: (results: McpImportOutcome[]) => void): Promise<McpImportOutcome[]> {
    const folder = target.folder ?? (target.projectId ? deps.project(target.projectId)?.path : undefined);
    const { entries } = await scanFolder(folder);
    let list = mcpServers();
    const stored: Record<string, string> = {};
    const results: McpImportOutcome[] = [];
    for (const key of [...new Set(keys)]) {
      const entry = entries.get(key);
      if (!entry) { results.push(importStopped(key, '', 'failed', 'mcp-not-found', '고른 항목을 다시 찾지 못했어.', wire('wireMcp.import.itemNotFound'))); continue; }
      const { source, transport } = entry.candidate;
      if (entry.candidate.refused) { results.push(importStopped(key, source.name, 'failed', 'mcp-refused', '가져올 수 없는 항목이야.', wire('wireMcp.import.refused'))); continue; }
      const same = list.find(item => item.source?.kind === source.kind && item.source.name === source.name && (item.source.path ?? '') === (source.path ?? ''));
      if (same) { results.push(importStopped(key, source.name, 'already', 'mcp-already', '이미 가져온 서버야.', wire('wireMcp.import.alreadyImported'), same)); continue; }
      if (list.length >= MAX_MCP_SERVERS) {
        results.push(importStopped(key, source.name, 'failed', 'mcp-limit', `MCP 서버는 ${MAX_MCP_SERVERS}개까지 둘 수 있어.`, wire('wireMcp.save.serverLimit', { max: MAX_MCP_SERVERS })));
        continue;
      }
      let label = source.name.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '').trim() || 'MCP';
      for (let n = 2; list.some(item => item.label === label); n++) label = `${source.name.slice(0, 34).replace(/[\uD800-\uDBFF]$/, '').trim()} (${n})`;
      const projectScoped = MCP_SOURCES[source.kind].scope === 'project' && !!target.projectId;
      // Represent skipped blank fields as unsaved empty secrets, original empty values as empty plaintext and other values as saved secrets.
      const blank = new Set(entry.blank);
      const fieldsOf = (values: Record<string, string>) => Object.entries(values).map(([name, value]) =>
        !blank.has(name) && value === '' ? { name, value: '', secret: false } : { name, secret: true });
      const input: McpServerInput = { label, enabled: true, transport, scope: projectScoped ? { kind: 'project', projectId: target.projectId! } : { kind: 'all' },
        engines: { claude: false, codex: false, grok: false, agy: false, opencode: false, kiro: false, qwen: false, gemini: false, copilot: false, cursor: false }, defaultPolicy: entry.defaultPolicy,
        env: fieldsOf(entry.env), headers: fieldsOf(entry.headers),
        ...(entry.auth ? { auth: entry.auth } : {}) };
      let prepared: ReturnType<typeof prepareMcpServer>;
      try { prepared = prepareMcpServer(input, { servers: list, projectExists: id => deps.hasProject(id) }, randomUUID); } catch (error) {
        results.push(importStopped(key, source.name, 'failed', 'mcp-invalid', message(error), wireOf(error)));
        continue;
      }
      const overlap = mcpOverlapProblem(prepared.server.slug, folder);
      if (overlap) { results.push(importStopped(key, source.name, 'failed', 'mcp-overlap', overlap.text, overlap.i18n)); continue; }
      const reconnect = entry.candidate.reconnect ?? [];
      prepared.server.source = { ...source, ...(reconnect.length ? { reconnect } : {}) };
      const secretKeys: string[] = [];
      for (const [kind, values] of [['env', entry.env], ['header', entry.headers]] as const) {
        for (const [name, value] of Object.entries(values)) {
          if (value === '') continue;
          const secretKey = mcpSecretKey(prepared.server.id, kind, name);
          stored[secretKey] = value;
          secretKeys.push(secretKey);
        }
      }
      if (entry.clientSecret && prepared.server.auth?.clientId) {
        const secretKey = mcpOAuthSecretKey(prepared.server.id, 'client-secret');
        stored[secretKey] = entry.clientSecret;
        secretKeys.push(secretKey);
      }
      list = [...list, prepared.server];
      results.push({ key, name: source.name, result: 'imported', serverId: prepared.server.id, label: prepared.server.label, ...(secretKeys.length ? { secretKeys } : {}) });
    }
    if (!results.some(item => item.result === 'imported')) return results;
    saveMcpServers(list);
    try { onCommitted?.(results.map(item => ({ ...item }))); } catch (error) {
      deps.reportError(`옮겨 오기 기록을 남기지 못했어: ${message(error)}`, wire('wireMcp.import.ledgerFailed', reasonArgs(error)));
    }
    if (Object.keys(stored).length) {
      try { await storeMcpSecrets(stored); } catch (error) {
        const reason = message(error);
        const reasonI18n = wireOf(error);
        for (const item of results) {
          if (item.result !== 'imported' || !item.secretKeys?.length) continue;
          item.code = 'mcp-secret-failed';
          item.reason = reason;
          if (reasonI18n) item.reasonI18n = reasonI18n;
        }
      }
    }
    return results;
  }

  function mcpImportFolder(keys: string[], folder: string, projectId: string | undefined, onCommitted: (results: McpImportOutcome[]) => void): Promise<McpImportOutcome[]> {
    return importKeys(keys, { folder, ...(projectId ? { projectId } : {}) }, onCommitted);
  }

  /** Settings import throws the first reason if nothing was added and reports any value storage failures. */
  async function mcpImport(keys: string[], projectId?: string): Promise<Snapshot> {
    const results = await importKeys(keys, projectId ? { projectId } : {});
    if (!results.some(item => item.result === 'imported')) {
      const first = results[0];
      if (!first?.reason) throw new WireError(wire('wireMcp.import.none'), '가져올 항목이 없어.');
      const named = first.name ? `${first.name}: ${first.reason}` : first.reason;
      throw new WireError(first.reasonI18n ? (first.name ? wire('wireMcp.import.itemFailed', { name: first.name, ...twoLanguages(first.reasonI18n, first.reason) }) : first.reasonI18n) : wire('wireMcp.import.none'), named);
    }
    for (const item of results) {
      if (item.code !== 'mcp-secret-failed') continue;
      deps.reportError(`${item.name}: ${item.reason ?? ''}`, wire('wireMcp.import.itemFailed', { name: item.name, ...twoLanguages(item.reasonI18n, item.reason ?? '') }));
    }
    return deps.snapshot();
  }

  /** Close all MCP links and child processes for one conversation and remove ownership records. */
  function closeLinks(sessionId: string): void {
    const links = mcpLinks.get(sessionId);
    mcpLinks.delete(sessionId);
    mcpOwners.delete(sessionId);
    for (const link of links?.values() ?? []) link.close();
  }

  /**
   * When an attempt ends or stops, close the identified conversation's links if no engine is retained.
   * Otherwise transfer ownership to retained engine tokens until release. Preserve newer request ownership.
   */
  function endMcp(turnId: string, sessionId?: string): void {
    if (!sessionId || !mcpLinks.has(sessionId)) return;
    const owner = mcpOwners.get(sessionId);
    if (owner?.kind === 'turn' && owner.turnId !== turnId) return;
    const parked = deps.parkedEngines(sessionId);
    if (!parked.length) { closeLinks(sessionId); return; }
    mcpOwners.set(sessionId, { kind: 'parked', tokens: new Set(parked) });
  }

  /** Remove a released engine token only from token-set owners. Close all links when empty. Leave active request owners alone. */
  function releaseMcp(sessionId: string, token: object): void {
    const owner = mcpOwners.get(sessionId);
    if (owner?.kind !== 'parked') return;
    owner.tokens.delete(token);
    if (!owner.tokens.size) closeLinks(sessionId);
  }

  /** Append a progress entry for the next save. */
  function noteMcp(turn: Turn, title: string, status: 'completed' | 'failed' | 'declined' = 'completed', titleI18n?: WireText): void {
    const at = new Date().toISOString();
    const list = activityList(turn);
    if (list.length < ACTIVITY_LIMIT) {
      pushActivity(list, { id: `mcp:${list.length}:${randomUUID().slice(0, 8)}`, kind: 'notice', status, title: redactProviderKeys(title), ...(titleI18n ? { titleI18n } : {}), startedAt: at, completedAt: at });
    } else countDroppedActivity(turn);
    deps.changed();
  }

  /** Log automatically approved MCP calls and count consecutive repeats for the same server and tool like ordinary automatic approvals. */
  function noteMcpAuto(session: Session, turn: Turn, label: string, tool: string): void {
    const at = new Date().toISOString();
    const list = activityList(turn);
    const key = JSON.stringify(['mcp', label, tool]);
    const shownLabel = firstLine(redactProviderKeys(label), 80);
    const shownTool = firstLine(redactProviderKeys(tool), 80);
    const base = `자동 허용 · MCP 서버 ${shownLabel} 도구 ${shownTool}`;
    const last = list[list.length - 1];
    const count = last && deps.toolAutoLines.get(last);
    if (last && count && count.key === key) {
      count.n += 1;
      recountActivity(last, `${base} (${count.n}번)`, at, wire('wireMcp.note.autoAllowedCount', { label: shownLabel, tool: shownTool, count: count.n }));
    } else if (list.length < ACTIVITY_LIMIT) {
      const line: Activity = { id: `tool-auto:${list.length}:${randomUUID().slice(0, 8)}`, kind: 'notice', status: 'completed', title: base,
        titleI18n: wire('wireMcp.note.autoAllowed', { label: shownLabel, tool: shownTool }), startedAt: at, completedAt: at };
      pushActivity(list, line);
      deps.toolAutoLines.set(line, { key, base, n: 1 });
    } else countDroppedActivity(turn);
    deps.changed();
  }

  // mcp_find and mcp_call open server links per conversation on demand without attaching per-server relays to engines.

  /**
   * Return the eligible engine or undefined for temporary chats, setup assistants, shutdown or missing engines. Workers and compaction bypass this path.
   * Request startup only filters memory without reading files, launching servers or fetching schemas.
   */
  function gatewayEngine(session: Session, turn: Turn): EngineId | undefined {
    const engine = turn.execution?.engine;
    if (!engine || session.settingsAssistant || session.temporary || deps.closing()) return undefined;
    return engine;
  }

  /** Freeze mcpOff at request start. Conversation exclusions take effect next request. */
  function gatewayWhere(session: Session, engine: EngineId, mcpOff: readonly string[]): GatewayWhere {
    return { engine, mcpOff, projectId: session.projectId };
  }

  /** Filter servers by enablement, engine, conversation exclusions and scope. Keep candidates with missing secrets and report them on invocation. */
  function gatewayCandidates(session: Session, engine: EngineId, mcpOff: readonly string[]): McpServerConfig[] {
    const where = gatewayWhere(session, engine, mcpOff);
    return mcpServers().filter(item => gatewayReason(item, where) === undefined);
  }

  /**
   * Phone @ suggestions (mcp-mentionable) use gateway criteria. Temporary chats and setup assistants receive empty lists.
   * Filter others via gatewayReason. Match snapshot names and login flags. Omit commands, addresses, secrets and tool lists.
   */
  function mentionable(request: Extract<AppRequest, { kind: 'mcp-mentionable' }>): McpMentionableResult {
    const session = 'sessionId' in request ? deps.session(request.sessionId) : undefined;
    if ('sessionId' in request && !session) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
    const engine: EngineId = session ? session.engine ?? 'codex' : (request as { engine: EngineId }).engine;
    if (session?.temporary || session?.settingsAssistant) return { servers: [] };
    const where = { engine, mcpOff: session?.mcpOff ?? [], projectId: session ? session.projectId : (request as { projectId?: string }).projectId };
    const context = mcpSummaryContext();
    return { servers: mcpServers().filter(item => gatewayReason(item, where) === undefined).map(item => {
      const auth = summarizeMcpServer(item, context).auth;
      return { id: item.id, label: item.label, ...(auth && auth.state !== 'signed-in' && auth.state !== 'signing-in' ? { loginRequired: true as const } : {}) };
    }) };
  }

  /** Return mcp_find and mcp_call unless blocked or without candidates. A request receiving tools owns the conversation links. */
  function gatewayTools(session: Session, turn: Turn): AppTool[] {
    const engine = gatewayEngine(session, turn);
    if (!engine) return [];
    const mcpOff = [...(session.mcpOff ?? [])];
    const candidates = gatewayCandidates(session, engine, mcpOff);
    if (!candidates.length) return [];
    if (mcpLinks.has(session.id)) mcpOwners.set(session.id, { kind: 'turn', turnId: turn.id });
    return gatewayToolDefinitions({ language: deps.engineLanguageOf(session), candidates,
      find: (input, signal) => gatewayFind(session, turn, input, signal, mcpOff),
      call: (input, signal) => gatewayCall(session, turn, input, signal, mcpOff) });
  }

  /** Create server and conversation links lazily. Replace links after server revision, engine or folder changes or another request's failure. Report missing secret names. */
  function linkFor(session: Session, turn: Turn, server: McpServerConfig, engine: EngineId): McpLink | { missing: string[] } {
    const folder = turn.execution!.projectPath;
    let links = mcpLinks.get(session.id);
    const existing = links?.get(server.id);
    if (existing) for (const opened of [...existing.sessions]) if (opened.closed) existing.reset();
    // Refuse existing links with missing secrets. Reuse checks only for missing secrets and build the launch environment only on creation.
    const missing = mcpSecretKeysOf(server).filter(key => !mcpSecrets.has(key));
    if (missing.length) return { missing: missing.map(key => key.slice(key.lastIndexOf('/') + 1)) };
    if (existing && existing.server.revision === server.revision && existing.engine === engine && existing.folder === folder
      && !(existing.failure() !== undefined && existing.failedTurn() !== turn.id)) return existing;
    const launch = mcpLaunch(server, engine, folder);
    if ('missing' in launch) return launch;
    existing?.close();
    if (!links) { links = new Map(); mcpLinks.set(session.id, links); }
    const link = mcpLink(server, engine, folder, launch);
    links.set(server.id, link);
    if (!mcpOwners.has(session.id)) mcpOwners.set(session.id, { kind: 'turn', turnId: turn.id });
    return link;
  }

  /** Each server and conversation link manages connection, tool cache, failures, generation checks and resets. Supply the request for notes at call time. */
  function mcpLink(server: McpServerConfig, engine: EngineId, folder: string | undefined, launch: McpLaunch): McpLink {
    const controller = new AbortController();
    const sessions = new Set<McpSession>();
    let connecting: Promise<McpSession> | undefined;
    let failure: string | undefined;
    let failureKind: McpCallErrorKind = 'connect';
    let failedTurn: string | undefined;
    let listed: Promise<Record<string, unknown>[]> | undefined;
    // Record the auth generation at connection time. Close and reconnect when the server generation changes.
    let connectedGen = server.authGen ?? 0;
    const schemaSeen = new Set<string>();
    const reset = () => {
      const was = connecting;
      // Clear cached schemas after reconnection or generation changes because the server may differ. Require mcp_find again.
      connecting = undefined; listed = undefined; failure = undefined; failedTurn = undefined; schemaSeen.clear();
      if (was) void was.then(opened => { sessions.delete(opened); trackMcp(opened.close()); }, () => undefined);
    };
    const connect = (turn: Turn): Promise<McpSession> => {
      connecting ??= (async () => {
        try {
          const latest = mcpServers().find(item => item.id === server.id) ?? server;
          // Avoid reconnecting after address or login setting changes since request start to protect new tokens. Reconnect with fresh tokens at unchanged addresses.
          if (server.auth) {
            let moved = !latest.auth || latest.transport.kind !== 'http';
            try { if (!moved && launch.transport.kind === 'http' && latest.transport.kind === 'http') moved = canonicalResource(latest.transport.url) !== canonicalResource(launch.transport.url); } catch { moved = true; }
            if (moved || ((latest.authGen ?? 0) !== (server.authGen ?? 0) && latest.revision !== server.revision)) throw new McpConfigChanged();
          }
          connectedGen = latest.authGen ?? 0;
          await mcpPrepareAuth(latest, launch);
          const opening = connectMcp(launch, controller.signal);
          trackMcp(opening);
          const opened = await opening;
          if (controller.signal.aborted) { trackMcp(opened.close()); throw new WireError(wire('wireMcp.call.requestEnded'), '요청이 끝났어.'); }
          sessions.add(opened);
          return opened;
        } catch (error) {
          failedTurn ??= turn.id;
          if (error instanceof McpAuthFailure) { failureKind = 'auth'; mcpAuthFailed(server, error, turn); }
          else if (error instanceof McpConfigChanged) { failureKind = 'connect'; }
          else if (error instanceof McpLoginNeeded) { failureKind = 'auth'; noteMcp(turn, `MCP 서버 ${server.label} 로그인이 풀렸어. 설정에서 다시 로그인해 줘`, 'failed', wire('wireWork.mcp.note.loginLost', { label: server.label })); }
          else failureKind = 'connect';
          const reason = redactProviderKeys(error instanceof McpFailure || error instanceof Error ? error.message : 'unknown').slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
          failure = `MCP 서버 ${server.label} 연결 실패: ${reason}`;
          if (failureKind === 'connect' && !(error instanceof McpConfigChanged)) {
            const drawn = wireReason(error);
            noteMcp(turn, failure, 'failed', wire('wireEngine.mcp.connectFailed', { label: server.label, reason: redactProviderKeys(drawn.reason).slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''), ...{ reasonEn: redactProviderKeys(drawn.reasonEn).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') } }));
          }
          throw new Error(failure);
        }
      })();
      return connecting;
    };
    const tools = (signal: AbortSignal, turn: Turn): Promise<Record<string, unknown>[]> => {
      // Close connections lost during listing, including expired sessions. Preserve connections on request cancellation.
      listed ??= connect(turn).then(opened => opened.tools(signal).catch(error => { if (!signal.aborted && !controller.signal.aborted) reset(); throw error; }));
      listed.catch(() => { listed = undefined; });
      return listed;
    };
    const staleGeneration = () => {
      const latest = mcpServers().find(item => item.id === server.id);
      if (latest && connecting && (latest.authGen ?? 0) !== connectedGen) reset();
    };
    return {
      server, engine, folder, controller, sessions, schemaSeen, reset, connect, tools, staleGeneration,
      failure: () => failure, failureKind: () => failureKind, failedTurn: () => failedTurn, listed: () => listed,
      close: () => {
        controller.abort();
        for (const opened of sessions) trackMcp(opened.close());
        sessions.clear();
      },
    };
  }

  /**
   * Filter definitions by server policy, preserving names and masking OAuth values elsewhere. Return an empty list for failed connections or disabled servers.
   * Exclude tools with registered secrets in their names from discovery and calls because masked names would mismatch policy keys.
   * Mask server OAuth values in model-facing descriptions, titles and schema strings while preserving names.
   */
  async function linkTools(link: McpLink, turn: Turn, signal: AbortSignal): Promise<Record<string, unknown>[]> {
    const server = link.server;
    link.staleGeneration();
    if (link.failure()) return [];
    // Throw on lookup failure to distinguish it from an empty list. Also record connection failures in link.failure().
    const raw = await link.tools(signal, turn);
    const current = mcpServers().find(item => item.id === server.id);
    if (!current || !current.enabled) return [];
    return raw.filter(item => { if (!usableToolName(item.name) || redactProviderKeys(item.name) !== item.name) return false; const verdict = judgeMcpTool(current, item).verdict; return verdict === 'allow' || verdict === 'ask'; })
      .map(item => { const { name, ...rest } = item; return { name, ...scrubOAuth(server.id, rest) }; });
  }

  /**
   * Apply decisions, approval cards, logging and execution to the caller's session and turn using the shared server and conversation link.
   * Return MCP result objects with isError for rejections and failures.
   */
  async function linkCall(link: McpLink, session: Session, turn: Turn, name: string, args: Record<string, unknown>, signal: AbortSignal, mcpOff: readonly string[]): Promise<Record<string, unknown>> {
    const server = link.server;
    const blocked = { content: [{ type: 'text', text: engineText(SERVICE_ENGINE_TEXT.mcpBlocked, deps.engineLanguageOf(session)) }], isError: true };
    const failed = (text: string) => ({ content: [{ type: 'text', text }], isError: true });
    const startedAt = Date.now();
    let inputBytes: number | undefined;
    try { inputBytes = Buffer.byteLength(JSON.stringify(args ?? {})); } catch { inputBytes = undefined; }
    // Log one entry per outcome using app messages only. Omit raw server errors.
    const log = (decision: McpCallDecision, result: McpCallResult, errorKind?: McpCallErrorKind, note?: string) => deps.store.addMcpCall({
      serverId: server.id, sessionId: session.id, turnId: turn.id, tool: redactProviderKeys(name), decision, result, ms: Date.now() - startedAt,
      ...(inputBytes !== undefined ? { inputBytes } : {}), ...(errorKind ? { errorKind } : {}), ...(note ? { message: redactProviderKeys(note) } : {}) });
    link.staleGeneration();
    const earlier = link.failure();
    if (earlier) { log('blocked', 'not-run', link.failureKind(), link.failureKind() === 'auth' ? '로그인이 필요해서 연결하지 못했어.' : '서버에 연결하지 못했어.'); return failed(earlier); }
    if (!usableToolName(name) || redactProviderKeys(name) !== name) { log('blocked', 'not-run', 'denied', '이 도구는 MCP 설정에서 막혀 있어.'); return blocked; }
    let opened: McpSession;
    let raw: Record<string, unknown> | undefined;
    try {
      opened = await link.connect(turn);
      raw = (await link.tools(signal, turn)).find(item => item.name === name);
    } catch (error) {
      const kind: McpCallErrorKind = error instanceof McpAuthFailure ? 'auth' : link.failureKind();
      const failure = link.failure();
      log('blocked', 'not-run', failure ? link.failureKind() : kind, failure && link.failureKind() === 'auth' ? '로그인이 필요해서 연결하지 못했어.' : '서버에 연결하지 못했어.');
      return failed(failure ?? redactProviderKeys(message(error)).slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''));
    }
    const current = mcpServers().find(item => item.id === server.id);
    if (!raw || !current || !current.enabled) { log('blocked', 'not-run', 'denied', '이 도구는 MCP 설정에서 막혀 있어.'); return blocked; }
    const judged = judgeMcpTool(current, raw);
    if (judged.verdict === 'deny' || judged.verdict === 'hidden') { log('blocked', 'not-run', 'denied', '이 도구는 MCP 설정에서 막혀 있어.'); return blocked; }
    const run = async (decision: McpCallDecision) => {
      try {
        const out = scrubOAuth(server.id, await opened.call(name, args, signal));
        const isError = (out as { isError?: unknown } | undefined)?.isError === true;
        log(decision, isError ? 'failed' : 'ok', isError ? 'rpc' : undefined, isError ? '도구가 오류를 돌려줬어.' : undefined);
        return out;
      } catch (error) {
        // Disconnection or cancellation after sending leaves the result unknown. Explicit HTTP and login errors indicate failure.
        if (signal.aborted || link.controller.signal.aborted) log(decision, 'unknown', 'cancelled', '요청이 멈춰서 결과를 확인하지 못했어.');
        else if (error instanceof McpUnknownOutcome) log(decision, 'unknown', 'connect', '연결이 끊겨 결과를 확인하지 못했어.');
        else if (error instanceof McpAuthFailure) { mcpAuthFailed(server, error, turn); log(decision, 'failed', 'auth', error.status === 403 ? (mcpPreset(server.auth?.preset)?.fixedScopes ? '이 연결은 정한 권한만 요청해.' : '권한이 더 필요해.') : '로그인이 풀렸어.'); }
        else log(decision, 'failed', error instanceof McpFailure ? 'connect' : 'rpc', error instanceof McpFailure ? '서버에 연결하지 못했어.' : '도구 호출에 실패했어.');
        // Close broken connections and reconnect on the next explicit call. Never replay failed calls.
        if (!signal.aborted && !link.controller.signal.aborted && (error instanceof McpFailure || error instanceof McpUnknownOutcome)) link.reset();
        return failed(engineText(SERVICE_ENGINE_TEXT.mcpCallFailed, deps.engineLanguageOf(session))(server.label, name, redactProviderKeys(message(error)).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')));
      }
    };
    if (judged.verdict === 'allow') { noteMcpAuto(session, turn, server.label, name); return run('allowed'); }
    if (deps.approvalClosed(session, turn, signal)) { log('refused', 'not-run', 'cancelled', '요청이 끝나서 취소했어.'); return failed(engineText(SERVICE_ENGINE_TEXT.mcpCancelled, deps.engineLanguageOf(session))); }
    const info = toolInfo(raw);
    const input = redactedJson(args).slice(0, 4096).replace(/[\uD800-\uDBFF]$/, '');
    const shownLabel = redactProviderKeys(server.label).slice(0, 40).replace(/[\uD800-\uDBFF]$/, '');
    const shownTool = redactProviderKeys(name).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
    const shownTitle = info?.title ? redactProviderKeys(info.title).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') : '';
    const fields = { kind: 'mcp-tool' as const, cwd: session.projectPath, command: `MCP ${shownLabel} · ${shownTool}`,
      mcp: { serverId: server.id, label: shownLabel, slug: server.slug, tool: shownTool, ...(shownTitle ? { title: shownTitle } : {}),
        ...(info?.readOnly !== undefined ? { readOnly: info.readOnly } : {}), fingerprint: judged.fingerprint, revision: current.revision,
        ...(input ? { input } : {}), ...(judged.changed ? { changed: true as const } : {}),
        ...(info?.destructive === true ? { destructive: true as const } : {}), ...(judged.writeConfirm ? { writeConfirm: true as const } : {}), authGen: current.authGen ?? 0 } };
    try {
      // Show a card for tools requiring write confirmation even when automatic approval criteria match.
      if (autoApproves(session, turn.execution?.approval, deps.consented()) && !judged.writeConfirm) {
        noteMcpAuto(session, turn, server.label, name);
        deps.autoApprove(session, turn, fields);
        return run('auto');
      }
      const opened2 = deps.openApproval(session, turn, signal, fields, `MCP 도구 호출 승인이 필요해 · ${firstLine(shownLabel, 40)} · ${firstLine(shownTool, 60)}`, wire('wireWork.attention.mcpApproval', { label: firstLine(shownLabel, 40), tool: firstLine(shownTool, 60) }));
      const decision = await opened2.decision;
      if (decision !== 'accept' || opened2.approval.status !== 'accepted') {
        log('refused', 'not-run', decision === 'cancel' ? 'cancelled' : 'denied', decision === 'cancel' ? '요청이 끝나서 취소했어.' : '사용자가 거절했어.');
        return failed(engineText(decision === 'cancel' ? SERVICE_ENGINE_TEXT.mcpApprovalCancelled : SERVICE_ENGINE_TEXT.mcpDeclined, deps.engineLanguageOf(session)));
      }
      // Revalidate settings after waiting. Skip execution on changes even with approval.
      const engine = turn.execution?.engine;
      const now = mcpServers().find(item => item.id === server.id);
      // Reuse gatewayReason for enablement, engine and scope because scope changes do not increment revision. Use exclusions frozen at request start.
      const stillOk = !deps.closing() && now !== undefined && engine !== undefined && gatewayReason(now, gatewayWhere(session, engine, mcpOff)) === undefined
        && now.revision === fields.mcp.revision && ['allow', 'ask'].includes(judgeMcpTool(now, raw).verdict);
      if (!stillOk) { log('approved', 'not-run', 'changed', '설정이 바뀌어 실행하지 않았어.'); return failed(engineText(SERVICE_ENGINE_TEXT.mcpConfigChangedNotRun, deps.engineLanguageOf(session))); }
      // Skip execution if login changed after opening the card because the account may differ.
      if ((now.authGen ?? 0) !== fields.mcp.authGen) { log('approved', 'not-run', 'changed', '로그인이 바뀌어 실행하지 않았어.'); return failed(engineText(SERVICE_ENGINE_TEXT.mcpLoginChangedNotRun, deps.engineLanguageOf(session))); }
      // Persist permission only for matching server revision and tool fingerprint. Otherwise allow once. The gateway strips remember from remote responses.
      if (opened2.approval.mcp?.remember === true && opened2.approval.answeredDevice === undefined) {
        const listed = link.listed();
        const latest = listed ? (await listed.catch(() => undefined))?.find(item => item.name === name) : undefined;
        mcpRemember(server.id, name, fields.mcp.revision, fields.mcp.fingerprint, latest ? toolFingerprint(latest) : undefined, turn);
      }
    } catch (error) { log('refused', 'not-run', 'cancelled', '승인을 마치지 못했어.'); return failed(redactProviderKeys(message(error)).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')); }
    return run('approved');
  }

  /** Gateway server selection returns an eligible candidate or a rejection message for the model. */
  function gatewayTarget(session: Session, turn: Turn, reference: string, mcpOff: readonly string[]): { server: McpServerConfig; engine: EngineId } | { refusal: string } {
    const text = engineText(SERVICE_ENGINE_TEXT.mcpGateway, deps.engineLanguageOf(session));
    const engine = gatewayEngine(session, turn);
    if (!engine) return { refusal: text.unavailableNow };
    const server = matchServer(reference, gatewayCandidates(session, engine, mcpOff), mcpServers());
    return server ? { server, engine } : { refusal: text.unknownServer(redactProviderKeys(reference).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')) };
  }

  /** Parse @[name](mcp:id) references only on mcp_find or mcp_call and collect reasons for unavailable servers. References preserve approval rules. */
  function gatewayPins(turn: Turn, where: GatewayWhere): { ids: Set<string>; unavailable: GatewayUnavailablePin[] } {
    const ids = new Set<string>();
    const unavailable: GatewayUnavailablePin[] = [];
    // Include references from accepted or delivered steers stored separately from turn.prompt. Exclude pending and uncertain deliveries.
    for (const id of pinnedServerIds([turn.prompt ?? '', ...(turn.steers ?? []).filter(steer => steer.status === 'accepted' || steer.status === 'delivered').map(steer => steer.text)].join('\n'))) {
      const server = mcpServers().find(item => item.id === id);
      const reason: GatewayReason | undefined = gatewayReason(server, where);
      if (reason === undefined) ids.add(id);
      else unavailable.push({ id, label: server?.label, reason });
    }
    return { ids, unavailable };
  }

  /** Without server, mcp_find lists candidates without launching. Otherwise launch on first use through the conversation link and list tools or the requested tool's full input schema. */
  async function gatewayFind(session: Session, turn: Turn, input: GatewayFindInput, signal: AbortSignal, mcpOff: readonly string[]): Promise<{ text: string; isError?: boolean }> {
    const language = deps.engineLanguageOf(session);
    const text = engineText(SERVICE_ENGINE_TEXT.mcpGateway, language);
    const engine = gatewayEngine(session, turn);
    if (!engine) return { text: text.unavailableNow, isError: true };
    const pins = gatewayPins(turn, gatewayWhere(session, engine, mcpOff));
    const candidates = gatewayCandidates(session, engine, mcpOff);
    if (input.server === undefined) {
      const context = mcpSummaryContext();
      const entries: GatewayServerEntry[] = candidates.map(item => ({ id: item.id, label: item.label, pinned: pins.ids.has(item.id),
        login: summarizeMcpServer(item, context).auth?.state, toolCount: item.lastCheck?.tools.length,
        secretMissing: mcpSecretKeysOf(item).some(key => !mcpSecrets.has(key)) }));
      return { text: serverListText(language, entries, pins.unavailable) };
    }
    const target = gatewayTarget(session, turn, input.server, mcpOff);
    if ('refusal' in target) return { text: target.refusal, isError: true };
    const { server } = target;
    // Skip launching servers requiring login and direct callers to request.mcp-login.
    if (server.auth && !mcpTokenValid(server)) return { text: text.loginNeeded(shownServerLabel(server)), isError: true };
    const link = linkFor(session, turn, server, engine);
    if ('missing' in link) return { text: text.secretMissing(shownServerLabel(server)), isError: true };
    let tools: Record<string, unknown>[];
    try { tools = await linkTools(link, turn, signal); } catch (error) {
      // On listing failure return the connection failure message or a masked 300-character reason instead of an empty tool list.
      return { text: redactProviderKeys(link.failure() ?? message(error)).slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''), isError: true };
    }
    const failure = link.failure();
    if (failure) return { text: redactProviderKeys(failure), isError: true };
    if (input.tool === undefined) return { text: toolListText(language, { id: server.id, label: server.label, pinned: pins.ids.has(server.id) }, tools, input.query) };
    const raw = tools.find(item => item.name === input.tool);
    if (!raw) return { text: text.unknownTool(redactProviderKeys(input.tool).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')), isError: true };
    link.schemaSeen.add(input.tool);
    return { text: toolSchemaText(server, raw) };
  }

  /** Model-facing server name masked and limited to one line of 40 characters. */
  function shownServerLabel(server: McpServerConfig): string {
    return redactProviderKeys(server.label).replace(/\s+/g, ' ').slice(0, 40).replace(/[\uD800-\uDBFF]$/, '');
  }

  /** Require prior mcp_find schema delivery in this conversation before mcp_call. Apply normal policy, approval, logging and execution. */
  async function gatewayCall(session: Session, turn: Turn, input: GatewayCallInput, signal: AbortSignal, mcpOff: readonly string[]): Promise<Record<string, unknown>> {
    const text = engineText(SERVICE_ENGINE_TEXT.mcpGateway, deps.engineLanguageOf(session));
    const target = gatewayTarget(session, turn, input.server, mcpOff);
    if ('refusal' in target) return mcpErrorResult(target.refusal);
    const { server, engine } = target;
    const existing = mcpLinks.get(session.id)?.get(server.id);
    if (!existing || !existing.schemaSeen.has(input.tool)) return mcpErrorResult(text.schemaFirst);
    const link = linkFor(session, turn, server, engine);
    if ('missing' in link) return mcpErrorResult(text.secretMissing(shownServerLabel(server)));
    // Fetch the schema again after a server revision change recreates the link.
    if (!link.schemaSeen.has(input.tool)) return mcpErrorResult(text.schemaFirst);
    return linkCall(link, session, turn, input.tool, input.arguments, signal, mcpOff);
  }

  function mcpRemember(serverId: string, tool: string, revision: number, fingerprint: string, latest: string | undefined, turn: Turn): void {
    const current = mcpServers().find(item => item.id === serverId);
    if (!current || current.revision !== revision || latest !== fingerprint || Object.keys(current.tools).length >= 500) return;
    // Preserve current policy denials even when allow is requested.
    if (Object.prototype.hasOwnProperty.call(current.tools, tool) && current.tools[tool]!.policy === 'deny') return;
    try {
      saveMcpServers(mcpServers().map(item => item.id === serverId ? { ...item, tools: { ...item.tools, [tool]: { policy: 'allow', fingerprint } } } : item), false);
    } catch (error) { noteMcp(turn, `이 도구 앞으로 허용을 저장하지 못해 이번만 허용했어. ${message(error)}`, 'failed', wire('wireWork.mcp.note.allowNotSaved', { reason: message(error) })); }
  }

  /** set-session-mcp changes conversation exclusions only while idle. Active or preparing gateways freeze settings at startup and would diverge from @ suggestions. */
  function setSessionMcp(session: Session, request: Extract<AppRequest, { kind: 'set-session-mcp' }>): Snapshot {
    if (session.temporary) throw new WireError(wire('wireRequests.service.mcpTemporary'), '임시 대화는 앱 MCP 를 쓰지 않아.');
    const current = session.mcpOff ?? [];
    if (current.includes(request.serverId) === request.off) return deps.sessionSnapshot(session.id);
    if (deps.runBusy(session.id)) throw new WireError(wire('wireRequests.service.mcpRunning'));
    if (request.off && !mcpServers().some(item => item.id === request.serverId)) throw new WireError(wire('wireRequests.service.mcpServerMissing'), '이 MCP 서버를 찾지 못했어.');
    if (request.off && current.length >= 64) throw new WireError(wire('wireRequests.service.mcpTooManyOff'), '이 대화에서 끈 MCP 서버가 너무 많아.');
    const list = request.off ? [...current, request.serverId] : current.filter(item => item !== request.serverId);
    const next = { ...session };
    if (list.length) next.mcpOff = list; else delete next.mcpOff;
    deps.saveHead(next);
    if (list.length) session.mcpOff = list; else delete session.mcpOff;
    deps.changed();
    return deps.sessionSnapshot(session.id);
  }

  return {
    setSessionMcp,
    // Methods exposed under their original names for the 18 mcpHandlers entries below.
    setClaudeUserMcp,
    setCodexUserMcp,
    mcpSave,
    mcpDelete,
    mcpSetEnabled,
    mcpSetPolicy,
    mcpGet,
    mentionable,
    mcpTest,
    mcpImportScan,
    mcpImport,
    mcpServerList: mcpServers,
    mcpHasSecret: (key: string): boolean => mcpSecrets.has(key),
    mcpRemove,
    mcpScanFolder,
    mcpImportFolder,
    mcpLogin,
    mcpLoginFinish,
    mcpLoginCancel,
    mcpLogout,
    mcpCallList,
    mcpOAuthPortRequest,

    /** Receive main process secret bundles via acceptMcpSecrets. */
    acceptSecrets: acceptMcpSecrets,
    /** Receive mcp-secret-stored results via acceptMcpSecretStored. */
    acceptSecretStored: acceptMcpSecretStored,
    /** MCP branch of secretStore. */
    storeSecrets: storeMcpSecrets,
    /** Announce live secret keys during initialization. */
    announceSecretKeys: announceMcpSecretKeys,
    /** MCP snapshot summary. */
    view: mcpView,
    /** Configured servers, defaulting to []. */
    servers: mcpServers,
    /** Filter in memory at startup. Return mcp_find and mcp_call or an empty list for blocked requests or no candidates. */
    gatewayTools,
    /** On attempt completion or cancellation, close or transfer the identified conversation's links according to engine retention rules. */
    end: endMcp,
    /** Handle release of a retained engine connection using link ownership rules. */
    release: releaseMcp,

    // The service runs three shutdown steps in order via closeMcp.
    /** Cancel tests and logins, close the callback server and fail pending secret writes. */
    abortForClose(): void {
      for (const test of mcpTests.values()) test.controller.abort();
      for (const login of mcpLogins.values()) login.controller.abort();
      mcpCallback?.server.close();
      for (const finish of [...mcpStoreWaits.values()]) finish(false, '앱을 끝내는 중이야.', wire('wireMcp.req.closing'));
    },

    /** Close links for each conversation. */
    endAttemptsForClose(): void {
      for (const sessionId of [...mcpLinks.keys()]) closeLinks(sessionId);
    },

    /** Collect test, login and tracked promises in order after endAttemptsForClose because closeLinks synchronously adds close promises to mcpPending. Stdio servers still ending are hurried. */
    pendingForClose(): Promise<unknown>[] {
      return [...[...mcpTests.values()].map(test => test.done), ...[...mcpLogins.values()].map(login => login.done), ...mcpPending, ...hurryMcpEnding()];
    },

    /** Wait up to 5 seconds for pendingForClose and extra at shutdown. Clear the timer on completion. */
    async settleForClose(extra: Promise<unknown>[]): Promise<void> {
      const waits = [...this.pendingForClose(), ...extra].map(wait => wait.then(() => undefined, () => undefined));
      if (!waits.length) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(waits), new Promise<void>(resolve => { timer = setTimeout(resolve, 5000); })]);
      if (timer) clearTimeout(timer);
    },
  };
}

export type McpRequests = ReturnType<typeof createMcpRequests>;

export type McpKind = 'set-claude-user-mcp' | 'set-codex-user-mcp' | 'mcp-save' | 'mcp-delete' | 'mcp-set-enabled' | 'mcp-set-policy'
  | 'mcp-get' | 'mcp-test' | 'mcp-import-scan' | 'mcp-import' | 'mcp-login' | 'mcp-login-finish' | 'mcp-login-cancel' | 'mcp-logout' | 'mcp-calls' | 'mcp-oauth-port' | 'mcp-mentionable';

/** MCP handlers preserve handleRequestCore behavior and synchronous returns. The service handles secret-store because it also covers connected accounts. */
export function mcpHandlers(m: McpRequests): AppRequestHandlers<McpKind> {
  return {
    'set-claude-user-mcp': request => m.setClaudeUserMcp(request.enabled),
    'set-codex-user-mcp': request => m.setCodexUserMcp(request.enabled),
    'mcp-save': request => m.mcpSave(request.server),
    'mcp-delete': request => m.mcpDelete(request.id),
    'mcp-set-enabled': request => m.mcpSetEnabled(request.id, request.enabled),
    'mcp-set-policy': request => m.mcpSetPolicy(request),
    'mcp-get': request => m.mcpGet(request.id),
    'mcp-test': request => m.mcpTest(request.id),
    'mcp-import-scan': request => m.mcpImportScan(request.projectId),
    'mcp-import': request => m.mcpImport(request.keys, request.projectId),
    'mcp-login': (request, remote) => m.mcpLogin(request.id, remote, request.language),
    'mcp-login-finish': request => m.mcpLoginFinish(request.id, request.url),
    'mcp-login-cancel': request => m.mcpLoginCancel(request.id),
    'mcp-logout': request => m.mcpLogout(request.id),
    'mcp-calls': request => m.mcpCallList(request.id, request.limit),
    'mcp-oauth-port': request => m.mcpOAuthPortRequest(request.change === true),
    'mcp-mentionable': request => m.mentionable(request),
  };
}
