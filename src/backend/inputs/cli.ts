// Validate cli-overview terminal command queries. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { CLI_LIST_MAX_LIMIT } from '../../shared/cli-door';
import { fits, type InputReaders } from './common';

type CliInputKind = 'cli-overview';

const cliOverviewSchema = v.object({ limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(CLI_LIST_MAX_LIMIT))) });

export const CLI_INPUTS = {
  'cli-overview': r => {
    if (!fits(cliOverviewSchema, r)) return undefined;
    return { kind: 'cli-overview', ...(r.limit !== undefined ? { limit: r.limit as number } : {}) };
  },
} satisfies InputReaders<CliInputKind>;
