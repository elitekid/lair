// Offer choices and free text for each engine question. Submit when all questions are answered.
// Reuse the approval card header, status and buttons.
import type { Approval } from '../shared/contracts.js';
import { registerDictationField } from './dictation-field.js';
import { icon } from './icon-render.js';
import { node } from './util.js';
import { answerDetail } from './answer-detail.js';
import { app } from './state.js';
import { openReplyPath, renderMarkdownCached } from './markdown.js';
import { appendWithReplyPaths, replyPathLink } from './reply-paths.js';
import { answeredElsewhere } from './remote-settings.js';
import { t as chatText } from '../shared/i18n/chat.js';
// question-picks.ts owns selections and answer construction shared with the question bar and mockup by approval ID.
import { answersOf, dropPicks, notifyPicks, picksOf, RECOMMENDED_TAIL, watchCard } from './question-picks.js';

/** Generate a fresh question text ID per render to keep aria-describedby unique across panes showing the same card. */
let bodySeq = 0;

/** Remember expanded completed cards by approval ID across renders. */
const openDone = new Set<string>();
/** Explicitly collapsed completed cards override the detailed view's default expansion. */
const closedDone = new Set<string>();
const DONE_MEMORY = 50;

/** Evict oldest entries first above the limit. */
function rememberDone(set: Set<string>, id: string): void {
  set.delete(id);
  set.add(id);
  if (set.size > DONE_MEMORY) set.delete(set.values().next().value as string);
}

const doneOpen = (id: string): boolean => openDone.has(id) || (answerDetail() === 'full' && !closedDone.has(id));

/** Update only the DOM for one completed card using remembered expansion and detail level. */
function paintDone(card: HTMLElement): void {
  const toggle = card.querySelector<HTMLButtonElement>(':scope > .lair-approval-head > .lair-question-toggle');
  const id = card.dataset.approvalId ?? '';
  if (!toggle) return;
  const open = doneOpen(id);
  toggle.setAttribute('aria-expanded', String(open));
  toggle.textContent = chatText(open ? 'chat.question.hide' : 'chat.question.show');
  card.querySelectorAll<HTMLElement>(':scope > .lair-question-done, :scope > .lair-approval-note').forEach(part => { part.hidden = !open; });
  const brief = card.querySelector<HTMLElement>(':scope > .lair-approval-head > .lair-question-brief');
  if (brief) brief.hidden = open;
  card.classList.toggle('is-collapsed', !open);
}

/** On surrounding detail level changes, adjust only visible completed cards' expansion. */
export function repaintQuestionFolds(): void {
  document.querySelectorAll<HTMLElement>('.lair-question.is-done-fold').forEach(paintDone);
}

/** Status names resolved from translations at use time. */
const statusLabel = (status: Approval['status']) => chatText(`chat.question.status.${status}`);

export interface QuestionCardOptions {
  /** Owning chat and request for opening inline file links relative to that request. */
  sessionId: string;
  turnId: string;
  /** Each pane displays a distinct instance of the same question. */
  paneId: string;
  /** Engine name for the owning request, empty if unknown. */
  engine?: string;
  /** Processing submitted answers */
  busy: boolean;
  /** Answers unavailable because execution ended or is stopping. */
  disabled: boolean;
  error?: string;
  respond(decision: 'accept' | 'decline', answers?: Record<string, string>): void;
}

