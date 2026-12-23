// Names for backend text, including legacy refusals, diagnostics, exports, sharing drafts, handoffs and delegation results.
// Use the instruction language for engine text and 'ko' for Korean documents. src/renderer/engine-label.ts supplies localized UI names.
import { ENGINE_IDS, ENGINE_LABELS, LAIR_ORIGIN, RETIRED_ENGINE_LABELS, type EngineId } from '../shared/contracts';
import { ENGINE_TEXT, engineText, type InstructionLanguage } from '../shared/engine-text';
import { isRetiredEngine } from '../logic/engines';
/** Name an engine or import source. Mark retired engines found only in old records as unsupported. Preserve unknown values. */
export function originLabel(id: string, language: InstructionLanguage): string {
  const N = engineText(ENGINE_TEXT.names, language);
  return (ENGINE_IDS as readonly string[]).includes(id) ? ENGINE_LABELS[id as EngineId] : isRetiredEngine(id) ? N.retired(RETIRED_ENGINE_LABELS[id]) : id === LAIR_ORIGIN ? N.lairOrigin : id;
}
