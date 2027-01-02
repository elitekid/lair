// Account name, credit and reset credit request types. See src/backend/requests/accounts.ts and reset-credit.ts for handling.
import type { EngineId } from '../core-types';
import type { LocalServerFound, LocalServerRequest, LocalServerState } from './local-server';
export type { LocalServerFound, LocalServerState };

export type AccountCreditRequest =
  | LocalServerRequest
  /** Rename an account. 'default' refers to the engine login alias. Keep credentials, ID and folder unchanged. */
  | { kind: 'account-rename'; engine: EngineId; account: 'default' | string; name: string }
  /** Toggle credit use after the account reaches its limit (Codex only). AI must obtain user confirmation by card to enable this regardless of approval mode. Returns Snapshot. */
  | { kind: 'account-credit-use'; engine: EngineId; account: 'default' | string; on: boolean }
  /** Use one Codex limit reset for this account now. This is irreversible. AI must obtain user confirmation by card regardless of approval mode. An unknown outcome does not establish that the reset was used. */
  | { kind: 'account-reset-credit'; engine: EngineId; account: 'default' | string }
  /**
   * Register a model from a running local server such as Ollama on the execution host as a linked Claude, Codex or Grok account and make it primary for the chat. The app never starts or stops the server.
   * baseUrl defaults to http://localhost:11434. Reuse a linked account with the same engine and URL, adding the model if missing. With sessionId, change that chat's engine, account and model. Otherwise only register the account. With account, use only that engine's specified local account, ignore baseUrl and name, and check models at the saved URL. Reject missing or nonlocal accounts as unknown. Always require a user confirmation card. Returns Snapshot.
   */
  | { kind: 'local-model-connect'; engine: 'claude' | 'codex' | 'grok'; baseUrl?: string; model: string; name?: string; sessionId?: string; account?: string }
  /**
   * Discover running local model servers on the execution host and read model names per server without starting, stopping or saving servers.
   * Omit baseUrls to check known http://localhost:<port> addresses concurrently and return only servers reporting a model list, even an empty one. Otherwise check only the supplied URLs (up to LOCAL_SCAN_MAX_URLS), placing responders with lists in servers and reachable addresses without lists in failed. Returns LocalModelScanResult.
   * Use exact to check saved account URLs. Query and return the address unchanged, preserving trailing /v1.
   */
  | { kind: 'local-model-scan'; engine: 'claude' | 'codex' | 'grok'; baseUrls?: string[]; exact?: true };

/** Infer local model product solely from the port via shared/local-model-ports.ts. Omit if unknown. */
export type LocalProduct = 'ollama' | 'lmstudio' | 'llamacpp' | 'vllm' | 'jan' | 'sglang' | 'koboldcpp' | 'tgwebui' | 'lemonade';

export interface ProviderModelsResult { models: string[] }

/** local-model-scan result type. */
export interface LocalModelScanResult { servers: { baseUrl: string; product?: LocalProduct; models: string[] }[]; failed?: string[] }
