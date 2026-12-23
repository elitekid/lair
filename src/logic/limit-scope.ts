// Match model-specific limit windows such as Claude's weekly Fable limit.
// Model button badges (model-picker) and initial account selection (start-pick) share these rules.
import type { EngineModel, LimitWindow } from '../shared/contracts';

export interface ScopeModel extends Pick<EngineModel, 'id' | 'labelI18n'> { label?: string }

/** Match scope against the ID without a trailing [..] context marker or against the start of the display name. */
export function scopeMatchesModel(scope: string, model: ScopeModel): boolean {
  const wanted = scope.toLowerCase();
  const id = model.id.toLowerCase().replace(/\[[^\]]*\]$/, '');
  // Name derived from the description used to select the Claude runtime model. Older lists may retain only the display name.
  const named = model.id === 'default' && model.labelI18n?.key === 'wireEngine.model.defaultNamed'
    ? model.labelI18n.args?.name : undefined;
  const label = typeof named === 'string' ? named : model.label;
  return id === wanted || !!label?.toLowerCase().startsWith(wanted);
}

/** Unscoped windows can block every model. Check scoped windows only when the model is known. */
export function windowAppliesToModel(window: LimitWindow, model: ScopeModel | undefined): boolean {
  if (!window.scope) return true;
  return !!model && scopeMatchesModel(window.scope, model);
}
