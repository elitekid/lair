// Single source for capture board clip constants, types and variants. Keep only data and types here.
import type { SCENE_KINDS } from './schedule-lists';
export const BOARD_CLIP_MAX_MS = 600_000;
export const BOARD_CLIP_MIN_MS = 1_000;
/** Minimum region side in screen pixels shared by src/capture/overlay.ts and AI region validation in src/desktop/capture-target.ts. */
export const CAPTURE_MIN_SELECTION = 4;
export const BOARD_CLIP_FPS = 10;
export const BOARD_CLIP_MAX_SIDE = 1920;
export const BOARD_CLIP_BITS = 1_000_000;
export const BOARD_CLIP_CODECS = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'] as const;
export const BOARD_CLIP_FRAMES = 8;
/** Frames per contact sheet shared by backend pagination and rendering. */
export const BOARD_CLIP_SHEET_CELLS = 4;
export const BOARD_CLIP_FRAME_MAX_BYTES = 1024 * 1024;
export const BOARD_CLIP_VIDEO_MAX_BYTES = 120 * 1024 * 1024;
export const BOARD_CLIP_VIDEO_STOP_BYTES = 110 * 1024 * 1024;
export const BOARD_CLIP_HEADER_MAX_BYTES = 64 * 1024;
export const BOARD_CLIP_BUNDLE_MAX_BYTES = 140 * 1024 * 1024;
export type BoardClipMime = 'video/webm' | 'video/mp4';
export type BoardClipFrameKind = (typeof SCENE_KINDS)[number];
export interface BoardClipFrame { ms: number; kind: BoardClipFrameKind; score: number; bytes: number }
export interface BoardClipInfo { mime: BoardClipMime; durationMs: number; frames: BoardClipFrame[] }
/** Bundle layout [u32 LE header length][UTF-8 JSON header][WebP poster][JPEG images in header frames order][video]. */
export interface BoardClipHeader { v: 1; mime: BoardClipMime; durationMs: number; pxW: number; pxH: number; source: 'screen' | 'window' | 'display'; posterBytes: number; videoBytes: number; frames: BoardClipFrame[] }
/** URL variants map to file suffixes and MIME types for desktop protocol, remote serving and URL generation. Video variants with stream use range requests and bypass the connected window's in-memory image cache. */
export const BOARD_FILE_VARIANTS = {
  thumb: { suffix: 'thumb.webp', type: 'image/webp' },
  original: { suffix: 'original.png', type: 'image/png' },
  'clip-webm': { suffix: 'clip.webm', type: 'video/webm', stream: true },
  'clip-mp4': { suffix: 'clip.mp4', type: 'video/mp4', stream: true },
  'frame-0': { suffix: 'frame-0.jpg', type: 'image/jpeg' },
  'frame-1': { suffix: 'frame-1.jpg', type: 'image/jpeg' },
  'frame-2': { suffix: 'frame-2.jpg', type: 'image/jpeg' },
  'frame-3': { suffix: 'frame-3.jpg', type: 'image/jpeg' },
  'frame-4': { suffix: 'frame-4.jpg', type: 'image/jpeg' },
  'frame-5': { suffix: 'frame-5.jpg', type: 'image/jpeg' },
  'frame-6': { suffix: 'frame-6.jpg', type: 'image/jpeg' },
  'frame-7': { suffix: 'frame-7.jpg', type: 'image/jpeg' },
} as const;
export type BoardFileVariant = keyof typeof BOARD_FILE_VARIANTS;
