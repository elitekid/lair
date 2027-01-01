// Realtime voice on the user's own API key: saved choice, sealed keys and the window channel.
// The key stays in the main process of the computer showing the window, also for windows viewing a connected computer.
// Web windows have no channel.
import { app, type WebContents } from 'electron';
import { processes } from '../backend/process-native';
import { lifeError, type LifeFault } from '../backend/process-native-life';
import { join } from 'node:path';
import { StoredFileUnreadableError } from '../backend/stored-file';
import { LIVE_PROVIDERS, type LiveEvent, type LiveProvider, type LiveRequest, type LiveSettings, type LiveStatus } from '../shared/live-voice-types';
import type { IpcRegister } from './ipc-register';
import { openLiveSession, type LiveSession } from './live-session';
import { ProviderKeyStore, providerKeyStatus } from './provider-keys';


const FILE = 'live-voice.json';

const isProvider = (id: unknown): id is LiveProvider => LIVE_PROVIDERS.some(item => item.id === id);

export function registerLiveVoice(handle: IpcRegister['handle']): () => void {
  const directory = app.getPath('userData');
  const keys = new ProviderKeyStore(directory, 'live-voice-keys.json', isProvider);
  const file = join(directory, FILE);
  let session: LiveSession | null = null;
  let sessionId = '';

  const providers = LIVE_PROVIDERS.map(item => item.id);
  function deviceFile(patch: string): string {
    const result = processes().liveVoiceFile(file, providers, patch, process.pid);
    if (result.unreadable) void new StoredFileUnreadableError(file);
    if (result.fault.call) throw lifeError(result.fault);
    return result.json;
  }

  function settings(): LiveSettings {
    return JSON.parse(deviceFile('')) as LiveSettings;
  }

  function save(patch: Partial<LiveSettings>): void {
    deviceFile(JSON.stringify(patch));
  }

  function status(): LiveStatus {
    const storage = providerKeyStatus();
    return { ...settings(), available: storage.available, reason: storage.reason,
      keys: LIVE_PROVIDERS.map(item => item.id).filter(id => id in keys.plain()) };
  }

  function close(): void {
    session?.close();
    session = null;
  }

  /** The window did not ask for this end, so it is told: it must not keep showing a paid connection. */
  function end(reason: string): void {
    session?.end(reason);
    session = null;
  }

  function start(sender: WebContents, request: Extract<LiveRequest, { kind: 'start' }>): void {
    // One connection at a time. Another window's voice chat is told that it lost it.
    end('moved');
    const { mode, provider } = settings();
    const key = keys.plain()[provider];
    // Only the saved choice with a saved key opens a paid connection.
    if (mode !== 'live' || !key) throw new Error('live-voice-off');
    const gone = () => close();
    sender.once('destroyed', gone);
    sender.once('did-navigate', gone);
    sender.once('render-process-gone', gone);
    session = openLiveSession({ provider, key, language: request.language, chat: request.chat,
      emit: event => { if (!sender.isDestroyed()) sender.send('lair:live-event', { ...event, id: request.id } as LiveEvent); },
      closed: () => { sender.removeListener('destroyed', gone); sender.removeListener('did-navigate', gone); sender.removeListener('render-process-gone', gone); },
    });
    sessionId = request.id;
  }

  handle('lair:live', (event, request: LiveRequest) => {
    switch (request?.kind) {
      case 'status': break;
      case 'set': {
        const before = settings().provider;
        save({ ...(request.mode === 'live' || request.mode === 'basic' ? { mode: request.mode } : {}),
          ...(isProvider(request.provider) ? { provider: request.provider } : {}) });
        // Choosing basic or another company ends the paid connection that is open.
        if (settings().mode === 'basic' || settings().provider !== before) end('off');
        break;
      }
      case 'set-key': keys.set(request.provider, request.key); break;
      case 'clear-key':
        keys.clear(request.provider);
        if (settings().provider === request.provider) end('off');
        break;
      case 'start': start(event.sender, request); break;
      case 'audio': if (sessionId === request.id) session?.audio(request.pcm); break;
      case 'result': if (sessionId === request.id) session?.result(request.callId, request.text); break;
      case 'note': if (sessionId === request.id) session?.[request.progress ? 'progress' : 'note'](request.text); break;
      case 'stop': if (sessionId === request.id) close(); break;
      default: throw new Error('live-voice-request');
    }
    // Traffic of a running session needs no reply, so audio several times a second decrypts no key.
    return request.kind === 'status' || request.kind === 'set' || request.kind === 'set-key'
      || request.kind === 'clear-key' || request.kind === 'start' ? status() : undefined;
  });
  return close;
}
