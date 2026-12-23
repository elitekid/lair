// Build current and proposed values for AI app action approval cards using only the required service dependencies.
import type { FavoriteScope } from '../shared/requests/file-favorites';
import type { EngineLanguage } from '../shared/engine-text';
import type { EngineId, EngineInfo, Project, Session } from '../shared/contracts';
import { resetCreditFactsText } from './reset-credit-facts';
import { engineEnabledMap, isEngineOn } from '../logic/engines';
import { APPROVAL_RANK } from '../shared/core-types';
import { wire, wireKo, wireLocal, type WireText } from '../shared/i18n/wire';
import { type EmptyPaneOpen } from '../shared/requests/view-options';
import type { ConversationColor, ConversationTag } from '../shared/conversation-color';
import { normalizeConversationColor } from './conversation-color';
import type { BudgetLimits } from '../shared/request-budget';
import { SUB_SESSION_LIMITS } from '../shared/sub-session-types';
import { projectAfterMove } from './session-relocation';
import { effectiveApproval } from './session-approval';
import { effectiveAutoCompact } from './context-cap';
import type { AppSettings } from './store';
import { validateWorkspace } from './workspace';
import { basename, dirname, join } from 'node:path';
import { validateRenameName } from './project-relocate/rename';
import { lastRulesScan } from './migrate/work-rules';
import { lastMemoryScan, pasteItemsOf } from './migrate/work-memory';
import { archiveSourceFact } from './migrate/archive-facts';
import { normalizeMemoryText } from '../shared/common-memory';
import { MEMORY_PASTE_APPS, type MemoryPasteApp } from '../shared/requests/migrate';

const BUDGET_KEYS = ['timeMinutes', 'delegations', 'commands', 'reviews', 'checks'] as const;

/** Ordered raw text and wire fragments rendered in the current UI language. Mirror CardParts in app-actions.ts locally to avoid circular imports. */
type Parts = Array<string | WireText>;

/** Render legacy details and preview fallback text in Korean for ko and English otherwise. */
export function drawCardParts(parts: ReadonlyArray<string | WireText>, language: EngineLanguage): string {
  return parts.map(part => typeof part === 'string' ? part : language === 'ko' ? wireKo(part) : wireLocal(part, part.key, 'en')).join('');
}

/**
 * For set-session-tag and create-tag with a session, show the session scope and old tag followed by the new tag.
 * Without a session, create-tag shows N to N+1 tags and the new tag. update-tag shows the replacement and delete-tag marks the old tag deleted.
 * Return undefined to omit the comparison for malformed arguments or missing sessions or tags.
 */
