// Shared UI for auto-compaction threshold overrides. Global settings, the conversation popover and the project dialog share choices and a save handler.
// Projects and conversations store autoCompactTokens (number, 0 is the engine default, absent inherits). Conversations use effectiveAutoCompactTokens (null is the engine default, absent means unknown).
// Read only the fields needed via local types because the contract types may lack them.
import { AUTO_COMPACT_LEGACY, AUTO_COMPACT_MAX_TOKENS, AUTO_COMPACT_MIN_TOKENS, AUTO_COMPACT_TOKENS, type EngineId, type EngineModel, type ModelCompactRange, type Snapshot } from '../shared/contracts.js';
import type { AutoCompactOver } from '../shared/requests/auto-compact.js';
import { isEngineOn } from '../logic/engines.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { toast } from './modals.js';
import { engineDisplayName } from './engine-label.js';
import { GUEST_FEATURE_AUTO_COMPACT_FREE, GUEST_FEATURE_AUTO_COMPACT_LAYERS } from '../remote/shared.js';
import { hostSupports } from './host-features.js';
import { modelCompactRange } from './listed-model-browser.js';
import { app, refreshAllAndWait } from './state.js';
import { escapeHtml, messageOf, node, tokenLabel } from './util.js';

/** Engines that receive the threshold. */
const COMPACT_ENGINES: readonly EngineId[] = ['claude', 'codex', 'grok', 'agy'];

/** Dropdown option that opens the number field. Never saved. */
export const COMPACT_CUSTOM = 'custom';

/** Override target, either one project or one conversation. */
export type CompactTarget = { projectId: string } | { sessionId: string };

/** Option value, 'inherit', 'off' or a token count as a string. */
export type CompactChoice = string;

/** Only newer hosts send autoCompactTokens. Older hosts support neither overrides nor 200k. */
export function overrideSupported(): boolean {
  return app.snapshot?.autoCompactTokens !== undefined && hostSupports(GUEST_FEATURE_AUTO_COMPACT_LAYERS);
}

/** Whether the host accepts any threshold. Older hosts reject values outside the fixed ones. */
export function freeCompactSupported(): boolean {
  return overrideSupported() && hostSupports(GUEST_FEATURE_AUTO_COMPACT_FREE);
}

/** Suggested thresholds the host accepts. Hosts before overrides take only 150k and 250k, hosts before free entry also take 200k. */
export function compactChoices(): readonly number[] {
  return freeCompactSupported() ? AUTO_COMPACT_TOKENS : overrideSupported() ? [150000, 200000, 250000] : [150000, 250000];
}

function valueOf(source: unknown, key: string): unknown {
  return source && typeof source === 'object' ? (source as Record<string, unknown>)[key] : undefined;
}

/** Global token threshold (null for the engine default or no snapshot). Map the legacy ratio via the lookup table on older hosts. */
export function globalAutoCompact(snapshot: Snapshot | null | undefined): number | null {
  if (!snapshot) return null;
  return snapshot.autoCompactTokens !== undefined ? snapshot.autoCompactTokens : AUTO_COMPACT_LEGACY.find(([percent]) => percent === snapshot.autoCompact)?.[1] ?? null;
}

/** Convert the stored field to an option. Missing means inherit and 0 means the engine default. */
function choiceOfStored(stored: unknown): CompactChoice {
  if (stored === 0) return 'off';
  return typeof stored === 'number' && stored > 0 ? String(stored) : 'inherit';
}

/** Option for the stored project threshold. */
export function projectChoice(projectId: string): CompactChoice {
  return choiceOfStored(valueOf(app.snapshot?.projects.find(item => item.id === projectId), 'autoCompactTokens'));
}

/** Option for the stored conversation threshold. Check the snapshot summary if missing from the view object. */
export function sessionChoice(session: object | null | undefined): CompactChoice {
  const id = valueOf(session, 'id');
  const own = valueOf(session, 'autoCompactTokens');
  const summary = typeof id === 'string' ? valueOf(app.snapshot?.sessions.find(item => item.id === id), 'autoCompactTokens') : undefined;
  return choiceOfStored(own !== undefined ? own : summary);
}

