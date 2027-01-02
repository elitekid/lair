// Validate engine questions and tool form requests for claude-cli, codex-app-server, stored results and the runner.
// Only the backend checks these shapes. See src/logic/elicitation.ts for form input and response validation.
import type { ApprovalQuestion, ElicitationField, ElicitationRequest } from '../shared/contracts';
import { ELICITATION_TEXT, plain } from '../logic/elicitation';
import { ELICITATION_FIELDS, ELICITATION_OPTIONS } from '../shared/input-limits';
import { storedShape } from './store';

/** Shared question list validation for storage, engine input and the runner. The rule is wQuestions in shape_work.pruv. */
export function validQuestions(value: unknown): value is ApprovalQuestion[] {
  return storedShape('wQuestions', value) !== undefined;
}

/** Require one nonempty answer of up to 4,000 characters per full question and no extra keys. */
export function validAnswers(questions: ApprovalQuestion[], value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const answers = value as Record<string, unknown>;
  return Object.keys(answers).length === questions.length && questions.every(({ question }) => {
    const answer = answers[question];
    return typeof answer === 'string' && answer.trim() !== '' && answer.length <= 4000;
  });
}

/** Compare retried answers for the same decision regardless of key order. */
export function sameAnswers(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
  const left = Object.entries(a ?? {}).sort(([x], [y]) => x.localeCompare(y));
  const right = Object.entries(b ?? {}).sort(([x], [y]) => x.localeCompare(y));
  return left.length === right.length && left.every(([key, value], index) => right[index][0] === key && right[index][1] === value);
}

const ELICITATION_NAME = /^[^\u0000-\u001f\u007f]{1,200}$/;

/** Reject schemas with dictionary field names that could affect the prototype as unrenderable. */
const RESERVED_NAMES = ['__proto__', 'constructor', 'prototype'];

function onlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}
function shortText(value: unknown, maximum = ELICITATION_TEXT): value is string {
  return typeof value === 'string' && value.length <= maximum;
}
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Convert a form schema into fields. Return undefined for unknown shapes or constraints the app cannot validate
 * so the form is marked unrenderable and no constraints are silently ignored.
 */
