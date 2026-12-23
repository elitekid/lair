// Build UI engine status from required values and functions without a service object.
import { ENGINE_IDS, type EngineAccountView, type EngineInfo, type EngineId, type EngineLoginView, type EngineModel } from '../shared/contracts';
import { wire } from '../shared/i18n/wire';
import { isAcpEngine } from '../logic/engines';
import { AGENTS } from './acp/agents';
import type { CodingEngine } from './engine-contract';
import { fallbackModels, modelProcesses } from './engine-model-cache';
import { accountUseCountsFromSessions } from './process-native';

type ViewEngine = Pick<CodingEngine, 'defaultModel' | 'capabilities' | 'fallbackModels' | 'login' | 'loginConfirmed'>;

export interface EngineViewDeps {
  info(id: EngineId): EngineInfo;
  engine(id: EngineId): ViewEngine;
  loginView(id: EngineId): EngineLoginView | undefined;
  accountViews(id: EngineId): EngineAccountView[];
}

function fallbackModel(id: string): EngineModel {
  return id === 'default' ? { id, label: '기본 모델', labelI18n: wire('wireEngine.model.default') } : { id, label: id };
}

// Share Pruv results across views by model presence, ACP support and mode count.
let viewPlans: readonly number[] | undefined;
function viewPlan(models: number, acp: boolean, modes: number): number {
  const plans = viewPlans ??= modelProcesses().viewTable();
  return plans[Number(!!models) + Number(acp) * 2 + Math.min(modes, 4) * 4];
}

export function engineModels(models: EngineModel[] | undefined, fallback: string[]): EngineModel[] {
  const plan = viewPlan(models?.length ?? 0, false, 0);
  return plan & 1 ? fallbackModels(fallback, fallbackModel) : models!;
}

/** Collect only per-extra-account session counts needed for one view. */
export function accountUseCounts(sessions: Parameters<typeof accountUseCountsFromSessions>[0]): ReadonlyMap<string, number> {
  return accountUseCountsFromSessions(sessions);
}

/**
 * Include the engine connection's fallback list only when status has neither an engine-reported nor a stored list.
 * engine-model-cache populates status with stored lists first when applying check results.
 */
export function engineViews(deps: EngineViewDeps): Record<EngineId, EngineInfo> {
  const views = {} as Record<EngineId, EngineInfo>;
  for (let i = 0; i < ENGINE_IDS.length; i++) {
    const id = ENGINE_IDS[i];
    const info = deps.info(id);
    const engine = deps.engine(id);
    const login = deps.loginView(id);
    const accounts = deps.accountViews(id);
    const capabilities = { ...engine.capabilities };
    const view: EngineInfo = {
      ...info,
      defaultModel: engine.defaultModel,
      capabilities,
      models: info.models,
    };
    if (engine.loginConfirmed !== undefined) view.loginConfirmed = engine.loginConfirmed;
    if (engine.login) view.appLogin = true;
    if (login) view.login = { ...login };
    if (accounts.length) view.accounts = accounts;
    views[id] = view;

    const acp = isAcpEngine(id);
    const plan = viewPlan(view.models?.length ?? 0, acp, capabilities.workerModes?.length ?? 0);
    if (acp && (plan & 2)) {
      const note = AGENTS[id].workerNote;
      if (note) capabilities.workerNote = note;
    }
    if (plan & 1) view.models = engine.fallbackModels.map(fallbackModel);
  }
  return views;
}
