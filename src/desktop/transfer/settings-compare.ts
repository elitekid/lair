import { sameValue } from '../../backend/settings-compare/keys';
import type { GuestConnection } from '../remote-guest';
import { GUEST_FEATURE_AUTO_COMPACT_FREE, GUEST_FEATURE_SUB_SESSION_FREE } from '../../remote/shared';
import { SUB_SESSION_LIMITS } from '../../shared/sub-session-types';
import { LEGACY_COMPACT_VALUES } from '../../shared/requests/settings-compare';
import type { AiComputerRoute } from '../targets/ai-computer-route';
import type { ComputerEntry } from '../../shared/window-bridge';
import type { SettingsApplyChoice, SettingsApplyItem, SettingsApplyResult, SettingsAppAction, SettingsCompareError, SettingsCompareResult, SettingsCompareRow, SettingsPeer, SettingsRequest, SettingsRow, SettingsSnapshot, SettingsValue } from '../../shared/requests/settings-compare';

interface Dependencies {
  computers(): ComputerEntry[];
  connection(hostId: string): Pick<GuestConnection, 'state'> | null;
  route: Pick<AiComputerRoute, 'resolve' | 'call'>;
  local(request: SettingsRequest): Promise<unknown>;
}

const failed = (error: SettingsCompareError = 'failed') => ({ ok: false as const, error });

/**
 * Coordinate settings comparison and synchronization without flow state because there is no package lifecycle.
 * Run settings-read on both sides and one settings-write on the receiver. Its backend decides whether to save.
 */
