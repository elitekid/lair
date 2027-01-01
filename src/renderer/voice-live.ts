// Microphone and speaker of one realtime voice connection. The main process holds the key and the socket.
// voice-chat.ts decides what a task or a finished reply means.
import { t as composerText } from '../shared/i18n/composer.js';
import { LIVE_PROVIDERS, type LiveProvider } from '../shared/live-voice-types.js';
import { dictationDeviceConstraint } from './dictation-microphone.js';
import { messageOf } from './util.js';

export interface LiveLinkHandlers {
  /** The model hands work to the chat. */
  task: (callId: string, text: string) => void;
  /** Playback started or ended. */
  changed: () => void;
  /** The connection ended on the other side or the microphone was lost. */
  closed: (reason: string) => void;
}
export interface LiveLink {
  readonly startedAt: number;
  ready: () => boolean;
  speaking: () => boolean;
  /** When the user was last heard speaking. */
  heardAt: () => number;
  setMuted: (muted: boolean) => void;
  stopSpeaking: () => void;
  result: (callId: string, text: string) => void;
  /** progress: one sentence about the running task, to be said as it is. */
  note: (text: string, progress?: true) => void;
  close: () => void;
}

/** About 85ms of microphone audio a message at 24kHz. */
const BLOCK = 2048;
/** Microphone level (RMS) taken as someone speaking, for holding back progress lines. */
const SPEAKING_LEVEL = 0.015;

export function openLiveLink(provider: LiveProvider, language: string, chat: string, handlers: LiveLinkHandlers): LiveLink {
  const { inputRate, outputRate } = LIVE_PROVIDERS.find(item => item.id === provider)!;
  const id = crypto.randomUUID();
  const sources = new Set<AudioBufferSourceNode>();
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  // Playback keeps the device rate: the capture rate of some providers would lower the quality of their speech.
  let speaker: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;
  let input: MediaStreamAudioSourceNode | null = null;
  let playUntil = 0;
  let ready = false;
  let muted = false;
  let closed = false;
  let heardAt = 0;

  function stopSpeaking(): void {
    for (const source of sources) { source.onended = null; source.stop(); }
    sources.clear();
    playUntil = 0;
  }

  function play(pcm: ArrayBuffer): void {
    if (closed) return;
    speaker ??= new AudioContext();
    const samples = new Int16Array(pcm);
    if (!samples.length) return;
    const buffer = speaker.createBuffer(1, samples.length, outputRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i]! / 0x8000;
    const source = speaker.createBufferSource();
    source.buffer = buffer;
    source.connect(speaker.destination);
    const quiet = !sources.size;
    playUntil = Math.max(speaker.currentTime, playUntil);
    source.start(playUntil);
    playUntil += buffer.duration;
    sources.add(source);
    source.onended = () => { sources.delete(source); if (!sources.size) handlers.changed(); };
    if (quiet) handlers.changed();
  }

  const release = window.lair.onLive(event => {
    if (event.id !== id || closed) return;
    if (event.type === 'audio') play(event.pcm);
    else if (event.type === 'speech') { heardAt = Date.now(); stopSpeaking(); handlers.changed(); }
    else if (event.type === 'task') handlers.task(event.callId, event.text);
    else if (event.type === 'ready') { ready = true; handlers.changed(); }
    else fail(event.reason ?? '');
  });

  /** Release the microphone device, so the system stops showing it as in use. */
  function dropMicrophone(): void {
    input?.disconnect();
    input = null;
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
  }

  function attach(): void {
    if (!context || !processor || !stream || input) return;
    input = context.createMediaStreamSource(stream);
    input.connect(processor);
  }

  async function capture(): Promise<void> {
    const opened = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1, ...dictationDeviceConstraint() } });
    if (closed || muted || stream) { opened.getTracks().forEach(track => track.stop()); return; }
    stream = opened;
    opened.getAudioTracks()[0]?.addEventListener('ended', () => fail(composerText('composer.voice.micLost')));
    attach();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    release();
    stopSpeaking();
    dropMicrophone();
    void context?.close().catch(() => {});
    void speaker?.close().catch(() => {});
    context = null;
    speaker = null;
    void window.lair.live({ kind: 'stop', id }).catch(() => {});
  }

  function fail(reason: string): void {
    if (closed) return;
    close();
    handlers.closed(reason);
  }

  async function open(): Promise<void> {
    // The microphone comes first: nothing is billed when it cannot be opened.
    await capture();
    if (closed) return;
    await window.lair.live({ kind: 'start', id, language, chat });
    if (closed) return;
    context = new AudioContext({ sampleRate: inputRate });
    // Same processor as dictation: it works under the script-src 'self' policy.
    processor = context.createScriptProcessor(BLOCK, 1, 1);
    processor.onaudioprocess = event => {
      if (closed || muted || !ready) return;
      const block = event.inputBuffer.getChannelData(0);
      const pcm = new Int16Array(block.length);
      let power = 0;
      for (let i = 0; i < block.length; i++) {
        pcm[i] = Math.max(-1, Math.min(1, block[i]!)) * 0x7fff;
        power += block[i]! * block[i]!;
      }
      // The providers report at most where speech starts, so a long sentence is followed here.
      if (power > block.length * SPEAKING_LEVEL * SPEAKING_LEVEL) heardAt = Date.now();
      void window.lair.live({ kind: 'audio', id, pcm: pcm.buffer }).catch(() => {});
    };
    processor.connect(context.destination);
    attach();
    void context.resume().catch(() => {});
  }

  void open().catch(reason => fail(messageOf(reason)));

  return {
    startedAt: Date.now(),
    ready: () => ready,
    speaking: () => sources.size > 0,
    heardAt: () => heardAt,
    setMuted: next => {
      if (next === muted) return;
      muted = next;
      if (next) dropMicrophone();
      else void capture().catch(reason => fail(messageOf(reason)));
    },
    stopSpeaking: () => { stopSpeaking(); handlers.changed(); },
    result: (callId, text) => { void window.lair.live({ kind: 'result', id, callId, text }).catch(() => {}); },
    note: (text, progress) => { void window.lair.live({ kind: 'note', id, text, ...(progress ? { progress } : {}) }).catch(() => {}); },
    close,
  };
}
