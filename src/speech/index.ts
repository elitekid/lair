// This worker loads local Whisper bindings and transcribes chunks in order.
// The main process starts it on first use. After ten idle minutes it unloads the model and exits.
import { rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface ParentPort {
  postMessage(message: unknown): void;
  on(event: 'message', callback: (event: { data: unknown }) => void): void;
}
interface WhisperContext {
  transcribeData(audio: ArrayBuffer, options: Record<string, unknown>): { stop(): Promise<void>; promise: Promise<{ result: string; isAborted: boolean }> };
  release(): Promise<void>;
}
interface VadContext {
  detectSpeechData(audio: ArrayBuffer, options: Record<string, unknown>): Promise<unknown[]>;
}
interface NativeModule {
  WhisperVadContext: { new(options: { filePath: string; useGpu?: boolean; nThreads?: number }): VadContext | Promise<VadContext> };
  WhisperContext: { new(options: { filePath: string; useGpu?: boolean; useFlashAttn?: boolean }): WhisperContext | Promise<WhisperContext> };
}

const parent = (process as typeof process & { parentPort?: ParentPort }).parentPort;
if (!parent) throw new Error('음성 처리는 Lair 앱에서만 시작할 수 있습니다.');
const port = parent;
const modelPath = process.env.LAIR_SPEECH_MODEL;
if (!modelPath) throw new Error('음성 인식 모델 경로가 지정되지 않았습니다.');
const natives = JSON.parse(process.env.LAIR_SPEECH_NATIVE || '[]') as { path: string; fastWindow: boolean }[];
const load = createRequire(__filename);
const IDLE_MS = 10 * 60_000;
// Use a 15-second window (audioCtx 750) only for chunks up to 14 seconds. Longer chunks use the default 30 seconds.
const FAST_WINDOW_SAMPLES = 14 * 16_000;

// The build copies Silero VAD here from vendor/whisper. Filtering out silence prevents hallucinated speech.
// Short blips such as notification sounds pass 100 ms at a low threshold, and Whisper invents sentences for them.
// Accept 250 ms of speech, or a shorter word only when the detector is surer. One CPU thread suffices. More added seconds of delay under load.
const VAD_MODEL = 'ggml-silero-v6.2.0.bin';
const VAD_PASSES = [{ threshold: 0.3, minSpeechDurationMs: 250 }, { threshold: 0.4, minSpeechDurationMs: 100 }];

let detector: Promise<VadContext> | undefined;
let loaded: Promise<{ context: WhisperContext; fastWindow: boolean; path: string }> | null = null;
let chain: Promise<unknown> = Promise.resolve();
let busy = 0;
let idle: NodeJS.Timeout | undefined;
let warmed = false;

/** On Windows, try Vulkan first and fall back to the next binding on failure. */
// Keep logs on stderr so desktop/speech.ts can read ggml_vulkan device lines for GPU selection.
function context(): Promise<{ context: WhisperContext; fastWindow: boolean; path: string }> {
  if (!loaded) {
    const attempt = (async () => {
      let failure: unknown = new Error('이 빌드에는 기기 안 음성 인식 부품이 없습니다.');
      for (const native of natives) {
        try {
          const module = load(native.path) as NativeModule;
          return { context: await new module.WhisperContext({ filePath: modelPath!, useGpu: true, useFlashAttn: true }), fastWindow: native.fastWindow, path: native.path };
        } catch (error) { failure = error; }
      }
      throw failure;
    })();
    loaded = attempt;
    attempt.catch(() => { if (loaded === attempt) loaded = null; });
  }
  return loaded;
}

function touch(): void {
  clearTimeout(idle);
  idle = setTimeout(() => {
    if (busy) { touch(); return; }
    void (async () => {
      try { await (await loaded)?.context.release(); } catch { /* Ignore errors during shutdown. */ }
      process.exit(0);
    })();
  }, IDLE_MS);
}

/** If detection is unavailable (missing model or binding), assume speech so dictation can continue. */
async function hasSpeech(pcm: ArrayBuffer): Promise<boolean> {
  const { path } = await context();
  try {
    detector ??= Promise.resolve(new (load(path) as NativeModule).WhisperVadContext({ filePath: join(__dirname, VAD_MODEL), useGpu: false, nThreads: 1 }));
    // Retry a failed load on the next chunk instead of letting all noise through until the worker exits.
    const vad = await detector.catch(error => { detector = undefined; throw error; });
    for (const options of VAD_PASSES) if ((await vad.detectSpeechData(pcm, options)).length) return true;
    return false;
  } catch (error) {
    console.error('speech detector unavailable:', error);
    return true;
  }
}

async function transcribe(pcm: ArrayBuffer, prompt: string, language: string, onPartial?: (text: string) => void): Promise<{ text: string; ms: number }> {
  const { context: whisper, fastWindow } = await context();
  const started = performance.now();
  let soFar = '';
  const job = whisper.transcribeData(pcm, { language, prompt, audioCtx: fastWindow && pcm.byteLength / 2 <= FAST_WINDOW_SAMPLES ? 750 : 0,
    // The engine reports only new segment text. Accumulate it for full partial transcripts during phone dictation.
    ...(onPartial ? { onNewSegments: (event: { result?: string }) => { if (typeof event?.result !== 'string') return; soFar += event.result; if (soFar.trim()) onPartial(soFar.trim()); } } : {}) });
  const result = await job.promise;
  return { text: result.isAborted ? '' : result.result.trim(), ms: Math.round(performance.now() - started) };
}

/**
 * On macOS, Metal initializes the device and compiles shaders before reading the model header.
 * A four-byte dummy model triggers compilation but fails before loading. The OS caches the shaders for faster startup.
 */
async function compileShaders(): Promise<{ ms: number }> {
  const module = load(natives[0]!.path) as NativeModule;
  const file = join(tmpdir(), `lair-shader-warmup-${process.pid}.bin`);
  const started = performance.now();
  writeFileSync(file, 'lair');
  try { await (await new module.WhisperContext({ filePath: file, useGpu: true, useFlashAttn: true })).release(); }
  catch { /* The dummy model should be rejected. */ }
  finally { rmSync(file, { force: true }); }
  return { ms: Math.round(performance.now() - started) };
}

async function handle(request: { kind?: unknown; pcm?: unknown; prompt?: unknown; language?: unknown; partial?: unknown }, onPartial: (text: string) => void): Promise<unknown> {
  const language = typeof request.language === 'string' ? request.language : 'ko';
  // The main process uses the loaded binding to select a GPU (desktop/speech.ts).
  if (request.kind === 'prepare') return { native: (await context()).path };
  if (request.kind === 'shaders') return compileShaders();
  // Vulkan compiles shaders on first transcription. The main process primes it with one second of silence while the user speaks.
  if (request.kind === 'warm') {
    if (!warmed) { warmed = true; await transcribe(new ArrayBuffer(16_000 * 2), '', language); }
    return {};
  }
  if (request.kind !== 'transcribe' || !(request.pcm instanceof ArrayBuffer)) throw new Error('지원하지 않는 음성 요청입니다.');
  if (!await hasSpeech(request.pcm)) return { text: '', ms: 0 };
  return transcribe(request.pcm, typeof request.prompt === 'string' ? request.prompt : '', language, request.partial === true ? onPartial : undefined);
}

port.on('message', event => {
  const envelope = event.data as { id?: unknown; request?: { kind?: unknown } } | null;
  if (!envelope || typeof envelope.id !== 'string' || !envelope.request) return;
  const id = envelope.id;
  const request = envelope.request;
  busy += 1;
  touch();
  // Run only one transcription at a time per model.
  chain = chain.then(() => handle(request, text => port.postMessage({ kind: 'partial', id, text }))).then(
    value => port.postMessage({ kind: 'response', id, value }),
    error => port.postMessage({ kind: 'response', id, error: error instanceof Error ? error.message : String(error) }),
  ).finally(() => { busy -= 1; touch(); });
});
touch();
