// Track cancellation and active call controllers by agent attempt key.

/** Cancellation flag and active call controllers for one session|turn|attempt. */
export interface Attempt { aborted: boolean; controllers: Set<AbortController> }

export function createAgentAttempts(limit: number) {
  /** Map keys to attempts. Evict oldest entries beyond limit. */
  const attempts = new Map<string, Attempt>();

  function getAttempt(key: string): Attempt {
    let attempt = attempts.get(key);
    if (!attempt) {
      attempt = { aborted: false, controllers: new Set() };
      attempts.set(key, attempt);
      if (attempts.size > limit) attempts.delete(attempts.keys().next().value as string);
    }
    return attempt;
  }
  function abortAttempt(attempt: Attempt): void {
    attempt.aborted = true;
    for (const controller of attempt.controllers) controller.abort('cancelled');
  }

  return { attempts, getAttempt, abortAttempt };
}
