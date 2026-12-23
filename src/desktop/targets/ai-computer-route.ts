import type { AppActionComputer } from '../../host/app-action-bridge';
import type { IpcChannel } from '../../shared/ipc-channels';
import type { ComputerEntry } from '../../shared/window-bridge';
import { wire, wireKo, type WireText } from '../../shared/i18n/wire';
import type { GuestConnection } from '../remote-guest';
import { AI_SENDER_FIELD } from '../../shared/core-types';
import type { TransferKind } from '../../shared/requests/transfer';

/**
 * Select destination computers for AI app actions.
 * Format history.list-computers, resolve computer once per request and call registered computers' channels.
 * Follow resolveComputer in src/renderer/screen-ai-computers.ts. Only 'local' denotes this computer. Match registered host IDs or exact names ignoring case.
 */

/** Remote failure categories map directly to action response codes via failure in app-action-bridge, which reads appActionCode. */
export type AiComputerFailCode = 'computer-not-found' | 'computer-disconnected' | 'computer-version-mismatch' | 'remote-denied' | 'unconfirmed' | 'invalid';

/** The action bridge preserves the thrown code, original Korean AI message and wire key. */
export class AiComputerError extends Error {
  readonly i18n: WireText;
  constructor(readonly appActionCode: AiComputerFailCode, i18n: WireText) {
    super(wireKo(i18n));
    this.i18n = i18n;
  }
}

