import { clipChars, offsetOf, pageOf } from '../backend/requests/ai-result';
import { t } from '../shared/i18n/desktop';
import type { DeviceView, RemoteCheck, RemoteHostAction, RemoteHostResult, RemoteStatus, TailscaleServeState } from '../remote/shared';
import { isValidServePort } from '../remote/route-guide';
import { isApprovalUrl } from '../remote/tailscale-serve';
import { SCREEN_PREVIEW_ARG } from '../shared/app-action-wire';
import { WireError, wire } from '../shared/i18n/wire';

/**
 * app.remote-* actions use only state reads and action calls from RemoteHost.
 * Read the RemoteHost status getter afresh each time because actions can change it.
 */
export interface RemoteAiHost {
  readonly status: RemoteStatus;
  handle(action: RemoteHostAction, by?: undefined, signal?: AbortSignal): Promise<unknown>;
}

/** Device and host name character limit matching remote-host storage normalization. */
const NAME_CHARS = 80;
/** Limit long device list fields such as browser identification in web device os. */
const OS_CHARS = 80;
const VERSION_CHARS = 40;

/** Address, description and line limits for remote status and check results. */
const DETAIL_CHARS = 160;
const CHECK_ROWS = 8;

/** Forget a saved host via the settings lair:remote-guest forget handler registered by remote-connect.ts in local mode. */
let forgetHost: ((hostId: string) => Promise<void>) | null = null;
export function setRemoteForgetHost(forget: (hostId: string) => Promise<void>): void { forgetHost = forget; }

/** Status fields excluding pairing codes, passwords and device identities. */
function statusFields(status: RemoteStatus) {
  const { settings, screen, host, lastAccess } = status;
  return {
    door: status.state, problem: status.problem === null ? null : clipChars(status.problem, DETAIL_CHARS), blocked: status.blocked !== null,
    hostName: settings.hostName, enabled: settings.enabled, addresses: settings.addresses.slice(0, CHECK_ROWS).map(address => clipChars(address, DETAIL_CHARS)),
    tailscale: { enabled: settings.tailscale.enabled, port: settings.tailscale.port }, cloudflare: { enabled: settings.cloudflare.enabled, port: settings.cloudflare.port, via: settings.cloudflare.via ?? null },
    listening: status.listening, controlLocked: status.controlLocked, connected: status.connected ?? 0,
    pushEnabled: settings.push?.enabled !== false, preventSleep: host.preventSleep, blocking: host.blocking, openAtLogin: host.openAtLogin, fileVault: host.fileVault, autoLogin: host.autoLogin,
    screen: { enabled: settings.screen.enabled, watching: Boolean(screen.viewer), screenPermission: screen.screenPermission, inputPermission: screen.inputPermission },
    lastAccess: lastAccess ? { name: clipChars(lastAccess.name, NAME_CHARS), kind: lastAccess.kind, at: lastAccess.at, tunnel: lastAccess.tunnel } : null,
    devices: status.devices.filter(device => !device.revokedAt).length,
  };
}

/**
 * Detect listen failures on enabled tailscale and cloudflare routes like remoteListenFailures in src/renderer/remote-status-text.ts.
 * Require door on, route enabled and listening non-null. Ignore and omit text content. Otherwise door reports its own state.
 */
function listenFields(status: RemoteStatus): { listen?: 'ok' | 'failed'; listenFailed?: Array<'tailscale' | 'cloudflare'> } {
  if (status.state !== 'on') return {};
  const failed = (['tailscale', 'cloudflare'] as const).filter(tunnel => status.settings[tunnel].enabled && status.listening[tunnel] !== null);
  return failed.length ? { listen: 'failed', listenFailed: failed } : { listen: 'ok' };
}

/** Count unrevoked devices affected by revoke-all for both confirmation preview and execution. */
function revocable(status: RemoteStatus): { devices: number } {
  return { devices: status.devices.filter(device => !device.revokedAt).length };
}

