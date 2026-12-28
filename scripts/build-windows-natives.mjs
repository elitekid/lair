// On macOS, run node scripts/build-windows-natives.mjs after npm run build (add "arm64" for Windows on ARM). Use the usual PRUV_ROOT.
// x64: rustup target add x86_64-pc-windows-gnu, brew install mingw-w64 cmake
// LIBNODE_PATH points to the directory containing libnode.dll.a for Windows x64. Vision is macOS only.
// arm64: rustup target add aarch64-pc-windows-gnullvm, brew install zig cmake
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildNative } from '../native/build.mjs';
import { writeRustNotices } from './rust-notices.mjs';

if (process.platform !== 'darwin') throw new Error('맥에서만 쓰는 교차 빌드야. Windows에서는 npm run build 를 실행해 줘.');
const arch = process.argv[2] ?? 'x64';
if (arch !== 'x64' && arch !== 'arm64') throw new Error('CPU는 x64(기본) 또는 arm64야.');
let stub;
if (arch === 'x64') {
  const libnode = process.env.LIBNODE_PATH;
  if (!libnode || !statSync(join(libnode, 'libnode.dll.a'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('LIBNODE_PATH에 Windows x64용 libnode.dll.a가 든 폴더를 지정해 줘.');
  }
  const prefix = 'x86_64-w64-mingw32-';
  for (const tool of [prefix + 'gcc', prefix + 'g++', prefix + 'ar', prefix + 'ranlib', 'cmake']) {
    execFileSync(tool, ['--version']);
  }
  // Run Cargo in the module directory. Keep the Mac compiler for the host pruvc.
  Object.assign(process.env, {
    LIBNODE_PATH: resolve(libnode),
    CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER: prefix + 'gcc',
    CC_x86_64_pc_windows_gnu: prefix + 'gcc',
    CXX_x86_64_pc_windows_gnu: prefix + 'g++',
    AR_x86_64_pc_windows_gnu: prefix + 'ar',
    RANLIB_x86_64_pc_windows_gnu: prefix + 'ranlib',
  });
} else {
  execFileSync('zig', ['version']);
  execFileSync('cmake', ['--version']);
  // Node-API symbols are looked up at run time (napi/dyn-symbols), but napi-build still asks for -lnode
  // and a libnode.dll next to it. Empty files (Zig looks for libnode.a) satisfy both and add no import.
  stub = mkdtempSync(join(tmpdir(), 'lair-libnode-'));
  mkdirSync(stub, { recursive: true });
  writeFileSync(join(stub, 'libnode.dll'), '');
  execFileSync('zig', ['ar', 'rc', join(stub, 'libnode.a')]);
  process.env.LIBNODE_PATH = stub;
}
try {
  await buildNative('dist/documents', undefined, [`win32-${arch}`]);
  // Regenerate notices to include crates for the new target.
  await writeRustNotices('dist/documents/LICENSE-rust.txt');
} finally {
  if (stub) rmSync(stub, { recursive: true, force: true });
}
