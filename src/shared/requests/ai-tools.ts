import type { ComputerUseChoice, ComputerUseEngine, ComputerUseView } from '../computer-use';

export type AiToolRequest =
  /** Toggle AI access to app features as tools. Block this action for AI requests. */
  | { kind: 'set-app-actions'; enabled: boolean }
  | { kind: 'set-computer-use'; engine: ComputerUseEngine; choice: ComputerUseChoice };

export interface AiToolView {
  /** Allow AI to use app features as tools. Defaults to enabled. Persist only false. */
  appActionsEnabled?: boolean;
  /** Computer use choice per engine. Absent on older hosts. */
  computerUse?: ComputerUseView;
}
