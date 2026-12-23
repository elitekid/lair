import { requireAssets } from '../assets-native';
import { app } from 'electron';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppBuildInfo } from './types';

const TOKEN_LIMIT = 64;

/**
 * Read the build number embedded at packaging time. Renaming the installed directory leaves it unchanged.
 * Use dev for development and unknown for unreadable packages. Never infer from package names.
 */
export function readAppBuildInfo(): AppBuildInfo {
  if (!app.isPackaged) return { build: 'dev' };
  const api = requireAssets();
  let raw: { build?: unknown; release?: unknown; updateFeed?: unknown; storageName?: unknown };
  try {
    raw = JSON.parse(readFileSync(join(app.getAppPath(), 'build.json'), 'utf8'));
    if (!raw) return { build: 'unknown' };
  } catch { return { build: 'unknown' }; }
  const build = typeof raw.build === 'string' ? raw.build : '';
  const release = typeof raw.release === 'number' ? raw.release : -1;
  const updateFeed = typeof raw.updateFeed === 'string' ? raw.updateFeed : '';
  const storageName = typeof raw.storageName === 'string' ? raw.storageName : '';
  const valid = api.buildFlags(build, release, updateFeed, storageName, TOKEN_LIMIT);
  return {
    build: valid.build ? build : 'unknown',
    ...(valid.release ? { release } : {}),
    ...(valid.feed ? { updateFeed } : {}),
    ...(valid.storage ? { storageName } : {}),
  };
}
