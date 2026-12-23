/** Electron drops session cookies on restart. Save them with an expiry to preserve logins. */
export const KEEP_SECONDS = 400 * 24 * 60 * 60; // Chrome's cookie lifetime limit
const kept = new WeakSet<Electron.Session>();

function keyOf(cookie: Electron.Cookie): string {
  return `${cookie.name}|${cookie.domain ?? ''}|${cookie.path ?? ''}`;
}

function urlOf(cookie: Electron.Cookie): string | null {
  const host = (cookie.domain ?? '').replace(/^\./, '');
  if (!host) return null;
  return `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`;
}

/**
 * Save the current cookie value instead of the stale notification value. Skip deleted cookies.
 * Electron 44 omits the Partitioned flag, so partitioned session cookies are copied without partitioning.
 * A deletion just after the read can be undone by this write. Deleting by name would also remove cookies on other paths.
 */
async function persistOnce(ses: Electron.Session, cookie: Electron.Cookie): Promise<void> {
  const url = urlOf(cookie);
  if (!url) return;
  const now = await ses.cookies.get({ url, name: cookie.name });
  const current = now.find((c) => c.name === cookie.name && c.domain === cookie.domain
    && c.path === cookie.path && c.hostOnly === cookie.hostOnly && c.session);
  if (!current) return;
  const details: Electron.CookiesSetDetails = {
    url,
    name: current.name,
    value: current.value,
    path: current.path,
    secure: current.secure,
    httpOnly: current.httpOnly,
    sameSite: current.sameSite,
    expirationDate: Date.now() / 1000 + KEEP_SECONDS,
  };
  // Set domain only for non-host-only cookies to avoid broadening scope.
  if (!current.hostOnly) details.domain = current.domain;
  await ses.cookies.set(details);
}

export function keepSessionCookies(ses: Electron.Session): void {
  if (kept.has(ses)) return;
  kept.add(ses);
  // Track only pending cookies. again marks another notification during processing.
  const inflight = new Map<string, { again: boolean }>();

  const persist = (cookie: Electron.Cookie): void => {
    const key = keyOf(cookie);
    const running = inflight.get(key);
    if (running) { running.again = true; return; }
    const pending = { again: false };
    inflight.set(key, pending);
    void (async () => {
      try {
        do {
          pending.again = false;
          await persistOnce(ses, cookie);
        } while (pending.again);
      } catch {
        // Ignore get and set failures.
      } finally {
        inflight.delete(key);
      }
    })();
  };

  ses.cookies.get({ session: true }).then((list) => { for (const c of list) persist(c); }).catch(() => {});
  // Keep the subscription for the app lifetime, like the Session.
  ses.cookies.on('changed', (_e, cookie, _cause, removed) => {
    if (removed || !cookie.session) return;
    persist(cookie);
  });
}
