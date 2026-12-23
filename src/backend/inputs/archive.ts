// Check the shape of the conversation archive requests.
import * as v from 'valibot';
import { ARCHIVE_DAYS_MAX, type ArchiveRequest } from '../../shared/requests/archive';
import { absolutePathSchema, CONTROL_CHARS, fits, type InputReaders } from './common';

const settingsSchema = v.object({
  afterDays: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(ARCHIVE_DAYS_MAX))),
  compress: v.boolean(),
  // Reading stored settings drops paths with control characters, so refuse them here.
  folder: v.nullable(v.pipe(absolutePathSchema, v.check(path => !CONTROL_CHARS.test(path)))),
});

export const ARCHIVE_INPUTS = {
  'read-archive': () => ({ kind: 'read-archive' }),
  'set-archive': r => fits(settingsSchema, r)
    ? { kind: 'set-archive', afterDays: r.afterDays as number | null, compress: r.compress as boolean, folder: r.folder as string | null } : undefined,
} satisfies InputReaders<ArchiveRequest['kind']>;
