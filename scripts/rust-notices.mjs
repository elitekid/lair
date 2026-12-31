// Rust crate license notices shared by server, desktop and cross-compiled native builds.
import { existsSync } from 'node:fs';
import { glob, readdir, readFile, writeFile } from 'node:fs/promises';
import { MIT_TERMS } from './bundled-notices.mjs';

async function lockedModules() {
  return (await readdir('native')).filter(name => existsSync(`native/${name}/Cargo.lock`));
}

/** Check all components under native/ when modules is omitted. */
export async function writeRustNotices(outfile, modules) {
  // Cargo.lock includes unbuilt platforms. Collect only pinned versions listed in rustc dependency files (.d).
  // Read all target directories because releases cross-compile Linux under zig-<hash>/ before building the server on Mac.
  // Read remaining dependency files even without binaries because only Linux packages include OCR.
  // Cargo 1.100+ writes them to release/build/<package>/<hash>/out/ instead of release/deps/.
  const binaries = await readdir('dist/documents/native');
  const crates = new Map();
  for (const module of modules ?? await lockedModules()) {
    const lock = await readFile(`native/${module}/Cargo.lock`, 'utf8');
    const locked = new Set([...lock.matchAll(/^name = "(.+)"\r?\nversion = "(.+)"\r?\nsource = "registry\+/gm)]
      .map(([, name, version]) => `${name}-${version}`));
    const cwd = process.env.CARGO_TARGET_DIR || '.local/cargo';
    let found = false;
    const patterns = ['', 'zig-*/', 'mingw/'].flatMap(root => [`${root}${module}`, `${root}${module}/*`])
      .flatMap(dir => [`${dir}/release/deps/*.d`, `${dir}/release/build/*/*/out/*.d`]);
    for await (const file of glob(patterns, { cwd })) {
      const info = await readFile(`${cwd}/${file}`, 'utf8');
      // Windows dependency paths start with C:\ and use backslashes.
      const match = /^((?:[A-Za-z]:)?[\\/][^\n]*?[\\/]registry[\\/]src[\\/][^\\/\n]+[\\/]([^\\/\n]+))[\\/][^\n]*:\r?$/m.exec(info);
      if (!match || !locked.has(match[2])) continue;
      crates.set(match[2], match[1].replaceAll('\\ ', ' '));
      found = true;
    }
    if (!found && binaries.some(name => name.startsWith(module + '-') && name.endsWith('.node'))) throw new Error(`${module}의 Cargo 의존 파일에서 라이선스 원본 경로를 찾지 못했어.`);
    // Pruv's patched url and idna crates are path dependencies: no registry source, and the build link to them is gone by now.
    for (const [, name, version] of found ? lock.matchAll(/^name = "(url|idna)"\r?\nversion = "(.+)"\r?\n(?!source)/gm) : []) {
      crates.set(`${name}-${version}`, `${process.env.PRUV_ROOT || `${cwd}/pruv-pin`}/bridge/text/vendor/${name}`);
    }
  }
  const rust = [];
  // Crates published from one repository may ship the license file in only one of them (alloc-stdlib, alloc-no-stdlib).
  const shared = new Map();
  const missing = [];
  for (const [crate, dir] of [...crates].sort()) {
    const manifest = await readFile(`${dir}/Cargo.toml`, 'utf8');
    const license = /^license = "(.+)"/m.exec(manifest)?.[1];
    const licenseFile = /^license-file = "(.+)"/m.exec(manifest)?.[1];
    const files = (await readdir(dir, { withFileTypes: true }))
      .filter(file => file.isFile() && /^(licen[cs]e|copying|notice|copyright)([-.].*)?$/i.test(file.name))
      .map(file => file.name).sort();
    if (licenseFile && !files.includes(licenseFile)) files.push(licenseFile);
    let body = (await Promise.all(files.map(name => readFile(`${dir}/${name}`, 'utf8')))).join('\n').trim();
    const repository = /^repository = "(.+)"/m.exec(manifest)?.[1];
    const family = repository && `${repository} ${license}`;
    if (body && family) shared.set(family, body);
    if (!body && license === 'Unicode-3.0') body = 'See LICENSES/lair-NOTICE (Unicode License V3).';
    if (!body && license?.includes('Apache-2.0')) body = 'See LICENSES/LICENSE-Apache-2.0.txt.';
    if (!body && license?.includes('MIT')) {
      // Use the repository URL for attribution when a crate such as napi-derive-backend lacks both license files and authors.
      const holder = /^authors = \[([^\]]+)\]/m.exec(manifest)?.[1].trim() || repository;
      if (holder) body = `Copyright (c) ${holder}\n\n${MIT_TERMS}`;
    }
    if (!body) missing.push({ crate, family, at: rust.length });
    rust.push(`${crate}${license ? ` (${license})` : ''}\n\n${body}\n`);
  }
  for (const { crate, family, at } of missing) {
    if (!shared.has(family)) throw new Error(`${crate}의 라이선스 전문을 찾지 못했어.`);
    rust[at] += `${shared.get(family)}\n`;
  }
  await writeFile(outfile, rust.join('\n----------------------------------------\n\n'));
}
