// Validate four conversation tag requests. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { CONVERSATION_TAG_NAME_MAX, type ConversationColor } from '../../shared/conversation-color';
import { WireError, wire } from '../../shared/i18n/wire';
import { normalizeConversationColor } from '../conversation-color';
import { CONTROL_CHARS, fits, idSchema, type InputReaders } from './common';

type ConversationTagsInputKind = 'create-tag' | 'update-tag' | 'delete-tag' | 'set-session-tag';

// Accept 16 palette colors, legacy colors and case-insensitive #rrggbb. normalizeConversationColor returns lowercase values for storage.
const colorSchema = v.custom<string>(value => normalizeConversationColor(value) !== undefined);
const createTagSchema = v.object({ name: v.string(), color: colorSchema, sessionId: v.optional(idSchema) });
const updateTagSchema = v.object({ tagId: idSchema, name: v.optional(v.nullable(v.string())), color: v.optional(colorSchema) });
const deleteTagSchema = v.object({ tagId: idSchema });
// Require tagId. v.object rejects undefined while null means no tag.
const setSessionTagSchema = v.object({ sessionId: idSchema, tagId: v.nullable(idSchema) });

/** Return the trimmed tag name after checking for controls and a length of 1–CONVERSATION_TAG_NAME_MAX characters. */
function tagName(value: string): string {
  const name = value.trim();
  if (CONTROL_CHARS.test(value) || name.length < 1 || name.length > CONVERSATION_TAG_NAME_MAX) {
    throw new WireError(wire('wireWork.request.tagName', { max: CONVERSATION_TAG_NAME_MAX }), `태그 이름은 앞뒤 공백을 제외한 1~${CONVERSATION_TAG_NAME_MAX}자로 입력해 줘. 줄바꿈이나 제어 문자는 사용할 수 없어.`);
  }
  return name;
}

export const CONVERSATION_TAGS_INPUTS = {
  'create-tag': r => {
    if (!fits(createTagSchema, r)) return undefined;
    return { kind: 'create-tag', name: tagName(r.name as string), color: normalizeConversationColor(r.color) as ConversationColor, ...(r.sessionId !== undefined ? { sessionId: r.sessionId as string } : {}) };
  },
  'update-tag': r => {
    if (!fits(updateTagSchema, r)) return undefined;
    if (r.name === undefined && r.color === undefined) throw new WireError(wire('wireWork.request.tagChange'), '태그의 이름이나 색 중 하나 이상을 바꿔 줘.');
    return { kind: 'update-tag', tagId: r.tagId as string, ...(r.name !== undefined ? { name: r.name === null ? null : tagName(r.name as string) } : {}),
      ...(r.color !== undefined ? { color: normalizeConversationColor(r.color) as ConversationColor } : {}) };
  },
  'delete-tag': r => {
    if (!fits(deleteTagSchema, r)) return undefined;
    return { kind: 'delete-tag', tagId: r.tagId as string };
  },
  'set-session-tag': r => {
    if (!fits(setSessionTagSchema, r) || !('tagId' in r)) return undefined;
    return { kind: 'set-session-tag', sessionId: r.sessionId as string, tagId: r.tagId as string | null };
  },
} satisfies InputReaders<ConversationTagsInputKind>;
