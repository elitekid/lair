import type { RemoteHostAction, RemoteHostResult, RemoteStatus } from '../../remote/shared';
import { HOST_ADMIN_ACTIONS } from '../../shared/host-admin';
import { wire } from '../../shared/i18n/wire';
import { wireRefusal, type RemoteChannel } from './common';

/**
 * remote:host-admin gives guest windows limited access to connection and phone push settings.
 * The request gate classifies reads and changes using the same src/shared/host-admin.ts table. Reject unknown actions here.
 */
export interface HostAdminDeps {
  handle(action: RemoteHostAction, deviceId: string): Promise<RemoteHostResult>;
  /** Use the settings UI's lair:cli-* handlers for CLI installation and return their results unchanged. Undefined without a local command gateway. */
  cli(): { cliStatus(): Promise<unknown>; install(): Promise<unknown>; uninstall(): Promise<unknown>; status(): Promise<unknown> } | undefined;
}

/**
 * Keep only fields needed for connection status and phone notifications.
 * Omit addresses, passwords, invitations and pairing codes. Unused fields in the UI's RemoteStatus type remain empty.
 */
export function narrowAdminStatus(status: RemoteStatus): RemoteStatus {
  const narrow = {
    state: status.state,
    listening: status.listening,
    controlLocked: status.controlLocked,
    settings: { addresses: status.settings.addresses, tailscale: { enabled: status.settings.tailscale.enabled }, cloudflare: { enabled: status.settings.cloudflare.enabled }, push: status.settings.push },
    ...(status.webOrigins ? { webOrigins: status.webOrigins } : {}),
  };
  return narrow as unknown as RemoteStatus;
}

export function createHostAdminChannels(deps: HostAdminDeps): Record<'remote:host-admin', RemoteChannel> {
  return {
    'remote:host-admin': { run: async (origin, [action]) => {
      if (origin.kind !== 'remote') throw wireRefusal('invalid-args', wire('wireRemote.refuse.remoteOnly'), '원격 기기의 창구야.');
      const value = (action !== null && typeof action === 'object' ? action : {}) as Record<string, unknown>;
      const kind = String(value.kind);
      if (!Object.prototype.hasOwnProperty.call(HOST_ADMIN_ACTIONS, kind)) throw wireRefusal('unknown-action', wire('wireRemote.refuse.unknownAction'), '연결한 컴퓨터의 Lair 앱이 모르는 동작이야.');
      const narrowed = async (request: RemoteHostAction): Promise<RemoteHostResult> => {
        const result = await deps.handle(request, origin.deviceId);
        return { ...result, status: narrowAdminStatus(result.status) };
      };
      switch (kind) {
        case 'status': return narrowed({ kind: 'status' });
        case 'host-options': {
          if (typeof value.pushEnabled !== 'boolean') throw wireRefusal('invalid-args', wire('wireRemote.refuse.unknownAction'), '바꿀 칸을 확인하지 못했어.');
          return { status: (await narrowed({ kind: 'host-options', pushEnabled: value.pushEnabled })).status };
        }
        // Forward to the desktop settings handlers for host actions and the lair CLI. Pairing returns only the code, link and expiry.
        case 'revoke-all': { await deps.handle({ kind: 'host', request: { op: 'revoke-all' } }, origin.deviceId); return {}; }
        case 'pairing-code': {
          const pairing = (await deps.handle({ kind: 'host', request: { op: 'pairing-code' } }, origin.deviceId)).status.pairing;
          if (!pairing) throw wireRefusal('invalid-args', wire('wireRemote.refuse.unknownAction'), '등록 코드를 만들지 못했어.');
          return { code: pairing.code, link: pairing.link, expiresAt: pairing.expiresAt };
        }
        case 'tailscale-serve-state': { const done = await deps.handle({ kind: 'tailscale-serve-state' }, origin.deviceId); return { tailscaleServe: done.tailscaleServe }; }
        case 'tailscale-serve': {
          if (typeof value.on !== 'boolean') throw wireRefusal('invalid-args', wire('wireRemote.refuse.unknownAction'), '켤지 끌지 확인하지 못했어.');
          // Forward the phone's optional port and forced shutdown flag for runTailscaleServe to validate.
          if (value.servePort !== undefined && !(typeof value.servePort === 'number' && Number.isInteger(value.servePort))) throw wireRefusal('invalid-args', wire('wireRemote.refuse.unknownAction'), '포트 값이 맞지 않아.');
          const servePort = typeof value.servePort === 'number' ? value.servePort : undefined;
          const done = await deps.handle({ kind: 'tailscale-serve', on: value.on, ...(servePort === undefined ? {} : { servePort }), ...(value.force === true ? { force: true } : {}) }, origin.deviceId);
          return { tailscaleServe: done.tailscaleServe };
        }
        case 'cli-status': case 'cli-install': case 'cli-uninstall': {
          const cli = deps.cli();
          if (!cli) throw wireRefusal('unknown-action', wire('wireRemote.refuse.unknownAction'), '이 컴퓨터의 lair 명령 설치를 쓸 수 없어.');
          return kind === 'cli-status' ? await cli.status() : kind === 'cli-install' ? { cli: await cli.install() } : { cli: await cli.uninstall() };
        }
        default: throw wireRefusal('unknown-action', wire('wireRemote.refuse.unknownAction'), '연결한 컴퓨터의 Lair 앱이 모르는 동작이야.');
      }
    } },
  };
}
