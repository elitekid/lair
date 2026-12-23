import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const limitsPath = join(root, 'scripts/hotspot-limits.json');

// Count newline characters as wc -l does.
export function countLines(text) {
  let count = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) count += 1;
  return count;
}

export function readLimits() {
  return JSON.parse(readFileSync(limitsPath, 'utf8'));
}

export function measureHotspots() {
  const limits = readLimits();
  return Object.entries(limits).map(([file, limit]) => ({ file, limit, lines: countLines(readFileSync(join(root, file), 'utf8')) }));
}

// Fail above the hotspot line limit. With requireTight, fail below it too.
export function checkHotspots({ requireTight = false } = {}) {
  const problems = [];
  for (const { file, limit, lines } of measureHotspots()) {
    if (lines > limit) {
      problems.push(`${file}: ${lines}줄로 상한 ${limit}줄을 ${lines - limit}줄 넘었어. 새 코드는 도메인 모듈에 두고 이 파일엔 연결 몇 줄만 둬.`);
    } else if (requireTight && lines < limit) {
      problems.push(`${file}: ${lines}줄로 상한 ${limit}줄보다 ${limit - lines}줄 작아. node scripts/check-structure.mjs --lower-limits 로 상한을 내려라.`);
    }
  }
  return { ok: problems.length === 0, problems };
}
