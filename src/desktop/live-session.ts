// One realtime voice connection from the main process. OpenAI and xAI share the OpenAI Realtime wire format;
// Gemini uses its BidiGenerateContent format. Event meaning for the first two is in native/speech-rules.
// The key never appears in a message to the window or in a log.
import { LIVE_IDLE_MS, type LiveEvent, type LiveProvider } from '../shared/live-voice-types';
import { liveEvent, liveReply } from './speech-rules';

export type LiveSessionEvent = LiveEvent extends infer E ? E extends LiveEvent ? Omit<E, 'id'> : never : never;

export interface LiveSessionOptions {
  provider: LiveProvider;
  key: string;
  /** UI language tag. */
  language: string;
  /** Title of the chat the voice chat was started in. */
  chat: string;
  emit: (event: LiveSessionEvent) => void;
  closed: () => void;
}

export interface LiveSession {
  audio(pcm: ArrayBuffer): void;
  result(callId: string, text: string): void;
  note(text: string): void;
  /** One sentence about the running task, said aloud if the model is free. */
  progress(text: string): void;
  /** Close because the window asked. */
  close(): void;
  /** Close for another reason and tell the window. */
  end(reason: string): void;
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const READY_MS = 15_000;
const MAX_AUDIO = 256 * 1024;
const MAX_TEXT = 8_000;
const TOOL = 'send_to_chat';
const TOOL_DESCRIPTION = 'Hands a request to the AI agent in the current chat, which does the work. The result arrives later as a message.';
const TASK_PARAMETER = 'The request in the user\'s own language, complete and understandable on its own.';
const PCM = { type: 'audio/pcm', rate: 24_000 };
const PROGRESS = 'Progress of the running task, not a request from the user: call no tool.';
/** Names the progress request, so a refusal of it frees the reply state. */
const PROGRESS_EVENT = 'lair_progress';

const instructions = (language: string, chat: string): string => [
  'You are the voice of Lair, an app where AI agents do the work in chats. You only talk with the user.',
  `When the user asks for any work, or for anything about their files or project, or anything you cannot answer from this conversation, call ${TOOL}, then say one short sentence.`,
  'You cannot approve anything; approvals and questions are answered on screen. Keep replies short.',
  `Speak the language of the user; the app language is "${language}".`,
  ...(chat ? [`The current chat is titled ${JSON.stringify(chat.slice(0, 200))}.`] : []),
].join(' ');

const URLS: Record<LiveProvider, string> = {
  openai: 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini',
  xai: 'wss://api.grok.com/v1/realtime?model=grok-voice-3.0',
  gemini: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
};
const GEMINI_MODEL = 'models/gemini-live-1';

export function openLiveSession(options: LiveSessionOptions): LiveSession {
  const { provider, key } = options;
  const gemini = provider === 'gemini';
  // Node's WebSocket takes headers, which the DOM type does not describe. Gemini takes the key in the query.
  const Socket = WebSocket as unknown as new (url: string, init?: { headers: Record<string, string> }) => WebSocket;
  const socket = gemini ? new Socket(`${URLS.gemini}?key=${encodeURIComponent(key)}`)
    : new Socket(URLS[provider], { headers: { Authorization: `Bearer ${key}` } });
  socket.binaryType = 'arraybuffer';
  let ready = false;
  let done = false;
  let failure = '';
  let replyState = 0;
  /** The progress sentence being made outside the conversation, and one cut off by the user. */
  let aside = '';
  let dropped = '';
  let idle: ReturnType<typeof setTimeout> | undefined;
  const wait = setTimeout(() => end('timeout'), READY_MS);

  const send = (message: Json): void => { if (!done && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };

  function close(): void {
    if (done) return;
    done = true;
    clearTimeout(wait);
    clearTimeout(idle);
    try { socket.close(1000); } catch { /* Already closing. */ }
    options.closed();
  }

  /** The connection ended without the window asking. */
  function end(reason: string): void {
    if (done) return;
    close();
    options.emit({ type: 'closed', reason: reason.replaceAll(key, '***').slice(0, 300) });
  }

  /** Speech or work on either side. Silence on the microphone does not count. */
  function active(): void {
    clearTimeout(idle);
    idle = setTimeout(() => end('idle'), LIVE_IDLE_MS);
  }

  function opened(): void {
    if (ready) return;
    ready = true;
    clearTimeout(wait);
    active();
    options.emit({ type: 'ready' });
  }

  function play(data: unknown): void {
    if (typeof data !== 'string') return;
    const bytes = Buffer.from(data, 'base64');
    active();
    options.emit({ type: 'audio', pcm: new Uint8Array(bytes.subarray(0, bytes.length & ~1)).buffer });
  }

  function task(callId: unknown, args: unknown): void {
    const text = (args as Json | undefined)?.task;
    if (typeof callId !== 'string' || typeof text !== 'string' || !text.trim()) return;
    active();
    options.emit({ type: 'task', callId, text: text.trim().slice(0, MAX_TEXT) });
  }

  function reply(input: number): void {
    const next = liveReply(replyState, input);
    replyState = next % 4;
    if (next >= 4) send({ type: 'response.create' });
  }

  const parameters = (types: (name: string) => string): Json => ({ type: types('object'),
    properties: { task: { type: types('string'), description: TASK_PARAMETER } }, required: ['task'] });

  function setup(): void {
    const tools = [{ type: 'function', name: TOOL, description: TOOL_DESCRIPTION, parameters: parameters(name => name) }];
    const text = instructions(options.language, options.chat);
    send({ type: 'session.update', session: provider === 'xai'
      ? { instructions: text, voice: 'eve', turn_detection: { type: 'server_vad' }, audio: { input: { format: PCM }, output: { format: PCM } }, tools }
      : { type: 'realtime', instructions: text, output_modalities: ['audio'],
        audio: { input: { format: PCM, turn_detection: { type: 'server_vad' } }, output: { format: PCM, voice: 'marin' } }, tools } });
  }

  function openaiMessage(message: Json): void {
    switch (liveEvent(provider, String(message.type))) {
      case 1: setup(); break;
      case 2: opened(); break;
      case 3: if (!dropped || message.response_id !== dropped) play(message.delta); break;
      case 4:
        active();
        // Speech does not interrupt a reply outside the conversation, so it is cancelled here.
        if (aside) { dropped = aside; aside = ''; send({ type: 'response.cancel', response_id: dropped }); }
        options.emit({ type: 'speech' });
        break;
      case 5: {
        let args: unknown;
        try { args = JSON.parse(String(message.arguments)); } catch { return; }
        if (message.name === TOOL) task(message.call_id, args);
        break;
      }
      case 6:
        if (message.response?.metadata?.lair === PROGRESS_EVENT) aside = String(message.response.id);
        reply(1);
        break;
      case 7:
        if (message.response?.id === aside) aside = '';
        reply(2);
        break;
      case 8:
        // A refused progress sentence never ends, so its turn is given back here.
        if (message.error?.event_id === PROGRESS_EVENT) reply(2);
        failure = String(message.error?.message ?? '');
        // A refused setup leaves nothing to talk to.
        if (!ready) end(failure);
        break;
    }
  }

  function geminiMessage(message: Json): void {
    if (message.setupComplete) opened();
    const content = message.serverContent as Json | undefined;
    if (content?.interrupted) { active(); options.emit({ type: 'speech' }); }
    for (const part of content?.modelTurn?.parts ?? []) play(part?.inlineData?.data);
    for (const call of message.toolCall?.functionCalls ?? []) if (call?.name === TOOL) task(call.id, call.args);
  }

  socket.addEventListener('open', () => {
    if (!gemini) return;
    send({ setup: { model: GEMINI_MODEL, generationConfig: { responseModalities: ['AUDIO'] },
      systemInstruction: { parts: [{ text: instructions(options.language, options.chat) }] },
      tools: [{ functionDeclarations: [{ name: TOOL, description: TOOL_DESCRIPTION, parameters: parameters(name => name.toUpperCase()) }] }],
      contextWindowCompression: { slidingWindow: {} } } });
  });
  socket.addEventListener('message', event => {
    if (done) return;
    let message: Json;
    try { message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data as ArrayBuffer).toString('utf8')) as Json; }
    catch { return; }
    if (gemini) geminiMessage(message);
    else openaiMessage(message);
  });
  socket.addEventListener('close', event => end(event.reason || failure || String(event.code)));
  // The close event follows and carries the reason. Error messages may contain the address with the key.
  socket.addEventListener('error', () => {});

