// AI screen commands for speaking and listening on the computer that shows the window: reading controls, the reading voice,
// the user's speech server, realtime voice, voice chat and dictation. See src/shared/screen-ai-commands.ts.
// API keys are typed by the user; no command takes or returns one.
import { LIVE_PROVIDERS, type LiveProvider } from '../shared/live-voice-types.js';
import { SCREEN_PREVIEW_ARG, type ScreenCommandArgs } from '../shared/app-action-wire.js';
import { t } from '../shared/i18n/app-actions.js';
import type { VoiceBridge, VoiceServerDraft, VoiceState, VoiceTarget } from '../shared/voice-types.js';
import { startMicrophoneTest, stopMicrophoneTest } from './dictation-microphone.js';
import { cancelDictation, dictationOriginal, dictationPhase, finishDictation, startPromptDictation } from './dictation.js';
import { pauseReading, readingState, readSample, resumeReading, stopReading } from './read-aloud.js';
import { done, fail, invalid, isFailure, isPreview, previewDone, reasonArgs, shown, st, str, type Failure, type Handler } from './screen-ai-result.js';
import { megabytes } from './speech-settings.js';
import { revealSetting, settingsOpen } from './settings-view.js';
import { startVoiceChat, voiceChatActive, voiceChatControl, voiceChatState, type VoiceChatAction } from './voice-chat.js';
import { liveChosen, liveStatus, refreshLive, saveLive } from './voice-live-settings.js';
import { isWebClient } from './web-notify.js';

/** A permission prompt or a model load can outlast the command, which then reports that it started. */
const MIC_WAIT_MS = 4000;

const unavailable = (): Failure => fail('failed', st('appActions.screen.unavailableHere'));
const failed = (reason: unknown): Failure => {
  const why = reasonArgs(reason, 200);
  return fail('failed', why.reasonEn !== undefined ? st('appActions.screen.failed', why) : why.reason ?? '');
};
const soon = <T>(work: Promise<T>): Promise<T | 'late'> =>
  new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => resolve('late'), MIC_WAIT_MS);
    work.finally(() => window.clearTimeout(timer)).then(resolve, reject);
  });

/** What each card said, to refuse when something else would now happen: heard words, provider, price or address. */
const previewed = new Map<string, string>();

/**
 * A command that asks with a card runs twice. The first call only validates and words what the card says;
 * it must not change, send or open anything.
 */
const confirmed = (name: string, summary: (args: ScreenCommandArgs) => Promise<string | Failure>, run: Handler): Handler => async (args, pane, context) => {
  const given = Object.entries(args).filter(([key]) => key !== SCREEN_PREVIEW_ARG);
  const card = `${context?.sessionId ?? ''}:${name}:${JSON.stringify(given)}`;
  const said = previewed.get(card);
  if (!isPreview(args) && said === undefined) return run(args, pane, context);
  previewed.delete(card);
  try {
    const words = await summary(args);
    if (typeof words !== 'string') return words;
    if (isPreview(args)) {
      previewed.set(card, words);
      return previewDone(words);
    }
    if (words !== said) return fail('failed', st('appActions.screen.voiceChanged'));
  } catch (reason) { return failed(reason); }
  return run(args, pane, context);
};

/** Web windows have no voice of this computer. */
const withVoice = (run: (voice: VoiceBridge, args: ScreenCommandArgs) => ReturnType<Handler>): Handler => async args => {
  const voice = window.lair.voice;
  if (!voice) return unavailable();
  try { return await run(voice, args); } catch (reason) { return failed(reason); }
};

/** This computer's voices and what is speaking or listening now. Saved keys show only as present or absent. */
const voiceState: Handler = async () => {
  const voices = await window.lair.voice?.status().catch(() => null);
  const live = isWebClient() ? null : await window.lair.live({ kind: 'status' }).catch(() => null);
  const server = (value: VoiceState['stt']) => ({ ...value, url: shown(value.url, 200), model: shown(value.model, 80), voice: shown(value.voice, 80) });
  const chat = voiceChatState();
  return done({
    ...(voices ? { reader: voices.reader, ...(voices.best ? { best: voices.best } : {}), dictationServer: server(voices.stt), readingServer: server(voices.tts) } : {}),
    ...(live ? { liveVoice: { available: live.available, mode: live.mode, provider: live.provider, savedKeys: live.keys } } : {}),
    reading: readingState()?.phase ?? null,
    dictation: dictationPhase(),
    voiceChat: { ...chat, held: chat.held === null ? null : shown(chat.held, 200) },
  });
};

