// answerDetail display levels and request types. The backend validates input.

/** Reply display levels from simple through standard to full detail. */
export const ANSWER_DETAILS = ['simple', 'standard', 'full'] as const;
export type AnswerDetail = (typeof ANSWER_DETAILS)[number];

/**
 * Immediately set delegation card, result card and progress detail across conversations, panes and web. Choose simple (default), standard or full. Preserve reply content and model instructions. Return the UI Snapshot.
 */
export type AnswerDetailRequest = { kind: 'set-answer-detail'; value: AnswerDetail };

/** Snapshot field defaulting to simple when omitted. */
export interface AnswerDetailFields {
  answerDetail?: AnswerDetail;
}
