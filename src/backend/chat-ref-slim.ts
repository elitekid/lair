import type { ChatRefRecord } from '../shared/contracts';

// Allow 3 chat references per request, 4,000 characters per reference and 8,000 characters total.
export const CHAT_REF_LIMIT = 3;
export const CHAT_REF_EACH = 4_000;
export const CHAT_REF_BUDGET = 8_000;
export const CHAT_REF_INTRO = (text: { intro: string }): string => text.intro;

/** Remove excerpt bodies in place, retaining only character counts. */
export function slimChatRefs(refs: ChatRefRecord[] | undefined): void {
  for (const ref of refs ?? []) {
    if (ref.excerpt !== undefined) { if (ref.chars === undefined) ref.chars = ref.excerpt.length; delete ref.excerpt; }
  }
}
