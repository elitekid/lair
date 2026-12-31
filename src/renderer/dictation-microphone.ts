// Dictation microphone selection and sound test. Like read-aloud.ts, store the choice only in this device and browser's localStorage.
// Never send it to host settings or the remote protocol. No key means the system default microphone with deviceId omitted.
// Open only on user action. enumerateDevices reads without prompting. Request permission only for Show microphones or Test sound.
import { t as composerText } from '../shared/i18n/composer.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { toast } from './modals.js';
import { messageOf } from './util.js';

/** Callbacks passed by dictation.ts to wireDictationMicrophone to avoid circular imports. */
export interface DictationMicrophoneDeps {
  phase: () => unknown;
  setRowTarget: (row: HTMLElement, target: 'device') => void;
  pageNow: () => string | null;
  pageVisible: () => boolean;
  onShown: (run: () => void) => unknown;
  onClose: (run: () => void) => unknown;
  onPageVisibility: (run: () => void) => unknown;
}
// Assume dictation inactive and settings hidden until wired.
let deps: DictationMicrophoneDeps | null = null;
const dictationPhase = (): unknown => (deps ? deps.phase() : null);
const settingsPageNow = (): string | null => (deps ? deps.pageNow() : null);
const settingsPageVisible = (): boolean => (deps ? deps.pageVisible() : false);

const KEY = 'lair-next.dictation-microphone.v1';
const TEST_MS = 10_000; // Stop the sound test automatically after ten seconds.
const TICK_MS = 100; // Level meter refresh interval using one timer.
const HEARD_LEVEL = 0.002; // About -54 dBFS. Count sound as detected if it exceeds this even once.
const METER_FLOOR_DB = -60; // Meter range from -60 dB (empty) to -10 dB (full).
const METER_RANGE_DB = 50;
const MAX_SNAPSHOT_DEVICES = 20;
const MAX_SNAPSHOT_LABEL = 100;

const isWeb = () => window.lair?.appInfo?.version === 'web';
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

export interface DictationMicrophone { deviceId: string; label?: string }
export interface MicrophoneDevice { deviceId: string; label: string }
export interface MicrophoneList { devices: MicrophoneDevice[]; /** All names blank indicates permission is pending. */ needPermission: boolean }

// --- Saved selection ---

/** Saved microphone or null for system default if the key is missing or corrupt. */
export function loadDictationMicrophone(): DictationMicrophone | null {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<DictationMicrophone> | null;
    if (!raw || typeof raw.deviceId !== 'string' || !raw.deviceId) return null;
    return { deviceId: raw.deviceId, ...(typeof raw.label === 'string' && raw.label ? { label: raw.label } : {}) };
  } catch { return null; }
}

/** Return true on success or false if storage is blocked. Pass null to remove the key and restore the system default. */
export function saveDictationMicrophone(value: DictationMicrophone | null): boolean {
  try {
    if (value) localStorage.setItem(KEY, JSON.stringify({ deviceId: value.deviceId, ...(value.label ? { label: value.label } : {}) }));
    else localStorage.removeItem(KEY);
    return true;
  } catch { return false; }
}

/** Additional getUserMedia audio constraints. Require exact for selected devices because ideal can silently open another device. */
export function dictationDeviceConstraint(): { deviceId?: { exact: string } } {
  const chosen = loadDictationMicrophone();
  return chosen ? { deviceId: { exact: chosen.deviceId } } : {};
}

/** Shared permission denial message for dictation startup and sound tests. */
export function micDeniedText(): string {
  return composerText(isWeb() ? 'composer.dict.micDeniedWeb' : window.lair.platform === 'darwin' ? 'composer.dict.micDenied' : 'composer.dict.micDeniedOther');
}

/** Microphone open error. If the selected device is missing, prompt for reselection without switching devices. */
function openErrorText(reason: unknown): string {
  const name = reason instanceof DOMException ? reason.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return micDeniedText();
  if (loadDictationMicrophone() && (name === 'NotFoundError' || name === 'OverconstrainedError')) return composerText('composer.dict.micUnavailable');
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return composerText('composer.dict.micNone');
  return composerText('composer.dict.micOpenFailed', { reason: messageOf(reason) });
}

// --- Devices ---

/**
 * List physical inputs excluding 'default' and 'communications' aliases. All names blank means permission has yet to be granted.
 * enumerateDevices never prompts. Return an empty list on failure.
 */
export async function listMicrophones(): Promise<MicrophoneList> {
  let all: MediaDeviceInfo[] = [];
  try { all = (await navigator.mediaDevices?.enumerateDevices()) ?? []; } catch { all = []; }
  const inputs = all.filter(item => item.kind === 'audioinput' && item.deviceId !== 'default' && item.deviceId !== 'communications');
  const needPermission = inputs.length > 0 && inputs.every(item => !item.label);
  return { needPermission, devices: needPermission ? [] : inputs.filter(item => item.deviceId).map(item => ({ deviceId: item.deviceId, label: item.label })) };
}

