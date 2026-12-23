// Options for finish in preview-browser.ts when building post-action results.
/** opened indicates an open result, which does not count as an interaction. */
export interface FinishOptions { startUrl: string; timedOut: boolean; done: string; navigated: string; alwaysNavigated?: boolean; opened?: boolean }
