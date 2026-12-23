// Render the Lair confirmation dialog title, body and buttons from the initial settings.
// Report size after first paint and only on content size changes thereafter. Send exactly one response.
import type { UiLanguage } from '../shared/i18n/core';

interface StartMessage { message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number; type: string; lang: UiLanguage; theme?: string; uiStyle?: string }
interface DialogBridge {
  onStart(listener: (message: StartMessage) => void): void;
  size(width: number, height: number): void;
  answer(index: number): void;
}

const bridge = (window as unknown as { lairDialog: DialogBridge }).lairDialog;
const WIDTH = 440;

const modal = document.getElementById('modal') as HTMLElement;
const head = modal.querySelector('.modal-head') as HTMLElement;
const title = document.getElementById('title') as HTMLElement;
const detail = document.getElementById('detail') as HTMLElement;
const detailText = document.getElementById('detail-text') as HTMLElement;
const buttonRow = document.getElementById('buttons') as HTMLElement;

const SVG = 'http://www.w3.org/2000/svg';

/** Phosphor warning icon. The .mark.warning and .mark.error classes set its color. */
function warningMark(type: string): SVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 256 256');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `mark ${type}`);
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M236.8 188.1 149.4 36.9a24 24 0 0 0-42.8 0L19.2 188.1a23.5 23.5 0 0 0 0 24 23.9 23.9 0 0 0 21.4 11.9h174.8a23.9 23.9 0 0 0 21.4-11.9 23.5 23.5 0 0 0 0-24ZM120 104a8 8 0 0 1 16 0v40a8 8 0 0 1-16 0Zm8 88a12 12 0 1 1 12-12 12 12 0 0 1-12 12Z');
  svg.append(path);
  return svg;
}

let answered = false;
const answer = (index: number): void => {
  if (answered) return;
  answered = true;
  bridge.answer(index);
};

/** Return the full content height even when scrolling constrains the body. */
const naturalHeight = (): number => Math.ceil(modal.offsetHeight - detail.clientHeight + detail.scrollHeight);

let lastHeight = 0;
const reportSize = (): void => {
  const height = naturalHeight();
  if (!(height > 0) || height === lastHeight) return;
  lastHeight = height;
  bridge.size(WIDTH, height);
};

function render(start: StartMessage): void {
  document.documentElement.lang = start.lang;
  // Match the app theme and style attributes. Fall back to the OS appearance if the app window is not ready.
  const root = document.documentElement;
  root.dataset.theme = start.theme === 'light' || start.theme === 'dark' ? start.theme : (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  root.dataset.uiStyle = start.uiStyle === 'line' ? 'line' : 'main';
  const buttons = start.buttons;
  if (start.type === 'warning' || start.type === 'error') title.append(warningMark(start.type));
  title.append(document.createTextNode(start.message));
  detailText.textContent = start.detail;
  if (!start.detail) { detail.hidden = true; head.style.marginBottom = '0'; }

  const nodes = buttons.map((label, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    // Fill only the default button, as in the app. Outline all others even when cancel is the default.
    button.className = `btn ${index === start.defaultId ? 'btn-primary' : 'btn-ghost'}`;
    button.textContent = label;
    button.addEventListener('click', () => answer(index));
    return button;
  });
  buttonRow.append(...nodes);

  // Tab cycles focus. Esc selects cancelId. Let the browser handle Enter and Space on focused buttons, otherwise use the default.
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); answer(start.cancelId); return; }
    if (event.key === 'Tab' && nodes.length > 0) {
      const at = nodes.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.shiftKey ? (at <= 0 ? nodes.length - 1 : at - 1) : (at < 0 || at === nodes.length - 1 ? 0 : at + 1);
      event.preventDefault();
      nodes[next]!.focus();
      return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && !event.isComposing && nodes.indexOf(document.activeElement as HTMLButtonElement) < 0) {
      event.preventDefault();
      answer(start.defaultId);
    }
  });

  nodes[start.defaultId]?.focus();
  // Report after first paint and on actual size changes such as font scaling. reportSize skips duplicate heights.
  requestAnimationFrame(() => {
    reportSize();
    const observer = new ResizeObserver(reportSize);
    for (const element of [modal, title, detailText, buttonRow]) observer.observe(element);
  });
}

bridge.onStart(message => {
  // Clamp again here even though the main process already did so.
  const count = Array.isArray(message.buttons) ? message.buttons.length : 0;
  if (count === 0) return;
  render(message);
});
