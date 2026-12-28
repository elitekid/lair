/**
 * Store set and conversation backgrounds together under themes/targets, separate from themes. Keep the last 10 revisions.
 * Bake blur into the saved image and retain the unblurred resized source to avoid CSS filtering at runtime.
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { THEME_FORMAT_VERSION, THEME_LIMITS, THEME_TARGET_KINDS, THEME_TARGETS_FORMAT, type ThemeBackground, type ThemeResult, type ThemeStoreStatus, type ThemeTargetItem, type ThemeTargetKind, type ThemeTargetsFile } from '../../shared/theme-catalog';
import { checkBackgroundFields, isTargetHost, isTargetRef, parseTargetsFile } from '../../logic/theme-values';
import type { ThemeBgPatch } from '../../shared/theme-catalog';
import { requireAssets } from '../assets-native';
import { dirBytes, fitHistory, historyList, historyRevisions, readJson, removeQuiet, removeUnused, reportUnreadable, writeBytes, writeJson } from './files';
import type { ProcessedImage } from './image';

export interface TargetStoreDeps {
  dir: string;
  themesRoot: string;
  now: () => Date;
  /** Resize the long edge to 1600 and encode. Apply blur after resizing when blur > 0. */
  process: (bytes: Uint8Array, options?: { blur?: number }) => Promise<ProcessedImage>;
  /** Measure the stored source when resetting blur to 0. Return undefined if unavailable so checks assume 0–255. */
  measure: (stored: Uint8Array) => Promise<readonly [number, number] | undefined>;
}
export interface TargetLoad { status: ThemeStoreStatus; warnings: string[]; file: ThemeTargetsFile }
const empty = (): ThemeTargetsFile => ({ format: THEME_TARGETS_FORMAT, formatVersion: THEME_FORMAT_VERSION, revision: 0, items: [] });
const same = (a: { host: string; kind: string; id: string }, b: { host: string; kind: string; id: string }): boolean => a.host === b.host && a.kind === b.kind && a.id === b.id;
/** Revision images include the displayed image and unblurred source. */
const used = (file: ThemeTargetsFile): Set<string> =>
  new Set(file.items.flatMap(item => [item.bg.image, item.bg.source]).filter((name): name is string => Boolean(name)));
const validRef = (req: { host: unknown; kind: unknown; id: unknown }): boolean =>
  isTargetHost(req.host) && isTargetRef(req.id) && (THEME_TARGET_KINDS as readonly unknown[]).includes(req.kind);

// Pruv change table indexed by deletion, existing entry, new image and count limit.
const targetChanges = '2243554400001111';

// Inputs in order are new image, blur change, blur enabled, source and current image.
const targetImage = '00000000305534441111222211112222';

