// Format Electron accelerators for capture shortcuts and command key labels.
// The caller determines macOS via MAC_KEYS in mac-keys.ts. Never read window.lair.platform or navigator here.

/** Map named keys to macOS display symbols. */
const MAC_KEY_GLYPHS: Record<string, string> = { Return: '↩', Enter: '↩', Up: '↑', Down: '↓', Left: '←', Right: '→', Tab: '⇥', Backspace: '⌫', Delete: '⌦', Escape: '⎋' };

function formatParts(accelerator: string, mac: boolean): string {
  const mods = new Set<'ctrl' | 'alt' | 'shift' | 'cmd'>();
  let key = '';
  for (const raw of accelerator.split('+')) {
    const part = raw.trim();
    const low = part.toLowerCase();
    if (!part) continue;
    if (low === 'commandorcontrol' || low === 'commandorctrl' || low === 'cmdorctrl' || low === 'cmdorcontrol') mods.add(mac ? 'cmd' : 'ctrl');
    else if (low === 'command' || low === 'cmd' || low === 'super' || low === 'meta') mods.add('cmd');
    else if (low === 'control' || low === 'ctrl') mods.add('ctrl');
    else if (low === 'alt' || low === 'option') mods.add('alt');
    else if (low === 'shift') mods.add('shift');
    else key = part;
  }
  if (mac) {
    const glyph = { ctrl: '⌃', alt: '⌥', shift: '⇧', cmd: '⌘' };
    const shown = (['ctrl', 'alt', 'shift', 'cmd'] as const).filter(name => mods.has(name)).map(name => glyph[name]).join('');
    return shown + (MAC_KEY_GLYPHS[key] ?? (key.length === 1 ? key.toUpperCase() : key));
  }
  const names = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', cmd: 'Super' };
  const shown = (['ctrl', 'alt', 'shift', 'cmd'] as const).filter(name => mods.has(name)).map(name => names[name]);
  return [...shown, key.length === 1 ? key.toUpperCase() : key].join('+');
}

/** Display Electron accelerators as symbols like ⇧⌘2 on macOS and Ctrl+Shift+2 elsewhere. Use Electron's process.platform ('darwin' for macOS). */
export function formatAccelerator(accelerator: string, platform: string): string {
  return formatParts(accelerator, platform === 'darwin');
}

/** Format CmdOrCtrl, Ctrl, Alt, Shift plus a key in ⌃⌥⇧⌘ order on macOS or as Ctrl+Alt+Shift+K elsewhere. */
export function formatKey(key: string, mac: boolean): string {
  return formatParts(key, mac);
}

/** Join shortcuts with ' / '. For just the first, use formatKey(keys[0], mac). */
export function formatKeys(keys: readonly string[], mac: boolean): string {
  return keys.map(key => formatKey(key, mac)).join(' / ');
}
