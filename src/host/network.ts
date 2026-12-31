import { getCACertificates, rootCertificates } from 'node:tls';

/** The extra CA certificates and, when Node's env proxy is on, the proxy settings its own requests would use. */
export interface NetworkSettings { ca: string; httpProxy: string; httpsProxy: string; noProxy: string }

let extraCa: string | undefined;
/**
 * What Node's own requests trust besides its bundled roots (pkgs/tls has those): the NODE_EXTRA_CA_CERTS
 * certificates Node could read and, with --use-system-ca or NODE_USE_SYSTEM_CA=1, the system store.
 */
function ca(): string {
  if (extraCa === undefined) {
    const bundled = new Set(rootCertificates);
    extraCa = getCACertificates('default').filter(cert => !bundled.has(cert)).join('\n');
  }
  return extraCa;
}

export function network(): NetworkSettings {
  const env = process.env;
  const proxies = env.NODE_USE_ENV_PROXY === '1'
    || [...process.execArgv, ...(env.NODE_OPTIONS ?? '').split(/\s+/)].includes('--use-env-proxy');
  return {
    ca: ca(),
    httpProxy: proxies ? env.http_proxy ?? env.HTTP_PROXY ?? '' : '',
    httpsProxy: proxies ? env.https_proxy ?? env.HTTPS_PROXY ?? '' : '',
    noProxy: proxies ? env.no_proxy ?? env.NO_PROXY ?? '' : '',
  };
}
