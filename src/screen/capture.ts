// The host main process loads this hidden window in a dedicated remote capture session.
// Use getDisplayMedia, falling back to getUserMedia with a desktop source on denial. Extract frames with MediaStreamTrackProcessor.
// WebCodecs VideoEncoder streams real-time H.264 directly to the gateway, preferring hardware and keyframes every two seconds.
// Drop new frames when more than two await encoding or the gateway has no credit. A dropped encoded frame requires a keyframe next.
import type { CaptureIn, CaptureOut } from '../remote/screen-protocol';

interface StartCommand { t: 'start'; run: number; sourceId: string; width: number; height: number; fps: number; layout: number; displayId: string | null; testPattern?: boolean }
/** Start external mode with secure desktop frames supplied by the main process. */
interface StartExternalCommand { t: 'start-external'; run: number; layout: number; displayId: string | null; fps: number }
/** One BGRX frame from the main process over the frame port. */
interface ExternalFrameMessage { t: 'frame'; run: number; frameId: number; width: number; height: number; data: BufferSource }
interface Report { t: string; [key: string]: unknown }
declare const lairCaptureHost: { report(message: Report): void };
declare class MediaStreamTrackProcessor<T> { constructor(init: { track: MediaStreamTrack; maxBufferSize?: number }); readonly readable: ReadableStream<T> }

/** Include the capture run ID in started, error, ended and size reports so the main process can discard stale reports. */
let currentRun = 0;
/** External mode feeds the encoder BGRX frames from the main process through the frame port in place of a track. */
let external = false;
/** Retain the last external timestamp in microseconds for the module lifetime to prevent regression across restarts. */
let externalLastTs = 0;
let framesPort: MessagePort | null = null;
const RUN_REPORTS = new Set(['started', 'error', 'ended', 'size']);

const report = (message: Report) => {
  const out = RUN_REPORTS.has(message.t) ? { ...message, run: currentRun } : message;
  try { lairCaptureHost.report(out); } catch { /* Bridge unavailable. */ }
};

let port: MessagePort | null = null;
let gen = 0;
let epoch = 0;
let credits = 0;
let forceKey = true;
let needConfig = true;
let bitrate = 15_000_000;
let fps = 30;
let lastKeyAt = 0;
let running = 0;
let track: MediaStreamTrack | null = null;
let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
let encoder: VideoEncoder | null = null;
let encoderConfig: VideoEncoderConfig | null = null;
let configuring = false;
/** Keep the latest frame by reference while the encoder or gateway is unavailable. Retry once when ready because static screens produce no further frames. */
let heldFrame: { frame: VideoFrame; token: number } | null = null;

/** Hold a frame that would otherwise be dropped and close the previous one. */
function holdFrame(frame: VideoFrame, token: number): void {
  if (heldFrame) { try { heldFrame.frame.close(); } catch { /* Already closed. */ } }
  heldFrame = { frame, token };
}

function dropHeldFrame(): void {
  if (!heldFrame) return;
  const old = heldFrame;
  heldFrame = null;
  try { old.frame.close(); } catch { /* Already closed. */ }
}

