// Shortcut settings group effective key chips by command. Click chips to record, change, add or remove bindings.
// Wire at startup and render once on first display. Search, modified-only and key filters toggle existing rows' hidden state.
// Remove keydown and pointerdown on capture end, settings close, navigation or pagehide. Subscribe to onKeysChange on display until settings close or pagehide. Remove menus and body clicks on pagehide.
import { COMMAND_GROUP_ORDER, COMMAND_INFO, COMMAND_TABLE, type CommandId } from '../shared/commands.js';
import { KEYBINDING_MAX_PER_COMMAND, LEADER_SET_DEFAULTS, type KeybindingOverrides, type LeaderSetCommand } from '../shared/keybindings.js';
import { t as commandsText } from '../shared/i18n/commands.js';
import { t } from '../shared/i18n/keyboard.js';
import { bindingIssue, concreteKey, isModifierOnlyKey, keyFromEvent, leaderTokenFromEvent, leaderTokenLabel, normalizeKey, validateOverrides, webKeyClass, type KeyEventLike } from '../logic/keybindings.js';
import { formatAccelerator, formatKey } from './accelerator.js';
import { closeContextMenuIn, registerContextMenu, type MenuContext, type MenuGroup, type MenuItem } from './context-menu.js';
import { icon } from './icon-render.js';
import { CAPTURE_SAME_COMMAND, commandsOnAccelerator, keysOf, leaderKeyOf, onKeysChange, overrides, saveOverrides, setRecording } from './keybindings.js';
import { MAC_KEYS } from './mac-keys.js';
import { commandUsableHere } from './command-handlers.js';
import { leaderRows } from './pane-leader-rows.js';
import { confirmDialog } from './modals.js';
import { onSettingsClose, onSettingsShown, revealSetting, settingsPageNow, settingsPageVisible } from './settings-view.js';
import { node } from './util.js';
import { isWebClient } from './web-notify.js';

const ROOT_ID = 'row-keyboard';
/** Row identifier for capture outside the app, independent of command IDs. */
const CAPTURE_ROW = 'capture';
/** Read-only post-leader hint row identifier at the bottom of Panes, separate from command IDs. */
const LEADER_ROW = 'leader';
/** Shortcut group order shared with the overview. */

interface Row { id: string; el: HTMLElement; search: string; concretes: ReadonlySet<string>; changed: boolean; keys: string }
interface Section { el: HTMLElement; rows: Row[] }
/** Row hint for recording, save errors or conflicts. conflict proposes reassignment from another command. attempt holds all pending changes. */
interface RowNote { text: string; conflict?: { opponent: CommandId; attempt: KeybindingOverrides['overrides']; pressed: string } }
/** leader records one unmodified follower key for the five multi-chat set commands. */
type Capture = { kind: 'record'; id: CommandId; index: number | 'add' } | { kind: 'leader'; id: LeaderSetCommand } | { kind: 'find' };
interface Ui {
  status: HTMLElement; empty: HTMLElement; search: HTMLInputElement; find: HTMLButtonElement; findChip: HTMLElement; findKbd: HTMLElement;
  changed: HTMLInputElement; reset: HTMLButtonElement;
}

let body: HTMLElement | null = null;
let ui: Ui | null = null;
let built = false;
let stopKeys: (() => void) | null = null;
let capture: Capture | null = null;
let saving = false;
let query = '';
let changedOnly = false;
let findKey: { concrete: string; label: string; leader: string | null } | null = null;
let outside: { accelerator: string; enabled: boolean; record?: { accelerator: string; enabled: boolean } } | null = null;
const sections: Section[] = [];
const rows: Row[] = [];
/** Actual capture and recording shortcuts intercepted globally by other apps before reaching Lair. Refresh from main on settings open and key changes. */
let takenKeys: ReadonlySet<string> = new Set();
const byId = new Map<string, Row>();
const notes = new Map<string, RowNote>();

const platform = () => ({ mac: MAC_KEYS, web: isWebClient() });

const isSetCommand = (id: string): id is LeaderSetCommand => Object.hasOwn(LEADER_SET_DEFAULTS, id);
const leaderOf = (): Record<string, string> => overrides().leader ?? {};
/** Always serialize here to preserve leader and omit its field when empty. */
const compose = (list: KeybindingOverrides['overrides'], leader: Record<string, string>): KeybindingOverrides =>
  (Object.keys(leader).length ? { v: 1, overrides: list, leader } : { v: 1, overrides: list });
const anyChanged = (): boolean => Object.keys(overrides().overrides).length > 0 || Object.keys(leaderOf()).length > 0;

/** Ordered command IDs with viewable and editable shortcuts in this window, shared by settings and keybindings and keybinding-set UI commands. */
export function listedCommandIds(): CommandId[] {
  return COMMAND_TABLE.filter(item => commandUsableHere(item.id)).map(item => item.id);
}

