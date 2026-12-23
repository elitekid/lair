/** Dictation language. auto uses model detection. */
export type SpeechLanguage = 'ko' | 'auto' | 'en';

/** On-device speech recognition model state. */
export interface SpeechStatus {
  /** This build includes a speech component loadable on this OS. Hide the microphone button otherwise. */
  available: boolean;
  /** Reason available is false. */
  unavailable?: string;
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
