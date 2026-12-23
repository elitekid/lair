// Manual update popover for engine rows in settings.
// For installations the app does not update (source.update.by is guide), the chip opens it beside the row. Escape, outside clicks and Close dismiss it.
// Module state preserves the open engine and OS tab across redraws. Attach document listeners on open and remove on close.
import { ENGINE_LABELS, type EngineId, type EngineInfo } from '../shared/contracts.js';
import { ENGINE_COMMANDS } from '../shared/engine-command-data.js';
import { t as common } from '../shared/i18n/common.js';
import { t } from '../shared/i18n/engines.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { targetWindows } from './engine-install-view.js';
import { toast } from './modals.js';
import { messageOf, node } from './util.js';

type Tab = 'unix' | 'windows';

let openId: EngineId | null = null;
let tab: Tab = 'unix';
let repaint: (() => void) | null = null;
let listening = false;

/** Open popover state for the redraw key, empty when closed. */
export function engineUpdatePopoverKey(): string {
  return openId ? `${openId}:${tab}` : '';
}

export function engineUpdatePopoverOpen(id: EngineId): boolean {
  return openId === id;
}

function onPointerDown(event: PointerEvent): void {
  if (!openId) return;
  const target = event.target instanceof Element ? event.target : null;
  // Handle interior and chip clicks separately. The chip toggles the popover.
  if (target?.closest('.eng-pop, [data-eng-chip]')) return;
  closeEngineUpdatePopover();
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !openId) return;
  event.preventDefault();
  event.stopPropagation();
  closeEngineUpdatePopover(true);
}

function listen(on: boolean): void {
  if (on === listening) return;
  listening = on;
  if (on) {
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
  } else {
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
  }
}

/** Toggle the clicked engine. update redraws the card. */
export function toggleEngineUpdatePopover(id: EngineId, update: () => void): void {
  if (openId === id) { closeEngineUpdatePopover(true); return; }
  openId = id;
  tab = targetWindows() ? 'windows' : 'unix';
  repaint = update;
  listen(true);
  update();
}

/** Close and redraw the card. Restore chip focus if refocus is set. */
export function closeEngineUpdatePopover(refocus = false): void {
  const id = openId;
  if (!id) return;
  const update = repaint;
  dropEngineUpdatePopover();
  update?.();
  if (refocus) requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-eng-chip="${id}"]`)?.focus());
}

/** Clear state without redrawing when the anchor chip disappears during rendering. */
export function dropEngineUpdatePopover(): void {
  openId = null;
  repaint = null;
  listen(false);
}

function copyRow(label: string, command: string): HTMLElement {
  const row = node('div', 'eng-pop-cmd');
  row.append(node('span', 'eng-pop-cmd-label', label), node('code', '', command));
  const copy = node('button', 'btn btn-ghost lair-engine-recheck', common('common.copy'));
  copy.type = 'button';
  copy.addEventListener('click', () => {
    void window.lair.copyText(command).then(() => toast(t('engines.install.copy.done')), reason => toast(t('engines.install.copy.fail', { reason: messageOf(reason) })));
  });
  row.append(copy);
  return row;
}

/** Return the popover only for the open engine. Return null for non-guide installations so the caller closes it. */
export function engineUpdatePopover(id: EngineId, info: EngineInfo): HTMLElement | null {
  if (openId !== id) return null;
  const update = info.source?.update;
  if (!update || update.by !== 'guide') return null;
  const label = ENGINE_LABELS[id];
  const pop = node('div', 'eng-pop');
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', t('engines.pop.title', { label }));
  pop.append(node('p', 'eng-pop-title', t('engines.pop.title', { label })));
  const text = wireLocal(update.textI18n, update.text);
  if (text) pop.append(node('p', 'eng-pop-desc', text));

  const tabs = node('div', 'eng-pop-tabs');
  tabs.setAttribute('role', 'tablist');
  for (const [value, name] of [['unix', t('engines.pop.tab.unix')], ['windows', t('engines.pop.tab.windows')]] as const) {
    const button = node('button', `eng-pop-tab${tab === value ? ' is-active' : ''}`, name);
    button.type = 'button';
    button.dataset.engFocus = `pop-tab-${value}`;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(tab === value));
    button.addEventListener('click', () => {
      if (tab === value) return;
      tab = value;
      repaint?.();
    });
    tabs.append(button);
  }
  pop.append(tabs);

  // Prefer the shared update command and fall back to the backend command.
  const data = ENGINE_COMMANDS[id];
  const updateCommand = data.update ?? update.command;
  if (updateCommand) pop.append(copyRow(data.update ? t('engines.pop.update') : t('engines.pop.command'), updateCommand));
  const reinstall = data.install[tab];
  if (reinstall !== updateCommand) pop.append(copyRow(t('engines.pop.reinstall'), reinstall));

  const path = info.binaryPath?.path ?? info.source?.path;
  if (path) pop.append(node('p', 'eng-pop-path', t('engines.pop.path', { path })));
  const close = node('button', 'btn btn-ghost lair-engine-recheck eng-pop-close', common('common.close'));
  close.type = 'button';
  close.dataset.engFocus = 'pop-close';
  close.addEventListener('click', () => closeEngineUpdatePopover(true));
  pop.append(close);
  return pop;
}
