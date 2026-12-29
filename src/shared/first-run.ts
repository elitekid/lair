import type { EngineId } from './core-types';

/** First-run setup requests. */
export type FirstRunRequest =
  /** Save the engine selected in step one as the default for new chats when advancing. */
  | { kind: 'first-run'; action: 'go'; step: 1 | 2 | 3; engine?: EngineId }
  | { kind: 'first-run'; action: 'trust'; path: string }
  | { kind: 'first-run'; action: 'finish' }
  /** The person agreed to the terms of use on the first-run screen. */
  | { kind: 'first-run'; action: 'terms' }
  /** User-confirmed skip. Finish regardless of readiness. */
  | { kind: 'first-run'; action: 'skip'; /** Dismiss onboarding with Later without confirmation. Block sending until ready. */ later?: true }
  /** Save the initial screen selection. null resets to unselected. */
  | { kind: 'first-run'; action: 'route'; route: 'local' | 'remote' | null };