export function parseElicitationSchema(schema: unknown): ElicitationField[] | undefined {
  if (!plain(schema) || schema.type !== 'object' || !onlyKeys(schema, ['$schema', 'type', 'properties', 'required'])
    || !plain(schema.properties) || (schema.$schema !== undefined && !shortText(schema.$schema, 500))) return;
  const names = Object.keys(schema.properties);
  if (names.length > ELICITATION_FIELDS) return;
  let required: string[] = [];
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || !schema.required.every(name => typeof name === 'string' && names.includes(name))) return;
    required = schema.required as string[];
  }
  const fields: ElicitationField[] = [];
  for (const name of names) {
    const raw = schema.properties[name];
    if (!ELICITATION_NAME.test(name) || RESERVED_NAMES.includes(name) || !plain(raw)) return;
    if ((raw.title !== undefined && !shortText(raw.title, 500)) || (raw.description !== undefined && !shortText(raw.description))) return;
    const field: Partial<ElicitationField> & { name: string } = { name, required: required.includes(name),
      ...(typeof raw.description === 'string' && raw.description ? { description: raw.description } : {}) } as never;
    field.label = typeof raw.title === 'string' && raw.title.trim() ? raw.title : name;
    const common = ['type', 'title', 'description', 'default'];
    if (raw.type === 'boolean') {
      if (!onlyKeys(raw, common) || (raw.default !== undefined && typeof raw.default !== 'boolean')) return;
      field.type = 'boolean';
      if (raw.default !== undefined) field.default = raw.default as boolean;
    } else if (raw.type === 'number' || raw.type === 'integer') {
      if (!onlyKeys(raw, [...common, 'minimum', 'maximum'])) return;
      for (const key of ['minimum', 'maximum', 'default'] as const) {
        if (raw[key] !== undefined && (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]))) return;
      }
      if (raw.type === 'integer' && [raw.minimum, raw.maximum, raw.default].some(value => value !== undefined && !Number.isInteger(value))) return;
      field.type = raw.type;
      if (raw.minimum !== undefined) field.minimum = raw.minimum as number;
      if (raw.maximum !== undefined) field.maximum = raw.maximum as number;
      if (raw.default !== undefined) field.default = raw.default as number;
    } else if (raw.type === 'array') {
      if (!onlyKeys(raw, [...common, 'minItems', 'maxItems', 'items']) || !plain(raw.items)) return;
      let options: { value: string; label: string }[] | undefined;
      if (Array.isArray(raw.items.anyOf) && onlyKeys(raw.items, ['anyOf'])) {
        options = raw.items.anyOf.map(option => plain(option) && onlyKeys(option, ['const', 'title']) && shortText(option.const, 500)
          && shortText(option.title, 500) ? { value: option.const, label: option.title || option.const } : undefined) as never;
      } else if (raw.items.type === 'string' && Array.isArray(raw.items.enum) && onlyKeys(raw.items, ['type', 'enum'])) {
        options = raw.items.enum.map(value => shortText(value, 500) ? { value, label: value } : undefined) as never;
      }
      if (!options || options.length < 1 || options.length > ELICITATION_OPTIONS || options.some(option => !option)
        || new Set(options.map(option => option.value)).size !== options.length) return;
      for (const key of ['minItems', 'maxItems'] as const) if (raw[key] !== undefined && !count(raw[key])) return;
      if (raw.default !== undefined && (!Array.isArray(raw.default) || !raw.default.every(value => options!.some(option => option.value === value))
        || new Set(raw.default).size !== raw.default.length)) return;
      field.type = 'multiselect';
      field.options = options;
      if (raw.minItems !== undefined) field.minItems = raw.minItems as number;
      if (raw.maxItems !== undefined) field.maxItems = raw.maxItems as number;
      if (raw.default !== undefined) field.default = raw.default as string[];
    } else if (raw.type === 'string') {
      let options: { value: string; label: string }[] | undefined;
      if (Array.isArray(raw.oneOf)) {
        if (!onlyKeys(raw, [...common, 'oneOf'])) return;
        options = raw.oneOf.map(option => plain(option) && onlyKeys(option, ['const', 'title']) && shortText(option.const, 500)
          && shortText(option.title, 500) ? { value: option.const, label: option.title || option.const } : undefined) as never;
      } else if (Array.isArray(raw.enum)) {
        if (!onlyKeys(raw, [...common, 'enum', 'enumNames'])) return;
        const titles = raw.enumNames;
        if (titles !== undefined && (!Array.isArray(titles) || titles.length !== raw.enum.length || !titles.every(title => shortText(title, 500)))) return;
        options = raw.enum.map((value, index) => shortText(value, 500)
          ? { value, label: (titles as string[] | undefined)?.[index] || value } : undefined) as never;
      }
      if (options) {
        if (options.length < 1 || options.length > ELICITATION_OPTIONS || options.some(option => !option)
          || new Set(options.map(option => option.value)).size !== options.length
          || (raw.default !== undefined && !options.some(option => option.value === raw.default))) return;
        field.type = 'select';
        field.options = options;
      } else {
        if (!onlyKeys(raw, [...common, 'minLength', 'maxLength', 'format'])) return;
        // Treat uri as unrenderable because we cannot fully validate IP literals, ports and authority syntax.
        if ((raw.format !== undefined && !['email', 'date', 'date-time'].includes(raw.format as string))
          || [raw.minLength, raw.maxLength].some(value => value !== undefined && !count(value))) return;
        if (raw.default !== undefined && !shortText(raw.default)) return;
        field.type = 'string';
        if (raw.format !== undefined) field.format = raw.format as ElicitationField['format'];
        if (raw.minLength !== undefined) field.minLength = raw.minLength as number;
        if (raw.maxLength !== undefined) field.maxLength = raw.maxLength as number;
      }
      if (raw.default !== undefined) field.default = raw.default as string;
    } else return;
    fields.push(field as ElicitationField);
  }
  return fields;
}

/** Validate tool requests with the stored rule (wElicitation in shape_work.pruv). */
export function validElicitation(value: unknown): value is ElicitationRequest {
  return storedShape('wElicitation', value) !== undefined;
}
