// Deprecated set-answer-detail request kept so older remote views and phones get no error.

/**
 * Deprecated. The reply detail setting was removed. Any value is accepted and nothing changes. Return the UI Snapshot.
 */
export type AnswerDetailRequest = { kind: 'set-answer-detail'; value: string };