/** Retry once unless the run or size changed. Clear the slot first to avoid recursion if onFrame holds the frame again. */
function replayHeldFrame(): void {
  const held = heldFrame;
  if (!held) return;
  heldFrame = null;
  if (held.token !== running || held.frame.displayWidth !== frameSize.width || held.frame.displayHeight !== frameSize.height) {
    try { held.frame.close(); } catch { /* Already closed. */ }
    return;
  }
  onFrame(held.frame, held.token);
}
let frameSize = { width: 0, height: 0 };
let decoderConfig: { codec: string; description: ArrayBuffer | null; width: number; height: number } | null = null;
/** Send the host monitor layout and captured display in the configuration so the client can match state to video. */
let view: { layout: number; displayId: string | null } = { layout: 0, displayId: null };
let lastRateChange = 0;
let lastStarved = -Infinity;
/** Last encoder output time for stall recovery and pending output checks. */
let lastEncodedAt = performance.now();
/** Last chunk or configuration send time for detecting stalled delivery. */
let lastSentAt = performance.now();
let flushing = false;
/** Whether this run already sent ended. */
let endedReported = false;
let configureSeq = 0;
let configureRetryTimer: ReturnType<typeof setTimeout> | null = null;
/** Count recoveries from async errors, configuration failures, flush timeouts, stalls, prolonged silence and timestamp errors. Reset only after sustained healthy output. */
let recoveryAttempt = 0;
/** Active milliseconds with input and credit but no valid chunk sent. Only sending a valid chunk resets this counter. */
let noOutputMs = 0;
/** noOutputMs at the last recovery request. Require five more seconds from this point after reconfiguration before retrying. */
let noOutputMark = 0;
/** Last input arrival for counting active time. Treat time beyond 500 ms between inputs as idle. */
let lastFrameAt = 0;
/** After reclaiming tags, discard deltas until a keyframe chunk is sent. */
let keyWait = false;
/** Input timestamp of the pending keyframe request. Retry if its tag is reclaimed. */
let keyWaitTs: number | null = null;
let droppedDeltas = 0;
/** Track active time, sends and non-keyframes since the first valid chunk to detect sustained healthy output. */
let sustain: { activeMs: number; count: number; deltas: number } | null = null;
let recoveryStopped = false;
/** Time of the first failed valid output send, excluding input gaps. */
let sendPendingSince = 0;
let badTsSince = 0;
let lastBadTsRestart = 0;
let starvedSince = 0;
let lastStarvedPostAt = 0;
const CONFIGURE_TIMEOUT_MS = 5000;
const CONFIGURE_RETRY_MS = [1000, 2000, 4000];
const SEND_STALL_MS = 3000;
const NO_OUTPUT_MS = 5000;
const SUSTAIN_MS = 5000;
const SUSTAIN_CHUNKS = 10;
/** closeEncoder and configure invalidate pending flushes. A stale flush must leave tags, flushing and the encoder untouched. */
let flushSeq = 0;
const FLUSH_TIMEOUT_MS = 2000;
/** Map each input timestamp to its generation and epoch at submission. Suppress stale output after a new gateway request. */
const tags = new Map<number, { gen: number; epoch: number }>();
/** Last timestamp submitted in this generation. Reject equal or earlier timestamps to protect existing tags. */
let lastInputTs = Number.NEGATIVE_INFINITY;
let patternTimer: ReturnType<typeof setInterval> | null = null;
const stats = { frames: 0, bytes: 0, noCredit: 0, noPort: 0, noGen: 0, noSlots: 0, queueFull: 0, dropped: 0, keys: 0, badTs: 0, reclaimed: 0, flushed: 0, flushDeadline: 0, flushHold: 0, since: performance.now() };

function invalidateFlush(): void {
  flushSeq++;
  flushing = false;
}

function flushStillCurrent(mySeq: number, current: VideoEncoder): boolean {
  return mySeq === flushSeq && encoder === current;
}

function reclaimTagsForGenEpoch(targetGen: number, targetEpoch: number): number {
  let n = 0;
  for (const [ts, tag] of tags) {
    if (tag.gen === targetGen && tag.epoch === targetEpoch) { tags.delete(ts); n++; }
  }
  if (n > 0) { stats.reclaimed += n; discardSustain(); }
  return n;
}

function encoderState(): string {
  if (configuring) return 'configuring';
  if (!encoder) return 'none';
  return encoder.state;
}

// Copy buffers because MessagePortMain in the gateway process drops messages it cannot deserialize from a transfer list.
function dropPort(): void {
  if (!port) return;
  try { port.close(); } catch { /* Already closed. */ }
  port = null;
  report({ t: 'port-broken' });
}

const post = (message: CaptureOut): boolean => {
  if (!port) { stats.noPort++; return false; }
  try {
    port.postMessage(message);
    if (message.t === 'config' || message.t === 'chunk') {
      lastSentAt = performance.now();
      sendPendingSince = 0;
    }
    return true;
  }
  catch { dropPort(); return false; }
};

/** A valid send clears accumulated silence. Sustained healthy output also resets the recovery count. */
function onChunkSent(key: boolean): void {
  noOutputMs = 0;
  noOutputMark = 0;
  if (key) keyWait = false;
  if (!sustain) sustain = { activeMs: 0, count: 0, deltas: 0 };
  sustain.count++;
  if (!key) sustain.deltas++;
  if (sustain.activeMs >= SUSTAIN_MS && sustain.count >= SUSTAIN_CHUNKS && sustain.deltas > 0) {
    recoveryAttempt = 0;
    sustain = null;
  }
}

