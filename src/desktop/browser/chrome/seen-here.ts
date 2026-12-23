// Check whether the local panel displays a connected Chrome tab. chrome/tabs.ts installs the check on gateway open and clears it on close.
// This indirection prevents a cycle from shown-text.ts through chrome/tabs.ts and preview-browser.

let probe: (() => boolean) | null = null;

export function setChromeSeenProbe(next: (() => boolean) | null): void { probe = next; }

/** Report another tab as the reason a Lair tab is hidden when hold places a Chrome tab in the panel. */
export const chromeSeenHere = (): boolean => probe?.() === true;
