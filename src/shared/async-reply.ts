// Codex asynchronous answer format (openai/codex rust-v0.162.1 context-fragments/answered_question.rs). Shared by renderer and backend without DOM dependencies.
// <send_user_message_question_reply>\n[{"answer":..,"question":..,"questionItemId":..}]\n</send_user_message_question_reply>
import { t as asyncText } from './i18n/async-question';
import { uiLanguage, type UiLanguage } from './i18n/core';

const OPEN = '<send_user_message_question_reply>';
const CLOSE = '</send_user_message_question_reply>';
const ITEM_KIND = 'request_user_input_async';
/** Protocol limit for question text in UTF-8 bytes. */
const QUESTION_BYTES = 512;

export interface AsyncReplyEntry { itemId: string; index: number; question: string; answer: string }
export interface ParsedAsyncReply { itemId?: string; index?: number; question: string; answer: string }

/** Replace CR/LF with spaces and truncate at character boundaries within 512 UTF-8 bytes. */
function clipQuestion(question: string): string {
  const flat = question.replace(/[\r\n]/g, ' ');
  if (flat.length * 3 <= QUESTION_BYTES) return flat;
  let bytes = 0;
  let end = 0;
  for (const char of flat) {
    const size = char.length === 2 ? 4 : char.charCodeAt(0) < 0x80 ? 1 : char.charCodeAt(0) < 0x800 ? 2 : 3;
    if (bytes + size > QUESTION_BYTES) break;
    bytes += size;
    end += char.length;
  }
  return flat.slice(0, end);
}

/** Format answers per protocol, skipping empty answers. Return an empty string if none remain. */
export function buildAsyncReply(entries: AsyncReplyEntry[]): string {
  const rows = entries.flatMap(entry => {
    const answer = entry.answer.trim();
    if (!answer) return [];
    return [{ answer, question: clipQuestion(entry.question), questionItemId: JSON.stringify([ITEM_KIND, entry.itemId, entry.index]) }];
  });
  if (!rows.length) return '';
  return `${OPEN}\n${JSON.stringify(rows)}\n${CLOSE}`;
}

/** Parse only a complete tagged block spanning the entire text, otherwise return null. Check the opening tag before parsing JSON. */
export function parseAsyncReply(text: string): ParsedAsyncReply[] | null {
  if (typeof text !== 'string') return null;
  let body = text;
  if (!body.startsWith(OPEN)) {
    if (!body || body.charCodeAt(0) > 32) return null;
    body = body.trimStart();
    if (!body.startsWith(OPEN)) return null;
  }
  body = body.trimEnd();
  if (!body.endsWith(CLOSE)) return null;
  let value: unknown;
  try { value = JSON.parse(body.slice(OPEN.length, body.length - CLOSE.length).trim()); } catch { return null; }
  const list = Array.isArray(value) ? value : [value];
  if (!list.length) return null;
  const result: ParsedAsyncReply[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const { answer, question, questionItemId } = raw as Record<string, unknown>;
    if (typeof answer !== 'string' || typeof question !== 'string') return null;
    if (questionItemId !== undefined && typeof questionItemId !== 'string') return null;
    const row: ParsedAsyncReply = { question, answer };
    if (questionItemId !== undefined) {
      let id: unknown;
      try { id = JSON.parse(questionItemId); } catch { id = null; }
      if (Array.isArray(id) && id.length === 3 && id[0] === ITEM_KIND && typeof id[1] === 'string' && Number.isInteger(id[2]) && id[2] >= 0) {
        row.itemId = id[1];
        row.index = id[2];
      }
    }
    result.push(row);
  }
  return result;
}

function answerLines(rows: ParsedAsyncReply[], language: UiLanguage): string {
  return rows.map(row => asyncText.in(language, 'asyncQuestion.answerLine', { title: row.question, answer: row.answer })).join('\n\n');
}

/**
 * Display complete tagged messages or blank-line-delimited paragraphs as question and answer lines. Preserve other text verbatim.
 * Merged pending requests use blank lines between messages. Single-line JSON contains none, so scanning each paragraph once takes linear time.
 */
export function asyncReplyDisplay(text: string, language: UiLanguage = uiLanguage()): string {
  const rows = parseAsyncReply(text);
  if (rows) return answerLines(rows, language);
  if (typeof text !== 'string' || !text.includes(OPEN)) return text;
  let changed = false;
  const parts = text.split('\n\n').map(part => {
    const parsed = part.startsWith(OPEN) ? parseAsyncReply(part) : null;
    if (!parsed) return part;
    changed = true;
    return answerLines(parsed, language);
  });
  return changed ? parts.join('\n\n') : text;
}
