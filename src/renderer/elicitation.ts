// MCP tool question cards reuse the approval card header, state and buttons.
// Quote tool-supplied names, descriptions, field labels and URLs to distinguish them from app messages.
import type { Approval, ElicitationField, ElicitationValue } from '../shared/contracts.js';
import { checkElicitationContent, elicitationOpenUrl } from '../logic/elicitation.js';
import { wireKo, wireLocal, type WireText } from '../shared/i18n/wire.js';
import { icon } from './icon-render.js';
import { node } from './util.js';
import { answeredElsewhere } from './remote-settings.js';
import { inputBlockReason, inputOpen, onInputOpenChangeFor } from './view-only.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as commonText } from '../shared/i18n/common.js';

type Raw = Record<string, ElicitationValue | string>;
interface Draft { raw: Raw; errors: Record<string, WireText> }

/** Keep unsent input by card ID across redraws. */
const drafts = new Map<string, Draft>();

/** Lock fields and buttons for read-only or unverified access. Retain draft values while locked. */
type Lockable = HTMLInputElement | HTMLSelectElement | HTMLButtonElement;

/** State key. Resolve localized text at use time. */
const STATUS_KEYS = ['pending', 'accepted', 'declined', 'cancelled', 'expired'] as const;
const statusLabel = (status: typeof STATUS_KEYS[number]) => chatText(`chat.elicit.status.${status}`);

export interface ElicitationCardOptions {
  /** Processing a submitted answer */
  busy: boolean;
  /** No replies once execution has ended or is stopping. */
  disabled: boolean;
  error?: string;
  respond(action: 'accept' | 'decline' | 'cancel', content?: Record<string, ElicitationValue>): void;
  /** Open the URL in the browser on the device used to click. Leave the response unconfirmed. */
  openUrl(url: string): void;
}

function statusOf(approval: Approval): typeof STATUS_KEYS[number] {
  if (approval.status === 'pending' || approval.status === 'expired' || approval.status === 'accepted') return approval.status;
  return approval.action === 'cancel' ? 'cancelled' : 'declined';
}

function initial(fields: ElicitationField[]): Raw {
  const raw: Raw = Object.create(null);
  for (const field of fields) {
    if (field.type === 'boolean') raw[field.name] = typeof field.default === 'boolean' ? field.default : false;
    else if (field.type === 'multiselect') raw[field.name] = Array.isArray(field.default) ? [...field.default] : [];
    else if (field.default !== undefined) raw[field.name] = String(field.default);
    else raw[field.name] = '';
  }
  return raw;
}

/** Convert input to the field type for validation. Treat blank fields as absent. */
function typed(fields: ElicitationField[], raw: Raw): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const field of fields) {
    const value = raw[field.name];
    if ((field.type === 'number' || field.type === 'integer') && typeof value === 'string') out[field.name] = value.trim() === '' ? undefined : Number(value);
    else out[field.name] = value;
  }
  return out;
}

