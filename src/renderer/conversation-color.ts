// Shared conversation tag UI replacing conversation colors.
// Each summary has one tagId. Snapshot tags (ID, color and name) are app-wide. Use the localized default color name when unnamed. Read only memory.
// Keep the shared DOM structure styled by app.css. Update only attributes and text in pane headers and rows.
import { CONVERSATION_COLORS, CONVERSATION_HEX_PATTERN, CONVERSATION_TAG_NAME_MAX, DEFAULT_CONVERSATION_COLOR, type ConversationColor, type ConversationTag } from '../shared/conversation-color.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { fixedConversationColor, isConversationColorFixed } from './conversation-color-fix.js';
import { t as commonText } from '../shared/i18n/common.js';
import type { CreateTagRequest, DeleteTagRequest, UpdateTagRequest } from '../shared/requests/conversation-tags.js';
import type { MenuItem } from './context-menu.js';
import { confirmDialog, dismissModal, onModalDismiss, openModal, toast } from './modals.js';
import { acceptSnapshot, app, editSessions, scheduleRender } from './state.js';
import { escapeHtml, messageOf, node } from './util.js';

const tagIdIndexes = new WeakMap<object, Map<string, string | undefined>>();
const tagMaps = new WeakMap<object, Map<string, ConversationTag>>();

/** Look up current tag ID by conversation ID or return undefined. Build one map per summary snapshot list to avoid pane and menu scans. */
export function tagIdOfSession(sessionId: string | null | undefined): string | undefined {
  const sessions = app.snapshot?.sessions;
  if (!sessionId || !sessions) return undefined;
  let index = tagIdIndexes.get(sessions);
  if (!index) { index = new Map(sessions.map(item => [item.id, item.tagId])); tagIdIndexes.set(sessions, index); }
  return index.get(sessionId);
}

/** Look up tags by ID using one map per array to avoid per-row scans. Missing references yield undefined (no tag). */
export function tagOf(tagId: string | null | undefined): ConversationTag | undefined {
  const tags = app.snapshot?.tags;
  if (!tagId || !tags) return undefined;
  let map = tagMaps.get(tags);
  if (!map) { map = new Map(tags.map(item => [item.id, item])); tagMaps.set(tags, map); }
  return map.get(tagId);
}

/** Current tag by conversation ID or undefined. */
export function tagOfSession(sessionId: string | null | undefined): ConversationTag | undefined {
  return tagOf(tagIdOfSession(sessionId));
}

/** Is this a custom #rrggbb color? */
function isHexColor(color: ConversationColor | undefined): color is `#${string}` {
  return typeof color === 'string' && color.startsWith('#');
}