/** Include only the readiness verdict and a short explanation. */
function checkFields(check: RemoteCheck) {
  const items = <T extends { address: string; result: string; detail: string }>(rows: T[]) =>
    rows.slice(0, CHECK_ROWS).map(row => ({ address: clipChars(row.address, DETAIL_CHARS), result: row.result, detail: clipChars(row.detail, DETAIL_CHARS) }));
  return { at: check.at, route: { result: check.route.result, detail: clipChars(check.route.detail, DETAIL_CHARS), items: items(check.route.items) },
    reach: { result: check.reach.result, detail: clipChars(check.reach.detail, DETAIL_CHARS), items: items(check.reach.items) } };
}

/**
 * Select only public device fields. Omit status, registration codes, links, identity and web origins.
 */
function deviceRow(device: DeviceView) {
  return { deviceId: device.deviceId, name: clipChars(device.name, NAME_CHARS), kind: device.kind, os: clipChars(device.os, OS_CHARS),
    appVersion: clipChars(device.appVersion, VERSION_CHARS), permission: device.permission, registeredAt: device.registeredAt, lastSeenAt: device.lastSeenAt,
    lastTunnel: device.lastTunnel, via: device.via };
}

function deviceIdOf(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 200) throw new WireError(wire('wireRemote.app.remoteDeviceIdInvalid'), 'deviceId 는 remote-devices 결과의 문자열이어야 합니다.');
  return value;
}

/** Require a trimmed name of 1–80 characters. Reject excessive length without truncating. */
function nameOf(value: unknown, field: string): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > NAME_CHARS) throw new WireError(wire('wireRemote.app.remoteNameInvalid', { field, max: NAME_CHARS }), `${field} 은 앞뒤 공백을 뺀 1~${NAME_CHARS}자여야 합니다.`);
  return name;
}

/** Open locally in a browser. Return false if unavailable or unsuccessful and keep URLs out of errors. */
async function openQuietly(openExternal: ((url: string) => Promise<void>) | undefined, url: string): Promise<boolean> {
  if (!openExternal) return false;
  try { await openExternal(url); return true; } catch { return false; }
}

/** AI-facing Tailscale fields exclude approvalUrl, raw hint and detail. */
function tailscaleServeFields(state: TailscaleServeState, approvalOpened: boolean, notOwnedOff: boolean) {
  const needsHuman = notOwnedOff || approvalOpened || ['needs-approval', 'needs-login', 'needs-machine-auth', 'stopped', 'missing', 'denied', 'conflict'].includes(state.phase);
  return { phase: state.phase, address: state.address, servePort: state.servePort ?? null, owned: state.owned ?? null, httpsAllowed: state.httpsAllowed ?? null, approvalOpened, needsHuman };
}

/** Require a registered, unrevoked device before invoking the action. */
function liveDevice(status: RemoteStatus, deviceId: string): DeviceView {
  const device = status.devices.find(item => item.deviceId === deviceId);
  if (!device || device.revokedAt) throw new WireError(wire('wireRemote.app.remoteDeviceGone'), '그 기기는 등록돼 있지 않거나 이미 해제됐습니다. remote-devices 로 다시 확인하세요.');
  return device;
}

/**
 * If a mutation throws but changed the state to the target, for example after a saved change and failed connection cleanup,
 * return partial:true, applied fields and unconfirmed:'connection-cleanup' with machine-readable labels. Rethrow if already at target or still unchanged.
 * Refresh host.status once after exceptions because a failed post-save credential acknowledgment can leave a stale snapshot.
 */
async function settle<T extends object>(host: RemoteAiHost, run: () => Promise<unknown>, reflected: () => boolean, fields: () => T): Promise<T | (T & { partial: true; unconfirmed: 'connection-cleanup' })> {
  const before = reflected();
  try { await run(); }
  catch (error) {
    if (before) throw error;
    // Status can fail while the remote door is off. Fall back to current values.
    try { await host.handle({ kind: 'host', request: { op: 'status' } }); } catch { /* Ignore refresh failure. */ }
    if (!reflected()) throw error;
    return { partial: true, ...fields(), unconfirmed: 'connection-cleanup' as const };
  }
  return fields();
}

