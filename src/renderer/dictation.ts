// Voice dictation follows the placement and gestures of the original Lair microphone button
// and splits recordings at pauses for on-device transcription while the user speaks.
// Composer dictation shows heard text above the box (dictation-preview.ts) and leaves the box alone.
// On stop, transcribe only remaining chunks and insert the result once at the caret. Never send.
// Voice chat recordings (Recording.voice) listen continuously. Create no chunks before speech begins
// in voice-gate.ts. Transcribe each completed utterance, notify voice and keep listening on the same recording.
import { t as commonText } from '../shared/i18n/common.js';
import { t as attentionText } from '../shared/i18n/attention.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t as shellText } from '../shared/i18n/shell.js';
import type { SpeechRunnerChoice, SpeechStatus } from '../shared/contracts.js';
import { confirmDialog, promptModal, toast } from './modals.js';
import { app, carryNewText, drafts, focusedPane, paneSession, livePane, newChatText, rememberDraft, scheduleRender, setNewChatText, type Pane } from './state.js';
import { setRowTarget } from './frame.js';
import { runRowSave, settleRowSave } from './inline-save.js';
import { dictationDeviceConstraint, loadDictationMicrophone, micDeniedText, renderDictationMicrophone, stopMicrophoneTest, wireDictationMicrophone } from './dictation-microphone.js';
import { stopReading } from './read-aloud.js';
import { onSettingsClose, onSettingsPageVisibility, onSettingsShown, revealSetting, settingsPageNow, settingsPageVisible } from './settings-view.js';
import { speechLangOfSetting, speechText } from './speech-text.js';
import { messageOf } from './util.js';
import { asyncReplyDisplay } from '../shared/async-reply.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { HOLD_MS, dictationFieldEntry, dictationTargetOf, type DictationField, type FieldMicEntry } from './dictation-field.js';
import { wireDictationAnywhere } from './dictation-anywhere.js';
import { paintDictationPreview, type DictationPreview } from './dictation-preview.js';
import { dropOriginalOffer, offerOriginal, originalNote } from './dictation-original.js';
import { multiText } from './multi-send.js';
import { paneStashed } from './pane-sets.js';
import { renderAnywhereSettings, wireAnywhereSettings } from './dictation-anywhere-settings.js';
import { megabytes, renderSpeechCleanup, renderSpeechModels, selectedModelId, wireSpeechModels } from './speech-settings.js';
import { feedVoiceGate, medianLevel, newVoiceGate, resetVoiceGate, VOICED_ZCR_MAX, VOICED_ZCR_MIN, zeroCrossRate, type VoiceGate } from './voice-gate.js';

const isWeb = () => window.lair?.appInfo?.version === 'web';
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const RATE = 16_000;
const FRAME = 480; // 30ms
const FRAME_MS = 30;
const MIN_PRESS_MS = 100; // Treat earlier stops as accidental taps.
const PAUSE_FRAMES = Math.round(500 / FRAME_MS); // Split after 0.5 seconds of silence.
const MIN_CHUNK = 3 * RATE;
const MAX_CHUNK = Math.round(13.5 * RATE);
const SEARCH_FRAMES = Math.round(2000 / FRAME_MS);
/** Cap queued chunks per recording to prevent backlog on slow machines (13.5 seconds each, about 3 MB total). */
const MAX_QUEUED = 8;
const MIN_SPEECH_FRAMES = Math.ceil(300 / FRAME_MS);
/** Composer preview interval for open chunks. Increase up to 1.5 times the previous preview latency when slow. */
const PREVIEW_MS = 1500;
const VOICE_QUIET_FRAMES = Math.round(1500 / FRAME_MS); // End a voice chat utterance after 1.5 seconds of silence following speech.
const GATE_FRAMES = 17; // Ring length in voice-gate.ts (about 0.5 seconds)
const PRE_ROLL = RATE / 2; // Include 0.5 seconds before confirmed speech onset.
const IDLE_MAX = 2 * RATE; // Beyond this pre-speech buffer length, keep only the last second.
const IDLE_KEEP_FRAMES = Math.floor(RATE / FRAME);
const MIC_LOST_MS = 5000; // In voice chat, assume microphone disconnection after this long without frames.
const VOICE_TICK_MS = 1000;
const SILENCE_STOP_FRAMES = Math.round(15_000 / FRAME_MS); // Stop tap recordings after 15 seconds without speech.
const MAX_SAMPLES = 120 * RATE; // Stop all recordings at two minutes.
// About -60 dBFS for quiet microphones without gain control. The triple noise floor rule filters noisy rooms.
const SPEECH_LEVEL = 0.001;
/** Ignore audio within this interval after keystrokes. Whisper can repeat previous text when processing typing or deletion noise. */
const KEY_NOISE_MS = 400;
const FLOOR_START = 0.005 / 3; // Start the noise floor above the speech threshold so low room noise does not immediately count as speech.
const micDenied = micDeniedText; // Share permission denial text with the sound check (dictation-microphone.ts).

/**
 * Notify voice chat after transcribing each utterance. Dictation leaves insertion
 * to voice chat via insertVoiceText. 'cancelled' means the recording was discarded.
 */
export type VoiceListenResult =
  | { kind: 'text'; text: string; complete: boolean }
  | { kind: 'empty' }
  | { kind: 'cancelled' }
  | { kind: 'error'; message: string };
export type VoiceHandler = (result: VoiceListenResult) => void;

/**
 * Composer recorder bar (cancel, waveform, time, done). composer.ts builds with buildRecorderBar and updates via paintRecorderBar.
 * While finishing, replace the waveform with waiting text and disable both buttons.
 */
export interface RecorderNote {
  finishing: boolean; time: string; bars: number[]; waiting: string;
  cancelLabel: string; cancelAria: string; doneLabel: string; doneAria: string;
  cancel: () => void; finish: () => void;
}

/** One composer notification matching action and second in composer.ts. Render a recording bar if recorder exists. */
export interface DictationNote { text: string; action?: { label: string; run: () => void }; second?: { label: string; run: () => void }; recorder?: RecorderNote }

/** Composer field key. */
const PROMPT_KEY = 'prompt';

/**
 * Transcript for one utterance (entire recording for ordinary dictation). Reserve slots per chunk and fill in order.
 * Replace partial[i] with each interim transcript for chunk i. Set null on completion or failure to reject late partials.
 */
interface Batch { texts: string[]; /** Final text per chunk before cleanup and the word list. */ raws: string[]; partial: (string | null)[]; failed: string; dropped: boolean }
const newBatch = (): Batch => ({ texts: [], raws: [], partial: [], failed: '', dropped: false });

/** Where composer dictation goes. The box stays untouched while recording. */
interface ComposerTarget {
  /** Where text kept after a failed check shows (keptKey at start). */
  kept: string;
  /** Append to that conversation's input after the user moved elsewhere. */
  save: (text: string) => void;
  release: () => void;
}

const WAVE_BARS = 400; // Keep enough bar history for the widest row. Fit the displayed count to its width.
const WAVE_STEP = 5; // 3px bar plus 2px gap, matching .lair-dict-wave in app.css
const WAVE_MS = 100; // Update the waveform only at this interval (at least 90ms).

interface Recording {
  /** Voice chat callback for each utterance. Continuous listening keeps recording between utterances. */
  voice?: VoiceHandler;
  /** Called on confirmed speech onset in voice chat. */
  onSpeech?: (alone: boolean) => void;
  /** Whether speech onset is confirmed in voice chat. Until then, neither create chunks nor count speech. */
  speaking: boolean;
  gate: VoiceGate;
  /** First frame index for median speech intensity */
  utterFrom: number;
  /** Current batch and completed utterances still being transcribed */
  batch: Batch;
  pending: Batch[];
  /** After Esc, wait for silence so the rest of the discarded sentence cannot start a new utterance. */
  awaitQuiet: boolean;
  /** Queued but unfinished chunk count for backlog limiting */
  queued: number;
  /** Last audio frame arrival (performance.now) for voice chat disconnect detection. */
  lastFrameAt: number;
  /** Remove the voice chat track ended listener. */
  onTrackEnded?: () => void;
  voiceSpeech: number;
  phase: 'starting' | 'recording' | 'finishing';
  /** Field key. The composer uses PROMPT_KEY. */
  key: string;
  /** Target field. After redraw, liveField looks up the replacement by key. */
  field: DictationField;
  /** Can we still insert here? Compare the initial composer pane, session and multi-conversation mode generation with current values. */
  open: () => boolean;
  /** Is this a non-composer field? */
  isField: boolean;
  startText: string;
  selection: [number, number];
  startedAt: number;
  /** Stop time to freeze elapsed time while finishing. Zero while recording. */
  endedAt: number;
  /** Composer dictation only */
  composer?: ComposerTarget;
  /** Composer only, preview of the open chunk (chunkStart to length). On close, transfer to its partial text and clear. */
  preview: string;
  /** Earliest next preview time (performance.now). */
  previewAt: number;
  /** End sample of the previous preview. Resend only after new speech. */
  previewMark: number;
  /** Waveform bars (0 to 1), update time and interval peak */
  wave: number[];
  waveAt: number;
  waveMax: number;
  stopRequested: boolean;
  stream?: MediaStream;
  context?: AudioContext;
  source?: MediaStreamAudioSourceNode;
  processor?: ScriptProcessorNode;
  ticker?: number;
  samples: Float32Array;
  length: number;
  energy: number[];
  speech: boolean[];
  floor: number;
  chunkStart: number;
  chunkSpeech: number;
  silentRun: number;
  lastSpeech: number;
  queue: Promise<void>;
  hints: string;
}