/** Current value for AI screen commands (screen-ai-commands.ts). Never activate the microphone or prompt for permission. */
export async function dictationMicrophoneSnapshot(): Promise<{ deviceId: string | null; label: string; devices: MicrophoneDevice[] }> {
  const { devices } = await listMicrophones();
  const saved = loadDictationMicrophone();
  const match = saved ? devices.find(item => item.deviceId === saved.deviceId) : undefined;
  return {
    deviceId: saved?.deviceId ?? null,
    label: (match?.label ?? saved?.label ?? '').slice(0, MAX_SNAPSHOT_LABEL).replace(/[\uD800-\uDBFF]$/, ''),
    devices: devices.slice(0, MAX_SNAPSHOT_DEVICES).map(item => ({ deviceId: item.deviceId, label: item.label.slice(0, MAX_SNAPSHOT_LABEL).replace(/[\uD800-\uDBFF]$/, '') })),
  };
}

/** Select via AI screen command. 'default' uses the system default. Return 'unknown' for unlisted IDs without saving. */
export async function chooseDictationMicrophone(value: string, isCurrent: () => boolean): Promise<'ok' | 'unknown' | 'failed' | 'superseded'> {
  let chosen: DictationMicrophone | null = null;
  if (value !== 'default') {
    const found = (await listMicrophones()).devices.find(item => item.deviceId === value);
    if (!isCurrent()) return 'superseded';
    if (!found) return 'unknown';
    chosen = { deviceId: found.deviceId, ...(found.label ? { label: found.label } : {}) };
  }
  if (!saveDictationMicrophone(chosen)) return 'failed';
  stopMicrophoneTest();
  renderDictationMicrophone();
  return 'ok';
}

// --- Settings row ---

let list: MicrophoneList | null = null;
let listSeq = 0;
let watching = false; // Listen for devicechange while voice settings are open.
let revealing = false;
let notice = ''; // Inline notice after a sound test with no sound detected.

async function refresh(): Promise<void> {
  const seq = ++listSeq;
  const next = await listMicrophones();
  if (seq !== listSeq) return; // A newer read has started.
  list = next;
  renderDictationMicrophone();
}

const onDeviceChange = (): void => { void refresh(); };

/** Listen for devicechange only while voice settings are visible. Read once on entry and unsubscribe and stop testing on exit. */
function syncPage(): void {
  const visible = settingsPageNow() === 'speech' && settingsPageVisible();
  if (visible && !watching) {
    watching = true;
    navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);
    void refresh();
  } else if (!visible && watching) {
    watching = false;
    navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
    listSeq++; // Discard late reads after leaving.
    notice = '';
    stopMicrophoneTest();
  }
}

/** Render current settings from the cached list only. Never query devices or open the microphone here. */
export function renderDictationMicrophone(): void {
  const row = el('speech-microphone-row');
  const select = el<HTMLSelectElement>('speech-microphone');
  const reveal = el<HTMLButtonElement>('speech-microphone-reveal');
  const button = el<HTMLButtonElement>('speech-microphone-test');
  const state = el('speech-microphone-state');
  if (!row || !select || !reveal || !button || !state) return;
  // Always show this device's value even in connected windows.
  deps?.setRowTarget(row, 'device');
  const chosen = loadDictationMicrophone();
  const needPermission = list?.needPermission ?? false;
  const connected = !chosen || !list || needPermission || list.devices.some(item => item.deviceId === chosen.deviceId);
  const text = needPermission ? composerText('composer.dict.micPermissionDesc') : !connected ? composerText('composer.dict.micMissingDesc') : notice;
  if (state.textContent !== text) state.textContent = text;
  select.hidden = needPermission;
  reveal.hidden = !needPermission;
  reveal.disabled = revealing;
  // Rebuild the selector only when the list or choice changes to keep open dropdowns open.
  const unnamed = shellText('shell.speechMicrophone.unnamed');
  const options: Array<{ value: string; text: string }> = [{ value: '', text: shellText('shell.speechMicrophone.option') }];
  for (const item of list?.devices ?? []) options.push({ value: item.deviceId, text: item.label || unnamed });
  if (chosen && !options.some(item => item.value === chosen.deviceId)) {
    const name = chosen.label || unnamed;
    options.push({ value: chosen.deviceId, text: list && !needPermission ? shellText('shell.speechMicrophone.offline', { name }) : name });
  }
  const signature = JSON.stringify(options);
  if (select.dataset.options !== signature) {
    select.dataset.options = signature;
    select.replaceChildren(...options.map(item => new Option(item.text, item.value)));
  }
  select.value = chosen?.deviceId ?? '';
  const busy = dictationPhase() !== null;
  const label = test ? shellText('shell.speechMicrophone.testStop') : shellText('shell.speechMicrophone.test');
  if (button.textContent !== label) button.textContent = label;
  // Block new sound tests during dictation but allow stopping an active test.
  button.disabled = busy && !test;
  button.title = busy ? composerText('composer.dict.micTestBusy') : '';
}

/** Show microphones requests permission only on user click, immediately closes tracks and then refreshes the list. */
async function revealNames(): Promise<void> {
  if (revealing) return;
  revealing = true;
  renderDictationMicrophone();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
  } catch (reason) { toast(openErrorText(reason)); }
  revealing = false;
  await refresh();
}