function tagChange(tags: readonly ConversationTag[], deps: AppActionChangeDeps, name: string, args: Record<string, unknown>): { from: Parts; to: Parts } | undefined {
  const colorName = (color: ConversationColor): Parts => color.startsWith('#') ? [color] : [wire(`wireWork.appActionChange.color.${color as Exclude<ConversationColor, `#${string}`>}` as const)];
  const tagText = (tag: { color: ConversationColor; name?: string } | undefined): Parts => !tag ? [wire('wireWork.appActionChange.tagNone')]
    : tag.name ? [tag.name, wire('wireWork.appActionChange.tagOpen'), ...colorName(tag.color), ')'] : colorName(tag.color);
  const byId = (id: unknown): ConversationTag | undefined => typeof id === 'string' ? tags.find(tag => tag.id === id) : undefined;
  const target = typeof args.sessionId === 'string' ? deps.session(args.sessionId) : undefined;
  const scope = (title: string): Parts => [wire('wireWork.appActionChange.tagSessionScope', { title })];
  const colorOk = (value: unknown): value is ConversationColor => normalizeConversationColor(value) !== undefined;
  switch (name) {
    case 'request.set-session-tag': {
      if (!target || !(args.tagId === null || byId(args.tagId))) return undefined;
      return { from: [...scope(target.title), ': ', ...tagText(byId(target.tagId))], to: tagText(byId(args.tagId)) };
    }
    case 'request.create-tag': {
      if (!colorOk(args.color) || typeof args.name !== 'string' || !args.name.trim() || (args.sessionId !== undefined && !target)) return undefined;
      const created = tagText({ color: normalizeConversationColor(args.color) as ConversationColor, name: args.name.trim() });
      if (target) return { from: [...scope(target.title), ': ', ...tagText(byId(target.tagId))], to: created };
      return { from: [wire('wireWork.appActionChange.tagListScope', { count: tags.length })], to: [wire('wireWork.appActionChange.tagListScope', { count: tags.length + 1 }), ' (+ ', ...created, ')'] };
    }
    case 'request.update-tag': {
      const old = byId(args.tagId);
      if (!old || (args.name !== undefined && args.name !== null && typeof args.name !== 'string') || (args.color !== undefined && !colorOk(args.color))) return undefined;
      const renamed = typeof args.name === 'string' ? args.name.trim() || undefined : args.name === null ? undefined : old.name;
      return { from: tagText(old), to: tagText({ color: args.color === undefined ? old.color : normalizeConversationColor(args.color) as ConversationColor, name: renamed }) };
    }
    default: {
      const old = byId(args.tagId);
      return old ? { from: tagText(old), to: [wire('wireWork.appActionChange.tagDeleted')] } : undefined;
    }
  }
}

export interface AppActionChangeDeps {
  favoriteState?(session: Session, path: string, scope: FavoriteScope, owner: string): { path: string; on: boolean };
  /** Read-only settings fields used by the card. */
  settings(): Readonly<Pick<AppSettings, 'osNotifications' | 'outputFolderOff' | 'changeMarks' | 'emptyPaneOpen' | 'mentionHidden' | 'claudeUserMcp' | 'autoCompactTokens' | 'subSessionRunning' | 'requestBudget' | 'newChat' | 'releaseNotes' | 'tags' | 'engineLogins' | 'engineEnabled' | 'engineAutoUpdate' | 'approvalConsent'>>;
  /** Look up only required card fields by session ID. Return undefined if missing. */
  session(id: string): Session | undefined;
  /** Whether app actions are enabled. */
  appActionsOn(): boolean;
  /** Read-only project list for showing project names on workspace move cards. */
  projects(): ReadonlyMap<string, Project>;
  /** Codex account summary for resets and credits, or undefined if missing. Override default alias and credit consent from settings.engineLogins. */
  creditFacts(engine: EngineId, account: string): { name: string; limits: EngineInfo['limits']; limitResetsAt: string | undefined; creditUse: boolean } | undefined;
}

/**
 * Show current and proposed values only when the current value is in memory, as for settings. Otherwise return undefined.
 * narrows flags a stricter change for classification. Reject denied changes before showing a card, including changes blocked for human requests.
 * app-actions also checks denied for changes the AI cannot make under current settings.
 */
export function appActionChange(deps: AppActionChangeDeps, name: string, args: Record<string, unknown>, language: EngineLanguage): { from: Parts; to: Parts; fromText: string; toText: string; narrows?: boolean; denied?: 'no-consent'; pin?: Record<string, unknown>; details?: string } | undefined {
  const change = changeParts(deps, name, args, language);
  return change ? { ...change, fromText: drawCardParts(change.from, language), toText: drawCardParts(change.to, language) } : undefined;
}

function changeParts(deps: AppActionChangeDeps, name: string, args: Record<string, unknown>, language: EngineLanguage): { from: Parts; to: Parts; narrows?: boolean; denied?: 'no-consent'; pin?: Record<string, unknown>; details?: string } | undefined {
  const onOff = (value: boolean): Parts => [value ? wire('wireWork.appActionChange.on') : wire('wireWork.appActionChange.off')];
  // Label null as off and format 150k, 200k and 250k separately. Show other numbers literally if they ever pass validation.
  const compactKeys = { 150000: 'wireWork.appActionChange.compactTokens150', 200000: 'wireWork.appActionChange.compactTokens200', 250000: 'wireWork.appActionChange.compactTokens250' } as const;
  const compactText = (tokens: number | null): Parts => tokens === null ? onOff(false) : tokens in compactKeys ? [wire(compactKeys[tokens as keyof typeof compactKeys])] : [String(tokens)];
  const inheritText: Parts = [wire('wireWork.appActionChange.compactInherit')];
  const settings = deps.settings();
  // Match BudgetLimits order across the five card fields. Time is in minutes.
  const budgetLabels = [wire('wireWork.appActionChange.budgetTime'), wire('wireWork.appActionChange.budgetDelegations'), wire('wireWork.appActionChange.budgetCommands'),
    wire('wireWork.appActionChange.budgetReviews'), wire('wireWork.appActionChange.budgetChecks')];
  const budgetText = (limits: BudgetLimits | undefined): Parts => limits
    ? [limits.timeMinutes, limits.delegations, limits.commands, limits.reviews, limits.checks].flatMap((value, index): Parts => [...(index ? [' · '] : []), budgetLabels[index]!, ` ${value}`])
    : [wire('wireWork.appActionChange.budgetUnlimited')];
  switch (name) {
    // Full access always requires confirmation. Pin consent recording and application to existing chats as in the settings UI.
    case 'request.set-new-chat-approval': {
      if (args.approval !== 'full') return undefined;
      const from = ({ ask: 'wireWork.appActionChange.approvalAsk', workspace: 'wireWork.appActionChange.approvalWorkspace', full: 'wireWork.appActionChange.approvalFull' } as const)[settings.newChat?.approval ?? 'full'];
      return { from: [wire(from)], to: [wire('wireWork.appActionChange.approvalFull')], pin: { consent: true, applyAll: true } };
    }
    case 'request.set-notifications': return typeof args.os === 'boolean' ? { from: onOff(settings.osNotifications === true), to: onOff(args.os) } : undefined;
    case 'request.set-output-folder': return typeof args.enabled === 'boolean' ? { from: onOff(settings.outputFolderOff !== true), to: onOff(args.enabled) } : undefined;
    case 'request.set-view-options': {
      const marks = typeof args.changeMarks === 'boolean', pane = typeof args.emptyPaneOpen === 'string', mention = Array.isArray(args.mentionHidden);
      if (!marks && !pane && !mention) return undefined;
      // List hidden @ categories by settings label, comma-separated. Preserve unknown names and indicate when nothing is hidden.
      const mentionKindLabels: Record<string, WireText> = {
        file: wire('wireWork.appActionChange.mentionKind.file'), chat: wire('wireWork.appActionChange.mentionKind.chat'),
        tab: wire('wireWork.appActionChange.mentionKind.tab'), mcp: wire('wireWork.appActionChange.mentionKind.mcp'),
        changes: wire('wireWork.appActionChange.mentionKind.changes'), terminal: wire('wireWork.appActionChange.mentionKind.terminal'),
        note: wire('wireWork.appActionChange.mentionKind.note'), board: wire('wireWork.appActionChange.mentionKind.board'),
        clipboard: wire('wireWork.appActionChange.mentionKind.clipboard'),
      };
      const mentionText = (value: unknown): Parts => {
        const kinds = Array.isArray(value) ? value.filter((kind): kind is string => typeof kind === 'string') : [];
        return kinds.length ? kinds.flatMap((kind, index): Parts => [...(index ? [', '] : []), mentionKindLabels[kind] ?? kind]) : [wire('wireWork.appActionChange.viewMentionNone')];
      };
      const paneText = (value: unknown): Parts => {
        const key = ({ grow: 'wireWork.appActionChange.paneGrow', sidebar: 'wireWork.appActionChange.paneSidebar', 'new-set': 'wireWork.appActionChange.paneNewSet' } as const)[String(value) as EmptyPaneOpen];
        return key ? [wire(key)] : [String(value)];
      };
      const side = (marksOn: boolean, paneValue: unknown, mentionValue: unknown): Parts => {
        const items: Parts[] = [
          ...(marks ? [[wire('wireWork.appActionChange.viewMarksLabel'), ' ', ...onOff(marksOn)]] : []),
          ...(pane ? [[wire('wireWork.appActionChange.viewPaneLabel'), ': ', ...paneText(paneValue)]] : []),
          ...(mention ? [[wire('wireWork.appActionChange.viewMentionLabel'), ': ', ...mentionText(mentionValue)]] : []),
        ];
        return items.flatMap((item, index): Parts => [...(index ? [' · '] : []), ...item]);
      };
      return {
        from: side(settings.changeMarks !== false, settings.emptyPaneOpen ?? 'grow', settings.mentionHidden),
        to: side(args.changeMarks === true, args.emptyPaneOpen, args.mentionHidden),
      };
    }
    case 'request.set-engine-enabled': return typeof args.enabled === 'boolean' && typeof args.engine === 'string' ? { from: onOff(isEngineOn(args.engine, engineEnabledMap(settings.engineEnabled))), to: onOff(args.enabled) } : undefined;
    case 'request.set-engine-auto-update': {
      const saved = settings.engineAutoUpdate;
      if (typeof args.engine === 'string' && typeof args.enabled === 'boolean') return { from: onOff((saved?.engines as Record<string, boolean | undefined> | undefined)?.[args.engine] !== false), to: onOff(args.enabled) };
      return typeof args.on === 'boolean' ? { from: onOff(saved?.on === true), to: onOff(args.on) } : undefined;
    }
    case 'request.set-release-notes-after-update': return typeof args.enabled === 'boolean' ? { from: onOff(settings.releaseNotes?.showAfterUpdate !== false), to: onOff(args.enabled) } : undefined;
    case 'request.set-claude-user-mcp': return typeof args.enabled === 'boolean' ? { from: onOff(settings.claudeUserMcp === true), to: onOff(args.enabled) } : undefined;
    case 'request.set-app-actions': return typeof args.enabled === 'boolean' ? { from: onOff(deps.appActionsOn()), to: onOff(args.enabled) } : undefined;
    case 'request.set-auto-compact': return args.tokens === null || typeof args.tokens === 'number' ? { from: compactText(effectiveAutoCompact(settings.autoCompactTokens)), to: compactText(args.tokens) } : undefined;
    // Show the single project or conversation override and its stored values before and after (inherit, off or numeric).
    case 'request.set-auto-compact-override': {
      const project = typeof args.projectId === 'string' ? deps.projects().get(args.projectId) : undefined;
      const target = typeof args.sessionId === 'string' ? deps.session(args.sessionId) : undefined;
      const inherit = typeof args.tokens === 'object' && args.tokens !== null && (args.tokens as { inherit?: unknown }).inherit === true;
      if (Boolean(project) === Boolean(target) || !(args.tokens === null || typeof args.tokens === 'number' || inherit)) return undefined;
      const layer = project ? wire('wireWork.appActionChange.compactLayerProject', { name: project.name }) : wire('wireWork.appActionChange.compactLayerSession', { name: target!.title });
      const own = project ? project.autoCompactTokens : target!.autoCompactTokens;
      return { from: [layer, ': ', ...(own === undefined ? inheritText : compactText(own === 0 ? null : own))],
        to: [layer, ': ', ...(inherit ? inheritText : compactText(args.tokens as number | null))] };
    }
    case 'request.set-sub-session-running': return typeof args.limit === 'number'
      ? { from: [String(settings.subSessionRunning ?? SUB_SESSION_LIMITS.running)], to: [String(args.limit)] } : undefined;
    case 'request.rename-session': {
      const target = typeof args.sessionId === 'string' ? deps.session(args.sessionId) : undefined;
      return target && typeof args.title === 'string' ? { from: [target.title], to: [args.title] } : undefined;
    }
    case 'request.set-file-favorite': {
      const target = typeof args.sessionId === 'string' ? deps.session(args.sessionId) : undefined;
      if (!target || !deps.favoriteState || typeof args.on !== 'boolean' || typeof args.path !== 'string') return undefined;
      const scope = args.scope === 'session' || args.scope === 'project' ? args.scope : target.projectId ? 'project' : 'session';
      const owner = scope === 'project' ? target.projectId : target.id;
      if (!owner) return undefined;
      const { path, on } = deps.favoriteState(target, args.path, scope, owner);
      return { from: [path, ' · ', ...onOff(on)], to: onOff(args.on) };
    }
    case 'request.set-session-pinned': {
      const target = typeof args.sessionId === 'string' ? deps.session(args.sessionId) : undefined;
      return target && typeof args.pinned === 'boolean' ? { from: onOff(target.pinned === true), to: onOff(args.pinned) } : undefined;
    }
    // Show the current chat engine, model, effort and mode and compare them again after approval.
    case 'request.set-session-model': {
      const target = typeof args.sessionId === 'string' ? deps.session(args.sessionId) : undefined;
      if (!target || typeof args.model !== 'string') return undefined;
      const unset = wire('wireWork.appActionChange.modelDefault');
      const engine = typeof args.engine === 'string' ? args.engine : target.engine;
      // Accounts are engine-specific. Changing engines without naming an account selects the default, as in set-session-model.
      const account = args.account !== undefined ? (typeof args.account === 'string' ? args.account : undefined) : engine !== target.engine ? undefined : target.account;
      const effort = args.effort !== undefined ? (typeof args.effort === 'string' ? args.effort : null) : (target.effort ?? null);
      const label = (e: string | undefined, m: string | undefined, a: string | undefined, f: string | null): Parts =>
        [e ?? 'codex', ' · ', m ?? unset, ' · ', a ?? unset, ' · ', f ?? unset];
      return { from: label(target.engine, target.model, target.account, target.effort ?? null), to: label(engine, args.model, account, effort) };
    }
    case 'request.set-session-effort': {
      const target = typeof args.sessionId === 'string' ? deps.session(args.sessionId) : undefined;
      if (!target || !(args.effort === null || typeof args.effort === 'string')) return undefined;
      const unset = wire('wireWork.appActionChange.effortDefault');
      return { from: [target.effort ?? unset], to: [args.effort ?? unset] };
    }
    // Compare workspace with effective access and check initial consent for full. Skip ask since it is the most restrictive.
    case 'request.set-session-approval': {
      const target = typeof args.sessionId === 'string' ? deps.session(args.sessionId) : undefined;
      const approval = args.approval;
      if (!target || (approval !== 'workspace' && approval !== 'full')) return undefined;
      const from = effectiveApproval(target, settings.newChat?.approval);
      const to = effectiveApproval({ ...target, approvalOverride: approval }, settings.newChat?.approval);
      const denied = approval === 'full' && !settings.approvalConsent ? { denied: 'no-consent' as const } : {};
      return { from: [from], to: [to], narrows: APPROVAL_RANK[to] < APPROVAL_RANK[from], ...denied };
    }
    // A default budget narrows only if no field increases and at least one of five decreases. Any number narrows unlimited.
    case 'request.set-request-budget': {
      if (args.limits === null) return { from: budgetText(settings.requestBudget), to: budgetText(undefined), narrows: false };
      if (typeof args.limits !== 'object' || Array.isArray(args.limits)) return undefined;
      const next = args.limits as Record<string, unknown>;
      if (!BUDGET_KEYS.every(key => typeof next[key] === 'number')) return undefined;
      const limits = next as unknown as BudgetLimits;
      const now = settings.requestBudget;
      const narrows = !now || (BUDGET_KEYS.every(key => limits[key] <= now[key]) && BUDGET_KEYS.some(key => limits[key] < now[key]));
      return { from: budgetText(now), to: budgetText(limits), narrows };
    }
    // Show old and new workspaces and any project change. Pin the displayed source over model-supplied expectFrom and the resolved project, honoring explicit projectId.
    case 'request.relocate-session': {
      const target = typeof args.sessionId === 'string' ? deps.session(args.sessionId) : undefined;
      if (!target) return undefined;
      // For folderless moves, pin the current path and project without normalization. Keep the project after moving.
      if (args.noFolder === true) return { from: [target.projectPath], to: [wire('wireWork.appActionChange.noFolder')], pin: { expectFrom: target.projectPath, noFolder: true, projectId: args.projectId === null || typeof args.projectId === 'string' ? args.projectId : target.projectId ?? null } };
      if (typeof args.projectPath !== 'string') return undefined;
      // Normalize as at execution. On failure, pin the current path and project so a target created during approval cannot move a session that changed meanwhile.
      let real: string;
      try { real = validateWorkspace(args.projectPath); } catch {
        return { from: [target.projectPath], to: [args.projectPath],
          pin: { expectFrom: target.projectPath, projectPath: args.projectPath, projectId: args.projectId === null || typeof args.projectId === 'string' ? args.projectId : target.projectId ?? null } };
      }
      const projects = deps.projects();
      const after = projectAfterMove(target, real, args.projectId === null || typeof args.projectId === 'string' ? args.projectId : undefined, projects);
      const nameOf = (id: string | undefined): string => id === undefined ? '—' : projects.get(id)?.name ?? id;
      const moved = after !== target.projectId;
      return { from: [target.projectPath], to: [moved ? `${real} · ${nameOf(target.projectId)} → ${nameOf(after)}` : real],
        pin: { expectFrom: target.projectPath, projectId: after ?? null, projectPath: real } };
    }
    // Show the server's current project path by ID and the new path. After approval, pin.expectFrom overrides the model's value with the displayed source.
    case 'request.relocate-project': {
      const project = typeof args.projectId === 'string' ? deps.projects().get(args.projectId) : undefined;
      if (!project || typeof args.path !== 'string') return undefined;
      // Display and pin planId when present. The backend rejects a mismatch on recomputation.
      if (typeof args.planId === 'string') {
        return { from: [project.path], to: [args.path, ' · ', wire('wireWork.appActionChange.plan', { id: args.planId })], pin: { expectFrom: project.path, planId: args.planId } };
      }
      return { from: [project.path], to: [args.path], pin: { expectFrom: project.path } };
    }
    // Budget extensions always show the target chat, stop reason, extra units or unlimited access and resumption on approval. Use a regular card for end.
    case 'request.budget-decide': {
      const target = typeof args.sessionId === 'string' ? deps.session(args.sessionId) : undefined;
      const budget = target?.budget;
      if (args.choice !== 'extend' || !target || !budget || budget.id !== args.budgetId) return undefined;
      const ko = language === 'ko';
      const counter = budget.halt ? ['time', 'delegations', 'commands', 'reviews', 'checks'].indexOf(budget.halt.reason) : -1;
      const reason = counter >= 0 ? budgetLabels[counter] : undefined;
      const size = args.size === undefined ? 1 : args.size;
      return {
        from: [`${target.title} · `, ko ? /* i18n-keep: Approval card text selected by language. */ '예산에 닿아 멈춤' : 'stopped at the budget', ...(reason ? [' (', reason, ')'] : [])],
        to: [size === 'unlimited' ? (ko ? /* i18n-keep: Approval card text selected by language. */ '제한을 풀고 작업 재개' : 'Remove the limit and resume the work')
          : (ko ? /* i18n-keep: Approval card text selected by language. */ `${String(size)}묶음 늘리고 작업 재개` : `Add ${String(size)} unit(s) and resume the work`)],
        details: ko ? /* i18n-keep: Approval card text selected by language. */ '승인하면 멈춘 예산을 늘리고 이 대화의 작업이 바로 다시 시작됩니다.'
          : 'If you approve, the stopped budget is raised and the work of this conversation starts again right away.',
      };
    }
    // Show the current path and validated sibling path computed from the normalized project name. Invalid names fall back to a generic card and handler rejection.
    case 'request.rename-project': {
      const project = typeof args.projectId === 'string' ? deps.projects().get(args.projectId) : undefined;
      if (!project || typeof args.name !== 'string') return undefined;
      let to: string;
      try { to = join(dirname(project.path), validateRenameName(args.name, basename(project.path))); } catch { return undefined; }
      if (typeof args.planId === 'string') {
        return { from: [project.path], to: [to, ' · ', wire('wireWork.appActionChange.plan', { id: args.planId })], pin: { expectFrom: project.path, planId: args.planId } };
      }
      return { from: [project.path], to: [to], pin: { expectFrom: project.path } };
    }
    // Show the project name and both full extra directory lists since the new list replaces the old one.
    case 'request.set-project-folders': {
      const project = typeof args.projectId === 'string' ? deps.projects().get(args.projectId) : undefined;
      if (!project || !Array.isArray(args.folders)) return undefined;
      const list = (paths: string[]): Parts => [`${project.name}: `, paths.length ? paths.join(' · ') : wire('wireWork.appActionChange.none')];
      return { from: list((project.folders ?? []).map(folder => folder.path)),
        to: list(args.folders.map(item => typeof item === 'object' && item !== null ? String((item as { path?: unknown }).path) : String(item))) };
    }
    // Show tag names with default color names. Use the color name for unnamed tags and no tag for absent or deleted tags.
    case 'request.set-session-tag':
    case 'request.create-tag':
    case 'request.update-tag':
    case 'request.delete-tag': return tagChange(settings.tags ?? [], deps, name, args);
    // Include decision details for credit toggles and reset redemption. Missing targets return undefined for a generic card and handler validation.
    case 'request.account-credit-use':
    case 'request.account-reset-credit': {
      const reset = name === 'request.account-reset-credit';
      if (typeof args.engine !== 'string' || typeof args.account !== 'string' || (!reset && typeof args.on !== 'boolean')) return undefined;
      const found = deps.creditFacts(args.engine as EngineId, args.account);
      if (!found) return undefined;
      const login = args.account === 'default' ? settings.engineLogins?.[args.engine as EngineId] : undefined;
      const facts = { ...found, name: login?.name ?? (args.account === 'default' ? (language === 'ko' ? /* i18n-keep: Paired approval card translations. */ `${found.name} 기본 계정` : `${found.name} default account`) : found.name) };
      const creditUse = args.account === 'default' ? login?.creditUse === true : found.creditUse;
      if (!reset) return { from: onOff(creditUse), to: onOff(args.on as boolean), details: resetCreditFactsText(facts, language, true) };
      // Keep only the count in from so quota updates cannot invalidate approval but a previous redemption blocks subsequent cards.
      const count = facts.limits?.resetCredits?.available;
      return { from: count === undefined ? [wire('wireWork.appActionChange.resetUnknown')] : [wire('wireWork.appActionChange.resetCount', { count })],
        to: count === undefined ? [wire('wireWork.appActionChange.resetUseOne')] : [wire('wireWork.appActionChange.resetCount', { count: Math.max(0, count - 1) })],
        details: resetCreditFactsText(facts, language, false) };
    }
    // Look up rule migration candidates by key in the last scan. Show source, target file, line delta and a text preview. Use a generic card for missing scans or mismatched rows.
    case 'request.migrate-rules-apply': {
      const scan = lastRulesScan();
      if (!scan || scan.scanId !== args.id || scan.rowId !== args.rowId || !Array.isArray(args.keys)) return undefined;
      const ko = language === 'ko';
      const lines: string[] = [];
      const added: string[] = [];
      let hasUser = false;
      for (const key of args.keys) {
        if (typeof key !== 'string') continue;
        const candidate = scan.candidates.find(item => item.key === key);
        if (!candidate) { lines.push(key); continue; }
        if (candidate.kind === 'user-move' || candidate.kind === 'user-copy') hasUser = true;
        // Show removed text as -n lines and other writes as +n lines.
        const targets = candidate.writes.map(item => {
          const unit = ko ? /* i18n-keep: Approval card text selected by language. */ '줄' : ' lines';
          if (item.action === 'replace-link') return `${item.display} ${ko ? /* i18n-keep: Approval card text selected by language. */ '본문을 빼고 연결 한 줄만 남김' : 'body removed, link kept'} -${item.removedLines}${unit}`;
          if (item.action === 'strip') return `${item.display} ${ko ? /* i18n-keep: Approval card text selected by language. */ '이 파일에서 글을 뺌' : 'text removed'} -${item.removedLines}${unit}`;
          return `${item.display} +${item.addedLines}${unit}`;
        });
        if (candidate.common) targets.push(`${ko ? /* i18n-keep: Approval card text selected by language. */ '공통 규칙' : 'common rules'} +${candidate.common.addedLines}${ko ? /* i18n-keep: Approval card text selected by language. */ '줄' : ' lines'}`);
        const marks: string[] = [];
        if (candidate.condition !== 'always') marks.push(ko ? /* i18n-keep: Approval card text selected by language. */ '조건 사라짐' : 'condition lost');
        const hidden = candidate.notes.find(note => note.code === 'hidden-chars');
        if (hidden) marks.push(ko ? /* i18n-keep: Approval card text selected by language. */ `숨은 문자 ${hidden.count ?? 0}개` : `${hidden.count ?? 0} hidden characters`);
        lines.push(`${candidate.display} -> ${targets.join(', ')}${marks.length ? ` (${marks.join(', ')})` : ''}`);
        const text = scan.added.get(key);
        if (text) added.push(text);
      }
      // For shared rules, end with the engines and actual files that will receive them.
      if (hasUser) {
        const engines = Array.isArray(args.commonEngines) ? args.commonEngines.filter((engine): engine is string => engine === 'claude' || engine === 'codex') : [];
        const files = (scan.common?.targets ?? []).filter(target => engines.includes(target.engine)).map(target => target.realPath || target.path);
        lines.push(`${ko ? /* i18n-keep: Approval card text selected by language. */ '공통 규칙 적용' : 'common rules applied'}: ${engines.length ? engines.join(', ') : '-'} -> ${files.length ? files.join(', ') : '-'}`);
      }
      return { from: [wire('wireWork.appActionChange.rulesCurrent')], to: [added.join('\n\n').slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '')], details: lines.join('\n') };
    }
    // Bind memory migration approval to each displayed scope, source and full text. Resolve keys from the last scan or freshly split pasted text and pin only displayed items.
    case 'request.migrate-memory-apply': {
      const source = typeof args.source === 'object' && args.source !== null ? args.source as Record<string, unknown> : undefined;
      if (!source || !Array.isArray(args.items)) return undefined;
      const ko = language === 'ko';
      let find: (key: string) => { text: string; origin: string } | undefined = () => undefined;
      if (source.kind === 'row') {
        const scan = lastMemoryScan();
        if (scan && scan.scanId === source.id && scan.rowId === source.rowId) {
          find = key => {
            const hit = scan.candidates.find(item => item.key === key);
            return hit ? { text: hit.text, origin: [hit.origin.tool ?? hit.origin.app, hit.origin.display].filter(Boolean).join(' ') } : undefined;
          };
        }
      } else if (source.kind === 'paste' && typeof source.text === 'string' && typeof source.app === 'string' && (MEMORY_PASTE_APPS as readonly string[]).includes(source.app)) {
        const app = source.app as MemoryPasteApp;
        const items = pasteItemsOf(app, source.text);
        find = key => { const hit = items.find(item => item.key === key); return hit ? { text: hit.text, origin: app } : undefined; };
      } else return undefined;
      // Pin only resolved items shown in details, in order, up to 1,800 characters total. Skip missing keys and undisplayed items.
      const lines: string[] = [];
      const shown: Array<Record<string, unknown>> = [];
      let size = 0;
      let full = false;
      for (const item of args.items) {
        if (full) break;
        if (typeof item !== 'object' || item === null) continue;
        const entry = item as Record<string, unknown>;
        if (typeof entry.key !== 'string') continue;
        const found = find(entry.key);
        if (!found) continue;
        const edited = typeof entry.text === 'string' ? normalizeMemoryText(entry.text) : undefined;
        const text = edited ?? found.text;
        const scope = entry.scope === 'project'
          ? (typeof entry.projectId === 'string' ? deps.projects().get(entry.projectId)?.name ?? entry.projectId : ko ? /* i18n-keep: Approval card text selected by language. */ '프로젝트' : 'project')
          : ko ? /* i18n-keep: Approval card text selected by language. */ '전역' : 'global';
        const line = `${scope} · ${found.origin || '-'} -> ${text}`;
        if (size + line.length + (lines.length ? 1 : 0) > 1800) { full = true; break; }
        size += line.length + (lines.length ? 1 : 0);
        lines.push(line);
        shown.push({ key: entry.key, scope: entry.scope === 'project' ? 'project' : 'global', ...(typeof entry.projectId === 'string' ? { projectId: entry.projectId } : {}),
          text, ...(typeof entry.confirmSensitive === 'boolean' ? { confirmSensitive: entry.confirmSensitive } : {}) });
      }
      const skipped = args.items.length - shown.length;
      if (skipped > 0) lines.push(ko ? /* i18n-keep: Approval card text selected by language. */ `카드에 싣지 못해 이번에 저장하지 않는 항목 ${skipped}개. 다시 훑은 뒤 나눠서 올리십시오.` : `${skipped} item(s) did not fit on the card and are not saved this time. Scan again and upload in smaller batches.`);
      return { from: [wire('wireWork.appActionChange.memoryCurrent')],
        to: [shown.length === 1 ? wire('wireWork.appActionChange.memoryAddedOne') : wire('wireWork.appActionChange.memoryAdded', { count: shown.length })],
        details: lines.join('\n'), pin: { items: shown } };
    }
    // Show the library filename, chat count, retention of chats containing other files and loss of version rollback. Use a generic card for missing files.
    case 'request.migrate-archive-delete': {
      const fact = typeof args.sourceId === 'string' ? archiveSourceFact(args.sourceId) : undefined;
      if (!fact) return undefined;
      const ko = language === 'ko';
      const name = fact.fileCount > 1 ? wire('wireWork.appActionChange.archiveMore', { name: fact.fileName, count: fact.fileCount - 1 }) : fact.fileName;
      return {
        from: [name, ' · ', fact.conversations === 1 ? wire('wireWork.appActionChange.archiveConversationOne') : wire('wireWork.appActionChange.archiveConversations', { count: fact.conversations })],
        to: [wire('wireWork.appActionChange.archiveDeleted')],
        details: ko ? /* i18n-keep: Approval card text selected by language. */ '이 파일만 넣은 대화를 지웁니다. 다른 파일도 넣은 대화는 남습니다. 지운 뒤 이전 버전으로 되돌릴 수 없습니다.'
          : 'Conversations only this file put in are deleted. Conversations other files also put in stay. It cannot be reverted to the earlier state afterwards.',
      };
    }
    default: return undefined;
  }
}