  return {
    audio(pcm) {
      if (!ready || !(pcm instanceof ArrayBuffer) || pcm.byteLength > MAX_AUDIO) return;
      const data = Buffer.from(pcm).toString('base64');
      send(gemini ? { realtimeInput: { audio: { data, mimeType: 'audio/pcm;rate=16000' } } } : { type: 'input_audio_buffer.append', audio: data });
    },
    result(callId, text) {
      const output = String(text).slice(0, MAX_TEXT);
      if (gemini) { send({ toolResponse: { functionResponses: [{ id: callId, name: TOOL, response: { result: output } }] } }); return; }
      send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output } });
      reply(0);
    },
    note(text) {
      const note = String(text).slice(0, MAX_TEXT);
      active();
      if (gemini) { send({ realtimeInput: { text: note } }); return; }
      send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: note }] } });
      reply(0);
    },
    progress(text) {
      const line = String(text).slice(0, MAX_TEXT);
      active();
      if (gemini) { send({ realtimeInput: { text: `${PROGRESS} Say this in one short sentence and add nothing:\n${line}` } }); return; }
      // A reply is running: the sentence is dropped, the next one is newer anyway.
      if (replyState) return;
      // Grok says a given sentence without a model reply.
      if (provider === 'xai') {
        send({ type: 'conversation.item.create', item: { type: 'force_message', role: 'assistant', interruptible: true, content: [{ type: 'output_text', text: line }] } });
        return;
      }
      // The model keeps it for questions about the run; it asks for no reply.
      send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${PROGRESS} Already said aloud: ${line}` }] } });
      // Said outside the conversation, so its audio is not billed again with every later reply. It counts as the running reply.
      replyState = 1;
      send({ type: 'response.create', event_id: PROGRESS_EVENT, response: { conversation: 'none', input: [], tool_choice: 'none', metadata: { lair: PROGRESS_EVENT },
        instructions: `Say only this sentence, in its own language:\n${line}` } });
    },
    close,
    end,
  };
}
