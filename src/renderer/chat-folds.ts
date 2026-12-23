import { t as chatText } from '../shared/i18n/chat.js';
import { node } from './util.js';

const anchors = new WeakMap<HTMLElement, HTMLElement>();
const ends = new WeakMap<HTMLElement, HTMLButtonElement>();
const controls = new WeakMap<HTMLElement, HTMLElement>();

function paintEnd(control: HTMLElement, body: HTMLElement, open: boolean): void {
  let end = ends.get(control);
  if (!open) { if (end) end.hidden = true; return; }
  if (!end) {
    end = node('button', 'lair-handoff-open chat-fold-end', chatText('chat.fold.collapse'));
    end.type = 'button';
    ends.set(control, end);
    controls.set(end, control);
  }
  end.hidden = false;
  if (body.lastElementChild !== end) body.append(end);
}

/** Keep existing custom expansion state and append the shared button when content exists. */
export function syncChatFold(control: HTMLElement, open: boolean, body?: HTMLElement, anchor = control): void {
  const expanded = String(open);
  if (control.getAttribute('aria-expanded') !== expanded) control.setAttribute('aria-expanded', expanded);
  anchors.set(control, anchor);
  if (body) paintEnd(control, body, open);
}

function foldViewport(anchor: HTMLElement, scroller: HTMLElement): { top: number; bottom: number } {
  const bounds = scroller.getBoundingClientRect();
  let { top, bottom } = bounds;
  for (let parent = anchor.parentElement; parent && parent !== scroller; parent = parent.parentElement) {
    if (!/^(auto|scroll)$/.test(getComputedStyle(parent).overflowY) || parent.scrollHeight <= parent.clientHeight) continue;
    const inner = parent.getBoundingClientRect();
    top = Math.max(top, inner.top);
    bottom = Math.min(bottom, inner.bottom);
  }
  return { top, bottom };
}

/** Handle native details and existing expand buttons consistently in the pane's conversation list. */
export function wireChatFolds(messages: HTMLElement, scroller: HTMLElement, stopFollowing: () => void): () => void {
  const listener = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (event.type === 'toggle') {
      if (!(target instanceof HTMLDetailsElement) || !target.open) return;
      // Move the button to the end after the original toggle handler appends content such as source text.
      requestAnimationFrame(() => {
        if (!target.open || !messages.isConnected || !messages.contains(target)) return;
        const summary = target.querySelector<HTMLElement>(':scope > summary');
        if (summary) paintEnd(summary, target, true);
      });
      return;
    }

    const end = target.closest<HTMLElement>('.chat-fold-end');
    if (end && event.type === 'click') {
      const control = controls.get(end);
      if (!control || !messages.contains(control)) return;
      event.stopPropagation();
      control.focus({ preventScroll: true });
      control.click();
      return;
    }

    const interactive = target.closest('button, a, input, select, textarea, [role="button"]');
    for (let control = target instanceof HTMLElement ? target : target.parentElement; control && control !== messages; control = control?.parentElement ?? null) {
      const details = control.tagName === 'SUMMARY' && control.parentElement instanceof HTMLDetailsElement ? control.parentElement : null;
      const registered = anchors.get(control);
      const anchor = details?.parentElement?.classList.contains('request-source') ? details.parentElement : details ? control : registered;
      if (!anchor) continue;
      if (interactive && interactive !== control && control.contains(interactive)) return;
      if (event instanceof KeyboardEvent) {
        if (target === control && control.getAttribute('role') === 'button' && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          control.click();
        }
        return;
      }

      const head = control;
      const isOpen = () => details ? details.open : head.getAttribute('aria-expanded') === 'true';
      if (!isOpen()) return;
      const before = anchor.getBoundingClientRect();
      const visible = foldViewport(anchor, scroller);
      const wasVisible = before.top >= visible.top && before.top < visible.bottom;
      requestAnimationFrame(() => {
        if (!messages.isConnected || !messages.contains(anchor) || isOpen()) return;
        const after = anchor.getBoundingClientRect().top;
        if (wasVisible && visible.top === scroller.getBoundingClientRect().top) {
          const shift = after - before.top;
          if (shift) {
            stopFollowing();
            scroller.scrollTop += shift;
          }
        }
        const bounds = foldViewport(anchor, scroller);
        const top = anchor.getBoundingClientRect().top;
        if (top < bounds.top || top >= bounds.bottom) {
          stopFollowing();
          anchor.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        }
      });
      return;
    }
  };
  const events = ['click', 'keydown', 'toggle'];
  for (const event of events) messages.addEventListener(event, listener, true);
  return () => { for (const event of events) messages.removeEventListener(event, listener, true); };
}
