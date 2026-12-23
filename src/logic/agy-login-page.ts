// agy-login.ts checks URLs from Antigravity CLI output, and login-pages.ts repeats the check before reopening them.
// Accept only a parsed Google OAuth authorization URL with a single redirect_uri matching the Antigravity callback exactly.
const CALLBACK = 'https://antigravity.google/oauth-callback';

export function isAgyLoginPage(value: string): boolean {
  if (value.length > 8192 || /\s/.test(value)) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || url.host !== 'accounts.google.com' || url.pathname !== '/o/oauth2/auth' || url.username || url.password || url.hash) return false;
  const redirects = url.searchParams.getAll('redirect_uri');
  return redirects.length === 1 && redirects[0] === CALLBACK;
}
