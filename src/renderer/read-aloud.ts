// Read replies aloud.
// Read one reply at a time, one sentence after another: local OS voices through the Web Speech API, or audio
// made by the reading voice chosen in settings.
import { t as commonText } from '../shared/i18n/common.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { dictationPhase, voiceListenState } from './dictation.js';
import { replyTextForReading } from './chat.js';
import { hostSupports } from './host-features.js';
import { renderMarkdown } from './markdown.js';
import { toast } from './modals.js';
import { KO_VOICE_PROBE, speechLangOfText, speechText } from './speech-text.js';
import { sessionPanes, paneSession, type Pane } from './state.js';
import type { Session, Turn } from '../shared/contracts.js';
import { BEST_SPEAKERS, READ_STYLES, type BestSpeaker, type ReadStyle } from '../shared/voice-types.js';
import { messageOf, node } from './util.js';
import { onVoiceChange, readerNow, renderVoiceSettings, setComputerVoiceNote, wireVoiceSettings } from './voice-settings.js';
import { uiLocale } from '../shared/i18n/core.js';

export type ReadEnd = 'done' | 'failed' | 'stopped-user' | 'stopped-dictation' | 'stopped-other';
export interface ReadTarget { paneId: string; sessionId: string; turnId?: string }
type Phase = 'speaking' | 'paused';

const SETTINGS_KEY = 'lair-next.read-aloud.v1';
const RATES = [0.8, 1, 1.2, 1.5, 2];
const MAX_SENTENCE = 200;
const START_WAIT_MS = 5000;
const SPEAKING_GAP_MS = 2000;
const WATCH_MS = 500;
const PAUSE_CHECK_MS = 300;
const VOICE_WAIT_MS = 2000;
const notReady = () => composerText('composer.read.notReady');
const HANGUL = /[ㄱ-ㆎ가-힣]/;

interface Run {
  target: ReadTarget | null; // Null for settings preview without captions.
  sentences: string[];
  index: number;
  phase: Phase;
  voice: boolean;
  onEnd?: (end: ReadEnd) => void;
  /** Increment on cancellation or new utterances to discard stale events. */
  utt: number;
  started: boolean;
  ended: boolean; // Sentence finished while paused. Resume at the next sentence or finish if last.
  restart: boolean; // Pause used cancellation. Resume from the current sentence's start.
  utterance: SpeechSynthesisUtterance | null; // Retain to prevent garbage collection from losing events.
  startTimer: number;
  watch: number;
  gapSince: number;
  finished: boolean;
  /** Set when sentences are made into audio instead of being spoken by the OS. */
  clips: Map<number, Promise<ArrayBuffer>> | null;
  player: HTMLAudioElement | null;
}

let current: Run | null = null;
let settled = false; // Whether the initial two seconds elapsed.
const listeners = new Set<() => void>();
let bar: HTMLElement | null = null;
let voiceSignature = '';

const synth = (): SpeechSynthesis | null => (typeof window !== 'undefined' && 'speechSynthesis' in window ? window.speechSynthesis : null);
const isWeb = () => window.lair?.appInfo?.version === 'web';
/** Speech on Linux goes through speech-dispatcher. Android browsers also say Linux but do not. */
const LINUX = /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);

// Voices and settings

let linuxVoices: SpeechSynthesisVoice[] = [];
/** Use only local voices because remote speech can cut out during long readings. */
function localVoices(): SpeechSynthesisVoice[] {
  if (linuxVoices.length) return linuxVoices;
  try {
    const list = synth()?.getVoices().filter(item => item.localService) ?? [];
    if (!LINUX) return list;
    // speech-dispatcher lists every espeak variant ("English+Adam"), over 13,000 entries: too many to choose from,
    // and too many to fetch again for every reply button. Keep the list until voiceschanged.
    linuxVoices = list.filter(item => !item.name.includes('+'));
    return linuxVoices;
  } catch { return []; }
}
/** Compare the whole language code: Konkani is `kok`, which also starts with "ko". */
function speaks(voice: SpeechSynthesisVoice, code: 'ko' | 'en'): boolean {
  const lang = voice.lang.toLowerCase().replace('_', '-');
  return lang === code || lang.startsWith(`${code}-`);
}

