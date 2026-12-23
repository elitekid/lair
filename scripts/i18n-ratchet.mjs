import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classifyFile, tsFiles } from './i18n-check.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const limitsPath = join(root, 'scripts/i18n-limits.json');

export function readLimits() {
  return JSON.parse(readFileSync(limitsPath, 'utf8'));
}

// Collect unclassified Hangul literals and i18n-keep misuse in .ts files under the directory.
function scanFolder(folder) {
  const lines = [];
  const errors = [];
  for (const path of tsFiles(join(root, folder))) {
    const rel = relative(root, path).split('\\').join('/');
    const { rows, errors: found } = classifyFile(rel, readFileSync(path, 'utf8'));
    for (const row of rows) if (row.category === 'none') lines.push({ rel, line: row.line, text: row.text });
    errors.push(...found);
  }
  return { lines, errors };
}

export function measureText() {
  return Object.entries(readLimits()).map(([folder, limit]) => {
    const { lines, errors } = scanFolder(folder);
    return { folder, limit, count: lines.length, errors };
  });
}

// Fail above the unclassified Hangul literal limit. With requireTight, fail below it too.
export function checkText({ requireTight = false } = {}) {
  const problems = [];
  const results = measureText();
  for (const { folder, limit, count, errors } of results) {
    if (count > limit) {
      problems.push(`${folder}: 미분류 한글 리터럴 ${count}개로 상한 ${limit}개를 ${count - limit}개 넘었어. 새 사용자 문구는 다국어 키(wire)로 보내고, 로그·모델용 글이면 i18n-keep 이유를 달아. 어디서 늘었는지는 node scripts/i18n-ratchet.mjs --list ${folder}.`);
    } else if (requireTight && count < limit) {
      problems.push(`${folder}: 미분류 한글 리터럴 ${count}개로 상한 ${limit}개보다 ${limit - count}개 적어. node scripts/check-structure.mjs --lower-limits 로 상한을 내려라.`);
    }
    problems.push(...errors);
  }
  return { ok: problems.length === 0, problems, results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const listAt = process.argv.indexOf('--list');
  if (listAt !== -1) {
    const folder = process.argv[listAt + 1];
    if (!folder) { console.error('사용법: node scripts/i18n-ratchet.mjs --list <폴더>'); process.exit(1); }
    const { lines } = scanFolder(folder);
    for (const { rel, line, text } of lines) console.log(`${rel}:${line}: ${text.replace(/\s+/g, ' ').slice(0, 50)}`);
    console.log(`${folder}: 미분류 ${lines.length}개`);
  } else {
    for (const { folder, limit, count } of measureText()) console.log(`${folder} ${count}/${limit}`);
  }
}
