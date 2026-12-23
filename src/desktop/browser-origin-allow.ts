/**
 * Check allowed origins consistently on initial open, navigation, history traversal, redirects, popups and current tab checks.
 * External page protections via topLocal, isLocalUrl and framesLocal apply independently.
 */
export function originAllowedIn(origins: ReadonlySet<string>, url: string): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  return origins.has(parsed.origin);
}
