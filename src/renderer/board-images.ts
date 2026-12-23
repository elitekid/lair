// Capture board image helpers. Use createImageBitmap and OffscreenCanvas for decoding and encoding to avoid blocking the main thread for long.
// Create nothing at module scope. Work only when called by the board panel.
import { BOARD_IMAGE_MAX_BYTES, BOARD_IMAGE_MAX_PIXELS, BOARD_IMAGE_MAX_SIDE, BOARD_THUMB_MAX_BYTES, BOARD_THUMB_SIDE } from '../shared/contracts.js';

/** Board PNG original and WebP thumbnail pair. See BoardImageInput in contracts.ts for URL and size requirements. */
export interface PreparedImage { original: Uint8Array; thumb: Uint8Array | null; pxW: number; pxH: number }

export class BoardImageError extends Error {
  constructor(readonly reason: 'too-big' | 'decode', message: string) { super(message); }
}

/** Maximum top-edge difference within a row. */
const ROW_GAP = 40;
/** Maximum long side for composites and reduced images. */
export const MERGE_MAX_SIDE = 4096;
const WEBP_QUALITY = 0.8;
/** Target byte size just below the engine's 20 MiB attachment limit. */
const SHRINK_TARGET_BYTES = 19 * 1024 * 1024;

export const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

function canvasOf(width: number, height: number): OffscreenCanvas {
  if (typeof OffscreenCanvas === 'undefined') throw new BoardImageError('decode', 'OffscreenCanvas unavailable');
  return new OffscreenCanvas(width, height);
}

async function encode(canvas: OffscreenCanvas, type: 'image/png' | 'image/webp'): Promise<Uint8Array> {
  const blob = await canvas.convertToBlob(type === 'image/webp' ? { type, quality: WEBP_QUALITY } : { type });
  return new Uint8Array(await blob.arrayBuffer());
}

/** Convert an image Blob to a board PNG and WebP thumbnail. Throw BoardImageError('too-big') above the limit. */
export async function prepareBoardImage(blob: Blob, withThumb = true): Promise<PreparedImage> {
  // Reject oversized PNGs before decoding. Check other formats below because conversion to PNG changes their size.
  if (blob.type === 'image/png' && blob.size > BOARD_IMAGE_MAX_BYTES) throw new BoardImageError('too-big', 'bytes');
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(blob); }
  catch { throw new BoardImageError('decode', 'decode'); }
  try {
    const pxW = bitmap.width;
    const pxH = bitmap.height;
    if (!pxW || !pxH) throw new BoardImageError('decode', 'empty');
    if (pxW > BOARD_IMAGE_MAX_SIDE || pxH > BOARD_IMAGE_MAX_SIDE || pxW * pxH > BOARD_IMAGE_MAX_PIXELS) throw new BoardImageError('too-big', 'pixels');
    let original: Uint8Array;
    if (blob.type === 'image/png') original = new Uint8Array(await blob.arrayBuffer());
    else {
      const canvas = canvasOf(pxW, pxH);
      canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
      original = await encode(canvas, 'image/png');
    }
    if (original.byteLength > BOARD_IMAGE_MAX_BYTES) throw new BoardImageError('too-big', 'bytes');
    let thumb: Uint8Array | null = null;
    const long = Math.max(pxW, pxH);
    // Use the original directly for images smaller than a thumbnail and skip thumbnail generation.
    if (withThumb && long > BOARD_THUMB_SIDE) {
      const scale = BOARD_THUMB_SIDE / long;
      const w = Math.max(1, Math.round(pxW * scale));
      const h = Math.max(1, Math.round(pxH * scale));
      const small = await createImageBitmap(blob, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
      try {
        const canvas = canvasOf(w, h);
        canvas.getContext('2d')!.drawImage(small, 0, 0);
        const bytes = await encode(canvas, 'image/webp');
        thumb = bytes.byteLength <= BOARD_THUMB_MAX_BYTES ? bytes : null;
      } finally { small.close(); }
    }
    return { original, thumb, pxW, pxH };
  } finally { bitmap.close(); }
}

/**
 * Read an oversized board original by URL and reduce it to a PNG with a long side up to 4096px, then 3072 or 2048 if still too large.
 * The card already has the original pixel dimensions pxW and pxH, so skip decoding to measure them.
 */
