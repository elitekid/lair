/**
 * Pure path and manifest checks and staging bundle format for theme scenes (HTML entry point and accompanying files).
 * A four-byte big-endian header length precedes the JSON header [{path, bytes}] and concatenated file bytes in order. The first file is the entry point.
 */
import { THEME_SCENE_LAYERS, THEME_SCENE_LIMITS, THEME_SCENE_TYPES, type ThemeScene, type ThemeSceneFile, type ThemeSceneLayer } from '../shared/theme-catalog';

const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const EXTENSION_LIMIT = 5;

export const sceneExtension = (path: string): string => path.slice(path.lastIndexOf('.') + 1).toLowerCase();
const entryTypes = ['html', 'htm'];
export const isSceneEntry = (path: string): boolean => path.includes('.') && entryTypes.includes(sceneExtension(path));

/** Require slash-separated relative paths with listed extensions. Reject absolute paths, backslashes and dot-prefixed segments including '..'. */
export function isScenePath(path: unknown): path is string {
  if (typeof path !== 'string' || !path || path.length > THEME_SCENE_LIMITS.pathMax) return false;
  const parts = path.split('/');
  return parts.length <= THEME_SCENE_LIMITS.depth && parts.every(part => SEGMENT.test(part)) && Object.hasOwn(THEME_SCENE_TYPES, sceneExtension(path));
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export type ScenePlan = (paths: string[], sizes: number[], stored: string[], extensions: string[],
  maximum: number, depth: number, perFile: number, total: number, payload: number, extensionLimit: number,
  entry: string, layer: string, layers: readonly string[], entryTypes: string[]) => number;
const extensions = Object.keys(THEME_SCENE_TYPES);

/** Shared validation for staging, unpacking and stored manifests. Return -1 on success or the first error index. */
export function sceneProblem(plan: ScenePlan, paths: string[], sizes: number[] = [], stored: string[] = [], payload = -1, entry = '', layer = ''): number {
  const { pathMax, depth, fileBytes, totalBytes } = THEME_SCENE_LIMITS;
  try {
    return plan(paths, sizes, stored, extensions, pathMax, depth, fileBytes, totalBytes, payload, EXTENSION_LIMIT, entry, layer, THEME_SCENE_LAYERS, entryTypes);
  } catch (error) {
    // Argument conversion also rejects malformed paths or sizes in the bundle header.
    if (paths.some(path => typeof path !== 'string') || sizes.some(size => typeof size !== 'number')) return 0;
    throw error;
  }
}

/** Validate a stored scene and copy it in canonical key order. Return null to discard the whole scene on any error. */
export function readThemeScene(raw: unknown, plan: ScenePlan): ThemeScene | null {
  if (!isObject(raw) || !Array.isArray(raw.files) || !raw.files.length || raw.files.length > THEME_SCENE_LIMITS.files) return null;
  if (typeof raw.layer !== 'string') return null;
  const files: ThemeSceneFile[] = [];
  const entry = raw.entry;
  if (typeof entry !== 'string') return null;
  for (const item of raw.files) {
    if (!isObject(item) || typeof item.path !== 'string' || typeof item.file !== 'string' || typeof item.bytes !== 'number') return null;
    files.push({ path: item.path, file: item.file, bytes: item.bytes });
  }
  const problem = sceneProblem(plan, files.map(f => f.path), files.map(f => f.bytes), files.map(f => f.file), -1, entry, raw.layer);
  if (problem !== -1) return null;
  return { entry, layer: raw.layer as ThemeSceneLayer, files };
}

export interface SceneBundleFile { path: string; bytes: Uint8Array }

export function encodeSceneBundle(files: readonly SceneBundleFile[]): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify(files.map(file => ({ path: file.path, bytes: file.bytes.byteLength }))));
  const out = new Uint8Array(files.reduce((sum, file) => sum + file.bytes.byteLength, 4 + head.byteLength));
  new DataView(out.buffer).setUint32(0, head.byteLength);
  out.set(head, 4);
  let at = 4 + head.byteLength;
  for (const file of files) { out.set(file.bytes, at); at += file.bytes.byteLength; }
  return out;
}

/** Unpack the bundle into files. Return null for malformed data, invalid paths or exceeded limits. */
export function decodeSceneBundle(data: Uint8Array, plan: ScenePlan): SceneBundleFile[] | null {
  if (data.byteLength < 4) return null;
  const length = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0);
  if (length > THEME_SCENE_LIMITS.headBytes || 4 + length > data.byteLength) return null;
  let head: unknown;
  try { head = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(4, 4 + length))); } catch { return null; }
  if (!Array.isArray(head) || !head.length || head.length > THEME_SCENE_LIMITS.files) return null;
  const files: SceneBundleFile[] = [];
  let at = 4 + length;
  const payload = data.byteLength - at;
  const problem = sceneProblem(plan, head.map(item => item?.path), head.map(item => item?.bytes), [], payload);
  if (problem !== -1) return null;
  for (const item of head) {
    const size = item.bytes;
    files.push({ path: item.path, bytes: data.subarray(at, at + size) });
    at += size;
  }
  return files;
}
