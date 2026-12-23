import type { WireText } from './i18n/wire';
import type { AcpEngineId } from './core-types';

/**
 * The app connects directly to registered MCP servers as a client. Engines receive only a per-request
 * relay address on 127.0.0.1. Secrets reside only in main process secure storage (mcp-secrets.json) and runtime memory.
 */
export type McpPolicy = 'allow' | 'ask' | 'deny';
export type McpDefaultPolicy = McpPolicy;
/** Engines supporting app tools. ACP IDs use AcpEngineId from core-types. Missing stored keys default to false. */
export type McpEngineSet = Record<'claude' | 'codex' | 'grok' | 'agy' | AcpEngineId, boolean>;
export type McpScope = { kind: 'all' } | { kind: 'project'; projectId: string };
/** Environment variable or header. For secrets, omit value and use hasSecret to indicate storage. */
export interface McpField { name: string; value?: string; secret: boolean; hasSecret?: boolean }
export type McpTransport = { kind: 'stdio'; command: string; args: string[]; cwd?: string } | { kind: 'http'; url: string };
/** Tool received during testing or relay. fingerprint hashes the name, description, input schema and annotations into a short digest. */
export interface McpToolInfo { name: string; title?: string; description?: string; readOnly?: boolean; destructive?: boolean; fingerprint: string }
/** Per-tool policy. Bind allow to the current fingerprint and revert to ask when it changes. */
export interface McpToolRule { policy: McpPolicy; fingerprint?: string }
/** Latest app test. Failure stages are start (launch or open URL), connect (initialization response) and list (tool listing). */
export interface McpCheck { at: string; ok: boolean; stage: 'start' | 'connect' | 'list'; message?: string; messageI18n?: WireText; revision: number; tools: McpToolInfo[] }
/** Import source scopes. src/renderer/mcp-import-row.ts supplies tool names and src/backend/mcp-import-sources.ts handles locations and field parsing. */
export const MCP_SOURCES = {
  'claude-user': { scope: 'user' },
  'claude-project': { scope: 'project' },
  'codex-user': { scope: 'user' },
  'cursor-user': { scope: 'user' },
  'cursor-project': { scope: 'project' },
  'windsurf-user': { scope: 'user' },
  'devin-user': { scope: 'user' },
  'devin-project': { scope: 'project' },
  'gemini-user': { scope: 'user' },
  'gemini-project': { scope: 'project' },
  'copilot-user': { scope: 'user' },
  'copilot-project': { scope: 'project' },
  'vscode-user': { scope: 'user' },
  'vscode-project': { scope: 'project' },
  'cline-user': { scope: 'user' },
  'roo-user': { scope: 'user' },
  'roo-project': { scope: 'project' },
  'claude-desktop': { scope: 'user' },
  'opencode-user': { scope: 'user' },
  'opencode-project': { scope: 'project' },
  'qwen-user': { scope: 'user' },
  'qwen-project': { scope: 'project' },
  'kiro-user': { scope: 'user' },
  'kiro-project': { scope: 'project' },
  'agy-user': { scope: 'user' },
  'agy-project': { scope: 'project' },
} as const satisfies Record<string, { scope: 'user' | 'project' }>;
export type McpSourceKind = keyof typeof MCP_SOURCES;
/** Manual steps after import include OAuth login, input variables, envFile, variables in values or commands/arguments/folders, file references and the Codex header helper. */
export type McpImportReconnect = 'oauth' | 'input' | 'env-file' | 'variable' | 'command-variable' | 'file-ref' | 'helper';
/** Import blockers include legacy SSE, URLs with parameters or variables, and malformed fields or missing commands/URLs. */
export type McpImportRefused = 'sse' | 'url' | 'shape';
/** Warnings cover uncertain transport or login, disabled sources, omitted auto-allow rules or tool lists, possible argument secrets, repository-defined commands and duplicate connections. */
export type McpImportNote = 'transport-unknown' | 'login-unknown' | 'origin-off' | 'policy-dropped' | 'arg-secret' | 'project-file' | 'same-server';
/** Import source used to warn about duplicate native engine connections. reconnect lists outstanding reconnection reasons. */
export interface McpSource { kind: McpSourceKind; name: string; path?: string; reconnect?: McpImportReconnect[] }
/**
 * Remote MCP OAuth stores tokens, client secrets and dynamic registration results only under secret keys
 * `<server id>/oauth/<token|client|client-secret>`. The fields here contain no secrets.
 */
