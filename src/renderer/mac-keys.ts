// Determine Command key use on the device receiving keyboard input via Electron renderer navigator.platform on desktop or the viewing browser's value on web.
// Fall back to the user agent if platform is empty.
// Avoid imports because the separately bundled code-view editor also uses this module.
// Use window.lair.platform and hostPlatform for window chrome and host OS detection.
export const MAC_KEYS = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
