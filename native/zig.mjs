// Zig integration for building Linux and Windows arm64 native modules on macOS (brew install zig). buildNative handles file layout and naming.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const LINUX_CROSS = { 'linux-x64': 'x86_64-unknown-linux-gnu', 'linux-arm64': 'aarch64-unknown-linux-gnu' };

/** Cross-build output directory name. Separate directories because Cargo misses wrapper and Zig version changes and reuses stale C++ outputs. */
export const zigStamp = () => `zig-${createHash('sha256').update(readFileSync(new URL(import.meta.url))).update(execFileSync('zig', ['version'])).digest('hex').slice(0, 12)}`;

/** Write per-target Zig wrappers (cc, c++, ar) under dir/zig and return environment variables for Cargo and the cc and cmake crates. */
export function zigEnv(dir, module, targets) {
  const bin = join(dir, 'zig');
  mkdirSync(bin, { recursive: true });
  // CMake prefers ranlib next to the compiler. Otherwise macOS ranlib rewrites .a archives in Mac format and breaks linking.
  writeFileSync(join(bin, 'ranlib'), '#!/bin/bash\nexec zig ranlib "$@"\n', { mode: 0o755 });
  const env = {};
  for (const [, triple] of targets) {
    const arch = triple.split('-')[0];
    const tool = name => join(bin, `${arch}-${name}`);
    for (const name of ['cc', 'c++']) {
      // Strip unsupported Rust arguments. Map sha2-asm's -march=armv8-a+crypto to equivalent -mcpu flags. Target glibc 2.28 or later and remap Tesseract __FILE__ paths to hide build host paths.
      writeFileSync(tool(name), `#!/bin/bash
args=()
for a in "$@"; do case "$a" in
  --target=*|-Wl,--fix-cortex-a53-843419) ;;
  -march=armv8-a+crypto) args+=(-mcpu=generic+crypto);;
  *) args+=("$a");;
esac; done
exec zig ${name} -target ${arch}-linux-gnu.2.28 "-ffile-prefix-map=${dir}=/build" "\${args[@]}"
`, { mode: 0o755 });
    }
    writeFileSync(tool('ar'), '#!/bin/bash\nexec zig ar "$@"\n', { mode: 0o755 });
    const key = triple.replaceAll('-', '_');
    Object.assign(env, {
      [`CC_${key}`]: tool('cc'), [`CXX_${key}`]: tool('c++'), [`AR_${key}`]: tool('ar'),
      // Only OCR bundles C++ code (Tesseract).
      [`CARGO_TARGET_${key.toUpperCase()}_LINKER`]: tool(module === 'ocr' ? 'c++' : 'cc'),
    });
  }
  return env;
}

export const WINDOWS_ARM64 = 'aarch64-pc-windows-gnullvm';

/** Zig wrappers for the Windows arm64 cross build. Zig supplies the mingw-w64 headers, import libraries and static libc++. */
export function zigWindowsEnv(dir) {
  const bin = join(dir, 'zig');
  mkdirSync(bin, { recursive: true });
  const tool = name => join(bin, `aarch64-windows-${name}`);
  writeFileSync(join(bin, 'ranlib'), '#!/bin/bash\nexec zig ranlib "$@"\n', { mode: 0o755 });
  for (const name of ['cc', 'c++']) {
    // rustc hands the export list to the linker as -Wl,<file>.def. Zig takes a module definition file only as an input,
    // and its COFF linker does not know -Bstatic/-Bdynamic (rustc passes each static library by path anyway).
    // Zig links its own C runtime, so there is no separate msvcrt library to name. It also writes no link time
    // into the file, so --no-insert-timestamp (assets fingerprint, native/build.rs) has nothing to do.
    // Tesseract needs M_PI, which mingw-w64 headers hide under strict -std=c++17 without _USE_MATH_DEFINES.
    writeFileSync(tool(name), `#!/bin/bash
args=()
for a in "$@"; do case "$a" in
  --target=*) ;;
  -Wl,*.def) args+=("\${a#-Wl,}");;
  -Wl,-Bstatic|-Wl,-Bdynamic|-Wl,--no-insert-timestamp|-lmsvcrt) ;;
  *) args+=("$a");;
esac; done
exec zig ${name} -target aarch64-windows-gnu -D_USE_MATH_DEFINES "-ffile-prefix-map=${dir}=/build" "\${args[@]}"
`, { mode: 0o755 });
  }
  writeFileSync(tool('ar'), '#!/bin/bash\nexec zig ar "$@"\n', { mode: 0o755 });
  // The cmake crate calls this CPU "ARM64", which Tesseract (OCR) does not recognize, so it would leave out its NEON
  // sources and fail to link. A toolchain file names it aarch64. With one, the crate also leaves the compilers to it.
  const toolchain = join(bin, 'windows-arm64.cmake');
  writeFileSync(toolchain, [['SYSTEM_NAME', 'Windows'], ['SYSTEM_PROCESSOR', 'aarch64'],
    ['C_COMPILER', tool('cc')], ['CXX_COMPILER', tool('c++')], ['ASM_COMPILER', tool('cc')],
    ['AR', tool('ar')], ['RANLIB', join(bin, 'ranlib')]].map(([name, value]) => `set(CMAKE_${name} "${value}")\n`).join(''));
  const key = WINDOWS_ARM64.replaceAll('-', '_');
  return {
    [`CMAKE_TOOLCHAIN_FILE_${key}`]: toolchain,
    [`CC_${key}`]: tool('cc'), [`CXX_${key}`]: tool('c++'), [`AR_${key}`]: tool('ar'), [`RANLIB_${key}`]: join(bin, 'ranlib'),
    [`CARGO_TARGET_${key.toUpperCase()}_LINKER`]: tool('c++'),
  };
}