/** Discard the healthy output interval on tag reclamation or a new recovery request. */
function discardSustain(): void {
  sustain = null;
}

function resetOutputTracking(): void {
  noOutputMs = 0;
  noOutputMark = 0;
  lastFrameAt = 0;
  keyWait = false;
  keyWaitTs = null;
  sustain = null;
}

window.addEventListener('message', event => {
  if (event.source !== window || event.data !== 'lair-screen-port' || !event.ports[0]) return;
  port?.close();
  port = event.ports[0];
  port.onmessage = message => onDoor(message.data as CaptureIn);
  port.start();
  // Wait for a fresh generation and credit from the gateway on this channel.
  credits = 0;
  gen = 0;
  forceKey = true;
  needConfig = true;
});

window.addEventListener('message', event => {
  if (event.source !== window || event.data !== 'lair-screen-frames-port' || !event.ports[0]) return;
  // Close the previous port and leave its queued frames behind.
  try { framesPort?.close(); } catch { /* Already closed. */ }
  const mine = event.ports[0];
  framesPort = mine;
  mine.onmessage = message => onExternalFrame(mine, message.data as ExternalFrameMessage);
  mine.start();
});

/** Reply done on the same port even for dropped external frames. The main process waits for it before sending another. onFrame closes the VideoFrame. */
function onExternalFrame(from: MessagePort, message: ExternalFrameMessage): void {
  if (!message || typeof message !== 'object' || message.t !== 'frame') return;
  const { run, frameId, width, height, data } = message;
  try {
    if (external && run === currentRun && from === framesPort && Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0) {
      // Keep microsecond timestamps monotonic across restarts for onFrame's ordering check.
      externalLastTs = Math.max(externalLastTs + 1, Math.round(performance.now() * 1000));
      const frame = new VideoFrame(data, { format: 'BGRX', codedWidth: width, codedHeight: height, timestamp: externalLastTs });
      onFrame(frame, running);
    }
  } catch (error) {
    report({ t: 'log', text: `외부 장면을 만들지 못했어 · ${String(error)}` });
  } finally {
    try { from.postMessage({ t: 'done', run, frameId }); } catch { /* Port closed. */ }
  }
}

function onDoor(message: CaptureIn): void {
  if (!message || typeof message !== 'object') return;
  if (message.t === 'keyframe') {
    // Reset timestamp ordering on generation changes. Epoch changes within a generation continue the stream.
    const prevGen = gen;
    const prevEpoch = epoch;
    if (message.gen !== gen) lastInputTs = Number.NEGATIVE_INFINITY;
    if (message.gen !== prevGen || message.epoch !== prevEpoch) reclaimTagsForGenEpoch(prevGen, prevEpoch);
    gen = message.gen;
    epoch = message.epoch;
    credits = Math.max(0, message.credits);
    forceKey = true;
    if (message.config) needConfig = true;
    replayHeldFrame();
  } else if (message.t === 'credit') {
    credits += Math.max(0, message.n);
    replayHeldFrame();
  } else if (message.t === 'bitrate') {
    setBitrate(message.bps);
  }
}

function setBitrate(bps: number): void {
  if (!Number.isFinite(bps) || bps < 500_000) return;
  bitrate = Math.round(bps);
  // Limit live changes to once every two seconds because they may emit a keyframe and new configuration.
  if (!encoder || !encoderConfig || encoder.state !== 'configured' || Math.abs(bitrate - (encoderConfig.bitrate ?? 0)) < (encoderConfig.bitrate ?? 1) * 0.1) return;
  if (performance.now() - lastRateChange < 2000) return;
  lastRateChange = performance.now();
  encoderConfig = { ...encoderConfig, bitrate };
  try { encoder.configure(encoderConfig); } catch (error) { report({ t: 'log', text: `비트레이트를 바꾸지 못했어 · ${String(error)}` }); }
}

const CODECS = ['avc1.640033', 'avc1.4d0033', 'avc1.420033'];

