// Main process support for speech dictation.
import { registerLiveVoice } from './live-voice';
import { app, clipboard, systemPreferences, utilityProcess, type UtilityProcess } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SPEECH_AI_REQUESTS as speechAi, SPEECH_LOCAL_CHANGES as change, SPEECH_MAX_PCM_BYTES, type SpeechStatus, type SpeechResult } from '../shared/speech-types';
import { logLine, logStream } from '../backend/app-log';
import { t } from '../shared/i18n/desktop-system';
import type { IpcRegister } from './ipc-register';
import { cancelDownload, closeDownloads, detectHardware, hardwareStatus, hasGpu, modelById, modelPath, modelStatus, removeModel,
  saveCleanup, saveSettings, settings, startDownload, validLanguage, type Model } from './speech-models';
import { readSpeechWave } from './speech-wave';
import { registerVoice } from './voice';
import { serverInUse, serverTranscribe, stopServer } from './voice-server';
import { hasAvx2, invented, tidy } from './speech-rules';

// scripts/build.mjs or scripts/package-windows-preview.py writes speech/native.json. Try loading components in listed order.
// On Linux x64 without AVX2 only the Vulkan build remains, so no model can load the CPU build that would crash.
const natives = (() => {
  try {
    const listed = JSON.parse(readFileSync(join(__dirname, '../speech/native.json'), 'utf8')) as { file?: unknown; fastWindow?: unknown; vulkan?: unknown }[];
    const noAvx2 = process.platform === 'linux' && process.arch === 'x64' && !hasAvx2(readFileSync('/proc/cpuinfo', 'utf8'));
    return listed.filter(item => typeof item.file === 'string' && typeof item.fastWindow === 'boolean')
      .map(item => ({ path: join(__dirname, '../speech', item.file as string), fastWindow: item.fastWindow as boolean, vulkan: item.vulkan === true }))
      .filter(item => existsSync(item.path) && (item.vulkan || !noAvx2));
  } catch { return []; }
})();
// After unexpected worker exits such as Vulkan driver crashes, first undo GPU prioritization for this run, then skip the leading component. Always retain the last one.
const skipped = new Set<string>();
let fallbacks = 0;
// Windows Vulkan selects the first GPU. An integrated GPU can be much slower than a discrete one (4.7 seconds versus 0.1).
// Inspect devices on first load each run and reload with only the discrete GPU visible. Respect user-defined GGML_VK_VISIBLE_DEVICES.
// Parse the device list from ggml_vulkan lines on worker stderr.
// Without a GPU, Vulkan's built-in CPU path lacks AVX and takes 3 minutes for a 4.5-second chunk.
// Move to the next component (CPU build) if the current one reports no GPU.
const DEVICE_LINE = /^ggml_vulkan: (\d+) = (.+?) \| uma: ([01]) \|/;
const NO_GPU_LINE = /^whisper_backend_init_gpu: no GPU found/;
// Each worker startup emits over 70 whisper and ggml settings lines that crowd out recent logs.
// Keep only model file, GPU usage, device, active backend, error and warning lines.
const LIBRARY_LINE = /^(whisper|ggml)_\w+:/;
const KEPT_LINE = /loading model from|use gpu|GPU name|Found \d+ Vulkan|using \S+ backend|error|fail|warn|unable|cannot|abort|not found|assert/i;
const worthLogging = (line: string) => !LIBRARY_LINE.test(line) || KEPT_LINE.test(line) || DEVICE_LINE.test(line) || NO_GPU_LINE.test(line);
const userOrder = process.env.GGML_VK_VISIBLE_DEVICES !== undefined;
let gpuChecked = false;
let gpuOrder: { visible: string; name: string } | null = null;
let seen: { devices: { index: number; name: string; uma: boolean }[]; noGpu: boolean } = { devices: [], noGpu: false };
let checking: Promise<void> | null = null;
// scripts/build-whisper-mac.sh targets macOS 13.3 or later. Disable model downloads on older systems that cannot load the component.
const [major = 0, minor = 0] = process.getSystemVersion().split('.').map(Number);
// Call t() at display time so messages follow language changes after module load.
const unavailableKind: 'noParts' | 'macVersion' | '' = !natives.length ? 'noParts'
  : process.platform === 'darwin' && (major < 13 || (major === 13 && minor < 3)) ? 'macVersion' : '';
