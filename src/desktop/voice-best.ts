// The better reading voice: Qwen3-TTS 1.7B run by the speech.cpp worker. Both are downloaded when the user asks,
// pinned by release and SHA-256, and only computers that make speech faster than it plays are offered it.
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';
import { logLine, logStream } from '../backend/app-log';
import { t } from '../shared/i18n/desktop-system';
import type { BestOptions, ReadStyle, VoiceBest } from '../shared/voice-types';
import { cancelDownload, failFile, fileState, graphics, modelPath, removeModel, startDownload, type PinnedFile } from './speech-models';
import { hasAvx2 } from './speech-rules';
import { spokenEnglish, spokenKorean } from './voice-spoken';
import { wave } from './voice-wave';

const VERSION = '0.20.3';
const release = `https://github.com/nyosegawa/speech.cpp/releases/download/v${VERSION}/`;
const runtime = (name: string, bytes: number, sha256: string): PinnedFile => {
  const file = `speech-${VERSION}-${name}.zip`;
  return { id: 'voice-runtime', file, url: `${release}${file}`, bytes, sha256 };
};
const RUNTIMES: Record<string, PinnedFile> = {
  'darwin-arm64': runtime('macos-arm64-metal', 7_305_581, '5e572f8b8fa0c000ada1bebea43a8afb4155fc99d570368375d26d4fe4d8ed22'),
  'win32-x64': runtime('windows-x64-vulkan', 21_526_457, 'e4e7c6d9d8e4d136f0dd5227088a5bcbe2f360810c33c42697c047a409d72089'),
  'linux-x64': runtime('linux-x64-vulkan', 34_092_484, '92a9fc634d4c8f45828c72e543c120dea6a6f520e882c7c68c8a7a719da95ba1'),
};
const MODEL: PinnedFile = {
  id: 'voice-model', file: 'Qwen3-TTS-12Hz-1.7B-CustomVoice-Q8_0.gguf', bytes: 2_287_780_352,
  sha256: '1bc0ef69547c003507b6536639a6080c8856382f4d0963b15d4475528330592d',
  url: 'https://huggingface.co/sakasegawa/Qwen3-TTS-12Hz-1.7B-CustomVoice-GGUF/resolve/a72e6c6575d67652488cdffc1c863215a9899978/Qwen3-TTS-12Hz-1.7B-CustomVoice-Q8_0.gguf',
};
/** What the model is told about how to speak. `speech` names the language being read, when known. */
const INSTRUCTIONS: Record<ReadStyle, (speech: string) => string> = {
  friend: speech => `Speak warmly and with lively intonation, like chatting with a close friend, in natural conversational ${speech}.`,
  bright: speech => `Speak in a bright, cheerful and upbeat tone, as if smiling, in natural conversational ${speech}.`,
  calm: speech => `Speak calmly and gently, with a warm, relaxed and reassuring tone, in natural conversational ${speech}.`,
  clear: speech => `Speak clearly and crisply, pronouncing every word distinctly at a steady pace, with a friendly tone, in natural conversational ${speech}.`,
};
const LANGUAGE_NAMES = { ko: 'Korean', ja: 'Japanese', zh: 'Chinese', en: 'English', auto: 'speech' };
const SAMPLE_RATE = 24_000;
/** A 6 GB card reports a little under 6 GiB on some systems. */
const MIN_VRAM = 5.5 * 1024 ** 3;
const IDLE_MS = 10 * 60_000;
const LOAD_MS = 120_000;
const SAY_MS = 60_000;

const zip = () => RUNTIMES[`${process.platform}-${process.arch}`];
const folder = () => modelPath({ file: `speech-${VERSION}` });
const binary = () => join(folder(), process.platform === 'win32' ? 'speech.exe' : 'speech');

function fits(): boolean {
  if (!zip()) return false;
  if (process.platform === 'darwin') return Number(process.getSystemVersion().split('.')[0]) >= 15; // The build targets macOS 15.
  if (process.platform === 'linux' && !hasAvx2(readFileSync('/proc/cpuinfo', 'utf8'))) return false;
  return graphics().vramBytes >= MIN_VRAM;
}

let removing = false;
export const bestReady = (): boolean => !removing && fits() && existsSync(binary()) && existsSync(modelPath(MODEL));

/** Undefined hides the row: this computer cannot run the voice fast enough. */
export function bestState(): VoiceBest | undefined {
  if (!fits()) return;
  const model = fileState(MODEL);
  const program = existsSync(binary()) ? { state: 'ready' as const, received: zip()!.bytes, error: undefined } : fileState(zip()!);
  const parts = [program, model];
  // A downloaded archive that is not unpacked yet still needs the download button.
  const state = parts.some(item => item.state === 'downloading') ? 'downloading'
    : parts.some(item => item.state === 'verifying') ? 'verifying'
    : bestReady() ? 'ready' : 'missing';
  const error = model.error ?? program.error;
  return { state, bytes: MODEL.bytes + zip()!.bytes, received: model.received + program.received, ...(error ? { error } : {}) };
}