const readAloudControl: Handler = async args => {
  const action = str(args, 'action');
  if (action === 'sample') {
    const got = readSample();
    if (got === 'recording') return fail('failed', st('appActions.screen.readAloudRecording'));
    if (got === 'unavailable') return fail('failed', st('appActions.screen.readAloudUnavailable'));
    return done({ action });
  }
  if (action !== 'pause' && action !== 'resume' && action !== 'stop') return invalid('action');
  // The sample has no reading state; stop ends it too.
  if (action !== 'stop' && !readingState()) return fail('failed', st('appActions.screen.readAloudIdle'));
  if (action === 'pause') pauseReading();
  else if (action === 'resume') resumeReading();
  else stopReading('user');
  return done({ action });
};

const readVoiceUse = withVoice(async (voice, args) => {
  const reader = str(args, 'reader');
  if (reader !== 'os' && reader !== 'best') return invalid('reader', ['os', 'best']);
  return done({ reader: (await voice.read(reader)).reader });
});

type ModelAction = 'download' | 'cancel' | 'delete';

async function bestVoice() {
  const voice = window.lair.voice;
  if (!voice) return unavailable();
  const best = (await voice.status()).best;
  return best ? { voice, best } : fail('failed', st('appActions.screen.bestVoiceNone'));
}

const readVoiceModel = (action: ModelAction): Handler => confirmed(action, async () => {
  const got = await bestVoice();
  if (isFailure(got)) return got;
  const size = megabytes(got.best.bytes);
  return action === 'download' ? t('appActions.screen.voiceDownloadSummary', { size })
    : action === 'cancel' ? t('appActions.screen.voiceCancelSummary') : t('appActions.screen.voiceDeleteSummary', { size });
}, async () => {
  try {
    const got = await bestVoice();
    if (isFailure(got)) return got;
    const { voice, best } = got;
    if (action === 'delete' && best.state === 'missing' && !best.received) return done({ deleted: false });
    if (action === 'download' && best.state === 'ready') return done({ state: best.state });
    const next = (await voice.best(action)).best!;
    return done({ state: next.state, bytes: next.bytes, received: next.received });
  } catch (reason) { return failed(reason); }
});

const origin = (url: string): string => { try { return new URL(url).origin; } catch { return ''; } };

/** The address and names to test or save, with the saved ones of the same server for names left out. */
async function serverPlan(args: ScreenCommandArgs) {
  const voice = window.lair.voice;
  if (!voice) return unavailable();
  const target = str(args, 'target') as VoiceTarget | undefined;
  if (target !== 'stt' && target !== 'tts') return invalid('target', ['stt', 'tts']);
  const url = str(args, 'url')?.trim();
  if (!url || !origin(url)) return invalid('url');
  const saved = (await voice.status())[target];
  const same = origin(url) === origin(saved.url);
  const draft: VoiceServerDraft = { url, model: str(args, 'model') ?? (same ? saved.model : ''),
    ...(target === 'tts' ? { voice: str(args, 'voice') ?? (same ? saved.voice : '') } : {}) };
  return { voice, target, url, draft, sendsKey: same && saved.hasKey, dropsKey: !same && saved.hasKey };
}

/** Test the address as the settings button does, and save it only when the test passes. */
const speechServer = (use: boolean): Handler => confirmed(use ? 'server-use' : 'server-check', async args => {
  const plan = await serverPlan(args);
  if (isFailure(plan)) return plan;
  const url = shown(plan.url, 200);
  const words = !use ? t('appActions.screen.serverCheckSummary', { url })
    : t(plan.target === 'stt' ? 'appActions.screen.serverDictationSummary' : 'appActions.screen.serverReadingSummary', { url });
  return `${words}${plan.sendsKey ? ` ${t('appActions.screen.serverKeySent')}` : ''}${use && plan.dropsKey ? ` ${t('appActions.screen.serverKeyDropped')}` : ''}`;
}, async args => {
  try {
    const plan = await serverPlan(args);
    if (isFailure(plan)) return plan;
    const { voice, target, draft } = plan;
    const checked = await voice.check(target, draft);
    if (!checked.ok) return fail('failed', st('appActions.screen.failed', { reason: shown(checked.error, 200) }));
    if (!use) return done({ connected: true });
    const next = (await voice.use(target, draft))[target];
    return done({ target, ...next, ...(plan.dropsKey && !next.hasKey ? { savedKeyRemoved: true } : {}) });
  } catch (reason) { return failed(reason); }
});

