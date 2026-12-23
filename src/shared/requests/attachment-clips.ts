// Pending video attachment bundle request types handled by src/backend/requests/attachment-clips.ts.

/** Attachment request. */
export type AttachmentClipRequest =
  | { kind: 'remove-attachment'; sessionId: string; attachmentId: string }
  /** Remove an entire video capture group (clipId) from the chat composer and excluded frame list without deleting files. Missing groups have no effect. Return a snapshot. */
  | { kind: 'attachment-clip-remove'; sessionId: string; clipId: string }
  /** Exclude a video frame (attachmentId) from sending (included false) or restore it (included true) in the composer. Keep excluded frames for undo. Return the snapshot unchanged if already in that state. */
  | { kind: 'attachment-scene-set'; sessionId: string; attachmentId: string; included: boolean };
