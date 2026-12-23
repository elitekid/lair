// Conversation tags support create-tag, update-tag, delete-tag and set-session-tag.
// Store tags in app settings and tagId in conversation headers. conversationTagHandlers uses injected callbacks only.
import { randomUUID } from 'node:crypto';
import { WireError, wire } from '../../shared/i18n/wire';
import { CONVERSATION_TAG_MAX, type ConversationTag } from '../../shared/conversation-color';
import type { Session, Snapshot } from '../../shared/contracts';
import type { AppSettings } from '../store';
import type { AppRequestHandlers } from './types';

/** Editable settings fields in the commitSettings draft. */
export type ConversationTagDraft = Pick<AppSettings, 'tags'>;

export interface ConversationTagDeps {
  /** Read-only tags from in-memory settings. */
  tags(): readonly ConversationTag[];
  /** Replace the array in edit. Save once and leave memory unchanged on failure. */
  commitSettings(edit: (draft: ConversationTagDraft) => void): void;
  /** In-memory conversation by ID, or undefined. */
  session(sessionId: string): Session | undefined;
  /** Save only the conversation header and throw on failure. */
  saveHead(session: Session): void;
  /** Notify of changes, scoped to the conversation ID when supplied. */
  changed(sessionId?: string): void;
  /** Current service snapshot. */
  snapshot(sessionId?: string): Snapshot;
}

const notFound = (): WireError => new WireError(wire('wireWork.tags.notFound'), '태그를 찾을 수 없어.');

/** Reject duplicate custom names after trimming and ignoring case. Skip unnamed tags and exceptId. */
function assertNameFree(tags: readonly ConversationTag[], name: string, exceptId?: string): void {
  const key = name.trim().toLowerCase();
  if (tags.some(tag => tag.id !== exceptId && typeof tag.name === 'string' && tag.name.trim().toLowerCase() === key)) {
    throw new WireError(wire('wireWork.tags.nameTaken'), '같은 이름의 태그가 이미 있어.');
  }
}

export function createConversationTagRequests(deps: ConversationTagDeps) {
  /** Persist tags and remove the field entirely when empty. */
  const saveTags = (next: ConversationTag[]): void => deps.commitSettings(draft => { if (next.length) draft.tags = next; else delete draft.tags; });
  /** Save the updated tagId in the header before changing the in-memory conversation. */
  const attach = (session: Session, tagId: string | null): void => {
    const next = { ...session };
    if (tagId === null) delete next.tagId; else next.tagId = tagId;
    deps.saveHead(next);
    if (tagId === null) delete session.tagId; else session.tagId = tagId;
  };
  return {
    /** Create a tag and attach it immediately when sessionId is supplied. Require the conversation first and roll back on attachment failure. */
    createTag(name: string, color: ConversationTag['color'], sessionId?: string): Snapshot {
      const before = deps.tags();
      if (before.length >= CONVERSATION_TAG_MAX) throw new WireError(wire('wireWork.tags.tooMany', { max: CONVERSATION_TAG_MAX }), `태그는 ${CONVERSATION_TAG_MAX}개까지 만들 수 있어.`);
      assertNameFree(before, name);
      const session = sessionId === undefined ? undefined : deps.session(sessionId);
      if (sessionId !== undefined && !session) throw new WireError(wire('wireWork.tags.sessionNotFound'), '태그를 붙일 대화를 찾을 수 없어.');
      const tag: ConversationTag = { id: randomUUID(), color, name };
      saveTags([...before, tag]);
      if (session) {
        try { attach(session, tag.id); } catch (error) { try { saveTags([...before]); } catch { /* If rollback also fails, only the tag remains. */ } throw error; }
        deps.changed(session.id);
      }
      deps.changed();
      return deps.snapshot(session?.id);
    },

    /** Change name or color. A null name restores the color's default name. */
    updateTag(tagId: string, name: string | null | undefined, color: ConversationTag['color'] | undefined): Snapshot {
      const tags = deps.tags();
      if (!tags.some(tag => tag.id === tagId)) throw notFound();
      if (typeof name === 'string') assertNameFree(tags, name, tagId);
      saveTags(tags.map(tag => {
        if (tag.id !== tagId) return tag;
        const { name: oldName, ...rest } = tag;
        const nextName = name === undefined ? oldName : name;
        return { ...rest, ...(color !== undefined ? { color } : {}), ...(nextName != null ? { name: nextName } : {}) };
      }));
      deps.changed();
      return deps.snapshot();
    },

    /** Delete only the tag. Existing tagId references appear untagged because IDs are never reused. */
    deleteTag(tagId: string): Snapshot {
      const tags = deps.tags();
      if (!tags.some(tag => tag.id === tagId)) throw notFound();
      saveTags(tags.filter(tag => tag.id !== tagId));
      deps.changed();
      return deps.snapshot();
    },

    /** Attach by tagId or detach with null. Reject unknown IDs and skip unchanged writes. Notify all views because the sidebar, panes and pane map read list tags. */
    setSessionTag(sessionId: string, tagId: string | null): Snapshot {
      const session = deps.session(sessionId);
      if (!session) throw new WireError(wire('wireWork.tags.sessionNotFound'), '태그를 붙일 대화를 찾을 수 없어.');
      if (tagId !== null && !deps.tags().some(tag => tag.id === tagId)) throw notFound();
      if ((session.tagId ?? null) !== tagId) {
        attach(session, tagId);
        deps.changed();
      }
      return deps.snapshot(session.id);
    },
  };
}

export type ConversationTagRequests = ReturnType<typeof createConversationTagRequests>;

/** Request kinds matching conversationTagHandlers entries. */
export type ConversationTagKind = 'create-tag' | 'update-tag' | 'delete-tag' | 'set-session-tag';

export function conversationTagHandlers(a: ConversationTagRequests): AppRequestHandlers<ConversationTagKind> {
  return {
    'create-tag': request => a.createTag(request.name, request.color, request.sessionId),
    'update-tag': request => a.updateTag(request.tagId, request.name, request.color),
    'delete-tag': request => a.deleteTag(request.tagId),
    'set-session-tag': request => a.setSessionTag(request.sessionId, request.tagId),
  };
}
