import { app } from 'electron';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { readStoredJson, StoredFileUnreadableError } from '../backend/stored-file';
import { readSummary } from '../backend/system-resources/sample';
import { SPEECH_MODELS } from '../shared/speech-models';
import { SPEECH_MAX_WORDS, SPEECH_WORD_LENGTH, type SpeechLanguage, type SpeechModelId, type SpeechModelInfo, type SpeechStatus, type SpeechWord } from '../shared/speech-types';
import { t } from '../shared/i18n/desktop-system';
import { uiLocale } from '../shared/i18n/core';
import { chooseModel, hasGpu as gpuRule } from './speech-rules';
import { sha256File } from './update/download';

export type Model = typeof SPEECH_MODELS[number];
/** A pinned file kept in the models directory. */
export interface PinnedFile { id: string; file: string; url: string; bytes: number; sha256: string }
// Windows ARM64 has no transcribe.cpp build.
const hasTranscribe = process.platform !== 'win32' || process.arch === 'x64';
const availableModels = SPEECH_MODELS.filter(item => hasTranscribe || item.engine === 'whisper');
const LANGUAGES: SpeechLanguage[] = ['ko', 'auto', 'en'];
const STALL_MS = 30_000;
const directory = () => join(app.getPath('userData'), 'models');
export const modelPath = (model: Pick<PinnedFile, 'file'>) => join(directory(), model.file);
const settingsPath = () => join(directory(), 'speech.json');

export function modelById(id: unknown): Model {
  const model = availableModels.find(item => item.id === id);
  if (!model) throw new Error(t('desktopSystem.speech.badRequest'));
  return model;
}

interface Settings { language?: SpeechLanguage; shaders?: string; model?: SpeechModelId; tidy?: boolean; words?: SpeechWord[]; server?: object; reader?: 'os' | 'best' }
type Stored = Partial<Record<keyof Settings, unknown>>;
let keepSettings = false;

export function settings(): Stored {
  try {
    const value = readStoredJson(settingsPath());
    if (value === undefined) return {};
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Stored;
    new StoredFileUnreadableError(settingsPath());
  } catch { /* Show defaults and keep the file. */ }
  keepSettings = true;
  return {};
}

export function saveSettings(change: Settings): void {
  const current = settings();
  if (keepSettings) throw new StoredFileUnreadableError(settingsPath());
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  writeFileSync(settingsPath(), JSON.stringify({ ...current, ...change }), { mode: 0o600 });
}

export function validLanguage(value: unknown): value is SpeechLanguage {
  return LANGUAGES.includes(value as SpeechLanguage);
}

function validWord(value: unknown): value is string {
  return typeof value === 'string' && value.length <= SPEECH_WORD_LENGTH * 2 && [...value].length <= SPEECH_WORD_LENGTH && !!value.trim();
}

function readWords(value: unknown): SpeechWord[] | undefined {
  if (!Array.isArray(value) || value.length > SPEECH_MAX_WORDS) return;
  const words: SpeechWord[] = [];
  for (const pair of value) {
    if (!validWord(pair?.heard) || !validWord(pair.written)) return;
    words.push({ heard: pair.heard.trim(), written: pair.written.trim() });
  }
  return words;
}

export function saveCleanup(tidy: unknown, words: unknown): void {
  const change: Settings = {};
  if (tidy !== undefined) {
    if (typeof tidy !== 'boolean') throw new Error(t('desktopSystem.speech.badRequest'));
    change.tidy = tidy;
  }
  if (words !== undefined) {
    change.words = readWords(words);
    if (!change.words) throw new Error(t('desktopSystem.speech.badWords'));
  }
  if (tidy === undefined && words === undefined) throw new Error(t('desktopSystem.speech.badRequest'));
  saveSettings(change);
}

const hardware = { memoryBytes: totalmem(), unifiedGpu: process.platform === 'darwin' && process.arch === 'arm64', vramBytes: 0 };
export const hasGpu = () => gpuRule(hardware.unifiedGpu, hardware.vramBytes);
export const graphics = () => ({ unified: hardware.unifiedGpu, vramBytes: hardware.vramBytes });
let sampling: Promise<void> | undefined;
export function detectHardware(): Promise<void> {
  return sampling ??= hardware.unifiedGpu ? Promise.resolve() : readSummary(app.getPath('userData'), true).then(summary => {
    for (const device of summary.gpus) {
      if (!device.unified) hardware.vramBytes = Math.max(hardware.vramBytes, device.memoryTotal ?? 0);
    }
  }).catch(() => {});
}

export async function hardwareStatus() {
  const disk = await statfs(existsSync(directory()) ? directory() : app.getPath('userData')).catch(() => null);
  return { memoryBytes: hardware.memoryBytes, gpu: hasGpu(), diskFree: disk ? disk.bavail * disk.bsize : null };
}

interface Download { controller: AbortController; received: number; verifying: boolean; done: Promise<void> }
const downloads = new Map<string, Download>();
const errors = new Map<string, string>();
const partSize = (model: PinnedFile) => statSync(`${modelPath(model)}.part`, { throwIfNoEntry: false })?.size ?? 0;

