// Compose one to four JPEG frames into a single 2×2 JPEG contact sheet.
// This pure function takes bytes without reading files. Keep costly JPEG decoding and encoding off the backend main thread by calling it only in clip-sheet-worker.ts.
import { reader } from './native';
import { decode, encode } from 'jpeg-js';
import { BOARD_CLIP_SHEET_CELLS } from '../shared/board-video';

export const SHEET_WIDTH = 1560;
export const SHEET_HEIGHT = 920;
export const SHEET_MAX_CELLS = BOARD_CLIP_SHEET_CELLS;
const QUALITY = 80;
const CELL_WIDTH = 768;
const CELL_HEIGHT = 432;
const STRIP_HEIGHT = 20;
const COLUMN_X = [8, 784] as const;
const ROW_Y = [8, 468] as const;
const BACKGROUND = [13, 17, 23] as const;
const SCALE = 2;
const GLYPH_WIDTH = 5;
const GLYPH_HEIGHT = 7;
const GLYPH_ADVANCE = (GLYPH_WIDTH + 1) * SCALE;

export interface SheetCellInput {
  /** JPEG frame bytes */
  jpeg: Uint8Array;
  /** One-based cell number */
  number: number;
  /** Timestamp strip label ("0:12.4") */
  label: string;
}

/** 5×7 bitmap font with five bits per row, high bit on the left. Covers only digits, ':' and '.'. */
const FONT: Readonly<Record<string, readonly number[]>> = {
  '0': [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  '1': [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  '2': [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
  '3': [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
  '4': [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  '5': [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  '6': [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  '7': [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  '8': [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  '9': [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
  ':': [0b00000, 0b00100, 0b00100, 0b00000, 0b00100, 0b00100, 0b00000],
  '.': [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100],
};

function textWidth(text: string): number {
  return text.length * GLYPH_ADVANCE - SCALE;
}

/** Fit and center the image using area averaging. Preserve its aspect ratio and leave unused space in the background color. */
function fit(width: number, height: number, left: number, top: number) {
  const ratio = Math.min(CELL_WIDTH / width, CELL_HEIGHT / height);
  const outWidth = Math.max(1, Math.min(CELL_WIDTH, Math.round(width * ratio)));
  const outHeight = Math.max(1, Math.min(CELL_HEIGHT, Math.round(height * ratio)));
  const originX = left + Math.floor((CELL_WIDTH - outWidth) / 2);
  const originY = top + Math.floor((CELL_HEIGHT - outHeight) / 2);
  return { x: originX, y: originY, w: outWidth, h: outHeight };
}

/** Encode a JPEG sheet from one to four JPEG frames. Throw on invalid cell counts or decoding failure. */
export function renderClipSheet(cells: readonly SheetCellInput[]): Buffer {
  if (cells.length < 1 || cells.length > SHEET_MAX_CELLS) throw new Error(`장면 버전 칸은 1~${SHEET_MAX_CELLS}개여야 합니다(받은 개수: ${cells.length}개).`);
  const glyphs = (text: string) => Buffer.from(Array.from(text).flatMap(c => FONT[c] ?? Array<number>(GLYPH_HEIGHT).fill(0)));
  const data = reader.clipSheet(SHEET_WIDTH, SHEET_HEIGHT, Buffer.from(BACKGROUND), cells.length, index => {
    const cell = cells[index];
    const left = COLUMN_X[index % 2]!;
    const top = ROW_Y[Math.floor(index / 2)]!;
    const { data, width, height } = decode(cell.jpeg, { useTArray: true, formatAsRGBA: true });
    if (!(width > 0 && height > 0)) throw new Error('장면 사진 크기를 읽지 못했습니다.');
    const strip = top + CELL_HEIGHT;
    const number = String(cell.number);
    return {
      ...fit(width, height, left, top), sw: width, sh: height, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength),
      strips: [
        { left, top: strip, w: CELL_WIDTH, h: STRIP_HEIGHT, x: left + Math.floor((CELL_WIDTH - textWidth(cell.label)) / 2),
          y: strip + Math.floor((STRIP_HEIGHT - GLYPH_HEIGHT * SCALE) / 2), glyphs: glyphs(cell.label) },
        { left, top, w: textWidth(number) + 8, h: GLYPH_HEIGHT * SCALE + 8, x: left + 4, y: top + 4, glyphs: glyphs(number) },
      ],
    };
  });
  return Buffer.from(encode({ data, width: SHEET_WIDTH, height: SHEET_HEIGHT }, QUALITY).data);
}
