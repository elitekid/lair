// Voice chat listens for the conversation where it was started and shows a line above the input box. Heard speech waits
// there for a countdown and is sent to that conversation, also while another one is on screen. Replies are read aloud.
// Speech during playback pauses it and takes over unless it is the played sentence picked up by the microphone.
// Track phase (listening, countdown, sending or reading) separately from request monitoring via bound.requestId.
// With realtime voice chosen (voice-live.ts) the model listens and speaks: a task it hands over goes through the same
// countdown, and finished replies are told to the model instead of being read by the computer.
// A reply is read sentence by sentence while it is still arriving, and the newest progress line while the run works.
// Filter asynchronous results by generation. Never interfere with AI runs.
// dictation.ts detects speech and transcribes utterances using voice-gate.ts rules. voice-bar.ts draws the line.
import type { SessionView as Session, Turn } from '../shared/contracts.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { sendFromVoice, sendVoiceDirect, sessionRunning, voiceCardWaiting, voiceChatBlock, voiceChatTarget, voicePromptState } from './composer.js';
import {
  bindVoiceChat, cancelVoiceListening, dictationAvailable, dictationPhase, dropVoiceUtterance, insertVoiceText, setVoiceGateOpen,
  startVoiceListening, voiceListenState, type VoiceListenResult,
} from './dictation.js';
import { registerContextMenu } from './context-menu.js';
import { toast } from './modals.js';
import { extendReply, onReadAloudChange, pauseReading, readAloudAvailable, readingReply, readNotice, readReply, readingSpoken, readingState, replySentences, resumeReading, spokenSentences, stopReading, warmReader, type ReadEnd } from './read-aloud.js';
import { speechLangForNotice, speechText } from './speech-text.js';
import { app, carryNewText, drafts, focusedPane, newChatText, paneSession, scheduleRender, sessionExists, sessionPanes, setNewChatText, type Pane } from './state.js';
import { multiActive } from './multi-send.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { paintVoiceBar, wireVoiceBar, type VoiceBarAction, type VoiceBarView } from './voice-bar.js';
import { voiceEcho } from './voice-gate.js';
import { liveChosen, liveStatus, refreshLive, saveLive } from './voice-live-settings.js';
import { openLiveLink, type LiveLink } from './voice-live.js';
import { letters, progressSentence, progressSpeech, STILL_WORKING_MS, type ProgressSpeech } from './voice-progress.js';

type Phase = 'off' | 'listening' | 'holding' | 'sending' | 'reading';
type HoldReason = 'composer.voice.incomplete' | 'composer.voice.repeated' | 'composer.voice.unsure' | 'composer.voice.cardHeld' | 'composer.voice.notSent' | 'composer.voice.unconfirmed';

interface Bound {
  /** Pane of an unsent new chat. */
  paneId: string;
  /** When starting in a new chat pane bind once to the chat ID created by sending. */
  sessionId: string | null;
  requestId?: string;
  /** Confirmed request ID to monitor. */
  watch?: string;
  since: number;
  noticed: Set<string>;
  /** The reply being read as it arrives: the letters handed to the voice so far, and the text last split. */
  read?: { turnId: string; spoken: string; reply: string; closed: boolean };
  /** Turn whose reading the user stopped. */
  silenced?: string;
  /** Progress lines of the watched turn said aloud. */
  progress?: ProgressSpeech;
}

/** Heard speech not sent yet. A reason holds it until the user decides. */
interface Pending {
  text: string;
  reason: HoldReason | null;
  /** Kept after an unconfirmed send of this exact text, with the files that went with it. */
  requestId?: string;
  attachmentIds?: string[];
}

const NOT_FOUND_MS = 10_000;
/** How often a send waiting for a file being added looks again. */
const ATTACH_WAIT_MS = 300;
/** Least quiet between two progress lines, so the user can get a word in. */
const PROGRESS_GAP_MS = 4000;
/** The realtime model bills every sentence, so its progress lines are further apart. */
const LIVE_PROGRESS_GAP_MS = 20_000;
/** No progress line right after the realtime model heard the user start to speak. */
const LIVE_PROGRESS_QUIET_MS = 6000;
/** Characters of a finished reply handed to the realtime model to summarize aloud. */
const NOTE_REPLY = 6000;
// Messages to the realtime model, not shown to the user.
const TASK_HELD = 'The task is shown on screen. It is sent after a short countdown unless the user cancels it or has to confirm it there. The result arrives later as a message.';
const TASK_CANCELLED = 'The user cancelled that task. It was not sent.';
const TASK_MOVED = 'The user moved that task into the input box to edit it. It was not sent.';
const TASK_DONE = 'The task finished. Tell the user the outcome in one or two short sentences. The reply follows:';
const TASK_ASKS = 'The task needs the user\'s approval or answer on screen. Say so briefly. You cannot approve it.';
const TASK_FAILED = 'The task did not finish normally. Say so briefly and point the user to the screen.';

/** After this many echoes in one reply, stop listening until it ends so it does not keep pausing. */
const ECHO_LIMIT = 2;
/** Least gap between reads of a conversation that is not on screen. */
const AWAY_GAP_MS = 1000;

// Settings

const SETTINGS_KEY = 'lair-next.voice-chat.v1';
/** Seconds between the end of speech and sending. */
export const VOICE_SEND_DELAYS: readonly number[] = [0, 3, 5, 10];
export interface VoiceChatSettings { bargeIn: boolean; sendDelay: number }

export function voiceChatSettings(): VoiceChatSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as Partial<VoiceChatSettings>;
    return { bargeIn: raw.bargeIn !== false, sendDelay: VOICE_SEND_DELAYS.includes(Number(raw.sendDelay)) ? Number(raw.sendDelay) : 3 };
  } catch { return { bargeIn: true, sendDelay: 3 }; }
}