/** One input. Insert tool-supplied labels and descriptions literally. */
function fieldRow(field: ElicitationField, draft: Draft, locked: boolean, controls: Lockable[]): HTMLElement {
  const row = node('div', 'lair-elicitation-field');
  const id = `elicitation-${Math.random().toString(36).slice(2, 10)}`;
  const label = node('label', 'lair-elicitation-label', field.label);
  label.htmlFor = id;
  if (field.required) label.append(node('span', 'lair-elicitation-required', ' *'), node('span', 'sr-only', chatText('chat.elicit.required')));
  row.append(label);
  if (field.description) row.append(node('p', 'lair-elicitation-desc', field.description));
  const reset = () => { draft.errors = {}; row.querySelector('.lair-inline-error')?.remove(); };
  if (field.type === 'boolean') {
    const box = node('input');
    box.type = 'checkbox';
    box.id = id;
    box.checked = draft.raw[field.name] === true;
    box.disabled = locked;
    controls.push(box);
    box.addEventListener('change', () => { if (!inputOpen()) { box.checked = draft.raw[field.name] === true; return; } draft.raw[field.name] = box.checked; reset(); });
    label.prepend(box, document.createTextNode(' '));
  } else if (field.type === 'select') {
    const select = node('select', 'lair-elicitation-input');
    select.id = id;
    select.disabled = locked;
    controls.push(select);
    select.append(new Option(field.required ? chatText('chat.elicit.choose') : chatText('chat.elicit.none'), ''));
    for (const option of field.options ?? []) select.append(new Option(option.label, option.value));
    select.value = String(draft.raw[field.name] ?? '');
    select.addEventListener('change', () => { if (!inputOpen()) { select.value = String(draft.raw[field.name] ?? ''); return; } draft.raw[field.name] = select.value; reset(); });
    row.append(select);
  } else if (field.type === 'multiselect') {
    const group = node('div', 'lair-elicitation-options');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-labelledby', id);
    label.removeAttribute('for');
    label.id = id;
    for (const option of field.options ?? []) {
      const item = node('label', 'lair-question-option');
      const box = node('input');
      box.type = 'checkbox';
      box.disabled = locked;
      controls.push(box);
      box.checked = Array.isArray(draft.raw[field.name]) && (draft.raw[field.name] as string[]).includes(option.value);
      box.addEventListener('change', () => {
        if (!inputOpen()) { box.checked = !box.checked; return; }
        const now = (Array.isArray(draft.raw[field.name]) ? draft.raw[field.name] : []) as string[];
        draft.raw[field.name] = box.checked ? [...now, option.value] : now.filter(value => value !== option.value);
        reset();
      });
      item.append(box, node('span', 'lair-question-label', option.label));
      group.append(item);
    }
    row.append(group);
  } else {
    const input = node('input', 'lair-elicitation-input');
    input.id = id;
    input.type = field.type === 'string' ? 'text' : 'number';
    if (field.type === 'integer') input.step = '1'; else if (field.type === 'number') input.step = 'any';
    if (field.minimum !== undefined) input.min = String(field.minimum);
    if (field.maximum !== undefined) input.max = String(field.maximum);
    // Validate code point limits on submission because input maxLength counts UTF-16 units.
    input.disabled = locked;
    controls.push(input);
    input.value = String(draft.raw[field.name] ?? '');
    input.addEventListener('input', () => { if (!inputOpen()) { input.value = String(draft.raw[field.name] ?? ''); return; } draft.raw[field.name] = input.value; reset(); });
    row.append(input);
  }
  const reason = draft.errors[field.name];
  if (reason) { const notice = node('p', 'lair-inline-error', wireLocal(reason, wireKo(reason))); notice.setAttribute('role', 'alert'); row.append(notice); }
  return row;
}

