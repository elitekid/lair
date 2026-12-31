/** Display source only. Existing fields govern execution permissions and engine input. */
export type RequestSourceKind = 'schedule' | 'parent' | 'session' | 'delegation-result';

export interface RequestSource {
  kind: RequestSourceKind;
  id: string;
  title: string;
  senderTitle?: string;
  /** Include only when this computer can open the original conversation. */
  sessionId?: string;
}

/** A record may combine user text and app-provided results. */
export interface RequestSourceFields {
  requestSource?: {
    message?: RequestSource;
    result?: RequestSource[];
    /** Said in voice chat, so the reply is read aloud. */
    spoken?: true;
  };
}

export const REQUEST_TITLE_MAX = 120;