/** Prefer hardware and try High, Main then Baseline at level 5.1 (up to 4096×2304 at 30 fps). */
async function pickConfig(width: number, height: number): Promise<VideoEncoderConfig | null> {
  for (const hardwareAcceleration of ['prefer-hardware', 'no-preference'] as const) {
    for (const codec of CODECS) {
      const config: VideoEncoderConfig = { codec, width, height, bitrate, framerate: fps, latencyMode: 'realtime', hardwareAcceleration, avc: { format: 'avc' }, bitrateMode: 'variable' };
      const support = await VideoEncoder.isConfigSupported(config).catch(() => null);
      if (support?.supported) return config;
    }
  }
  return null;
}

function clearConfigureRetry(): void {
  if (configureRetryTimer !== null) { clearTimeout(configureRetryTimer); configureRetryTimer = null; }
}

function closeEncoder(): void {
  configureSeq++;
  clearConfigureRetry();
  invalidateFlush();
  if (encoder && encoder.state !== 'closed') { try { encoder.close(); } catch { /* Already closed. */ } }
  encoder = null;
  encoderConfig = null;
  if (tags.size > 0) discardSustain();
  tags.clear();
  keyWait = false;
  keyWaitTs = null;
}

function resetStreamForDoor(): void {
  closeEncoder();
  credits = 0;
  gen = 0;
  lastInputTs = Number.NEGATIVE_INFINITY;
  needConfig = true;
  badTsSince = 0;
  resetOutputTracking();
  post({ t: 'reset' });
}

function markSendPending(): void {
  if (!sendPendingSince) sendPendingSince = performance.now();
}

function checkSendStallFromOutput(): void {
  if (!sendPendingSince || recoveryStopped) return;
  if (performance.now() - sendPendingSince > SEND_STALL_MS) {
    sendPendingSince = 0;
    onRecoveryNeeded();
  }
}

