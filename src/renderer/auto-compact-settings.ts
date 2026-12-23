// Shared UI for auto-compaction threshold overrides. Global settings, the conversation popover and the project dialog share choices and a save handler.
// Projects and conversations store autoCompactTokens (number, 0 disables, absent inherits). Conversations use effectiveAutoCompactTokens (null disables, absent means unknown).
// Read only the fields needed via local types because the contract types may lack them.
import { AUTO_COMPACT_LEGACY, AUTO_COMPACT_TOKENS, type Snapshot } from '../shared/contracts.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { toast } from './modals.js';
import { GUEST_FEATURE_AUTO_COMPACT_LAYERS } from '../remote/shared.js';
import { hostSupports } from './host-features.js';
import { app, refreshAllAndWait } from './state.js';
import { escapeHtml, messageOf } from './util.js';

/** Available thresholds in tokens (150k, 200k and 250k). */
export const AUTO_COMPACT_CHOICES: readonly number[] = AUTO_COMPACT_TOKENS;

const CHOICE_KEYS = {
  150000: 'shell.autoCompact.override.v150000',
  200000: 'shell.autoCompact.override.v200000',
  250000: 'shell.autoCompact.override.v250000',
} as const;

/** Override target, either one project or one conversation. */
export type CompactTarget = { projectId: string } | { sessionId: string };

/** Option value, 'inherit', 'off' or a token count as a string. */
export type CompactChoice = string;

/** Only newer hosts send autoCompactTokens. Older hosts support neither overrides nor 200k. */
export function overrideSupported(): boolean {
  return app.snapshot?.autoCompactTokens !== undefined && hostSupports(GUEST_FEATURE_AUTO_COMPACT_LAYERS);
}

function valueOf(source: unknown, key: string): unknown {
  return source && typeof source === 'object' ? (source as Record<string, unknown>)[key] : undefined;
}

/** Global token threshold (null if disabled or no snapshot). Map the legacy ratio via the lookup table on older hosts. */
export function globalAutoCompact(snapshot: Snapshot | null | undefined): number | null {
  if (!snapshot) return null;
  return snapshot.autoCompactTokens !== undefined ? snapshot.autoCompactTokens : AUTO_COMPACT_LEGACY.find(([percent]) => percent === snapshot.autoCompact)?.[1] ?? null;
}

/** Convert the stored field to an option. Missing means inherit and 0 means off. */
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

/** Inherited tokens (null disables). Child conversations use the parent's effective value. Otherwise use the stored project value or fall back to global. */
export function inheritedAutoCompact(projectId: string | undefined, parentId?: string): number | null {
  const parent = parentId ? valueOf(app.snapshot?.sessions.find(item => item.id === parentId), 'effectiveAutoCompactTokens') : undefined;
  if (parent === null) return null;
  if (typeof parent === 'number') return parent;
  const stored = projectId ? valueOf(app.snapshot?.projects.find(item => item.id === projectId), 'autoCompactTokens') : undefined;
  if (stored === 0) return null;
  return typeof stored === 'number' && stored > 0 ? stored : globalAutoCompact(app.snapshot);
}

/**
 * Read effectiveAutoCompactTokens first for the selected conversation. An explicit null disables compaction and prevents fallback.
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

function choiceLabel(value: number): string {
  const key = (CHOICE_KEYS as Record<number, (typeof CHOICE_KEYS)[keyof typeof CHOICE_KEYS]>)[value];
  return key ? shellText(key) : value.toLocaleString();
}

/** Include the current inherited value in the inherit label. */
function inheritLabel(inherited: number | null | undefined, withValue: boolean): string {
  if (!withValue) return shellText('shell.autoCompact.override.inherit');
  return inherited === null || inherited === undefined
    ? shellText('shell.autoCompact.override.inheritNowOff')
    : shellText('shell.autoCompact.override.inheritNow', { value: choiceLabel(inherited) });
}

/** Dropdown HTML with inherit, off, 150k, 200k and 250k. attrs supplies handler markers and attributes such as disabled. */
export function compactSelectHtml(picked: CompactChoice, inherited: number | null, opts: { className: string; label: string; attrs?: string; disabled?: boolean; plainInherit?: boolean }): string {
  const list = [
    { value: 'inherit', text: inheritLabel(inherited, !opts.plainInherit) },
    { value: 'off', text: shellText('shell.autoCompact.override.off') },
    ...AUTO_COMPACT_CHOICES.map(item => ({ value: String(item), text: choiceLabel(item) })),
  ];
  // Append any unlisted legacy value so it appears as stored.
  if (!list.some(item => item.value === picked)) list.push({ value: picked, text: choiceLabel(Number(picked)) });
  const options = list.map(item => `<option value="${escapeHtml(item.value)}"${item.value === picked ? ' selected' : ''}>${escapeHtml(item.text)}</option>`).join('');
  return `<select class="${escapeHtml(opts.className)}" ${opts.attrs ?? ''} aria-label="${escapeHtml(opts.label)}"${opts.disabled ? ' disabled' : ''}>${options}</select>`;
}

/**
 * Save the threshold. 'inherit' restores inheritance and 'off' disables compaction. Return true on change.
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
