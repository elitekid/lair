// On macOS, build Linux binaries in dist/documents/native after npm run build and before release packaging.
//   node scripts/build-linux-natives.mjs [linux-x64] [linux-arm64]   (both by default)
// Requires zig and both Rust targets (rustup target add x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu). Use the same PRUV_ROOT as npm run build.
import { execFileSync } from 'node:child_process';
import { buildNative } from '../native/build.mjs';
import { writeRustNotices } from './rust-notices.mjs';
import { LINUX_CROSS } from '../native/zig.mjs';

if (process.platform !== 'darwin') throw new Error('맥에서만 쓰는 교차 빌드야. Linux 에서는 npm run build 가 자기 것을 만들어.');
const targets = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(LINUX_CROSS);
const unknown = targets.filter(name => !LINUX_CROSS[name]);
if (unknown.length) throw new Error(`모르는 대상이야: ${unknown.join(', ')} (${Object.keys(LINUX_CROSS).join('·')})`);
execFileSync('zig', ['version'], { stdio: 'inherit' });
await buildNative('dist/documents', undefined, targets);
// Regenerate notices to include crates for the new targets.
await writeRustNotices('dist/documents/LICENSE-rust.txt');
