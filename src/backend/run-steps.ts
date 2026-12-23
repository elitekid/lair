// Show checkpoint save and engine startup stage names as post-send progress without a service object.
import { ENGINE_LABELS, type Turn } from '../shared/contracts';
import { wire, wireKo } from '../shared/i18n/wire';
import { setProgress } from './run-end';

/**
 * Set turn progress to the current stage and call changed. Do nothing if live is false after a stop request or a change of turn.
 * The caller evaluates live at call time.
 */
export function markRunStep(turn: Turn, step: 'checkpoint' | 'start', live: boolean, changed: () => void): void {
  if (!live) return;
  if (step === 'start' && !turn.execution) return;
  const text = step === 'checkpoint' ? wire('wireWork.progress.checkpoint') : wire('wireWork.progress.starting', { engine: ENGINE_LABELS[turn.execution!.engine] });
  setProgress(turn, wireKo(text), text);
  changed();
}
