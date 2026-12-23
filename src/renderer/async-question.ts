// Async question cards let Codex ask questions while continuing work without waiting for an answer.
// Reuse the question.ts card layout. Send the selected answer directly to the conversation, bypassing the composer.
import type { AsyncQuestion, Session, Turn } from '../shared/contracts.js';
import { isInstallingRejection } from './backend-text.js';
import { registerDictationField } from './dictation-field.js';
import { icon } from './icon-render.js';
import { toast } from './modals.js';
import { refreshAllAndWait, type Pane } from './state.js';
import { messageOf, node } from './util.js';
import { closeContextMenuIn } from './context-menu.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { screenCodeOf } from '../shared/i18n/wire.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t as asyncText } from '../shared/i18n/async-question.js';
import { buildAsyncReply, parseAsyncReply, type ParsedAsyncReply } from '../shared/async-reply.js';

interface Pick { picked: string; other: string }

type Fold = '' | 'question' | 'turn' | 'answered';

/**
 * Per-pane card state preserves selections, typed answers and expansion across bubble renders. Separate state for each pane
 * keeps the submitted answer consistent with the visible text when two panes show the same conversation.
 * el holds the rendered card. Codex keeps working, rebuilding the bubble on each progress update. If the fold state is unchanged,
 * move the existing element to preserve typed text and caret position.
 * Panes share pending sends and retry request IDs via sentKey in sendStates.
 * sync and rebuild update only the current element's buttons and sent answer. answered checks whether the card has an answer.
 */
interface CardState {
  chosen: Pick[]; expanded: boolean; fold?: Fold; el?: HTMLElement; sentKey?: string;
  sync?: () => void; rebuild?: (sent: string) => void; answered?: () => boolean;
}
/**
 * Limit growth in long-lived windows by evicting detached cards in order of least recent rendering.
 * Keep visible cards even over the limit. Only the rendered portions of open panes contribute to this small excess.
 */
const CARD_LIMIT = 60;
const cards = new Map<string, CardState>();

function remember(key: string, state: CardState): void {
  cards.delete(key);
  cards.set(key, state);
  if (cards.size <= CARD_LIMIT) return;
  for (const [old, value] of cards) {
    if (cards.size <= CARD_LIMIT) break;
    if (old !== key && !value.el?.isConnected) cards.delete(old);
  }
}

/** Recent successful card submissions in this window, keyed by conversation, request and question so other panes also show them as sent. */
const sentTexts = new Map<string, string>();
const sentKey = (session: Session, turn: Turn, item: AsyncQuestion): string => JSON.stringify([session.id, turn.id, item.id]);
/** Increment whenever sentTexts changes to invalidate cached assignments. */
let sentVersion = 0;

/**
 * Share pending status, retry request ID and text across panes via sentKey so a card open in two panes can only submit once.
 * Keep the latest 60 entries and never evict pending sends.
 */
interface SendState { busy: boolean; requestId?: string; requestText?: string }
const sendStates = new Map<string, SendState>();

function setSend(key: string, value: SendState | null): void {
  sendStates.delete(key);
  if (!value) return;
  sendStates.set(key, value);
  if (sendStates.size <= CARD_LIMIT) return;
  for (const [old, other] of sendStates) {
    if (sendStates.size <= CARD_LIMIT) break;
    if (old !== key && !other.busy) sendStates.delete(old);
  }
}

/** Update card buttons in all panes using this key. */
function syncAll(key: string): void {
  for (const value of cards.values()) if (value.sentKey === key) value.sync?.();
}

/** Check for a Korean or English question and answer prefix ("Question: title\nAnswer: "). Any question title in the set may match. */
function startsAsAnswer(text: string, item: AsyncQuestion): boolean {
  return item.questions.some(question => (['ko', 'en'] as const).some(language =>
    text.startsWith(asyncText.in(language, 'asyncQuestion.answerLine', { title: question.title, answer: '' }))));
}

/** One candidate message. Parse rows in the official answer format once per snapshot, using null for plain text. */
interface Piece { text: string; time: number; rows: ParsedAsyncReply[] | null }
/** Candidate relative to one request. A null at means the message is known to follow the question. */
interface Candidate { piece: Piece; at: number | null }
interface Written { prompt: Piece | null; steers: Piece[] }

function pieceOf(text: string, createdAt: string): Piece {
  return { text, time: Date.parse(createdAt), rows: parseAsyncReply(text) };
}

