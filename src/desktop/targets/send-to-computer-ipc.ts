import { randomUUID } from 'node:crypto';
import { wireLocal, wireOf } from '../../shared/i18n/wire';
import type { IpcRegister } from '../ipc-register';
import type { IpcMainInvokeEvent } from 'electron';
import type { AiComputerRoute } from './ai-computer-route';
import type { SendToLocal } from './send-to-local';

/**
 * Two channels for the dialog that sends to a session on another computer.
 * lair:computer-sessions lists destination sessions and lair:computer-send sends through ai-computer-route. Both use only existing registered connections.
 * Return {ok:false, code} on failure because errors thrown across windows retain only the message and lose the code.
 */
export interface SendToComputerDeps {
  handle: IpcRegister['handle'];
  route: Pick<AiComputerRoute, 'resolve' | 'call'>;
  /** Local backend route bound later by main.ts or null. Used only when a connected window sends to this computer. */
  local(): SendToLocal | null;
}

export interface SendSessionRowWire { id: string; title: string; detail?: string }
export type SendToComputerReply<T> = { ok: true; value: T } | { ok: false; code?: string; message: string };

/** Recent session count for empty queries. */
const RECENT_MAX = 50;
const TEXT_MAX = 200_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const folderName = (path: unknown): string | undefined => (typeof path === 'string' && path ? path.split(/[\\/]/).filter(Boolean).pop() : undefined);

export function createSendToComputer(deps: SendToComputerDeps): () => void {
  /** Resolve registered recipients. pick handles 'local' separately based on the sending window. */
  function target(hostId: unknown): { hostId: string; name: string } {
    const resolved = deps.route.resolve(typeof hostId === 'string' && hostId !== 'local' ? hostId : '\u0000');
    if (resolved.local) throw Object.assign(new Error('computer-not-found'), { appActionCode: 'computer-not-found' });
    return { hostId: resolved.hostId, name: resolved.name };
  }

  async function reply<T>(run: () => Promise<T>): Promise<SendToComputerReply<T>> {
    try {
      return { ok: true, value: await run() };
    } catch (error) {
      const code = isRecord(error) && typeof error.appActionCode === 'string' ? error.appActionCode : undefined;
      // Resolve host message keys in the local UI language because plain replies lack the key marker from ipc-errors.
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, ...(code ? { code } : {}), message: wireLocal(wireOf(error), message) };
    }
  }

  /**
   * Resolve registered destinations via ai-computer-route. Accept 'local' only when the sending window targets a connected computer
   * to prevent local windows from sending to themselves. Return local for this computer.
   */
  function pick(event: IpcMainInvokeEvent, hostId: unknown): { local: SendToLocal } | { remote: { hostId: string; name: string } } {
    if (hostId === 'local') {
      const local = deps.local();
      const from = local?.senderTarget(event);
      if (!local || !from || from === 'local') throw Object.assign(new Error('computer-not-found'), { appActionCode: 'computer-not-found' });
      return { local };
    }
    return { remote: target(hostId) };
  }

  async function sessions(event: IpcMainInvokeEvent, hostId: unknown, query: unknown): Promise<SendSessionRowWire[]> {
    const picked = pick(event, hostId);
    const text = typeof query === 'string' ? query.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : '';
    if (text) {
      const result = 'local' in picked ? await picked.local.search(text) : await deps.route.call(picked.remote, 'lair:search-sessions', [text], false);
      const list = isRecord(result) && Array.isArray(result.sessions) ? result.sessions : [];
      return list.filter(isRecord).filter(item => typeof item.sessionId === 'string')
        .map(item => ({ id: item.sessionId as string, title: typeof item.title === 'string' ? item.title : '' }));
    }
    const state = 'local' in picked ? await picked.local.request({ kind: 'snapshot' }) : await deps.route.call(picked.remote, 'lair:request', [{ kind: 'snapshot' }], false);
    const recent: Record<string, unknown>[] = [];
    for (const item of isRecord(state) && Array.isArray(state.sessions) ? state.sessions : []) {
      if (!isRecord(item) || typeof item.id !== 'string' || item.temporary === true || item.settingsAssistant === true) continue;
      const time = String(item.updatedAt ?? '');
      // Preserve the existing string sort and insert ties after earlier sessions.
      if (recent.length === RECENT_MAX && time.localeCompare(String(recent[RECENT_MAX - 1]!.updatedAt ?? '')) <= 0) continue;
      let low = 0;
      let high = recent.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (time.localeCompare(String(recent[mid]!.updatedAt ?? '')) > 0) high = mid;
        else low = mid + 1;
      }
      recent.splice(low, 0, item);
      if (recent.length > RECENT_MAX) recent.pop();
    }
    return recent.map(item => {
      const detail = folderName(item.projectPath);
      return { id: item.id as string, title: typeof item.title === 'string' ? item.title : '', ...(detail ? { detail } : {}) };
    });
  }

  /**
   * Send via the same lair:request send as user requests to that session. Return unconfirmed without retrying if the outcome is unknown.
   * For this computer, send directly to the backend without a connection using the usual {via:'local'} origin.
   */
  async function send(event: IpcMainInvokeEvent, input: unknown): Promise<void> {
    const body = isRecord(input) ? input : {};
    const picked = pick(event, body.hostId);
    const { sessionId, text } = body;
    if (typeof sessionId !== 'string' || typeof text !== 'string' || !text.trim() || text.length > TEXT_MAX) {
      throw Object.assign(new Error('invalid'), { appActionCode: 'invalid' });
    }
    const request = { kind: 'send', sessionId, requestId: randomUUID(), text };
    if ('local' in picked) await picked.local.request(request);
    else await deps.route.call(picked.remote, 'lair:request', [request], true);
  }

  const stops = [
    deps.handle('lair:computer-sessions', (event, input: unknown) => reply(() => sessions(event, isRecord(input) ? input.hostId : undefined, isRecord(input) ? input.query : ''))),
    deps.handle('lair:computer-send', (event, input: unknown) => reply(() => send(event, input))),
  ];
  return () => { for (const stop of stops) stop(); };
}