const eventLike = (event: KeyboardEvent): KeyEventLike => ({
  key: event.key, code: event.code, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey,
  altGraph: event.getModifierState?.('AltGraph') ?? false,
});

function button(label: string, className: string, act: string): HTMLButtonElement {
  const el = node('button', className, label);
  el.type = 'button';
  el.dataset.kbAct = act;
  return el;
}

// Rendering rows

function recordingChip(index: number | 'add'): HTMLElement {
  const chip = node('span', 'kb-chip is-recording', t('keyboard.recording'));
  chip.dataset.kbIndex = String(index);
  chip.tabIndex = -1;
  chip.setAttribute('role', 'status');
  return chip;
}

function keyChip(name: string, key: string, index: number, fixed: boolean, dim: boolean): HTMLElement {
  const chip = node('span', `kb-chip${dim ? ' is-dim' : ''}`);
  chip.dataset.kbIndex = String(index);
  const label = formatKey(key, MAC_KEYS);
  const kbd = node('kbd', 'bd-sc-key', label);
  if (fixed) {
    chip.append(kbd);
    return chip;
  }
  const main = node('button', 'kb-chip-main');
  main.type = 'button';
  main.dataset.kbAct = 'edit';
  main.setAttribute('aria-label', t('keyboard.chip.aria', { name, key: label }));
  main.append(kbd);
  const remove = node('button', 'kb-chip-x');
  remove.type = 'button';
  remove.dataset.kbAct = 'remove';
  remove.title = t('keyboard.chip.remove');
  remove.setAttribute('aria-label', t('keyboard.chip.removeAria', { name, key: label }));
  remove.innerHTML = icon('x', 10);
  chip.append(main, remove);
  return chip;
}

function addButton(name: string, empty: boolean): HTMLButtonElement {
  if (empty) {
    const text = button(t('keyboard.add'), 'btn btn-sm btn-ghost kb-add', 'add');
    text.setAttribute('aria-label', t('keyboard.add.aria', { name }));
    return text;
  }
  const plus = button('', 'kb-chip-plus kb-add', 'add');
  plus.title = t('keyboard.add.title');
  plus.setAttribute('aria-label', t('keyboard.add.aria', { name }));
  plus.innerHTML = icon('plus', 12);
  return plus;
}

function noteLine(note: RowNote): HTMLElement {
  const line = node('div', 'kb-warn');
  line.setAttribute('role', 'status');
  line.append(node('span', 'kb-warn-text', note.text));
  if (note.conflict) {
    const actions = node('span', 'kb-warn-actions');
    // Fixed F6 cannot be removed from its owner. Offer cancellation only.
    if (!COMMAND_INFO[note.conflict.opponent].bind?.fixed) actions.append(button(t('keyboard.conflict.take'), 'btn btn-sm', 'take'));
    actions.append(button(t('keyboard.conflict.cancel'), 'btn btn-sm btn-ghost', 'cancel'));
    line.append(actions);
  }
  return line;
}

/** Add a clickable follower chip to each of five set commands. Omit data-kb-index to separate direct shortcut numbering. */
function leaderChip(id: LeaderSetCommand, name: string, token: string, text: string): HTMLElement {
  if (capture?.kind === 'leader' && capture.id === id) {
    const chip = node('span', 'kb-chip is-recording', t('keyboard.leader.recording'));
    chip.tabIndex = -1;
    chip.setAttribute('role', 'status');
    return chip;
  }
  const chip = node('span', 'kb-chip kb-chip-leader');
  const main = node('button', 'kb-chip-main');
  main.type = 'button';
  main.dataset.kbAct = 'leader-edit';
  main.setAttribute('aria-label', t('keyboard.leader.chip.aria', { name, key: text }));
  main.append(node('span', 'kb-chip-text', t('keyboard.leader.after')), node('kbd', 'bd-sc-key', text));
  chip.append(main);
  return chip;
}

