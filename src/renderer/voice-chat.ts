// Voice chat continuously listens in the enabled conversation,
// places speech in the composer, waits three seconds for cancellation before sending, reads the latest sent request's reply and resumes listening.
// Track phase (listening, cancellation, sending or reading) separately from request monitoring via bound.requestId. Keep listening while awaiting replies.
// Filter asynchronous results by generation and stop on bound conversation changes. Never interfere with AI runs.
// dictation.ts detects speech and transcribes utterances using voice-gate.ts rules. Pause cancellation on speech onset and append transcripts on arrival.
// Continue in the background for hands-free use. Close the microphone during playback to avoid OS speech echo.
import type { Turn } from '../shared/contracts.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { clearVoicePrompt, refreshComposerNote, sendFromVoice, sessionRunning, voiceCardWaiting, voiceChatBlock, voiceChatTarget, voicePromptState, type VoiceSendExpected } from './composer.js';
import {
  bindVoiceChat, cancelVoiceListening, dictationAvailable, dictationPhase, dropVoiceUtterance, finishVoiceUtterance, insertVoiceText, setVoiceGateOpen,
  startVoiceListening, voiceListenState, type DictationNote, type VoiceListenResult,
} from './dictation.js';
import { registerContextMenu } from './context-menu.js';
import { toast } from './modals.js';
import { multiActive } from './multi-send.js';
import { onReadAloudChange, readAloudAvailable, readNotice, readTurn, readingState, stopReading, type ReadEnd } from './read-aloud.js';
import { speechLangForNotice, speechText } from './speech-text.js';
import { sessionPanes, focusedPane, paneSession, scheduleRender } from './state.js';
import { inputBlockReason, inputOpen } from './view-only.js';

type Phase = 'off' | 'listening' | 'holding' | 'sending' | 'reading';

interface Bound {
  paneId: string;
  /** When starting in a new chat pane bind once to the chat ID created by sending. */
  sessionId: string | null;
  requestId?: string;
  /** Confirmed request ID to monitor. */
  watch?: string;
  since: number;
  noticed: Set<string>;
  /** Pane state at cancellation window start. Require an exact match immediately before sending. */
  expected?: Omit<VoiceSendExpected, 'text'>;
}

const NOT_FOUND_MS = 10_000;
/** Wait this long after inserting speech before sending to allow cancellation or continued speech. */
const HOLD_MS = 3000;

/** Read notices without body text in the last reply's language or the UI language if no reply exists. */
function noticeText(kind: 'askNotice' | 'failNotice'): string {
  const pane = bound ? sessionPanes().find(item => item.id === bound!.paneId) : undefined;
  const session = pane ? paneSession(pane) : null;
  const last = session?.turns.filter(item => item.reply.trim()).at(-1)?.reply ?? '';
  return speechText(speechLangForNotice(last))[kind];
}

/** Treat more than three occurrences of a sentence with at least four characters excluding whitespace and punctuation as repetition. */
function repeated(text: string): boolean {
  const counts = new Map<string, number>();
  for (const part of text.split(/(?<=[.?!。？！])\s*/)) {
    const key = part.replace(/[\s.,?!。？！]/g, '');
    if (key.length < 4) continue;
    const count = (counts.get(key) ?? 0) + 1;
    if (count > 3) return true;
    counts.set(key, count);
  }
  return false;
}

/** Fillers and sentences Whisper invents for silence or noise, without spaces or punctuation. */
const INVENTED = /^([아어음]+|u[hm]+|h+m+|감사합니다|시청해주셔서감사합니다|다음영상에서만나요|이시각세계였습니다|자막제공.*|구독과좋아요부탁드립니다|thankyou|thank(you|s)forwatching)$/;

/** Whether every sentence of an utterance may be invented rather than heard. */
function invented(text: string): boolean {
  return text.split(/(?<=[.?!。？！])\s*/).every(part => {
    const key = part.replace(/[\s.,?!。？！-]/g, '').toLowerCase();
    return !key || INVENTED.test(key);
  });
}

