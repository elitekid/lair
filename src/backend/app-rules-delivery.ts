// Determine how appInstructions reach the engine.
// Only the binding, request list and delivery mode are needed.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MORE_ENGINE_TEXT } from '../shared/engine-text-more';
import { engineText, type InstructionLanguage } from '../shared/engine-text';
import type { EngineId } from '../shared/core-types';
import { appInstructions } from '../logic/app-instructions';
import type { AppRulesDelivery } from './engine-contract';

interface RulesText { text: string; version: string; chars: number }
/**
 * Include memory candidates and web sources by default. guides selects the condensed version.
 * Enable guides when find_app_action is reachable. If unspecified, appInstructions follows appActions.
 */
export function codexRulesBody(baseRules: string | undefined, language: InstructionLanguage, full: boolean, readOnly: boolean, basic: boolean) {
  const askLines = baseRules === undefined || full ? [] : [
    ...(readOnly ? [] : [engineText(MORE_ENGINE_TEXT.codexWriteByApproval, language).line]),
    ...(basic ? [engineText(MORE_ENGINE_TEXT.codexConfirmByAsking, language).line] : [])];
  return askLines.length ? `${baseRules}\n\n${askLines.join('\n')}` : baseRules;
}

export interface RulesSections { memory?: boolean; web?: boolean; engine?: EngineId; guides?: boolean }
const cache = new Map<string, RulesText>();
// Older versions recorded current instructions even when Codex and Claude used stale ones. Change the version to refresh resumed chats once.
// Bump it again for Grok resumes that previously recorded the current version after receiving just three lines.
const DELIVERY_GENERATION = '3';

/**
 * Build instruction text, version and character count once per language.
 * Include app action rules, memory candidates and web source flags in the cache key because omissions change the text.
 */
function rulesOf(language: InstructionLanguage, appActions: boolean, sections?: RulesSections): RulesText {
  const memory = sections?.memory !== false;
  const web = sections?.web !== false;
  const codex = sections?.engine === 'codex';
  const guides = appActions && sections?.guides !== false;
  const key = `${language}:${appActions ? 'actions' : 'plain'}:${memory ? 'memory' : 'nomemory'}:${web ? 'web' : 'noweb'}:${codex ? 'codex' : 'base'}:${guides ? 'core' : 'full'}`;
  let found = cache.get(key);
  if (!found) {
    const text = appInstructions(language, { appActions, memory, web, guides, ...(codex ? { engine: 'codex' as const } : {}) });
    found = { text, version: createHash('sha256').update(`${text}\n#delivery-${DELIVERY_GENERATION}`).digest('hex').slice(0, 12), chars: text.length };
    cache.set(key, found);
  }
  return found;
}

/** App instructions for engine adapters, cached by language and version. */
export function appRulesText(language: InstructionLanguage, appActions = true, options?: RulesSections): string {
  return rulesOf(language, appActions, options).text;
}

/**
 * Prepare a managed file in the app data directory for engines that read instructions from configuration (OpenCode). Return its path.
 * Reuse existing files named by content hash. Rename a temporary file into place to avoid partial writes.
 * Return undefined on failure so the caller can proceed without instructions.
 */
export async function ensureRulesFile(dataDir: string, engine: string, language: InstructionLanguage, text: string): Promise<string | undefined> {
  try {
    const folder = join(dataDir, 'engine-rules');
    const file = join(folder, `${engine}-${language}-${createHash('sha256').update(text).digest('hex').slice(0, 12)}.md`);
    if (await stat(file).then(info => info.isFile(), () => false)) return file;
    await mkdir(folder, { recursive: true });
    const temporary = `${file}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return file;
  } catch {
    return undefined;
  }
}

/**
 * Record the version and character count of the actual instructions sent in rules.app.
 * For omissions or full text (guides false), add base, the default condensed hash with all sections and matching app action settings.
 * List skipped sections in omitted when applicable. The UI uses these fields to compare with the current default.
 */
export function appInstructionsInfo(language: InstructionLanguage, appActions = true, options?: RulesSections): { version: string; chars: number; base?: string; omitted?: ('memory' | 'web')[] } {
  const { version, chars } = rulesOf(language, appActions, options);
  const omitted: ('memory' | 'web')[] = [...(options?.memory === false ? ['memory' as const] : []), ...(options?.web === false ? ['web' as const] : [])];
  const full = appActions && options?.guides === false;
  if (!omitted.length && !full) return { version, chars };
  return { version, chars, base: rulesOf(language, appActions, { engine: options?.engine }).version, ...(omitted.length ? { omitted } : {}) };
}

type Binding = { threadId?: string; lastTurnId?: string } | undefined;
type RecordedTurns = ReadonlyArray<{ id: string; status?: string; rules?: { app?: { narration?: boolean; version?: string } } }>;

/** Did the binding's last request record receipt of app instructions in rules.app.narration? */
function lastRequestDelivered(binding: Binding, turns: RecordedTurns): boolean {
  return turns.find(turn => turn.id === binding?.lastTurnId)?.rules?.app?.narration === true;
}

/**
 * Does this request give the engine instructions covering progress markers?
 * Record true for system (sent every time) and prefix (added when appRulesPending returns true).
 * thread-start sends only on new threads. Resumes inherit receipt from the binding's last request.
 */
export function narrationDelivered(delivery: AppRulesDelivery, binding: Binding, turns: RecordedTurns): boolean {
  if (delivery !== 'thread-start') return true;
  if (!binding?.threadId) return true;
  return lastRequestDelivered(binding, turns);
}

/**
 * Prefix engines need instructions on new threads and older chats without a delivery record.
 * Skip them when the binding's last request recorded receipt, unless it failed and delivery is uncertain
 * or its recorded version differs from currentVersion because the text changed.
 * For resume-inject, check only bound threads since new threads receive instructions at startup.
 * Reinject if the last request is missing or incomplete, lacks a version or differs from currentVersion.
 * Return undefined for other engines.
 */
export function appRulesPending(delivery: AppRulesDelivery, binding: Binding, turns: RecordedTurns, currentVersion: string): boolean | undefined {
  if (delivery === 'resume-inject') {
    if (!binding?.threadId) return false;
    const last = turns.find(turn => turn.id === binding.lastTurnId);
    return !last || last.status !== 'completed' || !last.rules?.app?.version || last.rules.app.version !== currentVersion;
  }
  if (delivery !== 'prefix') return undefined;
  if (!binding?.threadId) return true;
  const last = turns.find(turn => turn.id === binding.lastTurnId);
  if (last?.rules?.app?.narration !== true) return true;
  return last.status === 'failed' || last.rules.app.version !== currentVersion;
}
