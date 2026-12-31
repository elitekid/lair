// Realtime voice rows on the Voice settings page, and the status voice chat reads before it starts.
// Hidden in web windows. In a window viewing a connected computer the choice, key and connection are this device's.
import { t as commonText } from '../shared/i18n/common.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { LIVE_PROVIDERS, type LiveProvider, type LiveRequest, type LiveStatus } from '../shared/live-voice-types.js';
import { confirmDialog, promptModal, toast } from './modals.js';
import { messageOf } from './util.js';

let status: LiveStatus | null = null;
let changed: () => void = () => {};

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const providerName = (id: LiveProvider) => LIVE_PROVIDERS.find(item => item.id === id)!.name;

export const liveStatus = (): LiveStatus | null => status;

/** Whether the next voice chat uses the realtime model. Only a saved choice with a saved key does. */
export function liveChosen(): boolean {
  return Boolean(status?.available && status.mode === 'live' && status.keys.includes(status.provider));
}

function paint(): void {
  const section = el('live-section');
  section.hidden = !status?.available;
  if (!status?.available) return;
  const provider = el<HTMLSelectElement>('live-provider');
  if (!provider.options.length) for (const item of LIVE_PROVIDERS) provider.add(new Option(item.name, item.id));
  provider.value = status.provider;
  const has = status.keys.includes(status.provider);
  const mode = el<HTMLSelectElement>('live-mode');
  mode.value = status.mode === 'live' && has ? 'live' : 'basic';
  (mode.options[1] as HTMLOptionElement).disabled = !has;
  el('live-key').textContent = shellText(has ? 'shell.live.keyChange' : 'shell.live.keyAdd');
  el('live-key-clear').hidden = !has;
  el('live-state').textContent = shellText(has ? 'shell.live.keyHas' : 'shell.live.keyNone');
}

export async function saveLive(request: Extract<LiveRequest, { kind: 'set' | 'set-key' | 'clear-key' }>): Promise<boolean> {
  let saved = true;
  try { status = await window.lair.live(request); }
  catch (reason) { saved = false; toast(shellText('shell.live.failed', { reason: messageOf(reason) })); }
  paint();
  changed();
  return saved;
}

async function enterKey(): Promise<void> {
  if (!status) return;
  const { provider } = status;
  const key = await promptModal({ title: shellText('shell.live.keyTitle', { name: providerName(provider) }), secret: true, maxLength: 4096 });
  if (key !== null && await saveLive({ kind: 'set-key', provider, key })) toast(shellText('shell.live.keySaved'));
}

async function removeKey(): Promise<void> {
  if (!status) return;
  const { provider } = status;
  const ok = await confirmDialog({ title: shellText('shell.live.keyClearTitle', { name: providerName(provider) }),
    body: shellText('shell.live.keyClearBody'), confirmLabel: commonText('common.delete'), danger: true });
  if (ok) await saveLive({ kind: 'clear-key', provider });
}

export function wireLiveSettings(onChange: () => void): void {
  changed = onChange;
  el<HTMLSelectElement>('live-mode').addEventListener('change', event => {
    void saveLive({ kind: 'set', mode: (event.target as HTMLSelectElement).value === 'live' ? 'live' : 'basic' });
  });
  el<HTMLSelectElement>('live-provider').addEventListener('change', event => {
    void saveLive({ kind: 'set', provider: (event.target as HTMLSelectElement).value as LiveProvider });
  });
  el('live-key').addEventListener('click', () => { void enterKey(); });
  el('live-key-clear').addEventListener('click', () => { void removeKey(); });
  if (window.lair.appInfo.version === 'web') return;
  if (window.lair.remote.mode === 'remote') {
    // Basic voice chat may transcribe on the connected computer here.
    const desc = el('live-mode-row').querySelector<HTMLElement>('.cv-desc')!;
    desc.dataset.i18n = 'shell.live.modeDescRemote';
    desc.textContent = shellText('shell.live.modeDescRemote');
  }
  void refreshLive();
  // Another window may have changed the choice. Focus arrives before the click that starts voice chat here.
  window.addEventListener('focus', () => { void refreshLive(); });
}

export async function refreshLive(): Promise<void> {
  try { status = await window.lair.live({ kind: 'status' }); } catch { return; /* Rows stay hidden. */ }
  paint();
  changed();
}