let phase: Phase = 'off';
let generation = 0;
/** Increment the voice session ID only on exit. Reopening the microphone preserves pending send results. */
let chatEpoch = 0;
let bound: Bound | null = null;
let missingTimer = 0;
/** Mute persists after playback and keeps the microphone closed. */
let muted = false;
/** Trimmed text inserted by voice chat. Treat differences in the composer as manual edits. */
let ownText = '';
/** Suppress automatic sending of ownText for pending cards, attachments, partial failures, edits or mute interruptions. Reset when empty. */
let held = false;
let holdTimer = 0;
let holdTick = 0;
let holdUntil = 0;
/** Track speech begun during a pending card until insertion. Never auto-send it even if the card resolves first. */
let cardHeard = false;
/** Queue speech heard during sending for insertion in order after completion. */
const deferred: Array<{ text: string; complete: boolean }> = [];

const button = () => document.getElementById('voice-btn') as HTMLButtonElement | null;

/** Require read-aloud and dictation support in a nonterminal pane. */
function voiceChatOffered(): boolean {
  return readAloudAvailable() && dictationAvailable() && !focusedPane().terminal;
}

/** Show the composer end button only while active. Start from the microphone menu or command palette. */
function paint(): void {
  const node = button();
  if (!node) return;
  const on = phase !== 'off';
  node.classList.toggle('hidden', !(on && voiceChatOffered()));
  node.classList.toggle('active', on);
  node.setAttribute('aria-pressed', String(on));
  node.disabled = false;
  node.title = shellText('shell.voiceBtn.title');
  node.dataset.usable = voiceChatUsable() ? '1' : '';
}

/** Reason startup is blocked. Empty when active so the user can stop. */
function startBlock(): string {
  if (phase !== 'off') return '';
  return inputOpen() ? '' : inputBlockReason(true);
}

/** Show the command palette entry only in supported panes with no startup blockers. */
function voiceChatUsable(): boolean {
  return voiceChatOffered() && !startBlock();
}

/** Stop if active or start in the current pane otherwise. */
function toggleVoiceChat(): void {
  if (phase !== 'off') { endVoiceChat(); return; }
  if (startBlock()) return;
  const block = voiceChatBlock();
  if (block) { toast(block, 5000); return; }
  const pane = focusedPane();
  bound = { paneId: pane.id, sessionId: paneSession(pane)?.id ?? null, since: Date.now(), noticed: new Set() };
  muted = false;
  ownText = '';
  held = false;
  cardHeard = false;
  openMic();
}

/**
 * Synchronously check the focused pane still matches the bound chat to prevent inserting early results after switching before render.
 * Allow another pane only for the same chat. A new pane with null sessionId must remain chatless except during sending.
 */
function stillBound(): boolean {
  if (!bound) return false;
  const focused = focusedPane();
  const sessionId = paneSession(focused)?.id ?? null;
  if (bound.sessionId === null) return focused.id === bound.paneId && (sessionId === null || phase === 'sending');
  return sessionId === bound.sessionId;
}

/** Whether voice chat is active determines whether hidden windows should continue receiving chat state. */
export function voiceChatActive(): boolean {
  return phase !== 'off';
}

function stopHold(): void {
  window.clearTimeout(holdTimer);
  window.clearInterval(holdTick);
  holdTimer = 0;
  holdTick = 0;
}

/** End voice chat, discarding active recordings and stopping playback while preserving AI runs and composer text. Preserve recording when opening settings. */
export function endVoiceChat(keepRecording = false): void {
  if (phase === 'off') { bound = null; return; }
  phase = 'off';
  stopHold();
  deferred.length = 0;
  muted = false;
  ownText = '';
  held = false;
  cardHeard = false;
  generation++;
  chatEpoch++;
  bound = null;
  window.clearTimeout(missingTimer);
  if (!keepRecording) cancelVoiceListening();
  if (readingState()?.voice) stopReading('other');
  setVoiceGateOpen(true);
  paint();
  scheduleRender();
}

/** Called last in the Esc chain. Return true if active. Clear inserted text during cancellation, discard current speech during speaking or transcription, otherwise end. */
export function voiceChatEscape(): boolean {
  if (phase === 'off') return false;
  if (phase === 'holding') { cancelHold(); return true; }
  const state = voiceListenState();
  if (state === 'speaking' || state === 'transcribing') { cardHeard = false; dropVoiceUtterance(); return true; }
  endVoiceChat();
  return true;
}

function paneOfBound(): ReturnType<typeof focusedPane> | undefined {
  return bound ? sessionPanes().find(pane => pane.id === bound!.paneId) : undefined;
}