let speech: SpeechStatus | null = null;
// Hooks registered by voice-chat.ts to avoid circular dependencies.
let voiceNote: (() => DictationNote | null) | null = null;
let voiceTap: (() => boolean) | null = null;
let voiceMicState: (() => 'off' | 'listening' | 'muted' | 'reading') | null = null;
/** Allow speech onset detection unless the field contains user text or is locked. Ongoing speech is unaffected. */
let voiceGateOpen = true;
let current: Recording | null = null;
let pointerDown = false;
/** Text kept after a failed final check, by keptKey, until the user inserts or discards it. */
const kept = new Map<string, string>();
/** Last user edit during composer recording (performance.now). Exclude keyboard noise for KEY_NOISE_MS. */
let keyAt = -Infinity;
/** Track one pending preview app-wide since transcription can outlive cancellation and restart. */
let previewInFlight = false;
let pointerId: number | null = null;
let pressAt = 0;
let languageSaving = false;
let runnerSaving = false;

const promptInput = () => el<HTMLTextAreaElement>('prompt-input');
const percent = (status: SpeechStatus) => Math.floor(status.received / status.bytes * 100);
const clock = (ms: number) => { const seconds = Math.floor(ms / 1000); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`; };

// ---- Terminology hints ----

const COMMON = new Set(('the and for are but not you all any can had her was one our out day get has him his how man new now old see two way who did its let put say '
  + 'she too use this that with from have they will your what when make like time just know take into year some them than then look only come over also back '
  + 'after work first well even want because these give most is it in on of to an or be as at by if we do so no up my me he us am go ok yes there their which '
  + 'would about could should other more very here where why were been being does done each few many much must such then those through while http https www com').split(' '));

function hintText(pane: Pane, fieldValue: string): string {
  const session = paneSession(pane);
  const sources: string[] = [];
  const folder = app.snapshot?.workspace.path?.split(/[\\/]/).filter(Boolean).at(-1);
  if (folder) sources.push(folder);
  if (session) {
    sources.push(session.title);
    for (const turn of session.turns.slice(-6)) {
      sources.push(asyncReplyDisplay(turn.prompt), turn.reply.slice(-4000).replace(/^[\uDC00-\uDFFF]/, ''));
      for (const attachment of turn.attachments ?? []) sources.push(attachment.name);
    }
    for (const attachment of session.pendingAttachments ?? []) sources.push(attachment.name);
  }
  sources.push(fieldValue.slice(-4000).replace(/^[\uDC00-\uDFFF]/, ''));
  const scores = new Map<string, number>();
  sources.forEach((text, index) => {
    // Give recent terms slightly more weight.
    const weight = 1 + index / sources.length;
    for (const match of (text || '').matchAll(/[A-Za-z][A-Za-z0-9]*(?:[._\-+#/][A-Za-z0-9]+)*/g)) {
      const word = match[0];
      if (word.length > 40 || COMMON.has(word.toLowerCase())) continue;
      // Keep words of two characters or fewer only if they are all uppercase, such as UI.
      if (word.length <= 2 && word !== word.toUpperCase()) continue;
      scores.set(word, (scores.get(word) ?? 0) + weight);
    }
  });
  const terms = ['Claude', 'Codex', 'Lair', ...[...scores].sort((a, b) => b[1] - a[1]).map(([word]) => word)]
    .filter((word, index, all) => all.indexOf(word) === index).slice(0, 43);
  // Use the dictation language for recognition hints, falling back to the UI language for auto.
  return speechText(speechLangOfSetting(speech?.language)).hint(terms.join(', '));
}

// ---- Recording and chunks ----

function speechIn(recording: Recording, start: number, end: number): number {
  let count = 0;
  for (let frame = Math.ceil(start / FRAME); (frame + 1) * FRAME <= end && frame < recording.speech.length; frame++) if (recording.speech[frame]) count++;
  return count;
}

function pcm(samples: Float32Array): ArrayBuffer {
  const out = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index++) out[index] = Math.max(-1, Math.min(1, samples[index])) * 0x7fff;
  return out.buffer;
}

const plainText = (text: string) => text.replace(/[\s.,:;!?·。，：、]/g, '').toLowerCase();

/**
 * Whisper sometimes echoes terminology hints verbatim on short audio.
 * Discard only a near-matching header before a colon followed by exact hint words. Keep spoken comparisons and lists without colons.
 */
function hintEcho(text: string, hints: string): boolean {
  const at = Math.max(text.indexOf(':'), text.indexOf('：'));
  const cut = Math.max(hints.indexOf(':'), hints.indexOf('：'));
  if (at < 0 || cut < 0) return false;
  const label = plainText(text.slice(0, at));
  const hintLabel = plainText(hints.slice(0, cut));
  const shared = [...label].filter(char => hintLabel.includes(char)).length;
  if (shared * 2 < hintLabel.length) return false;
  const tail = plainText(text.slice(at + 1));
  return Boolean(tail) && plainText(hints.slice(cut + 1)).includes(tail);
}

/** Filter bracket-only annotations such as [music] or (laughter) and echoed hints from transcripts. */
function clean(text: string, hints: string): string {
  return /^[[(（【].*[\])）】]$/.test(text) || hintEcho(text, hints) ? '' : text;
}

/** Queue one chunk. Append the previous chunk's ending to the hints. */
function send(recording: Recording, start: number, end: number): void {
  const speechFrames = speechIn(recording, start, end);
  recording.chunkStart = end;
  recording.chunkSpeech = speechIn(recording, end, recording.energy.length * FRAME);
  // Clear the open preview on close and seed this chunk's partial text with it to keep it visible until finalization.
  const previewText = recording.preview;
  recording.preview = '';
  // Skip chunks with less than 0.3 seconds of speech to prevent hallucinations from silence.
  if (speechFrames < MIN_SPEECH_FRAMES) {
    // Remove any preview of a discarded chunk.
    if (previewText) showHeard(recording);
    return;
  }
  const audio = pcm(recording.samples.subarray(start, end));
  // Keep transcripts and failures in the original batch for per-utterance delivery. Capture its hints too.
  const batch = recording.batch;
  const hints = recording.hints;
  const index = batch.texts.push('') - 1;
  batch.partial[index] = previewText;
  recording.queued++;
  recording.queue = recording.queue.then(async () => {
    try {
      if (current !== recording || batch.dropped) return;
      const previous = batch.texts.slice(0, index).filter(Boolean).join(' ').slice(-80).replace(/^[\uDC00-\uDFFF]/, '');
      // Third argument replaces cumulative partial text for this chunk. Ignore late callbacks after cancellation, discard or completion.
      // Only composer dictation receives partials. Field dictation and voice chat pass no callback.
      const onPartial = recording.composer ? (partial: string) => {
        if (current !== recording || batch.dropped || batch.failed || batch.partial[index] === null) return;
        const text = clean(partial, hints);
        // The engine sends cumulative segments. Keep a longer inherited preview when the first result is its prefix to prevent flicker.
        if (batch.partial[index]?.startsWith(text)) return;
        batch.partial[index] = text;
        showHeard(recording);
      } : undefined;
      const result = await window.lair.speechTranscribe(audio, [hints, previous].filter(Boolean).join(' '), onPartial);
      // An empty final result (no speech, annotation or hint echo) drops the interim text.
      batch.texts[index] = clean(result.text, hints);
      batch.raws[index] = clean(result.raw ?? result.text, hints);
      scheduleRender();
    } catch (reason) {
      // Keep the shown text of a failed chunk so heard speech does not vanish. Later chunks are still transcribed.
      batch.failed ||= messageOf(reason);
      batch.texts[index] = batch.raws[index] = batch.partial[index] ?? '';
    } finally {
      recording.queued--;
      // Clear partials on completion or failure, retaining only final text.
      batch.partial[index] = null;
      showHeard(recording);
    }
  }).catch(reason => { batch.failed ||= messageOf(reason); });
}

/**
 * Retranscribe the open composer chunk (chunkStart to length) during speech only at the end of ingest when due.
 * Allow one preview at a time. Prioritize queued final chunks and send only the latest audio without building a backlog.
 * Compare only numbers until actually sending, then convert audio.
 */
function sendPreview(recording: Recording): void {
  if (!recording.composer || current !== recording || recording.phase !== 'recording') return;
  // Hide previews for discarded batches since no more text will be finalized.
  if (previewInFlight || recording.queued > 0 || recording.batch.dropped) return;
  const start = recording.chunkStart;
  const end = recording.length;
  // Require one second and sufficient speech. chunkSpeech counts speech frames in the open chunk, equivalent to speechIn(chunkStart, length).
  if (end - start < RATE || recording.chunkSpeech < MIN_SPEECH_FRAMES) return;
  // Never resend unchanged audio without new speech since the last preview.
  if (recording.lastSpeech * FRAME <= recording.previewMark) return;
  const batch = recording.batch;
  const hints = recording.hints;
  // No final chunks are pending, so preceding text is final.
  const previous = batch.texts.filter(Boolean).join(' ').slice(-80).replace(/^[\uDC00-\uDFFF]/, '');
  const sentAt = performance.now();
  previewInFlight = true;
  recording.previewMark = end;
  void window.lair.speechTranscribe(pcm(recording.samples.subarray(start, end)), [hints, previous].filter(Boolean).join(' ')).then(result => {
    // Discard late results after chunk closure or recording end.
    if (current !== recording || recording.phase !== 'recording' || recording.batch !== batch || recording.chunkStart !== start) return;
    // Keep the visible preview on empty results, including annotations and echoed hints, to prevent flicker.
    const text = clean(result.text, hints);
    if (!text || text === recording.preview) return;
    recording.preview = text;
    showHeard(recording);
  }, () => {
    // Ignore preview failures without setting batch.failed. Final transcription retries the same audio.
  }).finally(() => {
    previewInFlight = false;
    // Adapt to slower local or remote processing and return to 1.5 seconds when faster.
    recording.previewAt = sentAt + Math.max(PREVIEW_MS, (performance.now() - sentAt) * 1.5);
  });
}

// ---- Heard text above the composer ----

/** Identity of the input the composer currently shows. The multi-chat input is one box whatever is selected. */
function chatKey(pane: Pane): string {
  return app.multiPanes.size > 1 ? 'multi' : `${pane.terminal ? 'terminal' : 'chat'}:${pane.sessionId ?? pane.id}`;
}

/** New chat input moves between panes, so text kept for it shows on any new chat. */
const keptKey = (pane: Pane): string => app.multiPanes.size <= 1 && !pane.terminal && pane.showingNew ? 'new' : chatKey(pane);

const joined = (before: string | undefined, text: string): string => before?.trim() ? `${before.replace(/\s+$/, '')} ${text}` : text;

/** Confirmed chunks first, then pending partials and the open preview. */
function heard(recording: Recording): DictationPreview {
  const { texts, partial } = recording.batch;
  return { kind: 'live', finishing: recording.phase === 'finishing', solid: texts.filter(Boolean).join(' '),
    faint: [...partial, recording.preview].filter(Boolean).join(' ') };
}

function paintPreview(): void {
  if (current?.composer && current.phase !== 'starting' && current.open()) { paintDictationPreview(heard(current)); return; }
  const chat = keptKey(focusedPane());
  const text = kept.get(chat);
  if (!text) { paintDictationPreview(null); return; }
  const discard = () => { kept.delete(chat); paintPreview(); };
  paintDictationPreview({ kind: 'kept', text, discard, insert: () => {
    const field = promptInput();
    if (!inputOpen() || field.disabled || field.readOnly) { toast(inputOpen() ? composerText('composer.block.inputUnavailable') : inputBlockReason(true)); return; }
    putInField(field, text, field.selectionStart, field.selectionEnd, 'composer.dict.tooLong');
    discard();
  } });
}

/** Called on partial and final results. */
function showHeard(recording: Recording): void {
  if (current === recording && recording.composer) paintPreview();
}

// ---- Waveform and recording bar ----

let motionQuery: MediaQueryList | null = null;
const reducedMotion = (): boolean => (motionQuery ??= window.matchMedia('(prefers-reduced-motion: reduce)')).matches;

/** Aggregate audio levels into one bar per WAVE_MS. Keep bars static with reduced motion. */
function trackWave(recording: Recording, block: Float32Array): void {
  if (reducedMotion()) return;
  let sum = 0;
  for (let index = 0; index < block.length; index += 2) sum += block[index] ** 2;
  recording.waveMax = Math.max(recording.waveMax, Math.sqrt(sum / Math.ceil(block.length / 2)));
  const now = performance.now();
  if (now - recording.waveAt < WAVE_MS) return;
  recording.waveAt = now;
  recording.wave.push(Math.min(1, Math.sqrt(recording.waveMax) * 2.2));
  recording.wave.shift();
  recording.waveMax = 0;
  const element = document.querySelector<HTMLElement>('.lair-composer-note.is-recorder');
  if (element && element.dataset.phase === 'recording') paintRecorderBar(element, recorderOf(recording));
}

function recorderOf(recording: Recording): RecorderNote {
  return {
    finishing: recording.phase === 'finishing', time: clock((recording.endedAt || performance.now()) - recording.startedAt),
    bars: recording.wave, waiting: composerText('composer.dict.waiting'),
    cancelLabel: composerText('composer.dict.cancelBtn'), cancelAria: composerText('composer.dict.cancelBtnLabel'),
    doneLabel: composerText('composer.dict.doneBtn'), doneAria: composerText('composer.dict.doneBtnLabel'),
    cancel: () => { if (current === recording && recording.phase === 'recording') cancel(); },
    finish: () => { if (current === recording && recording.phase === 'recording') void finish(recording); },
  };
}

/** Build the notification row with cancel, waveform, time and done only on layout changes at start or finishing. */
export function buildRecorderBar(element: HTMLElement, recorder: RecorderNote): void {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] => {
    const created = document.createElement(tag);
    created.className = className;
    if (text) created.textContent = text;
    return created;
  };
  const button = (id: string, className: string, label: string, aria: string, run: () => void): HTMLButtonElement => {
    const created = make('button', `lair-dict-btn ${className}`, label);
    created.id = id;
    created.type = 'button';
    created.title = aria;
    created.setAttribute('aria-label', aria);
    created.disabled = recorder.finishing;
    // Keep focus and caret in the field on button presses.
    created.addEventListener('mousedown', event => event.preventDefault());
    created.addEventListener('click', run);
    return created;
  };
  element.dataset.phase = recorder.finishing ? 'finishing' : 'recording';
  element.replaceChildren(button('dictation-cancel-btn', 'lair-dict-cancel', recorder.cancelLabel, recorder.cancelAria, recorder.cancel));
  if (recorder.finishing) {
    releaseRecorderWave(element);
    const waiting = make('span', 'lair-dict-wait', recorder.waiting);
    waiting.setAttribute('role', 'status');
    element.append(waiting);
  } else {
    const wave = make('div', 'lair-dict-wave');
    wave.setAttribute('aria-hidden', 'true');
    element.append(wave);
    // Recount bars only on width changes. Detach the single previous observer on rebuild.
    waveObserver?.disconnect();
    waveOwner = element;
    waveObserver = new ResizeObserver(entries => {
      const count = Math.max(1, Math.ceil(entries[entries.length - 1].contentRect.width / WAVE_STEP));
      if (wave.childElementCount === count) return;
      const spans: HTMLElement[] = [];
      for (let index = 0; index < count; index++) spans.push(make('span', ''));
      wave.replaceChildren(...spans);
      paintWave(wave, waveBars);
    });
    waveObserver.observe(wave);
  }
  element.append(make('span', 'lair-dict-time', recorder.time));
  element.append(button('dictation-done-btn', 'lair-dict-done', recorder.doneLabel, recorder.doneAria, recorder.finish));
  paintRecorderBar(element, recorder);
}

/** Update only changed time and bar heights on the existing row. */
export function paintRecorderBar(element: HTMLElement, recorder: RecorderNote): void {
  const time = element.querySelector<HTMLElement>('.lair-dict-time');
  if (time && time.textContent !== recorder.time) time.textContent = recorder.time;
  waveBars = recorder.bars;
  const wave = element.querySelector<HTMLElement>('.lair-dict-wave');
  if (wave) paintWave(wave, recorder.bars);
}

let waveObserver: ResizeObserver | null = null;
let waveOwner: HTMLElement | null = null;

/** Detach the width observer on completion, cancellation or row removal only if this row owns it. Leave other fields alone. */
export function releaseRecorderWave(element: HTMLElement): void {
  if (waveOwner !== element) return;
  waveObserver?.disconnect();
  waveObserver = null;
  waveOwner = null;
}
let waveBars: number[] = [];

/** Align latest history with the right edge (now). Write only changed heights. */
function paintWave(wave: HTMLElement, bars: number[]): void {
  const spans = wave.children;
  const offset = bars.length - spans.length;
  for (let index = 0; index < spans.length; index++) {
    const height = `${Math.round(12 + 88 * (bars[offset + index] ?? 0))}%`;
    const bar = spans[index] as HTMLElement;
    if (bar.style.height !== height) bar.style.height = height;
  }
}

/** Confirm voice chat speech onset. Start the chunk to include the preceding 0.5 seconds and gate interval. */
function beginSpeech(recording: Recording): void {
  const frames = recording.energy.length;
  const now = frames * FRAME;
  recording.speaking = true;
  recording.chunkStart = Math.max(0, now - (GATE_FRAMES * FRAME + PRE_ROLL));
  recording.utterFrom = Math.max(0, frames - GATE_FRAMES);
  recording.chunkSpeech = recording.voiceSpeech = speechIn(recording, recording.chunkStart, now);
  let run = 0;
  for (let frame = frames - 1; frame >= 0 && !recording.speech[frame]; frame--) run++;
  recording.silentRun = run;
  recording.lastSpeech = frames - run;
  // Collect hints only at speech onset.
  recording.hints = hintText(focusedPane(), '');
  window.lair.speechPrepare().catch(reason => {
    endWithError(recording, messageOf(reason), composerText('composer.dict.loadFailed', { reason: messageOf(reason) }));
  });
  // If the previous utterance is still being transcribed, send this one as its continuation.
  recording.onSpeech?.(recording.pending.length === 0);
}

/** End voice chat recording on error. Stop capture, notify, then pass the error to voice. */
function endWithError(recording: Recording, message: string, notice: string): void {
  if (current !== recording) return;
  current = null;
  stopCapture(recording);
  scheduleRender();
  toast(notice);
  recording.voice?.({ kind: 'error', message });
}

/** Clear utterance buffers and await speech without touching the transcription queue. */
function resetUtterance(recording: Recording): void {
  recording.speaking = false;
  resetVoiceGate(recording.gate);
  recording.length = 0;
  recording.energy.length = 0;
  recording.speech.length = 0;
  recording.chunkStart = 0;
  recording.chunkSpeech = 0;
  recording.voiceSpeech = 0;
  recording.silentRun = 0;
  recording.lastSpeech = 0;
  recording.batch = newBatch();
}

/** At utterance end, queue the remaining chunk, then delivery, then clear buffers to keep receiving audio. */
function endUtterance(recording: Recording): void {
  if (current !== recording || !recording.speaking) return;
  const batch = recording.batch;
  const level = medianLevel(recording.energy, recording.utterFrom);
  send(recording, recording.chunkStart, recording.length);
  recording.pending.push(batch);
  recording.queue = recording.queue.then(() => deliver(recording, batch, level));
  resetUtterance(recording);
  scheduleRender();
}

/** Deliver one transcript to voice unless the recording changed or the utterance was discarded. */
function deliver(recording: Recording, batch: Batch, level: number): void {
  const at = recording.pending.indexOf(batch);
  if (at >= 0) recording.pending.splice(at, 1);
  // While finishing on settings open, finish collects text from these batches.
  if (current !== recording || recording.phase !== 'recording' || batch.dropped) return;
  scheduleRender();
  const text = batch.texts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  if (!text) {
    if (batch.failed) {
      toast(composerText('composer.dict.failed', { reason: batch.failed }));
      recording.voice?.({ kind: 'error', message: batch.failed });
      return;
    }
    // Raise the noise floor to this utterance's level to prevent repeated transcription of the same noise.
    if (level > recording.floor) recording.floor = level;
    recording.voice?.({ kind: 'empty' });
    return;
  }
  recording.voice?.({ kind: 'text', text, complete: !batch.failed });
}

function ingest(recording: Recording, block: Float32Array): void {
  const room = Math.min(block.length, MAX_SAMPLES - recording.length);
  recording.samples.set(block.subarray(0, room), recording.length);
  recording.length += room;
  // Exclude keyboard noise from speech counts and pause detection so deletion noise alone never triggers transcription.
  const typing = Boolean(recording.composer) && performance.now() - keyAt < KEY_NOISE_MS;
  while ((recording.energy.length + 1) * FRAME <= recording.length) {
    const start = recording.energy.length * FRAME;
    const samples = recording.samples;
    const checkVoice = recording.voice && !recording.speaking && !recording.awaitQuiet && !typing && voiceGateOpen && recording.queued < MAX_QUEUED;
    let sum = 0;
    let crossings: number | undefined;
    let index = start;
    if (checkVoice) {
      // The first 16 samples bound frame volume from below. Count zero crossings only when this bound is clearly above the noise floor.
      for (; index < start + 16; index++) sum += samples[index] ** 2;
      const lower = Math.sqrt(sum / FRAME);
      if (lower > Math.max(SPEECH_LEVEL, recording.floor * 4)) {
        crossings = 0;
        for (let i = start + 1; i < index; i++) crossings += Number((samples[i - 1] < 0) !== (samples[i] < 0));
        let previous = samples[index - 1];
        for (; index < start + FRAME; index++) {
          const value = samples[index];
          sum += value * value;
          crossings += Number((previous < 0) !== (value < 0));
          previous = value;
        }
      }
    }
    for (; index < start + FRAME; index++) sum += samples[index] ** 2;
    const level = Math.sqrt(sum / FRAME);
    // Lower the noise floor immediately for quieter frames and raise it slowly for louder ones.
    recording.floor = level < recording.floor ? level : recording.floor + (level - recording.floor) * 0.0005;
    const spoken = !typing && level > Math.max(SPEECH_LEVEL, recording.floor * 3);
    recording.energy.push(level);
    recording.speech.push(spoken);
    const frames = recording.energy.length;
    if (recording.voice && !recording.speaking) {
      if (recording.awaitQuiet) {
        recording.silentRun = spoken ? 0 : recording.silentRun + 1;
        if (recording.silentRun >= PAUSE_FRAMES) recording.awaitQuiet = false;
        continue;
      }
      // Before onset, feed only the gate without counting speech or creating chunks. Count zero crossings only above threshold.
      let voiced = false;
      if (spoken && checkVoice) {
        const rate = crossings === undefined ? zeroCrossRate(samples, start, FRAME) : crossings / (FRAME - 1);
        voiced = rate >= VOICED_ZCR_MIN && rate <= VOICED_ZCR_MAX;
      }
      if (!feedVoiceGate(recording.gate, voiced)) continue;
      beginSpeech(recording);
    } else if (spoken) { recording.voiceSpeech++; recording.silentRun = 0; recording.lastSpeech = frames; recording.chunkSpeech++; }
    else recording.silentRun++;
    const chunk = frames * FRAME - recording.chunkStart;
    if (!recording.chunkSpeech) {
      // Keep only 0.5 seconds of leading silence.
      if (chunk > RATE) recording.chunkStart = frames * FRAME - RATE / 2;
    } else if (recording.silentRun >= PAUSE_FRAMES && chunk >= MIN_CHUNK) {
      send(recording, recording.chunkStart, (frames - Math.floor(recording.silentRun / 2)) * FRAME);
    } else if (chunk >= MAX_CHUNK) {
      // After 13.5 seconds without pause, split at the quietest point in the last two seconds.
      let best = frames - 1;
      for (let frame = frames - SEARCH_FRAMES; frame < frames; frame++) if (recording.energy[frame] < recording.energy[best]) best = frame;
      send(recording, recording.chunkStart, best * FRAME + FRAME / 2);
    }
  }
  if (recording.voice) {
    // Voice chat survives 15 seconds of silence and the two-minute limit. On utterance end or two minutes, transcribe only that utterance and keep listening.
    if (recording.speaking) {
      if (recording.length >= MAX_SAMPLES || recording.queued >= MAX_QUEUED || (recording.voiceSpeech >= MIN_SPEECH_FRAMES && recording.silentRun >= VOICE_QUIET_FRAMES)) endUtterance(recording);
    } else if (recording.length > IDLE_MAX) {
      // Avoid accumulating pre-speech audio. Shift only the last second, longer than the gate interval, to the front.
      const drop = recording.energy.length - IDLE_KEEP_FRAMES;
      const dropSamples = drop * FRAME;
      recording.samples.copyWithin(0, dropSamples, recording.length);
      recording.length -= dropSamples;
      recording.energy.splice(0, drop);
      recording.speech.splice(0, drop);
      recording.chunkStart = 0;
      recording.lastSpeech = Math.max(0, recording.lastSpeech - drop);
      recording.silentRun = Math.min(recording.silentRun, recording.energy.length);
    }
    return;
  }
  if (recording.length >= MAX_SAMPLES) void finish(recording, composerText('composer.dict.stopMax'));
  else if (!pointerDown && recording.energy.length - recording.lastSpeech >= SILENCE_STOP_FRAMES) void finish(recording, composerText('composer.dict.stopSilence'));
  // Check composer preview timing per audio block without a timer. sendPreview skips while finishing.
  if (recording.composer && !previewInFlight && performance.now() >= recording.previewAt) sendPreview(recording);
}

function stopCapture(recording: Recording): void {
  window.clearInterval(recording.ticker);
  // Detach the track ended listener before stopping the track ourselves.
  recording.onTrackEnded?.();
  delete recording.onTrackEnded;
  if (recording.processor) recording.processor.onaudioprocess = null;
  recording.processor?.disconnect();
  recording.source?.disconnect();
  for (const track of recording.stream?.getTracks() ?? []) track.stop();
  void recording.context?.close().catch(() => {});
}

/** Lightweight recording clock update registered at startup by composer.ts to avoid circular imports. */
let dictationTick: (() => void) | null = null;
export function setDictationTick(fn: () => void): void { dictationTick = fn; }

/** Expose the recording phase to prevent overlap with read-aloud and voice chat. */
export function dictationPhase(): 'starting' | 'recording' | 'finishing' | null { return current?.phase ?? null; }

/** Whether this computer supports dictation and should show the microphone button. */
export function dictationAvailable(): boolean { return Boolean(speech?.available); }

/** Field recording state for dictation-anywhere.ts. Null for composer dictation and voice chat. */
export interface FieldDictationState {
  phase: 'starting' | 'recording' | 'finishing';
  /** Target field, refreshed after redraw or null when closed. */
  field: DictationField | null;
  elapsedMs: number;
}

/** Current field recording state, or null outside field recording. */
export function fieldDictationState(): FieldDictationState | null {
  const recording = current;
  if (!recording?.isField || recording.voice) return null;
  return { phase: recording.phase, field: liveField(recording), elapsedMs: recording.phase === 'recording' ? performance.now() - recording.startedAt : 0 };
}

/** 'dictation' means ordinary composer or field recording. 'other' means conversation recording or voice chat blocks a new start. */
export function dictationBusy(): 'none' | 'dictation' | 'other' {
  if (current && !current.voice) return 'dictation';
  return current || (voiceMicState?.() ?? 'off') !== 'off' ? 'other' : 'none';
}

/** Start field recording via start(undefined, entry). Generate a key for unregistered fields. */
export function startFieldDictation(field: DictationField): Promise<boolean> { return start(undefined, dictationFieldEntry(field)); }

/** Start composer recording through the existing chat path with no arguments to start. */
export function startPromptDictation(): Promise<boolean> { return start(); }

/** Finish and transcribe ordinary composer or field recording, immediately after startup if pending. Leave voice chat recording alone. */
export function finishDictation(): void {
  const recording = current;
  if (!recording || recording.voice) return;
  if (recording.phase === 'starting') recording.stopRequested = true;
  else if (recording.phase === 'recording') void finish(recording);
}

/** Discard ordinary recording without affecting voice chat recording. */
export function cancelDictation(): void { if (current && !current.voice) cancel(); }

/** Report whether held down. While held, disable automatic stop after 15 seconds without speech. */
export function holdDictation(held: boolean): void { pointerDown = held; }

/** Subscribe to phase changes checked each render and 500ms ticks during field recording. The field module registers and receives an unsubscribe function. */
let fieldListener: ((tick?: boolean) => void) | null = null;
/** A true tick means a 500ms time update without remeasuring position. Otherwise the phase changed. */
function onFieldDictation(listener: (tick?: boolean) => void): () => void {
  fieldListener = listener;
  return () => { if (fieldListener === listener) fieldListener = null; };
}

/**
 * Hooks registered by voice-chat.ts. tap returns true when voice chat handles the composer microphone, always when enabled.
 * note supplies composer notification text. micState controls button appearance.
 */
export function bindVoiceChat(hooks: { tap: () => boolean; note: () => DictationNote | null; micState: () => 'off' | 'listening' | 'muted' | 'reading' }): void {
  voiceTap = hooks.tap;
  voiceNote = hooks.note;
  voiceMicState = hooks.micState;
}

/**
 * Start continuous voice chat recording. False means startup failed (consent, model, locked input, etc.) with no result callbacks.
 * On success, call onResult per transcribed utterance and onSpeech on confirmed onset.
 */
export async function startVoiceListening(onResult: VoiceHandler, onSpeech: (alone: boolean) => void): Promise<boolean> { return start(onResult, undefined, onSpeech); }

/** Discard voice chat recording without retaining text when ending voice chat. Leave ordinary recording alone. */
export function cancelVoiceListening(only?: VoiceHandler): void {
  // If only is supplied, discard only recordings started by that handler so a delayed earlier microphone open cannot stop a newer recording.
  if (current?.voice && (!only || current.voice === only)) cancel(true);
}

/** Voice chat listening state or null without recording. Speaking takes precedence over pending transcription batches. */
export function voiceListenState(): 'idle' | 'speaking' | 'transcribing' | null {
  const recording = current;
  if (!recording?.voice) return null;
  if (recording.speaking) return 'speaking';
  return recording.pending.length ? 'transcribing' : 'idle';
}

/** End and transcribe current speech on microphone press. */
export function finishVoiceUtterance(): void {
  const recording = current;
  if (recording?.voice && recording.speaking && recording.phase === 'recording') endUtterance(recording);
}

/** Esc discards current speech and all utterances being transcribed. Keep recording. */
export function dropVoiceUtterance(): void {
  const recording = current;
  if (!recording?.voice) return;
  for (const batch of recording.pending) batch.dropped = true;
  if (recording.speaking) {
    recording.batch.dropped = true;
    resetUtterance(recording);
    recording.awaitQuiet = true;
  }
  scheduleRender();
}

/** Enable onset detection without affecting ongoing speech. */
export function setVoiceGateOpen(open: boolean): void { voiceGateOpen = open; }

/** Target recording field. Resolve replacements by key after redraw or return null if missing. */
function liveField(recording: Recording): DictationField | null {
  if (recording.field.isConnected) return recording.field;
  const found = document.querySelector<DictationField>(`[data-dictation-key="${CSS.escape(recording.key)}"]`);
  if (!found) return null;
  recording.field = found;
  return found;
}

/** Block insertion for missing fields, switched composer conversations, locks including parent fieldsets, and hidden non-composer fields. */
function fieldShut(recording: Recording): boolean {
  const field = liveField(recording);
  return !field || !recording.open() || field.matches(':disabled') || field.readOnly
    || (recording.isField && (!field.checkVisibility() || dictationTargetOf(field) !== field));
}

async function start(voice?: VoiceHandler, entry?: FieldMicEntry, onSpeech?: (alone: boolean) => void): Promise<boolean> {
  if (!inputOpen()) { toast(inputBlockReason(true)); return false; }
  const field: DictationField = entry?.field ?? promptInput();
  if (current || field.disabled || (entry && (field.readOnly || !field.isConnected))) return false;
  const pane = focusedPane();
  const { sessionId, showingNew, terminal } = pane;
  const generation = app.multiGeneration;
  const multi = app.multiPanes.size > 1;
  const sameChat = () => focusedPane() === pane && pane.sessionId === sessionId && pane.showingNew === showingNew
    && pane.terminal === terminal && generation === app.multiGeneration;
  const status = speech ?? (speech = await window.lair.speechStatus().catch(() => null));
  if (!entry && !voice && !sameChat()) return false;
  if (!status?.available) { toast(status?.unavailable ?? composerText('composer.dict.noBuild')); return false; }
  // Remote host transcription requires a ready host model. Do not suggest a local model download.
  if (status.runner?.where === 'host') {
    if (!status.runner.ready) {
      // On web, offer navigation to dictation settings for downloading the host model.
      if (isWeb()) toast(composerText('composer.dict.webHostNotReady', { host: status.runner.hostName }), 8000, undefined,
        { label: attentionText('attention.openSettings'), run: () => revealSetting({ page: 'speech', row: 'row-speech-model' }) });
      else toast(composerText('composer.dict.hostNotReady', { host: status.runner.hostName }), 8000);
      return false;
    }
  } else if (status.state !== 'ready') { await offerDownload(status); return false; }
  if (current) return false;
  // Recording and read-aloud are mutually exclusive. Stop reading when recording starts.
  // Only the composer supports handoff to voice chat. For a field recording, stop read-aloud as 'other' so voice chat ends instead of waiting for a handoff.
  stopReading(entry ? 'other' : 'dictation');
  // Close the settings sound check first if it owns the microphone. Dictation stops that check.
  stopMicrophoneTest();
  let open: () => boolean;
  if (entry?.options.begin) {
    const begun = entry.options.begin();
    if (!begun) return false;
    open = begun;
  } else if (entry) {
    open = () => liveField(recording) !== null;
  } else if (voice) {
    // Insert only if the composer pane, session and multi-conversation generation still match those at startup.
    open = sameChat;
  } else {
    const chat = chatKey(pane);
    open = () => chatKey(focusedPane()) === chat;
  }
  // Focus the field before reading the caret and selection.
  if (entry) field.focus({ preventScroll: true });
  // Composition started before recording has no observed compositionstart. Blur once to commit before reading the baseline.
  else if (!voice && document.activeElement === field) { field.blur(); field.focus({ preventScroll: true }); }
  const length = field.value.length;
  const selection: [number, number] = [field.selectionStart ?? length, field.selectionEnd ?? length];
  let composer: ComposerTarget | undefined;
  if (!voice && !entry) {
    // Mark keyboard noise only for composer edits. Preserve speech detection for keys like Shift, field recordings and voice chat.
    const edited = () => { keyAt = performance.now(); };
    field.addEventListener('input', edited);
    composer = {
      kept: keptKey(pane),
      save(text) {
        const draft = sessionId ? drafts.get(sessionId) : undefined;
        // A pane kept by another set is not on screen but still owns its input.
        const open = livePane(pane) || paneStashed(pane);
        if (multi) rememberDraft(joined(multiText(), text), pane, true);
        else if (terminal && open && pane.terminal === terminal) rememberDraft(joined(terminal.draft, text), pane, false);
        else if (!terminal && showingNew) {
          // A closed pane's draft already moved on, so add to the carried new chat text instead.
          if (open && pane.showingNew) setNewChatText(joined(newChatText(pane), text), pane);
          else carryNewText(pane, text);
        } else if (!terminal && sessionId && draft) {
          drafts.edit(sessionId, joined(draft.text, text));
          drafts.flushScheduled(sessionId);
        } else toClipboard(text, composerText('composer.dict.toClipboard'));
      },
      release: () => field.removeEventListener('input', edited),
    };
  }
  const recording: Recording = {
    ...(voice ? { voice } : {}), ...(voice && onSpeech ? { onSpeech } : {}), voiceSpeech: 0,
    speaking: false, gate: newVoiceGate(), utterFrom: 0, batch: newBatch(), pending: [], awaitQuiet: false, queued: 0, lastFrameAt: 0,
    phase: 'starting', key: entry?.options.key ?? PROMPT_KEY, field, open, isField: Boolean(entry), startText: field.value,
    selection, startedAt: 0, endedAt: 0, stopRequested: false,
    ...(composer ? { composer } : {}),
    preview: '', previewAt: 0, previewMark: 0,
    wave: Array<number>(WAVE_BARS).fill(0), waveAt: 0, waveMax: 0,
    samples: new Float32Array(MAX_SAMPLES), length: 0, energy: [], speech: [], floor: FLOOR_START,
    // Collect voice chat hints at speech onset.
    chunkStart: 0, chunkSpeech: 0, silentRun: 0, lastSpeech: 0, queue: Promise.resolve(), hints: voice ? '' : hintText(pane, field.value),
  };
  current = recording;
  scheduleRender();
  let stream: MediaStream;
  try {
    // Capture raw audio. Automatic gain control boosts startup audio and distorts the first chunk.
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1, ...dictationDeviceConstraint() } });
  } catch (reason) {
    const message = reason instanceof DOMException && (reason.name === 'NotAllowedError' || reason.name === 'SecurityError')
      ? micDenied()
      // If the selected microphone fails to open, prompt for reselection in settings without switching devices.
      : loadDictationMicrophone() && reason instanceof DOMException && (reason.name === 'NotFoundError' || reason.name === 'OverconstrainedError')
        ? composerText('composer.dict.micUnavailable')
        : reason instanceof DOMException && (reason.name === 'NotFoundError' || reason.name === 'DevicesNotFoundError')
        ? composerText('composer.dict.micNone')
        : composerText('composer.dict.micOpenFailed', { reason: messageOf(reason) });
    recording.composer?.release();
    if (current === recording) { current = null; scheduleRender(); toast(message); recording.voice?.({ kind: 'error', message }); }
    return true;
  }
  if (current !== recording) { for (const track of stream.getTracks()) track.stop(); return true; }
  recording.stream = stream;
  // Device removal ends the voice chat track. Report this to avoid indicating listening after capture stops.
  const track = recording.voice ? stream.getAudioTracks()[0] : undefined;
  if (track) {
    const lost = () => { const message = composerText('composer.voice.micLost'); endWithError(recording, message, message); };
    track.addEventListener('ended', lost);
    recording.onTrackEnded = () => track.removeEventListener('ended', lost);
  }
  // Preload the model only after successfully opening the microphone.
  window.lair.speechPrepare().catch(reason => {
    if (current !== recording) return;
    current = null;
    stopCapture(recording);
    recording.composer?.release();
    scheduleRender();
    toast(composerText('composer.dict.loadFailed', { reason: messageOf(reason) }));
    recording.voice?.({ kind: 'error', message: messageOf(reason) });
  });
  try {
    const context = new AudioContext({ sampleRate: RATE });
    recording.context = context;
    const source = context.createMediaStreamSource(stream);
    // Processor compatible with the workspace script-src 'self' policy. Receive 1024 samples (64ms) per block.
    // Use 4096 samples (256ms) for long-running voice chat to reduce main thread wakeups. Detection still uses 30ms frames for equal precision.
    const processor = context.createScriptProcessor(voice ? 4096 : 1024, 1, 1);
    processor.onaudioprocess = event => {
      if (current === recording && recording.phase === 'recording') {
        recording.lastFrameAt = performance.now();
        const block = event.inputBuffer.getChannelData(0);
        ingest(recording, block);
        if (recording.composer && current === recording) trackWave(recording, block);
      }
    };
    source.connect(processor);
    processor.connect(context.destination);
    void context.resume().catch(() => {});
    Object.assign(recording, { source, processor, phase: 'recording', startedAt: performance.now(), lastFrameAt: performance.now() });
    // Update only composer guidance every 500ms, falling back to a full render without registration. Voice chat checks frame arrival every second
    // and updates text only while speaking or transcribing. Listening alone requires no render.
    recording.ticker = window.setInterval(() => {
      if (recording.voice) {
        if (performance.now() - recording.lastFrameAt > MIC_LOST_MS) {
          const message = composerText('composer.voice.micLost');
          endWithError(recording, message, message);
        } else if (recording.speaking || recording.pending.length) (dictationTick ?? scheduleRender)();
        return;
      }
      if (!recording.isField) {
        // Leaving the conversation ends the recording. finish() saves the text to that conversation.
        if (recording.open()) (dictationTick ?? scheduleRender)();
        else void finish(recording);
        return;
      }
      // Release the microphone when the field closes. Both finish and cancel stop tracks via stopCapture.
      if (fieldShut(recording)) {
        if (recording.voiceSpeech === 0) cancel(true);
        else void finish(recording);
        return;
      }
      fieldListener?.(true); // Update only elapsed time in the pill.
    }, recording.voice ? VOICE_TICK_MS : 500);
    scheduleRender();
    if (recording.stopRequested) void finish(recording);
  } catch (reason) {
    stopCapture(recording);
    recording.composer?.release();
    if (current === recording) {
      current = null;
      scheduleRender();
      const message = composerText('composer.dict.micOpenFailed', { reason: messageOf(reason) });
      toast(message);
      recording.voice?.({ kind: 'error', message });
    }
  }
  return true;
}

/** Suggest checking the input device if no speech frames arrived. Call only without a transcript. */
function noSpeechText(recording: Recording): string {
  const device = recording.stream?.getAudioTracks()[0]?.label;
  if (recording.voiceSpeech !== 0) return composerText('composer.dict.noSpeech');
  return device ? composerText('composer.dict.micSilentDevice', { device }) : composerText('composer.dict.micSilent');
}

/** On stop, transcribe remaining chunks, concatenate and insert once. */
async function finish(recording: Recording, notice = ''): Promise<boolean> {
  if (current !== recording || recording.phase !== 'recording') return false;
  recording.phase = 'finishing';
  recording.endedAt = performance.now();
  stopCapture(recording);
  scheduleRender();
  if (!notice && !recording.voice && performance.now() - recording.startedAt < MIN_PRESS_MS) {
    current = null;
    recording.composer?.release();
    scheduleRender();
    return true;
  }
  if (notice) toast(notice);
  // Voice chat reaches here only on settings open. Collect all pending and current utterances since deliver skips while finishing.
  const batches = [...recording.pending, recording.batch].filter(batch => !batch.dropped);
  // Transcribe only confirmed voice chat speech. Discard unconfirmed noise.
  if (!recording.voice || recording.speaking) send(recording, recording.chunkStart, recording.length);
  await recording.queue;
  const composer = recording.composer;
  // Detach the keyboard noise monitor first because insert below emits input events.
  composer?.release();
  if (current !== recording) return false;
  current = null;
  scheduleRender();
  const text = batches.flatMap(batch => batch.texts).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  const failed = batches.find(batch => batch.failed)?.failed ?? '';
  if (!text) {
    if (failed) toast(composerText('composer.dict.failed', { reason: failed }));
    // Show no message for silent voice chat recordings that were merely listening.
    // With no speech frames, offer Change microphone linking to the dictation microphone row in settings.
    else if (recording.voice) { /* Finish silently. */ }
    else if (recording.voiceSpeech === 0) toast(noSpeechText(recording), 8000, undefined,
      { label: composerText('composer.dict.micChange'), run: () => revealSetting({ page: 'speech', row: 'speech-microphone-row' }) });
    else toast(noSpeechText(recording));
    recording.voice?.(failed ? { kind: 'error', message: failed } : { kind: 'empty' });
    return !failed;
  }
  if (failed) toast(composerText('composer.dict.partialFailed', { reason: failed }));
  if (composer) {
    // Keep unconfirmed text above the composer for the user to decide.
    if (failed) { kept.set(composer.kept, joined(kept.get(composer.kept), text)); return false; }
    // The user moved to another conversation. Its input receives the text.
    if (!recording.open()) { composer.save(text); return false; }
  }
  const original = batches.flatMap(batch => batch.raws).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  const inserted = insert(recording, text, original);
  recording.voice?.(inserted ? { kind: 'text', text, complete: !failed } : { kind: 'empty' });
  return inserted && !failed;
}

/** On clipboard failure, keep the transcript in a modal instead of a toast. Allow copying the last visible text again until cancellation. */
async function keepTranscript(text: string, notice: string): Promise<void> {
  // Modal confirmation trims whitespace. Capture exact displayed text separately for copying and reopening.
  let raw = text;
  const shown = await promptModal({ title: composerText('composer.dict.copyFailedTitle'), value: text, multiline: true,
    maxLength: Math.max(text.length, 1), confirmLabel: composerText('composer.dict.copyConfirm'),
    field: input => () => (raw = input.value) });
  if (shown === null) return;
  try { await window.lair.copyText(raw); toast(notice); }
  catch { await keepTranscript(raw, notice); }
}

/** Send the transcript to the clipboard instead of the field. Preserve it in a modal on failure. */
function toClipboard(text: string, notice: string): void {
  void window.lair.speechCopy(text).then(() => toast(notice), () => keepTranscript(text, notice));
}

/** Return true for field insertion and false for clipboard fallback. */
function insert(recording: Recording, text: string, original: string): boolean {
  const field = liveField(recording);
  // Use the clipboard without inserting if the field closed, the composer switched conversations or the field locked after startup.
  if (!field || fieldShut(recording)) {
    toClipboard(text, composerText(recording.isField ? 'composer.dict.fieldClosed' : 'composer.dict.toClipboard'));
    return false;
  }
  const length = field.value.length;
  const [start, end] = field.value === recording.startText ? recording.selection : [field.selectionStart ?? length, field.selectionEnd ?? length];
  if (!putInField(field, text, start, end, 'composer.dict.tooLong')) return false;
  if (recording.composer) {
    offerOriginal(keptKey(focusedPane()), field, start, text, original);
    scheduleRender();
  }
  return true;
}

/** Offer to swap the just inserted composer text for the words as heard. */
function originalOffer(): DictationNote | null {
  const field = promptInput();
  if (!inputOpen() || field.disabled || field.readOnly) return null;
  return originalNote(keptKey(focusedPane()), field.value, scheduleRender,
    (start, end, original) => { putInField(field, original, start, end, 'composer.dict.tooLong'); });
}

/**
 * Insert at [start, end). Return true on insertion or false on clipboard fallback for length overflow.
 * Match typing input events and undo (Cmd+Z). Restore focus if the user typed elsewhere during transcription.
 */
function putInField(field: DictationField, text: string, start: number, end: number, tooLongKey: 'composer.dict.tooLong' | 'composer.dict.toClipboard'): boolean {
  const before = field.value.slice(0, start);
  const after = field.value.slice(end);
  const inserted = `${before && !/\s$/.test(before) ? ' ' : ''}${text}${after && !/^\s/.test(after) ? ' ' : ''}`;
  // Use the clipboard on length overflow to prevent silent truncation.
  if (field.maxLength >= 0 && before.length + inserted.length + after.length > field.maxLength) {
    toClipboard(text, composerText(tooLongKey));
    return false;
  }
  const back = document.activeElement;
  field.focus({ preventScroll: true });
  field.setSelectionRange(start, end);
  // Preserve typing input events and undo (Cmd+Z). If focus or insertion fails, change text directly and emit input.
  if (document.activeElement !== field || !document.execCommand('insertText', false, inserted)) {
    field.value = before + inserted + after;
    field.setSelectionRange(before.length + inserted.length, before.length + inserted.length);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }
  // Restore focus if the user typed elsewhere during transcription.
  if (back instanceof HTMLElement && back !== field && back.isConnected && back.matches('input, textarea, [contenteditable="true"]')) back.focus({ preventScroll: true });
  return true;
}

/**
 * Append voice chat speech to the composer and return true. On lock or length overflow, use the clipboard and return false.
 * Insert even without composer focus and restore focus if the user typed elsewhere.
 */
export function insertVoiceText(text: string): boolean {
  const input = promptInput();
  if (input.disabled || input.readOnly) {
    toClipboard(text, composerText('composer.dict.toClipboard'));
    return false;
  }
  const length = input.value.length;
  return putInField(input, text, length, length, 'composer.dict.toClipboard');
}

/**
 * When settings open, stop recording to prevent unnoticed capture behind a hidden field,
 * and insert the transcript without cancelling. If starting, stop immediately after startup.
 */
export function stopDictationForSettings(): void {
  const recording = current;
  if (!recording) return;
  if (recording.phase === 'starting') { recording.stopRequested = true; return; }
  if (recording.phase === 'recording') void finish(recording);
}

/**
 * Just before sending, stop active dictation in this composer, insert the transcript so far and return true.
 * Return true without touching non-composer, voice chat or other pane or conversation recordings. Return false to block sending while finishing or if insertion failed.
 */
export async function settleDictationForSend(): Promise<boolean> {
  dropOriginalOffer();
  const recording = current;
  if (!recording || recording.voice || recording.isField || !recording.open()) return true;
  if (recording.phase === 'starting') { recording.stopRequested = true; return true; }
  if (recording.phase === 'finishing') { toast(composerText('composer.dict.waiting'), 3000); return false; }
  // Block sending after recognition failure, cancellation or field switches that prevented insertion to avoid sending stale or unrelated drafts.
  const finished = await finish(recording);
  // The text inserted for this send gets no offer.
  dropOriginalOffer();
  return finished && recording.open();
}

function cancel(quiet = false): void {
  const recording = current;
  if (!recording) return;
  current = null;
  stopCapture(recording);
  recording.composer?.release();
  scheduleRender();
  if (!quiet) toast(composerText('composer.dict.cancelled'));
  recording.voice?.({ kind: 'cancelled' });
}

// ---- Model download ----

async function offerDownload(status: SpeechStatus): Promise<void> {
  if (status.state === 'downloading' || status.state === 'verifying') { toast(composerText('composer.dict.downloadingToast', { percent: percent(status) })); return; }
  const ok = await confirmDialog({
    title: composerText('composer.dict.offerTitle'),
    body: composerText('composer.dict.offerBody', { size: megabytes(status.bytes), path: webPath(status.path) }),
    confirmLabel: status.received > 0 ? shellText('shell.speechResume') : shellText('shell.speechDownload'),
  });
  if (ok) await download();
}

async function download(): Promise<void> {
  try {
    speech = await window.lair.speechDownload(selectedModelId(speech));
    scheduleRender();
  } catch (reason) { toast(composerText('composer.dict.downloadStartFailed', { reason: messageOf(reason) })); }
}

/** Cancel download. On request failure, report why and keep the downloading state without implying cancellation. */
async function cancelDownload(): Promise<void> {
  try { speech = await window.lair.speechCancelDownload(selectedModelId(speech)); }
  catch (reason) { toast(composerText('composer.dict.cancelDownloadFailed', { reason: messageOf(reason) })); }
  scheduleRender();
}

/** On web, abbreviate the host home directory (/Users/<name>, /home/<name> or C:\Users\<name>) to '~'. Leave desktop paths intact. */
function webPath(path: string): string {
  if (window.lair.appInfo.version !== 'web') return path;
  return path.replace(/^(?:\/(?:Users|home)\/[^/\\]+|[A-Za-z]:[\\/]Users[\\/][^\\/]+)(?=[\\/]|$)/i, '~');
}

function statusText(status: SpeechStatus): string {
  if (!status.available) return status.unavailable ?? composerText('composer.dict.noBuild');
  const state = status.state === 'ready' ? composerText('composer.dict.stateReady', { size: megabytes(status.bytes) })
    : status.state === 'downloading' ? composerText('composer.dict.stateDownloading', { percent: percent(status), received: megabytes(status.received), total: megabytes(status.bytes) })
      : status.state === 'verifying' ? composerText('composer.dict.stateVerifying')
        : status.received > 0 ? composerText('composer.dict.statePaused', { percent: percent(status) })
          // The web reports the host's model. A desktop window reports its own model and may send recordings to the host.
          : composerText(isWeb() ? 'composer.dict.stateMissingHost' : status.runner?.where === 'host' ? 'composer.dict.stateMissingSent' : 'composer.dict.stateMissing', { size: megabytes(status.bytes) });
  return status.error ? composerText('composer.dict.stateLastError', { state, error: status.error }) : state;
}

// ---- UI ----

/** Recording and transcription guidance shared by composer notifications and field notices. */
function recordingNote(recording: Recording): string {
  if (recording.phase === 'starting') return composerText('composer.dict.opening');
  // Omit transcripts here because they already appear above the box.
  if (recording.phase === 'recording') return composerText('composer.dict.recording', { time: clock(performance.now() - recording.startedAt), key: 'Esc' });
  return composerText('composer.dict.transcribing');
}

/** Composer notification row during recording, transcription or model download, then the original-text offer. Voice chat supplies its own recording row. */
export function dictationNote(): DictationNote | null {
  if (current && !current.isField && !current.voice && current.open()) {
    // Show one line while opening the microphone, then cancel, waveform, time and done while recording or transcribing.
    return current.phase === 'starting' ? { text: recordingNote(current) } : { text: recordingNote(current), recorder: recorderOf(current) };
  }
  if (speech?.state === 'downloading') {
    return { text: composerText('composer.dict.noteDownloading', { percent: percent(speech), received: megabytes(speech.received), total: megabytes(speech.bytes) }),
      action: { label: shellText('shell.speechCancel'), run: () => { void cancelDownload(); } } };
  }
  if (speech?.state === 'verifying') return { text: composerText('composer.dict.noteVerifying') };
  return voiceNote?.() ?? originalOffer();
}

/** Render current microphone state for either composer (PROMPT_KEY) or field buttons. */
function paintMic(button: HTMLButtonElement, key: string): void {
  const mine = current?.key === key;
  // Voice chat turns the composer button into a listen/mute toggle. Use static listening for prolonged use instead of the recording pulse.
  const voice = key === PROMPT_KEY ? voiceMicState?.() ?? 'off' : 'off';
  const hearing = (voice === 'listening' || voice === 'muted') && voiceListenState() === 'speaking';
  button.classList.toggle('hidden', !speech?.available);
  button.classList.toggle('recording', voice === 'reading' ? false : voice !== 'off' ? hearing : mine && (current?.phase === 'starting' || current?.phase === 'recording'));
  button.classList.toggle('listening', voice === 'listening' && !hearing);
  button.classList.toggle('voice-muted', voice === 'muted');
  button.classList.toggle('transcribing', voice === 'off' && mine && current?.phase === 'finishing');
  // Read-only mode blocks dictation because it requests a change on the host.
  const closed = !current && !inputOpen();
  button.disabled = voice === 'reading' ? false : current ? !mine : (closed || (key === PROMPT_KEY && promptInput().disabled));
  const title = voice !== 'off' ? shellText(voice === 'reading' ? 'shell.micBtn.voiceStopRead' : voice === 'muted' ? 'shell.micBtn.voiceUnmute' : hearing ? 'shell.micBtn.voiceFinish' : 'shell.micBtn.voiceMute')
    : closed ? inputBlockReason(true)
      : current && !mine ? shellText('shell.micBtn.busyOther')
        : current?.phase === 'finishing' ? shellText('shell.micBtn.finishing')
          : mine ? shellText('shell.micBtn.recording') : shellText('shell.micBtn.title');
  if (button.title !== title) { button.title = title; button.setAttribute('aria-label', title); }
}

let fieldSignature = '';

export function renderDictation(): void {
  paintPreview();
  paintMic(el<HTMLButtonElement>('mic-btn'), PROMPT_KEY);
  // Frequent path. Notify the field module only on changes. Update only the active floating microphone and pill.
  const signature = `${speech?.available}|${current?.key}|${current?.phase}|${inputOpen()}`;
  if (signature === fieldSignature) return;
  fieldSignature = signature;
  fieldListener?.();
}

/** Voice input settings section. */
export function renderSpeechSettings(): void {
  const status = speech;
  el('speech-state').textContent = status ? statusText(status) : composerText('composer.dict.checking');
  const downloadButton = el<HTMLButtonElement>('speech-download');
  downloadButton.hidden = !status?.available || status.state !== 'missing';
  downloadButton.textContent = status && status.received > 0 ? shellText('shell.speechResume') : shellText('shell.speechDownload');
  el<HTMLButtonElement>('speech-cancel').hidden = status?.state !== 'downloading';
  el<HTMLButtonElement>('speech-delete').hidden = !status || !(status.state === 'ready' || (status.state === 'missing' && status.received > 0));
  // On web, downloads, removal and language changes always target the host. Disable mutation controls in read-only mode.
  const web = isWeb();
  const locked = web && !inputOpen();
  const lockTitle = locked ? inputBlockReason() : '';
  for (const id of ['speech-download', 'speech-cancel', 'speech-delete']) {
    const button = el<HTMLButtonElement>(id);
    button.disabled = locked;
    button.title = lockTitle;
  }
  // Show a lock banner below the dictation header only when web input is disabled. Skip unchanged text.
  const lock = el('speech-lock');
  if (lock.textContent !== lockTitle) lock.textContent = lockTitle;
  lock.hidden = !locked;
  el('speech-model-single').hidden = renderSpeechModels(status, { locked: lockTitle, busy: current !== null || languageSaving || runnerSaving });
  // Transcription computer for remote windows only.
  const runner = status?.runner;
  el('speech-runner-row').hidden = !runner;
  if (runner) {
    const select = el<HTMLSelectElement>('speech-runner');
    // Web always uses the host. Hide the selector and show only the fixed host indicator.
    select.hidden = web;
    if (!runnerSaving) select.value = runner.choice;
    // Serialize language saves and transcription computer changes so displayed and actual language targets agree.
    // Also block changes during recording or transcription to keep each recording on one computer. The main process also rejects changes while busy.
    select.disabled = runnerSaving || languageSaving || current !== null;
    const hostState = runner.hostState === 'ready' ? composerText('composer.dict.hostReady') : runner.hostState === 'unavailable' ? composerText('composer.dict.hostUnavailable')
      : runner.hostState === 'unknown' ? composerText('composer.dict.hostUnknown') : runner.hostState ? composerText('composer.dict.hostMissing') : '';
    el('speech-runner-state').textContent = composerText('composer.dict.runnerNow', { who: runner.where === 'host' ? composerText('composer.dict.runnerHost', { host: runner.hostName }) : composerText('composer.dict.runnerLocal') })
      + (runner.ready ? '' : composerText('composer.dict.runnerNotReady'))
      + (hostState ? composerText('composer.dict.runnerHostState', { state: hostState }) : '') + (current ? composerText('composer.dict.runnerBusy') : '');
    // Language changes apply to the current transcription computer (guest-mode.ts). Match the target indicator to it.
    setRowTarget(el('speech-language-row'), runner.where === 'host' ? 'host' : 'device',
      runner.where === 'host' ? composerText('composer.dict.langTargetHost', { host: runner.hostName }) : composerText('composer.dict.langTargetLocal'));
  }
  const language = el<HTMLSelectElement>('speech-language');
  if (!languageSaving && status) language.value = status.language;
  language.disabled = !status?.available || languageSaving || runnerSaving || locked;
  language.title = lockTitle;
  renderSpeechCleanup(status, lockTitle);
  // Local dictation microphone row. Render only from the cached list.
  renderDictationMicrophone();
  renderAnywhereSettings();
}

export function wireDictation(): void {
  // Unified microphone with floating button, pill and shortcuts. Pass only required functions and detach on pagehide.
  const unwireAnywhere = wireDictationAnywhere({
    available: dictationAvailable,
    busy: dictationBusy,
    fieldState: fieldDictationState,
    startField: startFieldDictation,
    startPrompt: startPromptDictation,
    finish: finishDictation,
    cancel: cancelDictation,
    hold: holdDictation,
    onChange: onFieldDictation,
    openSpeechSettings: () => revealSetting({ page: 'speech' }),
  });
  const unwireAnywhereSettings = wireAnywhereSettings(() => revealSetting({ page: 'keyboard', row: 'row-keyboard' }));
  window.addEventListener('pagehide', () => { unwireAnywhere(); unwireAnywhereSettings(); }, { once: true });
  window.lair.onSpeechStatus(status => {
    const before = speech;
    speech = status;
    if (before && (before.state === 'downloading' || before.state === 'verifying') && status.state !== before.state) {
      if (status.error) toast(composerText('composer.dict.modelFailed', { error: status.error }));
    }
    scheduleRender();
  });
  void window.lair.speechStatus().then(status => { speech = status; scheduleRender(); }, () => {});
  // Handle press release and interruption window-wide as in the original Lair interface.
  // Handle only composer buttons here. dictation-anywhere.ts handles floating field microphones directly.
  const micOf = (event: Event): HTMLButtonElement | null => {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('#mic-btn') : null;
    return button && !button.matches(':disabled') ? button : null;
  };
  const startFrom = (): void => { void start(); };
  document.addEventListener('pointerdown', event => {
    const mic = micOf(event);
    if (!mic || event.button !== 0) return;
    // When enabled, voice chat handles composer microphone taps immediately without pressed feedback.
    if (mic.id === 'mic-btn' && voiceTap?.()) { event.preventDefault(); return; }
    // Preserve the field caret and selection.
    event.preventDefault();
    if (current) {
      if (current.phase === 'recording') void finish(current);
      else if (current.phase === 'starting') current.stopRequested = true;
      return;
    }
    pointerDown = true;
    pointerId = event.pointerId;
    pressAt = performance.now();
    try { mic.setPointerCapture(event.pointerId); } catch { /* Window handling still works without it. */ }
    startFrom();
  }, true);
  const release = (event: PointerEvent, cancelled: boolean) => {
    if (pointerId === null || event.pointerId !== pointerId) return;
    pointerDown = false;
    pointerId = null;
    const held = performance.now() - pressAt >= HOLD_MS;
    if (!current || (!held && !cancelled)) return;
    if (current.phase === 'starting') { current.stopRequested = true; return; }
    if (held) void finish(current);
    else cancel();
  };
  window.addEventListener('pointerup', event => release(event, false));
  window.addEventListener('pointercancel', event => release(event, true));
  // Treat Enter and Space as taps. Also filter by pointerType since some Chromium touch clicks have zero detail.
  document.addEventListener('click', event => {
    const mic = micOf(event);
    if (!mic) return;
    if (event.detail !== 0 || (event as PointerEvent).pointerType) return;
    if (voiceTap?.()) { event.preventDefault(); return; }
    if (current?.phase === 'recording') void finish(current);
    else if (!current) startFrom();
  }, true);
  // Suppress the default menu only while held, including phone long presses. Route right clicks to the shared voice chat menu.
  document.addEventListener('contextmenu', event => {
    // Keep the end voice chat menu available during long-running conversation recordings.
    if (micOf(event) && ((current && !current.voice) || pointerDown)) event.preventDefault();
  }, true);
  // Handle Esc before other handlers to discard recording and transcript. Delegate voice chat recordings to the app Esc chain (voiceChatEscape).
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || !current || current.voice) return;
    // Esc in another conversation must not discard dictation that is finishing for the one left behind.
    if (current.composer && !current.open()) return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }, true);
  // Pass only required functions to avoid cycles from microphone imports of dictation, frame and settings-view.
  wireDictationMicrophone({
    phase: dictationPhase,
    setRowTarget,
    pageNow: settingsPageNow,
    pageVisible: settingsPageVisible,
    onShown: onSettingsShown,
    onClose: onSettingsClose,
    onPageVisibility: onSettingsPageVisibility,
  });
  wireSpeechModels({
    apply: status => { speech = status; scheduleRender(); },
    redraw: scheduleRender,
    cancelRecording: () => { if (current) cancel(); },
  });
  el('speech-download').addEventListener('click', () => { void download(); });
  el('speech-cancel').addEventListener('click', () => { void cancelDownload(); });
  el('speech-delete').addEventListener('click', () => {
    if (!speech) return;
    void confirmDialog({ title: composerText('composer.dict.deleteTitle'), body: composerText(isWeb() ? 'composer.dict.webDeleteBody' : 'composer.dict.deleteBody', { path: webPath(speech.path), size: megabytes(speech.bytes) }),
      confirmLabel: commonText('common.delete'), danger: true }).then(async ok => {
      if (!ok) return;
      if (current) cancel();
      try { speech = await window.lair.speechDelete(selectedModelId(speech)); toast(composerText('composer.dict.deleted')); }
      catch (reason) { toast(composerText('composer.dict.deleteFailed', { reason: messageOf(reason) })); }
      scheduleRender();
    });
  });
  // Gate Retry like its selector. The transcription computer is always editable locally. Disable language only for locked web input.
  const speechRetryClosed = (): string | null => (isWeb() && !inputOpen() ? inputBlockReason() : null);
  // Both rows use the same save entry points for changes and Retry in the inline error area.
  const saveRunner = async (value: SpeechRunnerChoice): Promise<void> => {
    const select = el<HTMLSelectElement>('speech-runner');
    if (languageSaving || current) { if (speech?.runner) select.value = speech.runner.choice; return; }
    if (speech?.runner?.choice === value) { settleRowSave('speech-runner-row'); return; }
    runnerSaving = true;
    // Immediately disable language selection until the switch completes and the target shows the new computer. Rendering follows next frame.
    el<HTMLSelectElement>('speech-language').disabled = true;
    scheduleRender();
    await runRowSave('speech-runner-row', async () => { speech = await window.lair.speechSetRunner(value); },
      () => { runnerSaving = false; scheduleRender(); }, () => saveRunner(value), { retryClosed: () => null });
  };
  const saveLanguage = async (value: SpeechStatus['language']): Promise<void> => {
    const select = el<HTMLSelectElement>('speech-language');
    if (runnerSaving) { if (speech) select.value = speech.language; return; }
    if (speech?.language === value) { settleRowSave('speech-language-row'); return; }
    languageSaving = true;
    el<HTMLSelectElement>('speech-runner').disabled = true;
    scheduleRender();
    await runRowSave('speech-language-row', async () => { speech = await window.lair.speechSetLanguage(value); },
      () => { languageSaving = false; scheduleRender(); }, () => saveLanguage(value), { retryClosed: speechRetryClosed });
  };
  el<HTMLSelectElement>('speech-runner').addEventListener('change', event => { void saveRunner((event.target as HTMLSelectElement).value as SpeechRunnerChoice); });
  el<HTMLSelectElement>('speech-language').addEventListener('change', event => { void saveLanguage((event.target as HTMLSelectElement).value as SpeechStatus['language']); });
}