/** Read each request's prompt and chronological follow-ups in one pass. */
function writtenOf(turns: Turn[]): Written[] {
  return turns.map(value => ({
    prompt: value.prompt ? pieceOf(value.prompt, value.createdAt) : null,
    steers: [...(value.steers ?? [])].filter(steer => steer.text)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).map(steer => pieceOf(steer.text, steer.createdAt)),
  }));
}

/** Collect follow-ups to the question's request and prompts and follow-ups from up to 200 subsequent requests in chronological order. */
function candidatesOf(written: Written[], position: number): Candidate[] {
  const list: Candidate[] = written[position].steers.map(piece => ({ piece, at: piece.time }));
  for (const next of written.slice(position + 1, position + 201)) {
    if (next.prompt) list.push({ piece: next.prompt, at: null });
    for (const piece of next.steers) list.push({ piece, at: null });
  }
  return list;
}

/**
 * Assign sent messages to all async questions in one request in one pass.
 * Match official messages only by question ID in questionItemId, assigning each ID in a multi-ID message. Assign legacy plain text once in time order.
 * Share legacyUsed across requests in conversation order to avoid reusing plain text for questions with identical titles.
 */
function assignAnswers(session: Session, turn: Turn, candidates: Candidate[], legacyUsed: Set<Piece>): Map<string, string | null> {
  const items = [...(turn.asyncQuestions ?? [])].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const result = new Map<string, string | null>();
  // Assign official messages sent in this window first and exclude identical candidates from legacy plain text matching.
  for (const item of items) {
    const local = sentTexts.get(sentKey(session, turn, item));
    if (local === undefined) continue;
    result.set(item.id, local);
    const same = candidates.find(candidate => !legacyUsed.has(candidate.piece) && candidate.piece.text === local);
    if (same) legacyUsed.add(same.piece);
  }
  const ids = new Set(items.map(item => item.id));
  for (const { piece } of candidates) {
    for (const row of piece.rows ?? []) {
      if (row.itemId && ids.has(row.itemId) && !result.has(row.itemId)) result.set(row.itemId, piece.text);
    }
  }
  for (const item of items) {
    if (result.has(item.id)) continue;
    const at = Date.parse(item.at);
    const found = candidates.find(candidate => !candidate.piece.rows && !legacyUsed.has(candidate.piece)
      && (candidate.at === null || candidate.at > at) && startsAsAnswer(candidate.piece.text, item));
    if (found) legacyUsed.add(found.piece);
    result.set(item.id, found ? found.piece.text : null);
  }
  return result;
}

/** Each snapshot uses the incoming session.turns array directly. Compute the whole conversation once per array. */
const assigned = new WeakMap<Turn[], { version: number; byTurn: Map<string, Map<string, string | null>> }>();

/** Find sent text at render time without persisting it. Prefer local sends, then official ID matches, then legacy plain text. Return null if absent. */
function sentTextOf(session: Session, turn: Turn, item: AsyncQuestion): string | null {
  let entry = assigned.get(session.turns);
  if (!entry || entry.version !== sentVersion) {
    entry = { version: sentVersion, byTurn: new Map() };
    const written = writtenOf(session.turns);
    const legacyUsed = new Set<Piece>();
    session.turns.forEach((value, position) => {
      if (!value.asyncQuestions?.length || entry!.byTurn.has(value.id)) return;
      entry!.byTurn.set(value.id, assignAnswers(session, value, candidatesOf(written, position), legacyUsed));
    });
    assigned.set(session.turns, entry);
  }
  return entry.byTurn.get(turn.id)?.get(item.id) ?? null;
}

/** Join this question's answers with " · " and truncate at 120 characters. For unofficial formats take text after the Korean or English "Answer: " prefix. Default to empty. */
function answerSummary(text: string, itemId: string): string {
  const rows = parseAsyncReply(text);
  if (rows) {
    const mine = rows.filter(row => row.itemId === itemId);
    const joined = (mine.length ? mine : rows).map(row => row.answer.trim()).filter(Boolean).join(' · ');
    return joined.length > 120 ? `${joined.slice(0, 119).replace(/[\uD800-\uDBFF]$/, '')}…` : joined;
  }
  const labels = (['ko', 'en'] as const)
    .map(language => asyncText.in(language, 'asyncQuestion.answerLine', { title: '', answer: '' }).split('\n').at(-1) ?? '')
    .filter(Boolean);
  const answers: string[] = [];
  for (const block of text.split('\n\n')) {
    let best = -1;
    let bestLength = 0;
    for (const label of labels) {
      const at = block.indexOf(`\n${label}`);
      if (at >= 0 && (best < 0 || at < best)) { best = at; bestLength = label.length; }
    }
    const answer = best >= 0 ? block.slice(best + 1 + bestLength).trim() : '';
    if (answer) answers.push(answer);
  }
  const joined = answers.join(' · ');
  return joined.length > 120 ? `${joined.slice(0, 119).replace(/[\uD800-\uDBFF]$/, '')}…` : joined;
}

