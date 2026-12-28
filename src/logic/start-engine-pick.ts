import type { EngineId, EngineModel } from '../shared/contracts';
import type { RecoveryStep } from '../shared/recovery-types';
import type { ModelTier } from '../shared/role-policy';
import { RATING_HEADER, type RatingBuffer, type StartPickInput } from './start-pick';
import { tierOf } from './role-policy-core';

type StartPlan = (inputs: readonly StartPickInput[], engine: EngineId, tried: readonly EngineId[]) => RatingBuffer & { positions: Float64Array };
type TierOrder = (tier: ModelTier, ids: string[]) => number[];
let backendOrder: TierOrder | undefined;
let plan: StartPlan;
let lastStep: Readonly<RecoveryStep> | undefined;
const noEngines: readonly EngineId[] = [];

export function bindStartEngine(select: StartPlan, order?: TierOrder): void {
  backendOrder = order;
  plan = select;
}

/** Evaluate first-stage candidates for all engines together. */
export function pickStartEngine(engine: EngineId, inputs: readonly StartPickInput[], tried: readonly EngineId[] = noEngines): RecoveryStep | undefined {
  if (!inputs.length) return undefined;
  const { data, step, positions } = plan(inputs, engine, tried);
  if (step < 0) return undefined;
  const index = data[data[tried.length + 1 + step * RATING_HEADER] + 1];
  const input = inputs[positions[step]];
  const model = input.model!.id;
  const account = input.candidates[index].account;
  if (lastStep && lastStep.engine === input.engine && lastStep.model === model && lastStep.account === account) return lastStep;
  lastStep = Object.freeze({ engine: input.engine, model, account });
  return lastStep;
}

/** Prefer the default model within the same tier and preserve list order for the rest. */
export function* modelsInTier(tier: ModelTier, engineDefaultModel: string, models: readonly Pick<EngineModel, 'id'>[]): Generator<string> {
  if (backendOrder) {
    const ids = [engineDefaultModel, ...models.map(model => model.id)];
    for (const index of backendOrder(tier, ids)) yield ids[index];
    return;
  }
  if (tierOf(engineDefaultModel) === tier) yield engineDefaultModel;
  for (const { id } of models) {
    if (id !== engineDefaultModel && tierOf(id) === tier) yield id;
  }
}

export function tierModels(tier: ModelTier, engineDefaultModel: string, models: readonly Pick<EngineModel, 'id'>[]): string[] {
  return Array.from(modelsInTier(tier, engineDefaultModel, models));
}

export function pickTierModel(tier: ModelTier, engineDefaultModel: string, models: readonly Pick<EngineModel, 'id'>[]): string | undefined {
  if (backendOrder) return modelsInTier(tier, engineDefaultModel, models).next().value as string | undefined;
  return tierOf(engineDefaultModel) === tier ? engineDefaultModel : models.find(model => tierOf(model.id) === tier)?.id;
}
