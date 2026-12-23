// Ask the hidden desktop window to extract frames for a video card segment and await its response.
// Like browser-exchange.ts, track calls by callId, time out after 60 seconds and clear timers on completion. Avoid service imports.
import { randomUUID } from 'node:crypto';
import type { ClipFrameShot, ClipFramesCall, ClipFramesResult } from '../shared/clip-frames';
import { wire, WireError } from '../shared/i18n/wire';

/** Overall timeout. The desktop also limits each timestamp to 10 seconds. */
export const CLIP_FRAMES_WAIT_MS = 60_000;

export interface ClipFramesExchange {
  /** Bind desktop transport or pass null to detach and settle all pending calls. */
  bind(send: ((message: ClipFramesCall) => void) | null): void;
  /** True when desktop transport is bound. False in server-only mode. */
  bound(): boolean;
  /** Forward main-process results to matching calls. Discard malformed or unmatched responses. */
  receive(data: unknown): void;
  /** Request a frame list. Throw readable errors for server-only mode, failures and timeouts. */
  call(url: string, times: number[], outDir: string): Promise<ClipFrameShot[]>;
}

interface Wait { finish(result: ClipFramesResult | 'timeout' | 'ended'): void }

export function createClipFramesExchange(): ClipFramesExchange {
  let sender: ((message: ClipFramesCall) => void) | null = null;
  const waits = new Map<string, Wait>();

  const desktopOnly = () => new WireError(wire('wireRecords.boards.clipFramesDesktopOnly'), '이 컴퓨터 Lair 앱에서만 뽑을 수 있습니다.');
  const failed = () => new WireError(wire('wireRecords.boards.clipFramesFailed'), '영상에서 사진을 뽑지 못했습니다. 영상 파일을 열 수 없을 수 있습니다.');

  function bind(send: ((message: ClipFramesCall) => void) | null): void {
    sender = send;
    if (!send) for (const wait of [...waits.values()]) wait.finish('ended');
  }

  function receive(data: unknown): void {
    const result = data as Partial<ClipFramesResult> | null;
    if (!result || result.kind !== 'clip-frames-result' || typeof result.callId !== 'string' || typeof result.ok !== 'boolean') return;
    waits.get(result.callId)?.finish(result as ClipFramesResult);
  }

  function call(url: string, times: number[], outDir: string): Promise<ClipFrameShot[]> {
    const send = sender;
    if (!send) return Promise.reject(desktopOnly());
    const callId = randomUUID();
    return new Promise<ClipFrameShot[]>((resolve, reject) => {
      const deadline = Date.now() + CLIP_FRAMES_WAIT_MS;
      const timer = setTimeout(() => finish('timeout'), CLIP_FRAMES_WAIT_MS);
      timer.unref?.();
      const finish = (result: ClipFramesResult | 'timeout' | 'ended') => {
        if (!waits.delete(callId)) return;
        clearTimeout(timer);
        if (result === 'timeout') reject(new WireError(wire('wireRecords.boards.clipFramesTimeout'), '영상에서 사진을 뽑는 데 시간이 너무 오래 걸려 멈췄습니다.'));
        else if (result === 'ended') reject(desktopOnly());
        else if (!result.ok) reject(result.error === 'closing' ? new WireError(wire('wireRecords.boards.clipFramesClosing'), '앱 종료를 준비하고 있습니다. 영상에서 사진을 뽑지 못했습니다.')
          : result.error === 'timeout' ? new WireError(wire('wireRecords.boards.clipFramesTimeout'), '영상에서 사진을 뽑는 데 시간이 너무 오래 걸려 멈췄습니다.') : failed());
        else {
          const frames = (result.frames ?? []).filter(frame => frame && typeof frame.ms === 'number' && typeof frame.path === 'string');
          if (frames.length) resolve(frames.map(frame => ({ ms: frame.ms, path: frame.path })));
          else reject(failed());
        }
      };
      waits.set(callId, { finish });
      try { send({ kind: 'clip-frames-call', callId, url, times, outDir, deadline }); } catch { finish('ended'); }
    });
  }

  return { bind, bound: () => sender !== null, receive, call };
}

/**
 * One exchange per runtime. runtime.ts binds desktop transport and forwards results.
 * requests/boards.ts uses this default without service wiring. Tests override it via deps.
 */
export const clipFramesExchange: ClipFramesExchange = createClipFramesExchange();
