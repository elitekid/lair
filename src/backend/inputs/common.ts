// Shared app request validation independent of services, runtime and storage classes.
import * as v from 'valibot';
import { isAbsolute } from 'node:path';
import { ENGINE_IDS, type AppRequest, type EngineId } from '../../shared/contracts';
import type { InstructionLanguage } from '../../shared/engine-text';
import type { EngineEnabled } from '../../shared/engine-release-data';
import { WireError, wire } from '../../shared/i18n/wire';
import { validAccountId } from '../accounts';
import { identifier } from '../requests/common';
import { DEFAULT_ACCOUNT } from '../role-policy-resolve';
import { PATH_MAX } from '../input-limits';

/** The service supplies engine list, enablement map and conversation language once for validation. */
export type RequestInputContext = { readonly visibleEngineIds: () => readonly EngineId[]; readonly engineEnabled: () => EngineEnabled; readonly textLanguageOf: (sessionId: string) => InstructionLanguage };

/** Read one request kind. Return undefined for generic rejection or throw WireError for specific errors. */
export type InputReader<K extends AppRequest['kind']> = (r: Readonly<Record<string, unknown>>, input: RequestInputContext) => Extract<AppRequest, { kind: K }> | undefined;
/** Exactly one reader per kind. */
export type InputReaders<K extends AppRequest['kind']> = { readonly [P in K]: InputReader<P> };

// Claude also accepts aliases (opus, sonnet) and context suffixes such as claude-opus-5[1m].
const MODEL_NAME = /^[a-z\d][a-z\d._:/[\]-]{0,127}$/i;

/** Exclude newlines, C0, DEL, C1 and line/paragraph separators from conversation and folder names. Build from a string because editors expand separator regex escapes. */
// eslint-disable-next-line no-control-regex
export const CONTROL_CHARS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]');

export const validId =(id: unknown) => typeof id === 'string' && identifier.test(id);
export const validEffort = (effort: unknown) => typeof effort === 'string' && effort.length >= 1 && effort.length <= 40;
export const validModel = (model: unknown) => typeof model === 'string' && MODEL_NAME.test(model);

/** Sender name (by) limit. Reject or truncate excess by request kind. */
export const BY_MAX = 80;

/** Path limit defined in src/shared/input-limits.ts and re-exported by src/backend/input-limits.ts. */
export { PATH_MAX };

/** Text length limit. */
export const TEXT_MAX = 50_000;

/** File and document path limit distinct from PATH_MAX. */
export const FILE_PATH_MAX = 4096;

/** Search name length limit. */
export const SEARCH_NAME_MAX = 200;

/** Rejection for oversized search names. */
export function refuseSearchName(): never {
  throw new WireError(wire('wireWork.request.searchNameLimit', { limit: SEARCH_NAME_MAX }), `찾을 이름은 ${SEARCH_NAME_MAX}자 안으로 입력해 줘.`);
}

/** Check text fields up to three levels deep for values exceeding TEXT_MAX. */
function hasOverlongText(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return value.length > TEXT_MAX;
  if (value === null || typeof value !== 'object' || depth >= 3) return false;
  return Object.values(value).some(item => hasOverlongText(item, depth + 1));
}

/** Report received type and length such as string(36) without exposing the original value. */
export function describeReceived(value: unknown): string {
  if (typeof value === 'string') return `string(${value.length})`;
  if (Array.isArray(value)) return `array(${value.length})`;
  return value === null ? 'null' : typeof value;
}

/** For unmatched requests, prefer text limit errors, then known field errors, then generic shape errors. */
export function rejectInput(request: unknown, issue?: v.BaseIssue<unknown>): never {
  if (hasOverlongText(request)) throw new WireError(wire('wireWork.request.inputLimit'), '요청 내용을 확인해 줘. 입력은 50,000자까지 보낼 수 있어.');
  if (issue?.path) {
    const field = issue.path.map(item => String(item.key)).join('.');
    // Truncate user input tightly but allow room for full schema-defined choices such as role names.
    const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')}…` : text);
    const expected = clip(issue.expected ?? '', 300);
    const received = clip(issue.received ?? '', 80);
    if (expected) {
      throw new WireError(wire('wireWork.request.inputField', { field, expected, received }), `요청 내용을 확인해 줘. ${field} 칸이 맞지 않아(필요: ${expected}, 받은 값: ${received}).`);
    }
    throw new WireError(wire('wireWork.request.inputFieldNoExpect', { field, received }), `요청 내용을 확인해 줘. ${field} 칸이 맞지 않아(받은 값: ${received}).`);
  }
  throw new WireError(wire('wireWork.request.inputShape'));
}

/** Shared validation and parent assignment rejection for temporary conversations as parents or children. */
export function parentUnavailable(): WireError {
  return new WireError(wire('wireWork.request.parentUnavailable'), '임시 대화는 부모나 하위 대화가 될 수 없어.');
}

/** Check shape without v.is type narrowing so readers retain access to original fields. */
export function fits(schema: v.GenericSchema, value: unknown): boolean {
  return v.is(schema, value);
}

// Use schema fragments only for fits checks. Each reader constructs its return object.
export const idSchema = v.pipe(v.string(), v.regex(identifier));
/** Request checking only a conversation ID. */
export const sessionSchema = v.object({ sessionId: idSchema });
export const modelSchema = v.pipe(v.string(), v.regex(MODEL_NAME));
export const effortSchema = v.custom<string>(validEffort);
export const approvalModeSchema = v.picklist(['ask', 'workspace', 'full']);
export const engineSchema = v.picklist(ENGINE_IDS);
export const accountSchema = v.custom<string>(validAccountId);
/** Absolute path string up to PATH_MAX characters. */
export const absolutePathSchema = v.custom<string>(value => typeof value === 'string' && value.length <= PATH_MAX && isAbsolute(value));
/** Request mode. */
/** Reasoning effort, null or omitted. */
export const optionalEffortSchema = v.optional(v.nullable(effortSchema));
/** Account ID, null or omitted. */
export const optionalAccountSchema = v.optional(v.nullable(accountSchema));
/** Engine login ('default') or additional account ID. */
export const defaultOrAccountSchema = v.union([v.literal(DEFAULT_ACCOUNT), accountSchema]);
/** Exclude null and arrays because v.object accepts arrays. */
export const plainObjectSchema = v.custom<Record<string, unknown>>(value => value !== null && typeof value === 'object' && !Array.isArray(value));
/** 64 lowercase hexadecimal digits. */
export const sha256Schema = v.pipe(v.string(), v.regex(/^[\da-f]{64}$/));
/** Nonempty file path up to FILE_PATH_MAX. */
export const filePathSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(FILE_PATH_MAX));
/** Possibly empty file path up to FILE_PATH_MAX. */
export const filePathOrEmptySchema = v.pipe(v.string(), v.maxLength(FILE_PATH_MAX));
/** Possibly empty path up to PATH_MAX. */
export const pathTextSchema = v.pipe(v.string(), v.maxLength(PATH_MAX));
/** NUL-free string up to max characters. Require at least one unless empty is enabled. */
export const noNulTextSchema = (max: number, empty = false) => v.pipe(v.string(), v.minLength(empty ? 0 : 1), v.maxLength(max), v.check(value => !value.includes('\0')));