/** Save caller-validated settings. Return true on success. */
export function saveVoiceChatSettings(patch: Partial<VoiceChatSettings>): boolean {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...voiceChatSettings(), ...patch })); } catch { return false; }
  return true;
}

// State

/** Fillers and sentences Whisper invents for silence or noise, without spaces or punctuation. */
const INVENTED = /^([아어음]+|u[hm]+|h+m+|감사합니다|시청해주셔서감사합니다|다음영상에서만나요|이시각세계였습니다|자막제공.*|구독과좋아요부탁드립니다|thankyou|thank(you|s)forwatching)$/;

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
let pending: Pending | null = null;
let missingTimer = 0;
let progressTimer = 0;
/** Mute persists after playback and keeps the microphone closed. */
let muted = false;
let mutedForSettings = false;
let holdTimer = 0;
let holdTick = 0;
let holdUntil = 0;
/** Track speech begun during a pending card until it is transcribed. Never auto-send it even if the card resolves first. */
let cardHeard = false;
/** Playback is paused while the speech that interrupted it is transcribed. */
let interrupting = false;
let echoes = 0;
/** What was being read when the current speech began, so an echo stays an echo after playback stops. */
let overheard = '';
/** Queue speech heard during sending or behind an unconfirmed send. */
const deferred: Array<{ text: string; complete: boolean; card: boolean }> = [];
/** The paid realtime connection of this voice chat, or null for basic voice chat. */
let live: LiveLink | null = null;
/** Repaints the elapsed time of the realtime connection. */
let liveTick = 0;
/** The bound conversation as last read while no pane shows it. */
let away: Session | null = null;
let awayFor: string | null = null;
let awayBusy = false;
let awayDirty = false;
let awayTimer = 0;
let awayAt = 0;
let stopChanges: (() => void) | null = null;

// The bound conversation

function boundPane(): Pane | undefined {
  if (!bound) return undefined;
  if (bound.sessionId === null) return sessionPanes().find(pane => pane.id === bound!.paneId);
  return sessionPanes().find(pane => !pane.terminal && !pane.showingNew && paneSession(pane)?.id === bound!.sessionId);
}

function boundSession(): Session | null {
  const pane = boundPane();
  return pane ? paneSession(pane) : away;
}

/** Whether the input box belongs to the bound conversation. An unsent new chat must stay chatless except during sending. */
function here(): boolean {
  if (!bound) return false;
  const focused = focusedPane();
  // The multi-chat input sends to every selected chat, so it never belongs to voice chat.
  if (focused.terminal || multiActive()) return false;
  const sessionId = paneSession(focused)?.id ?? null;
  if (bound.sessionId === null) return focused.id === bound.paneId && (sessionId === null || phase === 'sending');
  return sessionId === bound.sessionId;
}

/** Read the bound conversation that is not on screen, at most once per gap however many changes arrive. */
function refreshAway(): void {
  if (awayTimer) return;
  if (awayBusy) { awayDirty = true; return; }
  awayTimer = window.setTimeout(() => { awayTimer = 0; void fetchAway(); }, Math.max(0, awayAt + AWAY_GAP_MS - Date.now()));
}

async function fetchAway(): Promise<void> {
  const sessionId = bound?.sessionId;
  if (!sessionId || boundPane()) return;
  const epoch = chatEpoch;
  awayBusy = true;
  awayAt = Date.now();
  try {
    const state = await window.lair.sessionState(sessionId, 3);
    if (epoch === chatEpoch && bound?.sessionId === sessionId) { away = state.session ?? null; scheduleRender(); }
  } catch { /* The next change reads it again. */ }
  finally {
    awayBusy = false;
    if (awayDirty) { awayDirty = false; refreshAway(); }
  }
}

// Start and stop

const button = () => document.getElementById('voice-btn') as HTMLButtonElement | null;

/** Require read-aloud and dictation support in a nonterminal pane. */
function voiceChatOffered(): boolean {
  return readAloudAvailable() && dictationAvailable() && !focusedPane().terminal;
}

/** The composer button starts voice chat. The line above the input takes over while it runs. */
function paintButton(): void {
  const node = button();
  if (!node) return;
  const on = phase !== 'off';
  node.classList.toggle('hidden', on || !voiceChatOffered());
  node.setAttribute('aria-pressed', String(on));
  node.disabled = !on && Boolean(startBlock());
  const title = startBlock() || shellText('shell.voiceBtn.title');
  if (node.title !== title) node.title = title;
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
  void begin();
}

/** Open voice chat in the focused pane. The result says nothing about the microphone alone: check that voice chat is still on. */
function begin(): Promise<boolean> {
  const pane = focusedPane();
  bound = { paneId: pane.id, sessionId: paneSession(pane)?.id ?? null, since: Date.now(), noticed: new Set() };
  muted = false;
  // Finished replies and new approval cards arrive as changes without a chat ID.
  stopChanges = window.lair.onChanged((sessionId, _change, scope) => {
    if (scope === 'pane-sets' || scope === 'schedules' || (sessionId && sessionId !== bound?.sessionId) || boundPane()) return;
    refreshAway();
  });
  if (liveChosen()) startLive();
  else warmReader();
  return openMic();
}

/** AI screen command: start as the composer button does, or unmute. Reason is empty when the block has no text of its own. */
export function startVoiceChat(): { reason: string } | { elsewhere: true } | { mic: Promise<boolean> } {
  if (phase !== 'off' && !here()) return { elsewhere: true };
  if (phase !== 'off') return { mic: muted ? unmute() : Promise.resolve(true) };
  const reason = startBlock() || voiceChatBlock();
  if (reason || !voiceChatOffered()) return { reason: reason ?? '' };
  return { mic: begin() };
}