export function readAloudAvailable(): boolean { return readerNow() !== 'os' || localVoices().length > 0; }

export function onReadAloudChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** speaker and style belong to the downloadable voice. */
interface ReadSettings { voice: string; rate: number; speaker: BestSpeaker; style: ReadStyle }
function loadSettings(): ReadSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as Partial<ReadSettings>;
    return { voice: typeof raw.voice === 'string' && raw.voice ? raw.voice : 'auto', rate: RATES.includes(Number(raw.rate)) ? Number(raw.rate) : 1,
      speaker: BEST_SPEAKERS.find(item => item === raw.speaker) ?? BEST_SPEAKERS[0], style: READ_STYLES.find(item => item === raw.style) ?? READ_STYLES[0] };
  } catch { return { voice: 'auto', rate: 1, speaker: BEST_SPEAKERS[0], style: READ_STYLES[0] }; }
}
/** True if saved. UI ignores this since playback works even with blocked storage. */
function saveSettings(value: ReadSettings): boolean {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(value)); return true; } catch { return false; }
}

/** Current saved values, allowed rates and local voices for AI UI commands in screen-ai-commands.ts. */
export function readAloudSnapshot(): ReadSettings & { rates: readonly number[]; speakers: readonly BestSpeaker[]; styles: readonly ReadStyle[]; voices: { uri: string; name: string; lang: string }[] } {
  return { ...loadSettings(), rates: RATES, speakers: BEST_SPEAKERS, styles: READ_STYLES,
    voices: localVoices().map(item => ({ uri: item.voiceURI, name: item.name, lang: item.lang })) };
}

/** Save caller-validated speech settings. Return true on success and redraw the settings card if open. */
export function saveReadAloudSettings(patch: Partial<ReadSettings>): boolean {
  const before = loadSettings();
  const saved = saveSettings({ ...before, ...patch });
  if (!saved) return false;
  renderReadSettings();
  // A sample that is playing starts again, so the new speaker or style is heard.
  const after = loadSettings();
  if (sampleRunning() && readerNow() === 'best' && (after.speaker !== before.speaker || after.style !== before.style)) readSample();
  return true;
}

function pickVoice(sentence: string, setting = loadSettings().voice): SpeechSynthesisVoice | undefined {
  const locals = localVoices();
  if (setting !== 'auto') {
    const chosen = locals.find(item => item.voiceURI === setting);
    if (chosen) return chosen;
  }
  // Automatic selection prefers the default then voices excluding macOS novelty voices like Albert and Bubbles.
  const byLang = (code: 'ko' | 'en') => {
    const list = locals.filter(item => speaks(item, code));
    return list.find(item => item.default) ?? list.find(item => !NOVELTY.has(item.name)) ?? list[0];
  };
  // Chromium on Linux marks the alphabetically first voice (Afrikaans) as the default, so follow the app's language there.
  const own = LINUX ? byLang(uiLocale().startsWith('ko') ? 'ko' : 'en') : undefined;
  const fallback = own ?? locals.find(item => item.default) ?? locals.find(item => !NOVELTY.has(item.name)) ?? locals[0];
  // Use the OS default for sentences without Latin letters containing only numbers or symbols to avoid novelty voices such as Albert reading "2".
  if (HANGUL.test(sentence)) return byLang('ko') ?? fallback;
  if (!/[A-Za-z]/.test(sentence)) return fallback;
  return byLang('en') ?? fallback;
}
/** Avoid these macOS novelty voices in automatic selection but honor explicit choices. */
const NOVELTY = new Set(['Albert', 'Bad News', 'Bahh', 'Bells', 'Boing', 'Bubbles', 'Cellos', 'Fred', 'Good News', 'Jester', 'Junior', 'Kathy',
  'Organ', 'Ralph', 'Superstar', 'Trinoids', 'Whisper', 'Wobble', 'Zarvox']);

// Speech text

const BLOCKS = new Set(['P', 'DIV', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'DETAILS', 'SUMMARY', 'SECTION', 'DL', 'DT', 'DD']);