// --- Sound test ---

interface Test { stream?: MediaStream; context?: AudioContext; source?: MediaStreamAudioSourceNode; timer?: number; startedAt: number; heard: boolean }
let test: Test | null = null;

const setLevel = (level: number): void => {
  const bar = document.querySelector<HTMLElement>('#speech-microphone-row .speech-mic-meter > i');
  if (bar) bar.style.width = `${Math.round(level * 100)}%`;
};

/** Stop testing and release tracks, AudioContext and timer. If silent is true, leave a no-sound notice on the row. */
export function stopMicrophoneTest(silent = false): void {
  const running = test;
  if (!running) return;
  test = null;
  window.clearInterval(running.timer);
  running.source?.disconnect();
  for (const track of running.stream?.getTracks() ?? []) track.stop();
  void running.context?.close().catch(() => {});
  notice = silent ? composerText('composer.dict.micTestSilent') : '';
  setLevel(0);
  renderDictationMicrophone();
}

async function startTest(): Promise<void> {
  if (dictationPhase() !== null) { toast(composerText('composer.dict.micTestBusy')); return; }
  const mine: Test = { startedAt: 0, heard: false };
  test = mine;
  notice = '';
  renderDictationMicrophone();
  let stream: MediaStream;
  try {
    // Use the same raw mono constraints and selected device as dictation.
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1, ...dictationDeviceConstraint() } });
  } catch (reason) {
    if (test === mine) { test = null; renderDictationMicrophone(); toast(openErrorText(reason)); }
    return;
  }
  // Immediately close tracks if stopped while opening by another click, selection change, leaving the page or starting dictation.
  if (test !== mine) { for (const track of stream.getTracks()) track.stop(); return; }
  // Close without recording if voice settings became hidden while awaiting permission, even if syncPage had yet to subscribe and could not stop the test.
  if (!(settingsPageNow() === 'speech' && settingsPageVisible())) {
    for (const track of stream.getTracks()) track.stop();
    if (test === mine) { test = null; setLevel(0); renderDictationMicrophone(); }
    return;
  }
  mine.stream = stream;
  try {
    const context = new AudioContext();
    mine.context = context;
    const source = context.createMediaStreamSource(stream);
    mine.source = source;
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser); // Keep speakers disconnected to prevent feedback.
    void context.resume().catch(() => {});
    const buffer = new Float32Array(analyser.fftSize);
    mine.startedAt = performance.now();
    // One timer handles rendering and timeout. stopMicrophoneTest clears it.
    mine.timer = window.setInterval(() => {
      if (test !== mine) return;
      analyser.getFloatTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i];
      const rms = Math.sqrt(sum / buffer.length);
      if (rms > HEARD_LEVEL) mine.heard = true;
      const db = rms > 0 ? 20 * Math.log10(rms) : METER_FLOOR_DB;
      setLevel(Math.max(0, Math.min(1, (db - METER_FLOOR_DB) / METER_RANGE_DB)));
      if (performance.now() - mine.startedAt >= TEST_MS) stopMicrophoneTest(!mine.heard);
    }, TICK_MS);
  } catch (reason) {
    stopMicrophoneTest();
    toast(composerText('composer.dict.micOpenFailed', { reason: messageOf(reason) }));
  }
}

/** AI screen command: run the sound test on the visible voice settings page, as its button does. */
export async function startMicrophoneTest(): Promise<boolean> {
  if (!test) await startTest();
  return test !== null;
}

// --- Wiring ---

/** Wire settings buttons and selector and manage subscriptions as settings open and close. Call once at startup. */
export function wireDictationMicrophone(wired: DictationMicrophoneDeps): void {
  deps = wired;
  el<HTMLSelectElement>('speech-microphone')?.addEventListener('change', event => {
    const value = (event.target as HTMLSelectElement).value;
    const found = list?.devices.find(item => item.deviceId === value);
    const label = found?.label || (loadDictationMicrophone()?.deviceId === value ? loadDictationMicrophone()?.label : undefined);
    saveDictationMicrophone(value ? { deviceId: value, ...(label ? { label } : {}) } : null);
    // Stop testing on selection changes.
    stopMicrophoneTest();
    renderDictationMicrophone();
  });
  el('speech-microphone-reveal')?.addEventListener('click', () => { void revealNames(); });
  el('speech-microphone-test')?.addEventListener('click', () => { if (test) stopMicrophoneTest(); else void startTest(); });
  // Check page visibility on every settings render and close. Subscribe on entry and unsubscribe on exit. Registration lasts for the app lifetime so ignore its cleanup function.
  wired.onShown(syncPage);
  wired.onClose(syncPage);
  // Also unsubscribe when narrow-window navigation or search hides only the page without firing visibility hooks.
  wired.onPageVisibility(syncPage);
  // Release any open microphone on window close or navigation away.
  window.addEventListener('pagehide', () => { stopMicrophoneTest(); if (watching) navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange); watching = false; });
}
