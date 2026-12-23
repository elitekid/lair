import { open, type FileHandle } from 'node:fs/promises';
import { extname } from 'node:path';
import type { Attachment } from '../shared/contracts';
import type { EngineId } from '../shared/core-types';
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { clipNotice } from './clip-notice';

export interface EngineImageInput {
  /** Lowercase extension including the dot mapped to MIME type. */
  types: Readonly<Record<string, string>>;
  /** Inclusive byte limit per original image. */
  maxBytes: number;
  /** Total image byte limit per request. Omit to skip checking. */
  maxTotal?: number;
  /** Image count limit per request. Omit to skip checking. */
  maxCount?: number;
  /** Path-only delivery precludes resized copies. */
  byPath?: true;
  /** Confirmed to always deliver images to the model. Only these engines skip image OCR. */
  sureVision?: true;
}

const PNG_JPEG_WEBP_GIF: Readonly<Record<string, string>> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const PNG_JPEG: Readonly<Record<string, string>> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

/**
 * Image input limits by engine. agy sends paths for read_file.
 * - claude limits originals individually and per request. Allow for base64 expansion within the 5 MB per-image API limit.
 * - codex allows 20 MiB per image without total size or count checks.
 * - kiro allows 10 images per request, strictly under 10 MB each, hence 9_999_999 (https://kiro.dev/docs/cli/chat/images/).
 * - opencode allows 20 MiB per image and 20 MiB total (https://dev.opencode.ai/v2/docs/attachments/).
 * - qwen and grok use conservative estimates because official limits were unavailable.
 * sureVision includes only claude, codex and agy, which always send images without negotiation. Shared ACP and Grok require initialize promptCapabilities.image and allow provider and model selection, so delivery cannot be guaranteed in advance.
 */
export const ENGINE_IMAGE_INPUT: Partial<Record<EngineId, EngineImageInput>> = {
  claude: { types: PNG_JPEG_WEBP_GIF, maxBytes: 3_700_000, maxTotal: 15_000_000, sureVision: true },
  agy: { types: PNG_JPEG_WEBP_GIF, maxBytes: Number.MAX_SAFE_INTEGER, byPath: true, sureVision: true },
  codex: { types: PNG_JPEG_WEBP_GIF, maxBytes: 20 * 1024 * 1024, byPath: true, sureVision: true },
  kiro: { types: PNG_JPEG_WEBP_GIF, maxBytes: 9_999_999, maxCount: 10 },
  opencode: { types: PNG_JPEG_WEBP_GIF, maxBytes: 20 * 1024 * 1024, maxTotal: 20 * 1024 * 1024 },
  qwen: { types: PNG_JPEG, maxBytes: 5_000_000, maxTotal: 20_000_000 },
  grok: { types: PNG_JPEG, maxBytes: 5_000_000, maxTotal: 20_000_000 },
};

/** Attachment list appended after the text. Empty when there are no attachments. */
export function attachmentNotice(attachments: Attachment[], language: InstructionLanguage): string {
  if (!attachments.length) return '';
  const text = engineText(ENGINE_TEXT.attachments, language);
  const listOf = (items: Attachment[]) => JSON.stringify(items.map(({ name, path, mode }) => ({ name, path, mode })));
  const user = attachments.filter(item => item.origin !== 'ai');
  const ai = attachments.filter(item => item.origin === 'ai');
  const base = (user.length ? text.notice + listOf(user) : '') + (ai.length ? text.noticeAi + listOf(ai) : '');
  // Add video frame times and types here because the user's text lacks them.
  const clips = clipNotice(attachments, language);
  return clips ? `${base}\n\n${clips}` : base;
}

/** Accept a filename as an image only with an engine limit entry and a supported extension. */
export function takesImage(engine: EngineId, name: string): boolean {
  const limit = ENGINE_IMAGE_INPUT[engine];
  return !!limit && extname(name).toLowerCase() in limit.types;
}

/** Skip OCR only if the engine guarantees delivery (sureVision) and accepts this filename as an image. */
export function skipsOcr(engine: EngineId, name: string): boolean {
  return ENGINE_IMAGE_INPUT[engine]?.sureVision === true && takesImage(engine, name);
}

/** Build ACP session/prompt image blocks. Skip missing limits, read failures and oversized inputs. Use resized copies directly when available without reading files. */
export async function acpImageBlocks(engine: EngineId, attachments: Attachment[], signal?: AbortSignal, copies?: ReadonlyMap<string, Buffer>): Promise<Array<{ type: 'image'; mimeType: string; data: string }>> {
  const limit = ENGINE_IMAGE_INPUT[engine];
  const blocks: Array<{ type: 'image'; mimeType: string; data: string }> = [];
  if (!limit) return blocks;
  let total = 0;
  for (const file of attachments) {
    if (signal?.aborted) return blocks;
    if (limit.maxCount !== undefined && blocks.length >= limit.maxCount) break;
    const mimeType = limit.types[extname(file.name).toLowerCase()];
    const copy = copies?.get(file.id);
    const length = copy ? copy.length : file.size;
    if (!mimeType || length > limit.maxBytes) continue;
    if (limit.maxTotal !== undefined && total + length > limit.maxTotal) continue;
    if (copy) { total += copy.length; blocks.push({ type: 'image', mimeType, data: copy.toString('base64') }); continue; }
    let handle: FileHandle | undefined;
    try {
      handle = await open(file.path, 'r');
      const { size } = await handle.stat();
      if (size > limit.maxBytes) continue;
      // Read at most the limit plus one byte to bound memory even if the file grows.
      const buffer = Buffer.alloc(Math.min(size, limit.maxBytes) + 1);
      let read = 0;
      while (read < buffer.length) {
        const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      // A full buffer (stat size plus one) means growth during reading. Skip the truncated image.
      if (read > size || read > limit.maxBytes) continue;
      if (limit.maxTotal !== undefined && total + read > limit.maxTotal) continue;
      total += read;
      blocks.push({ type: 'image', mimeType, data: buffer.subarray(0, read).toString('base64') });
    } catch { /* Report only via the path hint. */ } finally { await handle?.close().catch(() => undefined); }
  }
  return blocks;
}