/** Inherited tokens (null is the engine default) from the stored project value, then global. Parent chats do not pass theirs on. */
export function inheritedAutoCompact(projectId: string | undefined): number | null {
  const stored = projectId ? valueOf(app.snapshot?.projects.find(item => item.id === projectId), 'autoCompactTokens') : undefined;
  if (stored === 0) return null;
  return typeof stored === 'number' && stored > 0 ? stored : globalAutoCompact(app.snapshot);
}

/**
 * Read effectiveAutoCompactTokens first for the selected conversation. An explicit null is the engine default and prevents fallback.
 * Fall back to global only when undefined (older hosts).
 */
export function effectiveAutoCompact(session: object | null | undefined): number | null {
  const id = valueOf(session, 'id');
  const own = valueOf(session, 'effectiveAutoCompactTokens');
  const raw = own !== undefined ? own : typeof id === 'string' ? valueOf(app.snapshot?.sessions.find(item => item.id === id), 'effectiveAutoCompactTokens') : undefined;
  if (raw === null) return null;
  if (typeof raw === 'number') return raw;
  return globalAutoCompact(app.snapshot);
}

/** Chosen threshold the current model does not take, so the engine default applies there. */
export function autoCompactOverOf(session: object | null | undefined): AutoCompactOver | undefined {
  return valueOf(session, 'autoCompactOver') as AutoCompactOver | undefined;
}

/** Notice for a threshold the current model does not take. */
export function compactOverText(over: AutoCompactOver): string {
  return over.max ? shellText('shell.autoCompact.over', { max: exactTokens(over.max), value: exactTokens(over.tokens) }) : shellText('shell.autoCompact.unsent', { value: exactTokens(over.tokens) });
}

/** Threshold range of the session's current model, or undefined if unknown. */
export function sessionCompactRange(session: { engine?: EngineId; account?: string; model: string }): ModelCompactRange | undefined {
  const engine = session.engine ?? 'codex', info = app.snapshot?.engines?.[engine];
  return modelCompactRange(engine, session.account ? info?.accounts?.find(item => item.id === session.account)?.models : info?.models, session.model);
}

/** Exact token count for ranges and messages. */
export function exactTokens(value: number): string { return value.toLocaleString(uiLocale()); }

/** Short label for round values and the exact count otherwise. */
function choiceLabel(value: number): string {
  return value % (value < 1_000_000 ? 1000 : 100_000) ? exactTokens(value) : tokenLabel(value);
}

/** Validate a typed threshold against the model's range, or the storable range without one. */
export function readCompactInput(raw: string, range?: ModelCompactRange): { tokens: number } | { error: string } {
  const min = range?.min ?? AUTO_COMPACT_MIN_TOKENS, max = range?.max ?? AUTO_COMPACT_MAX_TOKENS;
  const tokens = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (tokens >= min && tokens <= max) return { tokens };
  return { error: shellText(range ? 'shell.autoCompact.custom.invalidModel' : 'shell.autoCompact.custom.invalid', { min: exactTokens(min), max: exactTokens(max) }) };
}

/** One line on the thresholds a model accepts. */
export function compactRangeText(range: ModelCompactRange | undefined): string {
  if (!range) return shellText('shell.autoCompact.range.unknown');
  const values = { min: exactTokens(range.min), max: exactTokens(range.max) };
  return range.default ? shellText('shell.autoCompact.range.withDefault', { ...values, value: exactTokens(range.default) }) : shellText('shell.autoCompact.range.plain', values);
}

/** Number field for a typed threshold. The caller validates with readCompactInput and saves on change. */
export function compactInputHtml(value: string, opts: { className: string; attrs?: string; disabled?: boolean; range?: ModelCompactRange }): string {
  return `<input class="${escapeHtml(opts.className)}" type="number" inputmode="numeric" step="1" min="${opts.range?.min ?? AUTO_COMPACT_MIN_TOKENS}" max="${opts.range?.max ?? AUTO_COMPACT_MAX_TOKENS}" value="${escapeHtml(value)}" ${opts.attrs ?? ''}`
    + ` placeholder="${escapeHtml(shellText('shell.autoCompact.custom.placeholder'))}" aria-label="${escapeHtml(shellText('shell.autoCompact.custom.label'))}"${opts.disabled ? ' disabled' : ''} />`;
}

