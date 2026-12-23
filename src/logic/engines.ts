import { ACP_ENGINE_IDS, ENGINE_IDS, RETIRED_ENGINE_IDS, type AcpEngineId, type EngineAccountView, type EngineId, type EngineInfo, type EngineLoginSetting, type RetiredEngineId } from '../shared/contracts';
import { DEFAULT_OFF_ENGINE_IDS, LOCAL_MODELS_PUBLIC, PUBLIC_ENGINE_IDS, type EngineEnabled, type EngineEnabledSaved } from '../shared/engine-release-data';

export function isRetiredEngine(id: unknown): id is RetiredEngineId {
  return typeof id === 'string' && (RETIRED_ENGINE_IDS as readonly string[]).includes(id);
}
export function isAcpEngine(id: string): id is AcpEngineId {
  return (ACP_ENGINE_IDS as readonly string[]).includes(id);
}
/** Engines outside PUBLIC_ENGINE_IDS are hidden everywhere in release builds and cannot receive new requests. */
export function isPublicEngine(id: unknown): id is EngineId {
  return typeof id === 'string' && (PUBLIC_ENGINE_IDS as readonly string[]).includes(id);
}
/** Exclude local accounts from selection when LOCAL_MODELS_PUBLIC hides local model connections. */
export function shownAccounts<T extends { provider?: { kind?: string } }>(accounts: readonly T[]): T[] {
  return LOCAL_MODELS_PUBLIC ? [...accounts] : accounts.filter(item => item.provider?.kind !== 'local');
}
/** Display a schedule pinned to an unavailable release engine as unset, falling back to the new chat default without changing storage. */
export function publicScheduleDefault<T extends { engine?: EngineId }>(value: T | undefined): T | undefined {
  return value && (!value.engine || isPublicEngine(value.engine)) ? value : undefined;
}
/** Always disable nonpublic engines. For public engines, prefer saved settings and otherwise disable only those on the default-off list. */
export function engineEnabledMap(saved?: EngineEnabledSaved): EngineEnabled {
  const table = {} as EngineEnabled;
  for (const id of ENGINE_IDS) {
    const chosen = saved?.[id];
    table[id] = isPublicEngine(id) && (typeof chosen === 'boolean' ? chosen : !DEFAULT_OFF_ENGINE_IDS.includes(id));
  }
  return table;
}
/** Use defaults until the enabled map is available, such as before the first UI snapshot. */
export function isEngineOn(id: string, enabled: EngineEnabled | undefined): boolean {
  const known = (ENGINE_IDS as readonly string[]).includes(id);
  if (!known) return false;
  return (enabled ?? engineEnabledMap())[id as EngineId];
}
/**
 * Model tabs, first run, questionnaires and new chat defaults always show enabled Codex, Claude, agy and Grok engines.
 * Show enabled ACP engines only after a local check reports a status other than missing. Engine settings show all for installation help.
 * Hide disabled engines except current. Pass current only for the engine already in use by the conversation or schedule.
 */
export function visibleEngineIds(engines: Partial<Record<EngineId, Pick<EngineInfo, 'state'>>> | undefined, current?: EngineId | readonly EngineId[], enabled?: EngineEnabled): EngineId[] {
  const keep: readonly (EngineId | undefined)[] = Array.isArray(current) ? current : [current as EngineId | undefined];
  return ENGINE_IDS.filter((id) => keep.includes(id) || (isEngineOn(id, enabled) && (!isAcpEngine(id) || (engines?.[id] && engines[id]!.state !== 'missing' && engines[id]!.state !== 'checking'))));
}

/** Reaching a limit preserves sign-in. Exclude unchecked states and those indicating installation alone. */
export function loggedIn(state: string): boolean {
  return state === 'ready' || state === 'usage-limit';
}

/**
 * With no engine login, show the signed-in default Lair account for new chats in the settings badge and status chip in place of a sign-in prompt.
 * This covers fresh installs with only a Lair login from the welcome screen. Sending eligibility (available) stays unchanged.
 */
export function managedDefaultAccount(info: EngineInfo | undefined, defaultId: string | null | undefined): EngineAccountView | undefined {
  if (info?.state !== 'login-required' || info.install || typeof defaultId !== 'string') return undefined;
  const view = info.accounts?.find(account => account.id === defaultId);
  return view && !view.provider && !view.providerInvalid && view.available && !view.authBusy && (!view.login || view.login.state === 'failed') && loggedIn(view.state) ? view : undefined;
}

/** Engines and logins available to AI instructions. Keep default and additional account home directories separate. */
export function instructionAccounts(engines: Partial<Record<EngineId, EngineInfo>>, settings: {
  engineEnabled?: EngineEnabledSaved; engineLogins?: Partial<Record<EngineId, EngineLoginSetting>>;
}) {
  const active = new Map<EngineId, string[]>();
  const enabled = engineEnabledMap(settings.engineEnabled);
  for (const id of ENGINE_IDS) {
    const info = engines[id];
    if (!enabled[id] || !info || info.install || info.state === 'missing' || info.state === 'checking' || info.state === 'unsupported-version') continue;
    const ids: string[] = [];
    if (!settings.engineLogins?.[id]?.removed && info.loginConfirmed !== false && (!info.login || info.login.state === 'failed') && loggedIn(info.state)) ids.push('default');
    for (const account of info.accounts ?? []) {
      if ((!account.login || account.login.state === 'failed') && !account.authBusy && loggedIn(account.state)) ids.push(account.id);
    }
    if (ids.length) active.set(id, ids);
  }
  return active;
}
