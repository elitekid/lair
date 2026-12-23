// Select the current release from notes bundled into the main process by releaseNotesDefine in scripts/build.mjs.
// Connected computers use this entry to display the current version without disk access.
import { requireAssets } from '../assets-native';
import type { ReleaseNotesVersion } from '../../shared/release-notes';

/** Released versions injected by esbuild define, newest first. Default to empty when undefined in development. */
declare const __LAIR_RELEASE_NOTES__: ReleaseNotesVersion[];

/** Find the entry for version or return undefined to omit it from state when absent. */
export function currentReleaseNotes(version: string): ReleaseNotesVersion | undefined {
  if (typeof __LAIR_RELEASE_NOTES__ === 'undefined' || !__LAIR_RELEASE_NOTES__.length) return;
  const notes = __LAIR_RELEASE_NOTES__;
  const index = requireAssets().noteIndex(notes, version);
  return notes[index];
}