/** Render Markdown in a detached document without loading images. Collect blocks while skipping code and tables. */
function blocksOf(markdown: string): string[] {
  // Use the content language for skipped code, table and link announcements regardless of UI language.
  const words = speechText(speechLangOfText(markdown));
  const doc = new DOMParser().parseFromString(renderMarkdown(markdown), 'text/html');
  doc.querySelectorAll('img, svg, button, script, style').forEach(item => item.remove());
  const skip = (selector: string, label: string) => doc.querySelectorAll(selector).forEach(item => {
    const mark = doc.createElement('p');
    mark.textContent = label;
    item.replaceWith(mark);
  });
  // Replace the entire code wrapper including language and line count. Use the same message for bare pre elements.
  skip('.code-block-wrapper', words.codeSkipped);
  skip('pre', words.codeSkipped);
  skip('table', words.tableSkipped);
  // Strip the localized image prefix and read only original data-alt with an introduction in the content language.
  doc.querySelectorAll('.inline-image-alt').forEach(item => {
    const alt = item.getAttribute('data-alt') ?? '';
    item.replaceWith(doc.createTextNode(alt ? `${words.image}: ${alt}` : words.image));
  });
  const out: string[] = [];
  const walk = (parent: Node) => {
    let buffer = '';
    const flush = () => {
      // A streaming reply can show a bold marker before its closing one arrives.
      const text = buffer.replace(/https?:\/\/\S+/g, words.link).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
      if (text) out.push(text);
      buffer = '';
    };
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) buffer += child.textContent ?? '';
      else if (child instanceof Element) {
        if (child.tagName === 'BR') buffer += ' ';
        else if (BLOCKS.has(child.tagName)) { flush(); walk(child); }
        else buffer += child.textContent ?? '';
      }
    }
    flush();
  };
  walk(doc.body);
  return out;
}

function splitLong(sentence: string): string[] {
  const parts: string[] = [];
  let start = 0;
  while (sentence.length - start > MAX_SENTENCE) {
    let end = start + MAX_SENTENCE;
    let space = -1;
    for (let i = end - 1; i > start; i--) {
      const ch = sentence[i];
      if (ch === ',' || ch === '，' || ch === '、' || ch === ';') {
        end = i + 1;
        space = -1;
        break;
      }
      if (space < 0 && ch === ' ') space = i;
    }
    if (space >= 0) end = space + 1;
    if ((sentence.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
    parts.push(sentence.slice(start, end).trim());
    start = end;
    while (start < sentence.length && /\s/.test(sentence[start])) start++;
  }
  if (start < sentence.length) parts.push(sentence.slice(start));
  return parts;
}

function sentencesOf(blocks: string[]): string[] {
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'sentence' }) : null;
  const out: string[] = [];
  for (const block of blocks) {
    const pieces = segmenter ? Array.from(segmenter.segment(block), item => item.segment) : [block];
    for (const piece of pieces) {
      const text = piece.trim();
      // Symbol-only fragments without pronounceable characters may silently stall and trigger the watchdog.
      if (text && /[\p{L}\p{N}]/u.test(text)) out.push(...splitLong(text));
    }
  }
  return out;
}

// Playback

export function readingState(): { paneId: string; sessionId: string; turnId?: string; phase: Phase; index: number; total: number; sentence: string; voice: boolean } | null {
  const run = current;
  if (!run || !run.target) return null;
  return { paneId: run.target.paneId, sessionId: run.target.sessionId, ...(run.target.turnId ? { turnId: run.target.turnId } : {}),
    phase: run.phase, index: run.index, total: run.sentences.length, sentence: run.sentences[run.index] ?? '', voice: run.voice };
}

function clearTimers(run: Run): void {
  window.clearTimeout(run.startTimer);
  window.clearInterval(run.watch);
  run.startTimer = 0;
  run.watch = 0;
}

function emit(): void {
  paintReadButtons();
  paintBar();
  renderReadSettings();
  for (const listener of [...listeners]) { try { listener(); } catch { /* Isolate listener errors from playback. */ } }
}

function finish(run: Run, end: ReadEnd, notice?: string): void {
  if (run.finished) return;
  run.finished = true;
  clearTimers(run);
  release(run);
  // Sentences made ahead would only delay what comes next.
  if (run.clips && end !== 'done') void window.lair.voice!.sayStop().catch(() => {});
  run.utt++;
  if (current === run) current = null;
  if (end !== 'done') { try { synth()?.cancel(); } catch { /* Already stopped. */ } }
  emit();
  if (notice) toast(notice, 4000);
  run.onEnd?.(end);
}