function fillRow(row: Row): void {
  const id = row.id as CommandId;
  const setId = isSetCommand(row.id) ? row.id : null;
  const leaderToken = setId ? leaderKeyOf(setId) : '';
  const leaderText = setId ? leaderTokenLabel(leaderToken) : '';
  const fixed = Boolean(COMMAND_INFO[id].bind?.fixed);
  const web = isWebClient();
  const keys = [...keysOf(id)];
  const name = commandsText(`commands.${id}`);
  const classes = keys.map(key => (web ? webKeyClass(key, MAC_KEYS) : null));
  const hadFocus = row.el.contains(document.activeElement);
  row.keys = setId ? `${keys.join('|')}#${leaderToken}` : keys.join('|');
  row.changed = Object.hasOwn(overrides().overrides, id) || (setId !== null && Object.hasOwn(leaderOf(), id));
  row.concretes = new Set([...keys.map(key => concreteKey(key, MAC_KEYS)), ...(setId ? [`leader:${leaderToken}`] : [])]);
  row.search = [name, commandsText(`commands.kw.${id}`), ...keys.map(key => `${formatKey(key, MAC_KEYS)} ${key}`),
    ...(setId ? [t('keyboard.leader.after'), leaderText, leaderToken] : [])].join(' ').toLowerCase();
  // Close the row's shared menu before redraw removes its target.
  closeContextMenuIn(row.el);

  const descs: string[] = [];
  if (fixed) descs.push(t('keyboard.row.fixed'));
  if (classes.includes('uncatchable')) descs.push(t('keyboard.row.uncatchable'));
  if (classes.includes('browser')) descs.push(t('keyboard.row.browser'));
  if (keys.some(key => takenKeys.has(concreteKey(key, MAC_KEYS)))) descs.push(t('keyboard.row.taken'));
  const label = node('div', 'sp-label');
  label.append(node('span', 'cv-name', name));
  if (descs.length) label.append(node('span', 'cv-desc', descs.join(' ')));

  const recording = capture?.kind === 'record' && capture.id === id ? capture : null;
  const chips = node('span', 'kb-keys');
  keys.forEach((key, index) => {
    chips.append(recording?.index === index ? recordingChip(index) : keyChip(name, key, index, fixed, classes[index] === 'uncatchable'));
  });
  if (!fixed) {
    if (recording?.index === 'add') chips.append(recordingChip('add'));
    else if (keys.length < KEYBINDING_MAX_PER_COMMAND) chips.append(addButton(name, keys.length === 0));
  }
  if (setId) chips.append(leaderChip(setId, name, leaderToken, leaderText));
  const side = node('div', 'kb-side');
  side.append(chips);
  if (row.changed) {
    const reset = button(t('keyboard.row.default'), 'btn btn-sm btn-ghost kb-default', 'default');
    reset.setAttribute('aria-label', t('keyboard.row.defaultAria', { name }));
    side.append(node('span', 'cv-chip kb-changed', t('keyboard.row.changed')), reset);
  }
  const note = notes.get(id);
  row.el.replaceChildren(label, side, ...(note ? [noteLine(note)] : []));
  lockRow(row);
  if (hadFocus) (row.el.querySelector<HTMLElement>('.is-recording') ?? row.el.querySelector<HTMLElement>('.kb-chip-main, .kb-add'))?.focus({ preventScroll: true });
}

function fillOutside(row: Row): void {
  const label = node('div', 'sp-label');
  label.append(node('span', 'cv-name', t('keyboard.outside.name')), node('span', 'cv-desc', t('keyboard.outside.desc')));
  const side = node('div', 'kb-side');
  const chips = node('span', 'kb-keys');
  if (outside) {
    const text = formatAccelerator(outside.accelerator, window.lair.platform);
    const chip = node('span', `kb-chip${outside.enabled ? '' : ' is-dim'}`);
    chip.append(node('kbd', 'bd-sc-key', text));
    chips.append(chip);
    const normal = normalizeKey(outside.accelerator);
    row.concretes = new Set(normal ? [concreteKey(normal, MAC_KEYS)] : []);
    row.search = [t('keyboard.outside.name'), t('keyboard.outside.desc'), text, outside.accelerator].join(' ').toLowerCase();
  }
  side.append(chips, button(t('keyboard.outside.change'), 'btn btn-sm btn-ghost', 'outside'));
  // Use fillRow hint styling for enabled capture shortcuts overlapping app shortcuts.
  const overlaps = new Set<CommandId>();
  if (outside?.enabled) {
    const first = commandsOnAccelerator(outside.accelerator, CAPTURE_SAME_COMMAND.photo)[0];
    if (first) overlaps.add(first);
  }
  if (outside?.record?.enabled) {
    const first = commandsOnAccelerator(outside.record.accelerator, CAPTURE_SAME_COMMAND.record)[0];
    if (first) overlaps.add(first);
  }
  const overlapNote = [...overlaps].map(id => noteLine({ text: t('keyboard.outside.overlap', { name: commandsText(`commands.${id}`) }) }));
  // Use matching hints when other programs already own enabled global capture or recording shortcuts.
  const held = [outside?.enabled ? outside.accelerator : null, outside?.record?.enabled ? outside.record.accelerator : null]
    .filter((key): key is string => key !== null && takenKeys.has(concreteKey(key, MAC_KEYS)));
  const takenNote = [...new Set(held.map(key => formatAccelerator(key, window.lair.platform)))]
    .map(text => noteLine({ text: `${text}: ${t('keyboard.row.taken')}` }));
  row.el.replaceChildren(label, side, ...overlapNote, ...takenNote);
}

