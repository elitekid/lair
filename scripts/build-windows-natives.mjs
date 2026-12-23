// On macOS, run node scripts/build-windows-natives.mjs after npm run build. Use the usual PRUV_ROOT.
// rustup target add x86_64-pc-windows-gnu, brew install mingw-w64 cmake
// LIBNODE_PATH points to the directory containing libnode.dll.a for Windows x64. Vision is macOS only.
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildNative } from '../native/build.mjs';
import { writeRustNotices } from './rust-notices.mjs';

if (process.platform !== 'darwin') throw new Error('맥에서만 쓰는 교차 빌드야. Windows에서는 npm run build 를 실행해 줘.');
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
await buildNative('dist/documents', undefined, ['win32-x64']);
// Regenerate notices to include crates for the new target.
await writeRustNotices('dist/documents/LICENSE-rust.txt');