function fail(run: Run, notice = composerText('composer.read.stopped')): void {
  if (current === run) finish(run, 'failed', notice);
}

/** Fail playback without advancing if start never arrives or expected speech remains inactive too long. */
function arm(run: Run, utt: number): void {
  clearTimers(run);
  if (run.phase === 'paused') return;
  if (!run.started) {
    run.startTimer = window.setTimeout(() => { if (current === run && run.utt === utt && !run.started && run.phase === 'speaking') fail(run); }, START_WAIT_MS);
    return;
  }
  run.gapSince = 0;
  // On Linux a dead speech-dispatcher sends no end event and `speaking` stays true, so bound the sentence by its length too.
  // espeak needs up to about 0.4 s per character (digits, scripts it spells out); allow half as much again.
  const deadline = LINUX ? performance.now() + (10_000 + (run.sentences[run.index]?.length ?? 0) * 600) / loadSettings().rate : Infinity;
  run.watch = window.setInterval(() => {
    if (current !== run || run.utt !== utt || run.phase !== 'speaking') return;
    if (performance.now() > deadline) { fail(run); return; }
    if (synth()?.speaking) { run.gapSince = 0; return; }
    run.gapSince ||= Date.now();
    if (Date.now() - run.gapSince > SPEAKING_GAP_MS) fail(run);
  }, WATCH_MS);
}

function advance(run: Run): void {
  if (run.index + 1 < run.sentences.length) { run.index++; emit(); speak(run); } else finish(run, 'done');
}

function release(run: Run): void {
  const player = run.player;
  if (!player) return;
  run.player = null;
  player.onplaying = player.onended = player.onerror = null;
  player.pause();
  URL.revokeObjectURL(player.src);
}

function clip(run: Run, index: number): Promise<ArrayBuffer> | undefined {
  const text = run.sentences[index];
  if (!run.clips || text === undefined) return;
  let made = run.clips.get(index);
  if (!made) {
    const { speaker, style } = loadSettings();
    made = window.lair.voice!.say(text, { speaker, style });
    made.catch(() => {}); // Reported when this sentence's turn comes.
    run.clips.set(index, made);
  }
  return made;
}

/** Pausing while audio is just starting rejects play() although nothing failed. */
function play(player: HTMLAudioElement | null, failed: (reason: unknown) => void): void {
  player?.play().catch((reason: unknown) => { if ((reason as { name?: string }).name !== 'AbortError') failed(reason); });
}

function playClip(run: Run): void {
  const utt = ++run.utt;
  run.started = run.ended = run.restart = false;
  release(run);
  const made = clip(run, run.index);
  if (!made) { fail(run); return; }
  const stale = () => current !== run || run.utt !== utt;
  const failed = (reason: unknown) => { if (!stale()) fail(run, composerText('composer.read.failed', { error: messageOf(reason) })); };
  made.then(bytes => {
    if (stale()) return;
    const player = new Audio(URL.createObjectURL(new Blob([bytes])));
    player.defaultPlaybackRate = player.playbackRate = loadSettings().rate;
    run.player = player;
    player.onplaying = () => {
      if (stale() || run.started) return;
      run.started = true;
      void clip(run, run.index + 1); // Make the next sentence while this one plays.
      emit();
    };
    player.onended = () => {
      if (stale()) return;
      if (run.phase === 'paused') { run.ended = true; return; }
      advance(run);
    };
    player.onerror = () => failed(player.error?.message || 'audio');
    if (run.phase === 'speaking') play(player, failed);
  }, failed);
}

