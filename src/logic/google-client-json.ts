// Pure parser for OAuth client JSON downloaded from the Google console. No Node or Electron dependencies.
// Return client_secret only as a value. Never include raw input in error codes.

export type GoogleClientJsonError = 'not-json' | 'service-account' | 'user-token' | 'no-client' | 'bad-client-id';
export type GoogleClientJsonResult =
  | { ok: true; kind: 'installed' | 'web'; clientId: string; secret?: string; redirectUris: string[] }
  | { ok: false; error: GoogleClientJsonError };

const CLIENT_ID_SUFFIX = '.apps.googleusercontent.com';
const MAX_CLIENT_ID = 256;
const MAX_SECRET = 512;
const MAX_REDIRECT_URIS = 32;
const BAD_CHARACTERS = /[\s\u0000-\u001f\u007f-\u009f]/;

type RecordValue = Record<string, unknown>;
const isRecord = (value: unknown): value is RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseGoogleClientJson(text: string): GoogleClientJsonResult {
  let root: unknown;
  try { root = JSON.parse(text); } catch { return { ok: false, error: 'not-json' }; }
  if (!isRecord(root)) return { ok: false, error: 'not-json' };
  if (root.type === 'service_account') return { ok: false, error: 'service-account' };
  if ('refresh_token' in root) return { ok: false, error: 'user-token' };
  const kind = isRecord(root.installed) ? 'installed' : isRecord(root.web) ? 'web' : undefined;
  const client = kind === 'installed' ? root.installed : kind === 'web' ? root.web : undefined;
  if (!kind || !isRecord(client)) return { ok: false, error: 'no-client' };
  const clientId = client.client_id;
  if (typeof clientId !== 'string' || clientId.length < 1 || clientId.length > MAX_CLIENT_ID || BAD_CHARACTERS.test(clientId) || !clientId.endsWith(CLIENT_ID_SUFFIX)) {
    return { ok: false, error: 'bad-client-id' };
  }
  const secret = typeof client.client_secret === 'string' && client.client_secret.length <= MAX_SECRET ? client.client_secret : undefined;
  const uris = client.redirect_uris;
  const redirectUris = Array.isArray(uris) && uris.every(item => typeof item === 'string') ? (uris as string[]).slice(0, MAX_REDIRECT_URIS) : [];
  return { ok: true, kind, clientId, ...(secret ? { secret } : {}), redirectUris };
}