/** Read-only final Panes row lists remaining fixed leader followers without editable chips. Edit the five set actions in their rows. */
function fillLeader(row: Row): void {
  const items = leaderRows().filter(item => !item.command);
  const name = t('keyboard.leader.row.name');
  const desc = t('keyboard.leader.row.desc');
  const label = node('div', 'sp-label');
  label.append(node('span', 'cv-name', name), node('span', 'cv-desc', desc));
  const list = node('div', 'kb-leader-list');
  for (const item of items) {
    const line = node('div', 'kb-leader-item');
    const keys = node('span', 'kb-keys');
    for (const key of item.keys) keys.append(node('kbd', 'bd-sc-key', key));
    line.append(keys, node('span', 'kb-leader-label', item.label));
    list.append(line);
  }
  const side = node('div', 'kb-side');
  side.append(list);
  row.search = [name, desc, commandsText('commands.pane-leader'), ...items.flatMap(item => [item.label, ...item.keys])].join(' ').toLowerCase();
  row.el.replaceChildren(label, side);
}

// Filtering

function applyFilter(): void {
  if (!ui) return;
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let any = false;
  for (const section of sections) {
    let shown = 0;
    for (const row of section.rows) {
      const show = (!changedOnly || row.changed) && (!findKey || row.concretes.has(findKey.concrete) || (findKey.leader !== null && row.concretes.has(`leader:${findKey.leader}`))) && words.every(word => row.search.includes(word));
      if (row.el.hidden === show) row.el.hidden = !show;
      if (show) shown += 1;
    }
    section.el.hidden = shown === 0;
    any ||= shown > 0;
  }
  ui.empty.hidden = any;
}

function paintFind(): void {
  if (!ui) return;
  const waiting = capture?.kind === 'find';
  ui.find.textContent = waiting ? t('keyboard.byKey.waiting') : t('keyboard.byKey');
  ui.find.classList.toggle('is-recording', waiting);
  ui.findChip.hidden = !findKey;
  if (findKey) {
    ui.findKbd.textContent = findKey.label;
    ui.findKbd.title = t('keyboard.byKey.chip', { key: findKey.label });
  }
}

const paintReset = (): void => {
  if (ui) ui.reset.disabled = saving || !anyChanged();
};

/** Visibly disable editing, removal, reset and conflict acceptance while saving. */
const SAVE_LOCKED = '[data-kb-act="edit"], [data-kb-act="leader-edit"], [data-kb-act="remove"], [data-kb-act="add"], [data-kb-act="default"], [data-kb-act="take"]';

function lockRow(row: Row): void {
  row.el.querySelectorAll<HTMLButtonElement>(SAVE_LOCKED).forEach(el => { el.disabled = saving; });
}

function setSaving(value: boolean): void {
  const changed = saving !== value;
  saving = value;
  // Close other row menus on state change to avoid retaining disabled states from saving.
  if (changed && body) closeContextMenuIn(body, '[data-kb-cmd]');
  for (const row of rows) lockRow(row);
  paintReset();
}

// Saving

function setNote(id: string, note: RowNote): void {
  notes.set(id, note);
  const row = byId.get(id);
  if (row) fillRow(row);
}

function clearNote(id: string): void {
  if (!notes.delete(id)) return;
  const row = byId.get(id);
  if (row) fillRow(row);
}

/** Save all changes together. Show failure reasons inline and preserve original bindings. onKeysChange redraws successful rows. */
async function submit(next: KeybindingOverrides, id: string): Promise<void> {
  if (saving) return;
  setSaving(true);
  const result = await saveOverrides(next).finally(() => setSaving(false));
  if (result.ok) return;
  // Offer reassignment on conflicts as during recording. Resets, removal and conflict retries share this path.
  const opponent = result.command === id ? result.conflictWith : result.command;
  if (result.code === 'conflict' && result.key !== undefined && opponent !== undefined && opponent !== id && Object.hasOwn(COMMAND_INFO, opponent)) {
    setNote(id, { text: t('keyboard.conflict', { name: commandsText(`commands.${opponent as CommandId}`) }), conflict: { opponent: opponent as CommandId, attempt: next.overrides, pressed: result.key } });
    return;
  }
  setNote(id, { text: t(`keyboard.reject.${result.code}`) });
}

const withKeys = (id: CommandId, keys: string[]): KeybindingOverrides => compose({ ...overrides().overrides, [id]: keys }, leaderOf());

function removeKey(id: CommandId, index: number): void {
  const keys = [...keysOf(id)];
  if (COMMAND_INFO[id].bind?.fixed || index < 0 || index >= keys.length) return;
  keys.splice(index, 1);
  void submit(withKeys(id, keys), id);
}

function resetRow(id: CommandId): void {
  if (COMMAND_INFO[id].bind?.fixed) return;
  const rest = { ...overrides().overrides };
  const restLeader = { ...leaderOf() };
  delete rest[id];
  delete restLeader[id];
  void submit(compose(rest, restLeader), id);
}