function speak(run: Run): void {
  if (run.clips) { playClip(run); return; }
  const text = run.sentences[run.index];
  const engine = synth();
  if (!engine || text === undefined) { fail(run); return; }
  const utt = ++run.utt;
  run.started = false;
  run.ended = false;
  run.restart = false;
  const utterance = new SpeechSynthesisUtterance(text);
  const voice = pickVoice(text);
  if (voice) { utterance.voice = voice; utterance.lang = voice.lang; }
  utterance.rate = loadSettings().rate;
  const stale = () => current !== run || run.utt !== utt;
  utterance.onstart = () => {
    if (stale() || run.started) return;
    run.started = true;
    arm(run, utt);
    emit();
  };
  utterance.onend = () => {
    if (stale()) return;
    // An end without a start does not count as read.
    if (!run.started) { fail(run); return; }
    clearTimers(run);
    // Hold ends received during pause until resume.
    if (run.phase === 'paused') { run.ended = true; return; }
    advance(run);
  };
  utterance.onerror = event => {
    // The advanced utterance number already filters interrupted and canceled events from our cancel calls.
    if (stale()) return;
    fail(run, composerText('composer.read.failed', { error: event.error }));
  };
  run.utterance = utterance;
  try {
    if (engine.paused) engine.resume();
    engine.speak(utterance);
  } catch { fail(run); return; }
  arm(run, utt);
}

function begin(target: ReadTarget | null, sentences: string[], voice: boolean, onEnd?: (end: ReadEnd) => void): void {
  stopReading('other');
  const run: Run = { target, sentences, index: 0, phase: 'speaking', voice, onEnd, utt: 0, started: false, ended: false, restart: false, utterance: null,
    startTimer: 0, watch: 0, gapSince: 0, finished: false, clips: readerNow() === 'os' ? null : new Map(), player: null };
  current = run;
  emit();
  speak(run);
}

export function pauseReading(): void {
  const run = current;
  if (!run || run.phase !== 'speaking') return;
  run.phase = 'paused';
  clearTimers(run);
  if (run.clips) { run.player?.pause(); emit(); return; }
  // On Linux a single pause() keeps every later utterance from starting until the app restarts.
  if (LINUX) { cancelForPause(run); emit(); return; }
  const utt = run.utt;
  try { synth()?.pause(); } catch { /* The check below handles this. */ }
  emit();
  window.setTimeout(() => {
    if (current !== run || run.utt !== utt || run.phase !== 'paused' || run.ended || synth()?.paused) return;
    cancelForPause(run); // The OS ignored pause.
  }, PAUSE_CHECK_MS);
}

/** Pause by cancelling; resuming starts this sentence again. */
function cancelForPause(run: Run): void {
  run.utt++;
  run.restart = true;
  try { synth()?.cancel(); } catch { /* Already stopped. */ }
}

export function resumeReading(): void {
  const run = current;
  if (!run || run.phase !== 'paused') return;
  run.phase = 'speaking';
  if (run.ended) { advance(run); return; }
  // Audio that is still being made starts by itself once the phase says so.
  if (run.clips) { play(run.player, () => fail(run)); emit(); return; }
  if (run.restart) { emit(); speak(run); return; }
  const utt = run.utt;
  try { synth()?.resume(); } catch { /* The check below handles this. */ }
  arm(run, utt);
  emit();
  window.setTimeout(() => {
    if (current !== run || run.utt !== utt || run.phase !== 'speaking' || !synth()?.paused) return;
    try { synth()?.cancel(); } catch { /* Already stopped. */ }
    speak(run);
  }, PAUSE_CHECK_MS);
}

export function stopReading(reason: 'user' | 'dictation' | 'other'): void {
  if (current) finish(current, `stopped-${reason}`);
}

export function readAloudEscape(): boolean {
  if (!current?.target) return false; // Only the button stops settings previews.
  stopReading('user');
  return true;
}

function paneOf(target: ReadTarget): Pane | undefined {
  return sessionPanes().find(pane => pane.id === target.paneId && pane.sessionId === target.sessionId && !pane.showingNew);
}

/** The sentence being read and the one before it, to tell an echo of the playback from new speech. */
export function readingSpoken(): string {
  return current ? current.sentences.slice(Math.max(0, current.index - 1), current.index + 1).join(' ') : '';
}

export function readTurn(target: ReadTarget & { turnId: string }): 'started' | 'empty' | 'recording' | 'unavailable' {
  if (dictationPhase() !== null) return 'recording';
  if (!readAloudAvailable()) return 'unavailable';
  const pane = paneOf(target);
  const session = pane ? paneSession(pane) : null;
  // Older replies expanded from previous ranges live in the pane anchor outside session.turns.
  const turn = session?.turns.find(item => item.id === target.turnId) ?? pane?.anchor?.find(item => item.id === target.turnId);
  const sentences = session && turn ? sentencesOf(blocksOf(replyTextForReading(session, turn))) : [];
  if (!sentences.length) return 'empty';
  begin(target, sentences, false);
  return 'started';
}

