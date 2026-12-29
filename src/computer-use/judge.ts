// The decisions shared by all platforms: what a name in a program means, what a picture shows. native/computer-judge
// (Pruv) implements this; the macOS helper (native/computer-use/helper.swift) is the behaviour to match.
// Indexes refer to the node array passed in. Coordinates of blobs and regions are pixels of the frame.
import type { Frame, Node, Point, Rect } from './bridge';

export interface Found {
  index: number;
  /** A field that shows the looked-for words only because the program just wrote them there. */
  echo: boolean;
}

export interface Blob { x: number; y: number; w: number; h: number; n: number; vx: number; vy: number }
export interface Moving extends Blob { color: string }
export interface Line { text: string; x: number; y: number; w: number; h: number }

export interface Judge {
  /** Names for all nodes, giving an unnamed input the text a person would read as its label (helper.swift `label`). */
  label(nodes: Node[]): string[];
  /** Matches of a query such as "Save", "button:OK" or "role:textfield", best first (helper.swift `find`, without the screen probe). */
  find(nodes: Node[], query: string, press: boolean, entered: number[]): Found[];
  /** One entry for each thing the query can mean, closer matches leaving out the others (helper.swift `rivals`, `same`). `dialogs` are the node indexes of open dialogs, front last. */
  rivals(nodes: Node[], query: string, found: Found[], fill: boolean, off: boolean, dialogs: number[]): number[];
  /** Of several, the one closest to what was asked for (shortest name, enabled first). -1 for an empty list. */
  best(nodes: Node[], indexes: number[]): number;
  /** Of the candidates the one sharing the closest surroundings with an anchor text, or standing in its row (helper.swift `near`). */
  near(nodes: Node[], candidates: number[], anchors: number[]): { index: number; count: number };
  /** The log sentence saying which one was taken when the name alone did not settle it, or null (helper.swift `taken`, `beside`). */
  took(nodes: Node[], query: string, index: number, count: number, always: boolean): string | null;
  /** One line of the window outline: role "name" =value @x,y WxH disabled focused selected (helper.swift `line`). */
  line(node: Node, name: string, origin: Point): string;
  /** A case- and ellipsis-insensitive form used to compare names. */
  norm(text: string): string;

  /** Areas of a colour ("red", "#ff8800"), largest first. Null when the colour is not understood. */
  blobs(frame: Frame, region: Rect | null, color: string, tolerance: number, min: number): Blob[] | null;
  /** What differs between three successive frames, with its own colour and speed, largest first. */
  moving(first: Frame, second: Frame, third: Frame, age: number): Moving[];
  /** A sparse sample of an area, to tell whether it changed. */
  sample(frame: Frame, area: Rect): Uint8Array;
  /** Share of sample points that differ, 0 to 1. */
  differ(a: Uint8Array, b: Uint8Array): number;
  /** Coarse grid picture used by `settled`. */
  tiles(frame: Frame, area: Rect): Uint8Array;
  /**
   * Whether motion has stopped beginning in new places (helper.swift `settled`). Feed one tile picture about every
   * 60 ms into the state returned by `settleStart`.
   */
  settleStart(now: number): number;
  settleStep(state: number, tiles: Uint8Array, now: number, lastInput: number): boolean;
  settleEnd(state: number): void;
  /** Places where the words stand among recognised lines, exact lines first (helper.swift `written`). */
  written(query: string, lines: Line[]): Line[];
}

/** Text in a picture with its place (Korean and English). */
export interface Reader {
  read(frame: Frame, region: Rect | null): Line[];
}
