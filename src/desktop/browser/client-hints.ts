// Electron omits Chrome client hints. The session profile supplies them once at installation.
/** Lowercase high-entropy hint names sent only when the origin requests them via Accept-CH. */
export const HIGH_ENTROPY_HINT_NAMES: ReadonlySet<string> = new Set([
  'sec-ch-ua-arch',
  'sec-ch-ua-bitness',
  'sec-ch-ua-full-version',
  'sec-ch-ua-full-version-list',
  'sec-ch-ua-model',
  'sec-ch-ua-platform-version',
  'sec-ch-ua-wow64',
]);

/** Extract only known high-entropy hint names from Accept-CH in lowercase. */
export function parseAcceptCh(value: string): string[] {
  const names: string[] = [];
  for (const part of value.split(',')) {
    const name = part.trim().replace(/^"|"$/g, '').toLowerCase();
    if (HIGH_ENTROPY_HINT_NAMES.has(name) && !names.includes(name)) names.push(name);
  }
  return names;
}