/** linear, linear-write, atlassian and atlassian-write use fixedScopes to restrict login to preset scopes. */
export type McpPresetId = 'gmail' | 'google-drive' | 'google-calendar' | 'slack' | 'notion' | 'linear' | 'linear-write' | 'atlassian' | 'atlassian-write' | 'google-docs' | 'google-sheets' | 'google-slides' | 'google-chat' | 'sentry' | 'supabase' | 'todoist' | 'cloudflare' | 'webflow';
export interface McpOAuthConfig {
  /** User-created client ID for services without dynamic registration, such as Google and Slack. Omit to use DCR. */
  clientId?: string;
  /** mcp-get reports whether the supplied client secret is stored at `<id>/oauth/client-secret`. */
  hasClientSecret?: boolean;
  /** Initial scope. Server hints from a 401 response or metadata take precedence. */
  scopes?: string[];
  /** Redirect host. Defaults to 127.0.0.1. Google and Slack presets use localhost. */
  redirectHost?: '127.0.0.1' | 'localhost';
  preset?: McpPresetId;
  /** Authorization server issuer to use without protected resource metadata (presets only). */
  authServer?: string;
}
/** Nonsecret result of the last login, refresh or logout. needScopes adds scopes learned from 403 insufficient_scope to the next login. */
export interface McpAuthRecord { at: string; ok: boolean; message?: string; messageI18n?: WireText; issuer?: string; scopes?: string[]; expiresAt?: string; needScopes?: string[] }
export type McpAuthState = 'signed-out' | 'signing-in' | 'signed-in' | 'needs-login';
/** Snapshot login status excludes tokens, client details and login URLs. */
export interface McpAuthSummary { state: McpAuthState; issuerHost?: string; expiresAt?: string; message?: string; messageI18n?: WireText; needScopes?: string[]; at?: string }
/** mcp-login returns authorization and redirect URLs for copying if the browser fails to open. Snapshot auth signals completion. */
export interface McpLoginStart { id: string; url: string; redirectUri: string }
/** Call log entry. Exclude raw input, output and server errors. */
export type McpCallDecision = 'allowed' | 'auto' | 'approved' | 'refused' | 'blocked';
export type McpCallResult = 'not-run' | 'ok' | 'failed' | 'unknown';
export type McpCallErrorKind = 'auth' | 'connect' | 'rpc' | 'timeout' | 'denied' | 'cancelled' | 'changed';
export interface McpCallRecord {
  seq: number; at: string; serverId: string; tool: string;
  sessionId?: string; turnId?: string;
  /** Current conversation title, omitted for deleted conversations. */
  sessionTitle?: string;
  decision: McpCallDecision; result: McpCallResult;
  ms?: number; inputBytes?: number;
  errorKind?: McpCallErrorKind;
  /** Only app-defined messages. Exclude raw server errors. */
  message?: string;
  /** Wire text for message, looked up on read because storage retains only the sentence. */
  messageI18n?: WireText;
}
export interface McpCallList { serverId: string; calls: McpCallRecord[] }
/** Full mcp-get settings for the local Lair editor only. Exclude from remote responses and snapshots. */
export interface McpServerConfig {
  id: string;
  /** User-defined name, unique within the list and limited to 40 characters. Renaming preserves slug, secrets and policies. */
  label: string;
  /** Engine name lair_<slug> is fixed at creation. Slugs match [a-z0-9_]{1,24} and exclude __ and 'app'. */
  slug: string;
  enabled: boolean;
  /** Increment on command, URL, working directory, environment or header changes. Bind approval cards and tests to this revision. */
  revision: number;
  transport: McpTransport;
  env: McpField[];
  headers: McpField[];
  scope: McpScope;
  engines: McpEngineSet;
  defaultPolicy: McpDefaultPolicy;
  tools: Record<string, McpToolRule>;
  lastCheck?: McpCheck;
  source?: McpSource;
  /** HTTP OAuth settings preclude user Authorization headers. Changes leave revision intact. */
  auth?: McpOAuthConfig;
  /** Auth generation defaults to 0. Increment on login success, logout or auth/URL changes. Automatic refresh preserves it. */
  authGen?: number;
  lastAuth?: McpAuthRecord;
  /** Ask before writes even in full-access conversations. Enabled for app connection presets. */
  confirmWrites?: true;
  /** Once saved with any engine enabled, keep this flag set to determine import undo eligibility. */
  engineApplied?: true;
}
/** Snapshot summary excludes commands, arguments, URLs, environment and headers. needsSecret indicates a missing secret value. */
export interface McpServerSummary {
  id: string; label: string; slug: string; enabled: boolean; revision: number;
  transportKind: 'stdio' | 'http';
  scope: McpScope;
  /** Project name for project scope, omitted if the project is gone. */
  scopeLabel?: string;
  engines: McpEngineSet;
  defaultPolicy: McpDefaultPolicy;
  tools: Record<string, McpToolRule>;
  lastCheck?: McpCheck;
  needsSecret: boolean;
  source?: McpSource;
  /** One-line warning about possible duplicate connections through native engine settings. */
  duplicateNote?: string;
  duplicateNoteI18n?: WireText;
  /** OAuth servers only. */
  auth?: McpAuthSummary;
  preset?: McpPresetId;
  confirmWrites?: true;
}
export interface McpView {
  servers: McpServerSummary[];
  /** Include MCP servers from ~/.codex/config.toml in Codex chats by default. Claude uses claudeUserMcp. */
  codexUserMcp: boolean;
  /** Block secret saves when secure storage is unavailable. Applies only to the local Lair UI. */
  secretsAvailable?: boolean;
  /** Fixed local Lair OAuth redirect port, assigned on the first mcp-oauth-port request or login. */
  oauthPort?: number;
}
/** Save payload. Omit id to create a server. Send secrets, including the client secret, separately through mcpSecret. */
export interface McpServerInput {
  id?: string; label: string; slug?: string; enabled: boolean;
  transport: McpTransport;
  env: Array<{ name: string; value?: string; secret: boolean }>;
  headers: Array<{ name: string; value?: string; secret: boolean }>;
  scope: McpScope; engines: McpEngineSet; defaultPolicy: McpDefaultPolicy;
  /** Omit (undefined) to keep the current value or pass null to disable OAuth. Ignore hasClientSecret. */
  auth?: Omit<McpOAuthConfig, 'hasClientSecret'> | null;
  /** Omit to keep the current value. */
  confirmWrites?: boolean;
}
/** Import candidate exposing names only. Store all imported values as secrets. */
export interface McpImportCandidate { key: string; source: McpSource; transport: McpTransport; envNames: string[]; headerNames: string[]; conflict?: string;
  /** One entry per sentence in conflict, which joins them with spaces. */
  conflictI18n?: WireText[];
  /** If present, disable the import checkbox and select a message by reason. */
  refused?: McpImportRefused;
  /** Subset of envNames and headerNames requiring reentry because values were omitted. */
  blankNames?: string[];
  reconnect?: McpImportReconnect[];
  notes?: McpImportNote[];
  /** Already imported from this source. Disable the checkbox. */
  imported?: true;
}
/** Per-item import result. The UI selects text by code. Reserve the validator's reason for human readers. */
export type McpImportCode = 'mcp-already' | 'mcp-limit' | 'mcp-overlap' | 'mcp-invalid' | 'mcp-refused' | 'mcp-not-found' | 'mcp-secret-failed';
export interface McpImportOutcome {
  key: string;
  /** Source server name. */
  name: string;
  result: 'imported' | 'already' | 'failed';
  code?: McpImportCode;
  reason?: string;
  reasonI18n?: WireText;
  /** Lair server for imported or already. */
  serverId?: string;
  label?: string;
  /** Keys of secrets populated this time, without values. */
  secretKeys?: string[];
}
/** problemsI18n follows problems in order, one entry per field. */
export interface McpImportCandidates { candidates: McpImportCandidate[]; problems: string[]; problemsI18n?: WireText[] }
/** Main to backend. Full MCP secret set keyed by `<serverId>/<env|header>/<name>` or `<serverId>/oauth/<token|client|client-secret>`. */
export interface McpSecretsMessage { kind: 'mcp-secrets'; secrets: Record<string, string> }
/** Backend to main. Delete ciphertext for unlisted keys. Always include all three OAuth keys for OAuth servers, even without values. */
export interface McpSecretKeysMessage { kind: 'mcp-secret-keys'; keys: string[] }
/**
 * Backend asks main to store imported secrets or OAuth tokens. An empty string deletes the key. Main resends the full McpSecretsMessage after saving,
 * then sends McpSecretStoredMessage if id is present. Without secure storage, skip saving and return ok false.
 */
export interface McpSecretStoreMessage { kind: 'mcp-secret-store'; entries: Record<string, string>; id?: string }
/** Main reports storage results to the backend. Any failure sets ok to false. */
export interface McpSecretStoredMessage { kind: 'mcp-secret-stored'; id: string; ok: boolean; error?: string }
/** Backend asks main to open the pending authorization URL in the default browser. Main accepts only HTTPS or loopback HTTP. */
export interface McpOAuthOpenMessage { kind: 'mcp-oauth-open'; url: string }