export function createTargetStore(deps: TargetStoreDeps) {
  const file = join(deps.dir, 'targets.json');
  const images = join(deps.dir, 'images');
  const history = join(deps.dir, 'history');

  async function load(): Promise<TargetLoad> {
    const read = await readJson(file);
    if (read.status === 'missing') return { status: 'ok', warnings: [], file: empty() };
    if (read.status === 'failed') { reportUnreadable(file); return { status: 'load-failed', warnings: [], file: empty() }; }
    const parsed = parseTargetsFile(read.raw, requireAssets().targetRows);
    if (parsed.status !== 'ok') { reportUnreadable(file); return { status: parsed.status, warnings: [], file: empty() }; }
    // Keep showing the readable backgrounds, but block writes so the skipped ones stay in the file.
    if (parsed.lossy) { reportUnreadable(file); return { status: 'load-failed', warnings: parsed.warnings, file: parsed.value }; }
    return { status: 'ok', warnings: parsed.warnings, file: parsed.value };
  }
  /** Images referenced by one history entry, or null when they cannot all be known. */
  const refsOfHistory = async (revision: number, known?: Map<number, Set<string>>): Promise<Set<string> | null> => {
    const saved = known?.get(revision);
    if (saved) return saved;
    const path = join(history, `${revision}.json`);
    const read = await readJson(path);
    if (read.status === 'missing') return new Set();
    const parsed = read.status === 'ok' ? parseTargetsFile(read.raw, requireAssets().targetRows) : null;
    if (parsed?.status !== 'ok' || parsed.lossy) { reportUnreadable(path); return null; }
    const refs = used(parsed.value);
    known?.set(revision, refs);
    return refs;
  };

  /** Delete images referenced by neither base nor history. Delete nothing when any history reference is unknown. */
  const prune = async (base: Set<string>, known?: Map<number, Set<string>>): Promise<void> => {
    const revisions = await historyList(history);
    if (revisions === null) return;
    for (const revision of revisions) {
      const refs = await refsOfHistory(revision, known);
      if (!refs) return;
      for (const name of refs) base.add(name);
    }
    await removeUnused(images, base);
  };

  /** With new images in place, save history, write targets.json, then remove old history and unused images. */
  async function commit(prev: ThemeTargetsFile, next: ThemeTargetsFile): Promise<{ ok: true; dropped: number } | { ok: false; code: 'too-large' }> {
    // Reuse revisions only within this save. Relist history to preserve entries that could not be deleted.
    const known = new Map<number, Set<string>>();
    const before = used(prev);
    const after = used(next);
    const plan = await fitHistory({ historyDir: history, imagesDir: images, keep: THEME_LIMITS.historyKeep, limit: THEME_LIMITS.targetImagesBytes, now: after, prev: before, refsOf: async revision => (await refsOfHistory(revision, known)) ?? new Set() });
    if (!plan.fits) return { ok: false, code: 'too-large' };
    await writeJson(join(history, `${prev.revision}.json`), prev);
    known.set(prev.revision, before);
    await writeJson(file, next);
    let dropped = 0;
    for (const revision of plan.drop) {
      // Keep unreadable entries. They may be the only record of an imported image.
      if (!await refsOfHistory(revision, known)) continue;
      await removeQuiet(join(history, `${revision}.json`));
      dropped += 1;
    }
    await prune(after, known);
    return { ok: true, dropped };
  }

  const gate = (status: ThemeStoreStatus): ThemeResult | null => (status === 'ok' ? null : { ok: false, code: status });

  const readImage = (name: string): Promise<Uint8Array | null> =>
    readFile(join(images, name)).then(data => new Uint8Array(data.buffer, data.byteOffset, data.byteLength), () => null);

  /** Write new images only if themes/ stays within quota, otherwise return false. Identical content shares a name, so count only growth. */
  async function saveImages(made: ReadonlyArray<{ name: string; bytes: Uint8Array }>): Promise<boolean> {
    const unique = new Map(made.map(item => [item.name, item.bytes]));
    let grow = 0;
    for (const [name, bytes] of unique) grow += bytes.byteLength - await stat(join(images, name)).then(info => info.size, () => 0);
    if (await dirBytes(deps.themesRoot) + grow > THEME_LIMITS.themesTotalBytes) return false;
    for (const [name, bytes] of unique) await writeBytes(join(images, name), bytes);
    return true;
  }

  async function background(req: { host: string; kind: ThemeTargetKind; id: string } & ThemeBgPatch): Promise<ThemeResult> {
    if (!validRef(req)) return { ok: false, code: 'bad-request' };
    const loaded = await load();
    const blocked = gate(loaded.status);
    if (blocked) return blocked;
    const current = loaded.file;
    const at = current.items.findIndex(item => same(item, req));
    const remove = Boolean(req.remove) || req.image === null;
    const image = req.image instanceof Uint8Array;
    const full = current.items.length >= THEME_LIMITS.targetItems;
    const change = Number(targetChanges[Number(remove) * 8 + Number(at >= 0) * 4 + Number(image) * 2 + Number(full)]);
    if (change === 0) return { ok: false, code: 'unknown-target' };
    if (change === 1) {
      const next = { ...current, revision: current.revision + 1, items: current.items.filter((_, index) => index !== at) };
      const done = await commit(current, next);
      return done.ok ? { ok: true, revision: next.revision, historyDropped: done.dropped } : { ok: false, code: done.code };
    }
    const existing = at >= 0 ? current.items[at] : null;
    if (change === 2) return { ok: false, code: 'bad-request' };
    if (change === 3) return { ok: false, code: 'too-many-targets' };
    const fields = checkBackgroundFields(req, 'target', existing?.bg);
    if (!fields.ok) return { ok: false, code: 'bad-value', rejected: [{ key: fields.field, code: fields.code }] };
    const bg: ThemeBackground = { ...fields.bg, image: existing?.bg.image ?? null };
    let imageInfo: ThemeResult['image'];
    const changed = !!existing && bg.blur !== existing.bg.blur;
    const action = targetImage[Number(change === 4) * 16 + Number(changed) * 8 + Number(bg.blur > 0) * 4
      + Number(!!existing?.bg.source) * 2 + Number(!!existing?.bg.image)];
    if (action === '3') return { ok: false, code: 'bad-request' };
    if ((action === '1' || action === '2') && req.image instanceof Uint8Array) {
      const plain = await deps.process(req.image);
      if (!plain.ok) return { ok: false, code: plain.code };
      // Blur the resized copy using the same path as a blur-only change to source. Measure the blurred result.
      const shown = action === '2' ? await deps.process(plain.bytes, { blur: bg.blur }) : plain;
      if (!shown.ok) return { ok: false, code: shown.code };
      if (!await saveImages(shown === plain ? [plain] : [plain, shown])) return { ok: false, code: 'too-large' };
      bg.image = shown.name;
      if (shown === plain) delete bg.source; else bg.source = plain.name;
      if (shown.range) bg.range = shown.range; else delete bg.range;
      imageInfo = { id: shown.name, bytes: shown.bytes.byteLength, width: shown.width, height: shown.height };
    } else if (action === '4' || action === '5') {
      const sourceName = (existing!.bg.source ?? existing!.bg.image)!;
      const sourceBytes = await readImage(sourceName);
      if (!sourceBytes) return { ok: false, code: 'load-failed' };
      if (action === '4') {
        const shown = await deps.process(sourceBytes, { blur: bg.blur });
        if (!shown.ok) return { ok: false, code: shown.code };
        if (!await saveImages([shown])) return { ok: false, code: 'too-large' };
        bg.image = shown.name;
        bg.source = sourceName;
        if (shown.range) bg.range = shown.range; else delete bg.range;
      } else {
        const range = await deps.measure(sourceBytes);
        bg.image = sourceName;
        delete bg.source;
        if (range) bg.range = range; else delete bg.range;
      }
    }
    const item: ThemeTargetItem = { host: req.host, kind: req.kind, id: req.id, bg, seenAt: deps.now().toISOString() };
    const items = at >= 0 ? current.items.map((old, index) => (index === at ? item : old)) : [...current.items, item];
    const next = { ...current, revision: current.revision + 1, items };
    const done = await commit(current, next);
    if (!done.ok) { await prune(used(current)); return { ok: false, code: done.code }; }
    return { ok: true, revision: next.revision, image: imageInfo, historyDropped: done.dropped };
  }

  /**
   * Clean up deleted conversations and sets only after the UI confirms removal from that computer's list.
   * Missing entries return ok with unchanged revision and empty applied, avoiding broadcasts for duplicate notifications from multiple windows.
   * Skip undo history so startup cleanup preserves all 10 user slots. Removing entries cannot increase image usage.
   */
  async function forget(req: { host: string; kind: ThemeTargetKind; id: string }): Promise<ThemeResult> {
    if (!validRef(req)) return { ok: false, code: 'bad-request' };
    const loaded = await load();
    const blocked = gate(loaded.status);
    if (blocked) return blocked;
    const current = loaded.file;
    if (!current.items.some(item => same(item, req))) return { ok: true, revision: current.revision, applied: [], targetsDropped: 0 };
    const next = { ...current, revision: current.revision + 1, items: current.items.filter(item => !same(item, req)) };
    // Removal only reduces usage. Skip quota checks and preserve existing user undo history without adding a revision.
    await writeJson(file, next);
    await prune(used(next));
    return { ok: true, revision: next.revision, historyDropped: 0, targetsDropped: 1 };
  }

  async function undo(): Promise<ThemeResult> {
    const loaded = await load();
    const blocked = gate(loaded.status);
    if (blocked) return blocked;
    const revisions = await historyList(history);
    if (revisions === null) return { ok: false, code: 'load-failed' };
    const [latest] = revisions;
    if (latest === undefined) return { ok: false, code: 'nothing-to-undo' };
    const path = join(history, `${latest}.json`);
    const read = await readJson(path);
    const parsed = read.status === 'ok' ? parseTargetsFile(read.raw, requireAssets().targetRows) : null;
    if (!parsed || parsed.status !== 'ok' || parsed.lossy) {
      if (read.status !== 'missing') reportUnreadable(path);
      return { ok: false, code: 'load-failed' };
    }
    const next = { ...parsed.value, revision: loaded.file.revision + 1 };
    await writeJson(file, next);
    await removeQuiet(path);
    await prune(used(next));
    return { ok: true, revision: next.revision, restoredFromRevision: latest };
  }

  async function info(): Promise<{ historyCount: number; bytes: number }> {
    return { historyCount: (await historyRevisions(history)).length, bytes: await dirBytes(images) };
  }
  return { load, background, forget, undo, info };
}
export type TargetStore = ReturnType<typeof createTargetStore>;
