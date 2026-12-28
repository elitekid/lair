import type { Session } from '../shared/contracts';
import type { ApprovalMode } from '../shared/core-types';
import { wireLocal } from '../shared/i18n/wire';
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { insideWorkspace } from './approval-route';
import type { ApprovalDecision, EngineApproval } from './engine-contract';
import { autoApproves } from './session-approval';

interface DelegationCommandApprovalDeps {
  session(): Session | undefined;
  closing(): boolean;
  textLanguageOf(session: Session): InstructionLanguage;
  ask(request: EngineApproval): Promise<ApprovalDecision>;
}

/** Command approval for delegated checks in the original folder. Wait for manual approval on the delegation card. */
export async function checkDelegationCommandApproval(deps: DelegationCommandApprovalDeps, turnId: string, directory: string,
  dataDirectory: string, request: EngineApproval, directApproval?: ApprovalMode): Promise<ApprovalDecision> {
  const session = deps.session();
  const turn = session?.turns.find(item => item.id === turnId);
  if (!session || (!turn && directApproval === undefined) || deps.closing() || request.signal.aborted) return 'cancel';

  const mode = directApproval ?? turn?.execution?.approval;
  try {
    if (autoApproves(session, mode, false)) return 'accept';
    if (mode === 'workspace' && request.targets) {
      const inside = await insideWorkspace(directory, request.targets.paths, undefined, dataDirectory);
      if (deps.session() !== session || deps.closing() || request.signal.aborted) return 'cancel';
      if (inside) return 'accept';
    }
    const language = deps.textLanguageOf(session);
    const reason = `${engineText(ENGINE_TEXT.delegateResults, language).checkApprovalReason}${wireLocal(request.reasonI18n, request.reason ?? '', language)}`;
    // The delegation card has no details field. Only a network approval keeps the actual command there, while its command names the host.
    const command = request.reasonI18n?.key === 'wireExtra.approval.network' ? request.details ?? request.command : request.command;
    return await deps.ask({ ...request, command, reason: reason.slice(0, 22000).replace(/[\uD800-\uDBFF]$/, '') });
  } catch { return 'decline'; }
}
