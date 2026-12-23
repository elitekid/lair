// Build commonRules.read and commonRules.update requests for phone.ts.
// The shared remote filter in src/backend/remote-result.ts hides the source session.
// Save and preview through the same common-rules backend as PC AI instruction settings (src/backend/requests/rules.ts).
import type { ActionArgs } from './phone-contract';
import type { CommonRulesAction } from '../shared/rules-types';

type ReadArgs = NonNullable<ActionArgs<'commonRules.read'>>;
type UpdateArgs = ActionArgs<'commonRules.update'>;

/** Build a read request. Without engine, read the legacy summary. sessionId and newChat require engine. */
export function commonRulesReadAction(args: ReadArgs | undefined): CommonRulesAction {
  if (!args?.engine) return { kind: 'read' };
  return { kind: 'read', engine: args.engine, ...(args.sessionId !== undefined ? { sessionId: args.sessionId } : args.newChat !== undefined ? { newChat: args.newChat } : {}) };
}

/** Build a save request from the single validated commonRules.update field (blocks, link or file). */
export function commonRulesUpdateAction(args: UpdateArgs): CommonRulesAction {
  const { scope, expectedRevision } = args;
  if (args.blocks !== undefined) return { kind: 'save', scope, expectedRevision, blocks: args.blocks };
  if (args.link !== undefined) return { kind: 'save', scope, expectedRevision, link: args.link };
  return { kind: 'save', scope, expectedRevision, file: args.file! };
}
