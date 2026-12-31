// Voice settings of this computer: a user-run speech server and which voice reads replies.
// The channel is local to the computer that shows the window, where the microphone and speaker are.

/** What a speech server is used for: dictation or reading replies aloud. */
export type VoiceTarget = 'stt' | 'tts';
/** Which voice reads replies. */
export type ReaderKind = 'os' | 'best' | 'server';

/** Longest sentence sent for speech. Reading splits replies into shorter ones. */
export const VOICE_SAY_MAX = 600;

/** OpenAI ends these speech models on 2027-01-06. Its replacement speaks only over the Realtime API. */
export const OPENAI_API_HOST = /(^|\.)api\.openai\.com$/;
export const OPENAI_RETIRED_SPEECH_MODEL = /^(tts-1|gpt-4o-mini-tts)(-|$)/;
export const OPENAI_REALTIME_SPEECH_MODEL = 'gpt-realtime-2.1-mini';
export const OPENAI_RETIRED_TRANSCRIBE_MODEL = /^(whisper-1|gpt-4o(-mini)?-transcribe)(-|$)/;
export const OPENAI_TRANSCRIBE_MODEL = 'gpt-transcribe';
/** Voices of the retired models that Realtime does not have, and the one Lair uses instead. */
export const OPENAI_SPEECH_ONLY_VOICES: readonly string[] = ['fable', 'onyx', 'nova'];
export const OPENAI_REALTIME_VOICE = 'marin';

export interface VoiceServerDraft {
  url: string;
  model: string;
  /** Voice name some speech servers require. Reading only. */
  voice?: string;
  /** New API key. Absent keeps the saved one for the same server address. */
  key?: string;
}

export interface VoiceServerState {
  url: string;
  model: string;
  voice: string;
  hasKey: boolean;
  inUse: boolean;
}

/** The downloadable reading voice, on computers that can run it. */
export interface VoiceBest {
  state: 'missing' | 'downloading' | 'verifying' | 'ready';
  bytes: number;
  received: number;
  error?: string;
}

export interface VoiceState {
  /** Absent hides the row. */
  best?: VoiceBest;
  stt: VoiceServerState;
  tts: VoiceServerState;
  reader: ReaderKind;
}

/** Speakers of the downloadable voice. The first is the default. */
export const BEST_SPEAKERS = ['sohee', 'vivian', 'serena', 'uncle_fu', 'dylan', 'eric', 'ryan', 'aiden', 'ono_anna'] as const;
export type BestSpeaker = typeof BEST_SPEAKERS[number];
/** Speaking styles of the downloadable voice. The first is the default. */
export const READ_STYLES = ['friend', 'bright', 'calm', 'clear'] as const;
export type ReadStyle = typeof READ_STYLES[number];
/** Choices only the downloadable voice takes. */
export interface BestOptions {
  speaker: BestSpeaker;
  style: ReadStyle;
}

export type VoiceRequest =
  | { kind: 'status' }
  | { kind: 'check' | 'use'; target: VoiceTarget; server: VoiceServerDraft }
  /** Read with the computer voice or the downloaded one. A server address stays saved. */
  | { kind: 'read'; reader: 'os' | 'best' }
  | { kind: 'download' | 'cancel' | 'delete' | 'warm' | 'say-stop' }
  | { kind: 'say'; text: string; speaker?: BestSpeaker; style?: ReadStyle };

export type VoiceCheck = { ok: true } | { ok: false; error: string };

export interface VoiceBridge {
  status(): Promise<VoiceState>;
  check(target: VoiceTarget, server: VoiceServerDraft): Promise<VoiceCheck>;
  use(target: VoiceTarget, server: VoiceServerDraft): Promise<VoiceState>;
  read(reader: 'os' | 'best'): Promise<VoiceState>;
  /** Get, stop getting or remove the downloadable voice. */
  best(action: 'download' | 'cancel' | 'delete'): Promise<VoiceState>;
  /** Load the downloaded voice before the first sentence needs it. */
  warm(): Promise<void>;
  /** Speech for one sentence as an audio file. */
  say(text: string, options?: BestOptions): Promise<ArrayBuffer>;
  /** Drop sentences this window asked for and no longer wants. */
  sayStop(): Promise<void>;
}
