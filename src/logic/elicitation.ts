// Validate form input and responses for tool requests from MCP servers. The UI's live checks, backend intake and storage checks,
// and phone response checks share these pure functions in src/logic to keep validation consistent.
// This folder imports only src/shared and src/logic. The logic-stays-pure rule in .dependency-cruiser.cjs excludes Node built-ins, npm and Electron.
// Return wire dictionary keys (wire-work.ts, wireWork.elicit.*) so the UI and backend can each render errors in their own language.
import type { ElicitationField, ElicitationRequest, ElicitationValue } from '../shared/contracts';
import { wire, wireKo, t as wireText, type WireText } from '../shared/i18n/wire';

/** Maximum code points per text field. Schema length checks in src/backend/approval-shapes.ts use the same limit. */
export const ELICITATION_TEXT = 4000;

/** Count code points as required by the schema. */
function points(value: string): number {
  if (!/[\uD800-\uDBFF]/.test(value)) return value.length;
  let total = 0;
  for (const _ of value) total++;
  return total;
}
/** Check for a real calendar date, accounting for leap years. */
function calendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}
function validDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return Boolean(match) && calendarDate(Number(match![1]), Number(match![2]), Number(match![3]));
}
/** RFC 3339 date-time with a required time zone (Z or ±hh:mm). */
function validDateTime(value: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!match || !validDate(match[1])) return false;
  const [hour, minute, second] = [Number(match[2]), Number(match[3]), Number(match[4])];
  if (hour > 23 || minute > 59 || second > 59) return false;
  return match[5] === undefined || (Number(match[5]) <= 23 && Number(match[6]) <= 59);
}

/** Accept only an unquoted dot-atom local part and at least two dot-separated domain labels. Other valid addresses fall outside this subset. */
function validEmail(value: string): boolean {
  const at = value.indexOf('@');
  if (at < 1 || at !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, at);
  const labels = value.slice(at + 1).split('.');
  return local.length <= 64 && /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local)
    && labels.length >= 2 && labels.every(label => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
}
/** Validate the original RFC 3986 URI with a required scheme, permitted characters and valid %HH escapes only. */
function validUri(value: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return false;
  if (!/^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*$/.test(value)) return false;
  if (/%(?![0-9A-Fa-f]{2})/.test(value)) return false;
  return (value.match(/#/g) ?? []).length <= 1 && (value.match(/[[\]]/g) ?? []).length % 2 === 0;
}

export function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Return only HTTP and HTTPS URLs that the UI can open in URL mode. */
export function elicitationOpenUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > 4096) return;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
  } catch { return; }
}

/**
 * Validate form input. Omit optional fields with empty text, empty selections or missing values. Preserve false and 0.
 * Report failures by field name. Unknown field names also fail validation.
 */
