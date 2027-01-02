// Fit attachments to engine limits. Skip OCR only for images actually delivered through engines guaranteed to reach the model (sureVision).
// For other engines send copies and retain OCR. Keep resized copies only in memory via EngineInput.imageCopies.
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import type { Activity, Attachment, EngineId, Session, Turn } from '../shared/contracts';
import { wire } from '../shared/i18n/wire';
import { sheetAttachments } from './clip-sheets';
import { ACTIVITY_LIMIT } from './engine-contract';
import { ENGINE_IMAGE_INPUT, takesImage } from './engine-images';
import { activityList, countDroppedActivity, pushActivity } from './turn-state';

/** delivered contains attachments sent as images that can skip OCR. Only sureVision engines populate it. */
export interface ImageFit { delivered: Set<string>; copies: Map<string, Buffer>; unsent: Attachment[] }

/** Overall resizing deadline in milliseconds. */
const SHRINK_DEADLINE_MS = 20_000;

/**
 * Choose image delivery within engine limits. Engines without image input return an empty result without notices.
 * Resize oversized images first. If still over the total limit, resize remaining originals largest first only as needed.
 * Resize only JPEGs and skip byPath engines. Use copies only when smaller than originals.
 */
export async function fitImages(engine: EngineId, files: Attachment[], shrink?: (file: Attachment) => Promise<Buffer | undefined>): Promise<ImageFit> {
  const fit: ImageFit = { delivered: new Set(), copies: new Map(), unsent: [] };
  const limit = ENGINE_IMAGE_INPUT[engine];
  if (!limit) return fit;
  const images = files.filter(file => takesImage(engine, file.name));
  const sizes = new Map(images.map(file => [file.id, file.size]));
  const tried = new Set<string>();
  const shrinkable = (file: Attachment) => Boolean(shrink) && !limit.byPath && ['.jpg', '.jpeg'].includes(extname(file.name).toLowerCase());
  const reduce = async (file: Attachment): Promise<void> => {
    tried.add(file.id);
    const copy = await shrink!(file).catch(() => undefined);
    if (copy && copy.length < sizes.get(file.id)!) { fit.copies.set(file.id, copy); sizes.set(file.id, copy.length); }
  };
  for (const file of images) if (sizes.get(file.id)! > limit.maxBytes && shrinkable(file) && !tried.has(file.id)) await reduce(file);
  if (limit.maxTotal !== undefined) {
    const total = () => images.reduce((sum, file) => sum + (sizes.get(file.id)! <= limit.maxBytes ? sizes.get(file.id)! : 0), 0);
    while (total() > limit.maxTotal) {
      const next = images.filter(file => !tried.has(file.id) && shrinkable(file) && sizes.get(file.id)! <= limit.maxBytes)
        .sort((a, b) => sizes.get(b.id)! - sizes.get(a.id)!)[0];
      if (!next) break;
      await reduce(next);
    }
  }
  // Pack in attachment order using the same rules as acpImageBlocks and readImageBlocks.
  let count = 0, total = 0;
  for (const file of images) {
    const size = sizes.get(file.id)!;
    if (size > limit.maxBytes || (limit.maxCount !== undefined && count >= limit.maxCount) || (limit.maxTotal !== undefined && total + size > limit.maxTotal)) { fit.unsent.push(file); continue; }
    count += 1; total += size; fit.delivered.add(file.id);
  }
  // Release unused copies of images that did not fit.
  for (const file of fit.unsent) fit.copies.delete(file.id);
  return fit;
}

/** Use the larger of measured and recorded sizes to account for discrepancies. Exclude unmeasurable images and let the reader report failures. */
async function withRealSizes(engine: EngineId, files: Attachment[]): Promise<Attachment[]> {
  const checked = await Promise.all(files.map(async (file): Promise<Attachment | undefined> => {
    if (!takesImage(engine, file.name)) return file;
    try { return { ...file, size: Math.max(file.size, (await stat(file.path)).size) }; } catch { return undefined; }
  }));
  return checked.filter((file): file is Attachment => file !== undefined);
}

/** Append a progress entry for images that could not be sent as images. Return true if any. */
export function noteUnsentImages(turn: Turn, unsent: Attachment[]): boolean {
  if (!unsent.length) return false;
  const list = activityList(turn);
  if (list.length >= ACTIVITY_LIMIT) { countDroppedActivity(turn); return false; }
  const names = unsent.map(file => file.name).join(', ');
  const startedAt = new Date().toISOString();
  const line: Activity = { id: `imagefit:${turn.id}:${list.length}`, kind: 'notice', status: 'completed', startedAt, completedAt: startedAt,
    title: /* i18n-keep: Korean fallback for views unable to resolve titleI18n */ `그림 ${unsent.length}장은 엔진 한도를 넘어 그림으로 보내지 못했습니다: ${names}`, titleI18n: wire('wireWork.imageFit.unsent', { n: unsent.length, names }) };
  pushActivity(list, line);
  return true;
}

/** For steer, check limits without resizing. Return true if a notice was added for unsent images. */
export async function noteSteerImages(turn: Turn, engine: EngineId, attachments: Attachment[], home: string | undefined): Promise<boolean> {
  // Check the list sent to the engine, including for steer, with video frames replaced by contact sheets.
  const sent = await sheetAttachments(attachments, home) ?? attachments;
  return noteUnsentImages(turn, (await fitImages(engine, await withRealSizes(engine, sent))).unsent);
}

export interface TurnImageDeps {
  shrinkImage(path: string, signal?: AbortSignal): Promise<Buffer | undefined>;
  priorAttachments(): Promise<Attachment[]>;
  copyHome: string | undefined;
  setFit(fit: ImageFit): void;
}

/** Fit one request's images to engine limits and pass results to the run entry. */
export async function fitTurnImages(deps: TurnImageDeps, session: Session, turn: Turn, signal: AbortSignal): Promise<void> {
  const engine = turn.execution?.engine;
  if (!engine || !ENGINE_IMAGE_INPUT[engine]) return;
  const prior = session.temporary ? await deps.priorAttachments().catch(() => [] as Attachment[]) : [];
  // Use the actual engine list (cached contact sheets for video frames) for checks, resized copies and delivery records. Preserve stored turn.attachments.
  // OCR independently reads individual original frames for better text recognition than contact sheets.
  const stored = [...(turn.attachments ?? []), ...prior];
  const files = await sheetAttachments(stored, deps.copyHome) ?? stored;
  if (!files.some(file => takesImage(engine, file.name))) return;
  const limited = AbortSignal.any([signal, AbortSignal.timeout(SHRINK_DEADLINE_MS)]);
  const fit = await fitImages(engine, await withRealSizes(engine, files), file => deps.shrinkImage(file.path, limited).catch(() => undefined));
  // Retain OCR unless image delivery to the model is confirmed.
  if (!ENGINE_IMAGE_INPUT[engine]!.sureVision) fit.delivered.clear();
  deps.setFit(fit);
  noteUnsentImages(turn, fit.unsent);
}