/** Compute folding at render time without saving it. Use 'answered' for sent answers, 'question' for a later question card and 'turn' for continued conversation. */
function foldOf(session: Session, turn: Turn, item: AsyncQuestion): Fold {
  if (sentTextOf(session, turn, item) !== null) return 'answered';
  const at = Date.parse(item.at);
  const later = (turn.approvals ?? []).some(approval => approval.kind === 'question' && !approval.auto && Date.parse(approval.createdAt) > at);
  if (later) return 'question';
  return session.turns.at(-1)?.id === turn.id ? '' : 'turn';
}

/**
 * Check for unanswered, unfolded async questions when voice chat checks whether a card is waiting.
 * foldOf folds questions after later requests or follow-ups, so only an unanswered question in the last request can remain open.
 * Scanning the last six requests suffices. Reuse sentTextOf computed once per snapshot.
 */
export function asyncQuestionWaiting(session: Session): boolean {
  for (const turn of session.turns.slice(-6)) {
    for (const item of turn.asyncQuestions ?? []) if (foldOf(session, turn, item) === '') return true;
  }
  return false;
}

/** Compact bubble cache key component containing question IDs and fold states. Omit full questions and card inputs. */
export function asyncQuestionKey(session: Session, turn: Turn): unknown {
  const items = turn.asyncQuestions;
  return items?.length ? items.map(item => [item.id, foldOf(session, turn, item)]) : null;
}

function answerOf(pick: Pick): string {
  return pick.other.trim() || pick.picked;
}

/** Combine answered questions into one official Codex answer. Skip unanswered questions and return empty text if none remain. */
function composed(item: AsyncQuestion, chosen: Pick[]): string {
  return buildAsyncReply(item.questions.map((question, index) => ({
    itemId: item.id, index, question: question.title, answer: answerOf(chosen[index] ?? { picked: '', other: '' }),
  })));
}

/**
 * Send directly to the conversation, bypassing the composer. Like sendRun in composer.ts, include only kind, sessionId, requestId and text.
 * After a communication failure or unknown outcome, reuse requestId for identical retries to prevent duplicate runs. Use a new ID after success or definite rejection.
 * Update buttons and sent answers only on the card element.
 */
async function sendAnswer(state: CardState, sessionId: string, text: string): Promise<void> {
  const key = state.sentKey;
  if (!text || !key) return;
  const shared = sendStates.get(key);
  // Skip cards already answered or being sent from another pane.
  if (shared?.busy || state.fold === 'answered' || state.answered?.()) return;
  if (!inputOpen()) { toast(inputBlockReason(true) || asyncText('asyncQuestion.blocked'), 3500); return; }
  const requestId = shared?.requestId && shared.requestText === text ? shared.requestId : crypto.randomUUID();
  setSend(key, { busy: true, requestId, requestText: text });
  syncAll(key);
  try {
    await window.lair.request({ kind: 'send', sessionId, requestId, text });
    setSend(key, null);
    for (const value of [...cards.values()]) if (value.sentKey === key) value.rebuild?.(text);
  } catch (reason) {
    const raw = reason instanceof Error ? reason.message : String(reason);
    const rejected = raw.includes('LAIR_SEND_REJECTED:');
    const msg = messageOf(reason);
    setSend(key, rejected ? null : { busy: false, requestId, requestText: text });
    const installing = rejected && (screenCodeOf(reason) === 'engine-installing' || isInstallingRejection(msg));
    toast(rejected ? installing ? msg : composerText('composer.send.rejected', { reason: msg }) : composerText('composer.send.unconfirmed', { reason: msg }), 6000);
  } finally {
    const rest = sendStates.get(key);
    if (rest?.busy) setSend(key, { ...rest, busy: false });
    syncAll(key);
    await refreshAllAndWait();
  }
}