export function checkElicitationContent(fields: ElicitationField[], input: unknown, keepEmpty = false):
  { ok: true; content: Record<string, ElicitationValue> } | { ok: false; errors: Record<string, WireText> } {
  // Use a dictionary without a prototype because the tool supplies the field names.
  const errors: Record<string, WireText> = Object.create(null);
  const content: Record<string, ElicitationValue> = Object.create(null);
  if (!plain(input)) return { ok: false, errors: { '': wire('wireWork.elicit.issue.shape') } };
  for (const name of Object.keys(input)) if (!fields.some(field => field.name === name)) errors[name] = wire('wireWork.elicit.issue.unknownField');
  for (const field of fields) {
    const value = Object.prototype.hasOwnProperty.call(input, field.name) ? input[field.name] : undefined;
    // With keepEmpty, treat empty strings and arrays used as defaults as values and check only the schema.
    const empty = value === undefined || value === null || (!keepEmpty && ((typeof value === 'string' && value === '') || (Array.isArray(value) && value.length === 0)));
    if (empty) {
      if (field.required) errors[field.name] = wire('wireWork.elicit.issue.required');
      continue;
    }
    const fail = (reason: WireText) => { errors[field.name] = reason; };
    if (field.type === 'boolean') {
      if (typeof value !== 'boolean') fail(wire('wireWork.elicit.issue.boolean')); else content[field.name] = value;
    } else if (field.type === 'number' || field.type === 'integer') {
      if (typeof value !== 'number' || !Number.isFinite(value)) fail(wire('wireWork.elicit.issue.number'));
      else if (field.type === 'integer' && !Number.isInteger(value)) fail(wire('wireWork.elicit.issue.integer'));
      else if (field.minimum !== undefined && value < field.minimum) fail(wire('wireWork.elicit.issue.minimum', { n: field.minimum }));
      else if (field.maximum !== undefined && value > field.maximum) fail(wire('wireWork.elicit.issue.maximum', { n: field.maximum }));
      else content[field.name] = value;
    } else if (field.type === 'select') {
      if (typeof value !== 'string' || !field.options?.some(option => option.value === value)) fail(wire('wireWork.elicit.issue.option')); else content[field.name] = value;
    } else if (field.type === 'multiselect') {
      if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && field.options?.some(option => option.value === item))
        || new Set(value).size !== value.length) fail(wire('wireWork.elicit.issue.option'));
      else if (field.minItems !== undefined && value.length < field.minItems) fail(wire('wireWork.elicit.issue.minItems', { n: field.minItems }));
      else if (field.maxItems !== undefined && value.length > field.maxItems) fail(wire('wireWork.elicit.issue.maxItems', { n: field.maxItems }));
      else content[field.name] = value as string[];
    } else if (typeof value !== 'string') fail(wire('wireWork.elicit.issue.text'));
    else {
      const length = points(value);
      if (length > ELICITATION_TEXT) fail(wire('wireWork.elicit.issue.tooLong', { n: ELICITATION_TEXT }));
      else if (field.minLength !== undefined && length < field.minLength) fail(wire('wireWork.elicit.issue.minLength', { n: field.minLength }));
      else if (field.maxLength !== undefined && length > field.maxLength) fail(wire('wireWork.elicit.issue.tooLong', { n: field.maxLength }));
      else if (field.format === 'email' && !validEmail(value)) fail(wire('wireWork.elicit.issue.email'));
      else if (field.format === 'uri' && !validUri(value)) fail(wire('wireWork.elicit.issue.uri'));
      else if (field.format === 'date' && !validDate(value)) fail(wire('wireWork.elicit.issue.date'));
      else if (field.format === 'date-time' && !validDateTime(value)) fail(wire('wireWork.elicit.issue.dateTime'));
      else content[field.name] = value;
    }
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, content };
}

/**
 * Validate tool responses for both backend and phone requests. Return content to store on success or a rejection message on failure.
 */
export function checkElicitationResponse(info: ElicitationRequest, action: unknown, content: unknown):
  { ok: true; content?: Record<string, ElicitationValue> } | { ok: false; error: WireText } {
  if (action !== 'accept' && action !== 'decline' && action !== 'cancel') return { ok: false, error: wire('wireWork.elicit.reject.action') };
  if (action !== 'accept') return content !== undefined && content !== null ? { ok: false, error: wire('wireWork.elicit.reject.contentOnDecline') } : { ok: true };
  if (info.mode === 'unsupported') return { ok: false, error: wire('wireWork.elicit.reject.unsupported') };
  if (info.mode === 'form') {
    const checked = checkElicitationContent(info.fields ?? [], content ?? {});
    if (!checked.ok) {
      const entries = Object.entries(checked.errors).slice(0, 3);
      // Widen the English dictionary's narrow key type only at this call site.
      const english = (reason: WireText) => (wireText.in as (language: 'en', key: string, params?: Record<string, string | number>) => string)('en', reason.key, reason.args);
      const detailKo = entries.map(([name, reason]) => `${name ? `${name}: ` : ''}${wireKo(reason)}`).join(' ');
      const detailEn = entries.map(([name, reason]) => `${name ? `${name}: ` : ''}${english(reason)}`).join(' ');
      // The Korean template declares only detailKo. Pass a variable so the arguments also include detailEn, as in remote-lifecycle.ts.
      const args = { detailKo, detailEn };
      return { ok: false, error: wire('wireWork.elicit.reject.fields', args) };
    }
    return { ok: true, content: checked.content };
  }
  return content !== undefined && content !== null ? { ok: false, error: wire('wireWork.elicit.reject.contentOnUrl') } : { ok: true };
}

/** Compare saved answers independently of key order to detect retries of the same response. */
export function sameElicitationContent(a: unknown, b: unknown): boolean {
  const sorted = (value: unknown): string => JSON.stringify(plain(value)
    ? Object.keys(value).sort().map(key => [key, Array.isArray(value[key]) ? [...(value[key] as unknown[])].sort() : value[key]]) : value ?? null);
  return sorted(a) === sorted(b);
}
