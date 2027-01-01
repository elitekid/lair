// Read the card snapshot here. native/agent-tools/app_action_change.pruv builds the comparison and approval pins.
import { basename, dirname, join } from 'node:path';
import type { EngineId, EngineInfo, Project, Session } from '../shared/contracts';
import type { EngineLanguage } from '../shared/engine-text';
import type { FavoriteScope } from '../shared/requests/file-favorites';
import { wireKo, wireLocal, type WireText } from '../shared/i18n/wire';
import { CONVERSATION_COLORS, CONVERSATION_LEGACY_COLORS } from '../shared/conversation-color';
import { MEMORY_PASTE_APPS, type MemoryPasteApp } from '../shared/requests/migrate';
import { SUB_SESSION_LIMITS } from '../shared/sub-session-types';
import { engineEnabledMap } from '../logic/engines';
import type { AppSettings } from './store';
import { agentTools } from './agent-tools-native';
import { budgetOf } from './live-copies';
import { computerChoice } from './computer-tool';
import { resetCreditFactsText } from './reset-credit-facts';
import { validateWorkspace } from './workspace';
import { policyProject } from './role-policy-resolve';
import { validateRenameName } from './project-relocate/rename';
import { lastRulesScan } from './migrate/work-rules';
import { lastMemoryScan, pasteItemsOf } from './migrate/work-memory';
import { archiveSourceFact } from './migrate/archive-facts';

type Parts = Array<string | WireText>;
type Comparison = { from: Parts; to: Parts; narrows?: boolean; denied?: 'no-consent'; pin?: Record<string, unknown>; details?: string };
type NativeChange = ReturnType<typeof agentTools> & { aacChange(snapshot: string): string };

export function drawCardParts(parts: ReadonlyArray<string | WireText>, language: EngineLanguage): string {
  return parts.map(part => typeof part === 'string' ? part : language === 'ko' ? wireKo(part) : wireLocal(part, part.key, 'en')).join('');
}

export interface AppActionChangeDeps {
  favoriteState?(session: Session, path: string, scope: FavoriteScope, owner: string): { path: string; on: boolean };
  settings(): Readonly<Pick<AppSettings, 'osNotifications' | 'computerUse' | 'outputFolderOff' | 'changeMarks' | 'tokenUsage' | 'emptyPaneOpen' | 'claudeUserMcp' | 'autoCompactTokens' | 'subSessionRunning' | 'requestBudget' | 'newChat' | 'releaseNotes' | 'tags' | 'engineLogins' | 'engineEnabled' | 'engineAutoUpdate' | 'approvalConsent'>>;
  session(id: string): Session | undefined;
  appActionsOn(): boolean;
  projects(): ReadonlyMap<string, Project>;
  creditFacts(engine: EngineId, account: string): { name: string; limits: EngineInfo['limits']; limitResetsAt: string | undefined; creditUse: boolean } | undefined;
}

// JSON.stringify escapes lone UTF-16 surrogates. Use unused one-unit placeholders across the UTF-8 bridge,
// including in memory length checks. Skip escaped backslashes so literal "\ud800" remains literal.
function compare(snapshot: string): string {
  const codes = new Map<string, string>(), restore = new Map<string, string>();
  if (/\\ud[89a-f]/i.test(snapshot)) {
    const used = new Set(snapshot.match(/[\ue000-\uf8ff]/g));
    let next = 0xe000;
    snapshot = snapshot.replace(/\\\\|\\ud[89a-f][0-9a-f]{2}/gi, escape => {
      if (escape.length === 2) return escape;
      if (!codes.has(escape)) {
        while (used.has(String.fromCharCode(next))) next++;
        if (next > 0xf8ff) throw new RangeError('No free UTF-16 placeholder');
        const code = String.fromCharCode(next++);
        codes.set(escape, code);
        restore.set(code, escape);
      }
      return codes.get(escape)!;
    });
  }
  const result = (agentTools() as NativeChange).aacChange(snapshot);
  return restore.size ? result.replace(/[\ue000-\uf8ff]/g, code => restore.get(code) ?? code) : result;
}

