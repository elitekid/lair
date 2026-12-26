/**
 * Connection route examples shared by desktop remote settings and lair host guide.
 * Display commands only. The app never runs these transport configuration commands.
 * Keep reachDiagnosis pure so mapping probe results to diagnostic steps does not pull node:https into the renderer bundle.
 */
import type { DiagnosisStep } from './diagnosis';
import type { ReachResult } from './shared';
import { wire, type WireText } from '../shared/i18n/wire';
export interface RouteGuideInput {
  tailscalePort: number;
  externalPort: number;
  /** Hostname of the first address outside the Tailscale domain, falling back to a placeholder. */
  address?: string;
  /** Example placeholders default to Korean. routeGuide adds angle brackets. */
  placeholders?: { tunnelName: string; credentials: string; certificate: string; privateKey: string; sshUser?: string; sshHost?: string };
}

export interface RouteGuide {
  tailscale: string;
  /**
   * SSH tunnel on the same router. Provide the command to run on the other PC and the app and web addresses to use there.
   * Local access to port 47882 cannot verify client SSH, so this guide does not establish success in reachDiagnosis.
   */
  ssh: { command: string; appAddress: string; webAddress: string };
  cloudflared: string;
  caddy: string;
  nginx: string;
  notes: string[];
  /** Wire keys match notes in length and order. Render via wireLocal(notesI18n[i], notes[i]). */
  notesI18n: WireText[];
}

export const GUIDE_PLACEHOLDER_ADDRESS = 'lair.example.com';

/** Shared Tailscale enable and disable arguments for execution, display and copying. */
export const DEFAULT_TAILSCALE_SERVE_PORT = 443;
/** On conflict, suggest the first available port in order. */
export const SUGGEST_PORTS = [8443, 4443, 10000];
export const DISCOVERY_PORTS = [DEFAULT_TAILSCALE_SERVE_PORT, ...SUGGEST_PORTS];

export function returnAddress(link: string): string | undefined {
  if (!link.includes('?')) return undefined;
  return new URLSearchParams(link.slice(link.indexOf('?') + 1)).getAll('u').find(address => address.startsWith('https://'));
}
/** Tailnet sharing accepts integer ports 1–65535. The backend, UI and AI use this definition. */
export function isValidServePort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}
/** port is the Lair listener. servePort is the tailnet HTTPS port (default 443). */
export function tailscaleServeArgs(port: number, servePort: number = DEFAULT_TAILSCALE_SERVE_PORT): string[] {
  return ['serve', '--bg', `--https=${servePort}`, `http://127.0.0.1:${port}`];
}
/** Disable only "/" on this HTTPS port. Avoid disabling the whole --https=<p> listener or resetting it. */
export function tailscaleServeOffArgs(servePort: number = DEFAULT_TAILSCALE_SERVE_PORT): string[] {
  return ['serve', `--https=${servePort}`, '--set-path=/', 'off'];
}
export function tailscaleServeCommand(port: number, servePort: number = DEFAULT_TAILSCALE_SERVE_PORT): string { return `tailscale ${tailscaleServeArgs(port, servePort).join(' ')}`; }
export function tailscaleServeOffCommand(servePort: number = DEFAULT_TAILSCALE_SERVE_PORT): string { return `tailscale ${tailscaleServeOffArgs(servePort).join(' ')}`; }

