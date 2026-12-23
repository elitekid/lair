// Messages exchanged by the terminal helper's main thread and terminal model worker.
// The worker processes messages in order, so snapshots and resize operations follow all earlier output.

export type Rgb = [number, number, number];
/** Color used to answer application color queries, from the controlling window's terminal palette. */
export interface Palette { foreground: Rgb; background: Rgb; cursor: Rgb; ansi: Rgb[] }

/** Main thread to worker. */
export type ModelInbound =
  | { t: 'open'; id: string; cols: number; rows: number; codex: boolean; palette: Palette }
  /** Shell output batch; seq is its sequence number. */
  | { t: 'data'; id: string; seq: number; d: string }
  | { t: 'resize'; id: string; cols: number; rows: number }
  | { t: 'palette'; id: string; palette: Palette }
  /** Snapshot after processing all output received so far, matched by req. */
  | { t: 'snapshot'; id: string; req: number }
  | { t: 'close'; id: string };

/** Worker to main thread. */
export type ModelOutbound =
  /** Model-generated query response, sent to the shell. */
  | { t: 'reply'; id: string; d: string }
  /** One output batch has been fully processed, for shell backpressure. */
  | { t: 'parsed'; id: string; seq: number; n: number }
  | { t: 'snapshot'; id: string; req: number; seq: number; cols: number; rows: number; d: string }
  | { t: 'title'; id: string; title: string }
  /** Codex status signal (OSC 9). */
  | { t: 'signal'; id: string; signal: 'done' | 'asking' }
  | { t: 'log'; text: string };