export function appActionChange(deps: AppActionChangeDeps, name: string, args: Record<string, unknown>, language: EngineLanguage): { from: Parts; to: Parts; fromText: string; toText: string; narrows?: boolean; denied?: 'no-consent'; pin?: Record<string, unknown>; details?: string } | undefined {
  const s = deps.settings(), t = typeof args.sessionId === 'string' ? deps.session(args.sessionId) : undefined;
  const p = typeof args.projectId === 'string' ? deps.projects().get(args.projectId) : undefined;
  const compact = name === 'request.set-auto-compact' || name === 'request.set-auto-compact-override';
  const formatted = (n: unknown) => compact && typeof n === 'number' ? n.toLocaleString('en-US') : undefined;
  const { osNotifications, outputFolderOff, changeMarks, tokenUsage, emptyPaneOpen, claudeUserMcp, autoCompactTokens, engineAutoUpdate, requestBudget } = s;
  const settings = { osNotifications, outputFolderOff, changeMarks, tokenUsage, emptyPaneOpen: emptyPaneOpen?.toString(), claudeUserMcp, autoCompactTokens, engineAutoUpdate, requestBudget,
    approval: s.newChat?.approval, consent: Boolean(s.approvalConsent), showAfterUpdate: s.releaseNotes?.showAfterUpdate, formatted: formatted(autoCompactTokens),
    subSessionRunning: s.subSessionRunning, defaultRunning: SUB_SESSION_LIMITS.running, appActionsOn: name === 'request.set-app-actions' && typeof args.enabled === 'boolean' ? deps.appActionsOn() : undefined,
    enabled: name === 'request.set-engine-enabled' ? engineEnabledMap(s.engineEnabled) : undefined };
  const budget = budgetOf(t);
  const session = t && { title: t.title, engine: t.engine, model: t.model, account: t.account, effort: t.effort, pinned: t.pinned, tagId: t.tagId,
    approvalOverride: t.approvalOverride, settingsAssistant: Boolean(t.settingsAssistant), projectPath: t.projectPath, projectId: t.projectId,
    autoCompactTokens: t.autoCompactTokens, formatted: formatted(t.autoCompactTokens), budget: budget && { id: budget.id, reason: budget.halt?.reason } };
  const project = p && { name: p.name, path: p.path, autoCompactTokens: p.autoCompactTokens, formatted: formatted(p.autoCompactTokens),
    folders: name === 'request.set-project-folders' ? p.folders?.map(folder => String(folder.path ?? '')) : undefined };
  const facts: Record<string, unknown> = { name, args, ko: language === 'ko', settings, session, project, formatted: formatted(args.tokens) };
  if (name.endsWith('-tag')) Object.assign(facts, { tags: s.tags, colors: [...CONVERSATION_COLORS, ...CONVERSATION_LEGACY_COLORS] });
  // The choice in effect depends on the platform default and whether this computer has Lair's tool.
  if (name === 'request.set-computer-use' && typeof args.engine === 'string') facts.computer = computerChoice(s, args.engine);
  if (name === 'request.budget-decide' && args.size !== undefined) facts.size = String(args.size);
  if (name === 'request.set-file-favorite' && t && typeof args.path === 'string' && typeof args.on === 'boolean') {
    const scope = args.scope === 'session' || args.scope === 'project' ? args.scope : t.projectId ? 'project' : 'session';
    const owner = scope === 'project' ? t.projectId : t.id;
    if (owner) facts.favorite = deps.favoriteState?.(t, args.path, scope, owner);
  }
  if (name === 'request.relocate-session' && t && args.noFolder !== true && typeof args.projectPath === 'string') {
    try { facts.real = validateWorkspace(args.projectPath); } catch { /* Preserve the unverified path. */ }
    if (typeof facts.real === 'string' && args.projectId !== null && typeof args.projectId !== 'string') {
      facts.containing = policyProject({ projectPath: facts.real }, deps.projects())?.id;
    }
  }
  if (name === 'request.rename-project' && p && typeof args.name === 'string') {
    try { facts.renamed = join(dirname(p.path), validateRenameName(args.name, basename(p.path))); } catch { /* No validated sibling. */ }
  }
  if (name === 'request.set-project-folders' && p && Array.isArray(args.folders)) {
    facts.paths = args.folders.map(item => String(item !== null && typeof item === 'object' ? item.path : item));
  }
  const rules = name === 'request.migrate-rules-apply' && lastRulesScan();
  if (rules) facts.rules = { scanId: rules.scanId, rowId: rules.rowId, targets: rules.common?.targets,
    candidates: rules.candidates.map(({ key, kind, display, writes, common, condition, notes }) => ({ key, kind, display, writes, common, condition, notes, added: rules.added.get(key) })) };
  if (name === 'request.migrate-memory-apply' && Array.isArray(args.items)) {
    const source = args.source as Record<string, unknown> | undefined;
    const scan = source?.kind === 'row' && lastMemoryScan();
    if (scan) facts.memory = { scanId: scan.scanId, rowId: scan.rowId, candidates: scan.candidates.map(({ key, text, origin }) => ({ key, text, origin })) };
    if (source?.kind === 'paste' && typeof source.text === 'string' && MEMORY_PASTE_APPS.includes(source.app as MemoryPasteApp)) {
      facts.args = { source: { kind: source.kind, app: source.app }, items: args.items };
      facts.paste = pasteItemsOf(source.app as MemoryPasteApp, source.text);
    }
  }
  if (facts.real || facts.memory || facts.paste) facts.names = Object.fromEntries(Array.from(deps.projects(), ([id, project]) => [id, project.name]));
  if (name === 'request.migrate-archive-delete' && typeof args.sourceId === 'string') facts.archive = archiveSourceFact(args.sourceId);
  const found = (name === 'request.account-reset-credit' || (name === 'request.account-credit-use' && typeof args.on === 'boolean')) && typeof args.engine === 'string' && typeof args.account === 'string'
    ? deps.creditFacts(args.engine as EngineId, args.account) : undefined;
  const login = found && s.engineLogins?.[args.engine as EngineId];
  if (found) facts.credit = { name: found.name, creditUse: found.creditUse, count: found.limits?.resetCredits?.available, alias: login?.name, loginUse: login?.creditUse };
  const raw = compare(JSON.stringify(facts));
  if (!raw) return undefined;
  const change: Comparison = JSON.parse(raw, found ? (key, value) => key === 'details'
    ? resetCreditFactsText({ ...found, name: value.name }, language, value.balance) : value : undefined);
  // mi_label handles split pairs. Drop a restored lone high surrogate at the end as well.
  if (name === 'request.migrate-rules-apply' && typeof change.to[0] === 'string') change.to[0] = change.to[0].replace(/[\uD800-\uDBFF]$/, '');
  return { ...change, fromText: drawCardParts(change.from, language), toText: drawCardParts(change.to, language) };
}
