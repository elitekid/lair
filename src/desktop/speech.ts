// Main process support for speech dictation.
// Manage model downloads, verification, removal, language and microphone permissions. Delegate transcription to the speech worker.
import { app, clipboard, systemPreferences, utilityProcess, type UtilityProcess } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { SpeechLanguage, SpeechStatus } from '../shared/contracts';
import { logLine, logStream } from '../backend/app-log';
import { readStoredJson, StoredFileUnreadableError } from '../backend/stored-file';
import { t } from '../shared/i18n/desktop-system';
import { uiLocale } from '../shared/i18n/core';
import type { IpcRegister } from './ipc-register';
import { sha256File } from './update/download';

const MODEL = {
  file: 'ggml-large-v3-turbo-q5_0.bin',
  bytes: 574_041_195,
  sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
  // Pin the commit URL to keep the file immutable.
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin',
};
const LANGUAGES: SpeechLanguage[] = ['ko', 'auto', 'en'];
const STALL_MS = 30_000;
// The renderer splits PCM into 13.5-second chunks. Reject chunks longer than 30 seconds.
const MAX_PCM_BYTES = 16_000 * 2 * 30;

// scripts/build.mjs or scripts/package-windows-preview.py writes speech/native.json. Try loading components in listed order.
const natives = (() => {
  try {
    const listed = JSON.parse(readFileSync(join(__dirname, '../speech/native.json'), 'utf8')) as { file?: unknown; fastWindow?: unknown; vulkan?: unknown }[];
    return listed.filter(item => typeof item.file === 'string' && typeof item.fastWindow === 'boolean')
      .map(item => ({ path: join(__dirname, '../speech', item.file as string), fastWindow: item.fastWindow as boolean, vulkan: item.vulkan === true }))
      .filter(item => existsSync(item.path));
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
// Keep models and dictation settings in userData/models/ so --data-dir test runs cannot change default models. Records backup and restore leave this directory alone.
const directory = (): string => join(app.getPath('userData'), 'models');
const modelPath = (): string => join(directory(), MODEL.file);
const partPath = (): string => `${modelPath()}.part`;
const settingsPath = (): string => join(directory(), 'speech.json');

let download: { controller: AbortController; received: number; verifying: boolean } | null = null;
let lastError = '';
let worker: UtilityProcess | null = null;
// Distinguish fully prepared models from workers that only prepared shaders.
const modelReady = new WeakSet<UtilityProcess>();
const pending = new Map<string, { child: UtilityProcess; resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout; onPartial?: (text: string) => void }>();

/** Set when speech.json could not be read, so this run never replaces it. */
let keepSettings = false;

function settings(): { language?: unknown; shaders?: unknown } {
  try {
    const value = readStoredJson(settingsPath());
    if (value === undefined) return {};
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as { language?: unknown; shaders?: unknown };
    new StoredFileUnreadableError(settingsPath());
  } catch { /* Show defaults and keep the file. */ }
  keepSettings = true;
  return {};
}

/** Merge language and shader records so neither overwrites the other. */
function saveSettings(change: { language?: SpeechLanguage; shaders?: string }): void {
  const current = settings();
  if (keepSettings) throw new StoredFileUnreadableError(settingsPath());
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  writeFileSync(settingsPath(),JSON.stringify({ ...current, ...change }), { mode: 0o600 });
}

function language(): SpeechLanguage {
  const value = settings().language;
  return LANGUAGES.includes(value as SpeechLanguage) ? value as SpeechLanguage : 'ko';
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
  if (process.platform !== 'darwin' || unavailableKind || worker || warming) return;
  let key: string;
  let previous: unknown;
  try {
    key = shaderKey();
    previous = settings().shaders;
  } catch { return; }
  if (!key || previous === key) return;
  warming = true;
  logLine('main', `음성 셰이더 미리 준비 시작(${reason}): ${typeof previous === 'string' ? previous : '기록 없음'} → ${key}`);
  post(startWorker(), { kind: 'shaders' }, 180_000).then(value => {
    const ms = (value as { ms?: unknown } | undefined)?.ms;
    logLine('main', `음성 셰이더 미리 준비 끝(${typeof ms === 'number' ? (ms / 1000).toFixed(1) : '?'}초)`);
    rememberShaders();
  }, error => logLine('main', `음성 셰이더 미리 준비 실패: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => { warming = false; });
}

function status(): SpeechStatus {
  const ready = !download && existsSync(modelPath());
  const part = existsSync(partPath()) ? statSync(partPath()).size : 0;
  return {
    available: !unavailableKind, ...(unavailableKind ? { unavailable: unavailableText() } : {}),
    state: download ? (download.verifying ? 'verifying' : 'downloading') : ready ? 'ready' : 'missing',
    path: modelPath(), bytes: MODEL.bytes, received: download ? download.received : ready ? MODEL.bytes : part,
    ...(lastError ? { error: lastError } : {}), language: language(),
  };
}

/** Resume interrupted downloads and rename to the model filename only after verifying size and SHA-256. */
async function runDownload(broadcast: () => void): Promise<void> {
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  let offset = existsSync(partPath()) ? statSync(partPath()).size : 0;
  if (offset > MODEL.bytes) { rmSync(partPath(), { force: true }); offset = 0; }
  const controller = new AbortController();
  const current = { controller, received: offset, verifying: false };
  download = current;
  lastError = '';
  broadcast();
  let stall: NodeJS.Timeout | undefined;
  let stalled = false;
  const watch = () => {
    clearTimeout(stall);
    stall = setTimeout(() => { stalled = true; controller.abort(); }, STALL_MS);
  };
  let last = 0;
  try {
    if (offset < MODEL.bytes) {
      watch();
      const response = await fetch(MODEL.url, { signal: controller.signal, ...(offset ? { headers: { Range: `bytes=${offset}-` } } : {}) });
      // Restart from the beginning if the server rejects resumption.
      if (offset && response.status === 200) { offset = 0; current.received = 0; }
      else if (!response.ok) throw new Error(t('desktopSystem.speech.modelHttp', { status: response.status }));
      if (!response.body) throw new Error(t('desktopSystem.speech.modelEmpty'));
      await pipeline(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), async function* (source: AsyncIterable<Uint8Array>) {
        for await (const chunk of source) {
          watch();
          current.received += chunk.byteLength;
          if (Date.now() - last > 250) { last = Date.now(); broadcast(); }
          yield chunk;
        }
      }, createWriteStream(partPath(),{ flags: offset ? 'a' : 'w', mode: 0o600 }), { signal: controller.signal });
    }
    clearTimeout(stall);
    const size = statSync(partPath()).size;
    if (size !== MODEL.bytes) throw new Error(t('desktopSystem.speech.modelSize', { size: size.toLocaleString(uiLocale()), total: MODEL.bytes.toLocaleString(uiLocale()) }));
    current.verifying = true;
    broadcast();
    if (await sha256File(partPath()) !== MODEL.sha256) {
      rmSync(partPath(), { force: true });
      throw new Error(t('desktopSystem.speech.modelSha'));
    }
    renameSync(partPath(), modelPath());
  } catch (error) {
    if (stalled) lastError = t('desktopSystem.speech.stalled');
    else if (!controller.signal.aborted) lastError = error instanceof Error ? error.message : String(error);
  } finally {
    clearTimeout(stall);
    if (download === current) download = null;
    broadcast();
  }
}

/** The main process reports unexpected speech worker exits as app errors. */
let reportError: (kind: string, message: string) => void = () => undefined;

function stopWorker(): void {
  const current = worker;
  worker = null;
  current?.kill();
}

function startWorker(): UtilityProcess {
  if (worker) return worker;
  const usable = natives.filter(item => !skipped.has(item.path));
  const child = utilityProcess.fork(join(__dirname, '../speech/index.cjs'), [], {
    // Disable NVIDIA cooperative matrix 2 shaders to reduce first compilation per executable from 19 seconds to 2.6 with unchanged dictation speed (0.08 seconds per chunk).
    env: {
      GGML_VK_DISABLE_COOPMAT2: '1', ...process.env, LAIR_SPEECH_MODEL: modelPath(), LAIR_SPEECH_NATIVE: JSON.stringify(usable),
      ...(gpuOrder ? { GGML_VK_VISIBLE_DEVICES: gpuOrder.visible } : {}),
    },
    stdio: 'pipe', serviceName: 'Lair Speech',
  });
  const found: typeof seen = { devices: [], noGpu: false };
  seen = found;
  let rest = '';
  child.on('message', (message: { kind?: string; id?: string; value?: unknown; error?: string; text?: string }) => {
    if (!message.id) return;
    // Forward partial results containing the full transcript so far only before the final reply.
    if (message.kind === 'partial') { if (typeof message.text === 'string') pending.get(message.id)?.onPartial?.(message.text); return; }
    if (message.kind !== 'response') return;
    const request = pending.get(message.id);
    if (!request) return;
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
    output.end();
    errors.end();
    // Idle exits return 0 and app-initiated stops clear worker first. Report only other exits as errors.
    if (worker === child && code !== 0) reportError('음성 처리', `음성 처리 프로세스가 끝났어(${code}).`);
    else logLine('main', `음성 처리 종료(${code})`);
    if (worker === child) {
      worker = null;
      if (code !== 0 && gpuOrder) { gpuOrder = null; fallbacks += 1; }
      else if (code !== 0 && usable.length > 1) { skipped.add(usable[0]!.path); fallbacks += 1; }
    }
    for (const [id, request] of pending) {
      if (request.child !== child) continue;
      clearTimeout(request.timer);
      pending.delete(id);
      request.reject(new Error(t('desktopSystem.speech.workerEnded', { code: String(code) })));
    }
  });
  worker = child;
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
    child.postMessage({ id, request });
  });
}

/**
 * Select based on the first component and device loaded. Try the next component if Vulkan finds no usable GPU.
 * If integrated graphics came first, reload with only the discrete GPU visible when available. Restore the original order if another device is selected.
 */
async function checkGpu(): Promise<void> {
  const loaded = await post(startWorker(), { kind: 'prepare' }, 60_000) as { native?: unknown } | undefined;
  const native = natives.find(item => item.path === loaded?.native);
  if (native?.vulkan && seen.noGpu && natives.some(item => item !== native && !skipped.has(item.path))) {
    skipped.add(native.path);
    stopWorker();
    gpuChecked = true;
    await post(startWorker(), { kind: 'prepare' }, 60_000);
    return;
  }
  const devices = seen.devices;
  const discrete = devices.filter(device => !device.uma);
  if (userOrder || !devices[0]?.uma || !discrete.length) { gpuChecked = true; return; }
  // Use list indices as Vulkan device IDs and verify names after reloading to detect enumeration mismatches.
  const order = { visible: discrete.map(device => device.index).join(','), name: discrete[0]!.name };
  gpuOrder = order;
  stopWorker();
  await post(startWorker(), { kind: 'prepare' }, 60_000).catch(() => {});
  gpuChecked = true;
  const moved = seen.devices[0];
  if (gpuOrder === order && moved?.name === order.name && !moved.uma) return;
  gpuOrder = null;
  stopWorker();
  await post(startWorker(), { kind: 'prepare' }, 60_000);
}

/** Wait for GPU detection before sending chunks so worker reloads during detection cannot interrupt transcription. */
function callWorker(request: Record<string, unknown>, timeout: number, onPartial?: (text: string) => void): Promise<unknown> {
  if (gpuChecked) return post(startWorker(), request, timeout, onPartial);
  checking ??= checkGpu().finally(() => { checking = null; });
  return checking.then(() => post(startWorker(), request, timeout, onPartial));
}

/** Allow audio requests only from our window. Prompt on macOS if microphone permission is undecided. */
export function microphoneAccess(): Promise<boolean> {
  // Development runs using Chromium fake devices never open a real microphone.
  if (app.commandLine.hasSwitch('use-fake-device-for-media-stream')) return Promise.resolve(true);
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
export function registerSpeech(options: { handle: IpcRegister['handle']; publish(status: SpeechStatus): void;
  reportError(kind: string, message: string): void; listen?: boolean }): { close(): void; handle(request: SpeechRequest | null): Promise<unknown> } {
  reportError = options.reportError;
  const broadcast = () => options.publish(status());
  // Send one chunk at a time. Defer previews until after final results because phones reuse end-of-speech previews as final text.
  const finals: Array<() => void> = [];
  const previews: Array<() => void> = [];
  let transcribing = false;
  let closed = false;
  function nextChunk(): void {
    const next = finals.shift() ?? previews.shift();
    transcribing = !!next;
    next?.();
  }
  // After a component or macOS change, precompile shaders in the background once the window opens if the model is installed.
  const startup = setTimeout(() => { if (status().state === 'ready') warmShaders(
    /* i18n-keep: Shader log reason in lair.log. */ '앱 시작'); }, 5_000);
  const handle = async (request: SpeechRequest | null): Promise<unknown> => {
    switch (request?.kind) {
      case 'status': return status();
      case 'download':
        if (unavailableKind) throw new Error(unavailableText());
        if (!download && !existsSync(modelPath())) {
          void runDownload(broadcast);
          // Compile shaders during the initial download to hide startup latency.
          warmShaders(
            /* i18n-keep: Shader log reason in lair.log. */ '모델 받는 동안');
        }
        return status();
      case 'cancel-download':
        download?.controller.abort();
        return status();
      case 'delete':
        download?.controller.abort();
        // Unload the model before deleting it.
        stopWorker();
        rmSync(modelPath(), { force: true });
        rmSync(partPath(), { force: true });
        lastError = '';
        broadcast();
        return status();
      case 'set-language': {
        if (!LANGUAGES.includes(request.language as SpeechLanguage)) throw new Error(t('desktopSystem.speech.badLanguage'));
        saveSettings({ language: request.language as SpeechLanguage });
        broadcast();
        return status();
      }
      case 'prepare':
        // Avoid extending the idle timeout when already prepared.
        if (request.preheat === true && (checking || (worker && modelReady.has(worker)) || unavailableKind || download || !existsSync(modelPath()))) return undefined;
        if (status().state !== 'ready') throw new Error(t('desktopSystem.speech.needModel'));
        // If the worker died during loading, undo GPU prioritization or skip the failed component and load the next one.
        for (;;) {
          const before = fallbacks;
          try { await callWorker({ kind: 'prepare' }, 60_000); break; }
          catch (error) { if (fallbacks === before) throw error; }
        }
        rememberShaders();
        // Precompile shaders on discrete GPUs while the user speaks. Integrated GPUs take almost 5 seconds per run and would delay the first chunk.
        if (seen.devices[0] && !seen.devices[0].uma) void callWorker({ kind: 'warm', language: language() }, 60_000).catch(() => {});
        return undefined;
      case 'transcribe': {
        const pcm = request.pcm instanceof ArrayBuffer ? request.pcm
          : ArrayBuffer.isView(request.pcm) ? request.pcm.buffer.slice(request.pcm.byteOffset, request.pcm.byteOffset + request.pcm.byteLength) : null;
        if (!pcm || pcm.byteLength % 2 || pcm.byteLength > MAX_PCM_BYTES) throw new Error(t('desktopSystem.speech.badChunk'));
        if (typeof request.prompt !== 'string' || request.prompt.length > 2000) throw new Error(t('desktopSystem.speech.badHint'));
        const queue = request.preview === true ? previews : finals;
        const onPartial = typeof request.onPartial === 'function' ? request.onPartial as (text: string) => void : undefined;
        const run = async () => {
          if (closed || download || !existsSync(modelPath())) throw new Error(t('desktopSystem.speech.needModel'));
          // Exclude model loading from the recognition timeout.
          await callWorker({ kind: 'prepare' }, 60_000);
          return callWorker({ kind: 'transcribe', pcm, prompt: request.prompt, language: language(), ...(onPartial ? { partial: true } : {}) }, 60_000, onPartial);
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
  // Expose prior download errors as lastError for AI actions. An error field would mark the current tool call as failed.
  speechModelRequest = async request => {
    const result = await handle(request);
    if (!result || typeof result !== 'object' || !('error' in result)) return result;
    const { error, ...rest } = result as SpeechStatus;
    return { ...rest, lastError: error };
  };
  if (options.listen !== false) {
    options.handle('lair:speech', async (event, request: SpeechRequest | null) => {
      // Send partial results only to the requesting renderer, outside the lair:speech-status broadcast.
      if (request?.kind === 'transcribe' && request.partial === true && typeof request.id === 'string' && request.id.length <= 100) {
        const { id } = request;
        const sender = event.sender;
        return handle({ ...request, onPartial: (text: string) => { if (!sender.isDestroyed()) sender.send('lair:speech-partial', { id, text }); } });
      }
      return handle(request);
    });
  }
  return { close() { closed = true; clearTimeout(startup); download?.controller.abort(); stopWorker(); }, handle };
}

export interface SpeechRequest { kind?: unknown; language?: unknown; pcm?: unknown; prompt?: unknown; text?: unknown; choice?: unknown; onPartial?: unknown; id?: unknown; partial?: unknown; preview?: unknown; preheat?: unknown }