/** Load a downloaded voice ahead of the first reply. */
export function warmReader(): void {
  if (readerNow() === 'best') void window.lair.voice!.warm().catch(() => {});
}

// Voice chat reads its conversation whether or not a pane shows it, and may keep its own recording open meanwhile.
const voiceBlocked = () => dictationPhase() !== null && voiceListenState() === null;
type VoiceOptions = { onEnd?: (end: ReadEnd) => void };

/** Markdown as the sentences that would be read. */
export const spokenSentences = (markdown: string): string[] => sentencesOf(blocksOf(markdown));

/** Sentences of a reply for voice chat. While text is still arriving the last one may be half written, so it waits. */
export function replySentences(session: Session, turn: Turn, complete: boolean): string[] {
  const all = sentencesOf(blocksOf(replyTextForReading(session, turn)));
  return complete ? all : all.slice(0, -1);
}

export function readReply(sessionId: string, turnId: string, sentences: string[], opts: VoiceOptions = {}): 'started' | 'recording' | 'unavailable' {
  if (voiceBlocked()) return 'recording';
  if (!readAloudAvailable()) return 'unavailable';
  begin({ paneId: '', sessionId, turnId }, [...sentences], true, opts.onEnd);
  return 'started';
}

/** Whether voice chat is reading this reply, so sentences that arrive meanwhile can join it. */
export const readingReply = (turnId: string): boolean => Boolean(current?.voice && current.target?.turnId === turnId);

export function extendReply(turnId: string, sentences: string[]): void {
  if (!readingReply(turnId)) return;
  current!.sentences.push(...sentences);
  // The sentence playing may have had no successor to make ahead until now.
  if (current!.started) void clip(current!, current!.index + 1);
}

export function readNotice(sessionId: string, text: string, opts: VoiceOptions = {}): 'started' | 'recording' | 'unavailable' {
  if (voiceBlocked()) return 'recording';
  const sentences = sentencesOf([text]);
  if (!readAloudAvailable() || !sentences.length) return 'unavailable';
  begin({ paneId: '', sessionId }, sentences, true, opts.onEnd);
  return 'started';
}

/** Check every pane render and stop if the target pane disappears or its chat changes. */
export function syncReadAloud(): void {
  // Resynchronize buttons on reattached replies even when playback state is unchanged.
  // Detached pane.turnNodes miss updates so this pass is their only correction on reattachment.
  // paintReadButton already skips identical writes.
  paintReadButtons();
  const run = current;
  if (!run?.target || run.voice) return;
  if (!paneOf(run.target)) { stopReading('other'); return; }
  paintBar();
}

// Reply action bar speech button

/** Update only text, visibility and accessible name by data-session and data-turn, including reused reply elements. */
export function paintReadButton(button: HTMLElement): void {
  const reading = current?.target?.sessionId === button.dataset.session && current?.target?.turnId === button.dataset.turn && Boolean(button.dataset.turn);
  const label = composerText(reading ? 'composer.read.stopButton' : 'composer.read.button');
  const title = composerText(reading ? 'composer.read.stopTitle' : 'composer.read.title');
  if (button.textContent !== label) button.textContent = label;
  if (button.title !== title) button.title = title;
  // Skip identical writes to avoid triggering mutation observers across panes on every streaming render.
  if (button.getAttribute('aria-label') !== title) button.setAttribute('aria-label', title);
  const hidden = !readAloudAvailable();
  if (button.hidden !== hidden) button.hidden = hidden;
}

function paintReadButtons(): void {
  document.querySelectorAll<HTMLElement>('[data-act="read"]').forEach(paintReadButton);
}