export function elicitationCard(approval: Approval, options: ElicitationCardOptions): HTMLElement {
  const request = approval.elicitation!;
  const card = node('section', `lair-approval lair-elicitation is-${approval.status}`);
  // Jump directly here from pending items.
  card.dataset.approvalId = approval.id;
  card.setAttribute('aria-label', chatText('chat.elicit.aria'));
  const status = statusOf(approval);
  const elsewhere = approval.status === 'accepted' || approval.status === 'declined' ? answeredElsewhere(approval) : null;
  const head = node('div', 'lair-approval-head');
  head.insertAdjacentHTML('beforeend', `<span class="lair-approval-icon" aria-hidden="true">${icon('wrench', 14)}</span>`);
  const state = node('span', 'lair-approval-status', options.busy ? chatText('chat.question.sending') : elsewhere ? chatText('chat.approval.answeredElsewhere', { status: statusLabel(status), device: elsewhere }) : statusLabel(status));
  state.setAttribute('role', 'status');
  head.append(node('span', 'lair-approval-title', chatText('chat.elicit.title', { server: request.serverName })), state);
  card.append(head);
  const quote = node('blockquote', 'lair-elicitation-quote');
  quote.append(node('span', 'lair-elicitation-source', chatText('chat.elicit.source', { server: request.serverName })),
    node('p', 'lair-elicitation-message', request.message || chatText('chat.elicit.noMessage')));
  card.append(quote);
  const pending = approval.status === 'pending';
  const gate = () => !inputOpen();
  const locked = options.busy || options.disabled || !pending || gate();
  const controls: Lockable[] = [];
  const actions = node('div', 'lair-approval-actions');
  const button = (text: string, className: string, action: 'accept' | 'decline' | 'cancel', run?: () => void) => {
    const item = node('button', className, text);
    item.type = 'button';
    item.disabled = locked;
    controls.push(item);
    item.addEventListener('click', () => { if (!item.disabled && inputOpen()) (run ?? (() => options.respond(action)))(); });
    return item;
  };

  if (request.mode === 'form') {
    const fields = request.fields ?? [];
    const draft = pending ? drafts.get(approval.id) ?? { raw: initial(fields), errors: {} } : { raw: initial(fields), errors: {} };
    if (pending) drafts.set(approval.id, draft); else drafts.delete(approval.id);
    if (pending) {
      const form = node('div', 'lair-elicitation-form');
      for (const field of fields) form.append(fieldRow(field, draft, locked, controls));
      card.append(form);
    } else if (approval.status === 'accepted' && approval.content) {
      const done = node('dl', 'lair-question-done');
      for (const field of fields) {
        const value = approval.content[field.name];
        if (value === undefined) continue;
        const shown = Array.isArray(value) ? value.map(item => field.options?.find(option => option.value === item)?.label ?? item).join(', ')
          : typeof value === 'string' && field.options ? field.options.find(option => option.value === value)?.label ?? value : String(value);
        done.append(node('dt', '', field.label), node('dd', '', shown));
      }
      card.append(done);
    }
    const submit = () => {
      if (!inputOpen()) return;
      const checked = checkElicitationContent(fields, typed(fields, draft.raw));
      if (!checked.ok) { draft.errors = checked.errors; render(); return; }
      options.respond('accept', checked.content);
    };
    // Redraw to show validation reasons beside fields. drafts retains input across redraws.
    const render = () => { card.replaceWith(elicitationCard(approval, options)); };
    actions.append(button(commonText('common.send'), 'btn btn-primary', 'accept', submit));
  } else if (request.mode === 'url') {
    const target = elicitationOpenUrl(request.url);
    const box = node('div', 'lair-elicitation-url');
    let host = '';
    try { host = new URL(request.url ?? '').hostname; } catch { /* Shape already checked above. */ }
    box.append(node('span', 'lair-elicitation-host', host || chatText('chat.elicit.noHost')), node('code', 'lair-elicitation-address', request.url ?? ''));
    card.append(box);
    if (pending) {
      if (target) {
        const open = node('button', 'btn btn-ghost', chatText('chat.elicit.openBrowser'));
        open.type = 'button';
        open.disabled = options.busy || gate();
        controls.push(open);
        open.addEventListener('click', () => { if (inputOpen()) options.openUrl(target.href); });
        card.append(node('p', 'lair-approval-note', chatText('chat.elicit.openNote')), open);
      } else card.append(node('p', 'lair-approval-note', chatText('chat.elicit.openUnsupported')));
      actions.append(button(commonText('common.done'), 'btn btn-primary', 'accept'));
    }
  } else {
    card.append(node('p', 'lair-approval-note', chatText('chat.elicit.unsupported')));
  }
  if (pending) actions.append(button(chatText('chat.approval.deny'), 'btn btn-ghost', 'decline'), button(commonText('common.cancel'), 'btn btn-ghost', 'cancel'));
  if (options.error) { const notice = node('p', 'lair-inline-error', options.error); notice.setAttribute('role', 'alert'); card.append(notice); }
  if (pending) {
    if (gate()) card.append(node('p', 'lair-approval-note lair-elicitation-gate', inputBlockReason()));
    card.append(actions);
    // Update only locks on permission changes to preserve input. Discard subscriptions with the card without observing the entire document body.
    onInputOpenChangeFor(card, () => {
      const closed = gate();
      for (const control of controls) control.disabled = closed || options.busy || options.disabled;
      card.querySelector('.lair-elicitation-gate')?.remove();
      if (closed) { const note = node('p', 'lair-approval-note lair-elicitation-gate', inputBlockReason()); actions.before(note); }
    });
  }
  else if (approval.status === 'expired') card.append(node('p', 'lair-approval-note', chatText('chat.elicit.expiredNote')));
  return card;
}
