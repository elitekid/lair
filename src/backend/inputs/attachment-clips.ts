// Validate video attachment batches. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { fits, idSchema, type InputReaders } from './common';

const clipRemoveSchema = v.object({ sessionId: idSchema, clipId: idSchema });
const sceneSetSchema = v.object({ sessionId: idSchema, attachmentId: idSchema, included: v.boolean() });

export const ATTACHMENT_CLIP_INPUTS = {
  'attachment-clip-remove': r => {
    if (!fits(clipRemoveSchema, r)) return undefined;
    return { kind: 'attachment-clip-remove', sessionId: r.sessionId as string, clipId: r.clipId as string };
  },
  'attachment-scene-set': r => {
    if (!fits(sceneSetSchema, r)) return undefined;
    return { kind: 'attachment-scene-set', sessionId: r.sessionId as string, attachmentId: r.attachmentId as string, included: r.included as boolean };
  },
} satisfies InputReaders<'attachment-clip-remove' | 'attachment-scene-set'>;
