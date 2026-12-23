// Shared result types, argument parsing and pagination for AI-only screen commands.
// Keep separate to avoid circular imports between screen-ai-commands.ts and screen-ai-browser.ts or screen-ai-terminal.ts.
import { SCREEN_COMMAND_DATA_MAX_BYTES, SCREEN_CUT_MARK, SCREEN_EDGE_MARK, SCREEN_PREVIEW_ARG, type ScreenCommandArgs, type ScreenCommandResult } from '../shared/app-action-wire.js';
import { t } from '../shared/i18n/app-actions.js';
import type { WireText } from '../shared/i18n/wire.js';
import { t as desktopText } from '../shared/i18n/desktop.js';
import { t as desktopSystemText } from '../shared/i18n/desktop-system.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t as webText } from '../shared/i18n/web.js';
import { t as browserText } from '../shared/i18n/browser.js';
import { uiLanguage, type UiLanguage } from '../shared/i18n/core.js';
import { bilingual, keyed, keyedText } from './keyed-text.js';
import { screenCodeOf, wireLocal, wireOf } from '../shared/i18n/wire.js';
import type { Pane } from './state.js';
import { messageOf } from './util.js';

export type Failure = Extract<ScreenCommandResult, { ok: false }>;
/** Third handler argument includes the calling conversation ID even for read access. Never use it for pane checks or focus changes. */
/** deadline is the main process response limit converted on receipt to renderer epoch milliseconds. Use it for save deadlines. */
/** callId identifies this invocation. Computer switching forwards it to main to record the actual outcome after replying. */
export interface HandlerContext { sessionId?: string; deadline?: number; callId?: string; /** Command received while the local window was minimized or hidden */ windowHidden?: true; /** Resolves when main signals an approaching deadline. Waiting handlers race this promise to finish immediately. */ hurry?: Promise<void> }
export type Handler = (args: ScreenCommandArgs, pane?: Pane, context?: HandlerContext) => Promise<ScreenCommandResult>;

/** Store command failures as keys and arguments. For these failures send the key alongside localized text so past activity follows app language changes. */
export const st = (...args: Parameters<typeof t>): WireText => keyed(...(args as unknown as [string, Record<string, string | number>?]));
/** Handle browser, keyboard and settings.themeAi keys the same way. keyed-text.ts selects dictionaries by prefix. */
export const sk = (key: string, params?: Record<string, string | number>): WireText => keyed(key, params);
export const fail = (code: Failure['code'], message: string | WireText, data?: Record<string, unknown>): Failure => {
  if (typeof message === 'string') return { ok: false, code, message, ...(data ? { data } : {}) };
  return { ok: false, code, message: keyedText(message) ?? message.key, messageI18n: message, ...(data ? { data } : {}) };
};
export const done = (data?: Record<string, unknown>): ScreenCommandResult => ({ ok: true, status: 'done', ...(data ? { data } : {}) });
/** Include allowed values when supplied. Otherwise direct users to find_app_action for argument format. */
export const invalid = (name: string, allowed?: readonly string[]): Failure => fail('failed', allowed?.length
  ? st('appActions.screen.invalidValues', { name, values: shown(allowed.join(', '), 500) })
  : st('appActions.screen.invalid', { name }));
export const noTarget = (): Failure => fail('target-not-visible', st('appActions.screen.noTarget'));
export const str = (args: ScreenCommandArgs, key: string): string | undefined => typeof args[key] === 'string' ? args[key] as string : undefined;
export const num = (args: ScreenCommandArgs, key: string): number | undefined => typeof args[key] === 'number' ? args[key] as number : undefined;
export const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;
export const cut = (text: string, max: number): string => (text.length > max ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : text);
/** Mark truncation boundaries in results, summaries and errors so the backend can mask adjacent secret fragments. Include the marker within max. */
export const shown = (text: string, max: number): string => (text.length > max ? text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + SCREEN_CUT_MARK : text);
/** Tail variant of shown keeps the ending and prepends the marker. */
export const shownTail = (text: string, max: number): string => (text.length > max ? SCREEN_CUT_MARK + text.slice(-(max - 1)).replace(/^[\uDC00-\uDFFF]/, '') : text);
/**
 * For failure text, mark prefixes stripped by messageOf (such as Error) so the backend masks adjacent secret fragments.
 * Use message for Error objects and String(reason) otherwise.
 */