/** Default color name, using literal hex for custom colors. */
function colorDefaultName(color: ConversationColor): string {
  return isHexColor(color) ? color : sidebarText(`sidebar.convColor.${color as Exclude<ConversationColor, `#${string}`>}` as const);
}

/** Current theme, defaulting to dark. */
function currentTheme(): 'dark' | 'light' {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}


/** Display the assigned name or the color's default name. */
export function tagNameOf(tag: ConversationTag): string {
  return tag.name?.trim() || colorDefaultName(tag.color);
}

/** Include color and name in the row content key so either change repaints the row. Return null without a tag. */
export function tagKey(tag: ConversationTag | undefined): string | null {
  return tag ? `${tag.id}:${tag.color}:${tagNameOf(tag)}` : null;
}

const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/** First two graphemes for narrow pane headers. */
function shortName(name: string): string {
  const parts = graphemes ? Array.from(graphemes.segment(name), item => item.segment) : Array.from(name);
  return parts.slice(0, 2).join('');
}

/** Pill HTML color attributes use only the preset ID or custom plus computed values, safe in attributes because values are hex only. */
function colorAttrsHtml(color: ConversationColor): string {
  if (!isHexColor(color)) return `data-conv-color="${escapeHtml(color)}"`;
  const fixed = fixedConversationColor(color);
  return `data-conv-color="custom" style="--conv-custom-dark:${fixed.dark};--conv-custom-light:${fixed.light};--conv-custom-raw:${color}"`;
}

/** Pill HTML for list rows and pane headers, empty without a tag. */
export function pillHtml(tag: ConversationTag | undefined, kind: 'pane' | 'row'): string {
  if (!tag) return '';
  const name = tagNameOf(tag);
  return `<span class="conv-color-pill is-${kind}" ${colorAttrsHtml(tag.color)} title="${escapeHtml(name)}"><span class="conv-color-pill-full">${escapeHtml(name)}</span><span class="conv-color-pill-short">${escapeHtml(shortName(name))}</span></span>`;
}

/**
 * Write data-conv-color only on change and remove it when absent. Safe on every render.
 * For hex set data-conv-color="custom", cached adjusted --conv-custom-dark and --conv-custom-light, and original --conv-custom-raw. Clear inline variables for presets.
 */
export function setConvColorAttr(el: HTMLElement, color: ConversationColor | undefined): void {
  if (!color) {
    if (el.dataset.convColor !== undefined) delete el.dataset.convColor;
  } else if (isHexColor(color)) {
    const fixed = fixedConversationColor(color);
    if (el.dataset.convColor !== 'custom') el.dataset.convColor = 'custom';
    if (el.style.getPropertyValue('--conv-custom-dark') !== fixed.dark) el.style.setProperty('--conv-custom-dark', fixed.dark);
    if (el.style.getPropertyValue('--conv-custom-light') !== fixed.light) el.style.setProperty('--conv-custom-light', fixed.light);
    if (el.style.getPropertyValue('--conv-custom-raw') !== color) el.style.setProperty('--conv-custom-raw', color);
    return;
  } else if (el.dataset.convColor !== color) el.dataset.convColor = color;
  if (el.style.getPropertyValue('--conv-custom-dark')) el.style.removeProperty('--conv-custom-dark');
  if (el.style.getPropertyValue('--conv-custom-light')) el.style.removeProperty('--conv-custom-light');
  if (el.style.getPropertyValue('--conv-custom-raw')) el.style.removeProperty('--conv-custom-raw');
}

function setTextIf(target: Element, text: string): void {
  if (target.textContent !== text) target.textContent = text;
}

/** Sync only pill attributes and text. Create the two spans if missing. */
function fillPill(pill: HTMLElement, tag: ConversationTag): void {
  const name = tagNameOf(tag);
  setConvColorAttr(pill, tag.color);
  if (pill.title !== name) pill.title = name;
  let full = pill.querySelector<HTMLElement>('.conv-color-pill-full');
  let short = pill.querySelector<HTMLElement>('.conv-color-pill-short');
  if (!full || !short) {
    full = node('span', 'conv-color-pill-full'); short = node('span', 'conv-color-pill-short');
    pill.replaceChildren(full, short);
  }
  setTextIf(full, name);
  setTextIf(short, shortName(name));
}

/**
 * Sync .pane-host data-conv-color and the pill immediately after the drag handle.
 * Reuse the element while tagged, changing only attributes and text for color or name changes. Remove it when untagged.
 */
export function paintPaneColor(host: HTMLElement, tag: ConversationTag | undefined): void {
  setConvColorAttr(host, tag?.color);
  const bar = host.querySelector<HTMLElement>('[data-role="pane-bar"]');
  const grip = bar?.querySelector<HTMLElement>('[data-role="pane-drag-grip"]');
  let pill = bar?.querySelector<HTMLElement>(':scope > .conv-color-pill') ?? null;
  if (!tag) { pill?.remove(); return; }
  if (!pill && bar && grip) {
    pill = node('span', 'conv-color-pill is-pane');
    grip.after(pill);
  }
  if (pill) fillPill(pill, tag);
}

type TagRequest = CreateTagRequest | UpdateTagRequest | DeleteTagRequest;

async function sendRequest(request: TagRequest): Promise<void> {
  try { acceptSnapshot(await window.lair.request(request)); scheduleRender(); }
  catch (reason) { toast(messageOf(reason), 5000); }
}

/** Change the conversation tag or clear it with null. */
export function setSessionTag(sessionId: string, tagId: string | null): Promise<void> {
  return editSessions([{ kind: 'set-session-tag', sessionId, tagId }], '').then(() => undefined);
}

/** Custom color slot count and initial picker value. */
const MINE_SLOTS = 3;
const HEX_PICKER_DEFAULT = '#63a2fe';

/** Read up to MINE_SLOTS distinct custom colors from current tags in reverse order so recent choices appear immediately. Memory only. */
function mineColors(): ConversationColor[] {
  const found: ConversationColor[] = [];
  const tags = app.snapshot?.tags ?? [];
  for (let at = tags.length - 1; at >= 0 && found.length < MINE_SLOTS; at--) {
    const color = tags[at].color;
    if (isHexColor(color) && !found.includes(color)) found.push(color);
  }
  return found;
}

interface TagForm { title: string; name: string; placeholder: string; color: ConversationColor; nameRequired: boolean; removable: boolean }
type TagFormResult = { kind: 'save'; name: string; color: ConversationColor } | { kind: 'delete' };

/**
 * Tag dialog uses the rename component with 12 radio swatches. Return trimmed name and color on save, delete on deletion or null on cancel.
 * Arrows, Home and End select immediately. Tab reaches only the selected swatch.
 */
function tagForm(form: TagForm): Promise<TagFormResult | null> {
  return new Promise(resolve => {
    dismissModal('.rename-modal-overlay');
    const overlay = node('div', 'rename-modal-overlay');
    const modal = node('div', 'rename-modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', form.title);
    const title = node('div', 'rename-modal-title', form.title);
    const input = node('input', 'rename-modal-input');
    input.type = 'text'; input.autocomplete = 'off';
    input.value = form.name; input.maxLength = CONVERSATION_TAG_NAME_MAX;
    let color = form.color;
    // Require a custom color name to prevent a chip reading "#2".
    const required = () => form.nameRequired || isHexColor(color);
    const placeholder = () => required() ? form.placeholder : colorDefaultName(color);
    input.placeholder = placeholder();
    const colorLabel = node('p', 'conv-tag-colors-label', sidebarText('sidebar.convTag.colorLabel'));
    const group = node('div', 'conv-tag-colors');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', sidebarText('sidebar.convTag.colorLabel'));
    const makeSwatch = (id: ConversationColor | null): HTMLButtonElement => {
      const swatch = node('button', 'conv-tag-swatch');
      swatch.type = 'button';
      swatch.setAttribute('role', 'radio');
      if (id) { setConvColorAttr(swatch, id); const name = colorDefaultName(id); swatch.setAttribute('aria-label', name); swatch.title = name; }
      return swatch;
    };
    // The leading swatch holds a current color outside the 16 presets and personal slots, such as a legacy color, or a manual choice. Keep it until the editor closes.
    const mine = mineColors();
    const known = (id: ConversationColor) => (CONVERSATION_COLORS as readonly string[]).includes(id) || mine.includes(id);
    let leadColor: ConversationColor | null = known(form.color) ? null : form.color;
    const lead = makeSwatch(null);
    const presetSwatches = CONVERSATION_COLORS.map(id => makeSwatch(id));
    const mineSwatches = Array.from({ length: MINE_SLOTS }, (_, at) => {
      const swatch = makeSwatch(mine[at] ?? null);
      if (!mine[at]) { swatch.disabled = true; swatch.setAttribute('aria-hidden', 'true'); }
      return swatch;
    });
    // Keyboard-accessible swatches and colors include the leading swatch, 16 presets and filled personal slots. Skip empty slots.
    const radios = (): Array<{ swatch: HTMLButtonElement; id: ConversationColor }> => [
      ...(leadColor ? [{ swatch: lead, id: leadColor }] : []),
      ...CONVERSATION_COLORS.map((id, at) => ({ swatch: presetSwatches[at], id })),
      ...mine.map((id, at) => ({ swatch: mineSwatches[at], id })),
    ];
    const paintLead = () => {
      lead.hidden = !leadColor;
      if (!leadColor) return;
      setConvColorAttr(lead, leadColor);
      const name = colorDefaultName(leadColor);
      lead.setAttribute('aria-label', name); lead.title = name;
    };
    const mineLabel = node('p', 'conv-tag-mine-label', sidebarText('sidebar.convTag.mineLabel'));
    const mineRow = node('div', 'conv-tag-colors');
    mineRow.append(...mineSwatches);
    const presetsRow = node('div', 'conv-tag-colors');
    presetsRow.append(lead, ...presetSwatches);
    group.append(presetsRow, mineLabel, mineRow);
    // Manual picker and #rrggbb input. Block invalid saves. Show an adjusted color chip when corrected, hidden by CSS in light themes.
    const customRow = node('div', 'conv-tag-custom');
    const customLabel = node('span', 'conv-tag-custom-label', sidebarText('sidebar.convTag.customLabel'));
    const picker = node('input', 'conv-tag-picker');
    picker.type = 'color'; picker.value = isHexColor(color) ? color : HEX_PICKER_DEFAULT;
    picker.setAttribute('aria-label', sidebarText('sidebar.convTag.customLabel'));
    const hex = node('input', 'rename-modal-input conv-tag-hex');
    hex.type = 'text'; hex.autocomplete = 'off'; hex.maxLength = 7; hex.spellcheck = false;
    hex.placeholder = '#rrggbb';
    hex.value = isHexColor(color) ? color : '';
    hex.setAttribute('aria-label', sidebarText('sidebar.convTag.customHex'));
    const fixedChip = node('span', 'conv-tag-fixed');
    fixedChip.setAttribute('role', 'img');
    fixedChip.setAttribute('aria-label', sidebarText('sidebar.convTag.fixedPreview'));
    fixedChip.title = sidebarText('sidebar.convTag.fixedPreview');
    customRow.append(customLabel, picker, hex, fixedChip);
    let hexBad = false;
    const paintFixed = () => {
      const fixed = isHexColor(color) && isConversationColorFixed(color);
      fixedChip.hidden = !fixed;
      if (fixed) setConvColorAttr(fixedChip, color);
    };
    const paint = () => {
      paintLead();
      const items = radios();
      const checked = items.some(item => item.id === color);
      const first = items[0]?.swatch;
      for (const swatch of [lead, ...presetSwatches, ...mineSwatches]) { swatch.setAttribute('aria-checked', 'false'); swatch.tabIndex = -1; }
      for (const item of items) {
        const on = item.id === color;
        item.swatch.setAttribute('aria-checked', String(on));
        item.swatch.tabIndex = on || (!checked && item.swatch === first) ? 0 : -1;
      }
      paintFixed();
    };
    const choose = (id: ConversationColor, focus: boolean) => {
      color = id;
      if (isHexColor(id)) { hex.value = id; picker.value = id; } else { hex.value = ''; }
      hexBad = false; hex.removeAttribute('aria-invalid');
      paint();
      input.placeholder = placeholder();
      sync();
      if (focus) radios().find(item => item.id === id)?.swatch.focus();
    };
    for (const { swatch, id } of radios()) if (swatch !== lead) swatch.addEventListener('click', () => choose(id, false));
    // Read the leading swatch color on click because it can change.
    lead.addEventListener('click', () => { if (leadColor) choose(leadColor, false); });
    group.addEventListener('keydown', event => {
      const items = radios();
      const last = items.length - 1;
      const at = items.findIndex(item => item.id === color);
      const next = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? (at >= last ? 0 : at + 1)
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? (at <= 0 ? last : at - 1)
          : event.key === 'Home' ? 0 : event.key === 'End' ? last : -1;
      if (next < 0) return;
      event.preventDefault();
      choose(items[next].id, true);
    });
    // Show manual colors outside the 16 presets and personal slots in the leading swatch.
    const pick = (value: string) => {
      const id = value.toLowerCase() as ConversationColor;
      if (!known(id)) leadColor = id;
      choose(id, false);
    };
    picker.addEventListener('input', () => pick(picker.value));
    hex.addEventListener('input', () => {
      const value = hex.value.trim();
      // Block empty input like malformed input so clearing cannot save the previous color.
      hexBad = !CONVERSATION_HEX_PATTERN.test(value.toLowerCase());
      if (hexBad) hex.setAttribute('aria-invalid', 'true'); else hex.removeAttribute('aria-invalid');
      if (value !== '' && !hexBad) {
        const id = value.toLowerCase() as ConversationColor;
        color = id; picker.value = id;
        if (!known(id)) leadColor = id;
        paint(); input.placeholder = placeholder();
      }
      sync();
    });
    paint();
    const buttons = node('div', 'rename-modal-buttons');
    const cancel = node('button', 'rename-modal-cancel', sidebarText('sidebar.convTag.cancel')); cancel.type = 'button';
    const save = node('button', 'rename-modal-save', sidebarText('sidebar.convTag.save')); save.type = 'button';
    const remove = form.removable ? node('button', 'rename-modal-cancel conv-tag-delete', sidebarText('sidebar.convTag.delete')) : null;
    if (remove) { remove.type = 'button'; buttons.append(remove); }
    buttons.append(cancel, save);
    modal.append(title, input, colorLabel, group, customRow, buttons);
    overlay.append(modal);
    document.body.append(overlay);
    const release = openModal(overlay, modal, input);
    input.select();
    let done = false;
    const close = (value: TagFormResult | null) => { if (done) return; done = true; overlay.remove(); release(); resolve(value); };
    onModalDismiss(overlay, () => close(null));
    const ready = () => !hexBad && (!required() || input.value.normalize('NFC').trim().length > 0);
    const sync = () => { save.disabled = !ready(); };
    sync();
    const submit = () => { if (!ready()) return; close({ kind: 'save', name: input.value.normalize('NFC').trim(), color }); };
    save.addEventListener('click', submit);
    cancel.addEventListener('click', () => close(null));
    remove?.addEventListener('click', () => close({ kind: 'delete' }));
    // Close only on both press and release on the backdrop to avoid accidental drag dismissal, as in rename.
    let downOnOverlay = false;
    overlay.addEventListener('pointerdown', event => { downOnOverlay = event.target === overlay; });
    overlay.addEventListener('click', event => { if (downOnOverlay && event.target === overlay) close(null); downOnOverlay = false; });
    input.addEventListener('input', sync);
    modal.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); event.stopPropagation(); close(null); }
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); submit(); }
    });
  });
}

