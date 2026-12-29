import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import type { Frame, Node, Rect } from './bridge';
import type { Blob, Found, Judge, Moving } from './judge';

type Item = Omit<Node, 'rect' | 'autoId'> & Rect & { ident: string };
type Picture = Pick<Frame, 'width' | 'height' | 'at'>;
type Settling = object;

interface Addon {
  label(nodes: Item[]): string[];
  find(nodes: Item[], query: string, press: boolean, entered: number[]): Found[];
  rivals(nodes: Item[], query: string, found: Found[], fill: boolean, off: boolean, dialogs: number[]): number[];
  best(nodes: Item[], indexes: number[]): number;
  near(nodes: Item[], candidates: number[], anchors: number[]): { index: number; count: number };
  took(nodes: Item[], query: string, index: number, count: number, always: boolean): string | null;
  line(node: Item, name: string, ox: number, oy: number): string;
  norm(text: string): string;
  blobs(frame: Picture, data: Buffer, region: Rect, color: string, tolerance: number, min: number): Blob[] | null;
  moving(a: Picture, first: Buffer, b: Picture, second: Buffer, c: Picture, third: Buffer, age: number): Moving[];
  sample(frame: Picture, data: Buffer, area: Rect): Uint8Array;
  differ(a: Buffer, b: Buffer): number;
  tiles(frame: Picture, data: Buffer, area: Rect): Uint8Array;
  settleStart(now: number): Settling;
  settleStep(state: Settling, tiles: Buffer, now: number, lastInput: number): boolean;
  settleEnd(state: Settling): void;
  written(query: string, lines: string[]): number[];
}

function item({ rect, autoId, ...node }: Node): Item {
  return { ...node, ...rect, ident: autoId };
}

function bytes(view: Uint8Array): Buffer {
  return Buffer.from(view.buffer, view.byteOffset, view.byteLength);
}

/** Each synchronous runner owns its own handle table. Native states never leave that runner. */
export function nativeJudge(file = join(__dirname, '../documents/native', `computer-judge-${process.platform}-${process.arch}.node`)): Judge {
  const path = resolve(file);
  const api: Addon = createRequire(path)(path);
  const states = new Map<number, Settling>();
  let next = 1;
  function state(id: number): Settling {
    const value = states.get(id);
    if (!value) throw new RangeError('Invalid settle state');
    return value;
  }

  return {
    label: nodes => api.label(nodes.map(item)),
    find: (nodes, query, press, entered) => api.find(nodes.map(item), query, press, entered),
    rivals: (nodes, query, found, fill, off, dialogs) => api.rivals(nodes.map(item), query, found, fill, off, dialogs),
    best: (nodes, indexes) => api.best(nodes.map(item), indexes),
    near: (nodes, candidates, anchors) => api.near(nodes.map(item), candidates, anchors),
    took: (nodes, query, index, count, always) => api.took(nodes.map(item), query, index, count, always),
    line: (node, name, origin) => api.line(item(node), name, origin.x, origin.y),
    norm: text => api.norm(text),
    blobs(frame, region, color, tolerance, min) {
      const area = region ?? { x: 0, y: 0, w: frame.width, h: frame.height };
      return api.blobs(frame, bytes(frame.data), area, color, tolerance, min);
    },
    moving: (a, b, c, age) => api.moving(a, bytes(a.data), b, bytes(b.data), c, bytes(c.data), age),
    sample: (frame, area) => api.sample(frame, bytes(frame.data), area),
    differ: (a, b) => api.differ(bytes(a), bytes(b)),
    tiles: (frame, area) => api.tiles(frame, bytes(frame.data), area),
    settleStart(now) {
      const id = next++;
      states.set(id, api.settleStart(now));
      return id;
    },
    settleStep: (id, tiles, now, lastInput) => api.settleStep(state(id), bytes(tiles), now, lastInput),
    settleEnd(id) {
      api.settleEnd(state(id));
      states.delete(id);
    },
    written: (query, lines) => api.written(query, lines.map(line => line.text)).map(i => lines[i]),
  };
}
