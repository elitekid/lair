import { transferFileName } from '../../backend/transfer/schema';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { makeDownload } from '../../host/remote-channels/downloads';
import type { Origin } from '../../host/request-gate';
import type { ThemeExportFailure } from '../../shared/requests/transfer';
import type { ThemePackageFailure, ThemeSnapshot } from '../../shared/theme-catalog';
import { requireAssets } from '../assets-native';
import { aiDestination } from '../file-output';
import type { createThemePackage } from './package';

type RemoteOrigin = Extract<Origin, { kind: 'remote' }>;
const webOwner = (origin: RemoteOrigin) => 'web:' + origin.deviceId + ':' + origin.ctx.keyHash;

// native/build.mjs compares this with Pruv output.
const packageActions = '000000000000000000666155155000115115000222222000222222333333333333333333000000444000000444';

function packageAction(op: number, web: boolean, id: unknown, name: unknown): number {
  const present = typeof id === 'string';
  const nameKind = name === undefined || typeof name === 'string' ? 0 : name === null ? 1 : 2;
  return requireAssets().packageAction(op, web, present ? id : '', present, nameKind);
}

/** Allow AI theme file access only inside the conversation's working or output directory. folders comes from session-work-folder. */
export function insideSessionFolders(path: string, folders: unknown, insideFolder: (path: string, folder: string) => boolean): boolean {
  const found = folders as { path?: unknown; outputFolder?: unknown } | null | undefined;
  return [found?.path, found?.outputFolder].some(folder => typeof folder === 'string' && folder !== '' && insideFolder(path, folder));
}

export function createThemePackageActions(deps: Pick<ReturnType<typeof createThemePackage>, 'exportTheme' | 'inspectPackage' | 'commitImport' | 'discardImport'> & {
  dataDirectory: string;
  read(): Promise<ThemeSnapshot>;
  workFolder(sessionId: string, turnId?: string): Promise<unknown>;
  insideFolder(path: string, folder: string): boolean;
}) {
  async function filename(themeId: string): Promise<{ ok: true; name: string } | ThemePackageFailure> {
    const snapshot = await deps.read();
    if (snapshot.status !== 'ok') return { ok: false, code: snapshot.status };
    const theme = snapshot.themes.find(entry => entry.id === themeId);
    if (!theme) return { ok: false, code: 'unknown-theme' };
    return { ok: true, name: transferFileName(theme.name + '.lairtheme') };
  }

  function inspectUpload(origin: RemoteOrigin, path: string): ReturnType<typeof deps.inspectPackage> {
    return deps.inspectPackage(path, webOwner(origin));
  }

  async function web(origin: RemoteOrigin, [op, id, name]: unknown[]) {
    const owner = webOwner(origin);
    const kind = op === 'import' ? 1 : op === 'discard' ? 2 : op === 'export' ? 4 : 0;
    const action = packageAction(kind, true, id, name);
    if (action === 5) return { ok: false, code: 'bad-name' };
    if (typeof id !== 'string' || action === 0) return { ok: false, code: 'unknown-theme' };
    if (action === 1) return deps.commitImport(id, owner, typeof name === 'string' ? name : undefined);
    if (action === 2) {
      await deps.discardImport(id, owner);
      return { ok: true };
    }
    const file = await filename(id);
    if (!file.ok) return file;
    let failure: ThemeExportFailure | undefined;
    try {
      const download = await makeDownload(deps.dataDirectory, origin.deviceId, file.name, 'theme.lairtheme', async path => {
        const result = await deps.exportTheme(id, path);
        if (!result.ok) {
          failure = result;
          throw new Error(result.code);
        }
      });
      return { ok: true, ...download };
    } catch {
      return failure ?? { ok: false, code: 'internal' };
    }
  }

  async function ai(request: Record<string, unknown>, sessionId: string, turnId: string): Promise<unknown> {
    const owner = 'ai:' + sessionId;
    const kind = request.kind === 'theme-import-file' ? 1 : request.kind === 'theme-import-file-inspect' ? 3 : 4;
    const id = kind === 1 ? request.packageId : request.themeId;
    const action = packageAction(kind, false, id, request.name);
    if (action === 6) return { ok: false, code: 'unavailable' };
    if (action === 5) return { ok: false, code: 'bad-name' };
    if (action === 1 && typeof id === 'string') return deps.commitImport(id, owner, typeof request.name === 'string' ? request.name : undefined);
    const folders = await deps.workFolder(sessionId, turnId) as { path?: string | null; outputFolder?: string } | null;
    if (action === 3) {
      const { path } = request;
      if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return { ok: false, code: 'bad-path' };
      try {
        if (!(await lstat(path)).isFile()) return { ok: false, code: 'bad-path' };
        const real = await realpath(path);
        if (!insideSessionFolders(real, folders, deps.insideFolder)) return { ok: false, code: 'outside-folder' };
        const result = await deps.inspectPackage(real, owner, { noFollow: true });
        if (!result.ok) return result;
        const { backgrounds: _backgrounds, licenses, ...preview } = result.preview;
        return { ok: true, preview: { ...preview, licenses: licenses.map(({ noticeText: _noticeText, ...row }) => row), thumbnail: null } };
      } catch {
        return { ok: false, code: 'bad-path' };
      }
    }
    if (action !== 4 || typeof id !== 'string') return { ok: false, code: 'unknown-theme' };
    let path = request.path;
    if (path === undefined) {
      const folder = folders?.outputFolder ?? folders?.path;
      if (!folder) return { ok: false, code: 'unavailable' };
      const file = await filename(id);
      if (!file.ok) return file;
      path = join(folder, file.name);
    }
    const picked = await aiDestination(path);
    if (!insideSessionFolders(picked.path, folders, deps.insideFolder)) {
      return { ok: false, code: 'outside-folder' };
    }
    const result = await deps.exportTheme(id, picked.path, { target: picked.target });
    return result.ok ? { ok: true, path: picked.path } : result;
  }

  return { web, inspectUpload, ai, filename };
}