function onEncoded(chunk: EncodedVideoChunk, metadata?: EncodedVideoChunkMetadata): void {
  lastEncodedAt = performance.now();
  const tag = tags.get(chunk.timestamp);
  // Remove tags for frames dropped by the encoder. The current tag represents normal output.
  // Reclaiming earlier tags breaks the healthy interval. Request another keyframe if its pending tag was reclaimed.
  for (const key of tags.keys()) {
    if (key > chunk.timestamp) break;
    tags.delete(key);
    if (key === chunk.timestamp) continue;
    discardSustain();
    if (key === keyWaitTs) { keyWaitTs = null; forceKey = true; }
  }
  const described = metadata?.decoderConfig;
  if (described) {
    let description: ArrayBuffer | null = null;
    if (described.description) {
      const raw = described.description;
      const source = ArrayBuffer.isView(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : new Uint8Array(raw);
      description = source.slice().buffer;
    }
    decoderConfig = { codec: described.codec, description, width: described.codedWidth ?? frameSize.width, height: described.codedHeight ?? frameSize.height };
    needConfig = true;
  }
  if (!tag || tag.gen !== gen || tag.epoch !== epoch || !port || gen === 0) return;
  const key = chunk.type === 'key';
  // While awaiting a keyframe, suppress deltas without spending credit.
  if (keyWait && !key) { droppedDeltas++; return; }
  // A failed send breaks the reference chain, so the next chunk must be a keyframe.
  if (credits <= 0) { stats.dropped++; forceKey = true; markSendPending(); checkSendStallFromOutput(); return; }
  if (needConfig) {
    // Send configuration only immediately before a keyframe. Defer changes attached to deltas until then.
    if (!key || !decoderConfig) { forceKey = true; markSendPending(); checkSendStallFromOutput(); return; }
    const description = decoderConfig.description ? decoderConfig.description.slice(0) : null;
    post({ t: 'config', gen, epoch, codec: decoderConfig.codec, description, width: decoderConfig.width, height: decoderConfig.height, layout: view.layout, displayId: view.displayId });
    needConfig = false;
  }
  const data = new ArrayBuffer(chunk.byteLength);
  chunk.copyTo(data);
  credits--;
  stats.frames++;
  stats.bytes += chunk.byteLength;
  if (key) stats.keys++;
  if (post({ t: 'chunk', gen, epoch, key, ts: chunk.timestamp, data })) onChunkSent(key);
  else if (key) forceKey = true;
}

/** All recovery reconfigurations use 1/2/4-second backoff and a four-attempt cap. Coalesce requests from five seconds of silence or three seconds of blocked sends into the same attempt. */
function onRecoveryNeeded(): void {
  if (recoveryStopped) return;
  const { width, height } = frameSize;
  recoveryAttempt++;
  noOutputMark = noOutputMs;
  sendPendingSince = 0;
  discardSustain();
  if (recoveryAttempt >= 4) {
    recoveryStopped = true;
    clearConfigureRetry();
    report({ t: 'encoder-failed' });
    return;
  }
  closeEncoder();
  if (width <= 0 || height <= 0) return;
  const token = running;
  clearConfigureRetry();
  const delay = CONFIGURE_RETRY_MS[Math.min(recoveryAttempt - 1, CONFIGURE_RETRY_MS.length - 1)];
  configureRetryTimer = setTimeout(() => {
    configureRetryTimer = null;
    if (token !== running) return;
    void runConfigure(width, height, token);
  }, delay);
}

async function runConfigure(width: number, height: number, token: number): Promise<void> {
  const seq = ++configureSeq;
  configuring = true;
  let next: VideoEncoder | null = null;
  let succeeded = false;
  try {
    const config = await Promise.race([
      pickConfig(width, height),
      new Promise<null>((_, reject) => setTimeout(() => reject(new Error('configure-timeout')), CONFIGURE_TIMEOUT_MS)),
    ]);
    if (seq !== configureSeq || token !== running) return;
    if (!config) throw new Error('unsupported');
    const created = new VideoEncoder({
      output: onEncoded,
      error: error => {
        report({ t: 'log', text: `부호화기 오류 · ${error.message}` });
        if (encoder !== created || token !== running) return;
        onRecoveryNeeded();
      },
    });
    next = created;
    if (seq !== configureSeq || token !== running) return;
    next.configure(config);
    if (seq !== configureSeq || token !== running) return;
    const prev = encoder;
    invalidateFlush();
    if (tags.size > 0) discardSustain();
    tags.clear();
    keyWait = false;
    keyWaitTs = null;
    encoder = next;
    next = null;
    encoderConfig = config;
    if (prev && prev.state !== 'closed') { try { prev.close(); } catch { /* Already closed. */ } }
    forceKey = true;
    lastEncodedAt = performance.now();
    report({ t: 'encoder', codec: config.codec, hardwareAcceleration: config.hardwareAcceleration, width, height });
    succeeded = true;
  } catch (error) {
    if (seq !== configureSeq || token !== running) return;
    if (next && next.state !== 'closed') { try { next.close(); } catch { /* Already closed. */ } }
    closeEncoder();
    dropHeldFrame();
    const text = error instanceof Error ? error.message : String(error);
    report({ t: 'log', text: `부호화기 설정 실패 · ${text}` });
    onRecoveryNeeded();
  } finally {
    if (seq === configureSeq) {
      configuring = false;
      // Retry the latest frame held during setup once. Clear configuring first so onFrame accepts it.
      if (succeeded && token === running) replayHeldFrame();
    }
  }
}

function configure(width: number, height: number, token: number): void {
  if (recoveryStopped) return;
  clearConfigureRetry();
  void runConfigure(width, height, token);
}

function onFrame(frame: VideoFrame, token: number): void {
  const width = frame.displayWidth, height = frame.displayHeight;
  const arrivedAt = performance.now();
  const gap = lastFrameAt > 0 ? arrivedAt - lastFrameAt : 0;
  lastFrameAt = arrivedAt;
  // Count min(input gap, 500 ms) per frame, starting at zero. Long pauses add at most 500 ms when input resumes.
  const activeGap = Math.min(gap, 500);
  if (width !== frameSize.width || height !== frameSize.height) {
    const changed = frameSize.width > 0;
    frameSize = { width, height };
    report({ t: 'size', width, height });
    if (changed) resetStreamForDoor();
    configure(width, height, token);
  }
  if (!encoder || configuring || encoder.state !== 'configured') {
    if (!configuring && configureRetryTimer === null && frameSize.width > 0 && frameSize.height > 0) configure(frameSize.width, frameSize.height, token);
    holdFrame(frame, token);
    return;
  }
  // Early returns above exclude configuration and recovery backoff from the count.
  if (activeGap > 0) {
    if (sustain) sustain.activeMs += activeGap;
    // Count time with new input and available credit but no valid chunk, including tag stalls and excluding zero credit.
    // Disable this check in external mode. Frames arrive only on changes, so static screens would trigger false alarms.
    if (!external && port && gen !== 0 && credits > 0) {
      noOutputMs += activeGap;
      if (noOutputMs - noOutputMark >= NO_OUTPUT_MS && !recoveryStopped) {
        report({ t: 'log', text: `무출력 누적 ${Math.round(noOutputMs - noOutputMark)}ms · 다시 설정을 요청한다` });
        frame.close();
        onRecoveryNeeded();
        return;
      }
    }
  }
  // Skip encoding when credit runs out. Frames still in the encoder also occupy slots.
  // Dropping unseen frames before encoding preserves the reference chain, so no keyframe is required.
  if (!port || gen === 0 || credits - tags.size <= 0) {
    stats.noCredit++;
    if (!port) stats.noPort++;
    else if (gen === 0) stats.noGen++;
    else {
      stats.noSlots++;
      tryRecoverStall();
      const now = performance.now();
      const queueIdle = !encoder || encoder.encodeQueueSize === 0;
      if (credits <= 0 && tags.size === 0 && queueIdle) {
        if (!starvedSince) starvedSince = now;
        else if (now - starvedSince > 2000 && now - lastStarvedPostAt > 2000) {
          lastStarvedPostAt = now;
          post({ t: 'starved', gen, epoch });
        }
      } else starvedSince = 0;
    }
    if (gen !== 0) lastStarved = performance.now();
    // onDoor retries this frame once when the gateway supplies a generation and credit.
    holdFrame(frame, token);
    return;
  }
  // Encoding this frame rules out retrying older held frames because timestamps must increase.
  dropHeldFrame();
  starvedSince = 0;
  // Hold new frames during flush. The encoder has yet to see them, so the chain stays intact.
  if (flushing) { stats.flushHold++; frame.close(); return; }
  if (encoder.encodeQueueSize > 2) { stats.queueFull++; tryRecoverStall(); frame.close(); return; }
  // Require strictly increasing timestamps within a generation to avoid overwriting tags and mixing identities.
  const now = performance.now();
  if (!(frame.timestamp > lastInputTs)) {
    stats.badTs++;
    if (!badTsSince) badTsSince = now;
    else if (now - badTsSince > 1000 && now - lastBadTsRestart > 5000) {
      lastBadTsRestart = now;
      badTsSince = 0;
      // Reset the generation as usual and apply recovery backoff (1/2/4 seconds, four attempts) to reconfiguration.
      resetStreamForDoor();
      onRecoveryNeeded();
    }
    frame.close();
    return;
  }
  badTsSince = 0;
  // Extend the keyframe interval from 2 to 10 seconds if a slow receiver exhausted credit in the last 5 seconds. Two-second keyframes saturated a measured 40 KB/s link.
  const interval = now - lastStarved < 5000 ? 10_000 : 2000;
  const key = forceKey || now - lastKeyAt >= interval;
  if (key) { forceKey = false; lastKeyAt = now; }
  if (keyWait && key) keyWaitTs = frame.timestamp;
  const prevInputTs = lastInputTs;
  lastInputTs = frame.timestamp;
  tags.set(frame.timestamp, { gen, epoch });
  try { encoder.encode(frame, { keyFrame: key }); } catch (error) {
    tags.delete(frame.timestamp);
    stats.reclaimed++;
    discardSustain();
    lastInputTs = prevInputTs;
    report({ t: 'log', text: `부호화하지 못했어 · ${String(error)}` });
    onRecoveryNeeded();
  }
  frame.close();
}

function tryRecoverStall(): void {
  if (flushing || !encoder || configuring || encoder.state !== 'configured') return;
  const now = performance.now();
  if (sendPendingSince && now - sendPendingSince > SEND_STALL_MS) {
    sendPendingSince = 0;
    onRecoveryNeeded();
    return;
  }
  const unfinished = tags.size > 0 || encoder.encodeQueueSize > 0;
  if (!unfinished || now - lastEncodedAt < 1000) return;
  void flushEncoder();
}

async function flushEncoder(): Promise<void> {
  const current = encoder;
  if (flushing || !current || current.state !== 'configured') return;
  flushing = true;
  const mySeq = flushSeq;
  const pending = new Set(tags.keys());
  stats.flushed++;
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    if (!flushStillCurrent(mySeq, current)) return;
    timedOut = true;
    stats.flushDeadline++;
    report({ t: 'log', text: '부호화기 비우기 기한 초과 · 다시 설정한다' });
    sendPendingSince = 0;
    onRecoveryNeeded();
  }, FLUSH_TIMEOUT_MS);
  try {
    await current.flush();
    if (!flushStillCurrent(mySeq, current) || timedOut) return;
    // After a successful flush, reclaim only outstanding pre-flush tags. Silence alone does not warrant reconfiguration.
    let reclaimed = 0;
    let keyLost = false;
    for (const ts of pending) {
      if (tags.has(ts)) {
        tags.delete(ts);
        stats.reclaimed++;
        reclaimed++;
        if (ts === keyWaitTs) keyLost = true;
      }
    }
    if (reclaimed > 0) {
      // Request a keyframe on the next input. Merge pending requests and retry only if the requested keyframe's tag was reclaimed.
      discardSustain();
      if (!keyWait) { keyWait = true; keyWaitTs = null; forceKey = true; }
      else if (keyLost) { keyWaitTs = null; forceKey = true; }
    }
  } catch (error) {
    if (timedOut || !flushStillCurrent(mySeq, current)) return;
    report({ t: 'log', text: `부호화기 비우기 실패 · ${String(error)}` });
    sendPendingSince = 0;
    onRecoveryNeeded();
  } finally {
    clearTimeout(timeoutId);
    if (flushStillCurrent(mySeq, current)) flushing = false;
  }
}

