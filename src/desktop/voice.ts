// The window channel for this computer's voices: the reading voice, the downloadable one and the user's speech server.
import { t } from '../shared/i18n/desktop-system';
import { VOICE_SAY_MAX, type ReaderKind, type VoiceRequest, type VoiceState } from '../shared/voice-types';
import type { IpcRegister } from './ipc-register';
import { saveSettings, settings } from './speech-models';
import { bestReady, bestState, cancelBest, closeBest, downloadBest, removeBest, sayBest, stopBest, warmBest } from './voice-best';
import { checkServer, isTarget, serverInUse, serverSay, serverState, stopServer, storedKeys, useServer } from './voice-server';

/** A chosen voice that is no longer installed falls back to the computer voice. */
function reader(): ReaderKind {
  if (serverInUse('tts')) return 'server';
  return settings().reader === 'best' && bestReady() ? 'best' : 'os';
}

function state(): VoiceState {
  const stored = storedKeys();
  const best = bestState();
  return { stt: serverState('stt', stored), tts: serverState('tts', stored), reader: reader(), ...(best ? { best } : {}) };
}

/** Changes are published with the dictation status, which every window already follows. */
export function registerVoice(handle: IpcRegister['handle'], changed: () => void): () => void {
  handle('lair:voice', async (event, request: VoiceRequest) => {
    switch (request?.kind) {
      case 'status': return state();
      case 'check':
        if (!isTarget(request.target)) break;
        return checkServer(request.target, request.server);
      case 'use':
        if (!isTarget(request.target)) break;
        useServer(request.target, request.server);
        changed();
        return state();
      case 'read':
        if (request.reader !== 'os' && request.reader !== 'best') break;
        if (request.reader === 'best' && !bestReady()) throw new Error(t('desktopSystem.speech.needModel'));
        stopServer('tts');
        saveSettings({ reader: request.reader });
        changed();
        return state();
      case 'download':
        downloadBest(changed);
        return state();
      case 'cancel':
        await cancelBest();
        changed();
        return state();
      case 'delete':
        await removeBest();
        saveSettings({ reader: 'os' });
        changed();
        return state();
      case 'warm':
        if (reader() === 'best') warmBest();
        return undefined;
      case 'say': {
        const kind = reader();
        if (typeof request.text !== 'string' || !request.text.trim() || request.text.length > VOICE_SAY_MAX || kind === 'os') break;
        return kind === 'server' ? serverSay(request.text) : sayBest(request.text, event.sender.id);
      }
      case 'say-stop':
        stopBest(event.sender.id);
        return undefined;
    }
    throw new Error(t('desktopSystem.speech.badRequest'));
  });
  return () => { void cancelBest(); void closeBest(); };
}
