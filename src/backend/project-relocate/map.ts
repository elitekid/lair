// Database patches and memory and archive groups share relocated from relocate.pruv.
// Cache results by original path spelling for one move.
import { relocatePathsNative } from '../checkpoint-native';

export type PathMap = (path: string) => string;

export function createPathMap(from: string, to: string) {
  const results = new Map<string, string>();
  function fill(paths: string[]): void {
    if (!paths.length) return;
    const mapped = relocatePathsNative(from, to, paths);
    // Empty fields indicate unchanged paths, including those outside scope.
    paths.forEach((path, i) => results.set(path, mapped[i] || path));
  }
  function map(path: string): string {
    const cached = results.get(path);
    if (cached !== undefined) return cached;
    fill([path]);
    return results.get(path)!;
  }
  // Return original strings to the existing traversal to collect paths without mutating objects.
  function prepare(visit: (collect: PathMap) => void): void {
    const pending = new Set<string>();
    visit(path => {
      if (!results.has(path)) pending.add(path);
      return path;
    });
    fill([...pending]);
  }
  return Object.assign(map, { prepare });
}

/** Preserve undefined for optional fields. */
export function mapIfInside(map: PathMap, path: string | undefined): string | undefined {
  return path === undefined ? undefined : map(path);
}