function reportEnded(token: number): void {
  if (token !== running || endedReported) return;
  endedReported = true;
  report({ t: 'ended' });
}

async function pump(token: number): Promise<void> {
  const current = reader;
  while (token === running && current) {
    let result: ReadableStreamReadResult<VideoFrame>;
    try { result = await current.read(); } catch {
      reportEnded(token);
      break;
    }
    if (result.done || !result.value) {
      reportEnded(token);
      break;
    }
    if (token !== running) { result.value.close(); break; }
    onFrame(result.value, token);
  }
}

function stopPattern(): void {
  if (patternTimer !== null) { clearInterval(patternTimer); patternTimer = null; }
}

function stopStream(): void {
  running++;
  external = false;
  stopPattern();
  clearConfigureRetry();
  try { reader?.cancel(); } catch { /* Already finished. */ }
  reader = null;
  track?.stop();
  track = null;
  dropHeldFrame();
  closeEncoder();
  frameSize = { width: 0, height: 0 };
  lastInputTs = Number.NEGATIVE_INFINITY;
  badTsSince = 0;
  starvedSince = 0;
  lastStarvedPostAt = 0;
  recoveryAttempt = 0;
  recoveryStopped = false;
  sendPendingSince = 0;
  resetOutputTracking();
  droppedDeltas = 0;
  endedReported = false;
}

