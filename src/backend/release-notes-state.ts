// Read, validate and snapshot viewed release note versions. store.ts persists them in app settings.
import type { ReleaseNotesView } from '../shared/requests/release-notes';

/** Stored fields matching store.ts AppSettings.releaseNotes. */
export interface ReleaseNotesSetting { seen?: string; showAfterUpdate?: boolean }

/** Viewed version format x.y.z with integer components. */
export const RELEASE_VERSION_PATTERN = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Read only releaseNotes. Accept only '' (fresh install) or x.y.z for seen and only false for showAfterUpdate. Discard invalid fields. */
export function readReleaseNotesSetting(value: unknown): { releaseNotes?: ReleaseNotesSetting } {
  if (!isRecord(value)) return {};
  const seen = typeof value.seen === 'string' && (value.seen === '' || RELEASE_VERSION_PATTERN.test(value.seen)) ? value.seen : undefined;
  const off = value.showAfterUpdate === false;
  if (seen === undefined && !off) return {};
  return { releaseNotes: { ...(seen !== undefined ? { seen } : {}), ...(off ? { showAfterUpdate: false } : {}) } };
}

/** Snapshot fields. Default seen to null when absent and show notes unless previously disabled. */
export function releaseNotesView(value: ReleaseNotesSetting | undefined): ReleaseNotesView {
  return { seen: value?.seen ?? null, showAfterUpdate: value?.showAfterUpdate !== false };
}