/** New tags default to the first palette color and require a name. Save creates and immediately assigns the tag. */
export async function createTag(sessionId: string): Promise<void> {
  const result = await tagForm({ title: sidebarText('sidebar.convTag.createTitle'), name: '', placeholder: sidebarText('sidebar.convTag.namePlaceholder'),
    color: DEFAULT_CONVERSATION_COLOR, nameRequired: true, removable: false });
  if (!result || result.kind !== 'save') return;
  await sendRequest({ kind: 'create-tag', name: result.name, color: result.color, sessionId });
}

/** Send only changed fields, using the default name when cleared. Close unchanged edits directly and confirm deletion first. */
export async function editTag(tag: ConversationTag): Promise<void> {
  const before = tag.name?.trim() ?? '';
  const result = await tagForm({ title: sidebarText('sidebar.convTag.editTitle'), name: before, placeholder: colorDefaultName(tag.color),
    color: tag.color, nameRequired: false, removable: true });
  if (!result) return;
  if (result.kind === 'delete') {
    const ok = await confirmDialog({ title: sidebarText('sidebar.convTag.delete'), body: sidebarText('sidebar.convTag.deleteConfirm', { name: tagNameOf(tag) }),
      confirmLabel: sidebarText('sidebar.convTag.delete'), cancelLabel: commonText('common.cancel'), danger: true, defaultCancel: true });
    if (ok) await sendRequest({ kind: 'delete-tag', tagId: tag.id });
    return;
  }
  const request: UpdateTagRequest = { kind: 'update-tag', tagId: tag.id };
  if (result.name !== before) request.name = result.name || null;
  if (result.color !== tag.color) request.color = result.color;
  if (request.name === undefined && request.color === undefined) return;
  await sendRequest(request);
}