export function shownReason(reason: unknown, max: number): string {
  const original = reason instanceof Error ? reason.message : String(reason);
  const message = messageOf(reason);
  return shown(original.trim() === message ? message : SCREEN_EDGE_MARK + message, max);
}
/** Renderer-thrown app reasons retain a localization function to store failures in separate Korean and English fields. */
export class ReasonText extends Error {
  constructor(readonly make: (language: UiLanguage) => string) { super(make(uiLanguage())); }
}
/** Map main process SCREEN_CODES for app-generated reasons to desktop dictionary keys. */
const DESKTOP_REASONS: Readonly<Record<string, string>> = { 'computer-in-use': 'desktop.computers.inUse', 'computer-unknown': 'desktop.switch.unknownTarget', 'update-unavailable': 'desktop.update.unavailable', 'terminal-folder-missing': 'desktopSystem.terminal.folderMissing' };
type KeyedLookup = { in(l: UiLanguage, k: string): string };
/** Map reason key prefixes to dictionaries. Both error reasonKey and main process codes use this mapping for bilingual messages. */
const REASON_CATALOGS: readonly (readonly [string, KeyedLookup])[] = [['desktopSystem.', desktopSystemText], ['desktop.', desktopText], ['shell.', shellText], ['web.', webText], ['browser.', browserText]] as unknown as readonly (readonly [string, KeyedLookup])[];
export const reasonByKey = (language: UiLanguage, key: string): string => (REASON_CATALOGS.find(([prefix]) => key.startsWith(prefix))?.[1] ?? desktopText as unknown as KeyedLookup).in(language, key);
/** Attach a dictionary key when throwing app-generated reasons to store failures in both languages. */
export const withReasonKey = (error: Error, key: string): Error => Object.assign(error, { reasonKey: key });
/** Use reason and reasonEn for app reasons. Preserve a single original message for other failures such as OS or engine errors. */
export function reasonArgs(reason: unknown, max: number): Record<string, string> {
  // Desktop prefixes messages with LAIR_CODE. Web connection errors without localization keys carry only error.code, like resources-poll.
  const raw = screenCodeOf(reason) ?? (reason as { code?: unknown } | null)?.code;
  const code = typeof raw === 'string' && Object.hasOwn(DESKTOP_REASONS, raw) ? raw : undefined;
  const key = code ? DESKTOP_REASONS[code] : undefined;
  const own = typeof (reason as { reasonKey?: unknown } | null)?.reasonKey === 'string' ? (reason as { reasonKey: string }).reasonKey : undefined;
  // For keyed backend or main process reasons, web errors retain i18n while desktop uses the preload-translated message for lookup.
  const sent = reason instanceof ReasonText || key || own ? undefined : wireOf(reason) ?? (reason instanceof Error ? window.lair.wireOfError?.(reason.message) : undefined);
  const make = reason instanceof ReasonText ? reason.make : key || own ? (language: UiLanguage) => reasonByKey(language, (key ?? own)!)
    : sent ? (language: UiLanguage) => wireLocal(sent, messageOf(reason), language) : undefined;
  return make ? bilingual('reason', language => shown(make(language), max)) : { reason: shownReason(reason, max) };
}
/** Append a removal marker when the main process supplies an origin already extracted from the address. */
export const edgeOrigin = (origin: string): string => (origin ? origin + SCREEN_EDGE_MARK : '');
export const isFailure =(value: object): value is Failure => 'ok' in value;

/** Whether this is a backend preview before a change card. Only validate the target and return summary without side effects. */
export const isPreview = (args: ScreenCommandArgs): boolean => args[SCREEN_PREVIEW_ARG] === true;
/** Limit approval card first-line summaries to 300 characters for full display. */
export const previewDone = (summary: string): ScreenCommandResult => done({ summary: shown(summary, 300) });

/** Accept nonnegative integer offsets, defaulting to zero if absent. Return undefined for invalid values. */
export function pageOffset(args: ScreenCommandArgs): number | undefined {
  const offset = num(args, 'offset');
  if (offset === undefined) return 0;
  return Number.isInteger(offset) && offset >= 0 ? offset : undefined;
}

/**
 * Fill sequentially from offset within SCREEN_COMMAND_DATA_MAX_BYTES. Include nextOffset if more entries remain.
 * Return null if no row fits. base holds accompanying fields such as total and note.
 */
export function pagedData(key: string, items: unknown[], offset: number, base: Record<string, unknown>): Record<string, unknown> | null {
  const rest = items.slice(offset);
  let budget = SCREEN_COMMAND_DATA_MAX_BYTES - bytes({ ...base, [key]: [], nextOffset: Number.MAX_SAFE_INTEGER });
  const kept: unknown[] = [];
  for (const item of rest) {
    const size = bytes(item) + 1;
    if (size > budget) break;
    budget -= size;
    kept.push(item);
  }
  if (rest.length && !kept.length) return null;
  const next = offset + kept.length;
  return { ...base, [key]: kept, ...(next < items.length ? { nextOffset: next } : {}) };
}
