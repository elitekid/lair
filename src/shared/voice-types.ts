// Voice settings of this computer: a user-run speech server and which voice reads replies.
// The channel is local to the computer that shows the window, where the microphone and speaker are.

/** What a speech server is used for: dictation or reading replies aloud. */
export type VoiceTarget = 'stt' | 'tts';
/** Which voice reads replies. */
export type ReaderKind = 'os' | 'server';

/** Longest sentence sent for speech. Reading splits replies into shorter ones. */
export const VOICE_SAY_MAX = 600;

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

export interface VoiceState {
  stt: VoiceServerState;
  tts: VoiceServerState;
  reader: ReaderKind;
}

export type VoiceRequest =
  | { kind: 'status' }
  | { kind: 'check' | 'use'; target: VoiceTarget; server: VoiceServerDraft }
  /** Read with the computer voice again. The server address stays saved. */
  | { kind: 'read-os' }
  | { kind: 'say'; text: string };

export type VoiceCheck = { ok: true } | { ok: false; error: string };

export interface VoiceBridge {
  status(): Promise<VoiceState>;
  check(target: VoiceTarget, server: VoiceServerDraft): Promise<VoiceCheck>;
  use(target: VoiceTarget, server: VoiceServerDraft): Promise<VoiceState>;
  readOs(): Promise<VoiceState>;
  /** Speech for one sentence as an audio file. */
  say(text: string): Promise<ArrayBuffer>;
}