export function routeGuide(input: RouteGuideInput): RouteGuide {
  const address = input.address?.trim() || GUIDE_PLACEHOLDER_ADDRESS;
  const target = `127.0.0.1:${input.externalPort}`;
  const ph = input.placeholders ?? { tunnelName: '터널 이름', credentials: '터널 인증 파일 경로', certificate: '인증서 경로', privateKey: '개인 키 경로' };
  return {
    tailscale: tailscaleServeCommand(input.tailscalePort),
    // Tunnel only to the external port. Port 47881 trusts Tailscale identity. Use a placeholder because the host and public addresses differ.
    ssh: {
      command: `ssh -N -L ${input.externalPort}:127.0.0.1:${input.externalPort} ${ph.sshUser ?? 'user'}@<${ph.sshHost ?? 'host'}>`,
      appAddress: `http://127.0.0.1:${input.externalPort}`,
      webAddress: `http://localhost:${input.externalPort}/lair/web/`,
    },
    cloudflared: [
      `tunnel: <${ph.tunnelName}>`,
      `credentials-file: <${ph.credentials}>.json`,
      'ingress:',
      `  - hostname: ${address}`,
      `    service: http://${target}`,
      '  - service: http_status:404',
    ].join('\n'),
    caddy: `${address} {\n  reverse_proxy ${target}\n}`,
    nginx: [
      'server {',
      '  listen 443 ssl;',
      `  server_name ${address};`,
      `  ssl_certificate <${ph.certificate}>;`,
      `  ssl_certificate_key <${ph.privateKey}>;`,
      '  client_max_body_size 8m;',
      '  location / {',
      `    proxy_pass http://${target};`,
      '    proxy_http_version 1.1;',
      '    proxy_set_header Host $host;',
      '    proxy_set_header Upgrade $http_upgrade;',
      '    proxy_set_header Connection "upgrade";',
      '    proxy_read_timeout 3600s;',
      '    proxy_buffering off;',
      '  }',
      '}',
    ].join('\n'),
    notes: [
      '프록시는 Lair가 실행 중인 같은 컴퓨터에서 127.0.0.1 주소로 전달해야 합니다.',
      '외부에서 접속할 https 주소를 "이 컴퓨터 주소"에 넣고 외부용 연결을 켜 주세요.',
      '연결 방식은 "자기 HTTPS 프록시"를 선택하세요. 한 포트에 클라우드플레어와 자기 프록시를 함께 사용하지 마세요.',
      '외부용 포트를 인터넷에 직접 열지 마세요. 외부에는 프록시만 공개해야 합니다.',
      '클라우드플레어 빠른 터널(trycloudflare)은 주소가 매번 바뀌어 등록이 해제됩니다. 이름 있는 터널을 사용하세요.',
      'client_max_body_size 8m 설정은 Lair가 한 번에 받을 수 있는 최대 크기(8MiB)에 맞춘 값입니다.',
    ],
    notesI18n: [wire('wireDoor.guide.proxyLocal'), wire('wireDoor.guide.externalAddress'), wire('wireDoor.guide.ownProxy'), wire('wireDoor.guide.noDirectOpen'),
      wire('wireDoor.guide.quickTunnel'), wire('wireDoor.guide.bodyLimit')],
  };
}

/**
 * Map one probe to address reachability, secure connection and external login stages. The caller fills the remaining stages.
 * Certificate errors indicate a reachable address with failed TLS. DNS and connectivity failures fail the first stage.
 * Classify by key. The UI supplies missing keys for older results via legacyReachCert in src/renderer/backend-text.ts.
 */
export function reachDiagnosis(item: { result: ReachResult; detail: string; detailI18n?: WireText }, at?: string): DiagnosisStep[] {
  const stamp = at ? { at } : {};
  if (item.result === 'none') {
    const own = item.detailI18n ? { detailI18n: item.detailI18n } : {};
    if (item.detailI18n?.key === 'wireDoor.reach.certFailed') {
      return [{ stage: 'address', result: 'ok', detail: '주소에는 연결되었습니다.', detailI18n: wire('wireDoor.diagnosis.addressConnected'), ...stamp }, { stage: 'tls', result: 'fail', detail: item.detail, ...own, ...stamp }];
    }
    return [{ stage: 'address', result: 'fail', detail: item.detail, ...own, ...stamp }];
  }
  const reached: DiagnosisStep[] = [{ stage: 'address', result: 'ok', detail: '주소에서 응답했습니다.', detailI18n: wire('wireDoor.diagnosis.addressAnswered'), ...stamp },
    { stage: 'tls', result: 'ok', detail: '인증서를 확인하고 연결했습니다.', detailI18n: wire('wireDoor.diagnosis.tlsOk'), ...stamp }];
  const own = item.detailI18n ? { detailI18n: item.detailI18n } : {};
  if (item.result === 'lair') return [...reached, { stage: 'gate', result: 'ok', detail: '외부 로그인에 막히지 않고 Lair가 응답했습니다(해당 없음이거나 통과).', detailI18n: wire('wireDoor.diagnosis.gateOk'), ...stamp }];
  if (item.result === 'guarded') return [...reached, { stage: 'gate', result: 'guarded', detail: item.detail, ...own, ...stamp }];
  return [...reached, { stage: 'gate', result: 'unknown', detail: item.detail, ...own, ...stamp }];
}
