// Two button types shared by the browser panel and its submodules to keep the panel within its line limit.
import { icon } from './icon-render.js';
import { node } from './util.js';

export function button(label: string, className = 'lair-handoff-open'): HTMLButtonElement {
  const element = node('button', className, label);
  element.type = 'button';
  return element;
}

/** Pass optional size through CSS --ic because the 21px .icon-btn svg rule overrides SVG attributes. Otherwise preserve existing sizing. */
export function iconButton(name: string, title: string, className = '', size?: number): HTMLButtonElement {
  const element = node('button', `icon-btn browser-btn ${className}`.trim());
  element.type = 'button';
  element.title = title;
  element.setAttribute('aria-label', title);
  element.innerHTML = icon(name, size ?? 14);
  if (size) element.style.setProperty('--ic', `${size}px`);
  return element;
}

/** Address bar tool button with a 14px icon and separate short label that updates with the icon for open and closed states. */
function toolButton(name: string, label: string, className: string): HTMLButtonElement {
  const element = button('', `browser-text-btn browser-tool-btn ${className}`);
  // Also provide aria-label because the app.css .browser-toolbar container rule hides text in narrow address bars.
  element.setAttribute('aria-label', label);
  element.innerHTML = icon(name, 14);
  element.append(node('span', 'browser-tool-label', label));
  return element;
}

/** Group select, capture (with dropdown) and console buttons in the address bar. The caller attaches handlers. */
export function pageToolGroup(text: { pick: string; capture: string; captureMode: string; console: string }) {
  const el = node('div', 'browser-tool-group');
  el.setAttribute('role', 'group');
  const pickButton = toolButton('map-pin', text.pick, 'browser-pick-btn');
  pickButton.setAttribute('aria-pressed', 'false');
  const captureButton = toolButton('crop', text.capture, 'browser-capture-btn');
  const captureMore = iconButton('caret-down', text.captureMode, 'browser-capture-more', 12);
  captureMore.setAttribute('aria-haspopup', 'menu');
  const consoleButton = toolButton('terminal-window', text.console, 'browser-console-btn');
  el.append(pickButton, captureButton, captureMore, consoleButton);
  return { el, pickButton, captureButton, captureMore, consoleButton };
}

/** Place the tab strip and connection message side by side as siblings so rebuilding strip children preserves the message. */
export function tabLineRow(strip: HTMLElement, note: HTMLElement): HTMLElement {
  const row = node('div', 'browser-tab-row');
  row.append(strip, note);
  return row;
}