async function resetAll(): Promise<void> {
  if (!ui || saving || !anyChanged()) return;
  ui.status.textContent = '';
  const base = overrides();
  const ok = await confirmDialog({
    title: t('keyboard.resetAll.title'), body: t('keyboard.resetAll.body'),
    confirmLabel: t('keyboard.resetAll.confirm'), cancelLabel: t('keyboard.resetAll.cancel'), defaultCancel: true,
  });
  if (!ok || saving) return;
  setSaving(true);
  const result = await saveOverrides({ v: 1, overrides: {} }, base).finally(() => setSaving(false));
  if (!result.ok && ui) ui.status.textContent = t(`keyboard.reject.${result.code}`);
}

function acceptConflict(id: string): void {
  const conflict = notes.get(id)?.conflict;
  if (!conflict) return;
  const pressed = concreteKey(conflict.pressed, MAC_KEYS);
  const rest = keysOf(conflict.opponent).filter(key => concreteKey(key, MAC_KEYS) !== pressed);
  const next = compose({ ...overrides().overrides, [id]: conflict.attempt[id], [conflict.opponent]: rest }, leaderOf());
  clearNote(id);
  void submit(next, id);
}

// Key recording

function stopCapture(refocus = false, keepNote = false): void {
  const was = capture;
  if (!was) return;
  capture = null;
  setRecording(false);
  window.removeEventListener('keydown', onCaptureKey, true);
  document.removeEventListener('pointerdown', onCapturePointer, true);
  if (was.kind === 'find') {
    paintFind();
    if (refocus) ui?.find.focus({ preventScroll: true });
    return;
  }
  if (!keepNote) notes.delete(was.id);
  const row = byId.get(was.id);
  if (!row) return;
  fillRow(row);
  if (!refocus) return;
  const same = was.kind === 'record' && typeof was.index === 'number' ? row.el.querySelector<HTMLElement>(`[data-kb-index="${was.index}"] .kb-chip-main`) : null;
  (same ?? row.el.querySelector<HTMLElement>('.kb-chip-main, .kb-add'))?.focus({ preventScroll: true });
}

function begin(next: Capture): void {
  stopCapture(false);
  capture = next;
  setRecording(true);
  // Capture all keys first at window level to suppress app menus, F6 and UI handlers.
  window.addEventListener('keydown', onCaptureKey, true);
  document.addEventListener('pointerdown', onCapturePointer, true);
}

function startLeaderRecord(id: LeaderSetCommand): void {
  if (saving) return;
  const row = byId.get(id);
  if (!row) return;
  notes.delete(id);
  begin({ kind: 'leader', id });
  fillRow(row);
  row.el.querySelector<HTMLElement>('.is-recording')?.focus({ preventScroll: true });
}

function startRecord(id: CommandId, index: number | 'add'): void {
  if (saving || COMMAND_INFO[id].bind?.fixed) return;
  const row = byId.get(id);
  if (!row) return;
  notes.delete(id);
  begin({ kind: 'record', id, index });
  fillRow(row);
  row.el.querySelector<HTMLElement>('.is-recording')?.focus({ preventScroll: true });
}

function startFind(): void {
  begin({ kind: 'find' });
  paintFind();
}

function onCapturePointer(event: PointerEvent): void {
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(capture?.kind === 'find' ? '.kb-find-btn' : '.kb-chip.is-recording')) return;
  stopCapture(false);
}

