// Canonical desktop update asset keys shared by types.ts, feed.ts and the publisher scripts/make-update-feed.mjs.
// The publisher imports this file directly with Node type stripping. Use only values and erasable syntax such as as const.

/** Packages downloaded and swapped in-app (macOS ZIP, Windows ZIP and Linux .tar.gz). */
export const DESKTOP_ASSET_KEYS = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64', 'linux-arm64'] as const;

/** Link-only packages (Linux .deb). The app neither downloads nor installs them. */
export const LINK_ASSET_KEYS = ['linux-x64-deb', 'linux-arm64-deb'] as const;

/** Allowed signed feed executable names by platform, legacy first and current last. Reject unlisted names. */
export const UPDATE_EXECUTABLE_NAMES = {
  darwin: ['Lair Preview', 'Lair'],
  win32: ['LairPreview.exe', 'Lair.exe'],
  linux: ['lair-preview', 'lair'],
} as const;