/** Development test video without OS screen access. Only an unpackaged host with the switch enabled sends this command. */
function startPattern(token: number): void {
  stopPattern();
  const width = 1920;
  const height = 1080;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) { report({ t: 'error', message: '시험 영상 캔버스를 만들지 못했습니다.' }); return; }
  const patternFps = 30;
  let index = 0;
  report({ t: 'started', method: 'test-pattern', width, height, frameRate: patternFps });
  patternTimer = setInterval(() => {
    if (token !== running) { stopPattern(); return; }
    const shift = (index * 12) % width;
    ctx.fillStyle = `hsl(${index % 360} 62% 42%)`;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#f4f1ea';
    ctx.fillRect(shift, 0, 64, height);
    ctx.fillStyle = '#161616';
    ctx.font = '64px sans-serif';
    ctx.fillText(`LAIR ${index}`, 80, 160);
    ctx.font = '36px sans-serif';
    ctx.fillText(String(Math.round(performance.now())), 80, 220);
    let frame: VideoFrame;
    try { frame = new VideoFrame(canvas, { timestamp: Math.round(index * 1_000_000 / patternFps), alpha: 'discard' }); }
    catch (error) { report({ t: 'error', message: `시험 장면을 만들지 못했어. ${String(error)}` }); stopPattern(); return; }
    index++;
    onFrame(frame, token);
  }, Math.round(1000 / patternFps));
}

