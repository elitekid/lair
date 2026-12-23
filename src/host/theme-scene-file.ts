import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { openThemeFile } from './theme-file';
import { sceneExtension } from '../logic/theme-scene';
import { parseThemeFile, parseThemeState } from '../logic/theme-values';
import { requireAssets } from './assets-native';
import { THEME_LIMITS, THEME_SCENE_LIMITS, THEME_SCENE_TYPES, type ThemeSceneFile } from '../shared/theme-catalog';

const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8')) as unknown;
/** Saving renames a new file into place, so this change indicator differs after each switch, edit or undo. */
const stamp = async (path: string): Promise<string> => { const info = await stat(path); return `${info.ino}:${info.mtimeMs}:${info.size}`; };

interface SceneTable { entry: string; files: ReadonlyMap<string, ThemeSceneFile> }

/**
 * Cache registered scene paths until the theme file changes. Local windows read only the active theme.
 */
export function sceneTables(themesRoot: string, activeOnly: boolean): (themeId: string) => Promise<SceneTable | null> {
  const tables = new Map<string, { key: string; table: Promise<SceneTable | null> }>();
  const build = async (themeId: string): Promise<SceneTable | null> => {
    if (activeOnly) {
      const state = parseThemeState(await json(join(themesRoot, 'state.json')));
      if (state.status !== 'ok' || state.value.active !== themeId) return null;
    }
    const api = requireAssets();
    const theme = parseThemeFile(await json(join(themesRoot, themeId, 'theme.json')), themeId, api.colors, api.sceneProblem);
    const scene = theme.status === 'ok' ? theme.value.scene : undefined;
    return scene ? { entry: scene.entry, files: new Map(scene.files.map(file => [file.path, file])) } : null;
  };
  return async themeId => {
    const key = [themeId, activeOnly ? await stamp(join(themesRoot, 'state.json')) : '', await stamp(join(themesRoot, themeId, 'theme.json'))].join(' ');
    const held = tables.get(themeId);
    if (held?.key === key) return held.table;
    if (!held && tables.size >= THEME_LIMITS.maxThemes) {
      const oldest = tables.keys().next().value;
      if (oldest !== undefined) tables.delete(oldest);
    }
    const next = { key, table: build(themeId) };
    tables.set(themeId, next);
    // Do not cache failed reads.
    next.table.catch(() => { if (tables.get(themeId) === next) tables.delete(themeId); });
    return next.table;
  };
}

export async function openThemeScene(themesRoot: string, tableOf: ReturnType<typeof sceneTables>, themeId: string, path: string) {
  if (typeof themeId !== 'string' || typeof path !== 'string' || path.length > THEME_SCENE_LIMITS.pathMax) return null;
  const extension = sceneExtension(path);
  const valid = requireAssets().sceneRequest(themeId, path, THEME_SCENE_LIMITS.pathMax,
    THEME_SCENE_LIMITS.depth, Object.hasOwn(THEME_SCENE_TYPES, extension));
  if (!valid) return null;
  const table = await tableOf(themeId).catch(() => null);
  const row = table?.files.get(path);
  if (!row || !table) return null;
  const file = await openThemeFile(themesRoot, { path: [themeId, 'scene'], name: row.file });
  return file ? { ...file, type: THEME_SCENE_TYPES[extension], entry: table.entry === path } : null;
}