/**
 * Tag context submenu lists tags, no tag, new tag and edit tag. Read memory only.
 * tagId identifies the conversation's current tag. disabled explains restrictions such as read-only mode.
 */
export function convTagMenu(sessionId: string, tagId: string | undefined, disabled?: string): MenuItem {
  const current = tagOf(tagId);
  const submenu: MenuItem[] = (app.snapshot?.tags ?? []).map(tag => ({
    label: tagNameOf(tag),
    checked: current?.id === tag.id,
    swatch: isHexColor(tag.color) ? (currentTheme() === 'light' ? tag.color : fixedConversationColor(tag.color).dark) : `var(--conv-face-${tag.color}, var(--conv-${tag.color}))`,
    disabled,
    run: () => { if (current?.id !== tag.id) void setSessionTag(sessionId, tag.id); },
  }));
  if (current) submenu.push({ label: sidebarText('sidebar.convTag.none'), disabled, run: () => { void setSessionTag(sessionId, null); } });
  submenu.push({ label: sidebarText('sidebar.convTag.create'), disabled, run: () => { void createTag(sessionId); } });
  if (current) submenu.push({ label: sidebarText('sidebar.convTag.edit'), disabled, run: () => { void editTag(current); } });
  return { label: sidebarText('sidebar.convTag.menu'), disabled, submenu };
}
