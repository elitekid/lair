import { AUTO_COMPACT_MAX_TOKENS, AUTO_COMPACT_MIN_TOKENS, ENGINE_IDS, type EngineId, type EngineInfo, type Session, type SettingsProposalItem } from '../shared/contracts';
import { isEngineOn, visibleEngineIds } from '../logic/engines';
import type { EngineEnabled } from '../shared/engine-release-data';
import { topicDone } from '../logic/settings-topics';
import { SETTINGS_TOPICS } from '../shared/settings-topics';
import { SETTINGS, SETTING_IDS, NEW_CHAT_EFFORT_SEP, QUICK_SETUP_IDS, type SettingId, type SettingValue, type QuickSetupId, type SettingRisk } from '../shared/settings-catalog';
import { APPROVAL_RANK } from '../shared/core-types';
import type { AvailableModel, RolePolicy } from '../shared/role-policy';
import { recoverySettingsOf, type AppSettings } from './store';
import { effectiveAutoCompact } from './context-cap';

/** Read values and their associated originals together. */
export interface SettingContext {
  settings: Readonly<Pick<AppSettings, 'answerLanguage' | 'answerDetail' | 'changeMarks' | 'emptyPaneOpen' | 'autoCompactTokens' | 'claudeUserMcp' | 'codexUserMcp' | 'delegation' | 'newChat' | 'osNotifications' | 'recovery'>>;
  defaults: { engine: EngineId; models: Record<EngineId, string>; efforts?: Partial<Record<EngineId, string>>; speeds?: Partial<Record<EngineId, string>>; accounts: Partial<Record<EngineId, string | null>> };
  session?: Session;
  projectPolicy?: RolePolicy;
}
export function comparisonKey(value: unknown): string {
  const normalize = (item: unknown): unknown => Array.isArray(item) ? item.map(normalize)
    : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, normalize(v)])) : item;
  return JSON.stringify(normalize(value ?? null));
}
export function readSetting(id: SettingId, context: SettingContext): { value?: SettingValue; key?: string; record?: unknown } {
  const { settings: s, defaults: d, session } = context;
  const recovery = recoverySettingsOf(s.recovery);
  if (id.endsWith('delegation-preset')) {
    const policy = id === 'project-delegation-preset' ? context.projectPolicy : id === 'session-delegation-preset' ? session?.rolePolicy : s.delegation?.policy;
    return { value: policy ? policy.preset ?? 'custom' : 'none', key: comparisonKey(policy), record: structuredClone(policy ?? null) };
  }
  switch (id) {
    case 'answer-language': return { value: s.answerLanguage ?? 'screen' };
    case 'answer-detail': return { value: s.answerDetail ?? 'simple' };
    case 'change-marks': return { value: s.changeMarks !== false };
    case 'empty-pane-open': return { value: s.emptyPaneOpen ?? 'grow' };
    case 'new-chat-model': return { value: `${d.engine}/${d.models[d.engine]}${d.speeds?.[d.engine] ? `|${d.efforts?.[d.engine] ?? ''}|${d.speeds[d.engine]}` : d.efforts?.[d.engine] ? `|${d.efforts[d.engine]}` : ''}`,
      key: comparisonKey({ engine: d.engine, models: d.models, efforts: d.efforts ?? {}, speeds: d.speeds ?? {}, accounts: d.accounts }), record: structuredClone(s.newChat ?? null) };
    case 'approval': return { value: s.newChat?.approval ?? 'full' };
    case 'notifications': return { value: s.osNotifications };
    case 'auto-compact': return { value: String(effectiveAutoCompact(s.autoCompactTokens) ?? 'off') };
    case 'recovery-auto-resume': return { value: recovery.autoResume };
    case 'recovery-on-limit': return { value: recovery.onLimit };
    case 'recovery-overload-fallback': return { value: recovery.overloadFallback };
    case 'delegation': return { value: s.delegation?.enabled === true };
    case 'claude-user-mcp': return { value: s.claudeUserMcp === true };
    case 'codex-user-mcp': return { value: s.codexUserMcp !== false };
    case 'session-memory': return { value: session?.memoryOff !== true };
    default: return {};
  }
}
/** speedListed checks engine/model speed IDs against the account list, preferring the default account if present. If unlisted, only an empty third field is valid. */
export function settingValueAllowed(id: SettingId, value: unknown, models: readonly string[], speedListed?: (engine: EngineId, model: string, speed: string) => boolean): boolean {
  const def = SETTINGS[id];
  if (def.apply === 'open') return value === undefined;
  if (def.type === 'bool') return typeof value === 'boolean';
  if (id === 'new-chat-model' && typeof value === 'string') {
    const [choice, effort, speed, ...rest] = value.split(NEW_CHAT_EFFORT_SEP);
    if (rest.length) return false;
    if (!models.includes(effort ? `${choice}${NEW_CHAT_EFFORT_SEP}${effort}` : choice) || (effort === '' && speed === undefined)) return false;
    const slash = choice.indexOf('/');
    return !speed || (speedListed?.(choice.slice(0, slash) as EngineId, choice.slice(slash + 1), speed) ?? false);
  }
  if (id === 'auto-compact' && typeof value === 'string' && /^\d+$/.test(value)) return Number(value) >= AUTO_COMPACT_MIN_TOKENS && Number(value) <= AUTO_COMPACT_MAX_TOKENS;
  return typeof value === 'string' && (def.dynamic ? models : def.values ?? []).includes(value);
}
/** Proposals saved before the screen role was removed still carry it in policy records and comparison keys. */
export function withoutScreenRole<T>(policy: T): T {
  delete (policy as { roles?: { screen?: unknown } } | null)?.roles?.screen;
  return policy;
}
export function sameSetting(read: ReturnType<typeof readSetting>, value: SettingValue | undefined, key?: string): boolean {
  return read.value === value && (key === undefined || read.key === comparisonKey(withoutScreenRole(JSON.parse(key))));
}
/** Match settings UI model candidates, excluding default model aliases. */
export function usableEngine(info: EngineInfo): boolean {
  return info.available && !info.install;
}
export function policyModels(views: Record<EngineId, EngineInfo>, enabled: EngineEnabled): AvailableModel[] {
  return ENGINE_IDS.flatMap(engine => isEngineOn(engine, enabled) && ['ready', 'checking', 'unknown'].includes(views[engine].state) && !views[engine].install && views[engine].capabilities?.worker
    ? (views[engine].models ?? []).filter(m => m.id !== 'default').map(m => ({ engine, model: m.id,
      efforts: m.efforts?.map(e => e.value), modes: views[engine].capabilities?.workerModes ?? [] })) : []);
}
export function modelValues(views: Record<EngineId, EngineInfo>, enabled: EngineEnabled): { values: string[]; truncated: EngineId[] } {
  const values: string[] = [], truncated: EngineId[] = [];
  for (const engine of visibleEngineIds(views, undefined, enabled)) {
    if (!usableEngine(views[engine])) continue;
    const all = (views[engine].models ?? []).filter(m => m.id !== 'default').flatMap(m =>
      [`${engine}/${m.id}`, ...(m.efforts ?? []).map(e => `${engine}/${m.id}|${e.value}`)]);
    values.push(...all.slice(0, 20));
    if (all.length > 20) truncated.push(engine);
  }
  return { values, truncated };
}
const CAUTION_IDS: ReadonlySet<SettingId> = new Set<SettingId>(['new-chat-model', 'approval', 'recovery-auto-resume', 'recovery-on-limit',
  'recovery-overload-fallback', 'delegation', 'delegation-preset', 'claude-user-mcp', 'codex-user-mcp',
  'project-delegation-preset', 'session-delegation-preset', 'session-memory']);