// ---- Download and unpack ----

const inflate = promisify(inflateRaw);
let installing: Promise<void> | undefined;

/** Unpack the flat release archive. Its bytes are pinned by SHA-256, so only plain files at the top level are taken. */
async function unpack(archive: string, target: string): Promise<void> {
  const bytes = readFileSync(archive);
  let end = bytes.length - 22;
  while (end >= 0 && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('zip');
  const temp = `${target}.tmp`;
  rmSync(temp, { recursive: true, force: true });
  await mkdir(temp, { recursive: true, mode: 0o700 });
  let at = bytes.readUInt32LE(end + 16);
  for (let index = bytes.readUInt16LE(end + 10); index > 0; index--) {
    const method = bytes.readUInt16LE(at + 10);
    const size = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const mode = bytes.readUInt32LE(at + 38) >>> 16;
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    // Links, folders and the development headers are not needed to run the program.
    if ((mode & 0o170000) === 0o120000 || /[/\\]|^\.|\.(?:h|lib)$/.test(name)) continue;
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const packed = bytes.subarray(start, start + size);
    const file = join(temp, name);
    await writeFile(file, method === 0 ? packed : await inflate(packed), { mode: 0o600 });
    await chmod(file, 0o700);
  }
  rmSync(target, { recursive: true, force: true });
  await rename(temp, target);
}

async function installProgram(changed: () => void): Promise<void> {
  if (existsSync(binary())) return;
  const item = zip()!;
  await startDownload(item, changed);
  if (!existsSync(modelPath(item))) return; // Canceled or failed. The download keeps its own error.
  try { await unpack(modelPath(item), folder()); }
  catch (error) { failFile(item, error instanceof Error ? error.message : String(error)); }
  rmSync(modelPath(item), { force: true });
  changed();
}

export function downloadBest(changed: () => void): void {
  if (!fits()) throw new Error(t('desktopSystem.speech.badRequest'));
  installing ??= installProgram(changed).finally(() => { installing = undefined; });
  void startDownload(MODEL, changed);
}

export async function cancelBest(): Promise<void> {
  await Promise.all([cancelDownload(MODEL), ...(zip() ? [cancelDownload(zip()!)] : []), installing]);
}

export async function removeBest(): Promise<void> {
  // No window may start the worker again while its files are going.
  removing = true;
  try {
    await cancelBest();
    await closeBest();
    removeModel(MODEL);
    if (zip()) removeModel(zip()!);
    rmSync(folder(), { recursive: true, force: true });
  } finally { removing = false; }
}

// ---- Worker ----

interface Pending { owner: number; chunks: Buffer[]; resolve(audio: ArrayBuffer): void; reject(error: Error): void; timer: NodeJS.Timeout }
interface Worker { child: ChildProcessWithoutNullStreams; ready: Promise<void>; pending: Map<string, Pending>; idle?: NodeJS.Timeout; exited: Promise<void> }
let worker: Worker | null = null;
let starting: Promise<Worker> | null = null;
let sequence = 0;
/** Every worker process still alive, starting and leaving ones included. */
const running = new Set<ChildProcessWithoutNullStreams>();
/** Quit cleanup ends them outright, because app.exit does not wait for a worker stuck on the graphics card. */
export const killBest = (): void => { for (const child of running) child.kill(); };
/** An idle worker that was told to leave and may still hold the model file. */
let retiring: Promise<void> = Promise.resolve();
/** How often each window has stopped, so a sentence that waited for the model to load is dropped too. */
const stops = new Map<number, number>();

/** auto takes the first graphics device, which can be the built-in one next to a much faster card. */
async function device(): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)(binary(), ['devices', '--json'], { timeout: 30_000, windowsHide: true });
    const list = (JSON.parse(stdout) as { devices: { name: string; kind: string; memory_total?: number }[] }).devices;
    const best = list.filter(item => item.kind === 'gpu').sort((a, b) => (b.memory_total ?? 0) - (a.memory_total ?? 0))[0];
    return best?.name ?? 'auto';
  } catch { return 'auto'; }
}

function failAll(target: Worker, message: string): void {
  for (const request of target.pending.values()) { clearTimeout(request.timer); request.reject(new Error(message)); }
  target.pending.clear();
}

