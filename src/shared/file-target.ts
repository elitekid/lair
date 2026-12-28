// Which file a preview, copy or thumbnail request means. The backend verifies every form against the conversation record.
/** loose denotes an unused copy without history. The runtime verifies it on open. */
export type FileTarget = { sessionId: string; turnId?: string; attachmentId: string; loose?: boolean }
  | { sessionId: string; turnId: string; resultPath: string }
  /** Codex images listed in turn.generated only. Opens under generated_images in that Codex home. */
  | { sessionId: string; turnId: string; generatedPath: string }
  /** Local reply image for previews and thumbnails only. Only thumbnails use display to request a larger inline image. */
  | { sessionId: string; turnId: string; replyImage: string; display?: true }
  /** Local file path quoted verbatim in a reply or question card. Preview and copy only. With delegationId, use the delegated result or partial reply and its working directory. */
  | { sessionId: string; turnId: string; replyPath: string; delegationId?: string;
    /** Names picked one folder at a time from the listing of the written folder. */
    entries?: string[] }
  | { workspacePath: string }
  /** Project source. Copies live in project-sources and references point to project originals. The runtime resolves paths by ID. */
  | { projectId: string; sourceId: string };