/**
 * Remote kinds (remote-devices, remote-status, remote-check, remote-device-rename, remote-device-view-only, remote-device-revoke, remote-device-revoke-all, remote-screen-off, remote-screen-kick,
 * remote-host-rename, remote-host-options, remote-host-forget, remote-open-permission-settings, remote-tailscale-*, remote-disable, remote-enable).
 * Expose registration code generation, permission upgrades and screen sharing activation through scoped actions. Omit raw codes from results.
 * remote-enable always requires confirmation, preserves registered devices and omits pairing codes and passwords from results.
 * currentDeviceId identifies the requesting remote device and is absent for local windows. request-gate.ts blocks actions closed to remote origins.
 * app-setting-actions.ts calls sshAiAction in remote-routes/ssh-ipc.ts for remote-ssh-* status, enablement and device keys because they manage the OS SSH server.
 */
export async function remoteAiAction(host: RemoteAiHost | undefined, request: Record<string, unknown>, openExternal?: (url: string) => Promise<void>, currentDeviceId?: string, signal?: AbortSignal): Promise<unknown> {
  // Forgetting an outbound host uses the local saved list and needs no remote host.
  if (request.kind === 'remote-host-forget') {
    const hostId = typeof request.hostId === 'string' ? request.hostId.trim() : '';
    if (!forgetHost || !hostId) return { ok: false, code: forgetHost ? 'not-found' : 'unavailable' };
    await forgetHost(hostId);
    return { ok: true, hostId };
  }
  if (!host) throw new WireError(wire('wireRemote.app.remoteHostNotReady'), '원격 호스트가 아직 준비되지 않았습니다.');
  switch (request.kind) {
    case 'remote-nearby': {
      const locator = typeof request.locator === 'string' ? request.locator.replace(/\s/g, '') : undefined;
      if (request.locator !== undefined && (!locator || !/^[0-9]{6}$/.test(locator))) return { ok: false };
      const result = await host.handle({ kind: 'nearby', locator }) as RemoteHostResult;
      const { items, ...page } = pageOf([
        ...(result.status.requests ?? []).map(({ id, name }) => ({ request: { id, name } })),
        ...(result.nearby ?? []).map(computer => ({ computer })),
        ...(result.sshCandidates ?? []).map(ssh => ({ ssh })),
      ], offsetOf(request.offset));
      return {
        ...page,
        requests: items.flatMap(row => 'request' in row ? [row.request] : []),
        computers: items.flatMap(row => 'computer' in row ? [row.computer] : []),
        ssh: items.flatMap(row => 'ssh' in row ? [row.ssh] : []),
      };
    }
    case 'remote-answer': {
      if (typeof request.id !== 'string' || typeof request.allow !== 'boolean' || !host.status.requests?.some(r => r.id === request.id)) return { ok: false };
      if (signal?.aborted) return { ok: false };
      const result = await host.handle({
        kind: 'host', request: { op: 'answer-connection', id: request.id, allow: request.allow },
      }, undefined, signal) as { answerCancelled?: true };
      return { ok: !result.answerCancelled };
    }
    case 'remote-pairing-code':
      await host.handle({ kind: 'host', request: { op: 'pairing-code' } });
      return { created: true };
    case 'remote-device-full': {
      const deviceId = deviceIdOf(request.deviceId);
      liveDevice(host.status, deviceId);
      return settle(host, () => host.handle({ kind: 'host', request: { op: 'set-permission', deviceId, permission: 'full' } }),
        () => host.status.devices.find(item => item.deviceId === deviceId)?.permission === 'full',
        () => ({ deviceId, permission: 'full' as const }));
    }
    case 'remote-screen-on':
      return settle(host, () => host.handle({ kind: 'screen', enabled: true }),
        () => host.status.settings.screen.enabled,
        () => ({ screenEnabled: host.status.settings.screen.enabled }));

    case 'remote-status':
      // Refresh as in settings and return current values even when the remote door is off.
      try { await host.handle({ kind: 'status' }); } catch { /* Use current values. */ }
      return statusFields(host.status);
    case 'remote-check': {
      const result = await host.handle({ kind: 'check' }) as RemoteHostResult;
      if (!result.check) throw new WireError(wire('wireRemote.app.remoteCheckMissing'), '접속 준비 확인 결과를 받지 못했습니다.');
      return checkFields(result.check);
    }
    case 'remote-device-revoke-all': {
      const { devices: count } = revocable(host.status);
      const nothing = !count;
      // When the remote door is down, status omits devices. As in settings, skip revocation because absence is uncertain.
      if (nothing && host.status.state !== 'on') return { ok: false, code: 'unavailable', door: host.status.state };
      // Preview for app-actions.ts before confirmation. Count the same devices without changes.
      if (request[SCREEN_PREVIEW_ARG] === true) return { devices: count };
      if (nothing) return { revoked: 0 };
      // app-actions.ts supplies approved from the confirmed count. Recheck when revocation mutates the registry.
      const expected = request.approved as { devices: number } | undefined;
      return settle(host, () => host.handle({ kind: 'host', request: { op: 'revoke-all', ...(expected ? { expected } : {}) } }),
        () => { const left = revocable(host.status); return left.devices === 0; },
        () => { const left = revocable(host.status); return { revoked: count - left.devices }; });
    }
    case 'remote-host-options': {
      const { pushEnabled, preventSleep } = request;
      if ((pushEnabled === undefined && preventSleep === undefined) || (pushEnabled !== undefined && typeof pushEnabled !== 'boolean') || (preventSleep !== undefined && typeof preventSleep !== 'boolean')) {
        throw new WireError(wire('wireRemote.app.remoteHostOptionsInvalid'), 'pushEnabled 나 preventSleep 을 true 또는 false 로 넣어야 합니다.');
      }
      await host.handle({ kind: 'host-options', ...(typeof pushEnabled === 'boolean' ? { pushEnabled } : {}), ...(typeof preventSleep === 'boolean' ? { preventSleep } : {}) });
      return { pushEnabled: host.status.settings.push?.enabled !== false, preventSleep: host.status.host.preventSleep };
    }
    case 'remote-open-permission-settings': {
      if (request.which !== 'screen' && request.which !== 'input') throw new WireError(wire('wireRemote.app.remoteWhichInvalid'), 'which 는 screen 또는 input 이어야 합니다.');
      await host.handle({ kind: 'screen-permission', which: request.which });
      // Only macOS has this settings screen. The user grants permission.
      return { opened: process.platform === 'darwin' };
    }
    case 'remote-devices': {
      const status = host.status;
      const rows = status.devices.filter(device => !device.revokedAt).map(device => ({ ...deviceRow(device), ...(device.deviceId === currentDeviceId ? { current: true as const } : {}) }));
      const page = pageOf(rows, offsetOf(request.offset));
      // When off, report door state because an empty list says nothing about device presence.
      return { door: status.state, screen: { enabled: status.settings.screen.enabled, watching: Boolean(status.screen.viewer) },
        devices: page.items, total: page.total, offset: page.offset, ...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }) };
    }
    case 'remote-device-rename': {
      const deviceId = deviceIdOf(request.deviceId);
      const name = nameOf(request.name, 'name');
      liveDevice(host.status, deviceId);
      return settle(host, () => host.handle({ kind: 'host', request: { op: 'rename', deviceId, name } }),
        () => host.status.devices.find(item => item.deviceId === deviceId)?.name === name,
        () => ({ deviceId, name: host.status.devices.find(item => item.deviceId === deviceId)?.name ?? name }));
    }
    case 'remote-device-view-only': {
      const deviceId = deviceIdOf(request.deviceId);
      liveDevice(host.status, deviceId);
      // Use distinct actions for downgrades and upgrades (remote-device-full).
      return settle(host, () => host.handle({ kind: 'host', request: { op: 'set-permission', deviceId, permission: 'view-only' } }),
        () => host.status.devices.find(item => item.deviceId === deviceId)?.permission === 'view-only',
        () => ({ deviceId, permission: 'view-only' as const }));
    }
    case 'remote-device-revoke': {
      const deviceId = deviceIdOf(request.deviceId);
      liveDevice(host.status, deviceId);
      return settle(host, () => host.handle({ kind: 'host', request: { op: 'revoke', deviceId } }),
        () => Boolean(host.status.devices.find(item => item.deviceId === deviceId)?.revokedAt),
        () => ({ deviceId, revoked: true as const }));
    }
    case 'remote-screen-off':
      return settle(host, () => host.handle({ kind: 'screen', enabled: false }),
        () => !host.status.settings.screen.enabled,
        () => ({ screenEnabled: false as const }));
    case 'remote-screen-kick': {
      const hadViewer = Boolean(host.status.screen.viewer);
      await host.handle({ kind: 'screen-kick' });
      return { hadViewer };
    }
    case 'remote-host-rename': {
      const hostName = nameOf(request.hostName, 'hostName');
      if (hostName === host.status.settings.hostName) return { hostName, changed: false };
      // Rename restarts a running remote door. Otherwise save only and report door state.
      return settle(host, () => host.handle({ kind: 'save-settings', settings: { hostName } }),
        () => host.status.settings.hostName === hostName,
        () => ({ hostName: host.status.settings.hostName, changed: true, door: host.status.state }));
    }
    case 'remote-disable': {
      // Like the connection window's disable button, RemoteHost.handle disable clears enabled and stops the door while keeping devices. remote-enable requires confirmation.
      await host.handle({ kind: 'disable' });
      return { door: host.status.state, disabled: true };
    }
    case 'remote-enable': {
      // Like the connection window's enable button, RemoteHost.handle enable sets enabled and starts the door while keeping devices.
      // Skip if enabled and already on to avoid rewriting settings or restarting the door.
      const before = host.status;
      if (before.settings.enabled && before.state === 'on') return { door: before.state, enabled: true, already: true, ...listenFields(before) };
      // Report only door state and enabled route listener failure codes. Omit pairing codes, passwords, addresses and raw errors.
      await host.handle({ kind: 'enable' });
      return { door: host.status.state, enabled: true, ...listenFields(host.status) };
    }
    case 'remote-tailscale-serve': {
      if (typeof request.on !== 'boolean') throw new WireError(wire('wireRemote.app.remoteOnInvalid'), 'on 은 true 또는 false 여야 합니다.');
      const servePort = request.servePort;
      if (servePort !== undefined && !isValidServePort(servePort)) {
        throw new WireError(wire('wireRemote.app.remoteServePortInvalid'), 'servePort 는 1~65535 사이의 정수여야 합니다.');
      }
      // Omit force when disabling. The backend leaves unowned entries (owned false) running and reports that fact.
      const result = await host.handle({ kind: 'tailscale-serve', on: request.on, ...(servePort === undefined ? {} : { servePort }) }) as { tailscaleServe?: TailscaleServeState };
      const state = result.tailscaleServe;
      if (!state) throw new WireError(wire('wireRemote.app.remoteTailscaleStateMissing'), '테일스케일 상태를 받지 못했습니다.');
      // Open the approval URL locally and omit it from results.
      const approvalOpened = state.phase === 'needs-approval' && state.approvalUrl !== null && isApprovalUrl(state.approvalUrl)
        ? await openQuietly(openExternal, state.approvalUrl) : false;
      return tailscaleServeFields(state, approvalOpened, request.on === false && state.phase === 'on' && state.owned !== true);
    }
    case 'remote-tailscale-state': {
      const result = await host.handle({ kind: 'tailscale-serve-state' }) as { tailscaleServe?: TailscaleServeState };
      const state = result.tailscaleServe;
      if (!state) throw new WireError(wire('wireRemote.app.remoteTailscaleStateMissing'), '테일스케일 상태를 받지 못했습니다.');
      return tailscaleServeFields(state, false, false);
    }
    case 'remote-tailscale-up': {
      const result = await host.handle({ kind: 'tailscale-up' }) as { tailscaleUp?: NonNullable<RemoteHostResult['tailscaleUp']> };
      const up = result.tailscaleUp;
      if (!up) throw new WireError(wire('wireRemote.app.remoteTailscaleUpMissing'), '테일스케일 켜기 결과를 받지 못했습니다.');
      // Open the login URL locally and omit it from results.
      const loginOpened = up.result === 'login' && typeof up.loginUrl === 'string' && isApprovalUrl(up.loginUrl) ? await openQuietly(openExternal, up.loginUrl) : false;
      return { result: up.result, loginOpened, needsHuman: up.result === 'login' || up.result === 'machine-auth' || up.result === 'needs-app' || up.result === 'denied' };
    }
    default: throw new WireError(wire('wireRemote.app.remoteUnknownAction'), '알 수 없는 원격 동작입니다.');
  }
}
