/**
 * Build a comma-separated Chrome Accept-Language list in user order. Append the base language after consecutive regional variants
 * as Chrome does. Preserve scripts such as Hans in zh-Hans-CN. Append en-US and en if en is missing.
 */
export function chromeAcceptLanguages(preferred: readonly string[]): string {
  const tags: string[] = [];
  const add = (tag: string): void => {
    if (!tags.includes(tag)) tags.push(tag);
  };
  let pendingBase = '';
  for (const raw of preferred) {
    const parts = raw.trim().replace(/_/g, '-').split('-').filter(Boolean);
    if (parts.length === 0) continue;
    const lang = parts[0].toLowerCase();
    if (pendingBase && pendingBase !== lang) add(pendingBase);
    pendingBase = '';
    if (parts.length === 1) {
      add(lang);
      continue;
    }
    const rest = parts.slice(1).map((p) => (/^([a-z]{2}|\d{3})$/i.test(p) ? p.toUpperCase() : p));
    add([lang, ...rest].join('-'));
    pendingBase = lang;
  }
  if (pendingBase) add(pendingBase);
  if (!tags.some((t) => t === 'en' || t.startsWith('en-'))) {
    add('en-US');
    add('en');
  }
  // Chrome adds q weights on send. Adding them here duplicates them as ";q=0.9;q=0.9".
  return tags.join(',');
}
