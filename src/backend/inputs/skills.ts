// Validate 11 requests for listing, translating, reading, disabling and managing user skills. Schemas check shape (fits). Readers build results.
import * as v from 'valibot';
import { ENGINE_IDS, type EngineId, type SkillEngine } from '../../shared/contracts';
import type { UiLanguage } from '../../shared/i18n/core';
import { ENGINE_SKILLS, type SkillKind } from '../requests/skills';
import { filePathSchema, fits, idSchema, type InputReaders } from './common';
import { CUSTOM_SKILL_ID } from '../input-limits';

/** Character limits for the translation model, reasoning effort and account. */
const TRANSLATE_TARGET_TEXT_MAX = 200;

/** Skill list and entry IDs. */
const SKILL_ID = /^[A-Za-z0-9_-]{1,64}$/;

const skillIdSchema = v.pipe(v.string(), v.regex(SKILL_ID));
const customSkillIdSchema = v.pipe(v.string(), v.regex(CUSTOM_SKILL_ID));
const languageSchema = v.picklist(['ko', 'en']);
const engineSkillSchema = v.picklist(ENGINE_SKILLS);

const skillsListSchema = v.object({ language: v.optional(languageSchema), projectId: v.optional(idSchema), refresh: v.optional(v.boolean()) });
const skillTranslateSchema = v.object({ listId: skillIdSchema, language: languageSchema, stop: v.optional(v.boolean()) });
const customSkillListSchema = v.object({ projectId: v.optional(idSchema), includeGlobal: v.optional(v.boolean()) });
// Avoid v.array so every keeps skipping sparse array holes. Check length before entries.
const customSkillEnginesSchema = v.custom<Array<'claude' | 'codex'>>(value => Array.isArray(value) && value.length >= 1 && value.length <= 2
  && value.every(e => e === 'claude' || e === 'codex'));
// The reader validates projectId with idSchema for project or omitted scope. Global scope ignores any value.
const customSkillRegisterSchema = v.object({
  scope: v.optional(v.picklist(['global', 'project'])),
  projectId: v.optional(v.unknown()),
  sourceFolder: filePathSchema,
  engines: customSkillEnginesSchema,
});
const customSkillSetEnabledSchema = v.object({ projectId: v.optional(idSchema), id: customSkillIdSchema, enabled: v.boolean() });
const customSkillDeleteSchema = v.object({ projectId: v.optional(idSchema), id: customSkillIdSchema });
const skillsOffRestoreSchema = v.object({ engine: engineSkillSchema, key: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)) });
const skillRefSchema = v.object({ listId: skillIdSchema, id: skillIdSchema });
const skillSetOffSchema = v.object({ engine: engineSkillSchema, off: v.boolean(), language: v.optional(languageSchema) });

export const SKILLS_INPUTS = {
  'skills-list': r => {
    if (!fits(skillsListSchema, r)) return undefined;
    return { kind: 'skills-list', ...(r.projectId !== undefined ? { projectId: r.projectId as string } : {}), ...(r.refresh !== undefined ? { refresh: r.refresh as boolean } : {}),
      ...(r.language !== undefined ? { language: r.language as UiLanguage } : {}) };
  },
  'skill-translate-plan': r => {
    if (!fits(skillTranslateSchema, r)) return undefined;
    return { kind: 'skill-translate-plan', listId: r.listId as string, language: r.language as 'ko' | 'en' };
  },
  'skill-translate-run': r => {
    if (!fits(skillTranslateSchema, r)) return undefined;
    // Discard invalid targets and fingerprints without rejecting the request.
    const asked = r.target as Record<string, unknown> | undefined;
    const target = asked && typeof asked === 'object' && ENGINE_IDS.includes(asked.engine as EngineId) && typeof asked.model === 'string' && asked.model.length <= TRANSLATE_TARGET_TEXT_MAX
      && (asked.effort === undefined || (typeof asked.effort === 'string' && asked.effort.length <= TRANSLATE_TARGET_TEXT_MAX))
      && (asked.account === undefined || (typeof asked.account === 'string' && asked.account.length <= TRANSLATE_TARGET_TEXT_MAX))
      ? { engine: asked.engine as EngineId, model: asked.model, ...(asked.effort !== undefined ? { effort: asked.effort as string } : {}), ...(asked.account !== undefined ? { account: asked.account as string } : {}) } : undefined;
    const fingerprint = typeof r.fingerprint === 'string' && r.fingerprint.length <= 800 ? r.fingerprint : undefined;
    return { kind: 'skill-translate-run', listId: r.listId as string, language: r.language as 'ko' | 'en', ...(r.stop === true ? { stop: true as const } : {}), ...(target ? { target } : {}),
      ...(fingerprint !== undefined ? { fingerprint } : {}) };
  },
  'lair-custom-skills-list': r => {
    if (!fits(customSkillListSchema, r)) return undefined;
    // Older clients and phones omit includeGlobal. Require a project ID or includeGlobal:true to identify what to read.
    if (r.projectId === undefined && r.includeGlobal !== true) return undefined;
    return { kind: 'lair-custom-skills-list', ...(r.projectId !== undefined ? { projectId: r.projectId as string } : {}), ...(r.includeGlobal !== undefined ? { includeGlobal: r.includeGlobal as boolean } : {}) };
  },
  'lair-custom-skill-register': r => {
    if (!fits(customSkillRegisterSchema, r)) return undefined;
    const global = r.scope === 'global';
    // Omitted or 'project' scope requires projectId. Discard it for 'global'.
    if (!global && !fits(idSchema, r.projectId)) return undefined;
    return { kind: 'lair-custom-skill-register', ...(r.scope !== undefined ? { scope: r.scope as 'global' | 'project' } : {}), ...(global ? {} : { projectId: r.projectId as string }),
      sourceFolder: r.sourceFolder as string, engines: r.engines as Array<'claude' | 'codex'> };
  },
  'lair-custom-skill-set-enabled': r => {
    if (!fits(customSkillSetEnabledSchema, r)) return undefined;
    return { kind: 'lair-custom-skill-set-enabled', ...(r.projectId !== undefined ? { projectId: r.projectId as string } : {}), id: r.id as string, enabled: r.enabled as boolean };
  },
  'lair-custom-skill-delete': r => {
    if (!fits(customSkillDeleteSchema, r)) return undefined;
    return { kind: 'lair-custom-skill-delete', ...(r.projectId !== undefined ? { projectId: r.projectId as string } : {}), id: r.id as string };
  },
  'skills-off-list': () => ({ kind: 'skills-off-list' }),
  'skills-off-restore': r => {
    if (!fits(skillsOffRestoreSchema, r)) return undefined;
    return { kind: 'skills-off-restore', engine: r.engine as SkillEngine, key: r.key as string };
  },
  'skill-read': r => {
    if (!fits(skillRefSchema, r)) return undefined;
    return { kind: 'skill-read', listId: r.listId as string, id: r.id as string };
  },
  // Only disable requests check engine, off and language after the shared read checks.
  'skill-set-off': r => {
    if (!fits(skillRefSchema, r)) return undefined;
    if (!fits(skillSetOffSchema, r)) return undefined;
    return { kind: 'skill-set-off', listId: r.listId as string, id: r.id as string, engine: r.engine as SkillEngine, off: r.off as boolean,
      ...(r.language !== undefined ? { language: r.language as UiLanguage } : {}) };
  },
} satisfies InputReaders<SkillKind>;
