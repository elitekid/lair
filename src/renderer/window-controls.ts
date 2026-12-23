// On Windows draw matching minimize, maximize and close buttons at the header's far right instead of native titleBarOverlay controls.
// Full-window overlays at z-index 300 or higher cover the header, hiding these buttons and blocking clicks while open.
// Skip web without windowControl, macOS and Linux. Set labels once since language changes reload the UI.
import { t as shellText } from '../shared/i18n/shell.js';

// Segoe Fluent Icons and Segoe MDL2 Assets glyphs for minimize E921, maximize E922, restore E923 and close E8BB.
const GLYPH_MIN = '\uE921';
const GLYPH_MAX = '\uE922';
const GLYPH_RESTORE = '\uE923';
const GLYPH_CLOSE = '\uE8BB';

export function wireWindowControls(): () => void {
  const bridge = window.lair;
  const header = document.getElementById('header');
  if (!bridge || bridge.platform !== 'win32' || typeof bridge.windowControl !== 'function' || !header) return () => undefined;
  const windowControl = bridge.windowControl.bind(bridge);

  const box = document.createElement('div');
  box.className = 'win-controls';
  const make = (kind: string, glyph: string, label: string, onClick: () => void): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `win-ctl win-ctl-${kind}`;
    button.textContent = glyph;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', onClick);
    return button;
  };
  const minimize = make('min', GLYPH_MIN, shellText('shell.windowControls.minimize'), () => windowControl('minimize'));
  const maximize = make('max', GLYPH_MAX, shellText('shell.windowControls.maximize'), () => windowControl('toggle-maximize'));
  const close = make('close', GLYPH_CLOSE, shellText('shell.windowControls.close'), () => bridge.closeWindow());
  box.append(minimize, maximize, close);
  header.append(box);

  const removeState = bridge.onWindowState(state => {
    const label = shellText(state.maximized ? 'shell.windowControls.restore' : 'shell.windowControls.maximize');
    maximize.textContent = state.maximized ? GLYPH_RESTORE : GLYPH_MAX;
    maximize.title = label;
    maximize.setAttribute('aria-label', label);
  });

  return () => { removeState(); box.remove(); };
}
