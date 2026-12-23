/** Browser remote screen with guest-mode mapping, Uint8Array frames, paste, reconnect and close. */
import { WEB_CONTRACT } from '../remote/shared';
import { SCREEN_CLIPBOARD_MAX } from '../remote/screen-protocol';
import { t } from '../shared/i18n/web';

/** Host H.264 candidates from src/remote encoder settings. This check is advisory because the stream uses an AVC description. */
const SCREEN_CODEC_CANDIDATES = ['avc1.640033', 'avc1.4d0033', 'avc1.420033'];

/** Cache one codec probe. Return none if VideoDecoder is missing and unknown if the probe throws. */
let codecProbe: Promise<'none' | 'unknown' | 'no-candidate' | 'candidate'> | null = null;
export function probeScreenCodecs(): Promise<'none' | 'unknown' | 'no-candidate' | 'candidate'> {
  if (codecProbe) return codecProbe;
  codecProbe = (async () => {
    if (typeof VideoDecoder === 'undefined') return 'none' as const;
    try {
      for (const codec of SCREEN_CODEC_CANDIDATES) {
        const result = await VideoDecoder.isConfigSupported({ codec, codedWidth: 1920, codedHeight: 1080 });
        if (result.supported) return 'candidate' as const;
      }
      return 'no-candidate' as const;
    } catch { return 'unknown' as const; }
  })();
  return codecProbe;
}

export function openWebScreen(screenPath: string, enabled: () => boolean, onDisabled: () => void): void | (() => void) {
  if (!enabled()) { onDisabled(); return; }

  let socket: WebSocket | null = null;
  // Keep the same port for retries until the screen closes. Replace only the video connection.
  const { port1: port, port2 } = new MessageChannel();
  const post = (value: unknown) => { try { port.postMessage(value); } catch { /* Closed. */ } };

  const connect = () => {
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${scheme}//${location.host}${screenPath}`, WEB_CONTRACT);
    socket = ws;
    ws.binaryType = 'arraybuffer';

    let opened = false;
    ws.onopen = () => { opened = true; };
    ws.onmessage = event => {
      if (socket !== ws) return;
      if (typeof event.data === 'string') {
        try { port.postMessage(JSON.parse(event.data)); } catch { /* Ignore. */ }
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        port.postMessage({ t: 'frame', data: new Uint8Array(event.data) });
        return;
      }
      if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then(buffer => {
          if (socket === ws) port.postMessage({ t: 'frame', data: new Uint8Array(buffer) });
        });
      }
    };

    ws.onclose = (info: CloseEvent) => {
      if (socket !== ws) return;
      socket = null;
      port.postMessage({ t: 'closed', code: info.code, reason: info.reason || 'disconnect', again: false });
    };

    // No automatic reconnect on the web. Show the existing notice on refusal and offer retry after an open connection drops.
    ws.onerror = () => { if (socket === ws && !opened) onDisabled(); ws.close(); };
  };

  port.onmessage = event => {
    const message = event.data as Record<string, unknown>;
    if (!message || typeof message !== 'object') return;
    if (message.t === 'guest-log') return;
    const ws = socket;
    if (message.t === 'reconnect') {
      ws?.close();
      connect();
      return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (message.t === 'paste') {
      const id = message.id;
      void navigator.clipboard.readText().then(text => {
        if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
        if (text.length > SCREEN_CLIPBOARD_MAX) {
          post({ t: 'paste-done', id, ok: false, message: t('web.screen.clipboardTooLong') });
          return;
        }
        ws.send(JSON.stringify({ t: 'clipboard-set', text }));
        post({ t: 'paste-done', id, ok: true, empty: !text });
      }, () => post({ t: 'paste-done', id, ok: false, message: t('web.screen.clipboardUnreadable') }));
      return;
    }
    ws.send(JSON.stringify(message));
  };
  window.postMessage('lair-screen-port', '*', [port2]);
  connect();
  // Browsers may omit the close event when the peer MessagePort closes.
  return () => {
    socket?.close();
    socket = null;
    port.close();
  };
}
