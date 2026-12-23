// Validate request budget decisions. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { BUDGET_SIZES, type BudgetSize } from '../../shared/request-budget';
import { fits, idSchema, type InputReaders } from './common';

const schema = v.object({ sessionId: idSchema, budgetId: idSchema, choice: v.picklist(['extend', 'end']), size: v.optional(v.picklist(BUDGET_SIZES)) });

export const BUDGET_INPUTS = {
  'budget-decide': r => {
    if (!fits(schema, r)) return undefined;
    return { kind: 'budget-decide', sessionId: r.sessionId as string, budgetId: r.budgetId as string, choice: r.choice as 'extend' | 'end', ...(r.size !== undefined ? { size: r.size as BudgetSize } : {}) };
  },
} satisfies InputReaders<'budget-decide'>;