/** What voice chat is doing, for AI screen commands. held is the heard text waiting to be sent. */
export function voiceChatState(): { on: boolean; phase?: string; muted?: boolean; sessionId?: string | null; held: string | null } {
  if (phase === 'off') return { on: false, held: null };
  return { on: true, phase, muted, sessionId: bound?.sessionId ?? null, held: pending?.text ?? null };
}

export type VoiceChatAction = 'end' | 'mute' | 'stop-reading' | 'drop-speech' | 'send' | 'discard' | 'to-input' | 'to-basic';

/** AI screen commands: the buttons of the voice bar. False when that button is not there now. */
export function voiceChatControl(action: VoiceChatAction): boolean {
  if (phase === 'off') return false;
  switch (action) {
    case 'end': endVoiceChat(); return true;
    case 'mute': mute(); return true;
    case 'stop-reading':
      if (phase === 'reading') { interrupting = false; stopReading('user'); return true; }
      if (!live?.speaking()) return false;
      stopLiveSpeech();
      return true;
    case 'to-basic': if (!live) return false; toBasic(); return true;
    case 'drop-speech': {
      // Esc while speaking or transcribing drops only that speech.
      const heard = voiceListenState();
      return (heard === 'speaking' || heard === 'transcribing') && voiceChatEscape();
    }
    default:
      if (!pending || phase === 'sending') return false;
      if (action === 'send') void sendNow();
      else if (action === 'discard') discard();
      else if (here()) toInput();
      else return false;
      return true;
  }
}

function stopLive(): void {
  window.clearInterval(liveTick);
  liveTick = 0;
  live?.close();
  live = null;
}

function startLive(): void {
  const epoch = chatEpoch;
  const current = () => epoch === chatEpoch && phase !== 'off';
  const title = boundSession()?.title ?? '';
  live = openLiveLink(liveStatus()!.provider, uiLocale(), title, {
    task: (callId, text) => {
      if (!current()) return;
      live?.result(callId, TASK_HELD);
      heard(text, true);
    },
    changed: () => { if (current()) paint(); },
    closed: reason => {
      if (!current()) return;
      // Never fall back to another way of listening without the user asking.
      toast(liveClosedText(reason), 8000);
      endVoiceChat();
      void refreshLive();
    },
  });
  liveTick = window.setInterval(paint, 1000);
}

/** Codes and close numbers become a sentence. Other reasons are the company's own words. */
function liveClosedText(reason: string): string {
  if (reason === 'idle') return composerText('composer.voice.liveIdle');
  if (reason === 'timeout' || /^\d+$/.test(reason)) return composerText('composer.voice.liveUnreachable');
  // The choice changed here or in another window, or another window took the connection.
  if (reason === 'off' || reason === 'moved' || reason.includes('live-voice-off')) return composerText('composer.voice.liveClosed', { reason: '' }).trim();
  return composerText('composer.voice.liveClosed', { reason });
}

/** Stop the realtime model's speech. The run's later progress stays unsaid. */
function stopLiveSpeech(): void {
  if (bound?.progress) bound.progress.quiet = true;
  live?.stopSpeaking();
}

