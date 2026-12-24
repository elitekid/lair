// Developer instructions sent to the engine must use the parser delimiters from src/shared/reply-blocks.ts.
// A mismatch leaves blocks in the reply body and the chips and report empty.
// The UI displays these app instructions verbatim.
import { NEXT_DELIM, REPORT_DELIM } from '../shared/reply-blocks.js';
import { engineText, ENGINE_TEXT, type EngineLanguage } from '../shared/engine-text.js';
import type { EngineId } from '../shared/core-types.js';

// This module assembles rule text from appRules in src/shared/engine-text.ts.
// Each request's app context supplies the reply language name, so omit it here.
// Rule details
// - next uses the follow-up instructions from product-rules.ts verbatim.
// - report fills the result card's agent report field. The app does not present it as verified fact.
// - narration marks "› " lines for folding in the UI. See src/logic/narration.ts for detection.
// - question uses an in-chat choice card when the question tool is available.
// - mention covers paths inserted by the composer's @ picker.
// - processLifetime covers shell command and server lifetimes.
// - newWork requires calling restart_and_continue with kind new_work first.
// - appActions directs the engine to use find_app_action and run_app_action.

/**
 * Build the instructions used by desktop and mobile views and by instruction version and length calculations.
 * Join sections with blank lines in order of report, memory, follow-ups, questions, web sources, everyday replies,
 * @ paths, mid-task feedback, appData and newWork (always included), app actions, sub-sessions, process lifetime, narration and reply language.
 * Only explicit false flags omit app actions and sub-sessions together, memory or web sources. Callers pass their existing settings.
 * With guides enabled (default when appActions is enabled), use *Core for memory, questions, new work, app actions, sub-sessions
 * and process lifetime. Read full sections via find_app_action's guide. Disable guides for full text when that tool is unavailable.
 * Setting appActions to false always disables guides.
 */
/** Include web search and shared memory lines in everyday replies only when their respective settings are enabled. */
function everydayRule(rule: { head: string; search: string; before: string[]; memory: string; after: string[] }, web: boolean, memory: boolean): string {
  return [rule.head, ...(web ? [rule.search] : []), ...rule.before, ...(memory ? [rule.memory] : []), ...rule.after].join('\n');
}

export function appInstructions(language: EngineLanguage, options?: { appActions?: boolean; memory?: boolean; web?: boolean; engine?: EngineId; guides?: boolean }): string {
  const rules = engineText(ENGINE_TEXT.appRules, language);
  const core = options?.appActions !== false && options?.guides !== false;
  // Use a single compact core text where available. Assemble sections if web, memory or app actions are disabled.
  const slim = core && options?.memory !== false && options?.web !== false ? rules.coreBody(options?.engine === 'codex' ? rules.nextCodex(NEXT_DELIM) : rules.next(NEXT_DELIM)) : '';
  if (slim) return slim;
  return [rules.report(REPORT_DELIM), ...(options?.memory === false ? [] : [options?.appActions === false ? rules.memoryManual : core ? rules.memoryCore : rules.memory()]), options?.engine === 'codex' ? rules.nextCodex(NEXT_DELIM) : rules.next(NEXT_DELIM),
    core ? rules.questionCore : rules.question(), ...(options?.web === false ? [] : [rules.web()]), everydayRule(rules.everyday, options?.web !== false, options?.memory !== false), rules.mention(), rules.feedback(), rules.appData(), core ? rules.newWorkCore : rules.newWork(),
    ...(options?.appActions === false ? [] : core ? [rules.appActionsCore, rules.subSessionsCore] : [rules.appActions(), rules.subSessions()]),
    core ? rules.processLifetimeCore : rules.processLifetime(), rules.narration(), rules.answerLanguage()].join('\n\n');
}

/** Final note in the instructions view explaining that each request specifies its reply language separately. */
export function appInstructionsViewNote(language: EngineLanguage): string {
  return engineText(ENGINE_TEXT.appRules, language).viewNote();
}

// Call appInstructions(language) with the conversation's instruction language to avoid fixing it at module initialization.

/** Ignore import source comments and line ending differences only when comparing a file with personal rules. */
export function instructionKey(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').replace(/^<!-- from [^\n]+ -->\n/, '');
}
