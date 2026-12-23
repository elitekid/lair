import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Fail if public code, UI or configuration files contain personal paths like /Users/<name>/ or C:\Users\<name>\.
// Check source comments too, since stripping them during minification can make errors harder to locate.
// Each builder checks its own output. skip lists subdirectory prefixes to ignore (e.g. 'dist/web').
const personalPath = /\/Users\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\\\Users\\\\[A-Za-z0-9._-]+\\\\/;

export async function checkPersonalPaths(roots, skip = []) {
  const personalHits = [];
  for (const root of roots) {
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) continue;
      const file = join(entry.parentPath, entry.name).replaceAll('\\', '/');
      if (!/\.(?:js|cjs|mjs|html|css|json)$/.test(file)) continue;
      if (skip.some(prefix => file.startsWith(`${prefix}/`))) continue;
      const lines = (await readFile(file, 'utf8')).split('\n');
      for (let index = 0; index < lines.length; index++) if (personalPath.test(lines[index])) personalHits.push(`${file}:${index + 1}`);
    }
  }
  if (personalHits.length) {
    console.error(`산출물에 개인 절대 경로가 남았어(${personalHits.length}곳). 소스 주석·문구의 경로를 저장소 상대 표기로 고치고 다시 빌드해 줘.\n${personalHits.slice(0, 50).join('\n')}${personalHits.length > 50 ? `\n… 외 ${personalHits.length - 50}곳` : ''}`);
    process.exit(1);
  }
}