/** The user chose to stop paying: save basic voice chat and keep listening with it. */
function toBasic(): void {
  void saveLive({ kind: 'set', mode: 'basic' });
  stopLive();
  openMic();
  // A task that was counting down goes on counting.
  if (pending && !pending.reason) startHold();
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

const joined = (before: string, text: string) => before.trim() ? `${before.replace(/\s+$/, '')} ${text}` : text;

/** Append to a conversation's saved input. False when it has none. */
function keepInDraft(sessionId: string, text: string): boolean {
  const draft = drafts.get(sessionId);
  if (!draft) return false;
  drafts.edit(sessionId, joined(draft.text, text));
  drafts.flushScheduled(sessionId);
  return true;
}

/** Leave unsent speech in the input it was meant for. */
function keepUnsent(text: string): void {
  if (here()) { insertVoiceText(text); return; }
  if (bound?.sessionId) { keepInDraft(bound.sessionId, text); return; }
  const pane = boundPane();
  if (pane?.showingNew) setNewChatText(joined(newChatText(pane), text), pane);
  else carryNewText(focusedPane(), text);
}

/** End voice chat, discarding active recordings and stopping playback while preserving AI runs. */
export function endVoiceChat(): void {
  if (phase === 'off') return;
  const unsent = [pending?.text, ...deferred.map(item => item.text)].filter(Boolean).join(' ');
  if (unsent) keepUnsent(unsent);
  phase = 'off';
  stopHold();
  window.clearTimeout(missingTimer);
  window.clearTimeout(progressTimer);
  window.clearTimeout(awayTimer);
  awayTimer = 0;
  awayAt = 0;
  stopChanges?.();
  stopChanges = null;
  stopLive();
  deferred.length = 0;
  pending = null;
  muted = false;
  mutedForSettings = false;
  cardHeard = false;
  interrupting = false;
  echoes = 0;
  overheard = '';
  generation++;
  chatEpoch++;
  bound = null;
  away = null;
  awayFor = null;
  awayDirty = false;
  cancelVoiceListening();
  if (readingState()?.voice) stopReading('other');
  setVoiceGateOpen(true);
  paint();
  scheduleRender();
}

/** Called last in the Esc chain. Cancel the countdown, discard current speech or held text, otherwise end. */
export function voiceChatEscape(): boolean {
  if (phase === 'off') return false;
  if (phase === 'holding') { discard(); return true; }
  // With another conversation on screen, Esc belongs to it.
  if (!here()) return false;
  const state = voiceListenState();
  if (state === 'speaking' || state === 'transcribing') {
    cardHeard = false;
    dropVoiceUtterance();
    resumeInterrupted();
    // Earlier words that were waiting count down again.
    if (phase === 'listening' && pending && !pending.reason) startHold();
    paint();
    return true;
  }
  if (pending) { discard(); return true; }
  endVoiceChat();
  return true;
}

// Listening

/** Open the microphone unless muted or already open through playback. */
function openMic(): Promise<boolean> {
  if (!bound) return Promise.resolve(false);
  if (phase !== 'sending') phase = 'listening';
  live?.setMuted(muted);
  if (live || muted || voiceListenState() !== null) { paint(); scheduleRender(); return Promise.resolve(true); }
  const mine = ++generation;
  paint();
  scheduleRender();
  const handler = (result: VoiceListenResult) => { onResult(mine, result); };
  return startVoiceListening(handler, () => onSpeech(mine)).then(started => {
    // A stale open discards only its own recording and leaves newer recordings intact.
    if (mine !== generation) { if (started) cancelVoiceListening(handler); return started; }
    if (!started) endVoiceChat();
    return started;
  });
}

/** Confirmed speech stops the countdown for continued speech and pauses playback. */
function onSpeech(mine: number): void {
  if (mine !== generation || !bound) return;
  if (phase === 'holding') { stopHold(); phase = 'listening'; }
  overheard = phase === 'reading' ? readingSpoken() : '';
  if (phase === 'reading') { interrupting = true; pauseReading(); }
  const session = boundSession();
  if (session && voiceCardWaiting(session)) cardHeard = true;
  paint();
  scheduleRender();
}

function resumeInterrupted(): void {
  if (!interrupting) return;
  interrupting = false;
  resumeReading();
}

function onResult(mine: number, result: VoiceListenResult): void {
  // Only voice chat itself cancels its recording.
  if (mine !== generation || !bound || result.kind === 'cancelled') return;
  if (result.kind === 'error') { endVoiceChat(); return; }
  const echo = result.kind === 'text' && Boolean(overheard) && voiceEcho(result.text, overheard);
  overheard = '';
  if (interrupting && phase === 'reading') {
    if (echo || result.kind === 'empty') {
      if (echo) echoes++;
      resumeInterrupted();
      syncGate();
      paint();
      return;
    }
    interrupting = false;
    phase = 'listening';
    stopReading('user');
  }
  interrupting = false;
  // Playback may have been stopped while its echo was being transcribed.
  if (echo) { paint(); return; }
  if (result.kind === 'text') { heard(result.text, result.complete); return; }
  // Preserve card history for other speech still being transcribed.
  if (voiceListenState() === 'idle') cardHeard = false;
  // A cough must not leave the countdown stopped.
  if (phase === 'listening' && pending && !pending.reason) startHold();
  paint();
}

/** Why heard speech must not be sent without the user looking at it, or null. */
function autoBlock(text: string, complete: boolean): HoldReason | null {
  if (!complete) return 'composer.voice.incomplete';
  // Mismatched dictation languages can invent repeated sentences, observed up to 13 repetitions.
  if (repeated(text)) return 'composer.voice.repeated';
  if (invented(text)) return 'composer.voice.unsure';
  const session = boundSession();
  if (session && voiceCardWaiting(session)) return 'composer.voice.cardHeld';
  return null;
}

/** card: the speech began while a card was waiting for the user. */
function heard(text: string, complete: boolean, card = cardHeard): void {
  cardHeard = false;
  // Keep speech heard during sending apart from the outgoing text, and from text whose send is unconfirmed.
  if (phase === 'sending' || pending?.requestId) { deferred.push({ text, complete, card }); return; }
  stopHold();
  phase = 'listening';
  const reason = card ? 'composer.voice.cardHeld' : autoBlock(text, complete);
  // Once something is held, what follows waits with it so nothing goes out unchecked.
  pending = { text: pending ? `${pending.text} ${text}` : text, reason: pending?.reason ?? reason };
  if (!pending.reason) startHold();
  paint();
  scheduleRender();
}

// Countdown and sending

function startHold(): void {
  if (!bound || !pending || muted) return;
  const state = voiceListenState();
  // The next result retries.
  if (state === 'speaking' || state === 'transcribing') return;
  stopHold();
  phase = 'holding';
  const delay = voiceChatSettings().sendDelay * 1000;
  if (!delay) { fire(); return; }
  holdUntil = Date.now() + delay;
  // Only the countdown text changes each second, without a full redraw.
  holdTick = window.setInterval(paint, 1000);
  holdTimer = window.setTimeout(fire, delay);
  paint();
  scheduleRender();
}

function fire(): void {
  stopHold();
  if (phase !== 'holding' || !bound || !pending) return;
  // Recheck for cards appearing during the wait.
  const reason = autoBlock(pending.text, true);
  if (reason) {
    pending.reason = reason;
    phase = 'listening';
    paint();
    scheduleRender();
    return;
  }
  void sendNow();
}

/** A file is still being added to the bound conversation. It goes with the words, so sending waits. */
function attaching(): boolean {
  if (!bound) return false;
  // A file added to a new chat creates it first.
  return bound.sessionId ? app.attachmentBusy.has(bound.sessionId) : app.creating;
}

/**
 * Send through the input box when it shows the bound conversation and is empty, so its checks apply.
 * Otherwise send to the conversation directly and leave the box alone.
 */
async function sendNow(): Promise<void> {
  if (!bound || !pending || phase === 'sending') return;
  stopHold();
  if (attaching()) {
    phase = 'holding';
    holdTimer = window.setTimeout(() => { void sendNow(); }, ATTACH_WAIT_MS);
    paint();
    return;
  }
  const input = voicePromptState();
  // An unconfirmed send is retried directly under its ID.
  const composer = !pending.requestId && here() && !input.text && !input.disabled;
  const session = composer ? null : boundSession();
  // A new chat is created by its first send, which only its input box can do.
  if (!composer && !session) {
    pending.reason = 'composer.voice.notSent';
    phase = 'listening';
    paint();
    return;
  }
  const mine = chatEpoch;
  const item = pending;
  pending = null;
  phase = 'sending';
  paint();
  scheduleRender();
  let sent: { sessionId: string; requestId: string } | null = null;
  if (session) {
    const requestId = item.requestId ?? crypto.randomUUID();
    // The copy of a chat that is off screen can be behind a file just added, so read its files again.
    const attachmentIds = item.attachmentIds
      ?? ((await window.lair.sessionState(session.id, 3).catch(() => null))?.session ?? session).pendingAttachments?.map(file => file.id) ?? [];
    const result = await sendVoiceDirect(session, item.text, requestId, attachmentIds, !live);
    // Voice chat ended meanwhile. Text that did not go out stays with its conversation.
    if (mine !== chatEpoch || !bound) { if (result === 'unsent') keepInDraft(session.id, item.text); return; }
    if (result === 'sent') sent = { sessionId: session.id, requestId };
    else if (result === 'unsent' && !item.requestId) pending = { text: item.text, reason: 'composer.voice.notSent' };
    // It may have arrived. Retrying under the same ID cannot run it twice.
    else pending = { text: item.text, reason: 'composer.voice.unconfirmed', requestId, attachmentIds };
  } else {
    const target = voiceChatTarget();
    if (target && insertVoiceText(item.text)) {
      const outcome = await sendFromVoice({ ...target, text: voicePromptState().text, ...(live ? {} : { spoken: true as const }) }, () => mine === chatEpoch && Boolean(bound));
      if (mine !== chatEpoch || !bound) return;
      // Text that did not go out stays in the input box.
      if (outcome?.accepted) sent = outcome;
      else if (!outcome) toast(composerText('composer.voice.leftInInput'), 5000);
    }
  }
  if (sent && bound) {
    bound.sessionId = sent.sessionId;
    bound.requestId = sent.requestId;
    delete bound.watch;
    // A follow-up can join the reply the user just stopped. What had arrived of it stays unread.
    const stopped = boundSession();
    const turn = stopped?.turns.find(item => item.id === bound!.silenced);
    if (stopped && turn) unread(stopped, turn);
    delete bound.silenced;
    if (bound.progress) bound.progress.quiet = false;
    bound.since = Date.now();
    bound.noticed = new Set();
    if (!boundPane()) refreshAway();
  }
  phase = 'listening';
  for (const next of deferred.splice(0)) heard(next.text, next.complete, next.card);
  paint();
  scheduleRender();
}

function discard(): void {
  if (pending) live?.note(TASK_CANCELLED);
  stopHold();
  pending = null;
  phase = 'listening';
  for (const next of deferred.splice(0)) heard(next.text, next.complete, next.card);
  paint();
  scheduleRender();
}

/** Move the heard text into the input box to edit it. */
function toInput(): void {
  if (!pending || !here()) return;
  // Speech queued behind it moves along, in the order it was said.
  const text = [pending.text, ...deferred.splice(0).map(item => item.text)].join(' ');
  pending = null;
  live?.note(TASK_MOVED);
  discard();
  insertVoiceText(text);
}

// Mute

/** Release the microphone and discard ongoing speech. */
function mute(): void {
  if (phase === 'off') return;
  stopHold();
  muted = true;
  // A mute asked for while Settings is open stays after it closes.
  mutedForSettings = false;
  cardHeard = false;
  live?.setMuted(true);
  live?.stopSpeaking();
  cancelVoiceListening();
  resumeInterrupted();
  if (phase === 'holding') phase = 'listening';
  paint();
  scheduleRender();
}

function unmute(): Promise<boolean> {
  if (phase === 'off') return Promise.resolve(false);
  muted = false;
  // Stopping playback reopens the microphone.
  // Leaving the reading phase first: unlike the stop button this does not silence later progress lines.
  if (phase === 'reading') { phase = 'listening'; stopReading('user'); return Promise.resolve(true); }
  const mic = openMic();
  if (pending && !pending.reason) startHold();
  return mic;
}

/** Do not record behind the settings screen. settings-view.ts calls this on opening and leaving it. */
export function muteVoiceChatForSettings(open: boolean): void {
  if (open && phase !== 'off' && !muted) { mute(); mutedForSettings = true; }
  else if (!open && mutedForSettings) {
    mutedForSettings = false;
    // A reply still being read goes on. The microphone reopens when it ends.
    if (phase === 'reading') { muted = false; paint(); } else unmute();
  }
}

// Reading replies

/** replyOf: the turn whose reply was being read. A stopped notice does not silence any reply. */
function afterReading(mine: number, end: ReadEnd, replyOf?: string): void {
  if (mine !== generation) return;
  echoes = 0;
  interrupting = false;
  if (bound?.progress) bound.progress.at = Date.now();
  if (end === 'stopped-other') { endVoiceChat(); return; }
  if (end !== 'done' && bound && replyOf) bound.silenced = replyOf;
  // Resume listening after done, failed, stopped-user or stopped-dictation unless muted.
  openMic();
  if (pending && !pending.reason && phase === 'listening') startHold();
}

/** Play through the bound conversation's voice. Close the microphone unless speech may interrupt. */
function speak(start: (mine: number) => 'started' | 'recording' | 'unavailable'): void {
  const mine = generation;
  if (!voiceChatSettings().bargeIn) cancelVoiceListening();
  echoes = 0;
  const state = start(mine);
  if (state === 'started') { phase = 'reading'; paint(); scheduleRender(); return; }
  openMic();
}

/** Whether no more text will be added to the reply's last message. */
function replyClosed(turn: Turn): boolean {
  if (turn.status !== 'running' && turn.status !== 'stopping') return true;
  const reply = turn.reply.trim();
  // A tool call follows: the message is complete although the request goes on.
  return /\n\s*$/.test(turn.reply) || Boolean(turn.activity?.some(item => item.kind === 'note' && (item.detail || item.title).trim() === reply));
}

/** A sentence that is complete because more text follows it. */
const SENTENCE_BREAK = /(?:[.?!…]["'”’)\]*_`]*\s+|[。？！]\s*|\n\s*)\S/;

/** The part of a sentence after its first count letters. */
function after(sentence: string, count: number): string {
  let seen = 0;
  for (const found of sentence.matchAll(/[\p{L}\p{N}]/gu)) {
    if (++seen === count) return sentence.slice(found.index + found[0].length).replace(/^[^\p{L}\p{N}]+/u, '');
  }
  return '';
}

/**
 * Sentences of the reply not handed to the voice yet. Sentences are compared by their letters, because later text
 * can join sentences or close markup around one that was already read.
 */
function unread(session: Session, turn: Turn): string[] {
  if (!bound) return [];
  if (bound.read?.turnId !== turn.id) bound.read = { turnId: turn.id, spoken: '', reply: '', closed: false };
  const read = bound.read;
  const closed = replyClosed(turn);
  // Every render passes here, so split the text only when it can hold a new complete sentence.
  if (turn.reply === read.reply && closed === read.closed) return [];
  if (!closed && read.reply && turn.reply.startsWith(read.reply) && !SENTENCE_BREAK.test(turn.reply.slice(Math.max(0, read.reply.length - 8)))) return [];
  read.reply = turn.reply;
  read.closed = closed;
  const sentences = replySentences(session, turn, closed);
  const parts = sentences.map(letters);
  const whole = parts.join('');
  let shared = 0;
  while (shared < whole.length && whole[shared] === read.spoken[shared]) shared++;
  let at = 0;
  const fresh = sentences.flatMap((sentence, index) => {
    const start = at;
    at += parts[index].length;
    if (at <= shared) return [];
    // Cut only when everything read still leads the reply. A rewritten reply can share a first letter by chance.
    if (start < shared && shared === read.spoken.length) return [after(sentence, shared - start)];
    // A folded progress note shifts what follows. A long sentence already read stays read.
    return parts[index].length >= 8 && read.spoken.includes(parts[index]) ? [] : [sentence];
  }).filter(Boolean);
  if (fresh.length) read.spoken = whole;
  return fresh;
}

/** Read what arrived. True when a reading started. */
function startReading(session: Session, turn: Turn): boolean {
  if (bound?.silenced === turn.id) return false;
  const sentences = unread(session, turn);
  if (!sentences.length) return false;
  speak(mine => readReply(session.id, turn.id, sentences, { onEnd: end => afterReading(mine, end, turn.id) }));
  return true;
}

/** Read notices without body text in the last reply's language or the UI language if no reply exists. */
function notice(session: Session, kind: 'askNotice' | 'failNotice'): void {
  if (live) { live.note(kind === 'askNotice' ? TASK_ASKS : TASK_FAILED); return; }
  const last = session.turns.filter(item => item.reply.trim()).at(-1)?.reply ?? '';
  speak(mine => readNotice(session.id, speechText(speechLangForNotice(last))[kind], { onEnd: end => afterReading(mine, end) }));
}

/** End monitoring by clearing the request ID and tracked request. */
function finishWatch(): void {
  if (!bound) return;
  window.clearTimeout(missingTimer);
  window.clearTimeout(progressTimer);
  delete bound.requestId;
  delete bound.watch;
  delete bound.read;
  delete bound.progress;
}

/** The turn carrying the last sent request. */
function watchedTurn(session: Session): Turn | undefined {
  if (!bound?.requestId) return undefined;
  const rid = bound.requestId;
  const owns = (item: Turn) => item.id === rid || item.merged?.some(part => part.id === rid) || item.steers?.some(steer => steer.id === rid);
  // Rejected follow-up instructions returning to the queue leave the tracked request. Clear monitoring and search again.
  if (bound.watch) {
    const watched = session.turns.find(item => item.id === bound!.watch);
    if (!watched || !owns(watched)) delete bound.watch;
  }
  return (bound.watch ? session.turns.find(item => item.id === bound!.watch) : undefined)
    ?? session.turns.find(owns);
}

/** Hand sentences that arrived during playback to the running reading so it goes on without a gap. */
function feedReading(): void {
  const session = boundSession();
  const turn = session ? watchedTurn(session) : undefined;
  if (!session || !turn || bound?.silenced === turn.id || !readingReply(turn.id)) return;
  extendReply(turn.id, unread(session, turn));
}

/** Wake the watch again when something held back becomes due. */
function wakeAt(due: number): void {
  window.clearTimeout(progressTimer);
  progressTimer = window.setTimeout(scheduleRender, due - Date.now());
}

/**
 * While the run works, say its newest progress line. A long silence is answered by saying it still works, except on the
 * paid connection, which closes when there is nothing to say. Approval and answer notices come first.
 */
function sayProgress(session: Session, turn: Turn): void {
  if (!bound || turn.status !== 'running' || bound.silenced === turn.id) return;
  if (bound.progress?.turnId !== turn.id) bound.progress = progressSpeech(turn.id);
  const state = bound.progress;
  if (state.quiet || readingState() || (live && (!live.ready() || live.speaking()))) return;
  let sentence = progressSentence(state, turn, replyClosed(turn), bound.read?.turnId === turn.id ? bound.read.spoken : '', spokenSentences);
  if (sentence) {
    const due = live ? Math.max(state.at + LIVE_PROGRESS_GAP_MS, live.heardAt() + LIVE_PROGRESS_QUIET_MS) : state.at + PROGRESS_GAP_MS;
    if (due > Date.now()) { wakeAt(due); return; }
    state.said.add(letters(sentence));
    state.patience = STILL_WORKING_MS;
  } else {
    if (live) return;
    const due = Math.max(state.at, bound.since) + state.patience;
    if (due > Date.now()) { wakeAt(due); return; }
    state.patience *= 2;
    const last = session.turns.filter(item => item.reply.trim()).at(-1)?.reply ?? '';
    sentence = speechText(speechLangForNotice(last)).stillWorking;
  }
  state.at = Date.now();
  if (live) { live.note(sentence, true); return; }
  speak(mine => readNotice(session.id, sentence, { onEnd: end => {
    // Stopped with the button or Esc, not talked over: speaking leaves the reading phase first.
    if (mine === generation && end === 'stopped-user' && phase === 'reading') state.quiet = true;
    afterReading(mine, end);
  } }));
}

/** Find the last sent request and respond to its state only when audio handling is idle. */
function advanceWatch(): void {
  const session = boundSession();
  if (!bound || !session || !bound.requestId) return;
  const rid = bound.requestId;
  const turn = watchedTurn(session);
  if (!turn) {
    if (session.queue?.some(item => item.id === rid)) return;
    // If an accepted request is missing from both queue and requests, wait briefly. If still missing read a notice and stop monitoring.
    const left = NOT_FOUND_MS - (Date.now() - bound.since);
    if (left > 0) { window.clearTimeout(missingTimer); missingTimer = window.setTimeout(scheduleRender, left + 50); return; }
    finishWatch();
    notice(session, 'failNotice');
    return;
  }
  bound.watch = turn.id;
  // When tracking follow-up instructions with unknown delivery, never read a normal reply regardless of request status.
  if (turn.id !== rid && turn.steers?.some(steer => steer.id === rid && steer.status === 'unknown')) { finishWatch(); notice(session, 'failNotice'); return; }
  if (turn.status === 'failed' || turn.status === 'interrupted' || turn.status === 'unknown') { finishWatch(); notice(session, 'failNotice'); return; }
  if (turn.status === 'completed') {
    // What is left is read first. The watch ends on the pass that finds nothing more.
    if (live) { finishWatch(); live.note(`${TASK_DONE}\n${turn.reply.slice(0, NOTE_REPLY)}`); paint(); return; }
    if (startReading(session, turn)) return;
    if (bound.silenced !== turn.id && !bound.read?.spoken) toast(composerText('composer.read.empty'), 4000);
    finishWatch();
    return;
  }
  if (!live && startReading(session, turn)) return;
  const waiting = (turn.approvals ?? []).filter(approval => approval.status === 'pending').map(approval => approval.id);
  if (turn.status === 'waiting-approval' && !waiting.length) waiting.push(`${turn.id}:waiting`);
  if (!waiting.length) { sayProgress(session, turn); return; }
  const fresh = waiting.find(id => !bound!.noticed.has(id));
  if (!fresh || readingState()) return;
  bound.noticed.add(fresh);
  // Keep monitoring through the notice.
  notice(session, 'askNotice');
}

// Drawing

/** Do not detect speech while the bound conversation's input holds typed text, or after repeated echoes. */
function syncGate(): void {
  if (phase === 'off' || live) return;
  setVoiceGateOpen(echoes < ECHO_LIMIT && !(here() && voicePromptState().text));
}

function view(): VoiceBarView | null {
  if (phase === 'off' || !bound) return null;
  const session = boundSession();
  const heardState = voiceListenState();
  const present = here();
  let state = composerText('composer.voice.listening');
  let hint = composerText('composer.voice.endHint');
  if (muted) { state = composerText('composer.voice.muted'); hint = composerText('composer.voice.mutedHint'); }
  else if (phase === 'sending') { state = composerText('composer.voice.sending'); hint = ''; }
  else if (phase === 'holding' && attaching()) { state = composerText('composer.voice.attaching'); hint = ''; }
  else if (phase === 'holding') { state = composerText('composer.voice.holding', { seconds: Math.max(1, Math.ceil((holdUntil - Date.now()) / 1000)) }); hint = ''; }
  else if (heardState === 'speaking') { /* Listening with the default hint. */ }
  else if (heardState === 'transcribing') { state = composerText('composer.voice.transcribing'); hint = ''; }
  else if (phase === 'reading') {
    state = composerText('composer.voice.reading');
    hint = composerText(heardState !== null && echoes < ECHO_LIMIT ? 'composer.voice.bargeHint' : 'composer.voice.noBargeHint');
  }
  else if (pending?.reason) { state = composerText('composer.voice.held'); hint = composerText(pending.reason); }
  else if (session && voiceCardWaiting(session)) { state = composerText('composer.voice.cardWait'); hint = composerText('composer.voice.cardHint'); }
  else if (present && voicePromptState().text) { state = composerText('composer.voice.paused'); hint = composerText('composer.voice.typing'); }
  else if (sessionRunning(session)) { state = composerText('composer.voice.working'); hint = composerText('composer.voice.workingHint'); }
  if (!muted && phase === 'listening' && !pending && session?.pendingAttachments?.length) hint = composerText('composer.voice.withAttach');
  // The paid connection always says that it is one and for how long.
  if (live) {
    if (!muted && !pending && phase !== 'sending') {
      const doing = !live.ready() ? composerText('composer.voice.liveConnecting')
        : live.speaking() ? composerText('composer.voice.reading') : state;
      state = composerText('composer.voice.liveState', { state: doing });
    }
    const seconds = Math.floor((Date.now() - live.startedAt) / 1000);
    const cost = composerText('composer.voice.liveCost', { time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` });
    // A held task keeps the reason it was held.
    hint = pending?.reason ? `${hint} · ${cost}` : cost;
  }
  const actions: VoiceBarAction[] = [];
  if (phase === 'holding') {
    actions.push({ label: composerText('composer.voice.cancelHold'), run: discard }, { label: composerText('composer.voice.sendNow'), primary: true, run: () => { void sendNow(); } });
  } else if (pending && phase !== 'sending') {
    actions.push({ label: composerText('composer.voice.send'), primary: true, run: () => { void sendNow(); } });
    if (present) actions.push({ label: composerText('composer.voice.toInput'), run: toInput });
    actions.push({ label: composerText('composer.voice.discard'), run: discard });
  }
  if (live) actions.push({ label: composerText('composer.voice.toBasic'), run: toBasic });
  const title = present ? '' : app.snapshot?.sessions.find(item => item.id === bound!.sessionId)?.title ?? '';
  return {
    state, hint, actions, muted, text: pending?.text ?? '',
    live: !muted && (heardState === 'speaking' || phase === 'reading' || Boolean(live?.speaking())),
    paid: Boolean(live),
    away: title ? composerText('composer.voice.away', { title }) : '',
    toggleMute: () => { if (muted) unmute(); else mute(); },
    ...(phase === 'reading' ? { stopReading: () => { interrupting = false; stopReading('user'); } }
      : live?.speaking() ? { stopReading: stopLiveSpeech } : {}),
    end: endVoiceChat,
  };
}

function paint(): void {
  paintButton();
  paintVoiceBar(view());
}

/** On session updates during render check stop conditions, the countdown and the reply to read. */
export function syncVoiceChat(): void {
  if (phase === 'off' || !bound) { paintButton(); return; }
  // A chat just created shows in its pane before the chat list has it.
  if (bound.sessionId ? !sessionExists(bound.sessionId) && !boundPane() : phase !== 'sending' && !here()) { endVoiceChat(); return; }
  if (!readAloudAvailable() || !dictationAvailable() || !inputOpen()) { endVoiceChat(); return; }
  const reading = readingState();
  if (reading && !reading.voice) { endVoiceChat(); return; }
  // End if another composer's recording holds the microphone while unmuted.
  if (!muted && dictationPhase() !== null && voiceListenState() === null) { endVoiceChat(); return; }
  if (bound.sessionId) {
    if (boundPane()) { away = null; awayFor = null; }
    // The first read after leaving the chat does not wait, so a countdown ending just then can still send.
    else if (awayFor !== bound.sessionId) { awayFor = bound.sessionId; awayAt = 0; refreshAway(); }
  }
  syncGate();
  // Pending cards during speech or transcription prevent automatic sending of that utterance. Cards during the countdown stop it.
  const session = boundSession();
  const cardWaiting = Boolean(session && voiceCardWaiting(session));
  const heardState = voiceListenState();
  if (cardWaiting && (heardState === 'speaking' || heardState === 'transcribing')) cardHeard = true;
  if (cardWaiting && phase === 'holding' && pending) {
    stopHold();
    pending.reason = 'composer.voice.cardHeld';
    phase = 'listening';
  }
  // Track replies only when audio is idle. Defer reading during speech, transcription and the countdown.
  if (phase === 'listening' && bound.requestId) {
    const state = voiceListenState();
    if (state === null || state === 'idle') advanceWatch();
  } else if (phase === 'reading' && !interrupting) feedReading();
  paint();
}

export function wireVoiceChat(): void {
  bindVoiceChat({ active: voiceChatActive, echoCancel: () => voiceChatSettings().bargeIn });
  onReadAloudChange(() => { paintButton(); if (phase !== 'off') scheduleRender(); });
  button()?.addEventListener('click', toggleVoiceChat);
  wireVoiceBar();
  document.addEventListener('lair:chat-created', event => {
    const { paneId, sessionId } = (event as CustomEvent<{ paneId: string; sessionId: string }>).detail;
    if (phase !== 'off' && bound && bound.sessionId === null && bound.paneId === paneId) bound.sessionId = sessionId;
  });
  // Use an app-lifetime input listener to update detection immediately on typing or deletion without waiting for render or running per frame.
  document.addEventListener('input', event => {
    if (phase === 'off' || !(event.target instanceof Element) || !event.target.closest('#prompt-input')) return;
    syncGate();
    paint();
  }, true);
  // Enter in the empty input sends during the countdown.
  document.addEventListener('keydown', event => {
    if (phase !== 'holding' || event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    if (!(event.target instanceof Element) || !event.target.closest('#prompt-input') || !here() || voicePromptState().text) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void sendNow();
  }, true);
  // Right-click or menu key on the microphone also starts voice chat. Leave long press to dictation.
  registerContextMenu({
    selector: '#mic-btn',
    build: () => voiceChatOffered() ? [[{
      label: shellText('shell.voiceBtn.aria'),
      icon: 'waveform',
      disabled: startBlock() || undefined,
      hint: shellText('shell.voiceBtn.title'),
      run: toggleVoiceChat,
    }]] : null,
  });
  paint();
}
