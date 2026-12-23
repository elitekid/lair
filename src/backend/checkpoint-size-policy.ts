// Decide whether checkpoints retain file content or only size and modification time. Show restore guidance once per chat.
import { open } from 'node:fs/promises';
import { extname } from 'node:path';

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** Concurrent edit notices retained in one request's checkpoint. */
export const CROSS_EDIT_LIMIT = 50;

/** Number of chats tracked for one-time guidance. */
const NOTICE_MAX = 2048;
const noticed = new Set<string>();

/** Check whether this is the chat's first restore notice and mark it shown on first use. */
export function takeRestoreNotice(sessionId: string, shownBefore: () => boolean): boolean {
  if (noticed.has(sessionId)) return false;
  if (noticed.size >= NOTICE_MAX) noticed.delete(noticed.values().next().value as string);
  noticed.add(sessionId);
  // After restart, suppress the notice if an earlier request in this chat already recorded it.
  return !shownBefore();
}

const probing = new Map<string, Promise<void>>();

/** Resolve when an ongoing snapshot of the same folder finishes. Concurrent requests start their own deadlines after waiting. */
export function pendingProbe(key: string): Promise<void> | undefined {
  return probing.get(key);
}

/** Register snapshot start. Call the returned function once on completion, including failure. */
export function beginProbe(key: string): () => void {
  if (probing.has(key)) return () => {};
  let finish!: () => void;
  probing.set(key, new Promise<void>(done => { finish = done; }));
  return () => { probing.delete(key); finish(); };
}

const SMALL_BYTES = 2 * 1024 ** 2;
const binaryExtensions = new Set(('mp4 mov mkv webm avi m4v mp3 wav flac m4a ogg aac zip 7z rar tar gz xz dmg iso bz2 zst '
  + 'psd tif tiff raw heic png jpg jpeg gif webp avif safetensors ckpt bin onnx parquet npy exe dll so dylib app').split(' '));
const classified = new Map<string, { stamp: string; binary: boolean }>();

export async function metadataOnly(path: string, bytes: number, stamp: string): Promise<boolean> {
  if (bytes <= SMALL_BYTES) return false;
  if (bytes > MAX_FILE_BYTES || binaryExtensions.has(extname(path).slice(1).toLowerCase())) return true;
  const known = classified.get(path);
  if (known?.stamp === stamp) return known.binary;
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(8192);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const binary = buffer.subarray(0, bytesRead).includes(0);
    if (classified.size >= 20000) classified.delete(classified.keys().next().value!);
    classified.set(path, { stamp, binary });
    return binary;
  } finally { await file.close(); }
}
