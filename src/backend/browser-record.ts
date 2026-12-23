import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Session, Turn } from '../shared/contracts';
import { uiLanguage, type UiLanguage } from '../shared/i18n/core';
import { wire, WireError } from '../shared/i18n/wire';
import { CAPTURE_ID, buildRecordHtml, evidenceFolder } from './browser-tools';

/** For workspace saves and downloads, require an existing chat and request with recorded actions. */
export function browserRecordTurn(session: Session | undefined, turnId: unknown): { session: Session; turn: Turn } {
  const turn = session?.turns.find(item => item.id === turnId);
  if (!session || !turn) throw new WireError(wire('wireWork.export.turnMissing'), '대화를 찾을 수 없어.');
  if (!turn.browser?.steps?.length) throw new WireError(wire('wireWork.export.browserRecordMissing'), '남긴 동작 기록이 없어.');
  return { session, turn };
}

/** Build the filename from request time without reading images. Shared by the download prompt and file preparation. */
export function browserRecordName(turn: Turn): string {
  const at = new Date(turn.createdAt);
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp = Number.isNaN(at.getTime()) ? 'record'
    : `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return `browser-record-${stamp}.html`;
}

/**
 * Prepare a browser action record for export.
 * Read evidence images and build HTML bytes and a filename. The caller saves the file.
 * language is the exporter's display language and defaults to the app's current uiLanguage.
 */
export async function browserRecordFile(deps: { directory: string; language?: UiLanguage }, sessionId: string, turn: Turn): Promise<{ name: string; bytes: Buffer }> {
  const steps = turn.browser?.steps ?? [];
  const evidence = evidenceFolder(deps.directory, sessionId, turn.id);
  const html = await buildRecordHtml(steps, turn.browser?.stepsDropped ?? 0, async id => CAPTURE_ID.test(id) ? await readFile(join(evidence, `${id}.jpg`)).catch(() => undefined) : undefined, deps.language ?? uiLanguage());
  const bytes = Buffer.from(html, 'utf8');
  return { name: browserRecordName(turn), bytes };
}
