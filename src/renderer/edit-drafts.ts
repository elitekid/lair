// Unsaved edits shared by the diff view and quick editor.
// Keep one draft per absolute working file path to prevent independent edits in two places. Use this list for the quit prompt.

export interface Draft { text: string; version: string; name: string }
interface LiveEditor { abs: string; name: string; dirty(): boolean; find(action: 'open' | 'next' | 'previous'): void; element(): HTMLElement | null }

export const drafts = new Map<string, Draft>();
/** Editors currently in the panel. Changes can show multiple editors, one per file. */
const lives = new Set<LiveEditor>();

/** Register a visible editor. Call the returned function on teardown to unregister. */
export function addLiveEditor(editor: LiveEditor): () => void {
  lives.add(editor);
  return () => { lives.delete(editor); };
}

/** Screen command bufferRev per draft object. All changes replace the object, so identity implies equal text. Reserve version for disk conflicts. */
const draftRevs = new WeakMap<Draft, string>();
let draftSeq = 0;

/** Assign a revision on first access and a different value for each new draft object. Prefix with d to avoid editor revisions of the form number.count. */
export function draftRev(draft: Draft): string {
  let rev = draftRevs.get(draft);
  if (!rev) { rev = `d${++draftSeq}`; draftRevs.set(draft, rev); }
  return rev;
}

/** Whether any open editor, including a diff editor, displays this absolute path. */
export function liveEditorOn(abs: string): boolean {
  for (const live of lives) if (pathWithin(live.abs, abs, false)) return true;
  return false;
}

export function unsavedEditFiles(): string[] {
  const names = [...drafts.values()].map(draft => draft.name);
  for (const live of lives) if (live.dirty() && !drafts.has(live.abs)) names.push(live.name);
  return names;
}

/** Absolute paths with unsaved changes from drafts and open editors */
export function unsavedEditPaths(): string[] {
  const paths = [...drafts.keys()];
  for (const live of lives) if (live.dirty() && !drafts.has(live.abs)) paths.push(live.abs);
  return paths;
}

/** Check whether absolute candidate matches target or falls under it for dir. Normalize separators and ignore case except on Linux. */
export function pathWithin(candidate: string, target: string, dir: boolean): boolean {
  const fold = (path: string) => {
    const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '');
    return window.lair.hostPlatform === 'linux' ? slashed : slashed.toLowerCase();
  };
  const one = fold(candidate);
  const two = fold(target);
  return one === two || (dir && one.startsWith(`${two}/`));
}

/** After renaming, move draft keys from fromAbs (including all descendants for dir) to new paths. Preserve draft text without overwriting it from disk. */
export function moveDrafts(fromAbs: string, toAbs: string, dir: boolean): void {
  const base = fromAbs.replace(/[\\/]+$/, '');
  const target = toAbs.replace(/[\\/]+$/, '');
  for (const [key, draft] of [...drafts]) {
    if (!pathWithin(key, base, dir)) continue;
    const next = target + key.slice(base.length);
    drafts.delete(key);
    drafts.set(next, { ...draft, name: next.slice(Math.max(next.lastIndexOf('/'), next.lastIndexOf('\\')) + 1) });
  }
}

/** Forward app menu search (Cmd+F, Cmd+G, Shift+Cmd+G) to the focused editor. Return true if forwarded. */
export function editorFind(action: 'open' | 'next' | 'previous'): boolean {
  for (const live of lives) {
    const element = live.element();
    if (!element || !element.contains(document.activeElement)) continue;
    live.find(action);
    return true;
  }
  return false;
}