function onCaptureKey(event: KeyboardEvent): void {
  const active = capture;
  if (!active) return;
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat) return;
  if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    stopCapture(true);
    return;
  }
  // Keep waiting on modifiers or lock keys alone.
  if (isModifierOnlyKey(event.key)) return;
  const pressed = keyFromEvent(eventLike(event), MAC_KEYS);
  if (active.kind === 'find') {
    if (!pressed) return;
    findKey = { concrete: pressed.concrete, label: formatKey(pressed.key, MAC_KEYS), leader: leaderTokenFromEvent(event) };
    stopCapture(true);
    applyFilter();
    return;
  }
  if (active.kind === 'leader') {
    const { id } = active;
    // Allow only letters, digits, symbols or Tab after the leader with optional Shift. Use e.code for consistent physical keys on Korean layouts.
    const token = leaderTokenFromEvent(event);
    if (!token) { setNote(id, { text: t('keyboard.leader.note.invalid') }); return; }
    if (token === leaderKeyOf(id)) { stopCapture(true); return; }
    const next = compose(overrides().overrides, { ...leaderOf(), [id]: token });
    const checked = validateOverrides(next, platform());
    if (checked.ok) {
      stopCapture(false);
      void submit(next, id);
      return;
    }
    stopCapture(false, true);
    if (checked.code === 'leader-conflict') setNote(id, { text: t('keyboard.leader.note.fixed') });
    else if (checked.code === 'leader-duplicate' && checked.conflictWith !== undefined && Object.hasOwn(COMMAND_INFO, checked.conflictWith)) {
      const other = checked.command === id ? checked.conflictWith : checked.command;
      setNote(id, { text: t('keyboard.leader.note.duplicate', { name: commandsText(`commands.${(other !== undefined && Object.hasOwn(COMMAND_INFO, other) ? other : checked.conflictWith) as CommandId}`) }) });
    } else setNote(id, { text: t(`keyboard.reject.${checked.code}`) });
    return;
  }
  const { id, index } = active;
  if (!pressed) { setNote(id, { text: t('keyboard.note.unusable') }); return; }
  const issue = bindingIssue(pressed.key, { mac: MAC_KEYS, command: id });
  if (issue) { setNote(id, { text: issue === 'protected' ? t('keyboard.note.protected') : t('keyboard.note.invalid') }); return; }
  if (isWebClient() && webKeyClass(pressed.key, MAC_KEYS) === 'uncatchable') { setNote(id, { text: t('keyboard.note.uncatchable') }); return; }
  const current = [...keysOf(id)];
  const old = index === 'add' ? undefined : current[index];
  // Recording the same key on the same chip changes nothing.
  if (old !== undefined && concreteKey(old, MAC_KEYS) === pressed.concrete) { stopCapture(true); return; }
  const keys = index === 'add' ? [...current, pressed.key] : current.map((key, at) => (at === index ? pressed.key : key));
  const checked = validateOverrides(withKeys(id, keys), platform());
  if (checked.ok) {
    stopCapture(false);
    void submit(withKeys(id, keys), id);
    return;
  }
  const opponent = checked.command === id ? checked.conflictWith : checked.command;
  if (checked.code === 'conflict' && opponent !== undefined && Object.hasOwn(COMMAND_INFO, opponent)) {
    stopCapture(false, true);
    setNote(id, { text: t('keyboard.conflict', { name: commandsText(`commands.${opponent as CommandId}`) }), conflict: { opponent: opponent as CommandId, attempt: withKeys(id, keys).overrides, pressed: pressed.key } });
    return;
  }
  stopCapture(false, true);
  setNote(id, { text: t(`keyboard.reject.${checked.code}`) });
}

// Clicks and context menus

function onBodyClick(event: MouseEvent): void {
  const target = event.target instanceof Element ? event.target : null;
  const act = target?.closest<HTMLElement>('[data-kb-act]');
  const rowEl = act?.closest<HTMLElement>('[data-kb-cmd]');
  const id = rowEl?.dataset.kbCmd;
  if (!act || !id) return;
  const index = Number(act.closest<HTMLElement>('[data-kb-index]')?.dataset.kbIndex);
  const command = id as CommandId;
  switch (act.dataset.kbAct) {
    case 'edit': if (Number.isInteger(index)) startRecord(command, index); break;
    case 'leader-edit': if (isSetCommand(id)) startLeaderRecord(id); break;
    case 'add': startRecord(command, 'add'); break;
    case 'remove': if (Number.isInteger(index)) removeKey(command, index); break;
    case 'default': resetRow(command); break;
    case 'take': acceptConflict(id); break;
    case 'cancel': clearNote(id); break;
    case 'outside': revealCapture(); break;
    default: break;
  }
}

const revealCapture = (): void => revealSetting({ page: 'general', row: 'row-capture-shortcut' });