/** Stop active playback on click or read this reply otherwise. */
export function pressReadButton(button: HTMLElement, fallback: Pane): void {
  const sessionId = button.dataset.session ?? '';
  const turnId = button.dataset.turn ?? '';
  if (current?.target?.sessionId === sessionId && current.target.turnId === turnId) { stopReading('user'); return; }
  const pane = sessionPanes().find(item => item.host?.contains(button) && item.sessionId === sessionId) ?? (fallback.sessionId === sessionId ? fallback : undefined);
  if (!pane) { toast(composerText('composer.read.empty')); return; }
  const result = readTurn({ paneId: pane.id, sessionId, turnId });
  if (result === 'recording') toast(notReady(), 4000);
  else if (result === 'empty') toast(composerText('composer.read.empty'), 4000);
}

// Caption bar. Voice chat shows its own line instead.

function barElement(): HTMLElement {
  if (bar) return bar;
  bar = node('div', 'read-aloud-bar');
  const label = node('span', 'read-aloud-label');
  const sentence = node('span', 'read-aloud-sentence');
  const pause = node('button', 'msg-action-btn', composerText('composer.read.pause'));
  pause.type = 'button';
  pause.dataset.role = 'pause';
  pause.addEventListener('click', () => { if (current?.phase === 'paused') resumeReading(); else pauseReading(); });
  const stop = node('button', 'msg-action-btn', commonText('common.stop'));
  stop.type = 'button';
  stop.addEventListener('click', () => stopReading('user'));
  bar.append(label, sentence, pause, stop);
  return bar;
}

function paintBar(): void {
  const state = readingState();
  const pane = state ? sessionPanes().find(item => item.id === state.paneId) : undefined;
  const slot = pane && !pane.terminal && !pane.showingNew ? pane.host?.querySelector<HTMLElement>(':scope > .chat-container > .pane-note-slot') : null;
  if (!state || state.voice || !slot) { bar?.remove(); return; }
  const element = barElement();
  if (element.parentElement !== slot) slot.append(element);
  const [label, sentence, pause] = Array.from(element.children) as HTMLElement[];
  const head = composerText(state.phase === 'paused' ? 'composer.read.headPaused' : 'composer.read.headReading', { i: state.index + 1, n: state.total });
  label.textContent = head;
  sentence.textContent = state.sentence;
  sentence.title = state.sentence;
  pause.textContent = composerText(state.phase === 'paused' ? 'composer.read.resume' : 'composer.read.pause');
}

// Read-aloud settings card

function sampleRunning(): boolean { return Boolean(current && !current.target); }

function sampleText(): string {
  const voice = readerNow() === 'os' ? pickVoice(KO_VOICE_PROBE) : undefined;
  const korean = readerNow() === 'os' ? Boolean(voice && speaks(voice, 'ko')) : uiLocale().startsWith('ko');
  return speechText(korean ? 'ko' : 'en').sample;
}

/** Read the sample line with the chosen voice, for the settings button and AI screen commands. */
export function readSample(): 'started' | 'recording' | 'unavailable' {
  if (dictationPhase() !== null) return 'recording';
  if (!readAloudAvailable()) return 'unavailable';
  begin(null, [sampleText()], false);
  return 'started';
}

function toggleSample(): void {
  if (sampleRunning()) { stopReading('user'); return; }
  if (readSample() === 'recording') toast(notReady(), 4000);
}

