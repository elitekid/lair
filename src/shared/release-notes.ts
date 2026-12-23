// Release note types and sort order by version.

export type ReleaseNoteKind = 'notice' | 'new' | 'improved' | 'fixed';

export interface ReleaseNoteItem {
  kind: ReleaseNoteKind;
  ko: string;
  en: string;
}

/** Finalized release notes in authoritative storage order. */
export interface ReleaseNotesVersion {
  version: string;
  date: string;
  items: ReleaseNoteItem[];
}

/** changes in the update payload covers the next release only. */
export interface ReleaseChanges {
  version: string;
  items: ReleaseNoteItem[];
}

/** UI grouping order from notices to new features, improvements and fixes. */
export const RELEASE_NOTE_KIND_ORDER: readonly ReleaseNoteKind[] = ['notice', 'new', 'improved', 'fixed'];
