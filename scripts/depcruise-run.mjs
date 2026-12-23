import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Run the depcruise entry point with Node because Windows cannot launch extensionless node_modules/.bin/depcruise without a shell.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(root, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs');

export function runDepcruise(args, { maxBuffer = 64 * 1024 * 1024 } = {}) {
  if (!existsSync(entry)) {
    throw new Error('dependency-cruiser 를 찾지 못했어. npm install 로 개발 의존을 설치해 줘.');
  }
  return spawnSync(process.execPath, [entry, ...args], { cwd: root, encoding: 'utf8', maxBuffer });
}