const unavailableText = (): string => unavailableKind === 'noParts' ? t('desktopSystem.speech.noParts') : unavailableKind === 'macVersion' ? t('desktopSystem.speech.macVersion') : '';

interface Selection { model: Model }
let selection: Selection | undefined;
let testing: { model: Model; child: UtilityProcess } | undefined;
let worker: UtilityProcess | null = null;
// A recently deselected worker may still have the file mapped when deletion arrives.
const workers = new Map<UtilityProcess, { model: Model; exited: Promise<void>; found: typeof seen }>();
// Distinguish fully prepared models from workers that only prepared shaders.
const modelReady = new WeakSet<UtilityProcess>();
const pending = new Map<string, { child: UtilityProcess; resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout; onPartial?: (text: string) => void }>();

/** server is false for remote devices: the user's speech server takes only recordings made at this computer. */
function status(server = true): SpeechStatus {
  const state = modelStatus(unavailableText());
  if (selection?.model.id !== state.model) {
    resetSelection();
    selection = { model: modelById(state.model) };
  }
  if (!server || !serverInUse('stt')) return state;
  // The user's server needs no local model or speech component, and no listed model is the one in use.
  const { unavailable: _unavailable, error: _error, ...rest } = state;
  return { ...rest, available: true, state: 'ready', models: state.models.map(item => ({ ...item, selected: false })) };
}

function resetSelection(): void {
  selection = undefined;
  checking = null;
  stopWorker();
}

function assertCurrent(target: Selection): void {
  if (selection !== target) throw new Error(t('desktopSystem.speech.modelChanged'));
}

/**
 * The first model used for dictation stays selected, so a download finishing later cannot switch models in the
 * middle of a recording.
 */
function keepChoice(target: Selection): void {
  try {
    // A saved model that is no longer installed is replaced, so its download cannot switch a running recording.
    if (settings().model !== target.model.id) saveSettings({ model: target.model.id });
  } catch (error) { logLine('main', `음성 모델 선택 기록 실패: ${error instanceof Error ? error.message : String(error)}`); }
}

function clean(text: string, state: SpeechStatus): string {
  return tidy(text, state.tidy, state.words);
}

// macOS caches compiled Metal shaders per app. Precompile only when the component, macOS version or launch type
// has changed since the previous compilation. A running speech worker already compiles shaders during preparation.
let shaderKeyValue: string | undefined;
let warming = false;

function shaderKey(): string {
  if (shaderKeyValue === undefined) {
    const native = natives[0];
    shaderKeyValue = native ? `${createHash('sha256').update(readFileSync(native.path)).digest('hex').slice(0, 16)} `
      + `macOS ${process.getSystemVersion()} ${app.isPackaged ? 'packaged' : 'dev'}` : '';
  }
  return shaderKeyValue;
}

/** Record completion after warmup or preparation. Recording failures leave dictation available. */
function rememberShaders(): void {
  if (process.platform !== 'darwin') return;
  try {
    const key = shaderKey();
    if (key && settings().shaders !== key) saveSettings({ shaders: key });
  } catch (error) { logLine('main', `음성 셰이더 기록 실패: ${error instanceof Error ? error.message : String(error)}`); }
}

