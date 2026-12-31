/** Prepare inputs shared with Node and the screen for the native phone projections. */
import { isAbsolute, relative, sep } from 'node:path';
import { processes } from '../backend/process-native';
import type { CommonMemoryResult, CommonMemorySource, ProjectSourceList } from '../shared/contracts';
import type { ScheduleRepeat, ScheduleRun, ScheduleView } from '../shared/schedules';
import type { SCHEDULE_REPEAT_KINDS } from './phone-contract';
import { scheduleFailureUnseen, scheduleRunEvent } from '../logic/schedule-details';
import { isWireText, wire, wireLocal } from '../shared/i18n/wire';

type Json = Record<string, unknown>;

export function answerBytes(kind: string, input: unknown): Uint8Array {
  return processes().phoneAnswer(kind, JSON.stringify(input));
}

export function answerObject(bytes: Uint8Array): Json {
  return JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')) as Json;
}

export function scrub(text: string): string { return processes().phoneScrubText(text); }

/** Apply the same scrub to string arguments for localized messages, preserving numbers. */
export function scrubWireArgs(args: Record<string, string | number>): Record<string, string | number> {
  return Object.fromEntries(Object.entries(args).map(([name, value]) => [name, typeof value === 'string' ? scrub(value) : value]));
}

/** Copy valid runtime fooI18n wire keys and arguments alongside foo as outKey + 'I18n'. */
export function putI18n(target: Json, outKey: string, source: unknown, field: string, scrubArgs = false): void {
  const value = (source as Record<string, unknown> | null | undefined)?.[`${field}I18n`];
  if (isWireText(value)) target[`${outKey}I18n`] = { key: value.key, ...(value.args ? { args: scrubArgs ? scrubWireArgs(value.args) : { ...value.args } } : {}) };
}

/** Copy fooI18n only for valid WireTexts matching the source array length, with null for missing keys. Apply scrubArgs when requested. Mismatches fall back to source text. */
export function putI18nList(target: Json, outKey: string, source: unknown, field: string, rawLength: number, scrubArgs = false): void {
  const value = (source as Record<string, unknown> | null | undefined)?.[`${field}I18n`];
  if (!Array.isArray(value) || value.length !== rawLength) return;
  if (!value.every(item => item === null || isWireText(item))) return;
  if (!value.some(item => item !== null)) return;
  target[`${outKey}I18n`] = value.map(item => item === null ? null
    : { key: item.key, ...(item.args ? { args: scrubArgs ? scrubWireArgs(item.args) : { ...item.args } } : {}) });
}

/** Return a slash-separated project-relative path, or undefined for copies and external files so only the name appears. */
function projectRelative(projectPath: string | undefined, path: string, mode: string): string | undefined {
  if (mode !== 'reference' || !projectPath || !path) return undefined;
  const rel = relative(projectPath, path);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join('/');
}

export function sourceInput(list: ProjectSourceList, projectPath: string | undefined) {
  return { ...list, items: list.items.map(item => ({ ...item, path: projectRelative(projectPath, item.path, item.mode) })) };
}

/** Source and owner session IDs referenced by one memory. */
function memorySessionIdsOf(item: { sessionId?: string; source?: CommonMemorySource }): string[] {
  return [...(item.source ? [item.source.sessionId] : []), ...(item.sessionId !== undefined ? [item.sessionId] : [])];
}

/** Sessions to look up before the projection: shared memory lists, history, successful memory and conflicting current values may name temporary ones. */
export function memorySessionIds(result: CommonMemoryResult): string[] {
  if (!result.ok) return result.current ? memorySessionIdsOf(result.current) : [];
  if (result.kind === 'list') return result.memories.flatMap(memorySessionIdsOf);
  if (result.kind === 'list-log') return result.entries.flatMap(memorySessionIdsOf);
  if (result.kind === 'changed') return result.memory ? memorySessionIdsOf(result.memory) : [];
  if (result.kind === 'read-revisions') return result.items.flatMap(item => item.sessionId !== undefined ? [item.sessionId] : []);
  return [];
}

// Event, end reason, phase and skip reason types derive directly from src/shared/schedule-lists.ts and need no comparison.
// Recurrence uses a handwritten discriminated union. Fail compilation if its kinds diverge from the phone contract.
type Covers<Listed extends string, Actual extends string> = [Exclude<Actual, Listed>] extends [never] ? [Exclude<Listed, Actual>] extends [never] ? true : never : never;
const SCHEDULE_LISTS_MATCH: [
  Covers<(typeof SCHEDULE_REPEAT_KINDS)[number], ScheduleRepeat['kind']>,
] = [true];
void SCHEDULE_LISTS_MATCH;

function scheduleRunInput(run: ScheduleRun) {
  if (run.phase !== 'failed' || !run.precheckFail || !run.errorTail || !isWireText(run.errorI18n)) return run;
  const tail = wire('wireWork.schedule.precheckTail', { tail: run.errorTail });
  // The native projection clips both reasons.
  const reasons = {
    reason: `${wireLocal(run.errorI18n, run.error ?? '', 'ko')} ${wireLocal(tail, '', 'ko')}`,
    reasonEn: `${wireLocal(run.errorI18n, run.error ?? '', 'en')} ${wireLocal(tail, '', 'en')}`,
  };
  return { ...run, composedErrorI18n: wire('wireWork.schedule.failureDetail', reasons) };
}

export function scheduleInput(view: ScheduleView) {
  return { ...view, runs: view.runs.map(scheduleRunInput), matchesFailureFilter: scheduleFailureUnseen(view), runEvent: scheduleRunEvent(view) };
}
