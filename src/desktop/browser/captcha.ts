// Classify CAPTCHA document URLs for the desktop browser gateway only.
// path restricts matches to descendants. widgetOnly matches subdomains excluding provider home and documentation sites such as apex, www and docs.
const providers: ReadonlyArray<{ domain: string; path?: string; widgetOnly?: boolean }> = [
  { domain: 'google.com', path: '/recaptcha' },
  { domain: 'recaptcha.net', path: '/recaptcha' },
  { domain: 'hcaptcha.com', widgetOnly: true },
  { domain: 'challenges.cloudflare.com' },
  { domain: 'arkoselabs.com', widgetOnly: true },
  { domain: 'funcaptcha.com', widgetOnly: true },
  { domain: 'geetest.com', widgetOnly: true },
  { domain: 'captcha-delivery.com' },
];
const siteHosts = new Set(['www', 'docs', 'dashboard', 'blog', 'status', 'support', 'help', 'developer', 'developers']);

export function isCaptchaUrl(value: unknown): boolean {
  if (typeof value !== 'string' || !value) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.replace(/\.$/, '');
  return providers.some(({ domain, path, widgetOnly }) => {
    if (host !== domain && !host.endsWith(`.${domain}`)) return false;
    if (path && url.pathname !== path && !url.pathname.startsWith(`${path}/`)) return false;
    if (!widgetOnly) return true;
    const sub = host === domain ? '' : host.slice(0, -domain.length - 1);
    return sub !== '' && !siteHosts.has(sub.split('.').pop()!);
  });
}
