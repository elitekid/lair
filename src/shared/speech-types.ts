import type { LiveBridge } from './live-voice-types';
import type { VoiceBridge } from './voice-types';

export const SPEECH_SAMPLE_RATE = 16_000;
export const SPEECH_MAX_SECONDS = 30;
export const SPEECH_MAX_PCM_BYTES = SPEECH_SAMPLE_RATE * 2 * SPEECH_MAX_SECONDS;
/** Word list limits. */
export const SPEECH_MAX_WORDS = 200;
export const SPEECH_WORD_LENGTH = 80;

/** Dictation language. auto uses model detection. */
export type SpeechLanguage = 'ko' | 'auto' | 'en';

export type SpeechModelId = typeof import('./speech-models').SPEECH_MODELS[number]['id'];

export interface SpeechWord { heard: string; written: string }

export interface SpeechModelInfo {
  id: SpeechModelId;
  name: string;
  bytes: number;
  experimental?: boolean;
  state: SpeechStatus['state'];
  received: number;
  selected: boolean;
  recommended: boolean;
  error?: string;
}

export interface SpeechResult { text: string; ms: number; raw?: string }

export const SPEECH_AI_REQUESTS = { test: 'test', settings: 'settings' } as const;

/** These changes always target the local computer in guest windows. */
export const SPEECH_LOCAL_CHANGES = {
  download: 'download', cancel: 'cancel-download', delete: 'delete',
  model: 'set-model', tidy: 'set-tidy', words: 'set-words',
} as const;
export const SPEECH_LOCAL_KINDS: ReadonlySet<unknown> = new Set(Object.values(SPEECH_LOCAL_CHANGES));

type Changes = typeof SPEECH_LOCAL_CHANGES;
export type SpeechChange =
  | { kind: Changes['download' | 'cancel' | 'delete']; model?: SpeechModelId }
  | { kind: Changes['model']; model: SpeechModelId }
  | { kind: Changes['tidy']; tidy: boolean }
  | { kind: Changes['words']; words: SpeechWord[] }
  | { kind: 'set-language'; language: SpeechLanguage };

/** On-device speech recognition model state. */
export interface SpeechStatus {
  /** This build includes a speech component loadable on this OS. Hide the microphone button otherwise. */
  available: boolean;
  /** Reason available is false. */
  unavailable?: string;
  model: SpeechModelId;
  models: SpeechModelInfo[];
  tidy: boolean;
  words: SpeechWord[];
  /** The legacy fields below describe the selected model. */
  state: 'missing' | 'downloading' | 'verifying' | 'ready';
  /** Full model file path. */
  path: string;
  /** Model size in bytes. */
  bytes: number;
  /** Bytes received during download or retained for resumption. */
  received: number;
  /** Last download failure. */
  error?: string;
  language: SpeechLanguage;
  /**
   * Dictation computer for remote windows only. Model fields available, state, path, bytes, received and error
   * always describe this computer. language and dictation follow where, and ready indicates model readiness there.
   */
  runner?: { choice: SpeechRunnerChoice; where: 'this' | 'host'; hostName: string; ready: boolean; hostState?: SpeechStatus['state'] | 'unavailable' | 'unknown' };
}
export type SpeechRunnerChoice = 'auto' | 'this' | 'host';

export interface SpeechBridge extends LiveBridge {
  /** Dictation. Start downloads here and report progress through onSpeechStatus. */
  speechStatus(): Promise<SpeechStatus>;
  speechSetModel(model: SpeechModelId): Promise<SpeechStatus>;
  speechSetTidy(tidy: boolean): Promise<SpeechStatus>;
  speechSetWords(words: SpeechWord[]): Promise<SpeechStatus>;
  speechDownload(model?: SpeechModelId): Promise<SpeechStatus>;
  speechCancelDownload(model?: SpeechModelId): Promise<SpeechStatus>;
  /** Choose the dictation computer in remote windows. Reject in local windows. */
  speechSetRunner(choice: SpeechRunnerChoice): Promise<SpeechStatus>;
  speechDelete(model?: SpeechModelId): Promise<SpeechStatus>;
  speechSetLanguage(language: SpeechLanguage): Promise<SpeechStatus>;
  /** Preload the model when recording starts. */
  speechPrepare(): Promise<void>;
  /** Transcribe one chunk of 16 kHz mono 16-bit PCM. preview marks a phrase that is still being spoken. */
  speechTranscribe(pcm: ArrayBuffer, prompt: string, onPartial?: (text: string) => void, preview?: boolean): Promise<SpeechResult>;
  /** Copy the transcript to the clipboard if the chat changed during recording. */
  speechCopy(text: string): Promise<void>;
  onSpeechStatus(listener: (status: SpeechStatus) => void): () => void;
  /** Speech server and reading voice of this computer. Absent in web windows. */
  voice?: VoiceBridge;
}
