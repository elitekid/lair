import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildCompiler, linkPruv } from '../build.mjs';

const target = resolve(process.env.CARGO_TARGET_DIR || '.local/cargo');
const host = resolve('native/server/host');
const out = resolve(process.argv[2] || '.local/pruv-server');
const cargo = (cwd, dir, args, env) => execFileSync('cargo',
  ['build', '--release', '--locked', '--target-dir', dir, ...args],
  { cwd, stdio: 'inherit', env: { ...process.env, ...env } });

const compiler = buildCompiler(target, cargo, false);
if (!compiler) throw new Error('서버 빌드에 필요한 Pruv 소스를 찾지 못했어. PRUV_ROOT를 확인해 줘.');
const link = join(host, 'pruv');
const dir = join(target, 'server');
// An interrupted build leaves the link behind; linkPruv reuses or replaces it.
linkPruv(compiler.root, link);
try {
  cargo(host, dir, [], {
    PRUVC: compiler.binary, PRUV_ROOT: compiler.root, LAIR_PRUV_CACHE: compiler.proofCache,
  });
} finally {
  rmSync(link, { force: true });
}
const name = process.platform === 'win32' ? 'lair-server.exe' : 'lair-server';
mkdirSync(out, { recursive: true });
copyFileSync(join(dir, 'release', name), join(out, name));
console.log(join(out, name));
