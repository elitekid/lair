// A speech server the user points Lair at, speaking the OpenAI audio API: saved address, sealed key and calls.
// The settings belong to the computer that shows the window, so localhost means where the microphone is.
import { app } from 'electron';
import { t } from '../shared/i18n/desktop-system';
import { SPEECH_SAMPLE_RATE, type SpeechLanguage } from '../shared/speech-types';
import { VOICE_SAY_MAX, type VoiceCheck, type VoiceRequest, type VoiceServerDraft, type VoiceServerState, type VoiceState, type VoiceTarget } from '../shared/voice-types';
import type { IpcRegister } from './ipc-register';
import { ProviderKeyStore } from './provider-keys';
import { saveSettings, settings } from './speech-models';

const MAX_FIELD = 200;
const MAX_URL = 2000;
const MAX_REPLY = 30 * 1024 * 1024;
const TIMEOUT = { stt: 60_000, tts: 60_000 };

interface Saved { url: string; model: string; voice: string; inUse: boolean }
interface Server { url: string; model: string; voice: string; key: string | undefined }

const isTarget = (id: unknown): id is VoiceTarget => id === 'stt' || id === 'tts';
let keyStore: ProviderKeyStore | undefined;
const keys = () => keyStore ??= new ProviderKeyStore(app.getPath('userData'), 'speech-server-keys.json', isTarget);

const text = (value: unknown, max = MAX_FIELD) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const origin = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };

function saved(target: VoiceTarget): Saved {
  const all = settings().server as Partial<Record<VoiceTarget, Partial<Saved>>> | undefined;
  const value = all?.[target];
  const url = text(value?.url, MAX_URL);
  return { url, model: text(value?.model), voice: text(value?.voice), inUse: value?.inUse === true && url !== '' };
}

function save(target: VoiceTarget, value: Saved): void {
  saveSettings({ server: { ...(settings().server as object | undefined), [target]: value } });
}

export const serverInUse = (target: VoiceTarget): boolean => saved(target).inUse;

export function stopServer(target: VoiceTarget): void {
  const current = saved(target);
  if (current.inUse) save(target, { ...current, inUse: false });
}

