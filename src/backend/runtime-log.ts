// Backend log entries without service or store imports.
import { redact } from './diagnostics';
import { redactProviderKeys } from './provider-accounts';

/**
 * Redact the first log line before truncation to avoid leaking secret prefixes at the cutoff.
 * Select the first line first. Redaction matches within lines only, so this bounds work on long errors without changing results.
 */
export function logText(text: string, maximum = 300): string {
  const line = redact(redactProviderKeys(text.split('\n').find(item => item.trim())?.trim() ?? '')).text;
  return line.length > maximum ? `${line.slice(0, maximum).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
}

/**
 * Log expected rejections and cancellations as rejected requests rather than app errors.
 * Keep LAIR_RECEIPT_MISMATCH (different contents under one request ID) as an error because it may indicate a caller mistake.
 */
const EXPECTED_REFUSALS: ReadonlySet<string> = new Set([
  'send-cancelled', // Send preparation canceled
  'no-workspace', // No workspace selected
  'engine-installing', // Engine installation in progress
  'share-claim-changed', // Sharing conditions changed
  'pr-head-changed', // PR target changed
  'engine-off', // Disabled engine newly selected
  'engine-hidden', // Engine or local model connection unavailable in this release
  'last-engine', // Attempt to disable the last active engine
  'LAIR_DRAFT_CONFLICT', // Draft conflict
  'LAIR_NOTE_CONFLICT', // Note conflict
  'LAIR_STALE', // Version conflict
  'LAIR_NOTE_MISSING', // Deleted note
  'rules-conflict', // Common rules version conflict
  'rules-revision-required', // Missing common rules version
  'folder-missing', // Conversation or target folder deleted or moved
  'reply-image-unavailable', // Inline reply image missing or invalid
  'file-missing', // Missing thumbnail source for a file mentioned in a reply
  'project-folders-missing', // Missing additional project folders block sending. The UI offers to send without them.
  'broad-scope-consent', // Broad folder scope requires a UI confirmation dialog
  'broad-scope-ai', // AI app action attempted broad folder consent reserved for humans
]);

/**
 * Return the expected rejection code or undefined.
 * pending detects attachment checks requesting a retry with the same request ID. The backend supplies it to avoid importing the service.
 */
export function refusalCode(error: unknown, pending: (error: unknown) => boolean): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (typeof code === 'string' && EXPECTED_REFUSALS.has(code)) return code;
  if (error instanceof Error) {
    // Check only machine markers prefixed with LAIR_ and ignore human-readable wording.
    const head = /^(LAIR_[A-Z_]+)(?::|$)/.exec(error.message)?.[1];
    if (head && EXPECTED_REFUSALS.has(head)) return head;
  }
  if (pending(error)) return 'receipt-pending';
  return undefined;
}

/** Log one line per failed request. Return true for expected rejections and omit error text. */
export function logRequestFailure(kind: string, error: unknown, loggable: (message: string) => string, pending: (error: unknown) => boolean): boolean {
  const code = refusalCode(error, pending);
  if (code) {
    console.log(`요청 거절 · ${kind} · ${code}`);
    return true;
  }
  const text = loggable(error instanceof Error ? error.message : String(error));
  const stack = error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError || error instanceof SyntaxError
    ? error.stack?.replace(error.message, loggable(error.message)) : undefined;
  console.error(`요청 처리 오류 · ${kind} · ${stack ?? logText(text)}`);
  return false;
}

export function logNotice(message: string): void {
  console.warn(`실행부 알림 · ${logText(message)}`);
}
