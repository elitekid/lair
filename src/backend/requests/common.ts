// Definitions shared by request handlers and the service.
import type { Turn, TurnStatus } from '../../shared/contracts';
import { SESSION_TURNS_MAX } from '../../shared/turn-diff';
import { redactProviderKeys } from '../provider-accounts';
import { logText } from '../runtime-log';
import { wire, wireLocal, wireOf, WireError, type WireText } from '../../shared/i18n/wire';

/** Rejection message for new runs during server update maintenance. */
export const MAINTENANCE_TEXT = '서버를 갱신하는 중이라 지금은 새 요청을 받지 않습니다. 끝나면 다시 보내세요.';
export const TEMPORARY_UNAVAILABLE = '임시 대화에서는 쓸 수 없습니다.';

export const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export const RUNNING = new Set<TurnStatus>(['running', 'waiting-approval', 'stopping']);
const ENDED = new Set<TurnStatus>(['completed', 'failed', 'unknown', 'interrupted']);

/** Find the latest completed request, including stopped ones. Scan backward without copying because each notification visits every conversation. */
export function latestEnded(turns: Turn[]): Turn | undefined {
  for (let index = turns.length - 1; index >= 0; index--) if (ENDED.has(turns[index].status)) return turns[index];
  return undefined;
}

/**
 * The service owns the history write error message and provides handlers a getter. Empty means unblocked.
 * Log once when blocking starts, the reason changes or the block clears.
 */
export class StorageFault {
  private text = '';
  private i18n: WireText | undefined;
  get error(): string { return this.text; }
  get errorI18n(): WireText | undefined { return this.i18n; }
  /** Render the wire key in English when present, otherwise use error unchanged. */
  get errorEn(): string { return this.i18n ? wireLocal(this.i18n, this.text, 'en') : this.text; }
  set(fault: unknown): void {
    const text = typeof fault === 'string' ? fault : message(fault);
    this.i18n = text && typeof fault !== 'string' ? wireOf(fault) : undefined;
    if (text === this.text) return;
    this.text = text;
    if (text) console.warn(`기록 저장 막힘 · ${logText(text)}`);
    else console.log('기록 저장 막힘 풀림');
  }
}

/**
 * Throw with the title of any conversation blocking a save retry.
 * Retry replaces the affected conversation with its saved copy. Block only during active execution, finalization or send preparation there.
 * Other conversations' runs and questions can continue. Check before entering the retry's try block to preserve the wire key.
 */
export function refuseBusyRetrySave(pending: Iterable<{ session: { id: string; title: string } }>, busy: (sessionId: string) => boolean, titleOf: (sessionId: string) => string | undefined): void {
  for (const saved of pending) if (busy(saved.session.id)) throw new WireError(wire('wireWork.retrySave.busy', { title: titleOf(saved.session.id) ?? saved.session.title }));
}

/** First line for lists, stripped of Markdown heading and list markers. */
export function firstLine(text: string | undefined, maximum = 200): string {
  // Mask connected account keys before truncation to avoid leaving exposed prefixes.
  const line = redactProviderKeys(text ?? '').split('\n').map(item => item.trim()).find(Boolean) ?? '';
  const plain = line.replace(/^(#{1,6}\s+|[-*>]\s+|\d+\.\s+)/, '').replace(/\*\*/g, '').trim();
  return plain.length > maximum ? `${plain.slice(0, maximum).replace(/[\uD800-\uDBFF]$/, '')}…` : plain;
}

/** Collapse whitespace and truncate new chat titles at word boundaries. If whitespace falls in the first half, cut at the character limit without splitting surrogate pairs. Omit ellipses. */
export function cutTitle(text: string, max = 48): string {
  const plain = text.replace(/\s+/g, ' ').trim();
  if (plain.length <= max) return plain;
  const space = plain.slice(0, max + 1).lastIndexOf(' ');
  if (space > max / 2) return plain.slice(0, space).trimEnd();
  const last = plain.charCodeAt(max - 1);
  return plain.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max).trimEnd();
}

/** Shared randomUUID format for conversation, project and request ID validation. */
export const identifier = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

/** Validate session-turns. Distinguish missing turnIds from malformed requests. */
export function assertTurnsRequest(sessionId: unknown, turnIds: unknown): asserts sessionId is string {
  if (turnIds === undefined || turnIds === null) throw new WireError(wire('wireRequests.comments.turnIdsMissing'), 'turnIds(요청 번호 목록)가 필요해. 번호는 history.find-in-session 으로 찾을 수 있어.');
  if (typeof sessionId !== 'string' || !identifier.test(sessionId) || !Array.isArray(turnIds) || !turnIds.length || turnIds.length > SESSION_TURNS_MAX
    || turnIds.some(id => typeof id !== 'string' || !identifier.test(id))) throw new WireError(wire('wireRequests.comments.badRequest'), '잘못된 요청이야.');
}