/** Context menu action to send one option immediately. Read only card and row data and the in-memory Map synchronously. Return null for sent cards. */
export function sendOneFromRow(row: HTMLElement): (() => void) | null {
  const { asyncSession, asyncTurn, asyncId, asyncIndex, asyncOption } = row.dataset;
  const card = row.closest<HTMLElement>('.lair-async-question');
  const title = row.dataset.asyncTitle;
  if (!card || !asyncSession || !asyncTurn || !asyncId || asyncIndex === undefined || asyncOption === undefined || title === undefined) return null;
  const state = card.dataset.asyncKey ? cards.get(card.dataset.asyncKey) : undefined;
  if (!state || state.fold === 'answered') return null;
  const text = buildAsyncReply([{ itemId: asyncId, index: Number(asyncIndex), question: title, answer: asyncOption }]);
  return () => { void sendAnswer(state, asyncSession, text); };
}

/** Context menu question text including title and options, stored in data attributes at render time. */
export function questionCopyText(card: HTMLElement): string {
  return card.dataset.asyncCopy ?? '';
}

/** Async question cards for the bubble's question slot, or null if absent. */
export function asyncQuestionCards(pane: Pane, session: Session, turn: Turn): HTMLElement | null {
  const items = turn.asyncQuestions;
  if (!items?.length) return null;
  const wrap = node('div', 'lair-async-questions');
  for (const item of items) {
    const key = JSON.stringify([pane.id, session.id, turn.id, item.id]);
    const fold = foldOf(session, turn, item);
    const state = cards.get(key) ?? { chosen: item.questions.map(() => ({ picked: '', other: '' })), expanded: false };
    state.sentKey = sentKey(session, turn, item);
    const reuse = state.el && state.fold === fold ? state.el : undefined;
    if (reuse) keepFocus(reuse);
    else {
      closeMenuIn(state.el);
      state.fold = fold;
      state.el = card(session, turn, item, state, fold, key);
    }
    remember(key, state);
    wrap.append(state.el!);
  }
  return wrap;
}

/** Close any open context menu originating inside a discarded card element. */
function closeMenuIn(el: HTMLElement | undefined): void {
  if (el) closeContextMenuIn(el);
}

/**
 * Restore focus and caret after moving a focused card input into the new bubble. The bubble normally attaches during the same render.
 * Check in a microtask and once more next frame if still detached. Leave focus alone if the user moved it elsewhere.
 */
function keepFocus(el: HTMLElement): void {
  const active = document.activeElement;
  if (!(active instanceof HTMLInputElement) || !el.contains(active) || active.type !== 'text') return;
  const { selectionStart, selectionEnd } = active;
  const restore = () => {
    const now = document.activeElement;
    if (!active.isConnected || (now && now !== document.body)) return;
    active.focus({ preventScroll: true });
    if (selectionStart !== null && selectionEnd !== null) active.setSelectionRange(selectionStart, selectionEnd);
  };
  queueMicrotask(() => { if (active.isConnected) restore(); else requestAnimationFrame(restore); });
}