/** Selecting this computer's dictation model again is how Settings stops using the dictation server. */
const dictationServerStop = withVoice(async voice => {
  if (!(await voice.status()).stt.inUse) return done({ stopped: false });
  await window.lair.speechSetModel((await window.lair.speechStatus()).model);
  return done({ stopped: true });
});

/** Realtime voice is this device's choice; web windows have none. */
async function liveNow() {
  if (isWebClient()) return null;
  await refreshLive();
  const status = liveStatus();
  return status?.available ? status : null;
}

const providerName = (id: LiveProvider) => LIVE_PROVIDERS.find(item => item.id === id)!.name;

/** The provider asked for, or the chosen one, once its key is saved. */
async function liveTarget(args: ScreenCommandArgs, needKey: boolean) {
  const status = await liveNow();
  if (!status) return unavailable();
  const provider = (str(args, 'provider') ?? status.provider) as LiveProvider;
  const has = status.keys.includes(provider);
  if (needKey && !has) return fail('failed', st('appActions.screen.liveNoKey', { provider: providerName(provider) }));
  return { provider, has };
}

/** on false only picks the company, which needs no key yet. */
const liveVoiceUse = confirmed('live-use', async args => {
  const on = args.on !== false;
  const got = await liveTarget(args, on);
  if (isFailure(got)) return got;
  const provider = providerName(got.provider);
  if (on) return t('appActions.screen.liveUseSummary', { provider });
  return liveStatus()!.mode === 'live' && got.has ? t('appActions.screen.liveSwitchSummary', { provider }) : t('appActions.screen.liveProviderSummary', { provider });
}, async args => {
  const on = args.on !== false;
  const got = await liveTarget(args, on);
  if (isFailure(got)) return got;
  if (!await saveLive({ kind: 'set', ...(on ? { mode: 'live' as const } : {}), provider: got.provider })) return fail('failed', st('appActions.screen.notSaved'));
  return done({ mode: liveStatus()!.mode, provider: got.provider });
});

const liveVoiceKeyDelete = confirmed('live-key', async args => {
  const got = await liveTarget(args, true);
  return isFailure(got) ? got : t('appActions.screen.liveKeyDeleteSummary', { provider: providerName(got.provider) });
}, async args => {
  const got = await liveTarget(args, false);
  if (isFailure(got)) return got;
  if (!got.has) return done({ provider: got.provider, deleted: false });
  if (!await saveLive({ kind: 'clear-key', provider: got.provider })) return fail('failed', st('appActions.screen.notSaved'));
  return done({ provider: got.provider, deleted: true });
});

const voiceChatStart = confirmed('chat-start', async () => {
  if (settingsOpen()) return fail('failed', st('appActions.screen.voiceSettingsOpen'));
  await liveNow();
  return liveChosen() ? t('appActions.screen.voiceChatPaidSummary', { provider: providerName(liveStatus()!.provider) })
    : t('appActions.screen.voiceChatSummary');
}, async () => {
  // Voice chat does not listen behind the settings screen.
  if (settingsOpen()) return fail('failed', st('appActions.screen.voiceSettingsOpen'));
  const started = startVoiceChat();
  if ('elsewhere' in started) return fail('failed', st('appActions.screen.voiceChatElsewhere'));
  if ('reason' in started) return started.reason ? fail('failed', shown(started.reason, 200)) : unavailable();
  const mic = await soon(started.mic);
  // A realtime connection opens its own microphone after this returns.
  if (mic === 'late' || (mic && voiceChatActive() && liveChosen())) return { ok: true, status: 'started' };
  // A microphone that failed to open has ended voice chat again.
  return mic && voiceChatActive() ? done({ on: true }) : fail('failed', st('appActions.screen.voiceChatNotStarted'));
});