/** Read row state synchronously without IPC or scanning. Target the clicked chip or default to changing the first and removing the last. */
function rowMenu(el: Element, ctx: MenuContext): MenuGroup[] | null {
  const id = (el as HTMLElement).dataset.kbCmd;
  if (!id) return null;
  if (id === CAPTURE_ROW) return [[{ label: t('keyboard.outside.change'), icon: 'gear-six', run: revealCapture }]];
  if (!Object.hasOwn(COMMAND_INFO, id)) return null;
  const command = id as CommandId;
  const keys = keysOf(command);
  const pressed = Number(ctx.target.closest<HTMLElement>('[data-kb-index]')?.dataset.kbIndex);
  const onChip = Number.isInteger(pressed) && pressed < keys.length;
  const fixedWhy = COMMAND_INFO[command].bind?.fixed ? t('keyboard.row.fixed') : undefined;
  const why = (reason: string | undefined): Pick<MenuItem, 'disabled'> => (reason ? { disabled: reason } : {});
  const busyWhy = saving ? t('keyboard.menu.saving') : undefined;
  const change: MenuItem = {
    label: t('keyboard.menu.change'), icon: 'pencil-simple', ...why(fixedWhy ?? busyWhy),
    run: () => startRecord(command, keys.length ? (onChip ? pressed : 0) : 'add'),
  };
  const add: MenuItem = {
    label: t('keyboard.menu.add'), icon: 'plus', ...why(fixedWhy ?? busyWhy ?? (keys.length >= KEYBINDING_MAX_PER_COMMAND ? t('keyboard.menu.full') : undefined)),
    run: () => startRecord(command, 'add'),
  };
  const remove: MenuItem = {
    label: t('keyboard.menu.remove'), icon: 'x', ...why(fixedWhy ?? busyWhy ?? (keys.length ? undefined : t('keyboard.menu.none'))),
    run: () => removeKey(command, onChip ? pressed : keys.length - 1),
  };
  const reset: MenuItem = {
    label: t('keyboard.menu.default'), icon: 'arrows-clockwise',
    ...why(fixedWhy ?? busyWhy ?? (Object.hasOwn(overrides().overrides, command) || (isSetCommand(id) && Object.hasOwn(leaderOf(), id)) ? undefined : t('keyboard.menu.isDefault'))),
    run: () => resetRow(command),
  };
  if (isSetCommand(id)) {
    const changeLeader: MenuItem = { label: t('keyboard.leader.menu.change'), icon: 'pencil-simple', ...why(busyWhy), run: () => startLeaderRecord(id) };
    return [[change, add, remove, changeLeader], [reset]];
  }
  return [[change, add, remove], [reset]];
}

// Construction and wiring

function makeRow(id: string): Row {
  const el = node('div', 'sp-row kb-row');
  el.dataset.kbCmd = id;
  const row: Row = { id, el, search: '', concretes: new Set(), changed: false, keys: '' };
  byId.set(id, row);
  rows.push(row);
  return row;
}

function makeSection(slug: string, title: string, list: Row[]): Section {
  const el = node('section', 'cv-section kb-section');
  el.setAttribute('aria-labelledby', `kb-h-${slug}`);
  const head = node('div', 'cv-section-head');
  const heading = node('h3', '', title);
  heading.id = `kb-h-${slug}`;
  head.append(heading);
  const card = node('div', 'sp-card cv-card');
  card.append(...list.map(row => row.el));
  el.append(head, card);
  return { el, rows: list };
}

function makeTools(): { tools: HTMLElement; ui: Omit<Ui, 'status' | 'empty'> } {
  const tools = node('div', 'kb-tools');
  const search = node('input', 'lair-input kb-search');
  search.type = 'search';
  search.placeholder = t('keyboard.find.placeholder');
  search.setAttribute('aria-label', t('keyboard.find.aria'));
  const find = node('button', 'btn btn-sm btn-ghost kb-find-btn', t('keyboard.byKey'));
  find.type = 'button';
  const findChip = node('span', 'kb-chip kb-find-chip');
  findChip.hidden = true;
  const findKbd = node('kbd', 'bd-sc-key');
  const clear = node('button', 'kb-chip-x');
  clear.type = 'button';
  clear.title = t('keyboard.byKey.clear');
  clear.setAttribute('aria-label', t('keyboard.byKey.clear'));
  clear.innerHTML = icon('x', 10);
  findChip.append(findKbd, clear);
  const toggle = node('div', 'kb-toggle');
  const switchEl = node('label', 'toggle');
  const changed = node('input');
  changed.type = 'checkbox';
  changed.setAttribute('aria-label', t('keyboard.changedOnly'));
  switchEl.append(changed, node('span', 'toggle-slider'));
  toggle.append(switchEl, node('span', 'kb-toggle-text', t('keyboard.changedOnly')));
  const reset = node('button', 'btn btn-sm btn-ghost kb-reset-all', t('keyboard.resetAll'));
  reset.type = 'button';
  tools.append(search, find, findChip, toggle, reset);

  search.addEventListener('input', () => { query = search.value; applyFilter(); });
  find.addEventListener('click', () => { if (capture?.kind === 'find') stopCapture(true); else startFind(); });
  clear.addEventListener('click', () => { findKey = null; paintFind(); applyFilter(); });
  changed.addEventListener('change', () => { changedOnly = changed.checked; applyFilter(); });
  reset.addEventListener('click', () => { void resetAll(); });
  return { tools, ui: { search, find, findChip, findKbd, changed, reset } };
}

