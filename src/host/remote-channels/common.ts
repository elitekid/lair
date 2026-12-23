import type { Origin } from '../request-gate';
import { WireError, type WireText } from '../../shared/i18n/wire';

/** Remote channel entry shared by the desktop main process and the server. */
export type RemoteChannel = { run: (origin: Origin, args: unknown[]) => Promise<unknown> };

/** Preserve the refusal message and include its i18n key and arguments on the wire. */
export function wireRefusal(code: string, i18n: WireText, message: string, detail?: unknown): Error {
  return Object.assign(new WireError(i18n, message, code), { detail });
}