const voiceChatSend = confirmed('chat-send', async () => {
  const { held } = voiceChatState();
  // The whole text, so words added behind it while the card waits count as a change.
  return held === null ? fail('failed', st('appActions.screen.voiceChatIdle')) : t('appActions.screen.voiceSendSummary', { text: held });
}, async () => voiceChatControl('send') ? done({ sent: true }) : fail('failed', st('appActions.screen.voiceChatIdle')));

const voiceChatButton: Handler = async args => {
  const action = str(args, 'action') as VoiceChatAction | undefined;
  if (!action) return invalid('action');
  return voiceChatControl(action) ? done({ action, on: voiceChatActive() }) : fail('failed', st('appActions.screen.voiceChatIdle'));
};

const dictationRecord = confirmed('record', async args => {
  const action = str(args, 'action');
  if (action !== 'start' && action !== 'stop' && action !== 'cancel') return invalid('action');
  if (voiceChatActive()) return fail('failed', st('appActions.screen.dictationInVoiceChat'));
  if (action !== 'start' && dictationPhase() === null) return fail('failed', st('appActions.screen.dictationIdle'));
  return t(action === 'start' ? 'appActions.screen.dictationStartSummary' : action === 'stop' ? 'appActions.screen.dictationStopSummary' : 'appActions.screen.dictationCancelSummary');
}, async args => {
  const action = str(args, 'action');
  if (action !== 'start' && action !== 'stop' && action !== 'cancel') return invalid('action');
  // The voice chat microphone has its own commands.
  if (voiceChatActive()) return fail('failed', st('appActions.screen.dictationInVoiceChat'));
  if (action !== 'start') {
    if (dictationPhase() === null) return fail('failed', st('appActions.screen.dictationIdle'));
    if (action === 'cancel') { cancelDictation(); return done({ action }); }
    finishDictation();
    // The text reaches the input after transcription.
    return { ok: true, status: 'started' };
  }
  if (settingsOpen()) return fail('failed', st('appActions.screen.voiceSettingsOpen'));
  if (dictationPhase() !== null) return done({ recording: true, already: true });
  const started = await soon(startPromptDictation());
  if (started === 'late') return { ok: true, status: 'started' };
  // start() reports a microphone that failed to open as handled, so ask whether a recording is running.
  return started && dictationPhase() !== null ? done({ recording: true }) : fail('failed', st('appActions.screen.dictationNotStarted'));
});

const dictationOriginalNotice: Handler = async args => {
  const action = str(args, 'action');
  if (action !== 'show' && action !== 'use' && action !== 'close') return invalid('action');
  return dictationOriginal(action) ? done({ action }) : fail('failed', st('appActions.screen.dictationNoOriginal'));
};

const dictationMicrophoneTest = confirmed('mic-test',
  async args => t(args.stop === true ? 'appActions.screen.micTestStopSummary' : 'appActions.screen.micTestSummary'),
  async args => {
    if (args.stop === true) { stopMicrophoneTest(); return done({ testing: false }); }
    // The level bar is on the voice settings page; the person watches it and speaks.
    revealSetting({ page: 'speech', row: 'speech-microphone-row' });
    const started = await soon(startMicrophoneTest());
    if (started === 'late') return { ok: true, status: 'started' };
    return started ? done({ testing: true }) : fail('failed', st('appActions.screen.micTestNotStarted'));
  });

export const VOICE_COMMAND_HANDLERS = {
  'voice-state': voiceState,
  'read-aloud-control': readAloudControl,
  'read-voice-use': readVoiceUse,
  'read-voice-download': readVoiceModel('download'),
  'read-voice-cancel': readVoiceModel('cancel'),
  'read-voice-delete': readVoiceModel('delete'),
  'speech-server-check': speechServer(false),
  'speech-server-use': speechServer(true),
  'dictation-server-stop': dictationServerStop,
  'live-voice-use': liveVoiceUse,
  'live-voice-key-delete': liveVoiceKeyDelete,
  'voice-chat-start': voiceChatStart,
  'voice-chat-send': voiceChatSend,
  'voice-chat-control': voiceChatButton,
  'dictation-record': dictationRecord,
  'dictation-original': dictationOriginalNotice,
  'dictation-microphone-test': dictationMicrophoneTest,
};
