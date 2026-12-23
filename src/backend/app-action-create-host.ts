// Service fields for request.create-session (host.newChatAccount, accountUse, enginesWithModel and newChatEngine).
// Keep service.ts within its line limit by accepting only specific values and functions here. app-actions.ts does not import this module.
import type { EngineId, EngineInfo } from '../shared/contracts';
import type { EngineEnabled } from '../shared/engine-release-data';
import type { NewChatDefaultSnapshot } from '../shared/new-chat-default';
import { accountUse, type AccountUse } from './app-action-create-session';
import { enginesWithModel } from './ai-targets-input';

/** Service dependencies required by createSessionHost. */
export interface CreateSessionHostDeps {
  newChatDefault: () => Pick<NewChatDefaultSnapshot, 'engine' | 'accounts'>;
  accountById: (id: string) => { engine: string; creditUse?: boolean } | undefined;
  targetInfo: (engine: EngineId, accountId: string | undefined) => EngineInfo;
  authBlocked: (id: string) => boolean;
  engineLogin: (engine: EngineId) => { removed?: boolean; creditUse?: boolean } | undefined;
  engineViews: () => Record<EngineId, EngineInfo>;
  engineEnabled: () => EngineEnabled;
}

export interface CreateSessionHost {
  newChatAccount(engine: EngineId): string | null | undefined;
  accountUse(engine: EngineId, account: string | undefined): AccountUse;
  enginesWithModel(model: string): EngineId[];
  newChatEngine(): EngineId | undefined;
}

export function createSessionHost(deps: CreateSessionHostDeps): CreateSessionHost {
  return {
    newChatAccount: engine => deps.newChatDefault().accounts[engine],
    accountUse: (engine, account) => accountUse(engine, account, { find: deps.accountById, info: deps.targetInfo, authBlocked: deps.authBlocked, login: deps.engineLogin }),
    enginesWithModel: model => enginesWithModel(deps.engineViews(), deps.engineEnabled(), model),
    // Use the default new chat engine only if enabled.
    newChatEngine: () => { const engine = deps.newChatDefault().engine; return deps.engineEnabled()[engine] ? engine : undefined; },
  };
}
