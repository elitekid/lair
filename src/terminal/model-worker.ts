// The terminal helper's main thread forwards shell output to one screen model per terminal.
// The model is the Pruv vt package (native/vt), which follows @xterm/headless 6.0.0 with Unicode 11 like the UI
// and retains the current screen and last 1,000 lines.
// Parsing on the main thread blocked reads and stalled shell writes, slowing a three-million-line run by 17%.
// Only the model answers device, cursor, mode, settings and color queries. It returns snapshots, titles and Codex status signals to the main thread.
import { join } from 'node:path';
import { parentPort } from 'node:worker_threads';
import type { ModelInbound, ModelOutbound, Palette, Rgb } from './model-protocol';

if (!parentPort) throw new Error('화면 모형은 터미널 보조 프로세스 안에서만 돈다.');
const port = parentPort;
const send = (message: ModelOutbound) => port.postMessage(message);

/** Event kinds of native/vt: an answer for the shell, a new title, and the Codex status signals. */
const REPLY = 1, TITLE = 2, DONE = 3;

/** Opaque screen state held by native/vt. */
type Screen = object;
interface Vt {
  screenNew(cols: number, rows: number, codex: boolean): Screen;
  screenWrite(screen: Screen, data: string): { kind: number; text: string }[];
  screenResize(screen: Screen, cols: number, rows: number): void;
  screenPalette(screen: Screen, colors: number[]): void;
  screenSnapshot(screen: Screen): { cols: number; rows: number; data: string };
  screenClose(screen: Screen): void;
}

let vt: Vt | undefined;
const models = new Map<string, { screen: Screen; parsed: number }>();

const rgb = (color: Rgb) => color[0] << 16 | color[1] << 8 | color[2];
/** Foreground, background, cursor, then the 16 ANSI colors. */
const colors = (palette: Palette) => [palette.foreground, palette.background, palette.cursor, ...palette.ansi].map(rgb);

function close(id: string) {
  const entry = models.get(id);
  if (entry) { vt!.screenClose(entry.screen); models.delete(id); }
}

function open(message: Extract<ModelInbound, { t: 'open' }>) {
  close(message.id);
  // A missing module must not end the worker: the helper would restart it in a loop.
  try { vt ??= require(join(__dirname, '../documents/native', `vt-${process.platform}-${process.arch}.node`)) as Vt; }
  catch (error) { send({ t: 'log', text: `화면 모형을 불러오지 못했어 · ${error instanceof Error ? error.message : String(error)}` }); return; }
  const screen = vt.screenNew(message.cols, message.rows, message.codex);
  vt.screenPalette(screen, colors(message.palette));
  models.set(message.id, { screen, parsed: 0 });
}

function write(id: string, screen: Screen, data: string) {
  for (const event of vt!.screenWrite(screen, data)) {
    if (event.kind === REPLY) send({ t: 'reply', id, d: event.text });
    else if (event.kind === TITLE) send({ t: 'title', id, title: event.text });
    else send({ t: 'signal', id, signal: event.kind === DONE ? 'done' : 'asking' });
  }
}

port.on('message', (message: ModelInbound) => {
  if (message.t === 'open') { open(message); return; }
  const entry = models.get(message.id);
  if (message.t === 'data') {
    if (entry) {
      try { write(message.id, entry.screen, message.d); } catch (error) {
        // A failed native screen throws on every later call, which would end the worker: drop only this terminal's model.
        models.delete(message.id);
        send({ t: 'log', text: `화면 모형이 출력을 읽지 못했어 · ${error instanceof Error ? error.message : String(error)}` });
      }
      entry.parsed = message.seq;
    }
    send({ t: 'parsed', id: message.id, seq: message.seq, n: message.d.length });
  } else if (message.t === 'snapshot') {
    // If a worker restart left no model, return a blank screen. The window draws from the next output onward.
    const shot = entry && vt!.screenSnapshot(entry.screen);
    send({ t: 'snapshot', id: message.id, req: message.req, seq: entry?.parsed ?? 0, cols: shot?.cols ?? 80, rows: shot?.rows ?? 24, d: shot?.data ?? '' });
  } else if (message.t === 'resize') {
    if (entry) vt!.screenResize(entry.screen, message.cols, message.rows);
  } else if (message.t === 'palette') {
    if (entry) vt!.screenPalette(entry.screen, colors(message.palette));
  } else if (message.t === 'close') {
    close(message.id);
  }
});
