// Canonical desktop update asset keys shared by types.ts, feed.ts and the publisher scripts/make-update-feed.mjs.
// The publisher imports this file directly with Node type stripping. Use only values and erasable syntax such as as const.

/** Packages downloaded and swapped in-app (macOS ZIP, Windows ZIP, Linux .tar.gz and AppImage). */
export const DESKTOP_ASSET_KEYS = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64', 'linux-x64-appimage', 'linux-arm64-appimage'] as const;

/** Link-only packages (Linux .deb and .rpm). The app neither downloads nor installs them. */
export const LINK_ASSET_KEYS = ['linux-x64-deb', 'linux-arm64-deb', 'linux-x64-rpm', 'linux-arm64-rpm'] as const;

/** Allowed signed feed executable names by platform, legacy first and current last. Reject unlisted names. */
export const UPDATE_EXECUTABLE_NAMES = {
  darwin: ['Lair Preview', 'Lair'],
  win32: ['LairPreview.exe', 'Lair.exe'],
  linux: ['lair-preview', 'lair'],
} as const;
