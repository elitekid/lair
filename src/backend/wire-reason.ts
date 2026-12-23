import { wire, wireLocal, wireOf, type WireText } from '../shared/i18n/wire';
import { firstLine, message } from './requests/common';

/**
 * Render Korean and English error reasons for wire arguments reason and reasonEn. Render keyed errors in each language, otherwise use the original message for both.
 * Use wireLocal rendering so legacy arguments (LEGACY_ARGS), unknown keys and missing arguments fall back to the original message.
 */
export function wireReason(error: unknown): { reason: string; reasonEn: string } {
  const i18n = wireOf(error);
  const fallback = message(error);
  if (!i18n) return { reason: fallback, reasonEn: fallback };
  return { reason: wireLocal(i18n, fallback, 'ko'), reasonEn: wireLocal(i18n, fallback, 'en') };
}

/** Queue hold notice key. Omit if the reason lacks a key to avoid mixing unkeyed fragments. Render both languages here once when holding the queue. */
export function heldNoticeI18n(reason: string, reasonI18n: WireText | undefined): { bodyI18n?: WireText } {
  if (!reasonI18n) return {};
  const drawn = wireReason(Object.assign(new Error(reason), { i18n: reasonI18n }));
  const reasons = { reason: firstLine(drawn.reason, 200), reasonEn: firstLine(drawn.reasonEn, 200) };
  return { bodyI18n: wire('wireWork.attention.heldNotice', reasons) };
}

/**
 * Render Git failure reasons in English with the same cleanup as gitReason in worktrees.ts and delegation-write.ts. Localize app timeouts and missing reasons via English keys. Preserve Git output.
 */
export function gitReasonEn(result: { err: string; out: string; timedOut: boolean }): string {
  if (result.timedOut) return wireLocal(wire('wireWork.git.reason.timeout'), '', 'en');
  const text = (result.err || result.out).trim().split(/\r?\n/).slice(-3).join(' ').replace(/\s+/g, ' ').slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
  return text || wireLocal(wire('wireWork.git.reason.empty'), '', 'en');
}

/** One attention notice for queue holds, folder waits on hold or held delegation results. body provides Korean text when no key exists. */
export function heldNotice(queueItemId: string, reason: string, reasonI18n: WireText | undefined): { kind: 'held'; queueItemId: string; body: string; bodyI18n?: WireText } {
  return { kind: 'held', queueItemId, body: `대기를 멈춰 뒀어 · ${reason}`, ...heldNoticeI18n(reason, reasonI18n) };
}