/** Open the microphone unless muted even with composer text present. sync checks pane and mode. */
function openMic(): void {
  if (!bound) return;
  if (muted) { if (phase !== 'sending') phase = 'listening'; paint(); scheduleRender(); return; }
  const mine = ++generation;
  if (phase !== 'sending') phase = 'listening';
  paint();
  scheduleRender();
  const handler = (result: VoiceListenResult) => { onResult(mine, result); };
  void startVoiceListening(handler, alone => onSpeech(mine, alone)).then(started => {
    // A stale open discards only its own recording and leaves newer recordings intact.
    if (mine !== generation) { if (started) cancelVoiceListening(handler); return; }
    if (!started) endVoiceChat();
  });
}

function onResult(mine: number, result: VoiceListenResult): void {
  if (mine !== generation || !bound) return;
  if (result.kind === 'error') { endVoiceChat(); return; }
  // If a result precedes rendering after a chat switch, keep it out of the new composer.
  if (!stillBound()) { endVoiceChat(); return; }
  if (result.kind === 'text') { heard(result.text, result.complete); return; }
  // For empty transcripts such as coughs restart cancellation for remaining eligible text. Leave suppressed text alone. sync handles deferred playback.
  if (result.kind === 'empty') {
    // Preserve card history for other speech still being transcribed.
    if (voiceListenState() === 'idle') cardHeard = false;
    if (phase === 'listening' && ownText && !held && voicePromptState().text === ownText) startHold();
  }
}

/** Confirmed speech stops the cancellation window for continued speech and restores listening visuals. Capture send criteria including mode and attachment count. */
function onSpeech(mine: number, alone: boolean): void {
  if (mine !== generation || !bound) return;
  if (phase === 'holding') { stopHold(); phase = 'listening'; }
  const session = paneOfBound() ? paneSession(paneOfBound()!) : null;
  if (session && voiceCardWaiting(session)) cardHeard = true;
  // Skip capture during sending while new chat IDs change. Capture at the next start after completion.
  // Keep the previous utterance's baseline during transcription so the final check blocks intervening mode changes.
  if (alone && !ownText && phase !== 'sending') {
    const target = voiceChatTarget();
    if (!target) { endVoiceChat(); return; }
    bound.expected = target;
  }
  scheduleRender();
}

function heard(text: string, complete: boolean): void {
  // Insert speech heard during sending only afterward to keep outgoing text separate.
  if (phase === 'sending') { deferred.push({ text, complete }); return; }
  place(text, complete);
}

/** Message key for blocking automatic sends or null. */
function autoBlock(text: string, complete: boolean): 'composer.voice.incomplete' | 'composer.voice.repeated' | 'composer.voice.unsure' | 'composer.voice.cardHeld' | 'composer.voice.attachHeld' | null {
  if (!complete) return 'composer.voice.incomplete';
  // Mismatched dictation languages can invent repeated sentences, observed up to 13 repetitions. Keep them in the composer without sending.
  if (repeated(text)) return 'composer.voice.repeated';
  if (invented(text)) return 'composer.voice.unsure';
  const pane = paneOfBound();
  const session = pane ? paneSession(pane) : null;
  if (session && voiceCardWaiting(session)) return 'composer.voice.cardHeld';
  if (session?.pendingAttachments?.length) return 'composer.voice.attachHeld';
  return null;
}

/** Append speech and start cancellation or just report why automatic sending is blocked. */
function place(text: string, complete: boolean): void {
  if (!bound) return;
  if (!stillBound()) { endVoiceChat(); return; }
  if (phase === 'holding') { stopHold(); phase = 'listening'; }
  // If manual editing began skip insertion, notify and end this rare case.
  if (voicePromptState().text !== ownText) { toast(composerText('composer.voice.typedHeard'), 5000); scheduleRender(); return; }
  if (!insertVoiceText(text)) return;
  ownText = voicePromptState().text;
  // Never auto-send speech begun while a card was pending even if resolved meanwhile.
  const reason = cardHeard ? 'composer.voice.cardHeld' : autoBlock(text, complete);
  cardHeard = false;
  if (reason) {
    held = true;
    toast(composerText(reason), 6000);
    phase = 'listening';
    scheduleRender();
    return;
  }
  // While muted insert only text without starting the timer.
  if (muted) held = true;
  if (held) { phase = 'listening'; scheduleRender(); return; }
  startHold();
}