/** Limit list text so large numbers of names cannot inflate error messages. */
const NAMES_MAX = 500;
const clip = (text: string): string => (text.length > NAMES_MAX ? `${text.slice(0, NAMES_MAX - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : text);

/**
 * In history.list-computers, computer is the argument for other actions ('local' or a registered host ID).
 * here identifies the executing computer, always the local backend for app actions. waiting matches the badge's pending count or null when disconnected.
 */
export function computerListForAi(list: readonly ComputerEntry[]): { computers: Array<{ computer: string; name: string; detail: string; state: ComputerEntry['state']; waiting: number | null; here: boolean }> } {
  return { computers: list.map(item => ({ computer: item.targetId, name: item.name, detail: item.detail, state: item.state, waiting: item.waiting, here: item.targetId === 'local' })) };
}

/** Operations supported by the current connection. Return empty lists and false until connected and the version is known. */
export interface ComputerSupport { transferKinds: readonly TransferKind[]; settingsCompare: boolean }

/**
 * With transfer and settings comparison coordinators, augment history.list-computers with transferKinds (request.transfer-* kinds) and
 * settingsCompare for each remote computer. Page from offset. The action runner trims computers and sets nextOffset if the result exceeds the limit.
 */
export function computerPageForAi(list: readonly ComputerEntry[], support: (computer: string) => ComputerSupport | undefined, offset: unknown): Record<string, unknown> {
  const rows = computerListForAi(list).computers.map(row => {
    const extra = row.here ? undefined : support(row.computer);
    return extra ? { ...row, transferKinds: [...extra.transferKinds], settingsCompare: extra.settingsCompare } : row;
  });
  const from = Math.min(typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0 ? offset : 0, rows.length);
  return { computers: rows.slice(from), offset: from, total: rows.length };
}

export interface AiComputerRouteDeps {
  /** Read once per request, listing this computer first and others in registration order. */
  computers(): ComputerEntry[];
  /** Keep the connection alive until the request finishes. */
  withConnection(hostId: string, use: (connection: Pick<GuestConnection, 'state' | 'call'> | null, reason?: string, timedOut?: boolean) => Promise<unknown>, signal?: AbortSignal): Promise<unknown>;
}

/** Guest connection errors with unknown outcomes after dispatch (settle and dispatch in remote-guest.ts). */
const UNKNOWN_CODES = new Set(['unknown', 'timeout']);
/** Codes confirming nondelivery through disconnection or a negative receipt lookup. */
const NOT_SENT_CODES = new Set(['disconnected', 'not-received']);

export function createAiComputerRoute(deps: AiComputerRouteDeps) {
  /** Resolve missing, empty or 'local' to this computer. Throw computer-not-found for missing matches or ambiguous names. */
  function resolve(computer: unknown): AppActionComputer {
    if (computer === undefined || computer === null) return { local: true };
    if (typeof computer !== 'string') throw new AiComputerError('invalid', wire('wireDoor.appAction.invalid'));
    const key = computer.trim().toLowerCase();
    if (!key || key === 'local') return { local: true };
    const list = deps.computers();
    const matches = list.filter(item => item.targetId !== 'local' && (item.targetId.toLowerCase() === key || item.name.toLowerCase() === key));
    if (matches.length === 1) return { local: false, hostId: matches[0].targetId, name: matches[0].name };
    if (matches.length > 1) {
      throw new AiComputerError('computer-not-found', wire('wireDoor.appAction.computerAmbiguous', { names: clip(matches.map(item => `${item.name} (${item.targetId})`).join(', ')) }));
    }
    throw new AiComputerError('computer-not-found', wire('wireDoor.appAction.computerNotFound', { names: clip(list.map(item => (item.targetId === 'local' ? 'local' : `${item.name} (${item.targetId})`)).join(', ')) }));
  }

  /**
   * Call a registered computer's channel only when connected. Otherwise report computer-disconnected, computer-version-mismatch or remote-denied for revocation.
   * Throw unconfirmed for unknown outcomes after dispatch without retrying. Propagate permission errors such as read-only access for mapping to remote-denied.
   * Strip rejected from ordinary host failures so the reason is reported as failed.
   */
  async function call(target: { hostId: string; name: string }, channel: IpcChannel | 'remote:theme-transfer', args: unknown[], mutate: boolean,
    options: { long?: boolean; signal?: AbortSignal; beforeSend?: () => void } = {}): Promise<unknown> {
    function disconnected(reason?: string, timedOut = false): AiComputerError {
      return new AiComputerError('computer-disconnected', reason
        ? wire('wireDoor.appAction.computerConnectFailed', { name: target.name, reason: clip(reason) })
        : timedOut ? wire('wireDoor.appAction.computerConnectTimeout', { name: target.name })
          : wire('wireDoor.appAction.computerDisconnected', { name: target.name }));
    }
    return deps.withConnection(target.hostId, async (connection, reason, timedOut) => {
      const state = connection?.state;
      if (timedOut || !connection || state?.phase !== 'connected') {
        if (state?.phase === 'version-mismatch') throw new AiComputerError('computer-version-mismatch', wire('wireDoor.appAction.computerVersionMismatch', { name: target.name }));
        if (state?.phase === 'revoked') throw new AiComputerError('remote-denied', wire('wireDoor.appAction.computerDenied', { name: target.name, reason: state.detail ?? '' }));
        throw disconnected(state?.detail ?? reason, timedOut);
      }
      try {
        return await connection.call(channel, args, { mutate, long: options.long, beforeSend: options.beforeSend });
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (typeof code === 'string' && NOT_SENT_CODES.has(code)) throw disconnected(error instanceof Error ? error.message : undefined);
        if (code === 'version-mismatch') throw new AiComputerError('computer-version-mismatch', wire('wireDoor.appAction.computerVersionMismatch', { name: target.name }));
        if (mutate && typeof code === 'string' && UNKNOWN_CODES.has(code)) throw new AiComputerError('unconfirmed', wire('wireDoor.appAction.computerUnconfirmed', { name: target.name }));
        // Strip 'rejected' from ordinary host failures to preserve the message and i18n under 'failed' and distinguish permission errors.
        if (code === 'rejected') throw Object.assign(new Error((error as Error).message), { i18n: (error as { i18n?: unknown }).i18n });
        throw error;
      }
    }, options.signal);
  }

  return { resolve, call };
}

export type AiComputerRoute = ReturnType<typeof createAiComputerRoute>;
