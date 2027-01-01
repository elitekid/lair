// Realtime (speech-to-speech) voice on the user's own API key. Off until the user turns it on.

export const LIVE_PROVIDERS = [
  { id: 'openai', name: 'OpenAI', inputRate: 24_000, outputRate: 24_000 },
  { id: 'gemini', name: 'Google Gemini', inputRate: 16_000, outputRate: 24_000 },
  { id: 'xai', name: 'xAI Grok', inputRate: 24_000, outputRate: 24_000 },
] as const;
export type LiveProvider = typeof LIVE_PROVIDERS[number]['id'];

/** A connection with no speech from either side for this long is closed, because it is billed while open. */
export const LIVE_IDLE_MS = 180_000;

export interface LiveSettings {
  /** 'live' uses the realtime model for voice chat. Chosen by the user, or by the AI behind a confirmation card. */
  mode: 'basic' | 'live';
  provider: LiveProvider;
}

export interface LiveStatus extends LiveSettings {
  /** False without secure key storage. Web windows never get a status. */
  available: boolean;
  reason?: string;
  /** Providers with a saved key. Key values never leave the main process. */
  keys: LiveProvider[];
}

export type LiveRequest =
  | { kind: 'status' }
  | { kind: 'set'; mode?: LiveSettings['mode']; provider?: LiveProvider }
  | { kind: 'set-key'; provider: LiveProvider; key: string }
  | { kind: 'clear-key'; provider: LiveProvider }
  /** Open a connection with the selected provider. instructions and tool texts are in the UI language. */
  | { kind: 'start'; id: string; language: string; chat: string }
  /** 16-bit mono PCM at the provider input rate. */
  | { kind: 'audio'; id: string; pcm: ArrayBuffer }
  /** Answer a task call. */
  | { kind: 'result'; id: string; callId: string; text: string }
  /** Tell the model something that happened in the chat so it can say it. progress: one sentence of the running task. */
  | { kind: 'note'; id: string; text: string; progress?: true }
  | { kind: 'stop'; id: string };

export type LiveEvent = { id: string } & (
  | { type: 'ready' }
  | { type: 'audio'; pcm: ArrayBuffer }
  /** The user started speaking: stop playback. */
  | { type: 'speech' }
  /** The model asks to hand this work to the chat. */
  | { type: 'task'; callId: string; text: string }
  | { type: 'closed'; reason?: string }
);

export interface LiveBridge {
  live(request: Extract<LiveRequest, { kind: 'audio' | 'result' | 'note' | 'stop' }>): Promise<void>;
  live(request: LiveRequest): Promise<LiveStatus>;
  onLive(listener: (event: LiveEvent) => void): () => void;
}