function startHold(): void {
  if (!bound) return;
  if (muted) { held = true; phase = 'listening'; scheduleRender(); return; }
  // While speaking or transcribing skip the previous timer. The next place or empty retries.
  if (voiceListenState() !== 'idle') { phase = 'listening'; scheduleRender(); return; }
  if (!bound.expected) {
    const target = voiceChatTarget();
    if (!target) { endVoiceChat(); return; }
    bound.expected = target;
  }
  stopHold();
  phase = 'holding';
  holdUntil = Date.now() + HOLD_MS;
  // Update only notice text each second without full redraw.
  holdTick = window.setInterval(refreshComposerNote, 1000);
  holdTimer = window.setTimeout(fire, HOLD_MS);
  scheduleRender();
}

function fire(): void {
  stopHold();
  if (phase !== 'holding' || !bound) return;
  if (!stillBound()) { endVoiceChat(); return; }
  // Recheck for cards appearing during the wait.
  const reason = autoBlock(ownText, true);
  if (reason) {
    held = true;
    toast(composerText(reason), 6000);
    phase = 'listening';
    scheduleRender();
    return;
  }
  void sendNow();
}

async function sendNow(): Promise<void> {
  if (!bound || !bound.expected || !ownText) { if (phase === 'holding') phase = 'listening'; scheduleRender(); return; }
  if (!stillBound()) { endVoiceChat(); return; }
  const mine = chatEpoch;
  phase = 'sending';
  paint();
  scheduleRender();
  const outcome = await sendFromVoice({ ...bound.expected, text: ownText }, () => mine === chatEpoch && Boolean(bound));
  if (mine !== chatEpoch || !bound) return;
  if (outcome?.accepted) {
    ownText = '';
    held = false;
    delete bound.expected;
    bound.sessionId = outcome.sessionId;
    bound.requestId = outcome.requestId;
    delete bound.watch;
    bound.since = Date.now();
    bound.noticed = new Set();
  } else {
    if (!outcome) toast(composerText('composer.voice.notSent'), 5000);
    held = true;
  }
  phase = 'listening';
  scheduleRender();
  // Insert speech heard during sending in order.
  for (const item of deferred.splice(0)) place(item.text, item.complete);
}

/** Close cancellation, clear only unchanged voice-inserted text and keep listening. */
function cancelHold(): void {
  stopHold();
  if (!stillBound()) { endVoiceChat(); return; }
  if (voicePromptState().text === ownText) clearVoicePrompt();
  ownText = '';
  held = false;
  phase = 'listening';
  scheduleRender();
}

/** Release the microphone for mute and discard ongoing speech. */
function mute(): void {
  if (phase === 'off') return;
  stopHold();
  muted = true;
  cardHeard = false;
  cancelVoiceListening();
  if (phase !== 'sending') phase = 'listening';
  scheduleRender();
}

/** Always handle the composer microphone button while voice chat is active. */
function tap(): boolean {
  if (phase === 'off') return false;
  // During playback stop only reading. onEnd reopens unless muted.
  if (phase === 'reading') { stopReading('user'); return true; }
  if (muted) { muted = false; openMic(); return true; }
  if (voiceListenState() === 'speaking') { finishVoiceUtterance(); return true; }
  // During cancellation mute and stop automatic sending while leaving composer text intact.
  if (phase === 'holding') held = true;
  mute();
  return true;
}

function micState(): 'off' | 'listening' | 'muted' | 'reading' {
  if (phase === 'off') return 'off';
  if (muted) return 'muted';
  return phase === 'reading' ? 'reading' : 'listening';
}

/** Composer notice text and buttons. This module supplies recording text to dictation.ts. */
function note(): DictationNote | null {
  if (phase === 'off' || phase === 'reading') return null;
  const wrap = (text: string) => composerText('composer.voice.prefix', { text });
  const muteAction = { label: composerText('composer.voice.mute'), run: mute };
  if (muted) return { text: wrap(composerText('composer.voice.muted')), action: { label: composerText('composer.voice.unmute'), run: () => { tap(); } } };
  if (phase === 'sending') return { text: wrap(composerText('composer.voice.sending')) };
  if (phase === 'holding') {
    const seconds = Math.max(1, Math.ceil((holdUntil - Date.now()) / 1000));
    return { text: wrap(composerText('composer.voice.holding', { seconds })),
      action: { label: composerText('composer.voice.cancelHold'), run: cancelHold },
      second: { label: composerText('composer.voice.sendNow'), run: () => { stopHold(); void sendNow(); } } };
  }
  const state = voiceListenState();
  if (state === 'speaking') return { text: wrap(composerText('composer.voice.speaking')), action: muteAction };
  if (state === 'transcribing') return { text: wrap(composerText('composer.voice.transcribing')) };
  const pane = paneOfBound();
  const session = pane ? paneSession(pane) : null;
  if (session && voiceCardWaiting(session)) return { text: wrap(composerText('composer.voice.cardWait')), action: muteAction };
  const input = voicePromptState();
  // Pause detection while manual text is present but keep the microphone open.
  if (input.text && input.text !== ownText) return { text: wrap(composerText('composer.voice.typing')) };
  if (ownText) return { text: wrap(composerText('composer.voice.heldInInput')), action: muteAction };
  if (input.disabled) return { text: wrap(composerText('composer.voice.locked')) };
  if (sessionRunning(session)) return { text: wrap(composerText('composer.voice.listeningRun')), action: muteAction };
  return { text: wrap(composerText('composer.voice.listening')), action: muteAction };
}

