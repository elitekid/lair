// Build the macOS computer use helpers. The desktop starts both as child processes (src/desktop/computer).
import { execFile } from 'node:child_process';
import { mkdir, rm, stat, utimes } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const modified = path => stat(path).then(info => info.mtimeMs, () => 0);

export async function buildComputerUse(out) {
  if (process.platform !== 'darwin') return;
  await mkdir(out, { recursive: true });
  // As the native modules: the build host's CPU, both with LAIR_MAC_UNIVERSAL=1.
  const cpus = process.env.LAIR_MAC_UNIVERSAL === '1' ? ['arm64', 'x86_64'] : [process.arch === 'x64' ? 'x86_64' : 'arm64'];
  const built = async path => (await run('lipo', ['-archs', path]).catch(() => ({ stdout: '' }))).stdout.trim().split(' ');
  await Promise.all(['helper', 'permission'].map(async name => {
    const source = `native/computer-use/${name}.swift`, target = `${out}/${name}`;
    // An optimized build of the helper takes about half a minute. Packaging rejects outputs older than any source, so renew the time.
    if (await modified(target) > Math.max(await modified(source), await modified('native/computer-use/build.mjs'))) {
      const has = await built(target);
      if (cpus.every(cpu => has.includes(cpu))) { await utimes(target, new Date(), new Date()); return; }
    }
    // The Mac package supports macOS 13 and later.
    const parts = cpus.map(cpu => cpus.length > 1 ? `${target}.${cpu}` : target);
    await Promise.all(cpus.map((cpu, i) => run('xcrun', ['swiftc', '-O', '-target', `${cpu}-apple-macos13.0`, source, '-o', parts[i]])));
    if (cpus.length > 1) {
      await run('lipo', ['-create', ...parts, '-output', target]);
      await Promise.all(parts.map(part => rm(part)));
    }
  }));
}
