// Skill listings, translations and user skills.
// Use closure state and narrow dependencies. skillHandlers below dispatches 11 request kinds.
import type { UiLanguage } from '../../shared/i18n/core';
import { wire, WireError } from '../../shared/i18n/wire';
import type { AppRequestHandlers } from './types';
import { resolvePolicy } from '../../logic/role-policy-core';
import { targetAllowed, listedModel, DEFAULT_ACCOUNT } from '../role-policy-resolve';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { EngineId, EngineInfo, Snapshot, LairCustomSkillsView, SkillBody, SkillEngine, SkillOff, SkillRow, SkillsView, SkillTranslateCode, SkillTranslateLastRun, SkillTranslatePlan, SkillTranslateResult, SkillTranslateTarget, SkillTranslations, Usage } from '../../shared/contracts';
import { collectSkills, emptySkillsFolder, readSkillBody } from '../skills';
import { assertCustomSkillMetadataLimit, claudeNameTargets, commitStagedRemovals, copyGlobalSkillToAccount, destForEnginePath, isGlobalSkill, markGlobalAccountCopyHandled, pendingGlobalAccountCopies, planGlobalRemovals, readClaudeCurrentNames, registerCustomSkill, removeGlobalAccountCopy, restoreStagedCopies, stageOwnedCopy, summarizeCustomSkills } from '../lair-custom-skills';
import { accountHome } from '../accounts';
import { catalogTranslation, isOfficialSkillSource } from '../skill-catalog';
import { setLairCustomSkillContext, setLairCustomSkillNames, setSkillsOff } from '../skills-off';
import { WorkerTimeoutError, type AccountRef, type WorkerResult, type CodingEngine } from '../engine-contract';
import type { InstructionLanguage } from '../../shared/engine-text';
import { readSkillTranslations, SKILL_TRANSLATION_LIMIT, SKILL_TRANSLATION_TEXT_MAX, type AppSettings } from '../store';
import { message } from './common';
import { decisionLimit } from '../process-decision-state';
import { effectiveCapabilities } from '../delegation/capabilities';

/** Settings available to this module. Other fields remain inaccessible via deps. */
type SkillSettingKey = 'skillsOff' | 'skillTranslations' | 'lairCustomSkills';

/** The service wraps dependencies in arrow functions at construction. Request only the necessary fields on demand. */
export interface SkillRequestDeps {
  dataDir: string;
  /** Read accounts only to locate additional and linked Claude accounts for global copies. Restrict writes to SkillSettingKey fields. */
  skillSettings(): Readonly<Pick<AppSettings, SkillSettingKey | 'accounts'>>;
  /** Save and replace one field, deleting it for undefined. Keep settings unchanged on failure. */
  writeSkillSetting<K extends SkillSettingKey>(key: K, value: AppSettings[K] | undefined): void;
  projects(): ReadonlyMap<string, { readonly path: string }>;
  checkedProject(path: string): string;
  closing(): boolean;
  changed(): void;
  delegationSetting(): Pick<Snapshot['delegation'], 'enabled' | 'engine' | 'model' | 'policy' | 'policyInvalid'>;
  engines: Readonly<Record<EngineId, Pick<CodingEngine, 'runWorker' | 'capabilities'>>>;
  installing(engine: EngineId): boolean;
  /** With accountId, models contains the additional account's list or is empty if unknown. Keep engine state and limits. */
  engineInfo(engine: EngineId, accountId?: string): Pick<EngineInfo, 'state' | 'limitResetsAt' | 'models'>;
  /** Resolve accounts as for delegation workers. Default to the engine account without accountId. Return error if unavailable or a runtime ref for additional accounts. */
  workerAccount(engine: EngineId, accountId: string | undefined): { ref?: AccountRef; error?: string };
  /** Use the current UI language outside a session (conversation-language.ts). */
  textLanguageOf(session: undefined): InstructionLanguage;
  engineLanguageOf(session: undefined): InstructionLanguage;
}

interface SkillList { at: number; projectId?: string; cwd: string; view: SkillsView; /** Original engine-reported states before applying Lair overrides. */ raw: SkillRow[]; keys: Map<string, Partial<Record<SkillEngine, string>>> }
export const ENGINE_SKILLS: readonly SkillEngine[] = ['claude', 'codex', 'grok'];
const SKILL_TRANSLATE_TEXT_MAX = SKILL_TRANSLATION_TEXT_MAX;
/** Language-independent marker for an unavailable remote skill list copy. Currently unused by the UI. */
const SKILLS_CACHE_EMPTY = 'skills-cache-empty';