/** One row per engine with the thresholds each model accepts, marking models where the global value does not apply. Redraw only on changes. */
export function renderCompactRanges(host: HTMLElement, tokens: number | null): void {
  const groups = COMPACT_ENGINES.filter(engine => isEngineOn(engine, app.snapshot?.engineEnabled)).map(engine => {
    const info = app.snapshot?.engines?.[engine];
    const lists: (readonly EngineModel[] | undefined)[] = [info?.models, ...(info?.accounts ?? []).filter(account => !account.provider).map(account => account.models)];
    const models = new Map(lists.flatMap(list => list ?? []).filter(model => model.compact).map(model => [model.id, model] as const));
    return { name: engineDisplayName(engine) ?? engine, rows: [...models.values()].map(model => ({ label: wireLocal(model.labelI18n, model.label), text: compactRangeText(model.compact), over: tokens !== null && tokens > model.compact!.max })) };
  });
  const key = JSON.stringify([groups, shellText('shell.autoCompact.range.unknown')]);
  if (host.dataset.rendered === key) return;
  host.dataset.rendered = key;
  host.replaceChildren(...groups.map(group => {
    const list = node('ul', 'lair-compact-range-list cv-desc');
    if (!group.rows.length) list.append(node('li', 'sp-desc', shellText('shell.autoCompact.range.unknown')));
    for (const row of group.rows) {
      const item = node('li', 'sp-desc');
      item.append(node('span', 'lair-compact-range-model', row.label), ` ${row.text}`);
      if (row.over) item.append(' ', node('span', 'lair-compact-range-over', shellText('shell.autoCompact.range.over')));
      list.append(item);
    }
    const row = node('div', 'sp-row lair-compact-range-row');
    const label = node('div', 'sp-label');
    label.append(node('span', 'cv-name', group.name), list);
    row.append(label);
    return row;
  }));
}

/** Include the current inherited value in the inherit label. */
function inheritLabel(inherited: number | null | undefined, withValue: boolean): string {
  if (!withValue) return shellText('shell.autoCompact.override.inherit');
  return inherited === null || inherited === undefined
    ? shellText('shell.autoCompact.override.inheritNowDefault')
    : shellText('shell.autoCompact.override.inheritNow', { value: choiceLabel(inherited) });
}

/** Dropdown HTML with inherit, engine default, suggested thresholds up to max and free entry (custom shows it as selected). attrs supplies handler markers. */
export function compactSelectHtml(picked: CompactChoice, inherited: number | null, opts: { className: string; label: string; attrs?: string; disabled?: boolean; plainInherit?: boolean; max?: number; custom?: boolean }): string {
  const list = [
    { value: 'inherit', text: inheritLabel(inherited, !opts.plainInherit) },
    { value: 'off', text: shellText('shell.autoCompact.option') },
    ...compactChoices().filter(item => item <= (opts.max ?? item)).map(item => ({ value: String(item), text: choiceLabel(item) })),
  ];
  // Append a typed or older value so it appears as stored.
  if (!list.some(item => item.value === picked)) list.push({ value: picked, text: choiceLabel(Number(picked)) });
  if (freeCompactSupported()) list.push({ value: COMPACT_CUSTOM, text: shellText('shell.autoCompact.custom.option') });
  const now = opts.custom ? COMPACT_CUSTOM : picked;
  const options = list.map(item => `<option value="${escapeHtml(item.value)}"${item.value === now ? ' selected' : ''}>${escapeHtml(item.text)}</option>`).join('');
  return `<select class="${escapeHtml(opts.className)}" ${opts.attrs ?? ''} aria-label="${escapeHtml(opts.label)}"${opts.disabled ? ' disabled' : ''}>${options}</select>`;
}

/**
 * Save the threshold. 'inherit' restores inheritance and 'off' selects the engine default. Return true on change.
 * Notify on failure and return false. Refresh the snapshot afterward so the UI reflects the saved value.
 */
export async function saveAutoCompactOverride(target: CompactTarget, choice: CompactChoice): Promise<boolean> {
  const tokens = choice === 'inherit' ? { inherit: true } : choice === 'off' ? null : Number(choice);
  let changed = false;
  try {
    await (window.lair as unknown as { request(request: unknown): Promise<unknown> }).request({ kind: 'set-auto-compact-override', ...target, tokens });
    changed = true;
  } catch (reason) { toast(shellText('shell.autoCompact.override.error', { reason: messageOf(reason) }), 5000); }
  finally { try { await refreshAllAndWait(); } catch { /* The next refresh will reconcile the UI. */ } }
  return changed;
}
