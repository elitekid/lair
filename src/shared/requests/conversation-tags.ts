// Conversation tag request types validated by the backend.
import type { ConversationColor } from '../conversation-color';

/**
 * Create an app-wide tag with a trimmed 1–24 character name and color (red, orange, amber, yellow, lime, green, emerald, teal, sky, blue, indigo, violet, purple, pink, brown, gray or #rrggbb normalized to lowercase). Also accept legacy sand, moss, slate, lavender, rose, stone, clay, olive and plum. Allow up to 64 tags and repeated colors. Reject duplicate custom names after trimming and ignoring case. Apply immediately to sessionId if supplied. Return Snapshot.
 */
export type CreateTagRequest = { kind: 'create-tag'; name: string; color: ConversationColor; sessionId?: string };

/**
 * Update name, color (as in create-tag) or both across all tagged conversations. Reject duplicate custom names after trimming and ignoring case. A null name restores the default color name. Return Snapshot.
 */
export type UpdateTagRequest = { kind: 'update-tag'; tagId: string; name?: string | null; color?: ConversationColor };

/**
 * Delete a tag and leave its conversations intact and untagged. Return Snapshot.
 */
export type DeleteTagRequest = { kind: 'delete-tag'; tagId: string };

/**
 * Set an existing tagId or clear it with null across a conversation's list row, pane header and pane map. Reject unknown IDs. Return Snapshot.
 */
export type SetSessionTagRequest = { kind: 'set-session-tag'; sessionId: string; tagId: string | null };

/** Combine all four conversation tag requests into one AppRequest member. */
export type ConversationTagRequest =
  | CreateTagRequest
  | UpdateTagRequest
  | DeleteTagRequest
  | SetSessionTagRequest;
