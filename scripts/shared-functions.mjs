import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// Freeze the list of functions exported by src/shared.
// Reserve shared for types, schemas and data. Allow existing functions, reject new exports and review new logic in existing bodies manually.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const listPath = join(root, 'scripts/shared-functions.json');

const FUNCTION = /^export (?:default )?(?:async )?function\*? ?([A-Za-z0-9_$]*)/;
const ARROW = /^export const ([A-Za-z0-9_$]+)(?::.*?)? = (?:async )?(?:\(|function\b|<[A-Za-z]|[A-Za-z_$][A-Za-z0-9_$]* =>)/;

function files(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
  });
}

/** List current exported functions sorted by 'file:name'. */
export function measureSharedFunctions() {
  const found = [];
  for (const path of files(join(root, 'src/shared'))) {
    // Normalize Windows backslashes to match the forward slashes in scripts/shared-functions.json.
    const rel = relative(root, path).split('\\').join('/');
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const match = FUNCTION.exec(line) ?? ARROW.exec(line);
      if (match) found.push(`${rel}:${match[1] || 'default'}`);
    }
  }
  return found.sort();
}

export function readSharedFunctions() {
  return JSON.parse(readFileSync(listPath, 'utf8'));
}

// Fail on unlisted functions. With requireTight, also fail on stale entries. Prune them with --lower-limits.
export function checkSharedFunctions({ requireTight = false } = {}) {
  const recorded = new Set(readSharedFunctions());
  const now = measureSharedFunctions();
  const problems = [];
  for (const item of now) {
    if (!recorded.has(item)) problems.push(`${item}: src/shared 에 새 export 함수가 생겼어. 판단 함수는 src/logic(백엔드·화면 공용)이나 src/backend·src/renderer 에 둬.`);
  }
  if (requireTight) {
    const current = new Set(now);
    for (const item of recorded) {
      if (!current.has(item)) problems.push(`${item}: 목록에 있지만 이제 없어. node scripts/check-structure.mjs --lower-limits 로 목록을 줄여라.`);
    }
  }
  return { ok: problems.length === 0, problems, count: now.length };
}
