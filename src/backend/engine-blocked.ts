// Pre-send engine rejection needs only engine ID, status and in-app login support, without full service or settings objects.
import { ENGINE_LABELS, type EngineId, type EngineInfo, type ProviderConfig } from '../shared/contracts';
import { LOCAL_MODELS_PUBLIC } from '../shared/engine-release-data';
import { isAcpEngine, isPublicEngine } from '../logic/engines';
import { withJosa } from '../shared/i18n/core';
import { wire, WireError, wireLocal } from '../shared/i18n/wire';
import { AGENTS } from './acp/agents';
import { engineInstallOnlyJob, installingError } from './engine-children';
import { engineHiddenRefusal, localHiddenRefusal } from './engine-switch';

/** Terminal login command. For ACP prefer the command in engine status and fall back to the engine definition. */
function terminalLoginCommand(id: EngineId, info: EngineInfo): string {
  if (isAcpEngine(id)) return info.loginCommand ?? AGENTS[id].loginCommand;
  return id === 'codex' ? 'codex login' : id === 'claude' ? 'claude' : id;
}

// Share the rejection that appends a message indicating nothing was sent to the status text across four callers.
export function detailNotSentError(info: Pick<EngineInfo, 'detail' | 'detailI18n'>, account?: { engine: string; name: string }): Error {
  const text = `${account ? `${account.engine} "${account.name}" 계정 · ` : ''}${info.detail} 보내지 않았어.`;
  if (!info.detailI18n) return new Error(text);
  const detail = { detail: wireLocal(info.detailI18n, info.detail, 'ko'), ...{ detailEn: wireLocal(info.detailI18n, info.detail, 'en') } };
  return new WireError(account ? wire('wireEngine.blocked.accountNotSent', { ...account, ...detail }) : wire('wireEngine.blocked.notSent', detail), text);
}

/**
 * Block targets regardless of status. Use engine-hidden for unavailable release engines or hidden local model accounts, including existing session sends, continuations and scheduled runs.
 * If installation is the only blocker, reject as installing. Otherwise return nothing. Construct errors only for blocked targets.
 */
export function engineGateError(id: EngineId, provider?: Pick<ProviderConfig, 'kind'>): WireError | undefined {
  if (!isPublicEngine(id)) return engineHiddenRefusal(id);
  if (provider?.kind === 'local' && !LOCAL_MODELS_PUBLIC) return localHiddenRefusal();
  return engineInstallOnlyJob(id) ? installingError(id) : undefined;
}

/** Use installingError during installation, WireError with localization key for required login and existing text otherwise. */
export function engineBlockedError(id: EngineId, info: EngineInfo, appLogin: boolean): Error {
  if (engineInstallOnlyJob(id)) return installingError(id);
  const label = ENGINE_LABELS[id];
  // For a failed custom path show that path and reset instructions instead of installation guidance.
  if (info.locate?.explicitUnusable) return detailNotSentError(info);
  if (info.state === 'missing') {
    const text = `${withJosa(label, '을/를')} 찾지 못해 보내지 않았어. 설치한 뒤 설정에서 다시 확인해 줘. (${info.detail})`;
    if (!info.detailI18n) return new Error(text);
    return new WireError(wire('wireEngine.blocked.missing', { subject: withJosa(label, '을/를'), ...{ name: label }, detail: wireLocal(info.detailI18n, info.detail, 'ko'), ...{ detailEn: wireLocal(info.detailI18n, info.detail, 'en') } }), text);
  }
  if (info.state === 'login-required') {
    if (appLogin) return new WireError(id === 'grok' ? wire('wireEngine.blocked.loginGrok') : wire('wireEngine.blocked.loginInApp', { name: label }));
    return new WireError(wire('wireEngine.blocked.loginTerminal', { name: label, command: terminalLoginCommand(id, info) }));
  }
  return detailNotSentError(info);
}