function byName(list: SpeechSynthesisVoice[]): SpeechSynthesisVoice[] {
  const rank = (voice: SpeechSynthesisVoice) => speaks(voice, 'ko') ? 0 : speaks(voice, 'en') ? 1 : 2;
  return [...list].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

export function renderReadSettings(): void {
  const state = document.getElementById('read-state');
  const voiceSelect = document.getElementById('read-voice') as HTMLSelectElement | null;
  const rateSelect = document.getElementById('read-rate') as HTMLSelectElement | null;
  const sample = document.getElementById('read-sample') as HTMLButtonElement | null;
  if (!state || !voiceSelect || !rateSelect || !sample) return;
  // Absent on the web page, which has no voice channel.
  const speakerSelect = document.getElementById('read-speaker') as HTMLSelectElement | null;
  const styleSelect = document.getElementById('read-style') as HTMLSelectElement | null;
  // Web forwards dictation to the host. Show only read-aloud settings when the host lacks advertised dictation support.
  const noDictation = isWeb() && !hostSupports('dictation');
  const dictation = document.getElementById('speech-card');
  if (dictation) dictation.hidden = noDictation;
  const locals = localVoices();
  renderVoiceSettings();
  const own = readerNow() !== 'os';
  const available = own || locals.length > 0;
  for (const id of ['read-voice-row', 'read-rate-row', 'read-sample-row']) {
    const row = document.getElementById(id);
    // The voice list belongs to the computer voice.
    if (row) row.hidden = !available || (id === 'read-voice-row' && own);
  }
  // Only the downloadable voice takes a speaker and a style.
  for (const id of ['read-speaker-row', 'read-style-row']) {
    const row = document.getElementById(id);
    if (row) row.hidden = readerNow() !== 'best';
  }
  const settings = loadSettings();
  // A UI language change reloads the window, so these are filled once.
  if (speakerSelect && !speakerSelect.options.length) speakerSelect.replaceChildren(...BEST_SPEAKERS.map(id => new Option(shellText(`shell.readSpeaker.${id}`), id)));
  if (styleSelect && !styleSelect.options.length) styleSelect.replaceChildren(...READ_STYLES.map(id => new Option(shellText(`shell.readStyle.${id}`), id)));
  if (speakerSelect) speakerSelect.value = settings.speaker;
  if (styleSelect) styleSelect.value = settings.style;
  const missing = settings.voice !== 'auto' && !locals.some(item => item.voiceURI === settings.voice);
  const signature = locals.map(item => item.voiceURI).join('\u0000');
  if (signature !== voiceSignature) {
    voiceSignature = signature;
    const options = [new Option(shellText('shell.readVoice.option'), 'auto'), ...byName(locals).map(item => new Option(`${item.name} (${item.lang})`, item.voiceURI))];
    voiceSelect.replaceChildren(...options);
  }
  voiceSelect.value = missing ? 'auto' : settings.voice;
  rateSelect.value = String(settings.rate);
  sample.textContent = sampleRunning() ? shellText('shell.readSampleStop') : shellText('shell.readSampleRow.spLabel');
  let none = '';
  if (!locals.length) {
    none = composerText(settled ? 'composer.read.noVoice' : 'composer.read.checkingVoice');
    if (settled && /Linux/i.test(navigator.userAgent)) none += ` ${composerText('composer.read.linuxNote')}`;
  }
  setComputerVoiceNote(none);
  let text = composerText('composer.read.settingsDesc');
  // Where the computer voice row is drawn it already says so.
  if (!available) text = window.lair.voice ? '' : none;
  else if (missing) text += ` ${composerText('composer.read.missingVoice')}`;
  state.textContent = text;
}

export function wireReadAloud(): void {
  const engine = synth();
  document.getElementById('read-voice')?.addEventListener('change', event => {
    saveSettings({ ...loadSettings(), voice: (event.target as HTMLSelectElement).value || 'auto' });
    renderReadSettings();
  });
  document.getElementById('read-rate')?.addEventListener('change', event => {
    const rate = Number((event.target as HTMLSelectElement).value);
    saveSettings({ ...loadSettings(), rate: RATES.includes(rate) ? rate : 1 });
  });
  document.getElementById('read-speaker')?.addEventListener('change', event => {
    const speaker = BEST_SPEAKERS.find(item => item === (event.target as HTMLSelectElement).value);
    if (speaker) saveReadAloudSettings({ speaker });
  });
  document.getElementById('read-style')?.addEventListener('change', event => {
    const style = READ_STYLES.find(item => item === (event.target as HTMLSelectElement).value);
    if (style) saveReadAloudSettings({ style });
  });
  document.getElementById('read-sample')?.addEventListener('click', toggleSample);
  // Stop only on actual departure. Cancelled or blocked web navigation can fire beforeunload while playback should continue.
  window.addEventListener('pagehide', () => { try { synth()?.cancel(); } catch { /* Window closing. */ } });
  if (engine) {
    // Voices may start empty. Show unavailable after two seconds but recover on voiceschanged.
    engine.addEventListener('voiceschanged', () => { linuxVoices = []; emit(); });
    engine.getVoices();
  }
  window.setTimeout(() => { settled = true; emit(); }, VOICE_WAIT_MS);
  const unsubscribe = onVoiceChange(emit);
  window.addEventListener('pagehide', unsubscribe, { once: true });
  wireVoiceSettings();
  renderReadSettings();
}
