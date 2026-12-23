// Register a local model such as Ollama as a connected account and make it primary for the conversation.
// Check the server, reuse or create an account matching engine and address, then switch engine, account and model via injected functions.
// Leave server lifecycle, downloads, keys, login, deletion and default account settings untouched.
import { WireError, wire } from '../../shared/i18n/wire';
import type { AppRequest, EngineAccount, EngineId, ProviderConfig, Session, Snapshot } from '../../shared/contracts';
import type { EngineEnabled } from '../../shared/engine-release-data';
import { accountName } from '../accounts';
import { assertEngineOn } from '../engine-switch';
import { LOCAL_SCAN_PORTS, grokModelId, normalizeLocalUrl } from '../provider-accounts';
import { listModels, probeServers, unreachable } from './local-model-scan';
import { assertTemporaryEngine } from './session-model';

/** Number of example server model names in rejection messages. */
const SAMPLE_MODELS = 5;
/** Host length in generated account names. Reserve space for numeric suffixes within 40 characters. */
const NAME_HOST_MAX = 28;

/** Conversation callbacks for engine enablement, work rejection, lookup and model switching. */
export interface LocalModelMainDeps {
  engineEnabled(): EngineEnabled;
  /** Reject unsaved history or pending restarts as for conversation model changes. */
  refuseNewWork(): void;
  session(id: string): Session | undefined;
  setSessionModel(session: Session, request: Extract<AppRequest, { kind: 'set-session-model' }>): Snapshot;
}

export interface LocalModelConnectDeps extends LocalModelMainDeps {
  /** Reject installation, unsupported additional accounts and server edition as for account creation. */
  assertEngine(engine: EngineId): void;
  /** Additional accounts for this engine. */
  accounts(engine: EngineId): EngineAccount[];
  /** Standard account creation with name and count validation. */
  create(engine: EngineId, name: string, provider: ProviderConfig): Promise<Snapshot>;
  /** Standard connected account model updates with count and name validation. */
  setModels(accountId: string, models: string[]): Snapshot;
  snapshot(): Snapshot;
}

export async function connectLocalModel(deps: LocalModelConnectDeps, request: Extract<AppRequest, { kind: 'local-model-connect' }>): Promise<Snapshot> {
  const { engine, model } = request;
  deps.assertEngine(engine);
  assertEngineOn(engine, deps.engineEnabled());
  // Check only the supplied address or discover known ports. Report normalization failures before conversation checks.
  // An account ID selects its stored address regardless of the supplied address.
  const parsed = request.baseUrl === undefined || request.account !== undefined ? undefined : normalizeLocalUrl(request.baseUrl);
  if (parsed && 'error' in parsed) throw new WireError(parsed.errorI18n, parsed.error);
  const byId = (): EngineAccount | undefined => {
    if (request.account === undefined) return undefined;
    const own = deps.accounts(engine).find(item => item.id === request.account && item.provider?.kind === 'local' && Boolean(item.provider.baseUrl));
    if (!own) throw new WireError(wire('wireEngine.account.notFound'), '계정을 찾을 수 없어. 목록을 다시 확인해 줘.');
    return own;
  };
  // Check missing conversations, work restrictions and temporary engine restrictions before writing to avoid orphan accounts.
  const findSession = (): Session | undefined => {
    if (request.sessionId === undefined) return undefined;
    const found = deps.session(request.sessionId);
    if (!found) throw new WireError(wire('wireDoor.refuse.sessionNotFound'), '대화를 찾을 수 없어.');
    deps.refuseNewWork();
    assertTemporaryEngine(found, engine);
    return found;
  };
  findSession();
  const chosen = byId();

  const baseUrl = chosen ? await checkAddress(engine, model, chosen.provider!.baseUrl!) : parsed ? await checkAddress(engine, model, parsed.url) : await scanPorts(engine, model);
  // Recheck for conversation changes or deletion after waiting for the server and before writing accounts.
  findSession();
  byId();

  // Use only the specified account ID if supplied. Otherwise reuse a local account matching engine and address and add any missing model.
  const same = (account: EngineAccount): boolean => account.provider?.kind === 'local' && account.provider.baseUrl === baseUrl;
  const before = deps.accounts(engine);
  const found = request.account !== undefined ? byId() : before.find(same);
  if (found && !found.provider!.models.includes(model)) deps.setModels(found.id, [...found.provider!.models, model]);
  // Normalize names consistently for creation and lookup. Pass invalid names through for creation to reject.
  const name = found ? undefined : request.name !== undefined ? accountName(request.name) ?? request.name : defaultName(baseUrl, before);
  if (name !== undefined) await deps.create(engine, name, { kind: 'local', baseUrl, models: [model], needsKey: false });
  // Find the created account by name and model to avoid selecting another concurrent creation with the same name.
  const account = found ?? deps.accounts(engine).find(item => same(item) && item.name.toLowerCase() === name!.toLowerCase() && item.provider!.models.includes(model));
  if (!account) throw new WireError(wire('wireEngine.account.notFound'), '계정을 찾을 수 없어. 목록을 다시 확인해 줘.');
  // Refresh the conversation immediately before switching because account creation also awaits I/O.
  const session = findSession();
  if (!session) return deps.snapshot();
  // Match UI selection values from providerModelIds. Use model IDs for Grok and names elsewhere.
  return deps.setSessionModel(session, { kind: 'set-session-model', sessionId: session.id, engine, account: account.id, model: engine === 'grok' ? grokModelId(model) : model });
}

