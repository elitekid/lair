// Scope remote access to files outside the workspace via remote-host outsideFilesEnabled.
// Apply the setting to both file views and AI instructions.
import { wire, WireError } from '../shared/i18n/wire';
import type { Origin } from '../host/request-gate';
import type { CommonRulesView, InstructionFile } from '../shared/rules-types';

type Json = Record<string, unknown>;

const refusal = () => new WireError(wire('wireRemote.refuse.outsideFilesOff'), '원격에서 작업 폴더 밖 파일 보기가 꺼져 있어.');

/** Read the current setting via enabled. Return false without a remote door. */
export function remoteOutside(enabled: () => boolean) {
  /** Deny remote opens outside the workspace when disabled. */
  function gate(origin: Origin, result: { outside?: true; path?: unknown } | null | undefined): void {
    if (origin.kind !== 'remote' || !result?.outside) return;
    if (!enabled()) throw refusal();
  }

  /** Tells the backend to answer as for a caller that may not see outside the workspace. */
  const limit = (): { insideOnly?: true } => enabled() ? {} : { insideOnly: true };

  /**
   * Filter remote AI instruction calls (lair:common-rules). Backend common-rules handles computation and persistence. When disabled,
   * clear text, marked, outside and fileText for user-level and outsideFolder instructions such as home CLAUDE.md and flag them withheld.
   * Remove linked file content from preview.text too. Reject whole-file replacements (file.text) when the original is hidden.
   * Forward creation (null version), cleanup (keep with backend truthiness), linking and block saves without source text. call forwards requests unchanged.
   */
  async function commonRules(origin: Origin, action: unknown, call: (action: unknown) => Promise<unknown>): Promise<unknown> {
    if (origin.kind !== 'remote' || enabled()) return call(action);
    const request = action !== null && typeof action === 'object' ? action as Json : undefined;
    const file = request?.kind === 'save' && request.file !== null && typeof request.file === 'object' ? request.file as Json : undefined;
    if (request?.scope === 'user' && file && !file.keep && file.version !== null) throw refusal();
    // Reject AI preview reads (forAi or engine) because the combined output cannot separate linked file content.
    if (request?.kind === 'read' && request.forAi === true && request.engine !== undefined) throw refusal();
    const result = await call(action);
    const view = result !== null && typeof result === 'object' ? result as CommonRulesView : undefined;
    const preview = view?.preview;
    const hidden = (source: InstructionFile) => source.scope === 'user' || source.outsideFolder === true;
    if (!view || !preview?.sources?.some(hidden)) return result;
    // Remove only the single linked body following base in the instructions (commonRulesText in rules.ts).
    let text = preview.text;
    for (const source of preview.sources) {
      if (!hidden(source) || !source.linked || source.omitted || !source.text) continue;
      const at = text.indexOf(source.text, preview.base.length);
      if (at >= 0) text = text.slice(0, at) + text.slice(at + source.text.length);
    }
    return { ...view, preview: { ...preview, text, sources: preview.sources.map(source => hidden(source) ? withheld(source) : source) } };
  }

  return { gate, limit, commonRules };
}

function withheld({ fileText: _file, marked: _marked, outside: _outside, ...source }: InstructionFile): InstructionFile {
  return { ...source, text: '', withheld: true };
}