function card(session: Session, turn: Turn, item: AsyncQuestion, state: CardState, fold: Fold, key: string): HTMLElement {
  const chosen = state.chosen;
  const root = node('section', `lair-approval lair-question lair-async-question${fold ? ' is-folded' : ' is-pending'}`);
  root.dataset.asyncId = item.id;
  root.dataset.asyncKey = key;
  // On success, record the text and show the sent answer on this card alone without rerendering the bubble.
  state.rebuild = sent => {
    sentTexts.delete(sentKey(session, turn, item));
    sentTexts.set(sentKey(session, turn, item), sent);
    if (sentTexts.size > CARD_LIMIT) sentTexts.delete(sentTexts.keys().next().value!);
    sentVersion += 1;
    const prev = state.el;
    closeMenuIn(prev);
    state.fold = 'answered';
    state.el = card(session, turn, item, state, 'answered', key);
    prev?.replaceWith(state.el);
  };
  state.answered = () => sentTextOf(session, turn, item) !== null;
  root.dataset.asyncCopy = item.questions.map(question => [question.title, ...(question.options ?? []).map(option => `- ${option}`)].join('\n')).join('\n\n');
  root.setAttribute('aria-label', asyncText('asyncQuestion.aria'));
  const head = node('div', 'lair-approval-head');
  head.insertAdjacentHTML('beforeend', `<span class="lair-approval-icon" aria-hidden="true">${icon('chat-circle', 14)}</span>`);
  const single = item.questions.length === 1;
  const title = single ? item.questions[0].title : asyncText('asyncQuestion.title', { count: item.questions.length });
  head.append(node('span', 'lair-approval-title', title));
  root.append(head);

  const body = node('div', 'lair-async-body');
  const actions = node('div', 'lair-approval-actions');
  const send = node('button', 'btn btn-primary', asyncText('asyncQuestion.send'));
  send.type = 'button';
  send.title = asyncText('asyncQuestion.sendTitle');
  const sync = () => {
    const busy = Boolean(state.sentKey && sendStates.get(state.sentKey)?.busy);
    send.disabled = busy || !composed(item, chosen);
    send.textContent = asyncText(busy ? 'asyncQuestion.sending' : 'asyncQuestion.send');
  };
  state.sync = sync;
  send.addEventListener('click', () => { sync(); if (!send.disabled) void sendAnswer(state, session.id, composed(item, chosen)); });
  // Omit the send button even on expanded sent cards to prevent duplicate sends.
  if (fold !== 'answered') actions.append(send);

  // Codex usually repeats titles and options in its question text. Show only text containing none of the titles, such as an introduction.
  if (item.text && !item.questions.some(question => item.text!.includes(question.title))) body.append(node('p', 'lair-approval-note', item.text));
  item.questions.forEach((question, index) => {
    const pick = chosen[index];
    const set = node('fieldset', 'lair-question-item');
    if (single) set.setAttribute('aria-label', question.title);
    else set.append(node('legend', 'lair-question-text', question.title));
    const name = `async-${key}-${index}`;
    const other = node('input', 'lair-question-other');
    const otherBox = node('input');
    for (const option of question.options ?? []) {
      const row = node('label', 'lair-question-option');
      row.dataset.asyncSession = session.id;
      row.dataset.asyncTurn = turn.id;
      row.dataset.asyncId = item.id;
      row.dataset.asyncIndex = String(index);
      row.dataset.asyncTitle = question.title;
      row.dataset.asyncOption = option;
      const box = node('input');
      box.type = 'radio';
      box.name = name;
      box.checked = pick.picked === option && !pick.other.trim();
      box.addEventListener('change', () => {
        pick.picked = option;
        pick.other = '';
        other.value = '';
        otherBox.checked = false;
        sync();
      });
      row.append(box, node('span', 'lair-question-option-text', option));
      set.append(row);
    }
    // Allow custom answers outside the options. Nonempty text takes precedence over the selection.
    const otherRow = node('label', 'lair-question-option is-other');
    otherBox.type = 'radio';
    otherBox.name = name;
    otherBox.checked = Boolean(pick.other.trim());
    other.type = 'text';
    other.placeholder = asyncText('asyncQuestion.other');
    other.maxLength = 1000;
    other.value = pick.other;
    other.setAttribute('aria-label', asyncText('asyncQuestion.otherAria', { title: question.title }));
    // Switching to custom input clears the previous choice. Empty input means no answer and disables the compose button.
    otherBox.addEventListener('change', () => {
      if (!otherBox.checked) return;
      pick.picked = '';
      sync();
      other.focus();
    });
    // Typing directly also selects custom input. Clearing it leaves no answer and never restores the previous selection.
    other.addEventListener('input', () => {
      pick.other = other.value;
      pick.picked = '';
      otherBox.checked = Boolean(other.value.trim());
      sync();
    });
    // Dictation passes through the same input handler above. The shared floating microphone button attaches here.
    registerDictationField(other, { key: `async:${key}:${index}` });
    otherRow.append(otherBox, other);
    set.append(otherRow);
    body.append(set);
  });
  body.append(actions);
  sync();

  if (!fold) { root.append(body); return root; }
  // Collapsed cards show one line and an expand button. Expanding restores questions and the send button unless already answered.
  // Expansion changes only the element without rebuilding the bubble.
  let foldLine: string;
  if (fold === 'answered') {
    const answer = answerSummary(sentTextOf(session, turn, item) ?? '', item.id);
    foldLine = answer ? asyncText('asyncQuestion.foldedAnswered', { answer }) : asyncText('asyncQuestion.foldedAnsweredPlain');
  } else foldLine = asyncText(fold === 'question' ? 'asyncQuestion.foldedQuestion' : 'asyncQuestion.foldedTurn');
  root.append(node('p', 'lair-approval-note lair-async-fold', foldLine));
  const toggle = node('button', 'btn btn-ghost', '');
  toggle.type = 'button';
  const paint = () => {
    const open = state.expanded;
    body.hidden = !open;
    toggle.textContent = asyncText(open ? 'asyncQuestion.collapse' : 'asyncQuestion.expand');
    toggle.setAttribute('aria-expanded', String(open));
  };
  toggle.addEventListener('click', () => { state.expanded = !state.expanded; paint(); });
  paint();
  root.append(toggle, body);
  return root;
}
