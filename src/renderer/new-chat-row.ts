// Working folder and location text buttons and menus in empty new chat panes and the start view. Match .composer-model-trigger.
// Only build buttons and open or close menus here. Callers (panes.ts and worktree-ui.ts) choose items.
// Build menu items on button press only. No subscriptions or timers.
import { closeContextMenu, openContextMenu, type MenuItem } from './context-menu.js';
import { icon } from './icon-render.js';
import { node } from './util.js';
import { onInputOpenChange } from './view-only.js';

/** Button owning this module's open menu or null. */
let current: HTMLElement | null = null;

export interface StartTriggerOptions {
  /** Small label such as working folder. */
  name: string;
  /** Bold value such as folder name. */
  value: string;
  /** Button tooltip. */
  title: string;
  /** Menu heading defaults to name. */
  menuTitle?: string;
  disabled?: boolean;
  /** Comparison marker to distinguish menus with identical visible text but different contents. */
  stamp?: string;
  /** Build menu items on press. */
  items: () => MenuItem[];
}

/** One text button. Press to open and press again to close without reopening. */
export function startTrigger(options: StartTriggerOptions): HTMLButtonElement {
  const button = node('button', 'composer-model-trigger lair-start-trigger') as HTMLButtonElement;
  button.type = 'button';
  button.title = options.title;
  button.disabled = Boolean(options.disabled);
  if (options.stamp !== undefined) button.dataset.stamp = options.stamp;
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-label', `${options.name}: ${options.value}`);
  const summary = node('span', 'composer-model-summary');
  const item = node('span', 'composer-model-item');
  item.append(node('span', 'composer-model-engine', options.name), node('span', 'composer-model-name', options.value));
  summary.append(item);
  button.append(summary);
  button.insertAdjacentHTML('beforeend', icon('caret-down', 10, 'ic-inline'));
  button.addEventListener('click', event => {
    event.stopPropagation();
    if (button.disabled) return;
    toggle(button, options);
  });
  return button;
}

function toggle(anchor: HTMLElement, options: StartTriggerOptions) {
  if (current) {
    const same = current === anchor;
    closeStartMenu();
    if (same) return;
  }
  const opened = openContextMenu([options.items()], anchor, {
    title: options.menuTitle ?? options.name,
    onClose: () => {
      if (current === anchor) current = null;
      anchor.setAttribute('aria-expanded', 'false');
    },
  });
  if (!opened) return;
  current = anchor;
  anchor.setAttribute('aria-expanded', 'true');
}

/** Close this module's menu before removing or replacing the button row. With scope, close only if the opener is inside it. */
export function closeStartMenu(scope?: Element) {
  if (!current) return;
  if (scope && !scope.contains(current)) return;
  current = null;
  closeContextMenu();
}

// Permission changes invalidate disabled states. Close without reopening. Register for the app lifetime as in new-open-menu.ts.
onInputOpenChange(() => closeStartMenu());

/** Compare existing and new rows treating aria-expanded="true" as false only for comparison so opening the menu alone never rebuilds the row. */
export function sameStartRow(shown: Element, next: Element): boolean {
  if (shown.outerHTML === next.outerHTML) return true;
  const open = shown.querySelector('.lair-start-trigger[aria-expanded="true"]');
  if (!open) return false;
  open.setAttribute('aria-expanded', 'false');
  const same = shown.outerHTML === next.outerHTML;
  open.setAttribute('aria-expanded', 'true');
  return same;
}