function warmShaders(reason: string): void {
  if (selection?.model.engine !== 'whisper' || process.platform !== 'darwin' || unavailableKind || worker || warming) return;
  let key: string;
  let previous: unknown;
  try {
    key = shaderKey();
    previous = settings().shaders;
  } catch { return; }
  if (!key || previous === key) return;
  warming = true;
  logLine('main', `음성 셰이더 미리 준비 시작(${reason}): ${typeof previous === 'string' ? previous : '기록 없음'} → ${key}`);
  post(startWorker(selection), { kind: 'shaders' }, 180_000).then(value => {
    const ms = (value as { ms?: unknown } | undefined)?.ms;
    logLine('main', `음성 셰이더 미리 준비 끝(${typeof ms === 'number' ? (ms / 1000).toFixed(1) : '?'}초)`);
    rememberShaders();
  }, error => logLine('main', `음성 셰이더 미리 준비 실패: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => { warming = false; });
}

/** The main process reports unexpected speech worker exits as app errors. */
let reportError: (kind: string, message: string) => void = () => undefined;

function release(child: UtilityProcess): Promise<void> {
  // Do not deliver queued or partial results from a retired model.
  for (const [id, request] of pending) {
    if (request.child !== child) continue;
    clearTimeout(request.timer);
    pending.delete(id);
    request.reject(new Error(t('desktopSystem.speech.modelChanged')));
  }
  const owner = workers.get(child);
  if (!owner) return Promise.resolve();
  const timer = setTimeout(() => child.kill(), 3000);
  try { child.postMessage({ id: randomUUID(), request: { kind: 'dispose' } }); }
  catch { child.kill(); }
  return owner.exited.finally(() => clearTimeout(timer));
}

function stopWorker(): void {
  const current = worker;
  worker = null;
  if (current) void release(current);
}

function startWorker(target: Selection): UtilityProcess {
  assertCurrent(target);
  return worker ??= spawnWorker(target.model);
}

function spawnWorker(model: Model, test = false, without?: string): UtilityProcess {
  // Exclusions come from Whisper failures. Other engines use these builds only for voice activity detection on the CPU
  // and keep the whole list: on Windows without AVX2, the build left after excluding Vulkan crashes them.
  const usable = natives.filter(item => (model.engine !== 'whisper' || !skipped.has(item.path)) && item.path !== without);
  const child = utilityProcess.fork(join(__dirname, '../speech/index.cjs'), [], {
    // Disable NVIDIA cooperative matrix 2 shaders to reduce first compilation per executable from 19 seconds to 2.6 with unchanged dictation speed (0.08 seconds per chunk).
    env: {
      GGML_VK_DISABLE_COOPMAT2: '1', ...process.env, LAIR_SPEECH_ENGINE: model.engine,
      LAIR_SPEECH_MODEL: modelPath(model), LAIR_SPEECH_NATIVE: JSON.stringify(usable),
      ...(model.engine === 'whisper' && gpuOrder ? { GGML_VK_VISIBLE_DEVICES: gpuOrder.visible } : {}),
    },
    stdio: 'pipe', serviceName: 'Lair Speech',
  });
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const found: typeof seen = { devices: [], noGpu: false };
  workers.set(child, { model, exited, found });
  if (!test) seen = found;
  let rest = '';
  child.on('message', (message: { kind?: string; id?: string; value?: unknown; error?: string; text?: string }) => {
    if (!message.id) return;
    const request = pending.get(message.id);
    if (request?.child !== child) return;
    // Forward partial results containing the full transcript so far only before the final reply.
    if (message.kind === 'partial') { if (typeof message.text === 'string') request.onPartial?.(message.text); return; }
    if (message.kind !== 'response') return;
    clearTimeout(request.timer);
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error));
    else request.resolve(message.value);
  });
  // Copy worker console messages such as component loading and device information to the log file.
  logLine('main', '음성 처리 시작');
  const output = logStream('speech', worthLogging);
  const errors = logStream('speech', worthLogging);
  child.stdout?.on('data', data => { process.stdout.write(data); output.write(data); });
  child.stderr?.on('data', data => {
    process.stderr.write(data);
    errors.write(data);
    const lines = (rest + String(data)).split(/\r?\n/);
    rest = lines.pop()!.slice(-2000);
    for (const line of lines) {
      const match = DEVICE_LINE.exec(line);
      if (match) found.devices.push({ index: Number(match[1]), name: match[2]!, uma: match[3] === '1' });
      if (NO_GPU_LINE.test(line)) found.noGpu = true;
    }
  });
  // The worker exits after 10 idle minutes. Relaunch on the next request.
  child.on('exit', code => {
    workers.delete(child);
    output.end();
    errors.end();
    // Idle exits return 0 and app-initiated stops clear worker first. Report only other exits as errors.
    if (worker === child && code !== 0) reportError('음성 처리', `음성 처리 프로세스가 끝났어(${code}).`);
    else logLine('main', `음성 처리 종료(${code})`);
    if (testing?.child === child) testing = undefined;
    if (worker === child) {
      worker = null;
      if (code !== 0 && model.engine === 'whisper' && gpuOrder) { gpuOrder = null; fallbacks += 1; }
      else if (code !== 0 && model.engine === 'whisper' && usable.length > 1) { skipped.add(usable[0]!.path); fallbacks += 1; }
    }
    for (const [id, request] of pending) {
      if (request.child !== child) continue;
      clearTimeout(request.timer);
      pending.delete(id);
      request.reject(new Error(t('desktopSystem.speech.workerEnded', { code: String(code) })));
    }
  });
  return child;
}

function post(child: UtilityProcess, request: Record<string, unknown>, timeout: number, onPartial?: (text: string) => void): Promise<unknown> {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(t('desktopSystem.speech.tooSlow')));
      // Timed-out transcription keeps consuming CPU and blocks later requests. Cancel only transcription so the next request can reuse model loading.
      if (request.kind === 'transcribe' && worker === child) stopWorker();
    }, timeout);
    const complete = request.kind === 'prepare' ? (value: unknown) => {
      modelReady.add(child);
      resolve(value);
    } : resolve;
    pending.set(id, { child, resolve: complete, reject, timer, ...(onPartial ? { onPartial } : {}) });
    try { child.postMessage({ id, request }); }
    catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
  });
}

/**
 * Select based on the first component and device loaded. Try the next component if Vulkan finds no usable GPU.
 * If integrated graphics came first, reload with only the discrete GPU visible when available. Restore the original order if another device is selected.
 */
async function checkGpu(target: Selection): Promise<void> {
  const loaded = await post(startWorker(target), { kind: 'prepare' }, 60_000) as { native?: unknown } | undefined;
  assertCurrent(target);
  const native = natives.find(item => item.path === loaded?.native);
  if (native?.vulkan && seen.noGpu && natives.some(item => item !== native && !skipped.has(item.path))) {
    skipped.add(native.path);
    stopWorker();
    gpuChecked = true;
    await post(startWorker(target), { kind: 'prepare' }, 60_000);
    return;
  }
  const devices = seen.devices;
  const discrete = devices.filter(device => !device.uma);
  if (userOrder || !devices[0]?.uma || !discrete.length) { gpuChecked = true; return; }
  // Use list indices as Vulkan device IDs and verify names after reloading to detect enumeration mismatches.
  const order = { visible: discrete.map(device => device.index).join(','), name: discrete[0]!.name };
  gpuOrder = order;
  stopWorker();
  await post(startWorker(target), { kind: 'prepare' }, 60_000).catch(() => {});
  assertCurrent(target);
  gpuChecked = true;
  const moved = seen.devices[0];
  if (gpuOrder === order && moved?.name === order.name && !moved.uma) return;
  gpuOrder = null;
  stopWorker();
  await post(startWorker(target), { kind: 'prepare' }, 60_000);
}

/** Wait for GPU detection before sending chunks so worker reloads during detection cannot interrupt transcription. */
function callWorker(target: Selection, request: Record<string, unknown>, timeout: number, onPartial?: (text: string) => void): Promise<unknown> {
  assertCurrent(target);
  if (target.model.engine !== 'whisper' || gpuChecked) return post(startWorker(target), request, timeout, onPartial);
  checking ??= checkGpu(target).finally(() => { if (selection === target) checking = null; });
  return checking.then(() => post(startWorker(target), request, timeout, onPartial));
}

/** Allow audio requests only from our window. Prompt on macOS if microphone permission is undecided. */
export function microphoneAccess(): Promise<boolean> {
  // Development runs using Chromium fake devices never open a real microphone.
  if (app.commandLine.hasSwitch('use-fake-device-for-media-stream')) return Promise.resolve(true);
  // Linux has no per-app microphone permission, and Electron has no getMediaAccessStatus there.
  if (process.platform === 'linux') return Promise.resolve(true);
  const access = systemPreferences.getMediaAccessStatus('microphone');
  if (access === 'granted') return Promise.resolve(true);
  if (process.platform === 'darwin' && access === 'not-determined') return systemPreferences.askForMediaAccess('microphone');
  return Promise.resolve(process.platform !== 'darwin' && access !== 'denied' && access !== 'restricted');
}

/** Registered speech handler shared by settings and app.dictation-model-* AI actions. Null before registration. */
export let speechModelRequest: ((request: SpeechRequest) => Promise<unknown>) | null = null;

/**
 * Register speech handling. publish sends changes to local windows and, while the gateway is active, devices using host dictation.
 * handle provides the same logic without window validation for guest mode and remote dictation.
 * Skip lair:speech registration when listen is false so guest mode can select the target.
 */
export function registerSpeech(options: { handle: IpcRegister['handle']; publish(status: SpeechStatus, remote: SpeechStatus): void;
  reportError(kind: string, message: string): void; listen?: boolean }): { close(): void; handle(request: SpeechRequest | null): Promise<unknown> } {
  reportError = options.reportError;
  const hardware = detectHardware();
  const broadcast = () => { if (!closed) options.publish(status(), status(false)); };
  // Keep a recording on the selection it prepared, including later chunks sent after a switch.
  const prepared = new Map<string, Selection>();
  const deleting = new Map<Model, Promise<void>>();
  async function deleteModel(model: Model): Promise<void> {
    await cancelDownload(model);
    if (selection?.model === model) resetSelection();
    if (testing?.model === model) { void release(testing.child); testing = undefined; }
    // On Windows a mapped model cannot be removed until the worker exits.
    await Promise.all([...workers.values()].filter(owner => owner.model === model).map(owner => owner.exited));
    removeModel(model);
  }
  // Send one chunk at a time. Defer previews until after final results because phones reuse end-of-speech previews as final text.
  const finals: Array<() => void> = [];
  const previews: Array<() => void> = [];
  let transcribing = false;
  let closed = false;
  // The default model can depend on the graphics memory, which arrives after the first status.
  void hardware.then(() => broadcast());
  function nextChunk(): void {
    const next = finals.shift() ?? previews.shift();
    transcribing = !!next;
    next?.();
  }
  const startup = setTimeout(() => {
    void hardware.then(() => {
      if (!closed && status().state === 'ready') warmShaders(
        /* i18n-keep: Shader log reason in lair.log. */ '앱 시작');
    });
  }, 5_000);
  const handle = async (request: SpeechRequest | null): Promise<unknown> => {
    // The microphone button waits for this status, so it does not wait for the hardware sample.
    if (request?.kind !== 'status') await hardware;
    if (closed) throw new Error(t('desktopSystem.speech.badRequest'));
    const ours = !request?.source?.startsWith('device:');
    const state = status(ours);
    const target = selection!;
    const requested = () => request?.model === undefined ? target.model : modelById(request.model);
    switch (request?.kind) {
      case 'status': return state;
      case change.download: {
        if (unavailableKind) throw new Error(unavailableText());
        const model = requested();
        if (deleting.has(model)) throw new Error(t('desktopSystem.speech.modelChanged'));
        startDownload(model, broadcast);
        if (model === target.model) warmShaders(
          /* i18n-keep: Shader log reason in lair.log. */ '모델 받는 동안');
        return status(ours);
      }
      case change.cancel:
        await cancelDownload(requested());
        return status(ours);
      case change.delete: {
        const model = requested();
        if (!deleting.has(model)) {
          deleting.set(model, deleteModel(model).finally(() => { deleting.delete(model); broadcast(); }));
        }
        await deleting.get(model);
        return status(ours);
      }
      case change.model: {
        const model = modelById(request.model);
        // A missing choice would take over in the middle of a recording once its download finishes.
        if (!existsSync(modelPath(model))) throw new Error(t('desktopSystem.speech.needModel'));
        saveSettings({ model: model.id });
        if (ours) stopServer('stt');
        broadcast();
        return status(ours);
      }
      case change.tidy:
      case change.words:
      case speechAi.settings:
        saveCleanup(request.kind === change.words ? undefined : request.tidy, request.kind === change.tidy ? undefined : request.words);
        broadcast();
        return status(ours);
      case 'set-language':
        if (!validLanguage(request.language)) throw new Error(t('desktopSystem.speech.badLanguage'));
        saveSettings({ language: request.language });
        broadcast();
        return status(ours);
      case speechAi.test: {
        const model = modelById(request.model);
        if (!existsSync(modelPath(model))) throw new Error(t('desktopSystem.speech.needModel'));
        const pcm = await readSpeechWave(request.file);
        if (closed || deleting.has(model) || !existsSync(modelPath(model))) throw new Error(t('desktopSystem.speech.needModel'));
        if (testing) throw new Error(t('desktopSystem.speech.testBusy'));
        // A comparison must not evict the dictation model or change Whisper's GPU fallback order.
        let child = spawnWorker(model, true);
        testing = { model, child };
        try {
          const loaded = await post(child, { kind: 'prepare' }, 60_000) as { native?: string } | undefined;
          // A comparison skips the dictation GPU check. Without a GPU, Vulkan takes minutes on the CPU.
          if (workers.get(child)?.found.noGpu && natives.some(item => item.vulkan && item.path === loaded?.native)) {
            await release(child);
            if (testing || deleting.has(model)) throw new Error(t('desktopSystem.speech.testBusy'));
            child = spawnWorker(model, true, loaded!.native);
            testing = { model, child };
            await post(child, { kind: 'prepare' }, 60_000);
          }
          const { text, ms } = await post(child, { kind: 'transcribe', pcm, language: state.language }, 60_000) as SpeechResult;
          return { text, ms };
        } finally {
          if (testing?.child === child) { testing = undefined; await release(child); }
        }
      }
      case 'prepare':
        if (ours && serverInUse('stt')) {
          // The server needs no model, so a model chosen for an earlier recording no longer binds this one.
          if (request.source) prepared.delete(request.source);
          return undefined;
        }
        if (request.preheat === true && (checking || (worker && modelReady.has(worker)) || unavailableKind || state.state !== 'ready')) return undefined;
        if (request.source && !request.preheat) prepared.set(request.source, target);
        if (deleting.has(target.model) || state.state !== 'ready') throw new Error(t('desktopSystem.speech.needModel'));
        if (!request.preheat) keepChoice(target);
        for (;;) {
          const before = fallbacks;
          try { await callWorker(target, { kind: 'prepare' }, 60_000); break; }
          catch (error) { if (fallbacks === before) throw error; }
        }
        assertCurrent(target);
        if (target.model.engine === 'whisper') rememberShaders();
        // Prime discrete GPUs while the user speaks. Avoid delaying the first chunk on integrated GPUs.
        if (target.model.engine === 'transcribe' ? hasGpu() : seen.devices[0] && !seen.devices[0].uma) {
          void callWorker(target, { kind: 'warm', language: state.language }, 60_000).catch(() => {});
        }
        return undefined;
      case 'transcribe': {
        const pcm = request.pcm instanceof ArrayBuffer ? request.pcm
          : ArrayBuffer.isView(request.pcm) ? request.pcm.buffer.slice(request.pcm.byteOffset, request.pcm.byteOffset + request.pcm.byteLength) : null;
        if (!pcm || pcm.byteLength % 2 || pcm.byteLength > SPEECH_MAX_PCM_BYTES) throw new Error(t('desktopSystem.speech.badChunk'));
        if (typeof request.prompt !== 'string' || request.prompt.length > 2000) throw new Error(t('desktopSystem.speech.badHint'));
        if (ours && serverInUse('stt')) {
          // A preview would send the open phrase again and again, so only finished phrases leave for the server.
          if (request.preview === true) return { text: '', ms: 0 };
          const started = Date.now();
          const heard = await serverTranscribe(pcm as ArrayBuffer, state.language, request.prompt);
          const text = clean(heard, state);
          return { text, ...(text === heard ? {} : { raw: heard }), ms: Date.now() - started };
        }
        if (request.source && prepared.has(request.source)) assertCurrent(prepared.get(request.source)!);
        const queue = request.preview === true ? previews : finals;
        const onPartial = typeof request.onPartial === 'function' ? request.onPartial as (text: string) => void : undefined;
        const run = async () => {
          assertCurrent(target);
          if (closed || deleting.has(target.model) || state.state !== 'ready') throw new Error(t('desktopSystem.speech.needModel'));
          keepChoice(target);
          await callWorker(target, { kind: 'prepare' }, 60_000);
          const partial = onPartial ? (text: string) => {
            if (selection === target) onPartial(clean(text, state));
          } : undefined;
          const { voicedMs, ...result } = await callWorker(target, { kind: 'transcribe', pcm, prompt: request.prompt, language: state.language,
            ...(partial ? { partial: true } : {}) }, 60_000, partial) as SpeechResult & { voicedMs: number };
          assertCurrent(target);
          // A phrase nobody could have said in that time was made up from a sound, so there is nothing to keep.
          if (invented(result.text, voicedMs)) return { text: '', ms: result.ms };
          const text = clean(result.text, state);
          return text === result.text ? result : { text, raw: result.text, ms: result.ms };
        };
        return new Promise((resolve, reject) => {
          const start = () => {
            clearTimeout(timer);
            void run().then(resolve, reject).finally(nextChunk);
          };
          const timer = setTimeout(() => {
            queue.splice(queue.indexOf(start), 1);
            reject(new Error(t('desktopSystem.speech.tooSlow')));
          }, 60_000);
          queue.push(start);
          if (!transcribing) nextChunk();
        });
      }
      case 'copy':
        // If the session changed during recording, copy the transcript here because renderer clipboard access requires an immediate user gesture.
        if (typeof request.text !== 'string' || !request.text || request.text.length > 20_000) throw new Error(t('desktopSystem.speech.badCopy'));
        clipboard.writeText(request.text);
        return undefined;
      default: throw new Error(t('desktopSystem.speech.badRequest'));
    }
  };
  speechModelRequest = async request => {
    // The AI reads the GPU and the recommendation from this reply, so it waits for the hardware sample.
    await hardware;
    if (request.kind === speechAi.test) return handle(request);
    const result = await handle(request) as SpeechStatus;
    // A top-level error would mark the tool call itself as failed.
    const { error, ...rest } = result;
    const statusResult = { ...rest, ...(error ? { lastError: error } : {}) };
    if (request.kind !== 'status') return statusResult;
    const id = request.model === undefined ? undefined : modelById(request.model).id;
    return { ...statusResult, ...await hardwareStatus(), ...(id ? { requestedModel: result.models.find(item => item.id === id) } : {}) };
  };
  // Realtime voice always runs on this computer. Tasks it hands over go through the window, to whichever computer it views.
  const closeLive = options.listen !== false ? registerLiveVoice(options.handle) : undefined;
  const closeVoice = options.listen !== false ? registerVoice(options.handle, broadcast) : undefined;
  if (options.listen !== false) {
    options.handle('lair:speech', async (event, request: SpeechRequest | null) => {
      if (request?.kind === speechAi.test || request?.kind === speechAi.settings) throw new Error(t('desktopSystem.speech.badRequest'));
      const sender = event.sender;
      const source = `page:${sender.id}`;
      if (request?.kind === 'transcribe' && request.partial === true && typeof request.id === 'string' && request.id.length <= 100) {
        const { id } = request;
        return handle({ ...request, source, onPartial: (text: string) => { if (!sender.isDestroyed()) sender.send('lair:speech-partial', { id, text }); } });
      }
      return handle({ ...request, source });
    });
  }
  return {
    close() {
      closed = true;
      closeLive?.();
      closeVoice?.();
      speechModelRequest = null;
      clearTimeout(startup);
      closeDownloads();
      resetSelection();
      prepared.clear();
      if (testing) { void release(testing.child); testing = undefined; }
    },
    handle,
  };
}

export interface SpeechRequest {
  kind?: unknown; model?: unknown; language?: unknown; tidy?: unknown; words?: unknown; file?: unknown;
  pcm?: unknown; prompt?: unknown; text?: unknown; choice?: unknown; onPartial?: unknown; id?: unknown;
  partial?: unknown; preview?: unknown; preheat?: unknown; source?: string;
}
