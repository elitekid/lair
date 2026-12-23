// Cache the answer detail level (simple, default or detailed) read from app.snapshot?.answerDetail.
// A single HTML attribute lets CSS toggle components. Any caller can use this leaf module without importing other UI modules.
import type { AnswerDetail } from '../shared/requests/answer-detail.js';

let shown: AnswerDetail = 'simple';
if (typeof document !== 'undefined') document.documentElement.dataset.answerDetail = shown;

/** Level currently applied to the UI. */
export function answerDetail(): AnswerDetail {
  return shown;
}

/** Apply the snapshot level, defaulting to simple. Return true on change, including a non-default first call. Do nothing if unchanged. */
export function setAnswerDetail(value: AnswerDetail | undefined): boolean {
  const next: AnswerDetail = value ?? 'simple';
  if (next === shown) return false;
  shown = next;
  document.documentElement.dataset.answerDetail = next;
  return true;
}