/**
 * Classify changes by direction. Expanding automatic approval, external transmission, costs or engine access warrants caution. Narrowing is normal.
 * 'open' items are normal because they change no values.
 */
export function settingRisk(id: SettingId, from: SettingValue | undefined, to: SettingValue | undefined): SettingRisk {
  if (!CAUTION_IDS.has(id)) return 'normal';
  switch (id) {
    case 'new-chat-model':
    case 'delegation-preset': case 'project-delegation-preset': case 'session-delegation-preset':
      return 'caution';
    case 'approval': {
      const rank = APPROVAL_RANK as Readonly<Record<string, number>>;
      return (rank[String(to)] ?? 2) > (rank[String(from)] ?? 2) ? 'caution' : 'normal';
    }
    // Automatic retries consume usage and switching engines also warrants caution. Restricting to stop is normal.
    case 'recovery-on-limit': return to === 'stop' ? 'normal' : 'caution';
    // Enabling expands automatic execution, external transmission or memory sharing.
    case 'recovery-overload-fallback': case 'delegation': case 'claude-user-mcp': case 'codex-user-mcp':
    case 'recovery-auto-resume': case 'session-memory':
      return to === true ? 'caution' : 'normal';
    default: return 'normal';
  }
}
/** speedIds lists engine/model speeds using speedListed criteria. Keep this AI-only text in English. */
export function catalogText(context: SettingContext, models: readonly string[], fromSession: boolean, speedIds?: (engine: EngineId, model: string) => readonly string[]): string {
  return SETTING_IDS.filter(id => fromSession || SETTINGS[id].scope === 'global').map(id => {
    const def = SETTINGS[id], read = readSetting(id, context);
    const caution = CAUTION_IDS.has(id);
    let valueNote = '';
    if (id === 'auto-compact') valueNote = `; or any whole number of tokens from ${AUTO_COMPACT_MIN_TOKENS} to ${AUTO_COMPACT_MAX_TOKENS}, off=the engine compacts at its own point`;
    if (id === 'new-chat-model') {
      const speeds: Record<string, readonly string[]> = {};
      for (const choice of new Set(models.map(value => value.split(NEW_CHAT_EFFORT_SEP)[0]))) {
        const slash = choice.indexOf('/');
        const ids = speedIds?.(choice.slice(0, slash) as EngineId, choice.slice(slash + 1)) ?? [];
        if (ids.length) speeds[choice] = ids;
      }
      valueNote = `; speed=append "${NEW_CHAT_EFFORT_SEP}<speedId>" as a third field ("engine/model${NEW_CHAT_EFFORT_SEP}${NEW_CHAT_EFFORT_SEP}<speedId>" without effort), empty third field resets to the default speed, omit it to keep the current speed; speeds=${JSON.stringify(speeds)}`;
    }
    return `${id}: scope=${def.scope}; apply=${def.apply}; allowed=${JSON.stringify(def.type === 'bool' ? ['true', 'false'] : def.dynamic ? models : def.values ?? [])}${valueNote}; current=${JSON.stringify(typeof read.value === 'boolean' ? String(read.value) : read.value ?? null)}; cautionPossible=${caution}`;
  }).join('\n');
}
/** Check both the answer indicator and actual persistence. */
export function pendingQuickSetup(settings: Readonly<Pick<AppSettings, 'quickSetup' | 'newChat' | 'approvalConsent' | 'delegation' | 'answerLanguage'>>): QuickSetupId[] {
  if (settings.quickSetup?.skippedAt) return [];
  return QUICK_SETUP_IDS.filter(id => !settings.quickSetup?.answered?.includes(id) && (
    id === 'work-style' ? !settings.newChat?.approval && !settings.approvalConsent
      : id === 'engine' ? !settings.newChat || !Object.keys(settings.newChat.models ?? {}).length
        : id === 'delegation-preset' ? !settings.delegation?.policy && !settings.delegation?.policyInvalid
          : id === 'answer-language' ? settings.answerLanguage === undefined : true));
}
export function markQuickSetup(settings: Pick<AppSettings, 'quickSetup'>, id: QuickSetupId): void {
  settings.quickSetup = { ...settings.quickSetup, answered: [...new Set([...(settings.quickSetup?.answered ?? []), id])] };
}
export function trimProposals<T extends { items: SettingsProposalItem[] }>(proposals: T[]): T[] {
  const kept = [...proposals];
  while (kept.length > 30) {
    const discard = kept.findIndex((p, index) => index < kept.length - 1 && !p.items.some(i => i.state === 'applied'));
    kept.splice(discard < 0 ? 0 : discard, 1);
  }
  return kept;
}
/**
 * Append completed topics to doneTopics without removing any.
 * Keep completed topics checked even after undo or reset. Return true on change and let the caller save.
 */
export function refreshDoneTopics(session: Session): boolean {
  const assistant = session.settingsAssistant;
  if (!assistant) return false;
  const added = SETTINGS_TOPICS.filter(topic => !assistant.doneTopics?.includes(topic.id) && topicDone(session, topic.id)).map(topic => topic.id);
  if (added.length) assistant.doneTopics = [...(assistant.doneTopics ?? []), ...added];
  return added.length > 0;
}