export function createSkillRequests(deps: SkillRequestDeps) {
  /** Share pending listings per workspace, track runs for shutdown cancellation and cache four recent lists for 10 minutes. */
  const skillsRuns = new Map<string, Promise<SkillsView>>();
  const skillsControllers = new Set<AbortController>();
  const skillsLists = new Map<string, SkillList>();
  /** Retain the last remote list beyond the 10-minute content cache lifetime. */
  let skillsLast: SkillList | undefined;
  let skillTranslateController: AbortController | undefined;
  /** Hold engine translations that failed to persist in memory. Retry saving before another engine call. */
  let skillTranslatePending: { language: UiLanguage; got: Map<string, string>; lastRun?: SkillTranslateLastRun } | undefined;
  /** Serialize custom skill registration, removal, toggles and settings writes. */
  let customSkillWrite: Promise<void> = Promise.resolve();
  /** Accumulate disabled Claude copy names by path from narrow reads on each run. */
  const claudeNames = new Map<string, string>();
  /** Share the in-flight name lookup promise for identical scopes. */
  const claudeNameReads = new Map<string, Promise<void>>();

  const requests = {
    /** Preserve engine-disabled states. Otherwise show off-lair for skills disabled in Lair and on for the rest. */
    skillsWithOff(rows: SkillRow[], keys: Map<string, Partial<Record<SkillEngine, string>>>): SkillRow[] {
      const off = deps.skillSettings().skillsOff ?? [];
      return rows.map(row => {
        const engines: SkillRow['engines'] = {};
        for (const engine of ['claude', 'codex', 'grok'] as const) {
          const entry = row.engines[engine];
          if (!entry) continue;
          const key = keys.get(row.id)?.[engine];
          const lairOff = key !== undefined && off.some(item => item.engine === engine && item.key === key);
          engines[engine] = { ...entry, state: entry.state === 'off-engine' ? 'off-engine' : lairOff ? 'off-lair' : 'on' };
        }
        return { ...row, engines };
      });
    },

    /** Replace entire engine messages containing paths in remote copies with generic guidance to avoid exposing fragments of paths with spaces. */
    skillsHidePaths(value: string | undefined): string | undefined {
      if (value === undefined || !/(?:^|[\s"'(=])(?:[A-Za-z]:[\\/]|\/|~\/)/.test(value)) return value;
      return '자세한 이유는 이 컴퓨터의 Lair 앱에서 볼 수 있어.';
    },

    skillsPrune(): void {
      const now = Date.now();
      for (const [id, item] of skillsLists) if (now - item.at > 10 * 60_000) skillsLists.delete(id);
      const newest = [...skillsLists.entries()].sort((a, b) => b[1].at - a[1].at);
      for (const [id] of newest.slice(4)) skillsLists.delete(id);
    },

    /** Return the latest path-free remote copy without starting the engine. */
    skillsCached(): SkillsView {
      const last = skillsLast;
      if (!last) throw new Error(SKILLS_CACHE_EMPTY);
      const { cwd: _cwd, ...rest } = last.view;
      const engines = { ...rest.engines };
      for (const id of ENGINE_SKILLS) {
        const info = engines[id];
        const message = requests.skillsHidePaths(info.message);
        const note = requests.skillsHidePaths(info.note);
        engines[id] = { ...info, ...(message !== undefined ? { message } : {}), ...(message !== info.message ? { messageI18n: wire('wireRequests.skills.hidePaths') } : {}),
          ...(note !== undefined ? { note } : {}), ...(note !== info.note ? { noteI18n: wire('wireRequests.skills.hidePaths') } : {}) };
      }
      return { ...rest, engines, skills: requests.skillsWithOff(last.raw, last.keys).map(({ path: _path, ...row }) => row), cached: true };
    },

    skillsList(projectId: string | undefined, refresh: boolean): Promise<SkillsView> {
      if (deps.closing()) return Promise.reject(new WireError(wire('wireRequests.skills.appClosing'), '앱을 끝내는 중이야.'));
      let projectPath: string | undefined;
      if (projectId) {
        projectPath = deps.projects().get(projectId)?.path;
        if (!projectPath) return Promise.reject(new WireError(wire('wireRequests.skills.projectNotFound'), '프로젝트를 찾을 수 없어.'));
      }
      const cwd = projectPath ?? emptySkillsFolder(deps.dataDir);
      void refresh;
      const running = skillsRuns.get(cwd);
      if (running) return running;
      const controller = new AbortController();
      skillsControllers.add(controller);
      const run = (async (): Promise<SkillsView> => {
        const collected = await collectSkills({ dataDir: deps.dataDir, cwd, signal: controller.signal });
        const keys = collected.keys;
        const listId = randomUUID();
        const view: SkillsView = { listId, at: new Date().toISOString(), ...(projectId ? { projectId } : {}), cwd, account: '',
          engines: collected.engines, skills: requests.skillsWithOff(collected.skills, keys) };
        const raw = collected.skills;
        // Claude entries without engine-reported disablement merge as off-lair because initialize ran without Lair overrides.
        skillsLists.set(listId, { at: Date.now(), ...(projectId ? { projectId } : {}), cwd, view, raw, keys });
        skillsLast = skillsLists.get(listId);
        requests.skillsPrune();
        return view;
      })();
      skillsRuns.set(cwd, run);
      void run.then(() => undefined, () => undefined).then(() => { skillsRuns.delete(cwd); skillsControllers.delete(controller); });
      return run;
    },

    /** Visible description from the first engine, already limited to 600 characters. */
    skillDescription(row: SkillRow): string {
      for (const engine of ENGINE_SKILLS) { const text = row.engines[engine]?.description; if (text) return text; }
      return '';
    },

    skillDescriptionKey(text: string): string { return createHash('sha256').update(text).digest('hex'); },

    /** Look up official UI translations by engine and description hash, preferring matching names. Return undefined when absent. */
    skillCatalogTranslation(row: SkillRow, language: UiLanguage): string | undefined {
      for (const engine of ENGINE_SKILLS) {
        const entry = row.engines[engine];
        if (!entry?.description) continue;
        return catalogTranslation(engine, [row.name, entry.name], entry.description, language);
      }
      return undefined;
    },

    /** Add UI translations per row, preferring official over user translations. Omit translations identical to the original. */
    skillsTranslated(view: SkillsView, language: UiLanguage | undefined): SkillsView {
      if (!language) return view;
      const saved = language ? (deps.skillSettings().skillTranslations as SkillTranslations | undefined)?.[language] : undefined;
      // Include translations held in memory after save failures.
      const held = language && skillTranslatePending?.language === language ? skillTranslatePending.got : undefined;
      const table = held?.size ? { ...(saved ?? {}), ...Object.fromEntries(held) } : saved;
      return { ...view, skills: view.skills.map(row => {
        const { translated: _old, translatedBy: _by, ...base } = row;
        const text = requests.skillDescription(row);
        if (!text) return base;
        const official = requests.skillCatalogTranslation(row, language);
        if (official && official !== text) return { ...base, translated: official, translatedBy: 'official-catalog' as const };
        const own = official ? undefined : table?.[requests.skillDescriptionKey(text)];
        return own && own !== text ? { ...base, translated: own, translatedBy: 'user-translation' as const } : base;
      }) };
    },

    /** Deduplicate descriptions missing both official and user translations. Count pending saves as translated. Return undefined for stale lists. */
    skillMissing(listId: string, language: UiLanguage): Array<{ key: string; text: string }> | undefined {
      requests.skillsPrune();
      const list = skillsLists.get(listId);
      if (!list) return undefined;
      const held = skillTranslatePending?.language === language ? skillTranslatePending.got : undefined;
      const table = { ...((deps.skillSettings().skillTranslations as SkillTranslations | undefined)?.[language] ?? {}), ...(held ? Object.fromEntries(held) : {}) };
      const seen = new Set<string>();
      const out: Array<{ key: string; text: string }> = [];
      for (const row of list.raw) {
        const text = requests.skillDescription(row);
        if (!text) continue;
        if (requests.skillCatalogTranslation(row, language)) continue;
        // Exclude officially sourced skills from user translation using only displayed engine, source kind and path.
        const shown = ENGINE_SKILLS.find(engine => row.engines[engine]?.description);
        if (shown && isOfficialSkillSource(shown, row.engines[shown]!.source.kind, row.path)) continue;
        const key = requests.skillDescriptionKey(text);
        if (seen.has(key) || table[key] !== undefined) continue;
        seen.add(key);
        out.push({ key, text });
      }
      return out;
    },

    /**
     * Without a main session, use global delegation policy. Prefer the first delegated translate target, then the first chores target. Block with 'no-target' if neither exists.
     * Block unavailable targets with language-independent reason codes without switching or clearing them. fingerprint checks that plan and run use the same target.
     */
    skillTranslateTarget(): { target?: SkillTranslateTarget; fingerprint?: string; ref?: AccountRef; code?: SkillTranslateCode } {
      const setting = deps.delegationSetting();
      if (!setting.enabled) return { code: 'delegation-off' };
      if (setting.policyInvalid) return { code: 'policy-invalid' };
      const policy = resolvePolicy({ global: setting.policy });
      const role = (['translate', 'chores'] as const).find(id => policy.roles[id].use === 'delegate' && policy.roles[id].targets.length);
      if (!role) return { code: 'no-target' };
      const picked = policy.roles[role].targets[0].target;
      const engineId = picked.engine, model = picked.model, effort = picked.effort, account = picked.account ?? DEFAULT_ACCOUNT;
      const engine = deps.engines[engineId];
      if (!engine?.runWorker || !engine.capabilities.workerModes?.includes('generate')) return { code: 'no-worker' };
      if (deps.installing(engineId)) return { code: 'installing' };
      const accountId = account === DEFAULT_ACCOUNT ? undefined : account;
      // Validate models against the selected account's own list, including for additional accounts.
      const info = deps.engineInfo(engineId, accountId);
      // Check engine login and limits only for the default account. Resolve additional account state separately below.
      if (!accountId && info.state === 'login-required') return { code: 'login-required' };
      if (!accountId && decisionLimit(engineId, undefined, info, 'limitedNow')) return { code: 'usage-limit' };
      if (info.state === 'missing') return { code: 'engine-missing' };
      if (info.state === 'unsupported-version') return { code: 'engine-unsupported' };
      if (info.models?.length && !listedModel(info.models, model)) return { code: 'model-unknown' };
      if (!targetAllowed(policy, { engine: engineId, model, account, ...(effort ? { effort } : {}) })) return { code: 'not-allowed' };
      // Use delegation worker account resolution and block unavailable accounts without switching.
      const worker = deps.workerAccount(engineId, accountId);
      if (worker.error) return { code: 'account-unavailable' };
      const target: SkillTranslateTarget = { engine: engineId, model, ...(effort ? { effort } : {}), ...(accountId ? { account: accountId } : {}) };
      return { target, fingerprint: `${engineId}|${model}|${effort ?? ''}|${accountId ?? ''}`, ...(worker.ref ? { ref: worker.ref } : {}) };
    },

    skillTranslatePlan(listId: string, language: UiLanguage): SkillTranslatePlan {
      const missing = requests.skillMissing(listId, language);
      const lastRun = skillTranslatePending?.lastRun ?? (deps.skillSettings().skillTranslations as SkillTranslations | undefined)?.lastRun;
      const pending = skillTranslatePending?.got.size ?? 0;
      const picked = requests.skillTranslateTarget();
      const base = { language, missing: missing?.length ?? 0, chars: (missing ?? []).reduce((sum, item) => sum + item.text.length, 0), pending, ...(lastRun ? { lastRun } : {}) };
      if (!picked.target) return { ...base, blocked: picked.code ?? 'no-worker' };
      return { ...base, target: picked.target, fingerprint: picked.fingerprint! };
    },

    skillTranslateStop(): SkillTranslateResult {
      skillTranslateController?.abort();
      return { language: 'ko', requested: 0, added: 0, failed: 0, code: 'stopped', usage: null };
    },

    /** Extract the JSON array from the reply. Accept only nonempty translations with matching IDs. Discard empty, duplicate and unknown IDs. */
    skillTranslateParse(reply: string, ids: ReadonlySet<string>): Map<string, string> {
      const out = new Map<string, string>();
      const bad = new Set<string>();
      const start = reply.indexOf('['), end = reply.lastIndexOf(']');
      if (start < 0 || end <= start) return out;
      let parsed: unknown;
      try { parsed = JSON.parse(reply.slice(start, end + 1)); } catch { return out; }
      if (!Array.isArray(parsed)) return out;
      for (const item of parsed) {
        if (item === null || typeof item !== 'object') continue;
        const { id, text } = item as { id?: unknown; text?: unknown };
        if (typeof id !== 'string' || !ids.has(id)) continue;
        if (out.has(id) || bad.has(id)) { out.delete(id); bad.add(id); continue; }
        if (typeof text !== 'string' || !text.trim() || text.trim().length > SKILL_TRANSLATE_TEXT_MAX) { bad.add(id); continue; }
        out.set(id, text.trim());
      }
      return out;
    },

    /**
     * Try saving twice. Merge only translations and lastRun into the latest settings. At capacity, discard new entries (dropped) and retain old ones.
     * Throw on final failure so the caller can retain received translations.
     */
    skillTranslateSave(language: UiLanguage, got: ReadonlyMap<string, string>, lastRun: SkillTranslateLastRun | undefined): { added: number; dropped: number } {
      let result = { added: 0, dropped: 0 };
      const apply = (): void => {
        const latest = deps.skillSettings();
        const table = { ...(latest.skillTranslations?.[language] ?? {}) };
        let room = SKILL_TRANSLATION_LIMIT - Object.keys(table).length;
        let added = 0, dropped = 0;
        for (const [key, text] of got) {
          if (table[key] !== undefined) continue;
          if (room <= 0) { dropped++; continue; }
          table[key] = text; room--; added++;
        }
        result = { added, dropped };
        if (!added && !lastRun) return;
        const { lastRun: oldRun, ...tables } = latest.skillTranslations ?? { v: 1 as const };
        const merged = readSkillTranslations({ ...tables, v: 1, [language]: table, ...(lastRun ?? oldRun ? { lastRun: lastRun ?? oldRun } : {}) });
        deps.writeSkillSetting('skillTranslations', merged);
      };
      try { apply(); } catch { apply(); }
      return result;
    },

    async skillTranslateRun(listId: string, language: UiLanguage, asked: { target?: SkillTranslateTarget; fingerprint?: string }): Promise<SkillTranslateResult> {
      const stopped = (code: SkillTranslateCode, detail?: string): SkillTranslateResult => ({ language, requested: 0, added: 0, failed: 0, code, ...(detail ? { detail } : {}), usage: null });
      if (deps.closing()) return stopped('closing');
      if (skillTranslateController) return stopped('busy');
      // Retry saving previously received translations before calling the engine again.
      const held = skillTranslatePending;
      if (held) {
        try {
          const saved = requests.skillTranslateSave(held.language, held.got, held.lastRun);
          skillTranslatePending = undefined;
          deps.changed();
          return { language: held.language, requested: held.got.size, added: saved.added, failed: 0, ...(saved.dropped ? { code: 'save-limit' as const, dropped: saved.dropped } : {}),
            usage: held.lastRun?.usage ?? null, ...(held.lastRun?.usagePartial ? { usagePartial: true } : {}), ...(held.lastRun?.costUsd !== undefined ? { costUsd: held.lastRun.costUsd } : {}), ...(held.lastRun ? { target: held.lastRun.target } : {}), saved: true };
        } catch (reason) {
          return { ...stopped('save-failed', message(reason)), requested: held.got.size, usage: held.lastRun?.usage ?? null };
        }
      }
      const missing = requests.skillMissing(listId, language);
      if (!missing) return stopped('list-stale');
      if (!missing.length) return stopped('nothing');
      const picked = requests.skillTranslateTarget();
      if (!picked.target) return stopped(picked.code ?? 'no-worker');
      const target = picked.target;
      // Request confirmation again without running if the resolved target differs from the confirmed target.
      if (!asked.target || asked.fingerprint !== picked.fingerprint || asked.target.engine !== target.engine || asked.target.model !== target.model || asked.target.account !== target.account) return { ...stopped('target-changed'), target };
      const engine = deps.engines[target.engine];
      const controller = new AbortController();
      skillTranslateController = controller;
      skillsControllers.add(controller);
      const directory = emptySkillsFolder(deps.dataDir);
      const languageName = language === 'ko' ? '한국어(Korean)' : 'English';
      // Split descriptions into batches totaling at most 20,000 characters each.
      const chunks: Array<typeof missing> = [];
      let current: typeof missing = [], size = 0;
      for (const item of missing) {
        if (current.length && size + item.text.length > 20_000) { chunks.push(current); current = []; size = 0; }
        current.push(item); size += item.text.length;
      }
      if (current.length) chunks.push(current);
      const got = new Map<string, string>();
      const total = { input: 0, output: 0, cached: 0 as number | null };
      let usageMissing = false, usageKnown = false, cost: number | undefined, called = 0;
      let code: SkillTranslateCode | undefined, detail: string | undefined;
      const addUsage = (usage: Usage | null | undefined, costUsd: number | undefined): void => {
        if (usage) {
          usageKnown = true;
          total.input += usage.inputTokens; total.output += usage.outputTokens;
          total.cached = total.cached === null || usage.cachedInputTokens === null ? null : total.cached + usage.cachedInputTokens;
        } else usageMissing = true;
        if (costUsd !== undefined) cost = (cost ?? 0) + costUsd;
      };
      try {
        for (const chunk of chunks) {
          if (controller.signal.aborted) { code = 'stopped'; break; }
          const ids = new Map(chunk.map((item, index) => [`i${index + 1}`, item]));
          const task = [`Translate each skill description below into ${languageName}. If a description is already in ${languageName}, return it unchanged.`,
            'Keep names, commands, file names and code as they are. Do not add commentary.',
            'Reply with only a JSON array of objects in the form [{"id":"i1","text":"..."}], one object per id, using the same ids. No other text.', '',
            ...[...ids].map(([id, item]) => `${id}: ${item.text.replace(/\s+/g, ' ')}`)].join('\n');
          let result: WorkerResult;
          called++;
          try {
            result = await engine.runWorker!({ directory, model: target.model, ...(target.effort ? { effort: target.effort } : {}), mode: 'generate', capabilities: effectiveCapabilities(target.engine, 'generate'), task, signal: controller.signal, ...(picked.ref ? { account: picked.ref } : {}),
              // Use the new-session default language for app translations running outside a session.
              instructionLanguage: deps.engineLanguageOf(undefined), textLanguage: deps.textLanguageOf(undefined), timeoutMs: 5 * 60_000 });
          } catch (reason) {
            // Include partial usage reported in engine errors on failure, cancellation or timeout. Leave missing usage unknown.
            const partial = (reason as { partial?: Partial<WorkerResult> } | undefined)?.partial;
            addUsage(partial?.usage, partial?.costUsd);
            if (controller.signal.aborted) code = 'stopped';
            // Report app errors such as timeouts by code for UI localization. Include details only for raw engine errors.
            else if (reason instanceof WorkerTimeoutError) code = 'timeout';
            else { code = 'engine-failed'; detail = message(reason); }
            break;
          }
          addUsage(result.usage, result.costUsd);
          const parsed = requests.skillTranslateParse(result.reply, new Set(ids.keys()));
          for (const [id, text] of parsed) got.set(ids.get(id)!.key, text);
        }
      } finally {
        skillTranslateController = undefined;
        skillsControllers.delete(controller);
      }
      const failed = missing.length - got.size;
      // Retain earlier usage totals even if later usage is unknown. Mark incomplete totals as partial.
      const finalUsage: Usage | null = !called || !usageKnown ? null : { inputTokens: total.input, cachedInputTokens: total.cached, outputTokens: total.output };
      const usagePartial = finalUsage !== null && usageMissing;
      const lastRun: SkillTranslateLastRun | undefined = called ? { at: new Date().toISOString(), language, target, usage: finalUsage, ...(usagePartial ? { usagePartial } : {}), ...(cost !== undefined ? { costUsd: cost } : {}),
        added: got.size, failed, ...(code ? { code } : {}) } : undefined;
      const outcome = (added: number, extra: Partial<SkillTranslateResult> = {}): SkillTranslateResult => ({ language, requested: missing.length, added, failed, ...(code ? { code } : {}),
        ...(detail ? { detail } : {}), usage: finalUsage, ...(usagePartial ? { usagePartial } : {}), ...(cost !== undefined ? { costUsd: cost } : {}), target, ...extra });
      try {
        const saved = requests.skillTranslateSave(language, got, lastRun);
        if (lastRun || saved.added) deps.changed();
        return outcome(saved.added, saved.dropped ? { code: 'save-limit', dropped: saved.dropped } : {});
      } catch (reason) {
        // After final save failure, retain translations in memory so the next click retries saving without calling the engine.
        if (got.size || lastRun) {
          skillTranslatePending = { language, got, ...(lastRun ? { lastRun } : {}) };
          return outcome(0, { code: 'save-failed', detail: message(reason) });
        }
        return outcome(0);
      }
    },

    skillEntry(listId: string, id: string): { list: SkillList; row: SkillRow } {
      requests.skillsPrune();
      const list = skillsLists.get(listId);
      const row = list?.raw.find(item => item.id === id);
      if (!list || !row) throw new WireError(wire('wireRequests.skills.listStale'), '목록이 오래됐어. 다시 읽어 줘.');
      return { list, row };
    },

    async skillRead(listId: string, id: string): Promise<SkillBody> {
      const { row } = requests.skillEntry(listId, id);
      if (!row.path) throw new WireError(wire('wireRequests.skills.noBodyPath'), '이 스킬은 파일 위치를 몰라 본문을 보여 줄 수 없어.');
      return readSkillBody(row.path);
    },

    syncCustomSkillEngineContext(): void {
      const paths = new Map<string, string>();
      for (const [id, project] of deps.projects()) paths.set(id, project.path);
      setLairCustomSkillContext(deps.skillSettings().lairCustomSkills ?? [], paths);
    },

    /** IDs and home directories for global copies in additional and linked Claude accounts. Check directory existence during copying. */
    claudeAccounts(): Array<{ id: string; home: string }> {
      return (deps.skillSettings().accounts ?? []).filter(item => item.engine === 'claude').map(item => ({ id: item.id, home: accountHome(deps.dataDir, 'claude', item.id) }));
    },

    /**
     * Before execution refresh disabled skill context and populate missing global copies in the current Claude account's home.
     * Check memory on the fast path. Copy to disk once per account and skill. Allow execution on failure.
     */
    async prepareRun(engine: EngineId | undefined, directory: string | undefined, claudeAccountId?: string): Promise<void> {
      requests.syncCustomSkillEngineContext();
      // Only Claude runs need global copies and name lookups.
      if (engine !== 'claude') return;
      // Continue without copies on failure and retry next run.
      try { await requests.copyGlobalToAccount(claudeAccountId); } catch { /* Retry next run. */ }
      await requests.refreshClaudeNames(directory, claudeAccountId);
    },

    /**
     * Asynchronously refresh disabled Claude copy names for synchronous argument construction. Retain previous names on failure.
     * Limit reads to global default-home copies, current account copies and projects containing the working folder. Share identical concurrent reads.
     */
    refreshClaudeNames(directory?: string, claudeAccountId?: string): Promise<void> {
      const key = `${claudeAccountId ?? ''}|${directory ?? ''}`;
      const running = claudeNameReads.get(key);
      if (running) return running;
      const read = (async () => {
        const paths = new Map<string, string>();
        for (const [id, project] of deps.projects()) paths.set(id, project.path);
        const records = deps.skillSettings().lairCustomSkills ?? [];
        const scope = { ...(directory !== undefined ? { runDir: directory } : {}), ...(claudeAccountId ? { accountId: claudeAccountId } : {}) };
        try {
          const names = await readClaudeCurrentNames(records, paths, scope);
          // Discard names for removed copy paths and merge new reads into current records.
          const live = new Set(claudeNameTargets(records, paths).map(item => item.destPath));
          for (const path of [...claudeNames.keys()]) if (!live.has(path)) claudeNames.delete(path);
          for (const [path, name] of names) claudeNames.set(path, name);
          setLairCustomSkillNames(new Map(claudeNames));
        } catch { /* Continue execution if name lookup fails. */ }
      })().finally(() => { claudeNameReads.delete(key); });
      claudeNameReads.set(key, read);
      return read;
    },

    async copyGlobalToAccount(claudeAccountId?: string): Promise<void> {
      if (!claudeAccountId || deps.closing()) return;
      if (!(deps.skillSettings().accounts ?? []).some(item => item.id === claudeAccountId && item.engine === 'claude')) return;
      if (!pendingGlobalAccountCopies(deps.skillSettings().lairCustomSkills ?? [], claudeAccountId).length) return;
      try {
        await requests.enqueueCustomSkillWrite(async () => {
          const home = accountHome(deps.dataDir, 'claude', claudeAccountId);
          // Recheck when dequeued because an earlier write or run on this account may have completed the work.
          for (const pending of pendingGlobalAccountCopies(deps.skillSettings().lairCustomSkills ?? [], claudeAccountId)) {
            // Mark only successes and intentional skips (same-name folder or no trusted source) complete. Retry transient failures next run.
            let copy;
            try {
              await mkdir(requests.customSkillStagingDir(), { recursive: true, mode: 0o700 });
              copy = await copyGlobalSkillToAccount(pending, home, requests.customSkillStagingDir());
            } catch { continue; }
            if (!copy) { markGlobalAccountCopyHandled(pending.id, claudeAccountId); continue; }
            const latest = deps.skillSettings().lairCustomSkills ?? [];
            const index = latest.findIndex(item => item.id === pending.id);
            try {
              if (index < 0) throw new Error('record removed');
              const next = latest.slice();
              next[index] = { ...latest[index], claudeAccountCopies: { ...latest[index].claudeAccountCopies, [claudeAccountId]: copy } };
              deps.writeSkillSetting('lairCustomSkills', next);
              markGlobalAccountCopyHandled(pending.id, claudeAccountId);
            } catch { await removeGlobalAccountCopy(copy, home).catch(() => undefined); }
          }
          requests.syncCustomSkillEngineContext();
        });
      } catch { /* Continue execution if copying fails. */ }
    },

    enqueueCustomSkillWrite<T>(run: () => Promise<T>): Promise<T> {
      const next = customSkillWrite.then(run, run);
      customSkillWrite = next.then(() => undefined, () => undefined);
      return next;
    },

    customSkillStagingDir(): string {
      return join(deps.dataDir, 'custom-skills-staging');
    },

    /** Include global records by default via includeGlobal and the requested project if projectId is present. Reject missing projects. */
    lairCustomSkillsList(projectId?: string, extra?: Pick<LairCustomSkillsView, 'copiesPreserved' | 'notice' | 'noticeI18n'>, includeGlobal = true): LairCustomSkillsView {
      if (projectId !== undefined && !deps.projects().get(projectId)) throw new WireError(wire('wireRequests.skills.projectNotFound'), '프로젝트를 찾을 수 없어.');
      const records = deps.skillSettings().lairCustomSkills ?? [];
      return { ...(projectId !== undefined ? { projectId } : {}), skills: summarizeCustomSkills(records, projectId, includeGlobal), ...extra };
    },

    /** Global changes are project-independent. Return only global records if the supplied project no longer exists. */
    shownProjectId(projectId: string | undefined): string | undefined {
      return projectId !== undefined && deps.projects().has(projectId) ? projectId : undefined;
    },

    /** Ignore projectId for 'global' scope. Default missing scope to project for older UIs, phones and AI. */
    async lairCustomSkillRegister(projectId: string | undefined, sourceFolder: string, engines: Array<'claude' | 'codex'>, _remote: boolean, scope?: 'global' | 'project'): Promise<LairCustomSkillsView> {
      return requests.enqueueCustomSkillWrite(async () => {
        const global = scope === 'global';
        const project = global || projectId === undefined ? undefined : deps.projects().get(projectId);
        if (!global && !project) throw new WireError(wire('wireRequests.skills.projectNotFound'), '프로젝트를 찾을 수 없어.');
        const path = project ? deps.checkedProject(project.path) : undefined;
        if (typeof sourceFolder !== 'string' || sourceFolder.length < 1 || sourceFolder.length > 4096) throw new WireError(wire('wireRequests.skills.folderInvalid'), '스킬 폴더 경로가 올바르지 않아.');
        const stagingParent = requests.customSkillStagingDir();
        await mkdir(stagingParent, { recursive: true, mode: 0o700 });
        const { record, rollback } = await registerCustomSkill({
          ...(global ? { scope: 'global' as const, claudeAccounts: requests.claudeAccounts() } : { projectId, projectPath: path }),
          sourceFolder, engines, existing: deps.skillSettings().lairCustomSkills ?? [], stagingParent,
        });
        try {
          const nextList = [...(deps.skillSettings().lairCustomSkills ?? []), record];
          assertCustomSkillMetadataLimit(nextList);
          deps.writeSkillSetting('lairCustomSkills', nextList);
          requests.syncCustomSkillEngineContext();
          deps.changed();
          return requests.lairCustomSkillsList(global ? undefined : projectId);
        } catch (error) {
          await rollback();
          throw error;
        }
      });
    },

    lairCustomSkillSetEnabled(projectId: string | undefined, id: string, enabled: boolean): Promise<LairCustomSkillsView> {
      return requests.enqueueCustomSkillWrite(async () => {
        const list = deps.skillSettings().lairCustomSkills ?? [];
        // Find global records by ID regardless of projectId. Require matching projectId for project records.
        const index = list.findIndex(item => item.id === id && (isGlobalSkill(item) || item.projectId === projectId));
        if (index < 0) throw new WireError(wire('wireRequests.skills.registeredNotFound'), '등록한 스킬을 찾을 수 없어.');
        const nextList = list.slice();
        nextList[index] = { ...nextList[index], enabled };
        deps.writeSkillSetting('lairCustomSkills', nextList);
        requests.syncCustomSkillEngineContext();
        deps.changed();
        return requests.lairCustomSkillsList(isGlobalSkill(nextList[index]) ? requests.shownProjectId(projectId) : projectId);
      });
    },

    async lairCustomSkillDelete(projectId: string | undefined, id: string): Promise<LairCustomSkillsView> {
      return requests.enqueueCustomSkillWrite(async () => {
        const list = deps.skillSettings().lairCustomSkills ?? [];
        const globalRecord = list.find(item => item.id === id && isGlobalSkill(item));
        const project = globalRecord || projectId === undefined ? undefined : deps.projects().get(projectId);
        if (!globalRecord && !project) throw new WireError(wire('wireRequests.skills.projectNotFound'), '프로젝트를 찾을 수 없어.');
        const path = project ? deps.checkedProject(project.path) : undefined;
        const projectRoot = path ? await realpath(path).catch(() => path) : undefined;
        const record = globalRecord ?? list.find(item => item.id === id && item.projectId === projectId);
        if (!record) throw new WireError(wire('wireRequests.skills.registeredNotFound'), '등록한 스킬을 찾을 수 없어.');
        const stagingParent = requests.customSkillStagingDir();
        await mkdir(stagingParent, { recursive: true, mode: 0o700 });
        // Reclaim both project locations or all global copies in the default Claude home, Claude account homes and Codex. Treat missing account homes as already removed.
        const targets: Array<{ engine: 'claude' | 'codex'; slot: Parameters<typeof stageOwnedCopy>[0]; expected: string; boundary: string; stageIn?: string }> = globalRecord
          ? await planGlobalRemovals(globalRecord, accountId => accountHome(deps.dataDir, 'claude', accountId))
          : (['claude', 'codex'] as const).flatMap(eng => record.engines[eng] ? [{ engine: eng, slot: record.engines[eng]!, expected: destForEnginePath(eng, projectRoot!, record.folderName), boundary: projectRoot! }] : []);
        const staged: Array<{ engine: 'claude' | 'codex'; stagedPath: string; destPath: string; slot: Parameters<typeof stageOwnedCopy>[0]; projectRoot: string }> = [];
        let copiesPreserved = false;
        try {
        for (const target of targets) {
          const stagedPath = await stageOwnedCopy(target.slot, target.boundary, target.expected, stagingParent, target.stageIn);
          if (stagedPath) staged.push({ engine: target.engine, stagedPath, destPath: target.expected, slot: target.slot, projectRoot: target.boundary });
          else copiesPreserved = true;
        }
        } catch (error) { await restoreStagedCopies(staged); throw error; }
        const nextList = list.filter(item => item.id !== id);
        try {
          deps.writeSkillSetting('lairCustomSkills', nextList.length ? nextList : undefined);
          requests.syncCustomSkillEngineContext();
          deps.changed();
        } catch (error) {
          await restoreStagedCopies(staged);
          throw error;
        }
        if (await commitStagedRemovals(staged)) copiesPreserved = true;
        const notice = copiesPreserved ? '등록은 해제했지만 수정되었거나 링크가 있는 사본은 남겨 두었어.' : undefined;
        return requests.lairCustomSkillsList(globalRecord ? requests.shownProjectId(projectId) : projectId, copiesPreserved ? { copiesPreserved: true, notice, noticeI18n: wire('wireRequests.skills.copiesPreserved') } : undefined);
      });
    },

    skillsOffList(): SkillOff[] {
      return [...(deps.skillSettings().skillsOff ?? [])];
    },

    skillsOffRestore(engine: SkillEngine, key: string): SkillOff[] {
      if (engine !== 'claude' && engine !== 'codex' && engine !== 'grok') throw new WireError(wire('wireRequests.skills.engineInvalid'), '엔진이 올바르지 않아.');
      if (typeof key !== 'string' || key.length < 1 || key.length > 4096) throw new WireError(wire('wireRequests.skills.keyInvalid'), '스킬 키가 올바르지 않아.');
      const rest = (deps.skillSettings().skillsOff ?? []).filter(item => !(item.engine === engine && item.key === key));
      deps.writeSkillSetting('skillsOff', rest.length ? rest : undefined);
      setSkillsOff(deps.skillSettings().skillsOff ?? []);
      requests.syncCustomSkillEngineContext();
      deps.changed();
      return requests.skillsOffList();
    },

    skillSetOff(listId: string, id: string, engine: SkillEngine, off: boolean): SkillsView {
      const { list, row } = requests.skillEntry(listId, id);
      const entry = row.engines[engine];
      const key = list.keys.get(id)?.[engine];
      if (!entry || key === undefined) throw new WireError(wire('wireRequests.skills.noSkillInEngine'), '이 엔진에는 이 스킬이 없어.');
      // Preserve engine-provided entry.why and send only fixed fallback text as wire text.
      if (!entry.canDisable) throw entry.why !== undefined ? new Error(entry.why) : new WireError(wire('wireRequests.skills.cannotDisable'), '이 스킬은 앱에서 끌 수 없어.');
      const label = entry.name.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
      const valid = ENGINE_SKILLS.includes(engine) && key.length >= 1 && key.length <= 4096 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(key) && label.length >= 1;
      if (off && !valid) throw new WireError(wire('wireRequests.skills.badNameForOff'), '이 스킬은 Lair 에서 끌 수 없는 이름이야.');
      const rest = (deps.skillSettings().skillsOff ?? []).filter(item => !(item.engine === engine && item.key === key));
      const skillsOff: SkillOff[] = off ? [...rest, { engine, key, label }] : rest;
      if (skillsOff.length > 200) throw new WireError(wire('wireRequests.skills.tooManyOff'), '끈 스킬이 너무 많아. 몇 개를 다시 켜 줘.');
      deps.writeSkillSetting('skillsOff', skillsOff.length ? skillsOff : undefined);
      setSkillsOff(deps.skillSettings().skillsOff ?? []);
      const view: SkillsView = { ...list.view, skills: requests.skillsWithOff(list.raw, list.keys) };
      list.view = view;
      deps.changed();
      return view;
    },

    /** Signal listing and translation cancellation at shutdown. Return active listing runs for closeMcp to await for up to 5 seconds. */
    abortForClose(): Promise<unknown>[] {
      for (const controller of skillsControllers) controller.abort();
      return [...skillsRuns.values()];
    },
  };
  return requests;
}

export type SkillRequests = ReturnType<typeof createSkillRequests>;

export type SkillKind = 'skills-list' | 'skill-read' | 'skill-set-off' | 'skill-translate-plan' | 'skill-translate-run' | 'lair-custom-skills-list'
  | 'lair-custom-skill-register' | 'lair-custom-skill-set-enabled' | 'lair-custom-skill-delete' | 'skills-off-list' | 'skills-off-restore';

/** Dispatch 11 skill request kinds in handleRequestCore order, preserving synchronous returns. */
export function skillHandlers(skills: SkillRequests): AppRequestHandlers<SkillKind> {
  return {
    'skills-list': (request, remote) => remote && request.refresh !== true ? skills.skillsTranslated(skills.skillsCached(), request.language) : skills.skillsList(request.projectId, request.refresh === true).then(view => skills.skillsTranslated(view, request.language)),
    'skill-read': request => skills.skillRead(request.listId, request.id),
    'skill-set-off': request => skills.skillsTranslated(skills.skillSetOff(request.listId, request.id, request.engine, request.off), request.language),
    'skill-translate-plan': request => skills.skillTranslatePlan(request.listId, request.language),
    'skill-translate-run': request => request.stop ? skills.skillTranslateStop() : skills.skillTranslateRun(request.listId, request.language, { target: request.target, fingerprint: request.fingerprint }),
    'lair-custom-skills-list': request => skills.lairCustomSkillsList(request.projectId, undefined, request.includeGlobal === true),
    'lair-custom-skill-register': (request, remote) => skills.lairCustomSkillRegister(request.projectId, request.sourceFolder, request.engines, remote, request.scope),
    'lair-custom-skill-set-enabled': request => skills.lairCustomSkillSetEnabled(request.projectId, request.id, request.enabled),
    'lair-custom-skill-delete': request => skills.lairCustomSkillDelete(request.projectId, request.id),
    'skills-off-list': () => skills.skillsOffList(),
    'skills-off-restore': request => skills.skillsOffRestore(request.engine, request.key),
  };
}