async function startWorker(): Promise<Worker> {
  const name = await device();
  // A path relative to the program's folder keeps non-ASCII user folder names out of its arguments.
  const child = spawn(binary(), ['worker', join('..', MODEL.file), '--device', name], { cwd: folder(), windowsHide: true, stdio: 'pipe' });
  running.add(child);
  const errors = logStream('speech');
  let ready!: () => void;
  let failed!: (error: Error) => void;
  const made: Worker = { child, pending: new Map(), ready: new Promise<void>((resolve, reject) => { ready = resolve; failed = reject; }),
    exited: new Promise<void>(resolve => { child.once('close', () => resolve()); }) };
  made.ready.catch(() => {});
  const loading = setTimeout(() => child.kill(), LOAD_MS);
  child.stderr.on('data', data => errors.write(data));
  child.stdin.on('error', () => {}); // The exit reports it.
  createInterface({ input: child.stdout }).on('line', line => {
    let message: { type?: string; id?: string; pcm?: string; error?: { message?: string } };
    try { message = JSON.parse(line); } catch { return; }
    if (message.type === 'ready') { clearTimeout(loading); ready(); return; }
    if (message.type === 'fatal') { failed(new Error(t('desktopSystem.voiceBest.failed', { detail: message.error?.message ?? 'fatal' }))); return; }
    const request = message.id ? made.pending.get(message.id) : undefined;
    if (!request) return;
    if (message.type === 'chunk') { request.chunks.push(Buffer.from(message.pcm ?? '', 'base64')); return; }
    if (message.type !== 'end' && message.type !== 'error' && message.type !== 'cancelled') return;
    clearTimeout(request.timer);
    made.pending.delete(message.id!);
    if (message.type === 'end') request.resolve(wave(new Uint8Array(Buffer.concat(request.chunks)).buffer, SAMPLE_RATE).buffer);
    else request.reject(new Error(t('desktopSystem.voiceBest.failed', { detail: message.error?.message ?? message.type })));
  });
  const end = (detail: string) => {
    clearTimeout(loading);
    clearTimeout(made.idle);
    running.delete(child);
    errors.end();
    if (worker === made) worker = null;
    const message = t('desktopSystem.voiceBest.failed', { detail });
    failed(new Error(message));
    failAll(made, message);
  };
  child.on('error', error => end(error.message));
  child.on('close', code => {
    logLine('main', /* i18n-keep: Log line in lair.log. */ `읽어주기 음성 처리 종료(${code})`);
    end(String(code));
  });
  return made;
}

async function ensureWorker(): Promise<Worker> {
  if (!bestReady()) throw new Error(t('desktopSystem.speech.needModel'));
  if (!worker) {
    starting ??= startWorker().finally(() => { starting = null; });
    worker = await starting;
  }
  const current = worker;
  clearTimeout(current.idle);
  current.idle = setTimeout(() => {
    if (current.pending.size) return;
    if (worker === current) worker = null;
    retiring = current.exited;
    current.child.stdin.end();
  }, IDLE_MS);
  await current.ready;
  return current;
}

/** Load the model while the user is still talking. */
export function warmBest(): void {
  void ensureWorker().catch(() => {});
}

function languageOf(text: string): keyof typeof LANGUAGE_NAMES {
  if (/[가-힣]/.test(text)) return 'ko';
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'ja';
  const latin = text.match(/[A-Za-z]/g)?.length ?? 0;
  if ((text.match(/\p{Script=Han}/gu)?.length ?? 0) > latin) return 'zh';
  return latin ? 'en' : 'auto';
}

export async function sayBest(text: string, owner: number, { speaker, style }: BestOptions): Promise<ArrayBuffer> {
  const asked = stops.get(owner);
  const current = await ensureWorker();
  if (stops.get(owner) !== asked) throw new Error(t('desktopSystem.voiceBest.failed', { detail: 'cancelled' }));
  const id = String(++sequence);
  const language = languageOf(text);
  const instructions = INSTRUCTIONS[style](LANGUAGE_NAMES[language]);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { current.pending.delete(id); reject(new Error(t('desktopSystem.speech.tooSlow'))); current.child.kill(); }, SAY_MS);
    current.pending.set(id, { owner, chunks: [], resolve, reject, timer });
    const spoken = language === 'ko' ? spokenKorean(text) : language === 'en' ? spokenEnglish(text) : text;
    current.child.stdin.write(`${JSON.stringify({ type: 'synthesize', id, text: spoken, voice: speaker, language, instructions })}\n`);
  });
}

/** Drop sentences one window no longer wants, so the next reply does not wait behind them. */
export function stopBest(owner: number): void {
  stops.set(owner, (stops.get(owner) ?? 0) + 1);
  if (!worker) return;
  for (const [id, request] of worker.pending) {
    if (request.owner === owner) worker.child.stdin.write(`${JSON.stringify({ type: 'cancel', id })}\n`);
  }
}

export async function closeBest(): Promise<void> {
  const current = worker ?? await starting?.catch(() => null);
  if (!current) return retiring;
  worker = null;
  current.child.kill();
  // On Windows the model file stays locked until the process has gone.
  await current.exited;
}