/** Release the microphone before playback without advancing generation. Ignore resulting cancelled events. */
function afterReading(mine: number, end: ReadEnd): void {
  if (mine !== generation) return;
  if (end === 'stopped-other') { endVoiceChat(); return; }
  // Resume listening after done, failed, stopped-user or stopped-dictation unless muted.
  openMic();
}

function startReading(turn: Turn): void {
  if (!bound) return;
  const mine = generation;
  cancelVoiceListening();
  const state = readTurn({ paneId: bound.paneId, sessionId: bound.sessionId!, turnId: turn.id }, {
    voice: true,
    onEnd: (end: ReadEnd) => afterReading(mine, end),
  });
  if (state === 'started') { phase = 'reading'; paint(); scheduleRender(); return; }
  if (state === 'empty') toast(composerText('composer.read.empty'), 4000);
  openMic();
}

function failNotice(): void {
  if (!bound) return;
  const mine = generation;
  cancelVoiceListening();
  const state = readNotice({ paneId: bound.paneId, sessionId: bound.sessionId! }, noticeText('failNotice'), {
    voice: true,
    onEnd: (end: ReadEnd) => afterReading(mine, end),
  });
  if (state === 'started') { phase = 'reading'; paint(); scheduleRender(); return; }
  openMic();
}

/** End monitoring by clearing the request ID and tracked request. */
function finishWatch(): void {
  if (!bound) return;
  window.clearTimeout(missingTimer);
  delete bound.requestId;
  delete bound.watch;
}

/** Find the last sent request and respond to its state only when audio handling is idle. */
function advanceWatch(): void {
  const pane = paneOfBound();
  const session = pane ? paneSession(pane) : null;
  if (!bound || !session || !bound.requestId) return;
  const rid = bound.requestId;
  const owns = (item: Turn) => item.id === rid || item.merged?.some(part => part.id === rid) || item.steers?.some(steer => steer.id === rid);
  // Rejected follow-up instructions returning to the queue leave the tracked request. Clear monitoring and search again.
  if (bound.watch) {
    const watched = session.turns.find(item => item.id === bound!.watch);
    if (!watched || !owns(watched)) delete bound.watch;
  }
  const turn = (bound.watch ? session.turns.find(item => item.id === bound!.watch) : undefined)
    ?? session.turns.find(owns);
  if (!turn) {
    if (session.queue?.some(item => item.id === rid)) return;
    // If an accepted request is missing from both queue and requests, wait briefly. If still missing read a notice and stop monitoring.
    const left = NOT_FOUND_MS - (Date.now() - bound.since);
    if (left > 0) { window.clearTimeout(missingTimer); missingTimer = window.setTimeout(scheduleRender, left + 50); return; }
    finishWatch();
    failNotice();
    return;
  }
  bound.watch = turn.id;
  // When tracking follow-up instructions with unknown delivery, never read a normal reply regardless of request status.
  if (turn.id !== rid && turn.steers?.some(steer => steer.id === rid && steer.status === 'unknown')) { finishWatch(); failNotice(); return; }
  if (turn.status === 'completed') { finishWatch(); startReading(turn); return; }
  if (turn.status === 'failed' || turn.status === 'interrupted' || turn.status === 'unknown') { finishWatch(); failNotice(); return; }
  const waiting = (turn.approvals ?? []).filter(approval => approval.status === 'pending').map(approval => approval.id);
  if (turn.status === 'waiting-approval' && !waiting.length) waiting.push(`${turn.id}:waiting`);
  const fresh = waiting.find(id => !bound!.noticed.has(id));
  if (!fresh || readingState()) return;
  bound.noticed.add(fresh);
  // Keep monitoring while the microphone closes for a notice and resume listening afterward.
  const mine = generation;
  cancelVoiceListening();
  const state = readNotice({ paneId: bound.paneId, sessionId: bound.sessionId! }, noticeText('askNotice'), {
    voice: true,
    onEnd: (end: ReadEnd) => afterReading(mine, end),
  });
  if (state === 'started') { phase = 'reading'; paint(); scheduleRender(); return; }
  openMic();
}