export async function shrinkOriginal(url: string, pxW: number, pxH: number): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  let last: Uint8Array | null = null;
  for (const side of [MERGE_MAX_SIDE, 3072, 2048]) {
    const scale = Math.min(1, side / Math.max(pxW, pxH, 1));
    const w = Math.max(1, Math.round(pxW * scale));
    const h = Math.max(1, Math.round(pxH * scale));
    const bitmap = await createImageBitmap(blob, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
    try {
      const canvas = canvasOf(w, h);
      canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
      last = await encode(canvas, 'image/png');
    } finally { bitmap.close(); }
    if (last.byteLength <= SHRINK_TARGET_BYTES) break;
  }
  return last!;
}

/**
 * For cards without thumbnails, make a WebP with long side at most BOARD_THUMB_SIDE from the decoded original <img> or cached Blob. Decode only once with a sized createImageBitmap.
 * Throw if the result exceeds BOARD_THUMB_MAX_BYTES.
 */
export async function thumbFromOriginal(image: HTMLImageElement | Blob, pxW: number, pxH: number): Promise<Uint8Array> {
  const scale = Math.min(1, BOARD_THUMB_SIDE / Math.max(pxW, pxH, 1));
  const w = Math.max(1, Math.round(pxW * scale));
  const h = Math.max(1, Math.round(pxH * scale));
  const bitmap = await createImageBitmap(image, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
  try {
    const canvas = canvasOf(w, h);
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
    const bytes = await encode(canvas, 'image/webp');
    if (bytes.byteLength > BOARD_THUMB_MAX_BYTES) throw new BoardImageError('too-big', 'thumb');
    return bytes;
  } finally { bitmap.close(); }
}

/** Read top to bottom, treating top edges within 40px as one row read left to right. */
export function readingOrder<T extends { x: number; y: number }>(items: readonly T[]): T[] {
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: T[][] = [];
  for (const item of sorted) {
    const row = rows[rows.length - 1];
    if (row && item.y - row[0].y <= ROW_GAP) row.push(item); else rows.push([item]);
  }
  return rows.flatMap(row => row.sort((a, b) => a.x - b.x));
}

export interface MergeCard { kind: 'image' | 'text'; x: number; y: number; w: number; h: number; z: number; text: string; url: string }

/** Wrap text cards at the word or character exceeding the width, preserving paragraphs. */
function wrapLines(ctx: OffscreenCanvasRenderingContext2D, text: string, width: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const char of paragraph) {
      const next = line + char;
      if (line && ctx.measureText(next).width > width) { out.push(line); line = char; } else line = next;
    }
    out.push(line);
  }
  return out;
}

/** Render selected cards in place as one PNG with a long side up to 4096px. Draw text cards as text on white boxes. */
export async function mergeCards(cards: readonly MergeCard[]): Promise<Uint8Array> {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const card of cards) {
    left = Math.min(left, card.x); top = Math.min(top, card.y);
    right = Math.max(right, card.x + card.w); bottom = Math.max(bottom, card.y + card.h);
  }
  const width = Math.max(1, right - left);
  const height = Math.max(1, bottom - top);
  const scale = Math.min(2, MERGE_MAX_SIDE / Math.max(width, height));
  const canvas = canvasOf(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (const card of [...cards].sort((a, b) => a.z - b.z)) {
    const x = (card.x - left) * scale;
    const y = (card.y - top) * scale;
    const w = card.w * scale;
    const h = card.h * scale;
    if (card.kind === 'image') {
      const response = await fetch(card.url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bitmap = await createImageBitmap(await response.blob(), { resizeWidth: Math.max(1, Math.round(w)), resizeHeight: Math.max(1, Math.round(h)), resizeQuality: 'high' });
      try { ctx.drawImage(bitmap, x, y, w, h); } finally { bitmap.close(); }
      continue;
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = '#d0d0d0';
    ctx.lineWidth = Math.max(1, scale);
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    const pad = 8 * scale;
    const size = 14 * scale;
    ctx.font = `${size}px system-ui, sans-serif`;
    ctx.fillStyle = '#111111';
    ctx.textBaseline = 'top';
    let lineY = y + pad;
    for (const line of wrapLines(ctx, card.text, w - pad * 2)) {
      if (lineY + size > y + h - pad / 2) break;
      ctx.fillText(line, x + pad, lineY);
      lineY += size * 1.45;
    }
  }
  return encode(canvas, 'image/png');
}