export function modelStatus(unavailable: string): SpeechStatus {
  const saved = settings();
  const installed = availableModels.filter(item => existsSync(modelPath(item))).map(item => item.id);
  const chosen = availableModels.find(item => item.id === saved.model)?.id ?? '';
  const model = hasTranscribe ? chooseModel({ chosen, installed, ...hardware }) : 'whisper-turbo';
  const recommended = hasTranscribe ? chooseModel({ chosen: '', installed: [], ...hardware }) : 'whisper-turbo';
  const models = availableModels.map((item): SpeechModelInfo => {
    const { id, name, bytes } = item;
    const download = downloads.get(id);
    const ready = installed.includes(id);
    const error = errors.get(id);
    return {
      id, name, bytes, selected: id === model, recommended: id === recommended,
      ...('experimental' in item ? { experimental: item.experimental } : {}),
      state: download ? (download.verifying ? 'verifying' : 'downloading') : ready ? 'ready' : 'missing',
      received: download?.received ?? (ready ? bytes : partSize(item)), ...(error ? { error } : {}),
    };
  });
  const { state, bytes, received, error } = models.find(item => item.selected)!;
  return {
    available: !unavailable, ...(unavailable ? { unavailable } : {}),
    model, models, path: modelPath(modelById(model)), state, bytes, received, ...(error ? { error } : {}),
    language: validLanguage(saved.language) ? saved.language : 'ko',
    tidy: saved.tidy !== false, words: readWords(saved.words) ?? [],
  };
}

/** Where one pinned file stands, for models listed outside the dictation status. */
export function fileState(item: PinnedFile): { state: SpeechStatus['state']; received: number; error?: string } {
  const download = downloads.get(item.id);
  const ready = existsSync(modelPath(item));
  const error = errors.get(item.id);
  return { state: download ? (download.verifying ? 'verifying' : 'downloading') : ready ? 'ready' : 'missing',
    received: download?.received ?? (ready ? item.bytes : partSize(item)), ...(error ? { error } : {}) };
}

export const failFile = (item: PinnedFile, message: string): void => { errors.set(item.id, message); };

export function startDownload(model: PinnedFile, broadcast: () => void): Promise<void> {
  const running = downloads.get(model.id);
  if (running || existsSync(modelPath(model))) return running?.done ?? Promise.resolve();
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  const current: Download = { controller: new AbortController(), received: partSize(model), verifying: false, done: Promise.resolve() };
  downloads.set(model.id, current);
  errors.delete(model.id);
  current.done = runDownload(model, current, broadcast);
  return current.done;
}

export async function cancelDownload(model: PinnedFile): Promise<void> {
  const current = downloads.get(model.id);
  current?.controller.abort();
  await current?.done;
}

export function closeDownloads(): void {
  for (const current of downloads.values()) current.controller.abort();
}

export function removeModel(model: PinnedFile): void {
  rmSync(modelPath(model), { force: true });
  rmSync(`${modelPath(model)}.part`, { force: true });
  errors.delete(model.id);
}

/** Resume interrupted downloads and rename to the model filename only after verifying size and SHA-256. */
async function runDownload(model: PinnedFile, current: Download, broadcast: () => void): Promise<void> {
  const { controller } = current;
  const part = `${modelPath(model)}.part`;
  let offset = current.received;
  let stall: NodeJS.Timeout | undefined;
  let stalled = false;
  const watch = () => {
    clearTimeout(stall);
    stall = setTimeout(() => { stalled = true; controller.abort(); }, STALL_MS);
  };
  let last = 0;
  try {
    if (offset > model.bytes) {
      rmSync(part, { force: true });
      offset = current.received = 0;
    }
    broadcast();
    if (offset < model.bytes) {
      watch();
      const response = await fetch(model.url, { signal: controller.signal, ...(offset ? { headers: { Range: `bytes=${offset}-` } } : {}) });
      // Restart from the beginning if the server rejects resumption.
      if (offset && response.status === 200) { offset = 0; current.received = 0; }
      else if (!response.ok) throw new Error(t('desktopSystem.speech.modelHttp', { status: response.status }));
      if (!response.body) throw new Error(t('desktopSystem.speech.modelEmpty'));
      await pipeline(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), async function* (source: AsyncIterable<Uint8Array>) {
        for await (const chunk of source) {
          watch();
          current.received += chunk.byteLength;
          if (current.received > model.bytes) throw new Error(t('desktopSystem.speech.modelSize', { size: current.received.toLocaleString(uiLocale()), total: model.bytes.toLocaleString(uiLocale()) }));
          if (Date.now() - last > 250) { last = Date.now(); broadcast(); }
          yield chunk;
        }
      }, createWriteStream(part, { flags: offset ? 'a' : 'w', mode: 0o600 }), { signal: controller.signal });
    }
    clearTimeout(stall);
    const size = statSync(part).size;
    if (size !== model.bytes) throw new Error(t('desktopSystem.speech.modelSize', { size: size.toLocaleString(uiLocale()), total: model.bytes.toLocaleString(uiLocale()) }));
    current.verifying = true;
    broadcast();
    const hash = await sha256File(part, controller.signal);
    controller.signal.throwIfAborted();
    if (hash !== model.sha256) {
      rmSync(part, { force: true });
      throw new Error(t('desktopSystem.speech.modelSha'));
    }
    renameSync(part, modelPath(model));
  } catch (error) {
    if (stalled) errors.set(model.id, t('desktopSystem.speech.stalled'));
    else if (!controller.signal.aborted) errors.set(model.id, error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(stall);
    downloads.delete(model.id);
    broadcast();
  }
}
