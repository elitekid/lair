import { scheduleRender } from './state.js';

const PREFER_SET_KEY = 'lair-next-experiment-set-peek-prefer-set';
let preferSetHere: boolean | undefined;
export function preferSetOnClick(): boolean {
  try { return preferSetHere ??= localStorage.getItem(PREFER_SET_KEY) === '1'; } catch { return false; }
}

function syncSetting() {
  preferSetHere = undefined;
}

export function watchExperiments(): () => void {
  function changed(event: StorageEvent) {
    if (event.key !== null && event.key !== PREFER_SET_KEY) return;
    syncSetting();
    scheduleRender();
  }
  window.addEventListener('storage', changed);
  return () => window.removeEventListener('storage', changed);
}

export function savePreferSet(preferSet: boolean): void {
  try {
    localStorage.setItem(PREFER_SET_KEY, preferSet ? '1' : '0');
  } catch { return; }
  syncSetting();
}