/** Compare cached effective keys and redraw only changes. End recording if its row changed. */
function onKeys(): void {
  let redrawn = false;
  for (const row of rows) {
    if (row.id === CAPTURE_ROW || row.id === LEADER_ROW) continue;
    const setRow = isSetCommand(row.id);
    const direct = keysOf(row.id as CommandId).join('|');
    const keys = setRow ? `${direct}#${leaderKeyOf(row.id as LeaderSetCommand)}` : direct;
    const changed = Object.hasOwn(overrides().overrides, row.id) || (setRow && Object.hasOwn(leaderOf(), row.id));
    if (keys === row.keys && changed === row.changed) continue;
    if ((capture?.kind === 'record' || capture?.kind === 'leader') && capture.id === row.id) stopCapture(false);
    notes.delete(row.id);
    fillRow(row);
    redrawn = true;
  }
  // Redraw just the capture row for possible overlap changes after app shortcuts change.
  // Skip closed settings or other pages. onShown calls refreshOutside on return.
  const captureRow = byId.get(CAPTURE_ROW);
  // Recheck external key ownership on changes. refreshOutside redraws capture and changed indicator rows.
  if (captureRow && settingsPageNow() === 'keyboard' && settingsPageVisible()) refreshOutside();
  if (!redrawn) return;
  paintReset();
  applyFilter();
}

function refreshOutside(): void {
  const row = byId.get(CAPTURE_ROW);
  const api = window.lair.captureShortcut;
  if (!row || !api) return;
  void api.get().then(state => {
    outside = { accelerator: state.accelerator, enabled: state.enabled, record: state.record ? { accelerator: state.record.accelerator, enabled: state.record.enabled } : undefined };
    const before = takenKeys;
    takenKeys = new Set((state.taken ?? []).map(key => concreteKey(key, MAC_KEYS)));
    fillOutside(row);
    // Redraw only rows gaining or losing ownership indicators.
    for (const item of rows) {
      if (item.id === CAPTURE_ROW || item.id === LEADER_ROW) continue;
      if ([...item.concretes].some(key => before.has(key) !== takenKeys.has(key))) fillRow(item);
    }
    applyFilter();
  }, () => undefined);
}

function build(): void {
  if (built || !body) return;
  built = true;
  const listed = listedCommandIds();
  const { tools, ui: toolUi } = makeTools();
  const status = node('p', 'kb-status');
  status.setAttribute('role', 'status');
  const empty = node('p', 'kb-empty', t('keyboard.empty'));
  empty.hidden = true;
  ui = { ...toolUi, status, empty };
  const fragment = document.createDocumentFragment();
  fragment.append(tools, status);
  for (const group of COMMAND_GROUP_ORDER) {
    const list = listed.filter(id => COMMAND_INFO[id].group === group).map(id => makeRow(id));
    if (!list.length) continue;
    for (const row of list) fillRow(row);
    // Append the read-only follower hint at the bottom of Panes.
    if (group === 'pane') {
      const leader = makeRow(LEADER_ROW);
      fillLeader(leader);
      list.push(leader);
    }
    const section = makeSection(group, commandsText(`commands.group.${group}`), list);
    sections.push(section);
    fragment.append(section.el);
  }
  // Outside-app group requires a local desktop window with capture bridge. General capture settings own values and persistence.
  if (window.lair.captureShortcut) {
    const row = makeRow(CAPTURE_ROW);
    fillOutside(row);
    const section = makeSection('outside', t('keyboard.group.outside'), [row]);
    sections.push(section);
    fragment.append(section.el);
  }
  fragment.append(empty);
  body.replaceChildren(fragment);
  paintFind();
  paintReset();
  applyFilter();
  refreshOutside();
}

/** End recording and clear conflict prompts and reasons on leaving the page or closing settings. */
function leave(): void {
  stopCapture(false);
  const ids = [...notes.keys()];
  notes.clear();
  for (const id of ids) {
    const row = byId.get(id);
    if (row) fillRow(row);
  }
}

function onShown(): void {
  if (settingsPageNow() !== 'keyboard') { leave(); return; }
  const wasBuilt = built;
  // Rendered without subscription means settings reopened. Catch up on changes while closed.
  const catchUp = wasBuilt && !stopKeys;
  if (!wasBuilt) build();
  if (!stopKeys) stopKeys = onKeysChange(onKeys);
  // Avoid duplicate refreshOutside if onKeys already called it during catch-up.
  if (catchUp) onKeys();
  else if (wasBuilt) refreshOutside();
}

/** Wire handlers and registrations once at startup. Render the list on first display. */
export function wireKeybindingsView(): void {
  const root = document.getElementById(ROOT_ID);
  if (!root || body) return;
  body = root;
  root.addEventListener('click', onBodyClick);
  const unregister = registerContextMenu({ selector: '.sv-page[data-page="keyboard"] [data-kb-cmd]', longPress: true, build: rowMenu });
  const stopShown = onSettingsShown(onShown);
  const stopClose = onSettingsClose(() => {
    leave();
    stopKeys?.();
    stopKeys = null;
  });
  window.addEventListener('pagehide', () => {
    stopCapture(false);
    stopShown();
    stopClose();
    stopKeys?.();
    stopKeys = null;
    root.removeEventListener('click', onBodyClick);
    unregister();
  }, { once: true });
}