export function questionCard(approval: Approval, options: QuestionCardOptions): HTMLElement {
  const questions = approval.questions ?? [];
  // Insert absolute paths as link nodes without innerHTML. Prevent clicks inside option labels from changing selections.
  const pathLink = (path: string, label: string, rawLabel?: boolean): Node => {
    const link = replyPathLink(path, label, rawLabel);
    link.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      openReplyPath(path, link, options.sessionId, options.turnId);
    });
    return link;
  };
  const withPaths = <T extends HTMLElement>(element: T, text: string): T => { appendWithReplyPaths(element, text, pathLink); return element; };
  // Render cached Markdown. The document click handler in markdown.ts opens path links using this element's request ID.
  const questionBody = <T extends HTMLElement>(element: T, text: string): T => {
    element.classList.add('lair-question-body');
    element.dataset.replySession = options.sessionId;
    element.dataset.replyTurn = options.turnId;
    element.innerHTML = renderMarkdownCached(text);
    return element;
  };
  const card = node('section', `lair-approval lair-question is-${approval.status}`);
  // Navigate directly here from pending actions.
  card.dataset.approvalId = approval.id;
  // Identify the owning request for paths even outside message bubbles (app.css a.md-path placement).
  card.dataset.replySession = options.sessionId;
  card.dataset.replyTurn = options.turnId;
  card.setAttribute('aria-label', chatText('chat.question.aria'));
  // Show the asking engine above the header. Avoid repeating short headings already in question chips.
  card.append(node('p', 'lair-question-kicker', chatText('chat.question.kicker', { engine: options.engine ?? '', header: '' })));
  const head = node('div', 'lair-approval-head');
  head.insertAdjacentHTML('beforeend', `<span class="lair-approval-icon" aria-hidden="true">${icon('chat-circle', 14)}</span>`);
  const elsewhere = approval.status === 'accepted' || approval.status === 'declined' ? answeredElsewhere(approval) : null;
  const state = node('span', 'lair-approval-status', options.busy ? chatText('chat.question.sending') : elsewhere ? chatText('chat.approval.answeredElsewhere', { status: statusLabel(approval.status), device: elsewhere }) : statusLabel(approval.status));
  state.setAttribute('role', 'status');
  head.append(node('span', 'lair-approval-title', approval.status === 'pending' ? chatText('chat.question.titlePending') : chatText('chat.question.title')), state);
  card.append(head);
  if (approval.status !== 'pending') {
    // Retain completed questions with submitted answers. Mark unanswered or expired questions accordingly.
    dropPicks(approval.id);
    const done = node('dl', 'lair-question-done');
    // Question prefix and answer fragment for the collapsed header.
    const briefParts: string[] = [];
    const fullParts: string[] = [];
    for (const question of questions) {
      // Submit original labels but strip recommendation suffixes in history as on cards.
      const sent = approval.answers?.[question.question];
      const answer = sent !== undefined ? sent.split(', ').map(part => part.replace(RECOMMENDED_TAIL, '') || part).join(', ')
        : approval.status === 'declined' ? chatText('chat.question.skipped') : chatText('chat.question.endedBefore');
      done.append(questionBody(node('dt'), question.question), node('dd', approval.answers ? '' : 'is-missing', answer));
      // Keep prefixes short to expose answers. Cut at the last space, trim trailing punctuation and show full text via title.
      const cut = question.question.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '');
      const space = cut.lastIndexOf(' ');
      const asked = question.question.length > 40 ? `${(space >= 20 ? cut.slice(0, space) : cut).replace(/[\s,.:;·?!]+$/u, '')}…` : question.question;
      briefParts.push(sent !== undefined ? `${asked}: ${answer}` : asked);
      fullParts.push(sent !== undefined ? `${question.question}: ${answer}` : question.question);
    }
    const note = approval.status === 'expired' ? node('p', 'lair-approval-note', chatText('chat.question.expiredNote')) : null;
    // Default completed questions to a single prefix and answer line. Expand to show questions and submitted answers and retain expansion across renders.
    const brief = node('span', 'lair-question-brief', briefParts.join(' · '));
    brief.title = fullParts.join('\n');
    const toggle = node('button', 'lair-question-toggle', '');
    toggle.type = 'button';
    toggle.addEventListener('click', () => {
      // Toggle the currently displayed state.
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      // Remember explicit collapse at every detail level.
      if (open) { rememberDone(openDone, approval.id); closedDone.delete(approval.id); } else { openDone.delete(approval.id); rememberDone(closedDone, approval.id); }
      // On expansion stop following the pane bottom and preserve the clicked button's screen position.
      const scroller = card.closest<HTMLElement>('.chat-container');
      const paneId = card.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId;
      const pane = paneId ? app.panes.find(item => item.id === paneId) : undefined;
      const before = open && scroller ? toggle.getBoundingClientRect().top : 0;
      if (open && pane) pane.follow = false;
      paintDone(card);
      if (open && scroller) {
        const shift = toggle.getBoundingClientRect().top - before;
        if (shift) scroller.scrollTop += shift;
      }
    });
    state.before(brief);
    head.append(toggle);
    card.classList.add('is-done-fold');
    card.append(done);
    if (note) card.append(note);
    paintDone(card);
    return card;
  }
  const chosen = picksOf(approval);
  const locked = options.busy || options.disabled;
  const send = node('button', 'btn btn-primary', chatText('chat.question.send'));
  send.type = 'button';
  // Collect one selection updater per question to reflect shared question bar and mockup changes.
  const repaints: Array<() => void> = [];
  const sync = () => { send.disabled = locked || !answersOf(approval); };
  const submit = () => {
    sync();
    if (send.disabled) return;
    const answers = answersOf(approval);
    if (answers) options.respond('accept', answers);
  };
  questions.forEach((question, index) => {
    const pick = chosen[index];
    // On card selection clear mockup highlighting and notify the bar. The card already matches.
    const touched = () => { pick.mockup = false; notifyPicks(approval.id); sync(); };
    const mockupMark = node('p', 'lair-question-mockup', chatText('chat.question.fromMockup'));
    mockupMark.hidden = !pick.mockup;
    const boxes: Array<{ label: string; box: HTMLInputElement }> = [];
    const set = node('fieldset', 'lair-question-item');
    set.disabled = locked;
    // Keep only the heading in legend. Render Markdown in a sibling div referenced by the fieldset's aria-describedby.
    if (question.header) {
      const legend = node('legend', 'lair-question-text');
      legend.append(withPaths(node('span', 'lair-question-header'), question.header));
      set.append(legend);
    } else set.setAttribute('aria-label', question.question.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''));
    const body = questionBody(node('div'), question.question);
    body.id = `question-body-${++bodySeq}`;
    set.setAttribute('aria-describedby', body.id);
    set.append(body);
    if (question.multiSelect) set.append(node('p', 'lair-question-hint', chatText('chat.question.multiHint')));
    set.append(mockupMark);
    const name = `question-${options.paneId}-${approval.id}-${index}`;
    const type = question.multiSelect ? 'checkbox' : 'radio';
    for (const option of question.options) {
      const row = node('label', 'lair-question-option');
      const box = node('input');
      box.type = type;
      box.name = name;
      box.checked = pick.picked.includes(option.label) && (question.multiSelect || !pick.otherOn);
      box.addEventListener('change', () => {
        if (question.multiSelect) pick.picked = box.checked ? [...pick.picked, option.label] : pick.picked.filter(label => label !== option.label);
        else { pick.picked = [option.label]; pick.otherOn = false; }
        touched();
      });
      boxes.push({ label: option.label, box });
      const texts = node('span', 'lair-question-option-text');
      const shown = option.label.replace(RECOMMENDED_TAIL, '');
      const recommended = shown !== option.label && shown !== '';
      const labelLine = node('span', 'lair-question-label', recommended ? shown : option.label);
      if (recommended) labelLine.append(node('span', 'lair-question-badge', chatText('chat.question.recommended')));
      texts.append(labelLine);
      if (option.description) texts.append(withPaths(node('span', 'lair-question-desc'), option.description));
      row.append(box, texts);
      set.append(row);
    }
    // Enter unlisted answers manually via the protocol's Other option.
    const otherRow = node('label', 'lair-question-option is-other');
    const otherBox = node('input');
    otherBox.type = type;
    otherBox.name = name;
    otherBox.checked = pick.otherOn;
    const field = node('input', 'lair-question-other');
    field.type = 'text';
    field.placeholder = chatText('chat.question.other');
    field.maxLength = 4000;
    field.value = pick.other;
    field.setAttribute('aria-label', chatText('chat.question.otherAria', { label: question.header || question.question }));
    const useOther = (on: boolean) => {
      pick.otherOn = on;
      if (on && !question.multiSelect) pick.picked = [];
      otherBox.checked = on;
      touched();
    };
    otherBox.addEventListener('change', () => { useOther(otherBox.checked); if (otherBox.checked) field.focus(); });
    field.addEventListener('input', () => { pick.other = field.value; useOther(field.value.trim() !== '' || otherBox.checked); });
    field.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing && !((event.metaKey || event.ctrlKey) && event.shiftKey)) { event.preventDefault(); submit(); } });
    // Dictation uses the same input handler and answer path. Attach the shared floating microphone.
    registerDictationField(field, { key: `question:${options.paneId}:${approval.id}:${index}` });
    otherRow.append(otherBox, field);
    set.append(otherRow);
    card.append(set);
    repaints.push(() => {
      for (const item of boxes) item.box.checked = pick.picked.includes(item.label) && (question.multiSelect || !pick.otherOn);
      otherBox.checked = pick.otherOn;
      if (field.value !== pick.other) field.value = pick.other;
      mockupMark.hidden = !pick.mockup;
    });
  });
  // Mirror question bar and mockup selections here. Registration expires with the card.
  watchCard(card, () => { for (const repaint of repaints) repaint(); sync(); });
  if (options.error) { const notice = node('p', 'lair-inline-error', options.error); notice.setAttribute('role', 'alert'); card.append(notice); }
  const skip = node('button', 'btn btn-ghost', chatText('chat.question.skip'));
  skip.type = 'button';
  skip.disabled = locked;
  send.addEventListener('click', submit);
  skip.addEventListener('click', () => { if (!skip.disabled) options.respond('decline'); });
  const actions = node('div', 'lair-approval-actions');
  actions.append(send, skip);
  card.append(actions, node('p', 'lair-question-scope', chatText('chat.question.scopeNote')));
  sync();
  return card;
}