/** Check the requested model at the endpoint. Explain startup if unreachable or list sample names if the model is missing. */
async function checkAddress(engine: EngineId, model: string, baseUrl: string): Promise<string> {
  let listed: string[];
  try { listed = await listModels(engine, baseUrl); } catch (error) {
    if (unreachable(error)) throw new WireError(wire('wireEngine.localConnect.serverDown', { url: baseUrl }), `로컬 서버에 닿지 않습니다(${baseUrl}). 그 컴퓨터에서 서버를 먼저 켜야 합니다. 앱은 서버를 켜거나 끄지 않습니다.`);
    throw error;
  }
  if (!listed.includes(model)) throw new WireError(wire('wireEngine.localConnect.modelMissing', { model, sample: listed.slice(0, SAMPLE_MODELS).join(', ') }));
  return baseUrl;
}

/**
 * Check known local ports concurrently and return the first server in port order advertising the model.
 * Responses alone cannot identify products sharing ports like 8080. Return noServer without lists or per-server names if the model is missing.
 */
async function scanPorts(engine: EngineId, model: string): Promise<string> {
  const reached = await probeServers(engine, LOCAL_SCAN_PORTS.map(port => `http://localhost:${port}`));
  const hit = reached.find(item => item.models.includes(model));
  if (hit) return hit.url;
  const ports = LOCAL_SCAN_PORTS.join(', ');
  if (!reached.length) throw new WireError(wire('wireEngine.localConnect.noServer', { ports }), `이 컴퓨터의 로컬 서버 포트(${ports})에서 모델 목록을 내는 서버를 찾지 못했습니다. 서버를 켠 뒤 다시 하거나 baseUrl 로 주소를 적으세요. 앱은 서버를 켜거나 끄지 않습니다.`);
  const sample = reached.map(item => `${new URL(item.url).host}: ${item.models.slice(0, SAMPLE_MODELS).join(', ')}`).join(' / ');
  throw new WireError(wire('wireEngine.localConnect.modelMissing', { model, sample }));
}

/** Generate a unique default name with numeric suffixes for collisions within an engine. */
function defaultName(baseUrl: string, accounts: readonly EngineAccount[]): string {
  let host = baseUrl;
  try { host = new URL(baseUrl).host; } catch { /* normalizeProviderUrl already validated this. */ }
  const base = `Local · ${[...host].slice(0, NAME_HOST_MAX).join('')}`;
  const taken = new Set(accounts.map(account => account.name.toLowerCase()));
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} ${n}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}
