// Reject new selections of disabled engines using only the enablement map, without service or settings objects.
// Sends, resumes and scheduled runs already using the engine skip this check. assertPublicEngine blocks only engines outside PUBLIC_ENGINE_IDS.
import { ENGINE_LABELS, type EngineId } from '../shared/contracts';
import { LOCAL_MODELS_PUBLIC, type EngineEnabled } from '../shared/engine-release-data';
import { isPublicEngine } from '../logic/engines';
import { ENGINE_SWITCH_REFUSALS } from '../shared/engine-switch';
import { WireError, wire } from '../shared/i18n/wire';

/** Reject new selections of disabled engines with engine-off. The UI checks the code independently of wording. */
export function engineOffRefusal(engine: EngineId): WireError {
  if (!isPublicEngine(engine)) return engineHiddenRefusal(engine);
  return new WireError(wire('wireEngine.switch.engineOff', { engine: ENGINE_LABELS[engine] }), `${ENGINE_LABELS[engine]} 엔진이 꺼져 있어. 설정에서 엔진을 켠 뒤 골라 줘.`, ENGINE_SWITCH_REFUSALS.off);
}

/** Reject new requests for unreleased engines with engine-hidden. Existing history remains accessible. */
export function engineHiddenRefusal(engine: EngineId): WireError {
  return new WireError(wire('wireEngine.switch.engineHidden', { engine: ENGINE_LABELS[engine] }), `${ENGINE_LABELS[engine]} 엔진은 이번 판에서 쓸 수 없어.`, ENGINE_SWITCH_REFUSALS.hidden);
}

/** Reject engines absent from the release with engine-hidden on sends, resumes and scheduled runs. */
export function assertPublicEngine(engine: EngineId): void {
  if (!isPublicEngine(engine)) throw engineHiddenRefusal(engine);
}

/** Reject local model connections hidden in this release with engine-hidden. */
export function localHiddenRefusal(): WireError {
  return new WireError(wire('wireEngine.switch.localHidden'), '로컬 모델 연결은 이번 판에서 쓸 수 없어.', ENGINE_SWITCH_REFUSALS.hidden);
}

/** Enforce engine-hidden for hidden local connections on local-model-connect, local-model-scan and local account creation. */
export function assertLocalModelsPublic(): void {
  if (!LOCAL_MODELS_PUBLIC) throw localHiddenRefusal();
}

/** Reject disabled engines with engine-off and engines outside the release with engine-hidden. */
export function assertEngineOn(engine: EngineId, enabled: EngineEnabled): void {
  if (!enabled[engine]) throw engineOffRefusal(engine);
}
