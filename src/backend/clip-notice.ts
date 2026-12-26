import type { Attachment } from '../shared/contracts';
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { keptPath } from './path-compare';

/** Format as 0:03.2 with tenths of a second. */
export function stamp(ms: number): string {
  const tenths = Math.max(0, Math.round(ms / 100));
  const minutes = Math.floor(tenths / 600);
  return `${minutes}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`;
}

type SceneAttachment = Attachment & { scene: NonNullable<Attachment['scene']> };
type SheetAttachment = Attachment & { sheet: NonNullable<Attachment['sheet']> };
interface ClipEntry { frames: SceneAttachment[]; sheets: SheetAttachment[] }

/**
 * Describe frame times and types by clipId in first appearance order, sorting frames by time within each group.
 * Join headers and frame lines with newlines. Ignore attachments without frames and return empty text if none qualify.
 * For contact sheets sent to the engine, include a header, cell descriptions, source video and instructions for extracting more frames.
 */
export function clipNotice(attachments: Attachment[], language: InstructionLanguage, home?: string): string {
  const clips = new Map<string, ClipEntry>();
  for (const file of attachments) {
    const clipId = file.scene?.clipId ?? file.sheet?.clipId;
    if (clipId === undefined) continue;
    let entry = clips.get(clipId);
    if (!entry) { entry = { frames: [], sheets: [] }; clips.set(clipId, entry); }
    if (file.scene) entry.frames.push(file as SceneAttachment);
    else entry.sheets.push(file as SheetAttachment);
  }
  if (!clips.size) return '';
  const text = engineText(ENGINE_TEXT.attachments, language);
  return [...clips.values()].map(entry => {
    if (entry.sheets.length) {
      const sheets = [...entry.sheets].sort((a, b) => a.sheet.cells[0]!.number - b.sheet.cells[0]!.number);
      const cells = sheets.flatMap(sheet => sheet.sheet.cells);
      const first = sheets[0]!.sheet;
      const video = sheets.find(sheet => sheet.sheet.video)?.sheet.video;
      const cardId = sheets.find(sheet => sheet.sheet.cardId)?.sheet.cardId;
      return [
        text.sheetHeader((first.durationMs / 1000).toFixed(1), cells.length, sheets.length),
        ...cells.map(cell => text.sheetCell(cell.number, stamp(cell.ms), text.kinds[cell.kind], cell.path)),
        ...(video ? [text.sheetVideo(video)] : []),
        ...(cardId ? [text.sheetMore(cardId)] : []),
        text.sheetSmallText,
      ].join('\n');
    }
    const frames = [...entry.frames].sort((a, b) => a.scene.ms - b.scene.ms);
    // Include the source path and extraction instructions even when sheet creation fails or handoff uses individual frames.
    const video = frames.find(frame => frame.scene.video)?.scene.video;
    const cardId = frames.find(frame => frame.scene.cardId)?.scene.cardId;
    return [
      text.clipHeader((frames[0]!.scene.durationMs / 1000).toFixed(1), frames.length),
      ...frames.map(frame => `${stamp(frame.scene.ms)} ${frame.name} ${text.kinds[frame.scene.kind]}`),
      ...(video ? [text.sheetVideo(keptPath(video, home, 'boards', 3))] : []),
      ...(cardId ? [text.sheetMore(cardId)] : []),
    ].join('\n');
  }).join('\n');
}
