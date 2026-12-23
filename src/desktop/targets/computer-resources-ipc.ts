import { wireLocal, wireOf } from '../../shared/i18n/wire';
import { SYSTEM_RESOURCES_LIMITS, type ComputerResourcesFailCode, type SystemResourcesRequest } from '../../shared/requests/system-resources';
import type { IpcRegister } from '../ipc-register';
import type { AiComputerRoute } from './ai-computer-route';
import type { SendToLocal } from './send-to-local';

/**
 * lair:computer-resources handles the status bar resource popover.
 * For { hostId, request }, route 'local' through send-to-local request even when viewing another computer.
 * Route registered computers through ai-computer-route call to lair:request like AI and send dialogs. Use only existing connections.
 * Return {ok:false, code, message} on failure so the window marks the row disconnected.
 */
export interface ComputerResourcesDeps {
  handle: IpcRegister['handle'];
  route: Pick<AiComputerRoute, 'call'>;
  /** Read the host display name from connection state or use the ID without reading files or lists. */
  hostName(hostId: string): string;
  /** Local backend route bound later by main.ts or null if absent. */
  local(): SendToLocal | null;
  /** Whether the connection permits changes. Include in successful reads so read-only views can hide controls. */
  mayChange(hostId: string): boolean;
}

/** Allow resource reads, cleanup, model unloading and stopping requests or delegations for the row. The destination gateway checks permissions. */
export type ComputerResourcesRequest = SystemResourcesRequest | { kind: 'stop'; sessionId: string } | { kind: 'stop-delegation'; sessionId: string; delegationId: string };

/** Only successful remote system-resources reads include canChange. Absence means unknown. Local changes are always allowed. */
export type ComputerResourcesReply = { ok: true; value: unknown; canChange?: boolean } | { ok: false; code: ComputerResourcesFailCode; message: string };

/** Response timeout in ms before marking a row disconnected. Allow more than the remote PowerShell limit (8 seconds) and cleanup time. */
export const COMPUTER_RESOURCES_TIMEOUT_MS = 12_000;
const { modelMax: MODEL_MAX, baseUrlMax: URL_MAX, idMax: ID_MAX } = SYSTEM_RESOURCES_LIMITS;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= ID_MAX;

class Refused extends Error {
  constructor(readonly code: ComputerResourcesFailCode) { super(code); }
}

/** Map AiComputerFailCode and guest connection codes to five UI values. Default to unavailable. */
const CODE_MAP: Readonly<Record<string, ComputerResourcesFailCode>> = {
  'computer-not-found': 'not-connected', 'computer-disconnected': 'not-connected', 'computer-version-mismatch': 'unavailable',
  'remote-denied': 'refused', 'view-only': 'refused', unconfirmed: 'timeout', timeout: 'timeout', invalid: 'bad-request',
};

/** Validate allowed kinds and field shapes. Return a fresh object with only validated fields or null. */
function parseRequest(value: unknown): ComputerResourcesRequest | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'stop') return isId(value.sessionId) ? { kind: 'stop', sessionId: value.sessionId } : null;
  if (value.kind === 'stop-delegation') return isId(value.sessionId) && isId(value.delegationId) ? { kind: 'stop-delegation', sessionId: value.sessionId, delegationId: value.delegationId } : null;
  if (value.kind === 'system-resources') {
    const { detail, cached, hardwareTag } = value;
    if ((detail !== undefined && detail !== true) || (cached !== undefined && cached !== true)) return null;
    if (hardwareTag !== undefined && (typeof hardwareTag !== 'string' || hardwareTag.length > SYSTEM_RESOURCES_LIMITS.hardwareTagMax)) return null;
    return { kind: 'system-resources', detail, cached, hardwareTag };
  }
  if (value.kind === 'system-resources-cleanup') return { kind: 'system-resources-cleanup' };
  if (value.kind === 'local-model-unload') {
    if (value.provider !== 'ollama') return null;
    if (typeof value.model !== 'string' || !value.model || value.model.length > MODEL_MAX) return null;
    if (value.baseUrl !== undefined && (typeof value.baseUrl !== 'string' || !value.baseUrl || value.baseUrl.length > URL_MAX)) return null;
    return { kind: 'local-model-unload', provider: 'ollama', model: value.model, ...(typeof value.baseUrl === 'string' ? { baseUrl: value.baseUrl } : {}) };
  }
  return null;
}

/** Return an unregister function. */
export function registerComputerResourcesIpc(deps: ComputerResourcesDeps): () => void {
  /** Always clear the timer after waiting. Reads and changes both yield timeout with the same unknown outcome message. */
  function withTimeout<T>(run: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Refused('timeout')), COMPUTER_RESOURCES_TIMEOUT_MS);
    });
    return Promise.race([run, limit]).finally(() => { if (timer) clearTimeout(timer); });
  }

  async function send(hostId: string, request: ComputerResourcesRequest): Promise<unknown> {
    const mutate = request.kind !== 'system-resources';
    if (hostId === 'local') {
      const local = deps.local();
      if (!local) throw new Refused('not-connected');
      return withTimeout(local.request(request));
    }
    // Look up the host ID directly without reading lists or files. route.call throws computer-disconnected without a current connection.
    return withTimeout(deps.route.call({ hostId, name: deps.hostName(hostId) }, 'lair:request', [request], mutate));
  }

  async function reply(input: unknown): Promise<ComputerResourcesReply> {
    try {
      const body = isRecord(input) ? input : {};
      const request = parseRequest(body.request);
      if (typeof body.hostId !== 'string' || !body.hostId || body.hostId.length > ID_MAX || !request) throw new Refused('bad-request');
      const value = await send(body.hostId, request);
      // Check permissions when the remote read returns so the next read reflects restored access.
      if (body.hostId !== 'local' && request.kind === 'system-resources') return { ok: true, value, canChange: deps.mayChange(body.hostId) };
      return { ok: true, value };
    } catch (error) {
      const raw = error instanceof Refused ? error.code
        : isRecord(error) && typeof error.appActionCode === 'string' ? error.appActionCode
          : isRecord(error) && typeof error.code === 'string' ? error.code : '';
      const code = error instanceof Refused ? error.code : CODE_MAP[raw] ?? 'unavailable';
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, code, message: wireLocal(wireOf(error), message) };
    }
  }

  return deps.handle('lair:computer-resources', (_event, input: unknown) => reply(input));
}