/** On render and input, stop auto-send after manual edits during cancellation, reset when empty and enable speech detection only for empty or unchanged voice text. */
function syncVoiceInput(): void {
  if (phase === 'off') return;
  const input = voicePromptState();
  if (phase === 'holding' && input.text !== ownText) { stopHold(); held = true; phase = 'listening'; scheduleRender(); }
  if (input.text === '') { ownText = ''; held = false; }
  setVoiceGateOpen(!input.disabled && (input.text === '' || input.text === ownText));
}

/** On session updates during render check stop conditions and composer state. Track sent replies when audio is idle. */
export function syncVoiceChat(): void {
  paint();
  if (phase === 'off' || !bound) return;
  const focused = focusedPane();
  // Keep listening and update only the pane ID when focus moves within the same chat. End on a different chat per stillBound.
  // Creating the chat during the first send from a new pane does not count as switching.
  if (!stillBound()) { endVoiceChat(); return; }
  if (focused.id !== bound.paneId) {
    bound.paneId = focused.id;
    if (bound.expected) bound.expected.paneId = focused.id;
  }
  const pane = paneOfBound();
  if (!pane || pane.terminal || !readAloudAvailable() || !dictationAvailable() || !inputOpen() || multiActive()) { endVoiceChat(); return; }
  const reading = readingState();
  if (reading && !reading.voice) { endVoiceChat(); return; }
  // End if another composer's recording holds the microphone while unmuted.
  if (!muted && dictationPhase() !== null && voiceListenState() === null) { endVoiceChat(); return; }
  syncVoiceInput();
  // Pending cards during speech or transcription prevent automatic sending of that utterance. Cards during cancellation close the window.
  const session = paneSession(pane);
  const cardWaiting = Boolean(session && voiceCardWaiting(session));
  const heardState = voiceListenState();
  if (cardWaiting && (heardState === 'speaking' || heardState === 'transcribing')) cardHeard = true;
  if (cardWaiting && phase === 'holding') {
    stopHold();
    held = true;
    phase = 'listening';
    toast(composerText('composer.voice.cardHeld'), 6000);
    scheduleRender();
  }
  // Track replies only when audio is idle. Defer reading during speech, transcription and cancellation.
  if (phase === 'listening' && bound.requestId) {
    const state = voiceListenState();
    if (state === null || state === 'idle') advanceWatch();
  }
}

export function wireVoiceChat(): void {
  bindVoiceChat({ tap, note, micState });
  onReadAloudChange(() => { paint(); if (phase !== 'off' && bound?.requestId) scheduleRender(); });
  button()?.addEventListener('click', toggleVoiceChat);
  // Use an app-lifetime input listener to update detection immediately on typing or deletion without waiting for render or running per frame.
  document.addEventListener('input', event => {
    if (phase === 'off' || !(event.target instanceof Element) || !event.target.closest('#prompt-input')) return;
    syncVoiceInput();
  }, true);
  // Enter during cancellation sends immediately. Capture composer keydown first for the app lifetime to read manually sent replies too.
  document.addEventListener('keydown', event => {
    if (phase !== 'holding' || event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    if (!(event.target instanceof Element) || !event.target.closest('#prompt-input')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    stopHold();
    void sendNow();
  }, true);
  // Right-click or menu key on the microphone offers one start or stop action. Leave long press to dictation.
  registerContextMenu({
    selector: '#mic-btn',
    build: () => voiceChatOffered() ? [[{
      label: phase !== 'off' ? shellText('shell.voiceBtn.end') : shellText('shell.voiceBtn.aria'),
      icon: 'speaker-high',
      checked: phase !== 'off',
      disabled: startBlock() || undefined,
      hint: shellText('shell.voiceBtn.title'),
      run: toggleVoiceChat,
    }]] : null,
  });
  paint();
}