async function start(command: StartCommand): Promise<void> {
  // Switch from external mode to a track if needed. stopStream clears external.
  const restarting = Boolean(track) || frameSize.width > 0 || external;
  stopStream();
  if (typeof command.run === 'number') currentRun = command.run;
  view = { layout: Number(command.layout) || 0, displayId: typeof command.displayId === 'string' ? command.displayId : null };
  if (restarting) resetStreamForDoor();
  const token = running;
  if (command.testPattern === true) {
    fps = 30;
    startPattern(token);
    return;
  }
  fps = Math.min(60, Math.max(5, command.fps || 30));
  const video = { width: { max: command.width }, height: { max: command.height }, frameRate: { ideal: fps, max: fps } };
  let stream: MediaStream | null = null;
  let method = 'getDisplayMedia';
  let firstError = '';
  try { stream = await navigator.mediaDevices.getDisplayMedia({ video, audio: false }); }
  catch (error) { firstError = error instanceof Error ? `${error.name}: ${error.message}` : String(error); }
  if (!stream) {
    // If denied for lack of user activation, specify a desktop source explicitly.
    method = 'getUserMedia';
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: command.sourceId,
        maxWidth: command.width, maxHeight: command.height, maxFrameRate: fps } } as unknown as MediaTrackConstraints });
    } catch (error) {
      const named = error instanceof DOMException || error instanceof Error;
      if (token === running) report({ t: 'error', message: `${firstError} / ${named ? `${error.name}: ${error.message}` : String(error)}`, errorName: named ? error.name : '' });
      return;
    }
  }
  if (token !== running) { stream.getTracks().forEach(item => item.stop()); return; }
  track = stream.getVideoTracks()[0] ?? null;
  if (!track) { report({ t: 'error', message: '영상 트랙이 없습니다.' }); return; }
  // Prioritize detail over motion to keep text sharp.
  track.contentHint = 'detail';
  track.addEventListener('ended', () => { reportEnded(token); });
  reader = new MediaStreamTrackProcessor<VideoFrame>({ track, maxBufferSize: 2 }).readable.getReader();
  const settings = track.getSettings();
  report({ t: 'started', method, width: settings.width ?? 0, height: settings.height ?? 0, frameRate: settings.frameRate ?? 0 });
  void pump(token);
}

/** Enter external mode, stop the track, reader and test timer, and advance the generation regardless of size. stopStream increments token to suppress reportEnded. */
function startExternal(command: StartExternalCommand): void {
  stopStream();
  if (typeof command.run === 'number') currentRun = command.run;
  view = { layout: Number(command.layout) || 0, displayId: typeof command.displayId === 'string' ? command.displayId : null };
  external = true;
  fps = Math.min(60, Math.max(5, command.fps || 30));
  resetStreamForDoor();
  report({ t: 'started', method: 'secure-desktop', width: 0, height: 0, frameRate: fps });
}

setInterval(() => {
  const seconds = (performance.now() - stats.since) / 1000;
  if (!track && patternTimer === null && !external) { stats.since = performance.now(); return; }
  report({ t: 'stats', fps: Math.round(stats.frames / seconds * 10) / 10, kbps: Math.round(stats.bytes * 8 / seconds / 1000), keys: stats.keys,
    noCredit: stats.noCredit, noPort: stats.noPort, noGen: stats.noGen, noSlots: stats.noSlots, queueFull: stats.queueFull, dropped: stats.dropped, badTs: stats.badTs,
    reclaimed: stats.reclaimed, flushed: stats.flushed, flushDeadline: stats.flushDeadline,
    noOutputMs: Math.round(noOutputMs), keyWait, recoveryAttempt, droppedDeltas,
    bitrate, credits, gen, epoch, tags: tags.size, encoder: encoderState() });
  Object.assign(stats, { frames: 0, bytes: 0, noCredit: 0, noPort: 0, noGen: 0, noSlots: 0, queueFull: 0, dropped: 0, keys: 0, badTs: 0, reclaimed: 0, flushed: 0, flushDeadline: 0, flushHold: 0, since: performance.now() });
}, 5000);

(window as unknown as { lairCapture: unknown }).lairCapture = {
  start: (command: StartCommand) => { void start(command).catch(error => report({ t: 'error', message: String(error) })); return true; },
  startExternal: (command: StartExternalCommand) => { try { startExternal(command); } catch (error) { report({ t: 'error', message: String(error) }); } return true; },
  stop: () => { stopStream(); return true; },
};
report({ t: 'ready' });