/** An address without a path gets /v1, where these servers keep their audio routes. */
function address(value: unknown): string {
  let url: URL;
  try { url = new URL(text(value, MAX_URL)); } catch { throw new Error(t('desktopSystem.voiceServer.badAddress')); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new Error(t('desktopSystem.voiceServer.badAddress'));
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '') || '/v1'}`;
}

/** A saved key is only ever sent to the server it was entered for. */
function savedKey(target: VoiceTarget, url: string): string | undefined {
  return origin(saved(target).url) === origin(url) ? keys().plain()[target] : undefined;
}

function drafted(target: VoiceTarget, draft: VoiceServerDraft): Server {
  const url = address(draft?.url);
  return { url, model: text(draft.model), voice: text(draft.voice), key: text(draft.key, 4096) || savedKey(target, url) };
}

function current(target: VoiceTarget): Server {
  const { url, model, voice } = saved(target);
  return { url, model, voice, key: savedKey(target, url) };
}

async function read(response: Response, limit: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) throw new Error(t('desktopSystem.voiceServer.badReply'));
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function post(server: Server, path: string, body: FormData | string, timeout: number): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetch(`${server.url}${path}`, {
      method: 'POST', body, signal: AbortSignal.timeout(timeout),
      // A redirect would carry the recording, the text or the key to an address the user did not enter.
      redirect: 'error',
      headers: { ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}), ...(server.key ? { Authorization: `Bearer ${server.key}` } : {}) },
    });
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    throw new Error(t('desktopSystem.voiceServer.unreachable', { detail: cause?.code ?? cause?.message ?? (error as Error).message }));
  }
  if (!response.ok) {
    const raw = (await read(response, 64 * 1024).catch(() => Buffer.alloc(0))).toString('utf8');
    let detail = raw;
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string; detail?: unknown; message?: unknown };
      const found = typeof parsed.error === 'object' ? parsed.error?.message : parsed.error ?? parsed.detail ?? parsed.message;
      if (typeof found === 'string') detail = found;
    } catch { /* Not JSON. Show it as is. */ }
    throw new Error(t('desktopSystem.voiceServer.http', { status: response.status, detail: detail.replace(/\s+/g, ' ').trim().slice(0, 200) }));
  }
  return read(response, MAX_REPLY);
}

function wave(pcm: ArrayBuffer): Uint8Array<ArrayBuffer> {
  const out = Buffer.alloc(44 + pcm.byteLength);
  out.write('RIFF', 0); out.writeUInt32LE(36 + pcm.byteLength, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(SPEECH_SAMPLE_RATE, 24); out.writeUInt32LE(SPEECH_SAMPLE_RATE * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(pcm.byteLength, 40);
  Buffer.from(pcm).copy(out, 44);
  return out;
}

async function transcribeWith(server: Server, pcm: ArrayBuffer, language: SpeechLanguage, prompt: string): Promise<string> {
  const form = new FormData();
  form.set('file', new Blob([wave(pcm)], { type: 'audio/wav' }), 'speech.wav');
  if (server.model) form.set('model', server.model);
  if (language !== 'auto') form.set('language', language);
  if (prompt) form.set('prompt', prompt);
  form.set('response_format', 'json');
  const raw = await post(server, '/audio/transcriptions', form, TIMEOUT.stt);
  let value: unknown;
  try { value = (JSON.parse(raw.toString('utf8')) as { text?: unknown }).text; } catch { /* Checked below. */ }
  if (typeof value !== 'string') throw new Error(t('desktopSystem.voiceServer.badReply'));
  return value.trim();
}

// Wave, MP3, Ogg and FLAC, the formats the window can play.
const isAudio = (bytes: Buffer) => bytes.length > 4 && (['RIFF', 'OggS', 'fLaC'].includes(bytes.toString('latin1', 0, 4))
  || bytes.toString('latin1', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0));

async function speakWith(server: Server, input: string): Promise<ArrayBuffer> {
  const audio = await post(server, '/audio/speech', JSON.stringify({ ...(server.model ? { model: server.model } : {}), input,
    ...(server.voice ? { voice: server.voice } : {}), response_format: 'wav' }), TIMEOUT.tts);
  if (!isAudio(audio)) throw new Error(t('desktopSystem.voiceServer.badReply'));
  return new Uint8Array(audio).buffer;
}

export const serverTranscribe = (pcm: ArrayBuffer, language: SpeechLanguage, prompt: string): Promise<string> =>
  transcribeWith(current('stt'), pcm, language, prompt);

/** Send the smallest real request, so a wrong address, key, model or voice name shows now and not mid-conversation. */
async function check(target: VoiceTarget, draft: VoiceServerDraft): Promise<VoiceCheck> {
  try {
    const server = drafted(target, draft);
    if (target === 'stt') await transcribeWith(server, new ArrayBuffer(SPEECH_SAMPLE_RATE), 'auto', '');
    else await speakWith(server, 'Hello.');
    return { ok: true };
  } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}

function use(target: VoiceTarget, draft: VoiceServerDraft): void {
  const { url, model, voice } = drafted(target, draft);
  const key = text(draft.key, 4096);
  if (key) keys().set(target, key);
  else if (origin(saved(target).url) !== origin(url)) keys().clear(target);
  save(target, { url, model, voice, inUse: true });
}

function state(): VoiceState {
  const stored = keys().plain();
  const of = (target: VoiceTarget): VoiceServerState => {
    const value = saved(target);
    return { ...value, hasKey: target in stored };
  };
  const tts = of('tts');
  return { stt: of('stt'), tts, reader: tts.inUse ? 'server' : 'os' };
}

/** Changes are published with the dictation status, which every window already follows. */
export function registerVoice(handle: IpcRegister['handle'], changed: () => void): void {
  handle('lair:voice', async (_event, request: VoiceRequest) => {
    switch (request?.kind) {
      case 'status': return state();
      case 'check':
        if (!isTarget(request.target)) break;
        return check(request.target, request.server);
      case 'use':
        if (!isTarget(request.target)) break;
        use(request.target, request.server);
        changed();
        return state();
      case 'read-os':
        stopServer('tts');
        changed();
        return state();
      case 'say':
        if (typeof request.text !== 'string' || !request.text.trim() || request.text.length > VOICE_SAY_MAX || !serverInUse('tts')) break;
        return speakWith(current('tts'), request.text);
    }
    throw new Error(t('desktopSystem.speech.badRequest'));
  });
}