export function createSettingsCompareCoordinator(deps: Dependencies) {
  let disposed = false;

  function peer(hostId: string) {
    const connection = deps.connection(hostId);
    if (!connection || connection.state.phase !== 'connected') throw Object.assign(new Error('peer-offline'), { settingsError: 'peer-offline' });
    if (!(connection.state.hostFeatures ?? []).includes('settings-compare')) throw Object.assign(new Error('peer-outdated'), { settingsError: 'peer-outdated' });
    if (connection.state.permission !== 'full') throw Object.assign(new Error('remote-denied'), { settingsError: 'denied' });
  }

  const errorResult = (error: unknown) => {
    const value = error as { settingsError?: SettingsCompareError; appActionCode?: string } | null;
    if (value?.appActionCode === 'computer-disconnected' || value?.appActionCode === 'computer-not-found') return failed('peer-offline');
    if (value?.appActionCode === 'computer-version-mismatch') return failed('peer-outdated');
    if (value?.appActionCode === 'remote-denied') return failed('denied');
    return failed(value?.settingsError ?? 'failed');
  };

  /** Resolve the peer and check connectivity, capabilities and permissions. Selecting this computer yields peer-offline because there is no peer. */
  function target(computer: string | undefined): { hostId: string; name: string } {
    const resolved = deps.route.resolve(computer);
    if (resolved.local) throw Object.assign(new Error('peer-offline'), { settingsError: 'peer-offline' });
    peer(resolved.hostId);
    return { hostId: resolved.hostId, name: resolved.name };
  }

  /** Hosts before free entry reject the whole request for a value outside their fixed ones, so hold that row back. */
  const remoteRefuses = (hostId: string, key: string, value: SettingsValue): boolean => {
    const lacks = (feature: string) => !(deps.connection(hostId)?.state.hostFeatures ?? []).includes(feature);
    if (key === 'autoCompactTokens') return !LEGACY_COMPACT_VALUES.includes(value) && lacks(GUEST_FEATURE_AUTO_COMPACT_FREE);
    return key === 'subSessionRunning' && !(typeof value === 'number' && value <= SUB_SESSION_LIMITS.legacyRunningMax) && lacks(GUEST_FEATURE_SUB_SESSION_FREE);
  };

  const readRequest = { kind: 'settings-read', autoCompactFree: true, subSessionFree: true } satisfies SettingsRequest;
  const readRemote = async (to: { hostId: string; name: string }): Promise<SettingsSnapshot> => await deps.route.call(to, 'lair:request', [readRequest], false) as SettingsSnapshot;
  const readLocal = async (): Promise<SettingsSnapshot> => await deps.local(readRequest) as SettingsSnapshot;

  /** Check that all required engines are ready on the receiver. */
  const hasEngines = (row: SettingsRow | undefined, engines: string[]): boolean => (row?.needsEngine ?? []).every(engine => engines.includes(engine));

  function merge(local: SettingsSnapshot, remote: SettingsSnapshot): SettingsCompareRow[] {
    const localRows = new Map(local.rows.map(row => [row.key, row]));
    const remoteRows = new Map(remote.rows.map(row => [row.key, row]));
    // Older computers still list the removed reply detail setting.
    const keys = [...new Set([...local.rows.map(row => row.key), ...remote.rows.map(row => row.key)])].filter(key => key !== 'answerDetail');
    return keys.map((key): SettingsCompareRow => {
      const mine = localRows.get(key);
      const theirs = remoteRows.get(key);
      const base = { key, group: (mine ?? theirs)!.group, local: mine?.value, remote: theirs?.value };
      if (!mine || !theirs) return { ...base, same: false, blocked: ['missing'] };
      const same = sameValue(mine.value, theirs.value);
      // Each transfer direction requires the corresponding engine on the receiving side.
      const toLocal = same || hasEngines(theirs, local.engines) ? undefined : 'engine-missing-local' as const;
      const toRemote = same || hasEngines(mine, remote.engines) ? undefined : 'engine-missing-remote' as const;
      return { ...base, same, ...(toLocal || toRemote ? { blocked: [toLocal, toRemote].filter(Boolean) as NonNullable<SettingsCompareRow['blocked']> } : {}) };
    });
  }

  async function compare(computer: string | undefined): Promise<SettingsCompareResult> {
    try {
      if (disposed) return failed();
      const to = target(computer);
      const [local, remote] = await Promise.all([readLocal(), readRemote(to)]);
      return { ok: true, computerName: to.name, rows: merge(local, remote) };
    } catch (error) { return errorResult(error); }
  }

  async function write(side: 'local' | 'remote', to: { hostId: string; name: string }, changes: { key: string; value: SettingsValue }[]): Promise<SettingsApplyItem[]> {
    if (!changes.length) return [];
    const request = { kind: 'settings-write', changes, confirmed: true } satisfies SettingsRequest;
    try {
      return await (side === 'local' ? deps.local(request) : deps.route.call(to, 'lair:request', [request], true)) as SettingsApplyItem[];
    } catch (error) {
      // Report missing responses after dispatch separately as unconfirmed because application is uncertain. Preserve earlier completed results.
      const lost = error as { appActionCode?: unknown; unconfirmed?: unknown } | null;
      const reason = lost?.appActionCode === 'unconfirmed' || lost?.unconfirmed === true ? 'unconfirmed' as const : 'failed' as const;
      return changes.map(change => ({ key: change.key, status: 'rejected' as const, reason }));
    }
  }

  async function apply(computer: string | undefined, choices: SettingsApplyChoice[]): Promise<SettingsApplyResult> {
    try {
      if (disposed || !Array.isArray(choices) || !choices.length || new Set(choices.map(choice => choice?.key)).size !== choices.length
        || choices.some(choice => typeof choice?.key !== 'string' || (choice.toward !== 'local' && choice.toward !== 'remote'))) return failed();
      const to = target(computer);
      // Reread both sides immediately before applying to send current values even if they changed since comparison.
      const [local, remote] = await Promise.all([readLocal(), readRemote(to)]);
      const mine = new Map(local.rows.map(row => [row.key, row]));
      const theirs = new Map(remote.rows.map(row => [row.key, row]));
      const items: SettingsApplyItem[] = [];
      const toLocal: { key: string; value: SettingsValue }[] = [];
      const toRemote: { key: string; value: SettingsValue }[] = [];
      for (const { key, toward } of choices) {
        const from = (toward === 'local' ? theirs : mine).get(key);
        if (!from || !(toward === 'local' ? mine : theirs).has(key)) { items.push({ key, status: 'rejected', reason: 'unknown-key' }); continue; }
        if (toward === 'remote' && remoteRefuses(to.hostId, key, from.value)) { items.push({ key, status: 'rejected', reason: 'invalid-value' }); continue; }
        (toward === 'local' ? toLocal : toRemote).push({ key, value: from.value });
      }
      items.push(...await write('local', to, toLocal), ...await write('remote', to, toRemote));
      return { ok: true, items };
    } catch (error) { return errorResult(error); }
  }

  /** AI comparison returns only differences. Sync imports remote values locally after the preceding confirmation card. */
  async function ai(_owner: string, action: SettingsAppAction): Promise<unknown> {
    if (action.kind === 'settings-compare') {
      const result = await compare(action.computer);
      if (!result.ok) return result;
      // Return differences starting at offset. The action runner trims the sole top-level array rows and sets nextOffset if oversized.
      const differing = result.rows.filter(row => !row.same);
      const from = Math.min(typeof action.offset === 'number' && Number.isSafeInteger(action.offset) && action.offset > 0 ? action.offset : 0, differing.length);
      return { ok: true, computerName: result.computerName, sameCount: result.rows.length - differing.length, rows: differing.slice(from), offset: from, total: differing.length };
    }
    if (!Array.isArray(action.keys) || action.keys.some(key => typeof key !== 'string')) return failed();
    return apply(action.computer, action.keys.map((key): SettingsApplyChoice => ({ key, toward: 'local' })));
  }

  return {
    compare, apply, ai,
    /** Use the same peer check as comparison and sync to determine availability in the AI computer list. */
    usable: (hostId: string): boolean => { try { peer(hostId); return true; } catch { return false; } },
    peers: (): SettingsPeer[] => deps.computers().filter(item => item.targetId !== 'local').map(item => { const state = deps.connection(item.targetId)?.state; const online = state?.phase === 'connected'; return { computer: item.targetId, name: item.name, online, supported: online && (state?.hostFeatures ?? []).includes('settings-compare') }; }),
    dispose: (): void => { disposed = true; },
  };
}
