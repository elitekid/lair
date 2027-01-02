#!/usr/bin/env node
// Package the existing server dist without rebuilding, using only Node built-ins and system tar.
//   node scripts/package-server.mjs --platform <linux-x64|linux-arm64|darwin-arm64> --release <integer> --out <absolute directory> [--dist <dist directory>]
// Set build.json updateFeed from LAIR_UPDATE_FEED or default to https://updates.lair.one/lair.json.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NODE_VERSION = 'v24.21.0';
const NODE_SHA256 = {
  'darwin-arm64': 'bed7eea5325e1108f32ce5228ddd6a5f0f08a499ee42aa7442aea583702f6057',
  'linux-arm64': '724282c3b43aec998aa9527380465b45d229e021b58035f5f4f63095eabfe5d5',
  'linux-x64': '6e1db87ef58b8819e5d5402eff1536491b18edd8eb7bee5ef7897876e88dc5ff',
};
const NODE_CACHE = join(ROOT, '.local', 'node-cache');
// host-controller.ts reads server and web, backend/documents.ts reads documents and node-terminal-host.ts reads server.
const DIST_PARTS = ['server', 'web', 'documents'];

// Keep compatibility placeholders while the current and 0.42.0–0.42.2 updaters remain in use.
const LEGACY_OCR = {
  all: ['ocr-worker.cjs', 'lang/kor.traineddata', 'lang/eng.traineddata',
    'node_modules/tesseract.js-core/package.json',
    'node_modules/tesseract.js-core/tesseract-core.js', 'node_modules/tesseract.js-core/tesseract-core.wasm'],
  nonMac: ['node_modules/tesseract.js/index.js',
    ...['relaxedsimd-lstm', 'simd-lstm', 'lstm'].flatMap(core =>
      ['js', 'wasm'].map(ext => `node_modules/tesseract.js-core/tesseract-core-${core}.${ext}`))],
};

// Servers up to 0.48 refuse an update that lacks the engine output module. Its code is part of checkpoints now.
function addLegacyEngineEvents(documents, platform) {
  writeFileSync(join(documents, 'native', `engine-events-${platform}.node`), 'legacy', { flag: 'wx' });
}

function addLegacyOcr(documents, mac) {
  for (const name of [...LEGACY_OCR.all, ...(mac ? [] : LEGACY_OCR.nonMac)]) {
    const path = join(documents, name);
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile() || !existing.size) fail(`구판 갱신기 필수 파일을 확인해 줘: ${path}`);
      continue;
    }
    if (!mac && name.startsWith('lang/')) fail(`OCR 학습 자료가 없어: ${path}`);
    const content = name.endsWith('package.json') ? '{"name":"tesseract.js-core","private":true}\n'
      : /\.c?js$/.test(name) ? '// Compatibility placeholder for older updaters. Do not execute.\n' : Buffer.from('legacy');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { flag: 'wx' });
  }
}

const LAUNCHER = `#!/bin/sh
# Lair server launcher. Resolve all symlinks in the launcher path to find the package root and start the server CLI.
SELF="$0"
while [ -L "$SELF" ]; do
  LINK="$(readlink "$SELF")"
  case "$LINK" in
    /*) SELF="$LINK" ;;
    *) SELF="$(dirname "$SELF")/$LINK" ;;
  esac
done
ROOT="$(cd "$(dirname "$SELF")/.." && pwd -P)"
exec "$ROOT/node/bin/node" "$ROOT/app/dist/server/cli.cjs" "$@"
`;

function fail(message) {
  console.error(`서버 꾸러미 중단: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!flag.startsWith('--') || index + 1 >= argv.length) fail(`인자를 확인해 줘: ${flag}`);
    const name = flag.slice(2);
    if (!['platform', 'release', 'out', 'dist'].includes(name)) fail(`모르는 인자야: ${flag}`);
    if (name in values) fail(`같은 인자를 두 번 줬어: ${flag}`);
    values[name] = argv[index + 1];
  }
  return values;
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function allowedFeed(text) {
  return /^https:\/\/[^\s/@]+(?:\/\S*)?$/.test(text) || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?(?:\/\S*)?$/.test(text);
}

async function pinnedArchive(name, url, digest) {
  const path = join(NODE_CACHE, name);
  if (!existsSync(path)) {
    const response = await fetch(url);
    if (!response.ok) fail(`보관 파일을 받지 못했어(HTTP ${response.status}): ${url}`);
    const data = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(data).digest('hex') !== digest) fail(`받은 파일의 SHA-256 이 고정값과 달라: ${url}`);
    mkdirSync(NODE_CACHE, { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, data);
    linkSync(temp, path);
    rmSync(temp);
  }
  if (sha256File(path) !== digest) fail(`캐시된 파일의 SHA-256 이 고정값과 달라: ${path}`);
  return path;
}

/** Copy regular files and directories only. Reject links and normalize modes to 0755 or 0644 based on the executable bit. */
function copyTree(from, to, include) {
  if (include && !include(from)) return;
  const stat = lstatSync(from);
  if (stat.isSymbolicLink()) fail(`링크는 꾸러미에 넣지 못해: ${from}`);
  if (stat.isDirectory()) {
    mkdirSync(to, { recursive: true, mode: 0o755 });
    chmodSync(to, 0o755);
    for (const entry of readdirSync(from).sort()) copyTree(join(from, entry), join(to, entry), include);
  } else if (stat.isFile()) {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    chmodSync(to, stat.mode & 0o111 ? 0o755 : 0o644);
  } else fail(`일반 파일이 아니야: ${from}`);
}

function listFiles(root, dir = '') {
  const result = [];
  for (const entry of readdirSync(join(root, dir)).sort()) {
    const relative = dir ? `${dir}/${entry}` : entry;
    const stat = lstatSync(join(root, relative));
    if (stat.isDirectory()) result.push(...listFiles(root, relative));
    else if (stat.isFile()) result.push(relative);
    else fail(`꾸러미 안에 일반 파일이 아닌 것이 있어: ${relative}`);
  }
  return result;
}

async function main() {
  const values = parseArgs(process.argv.slice(2));
  const platform = values.platform;
  if (!Object.hasOwn(NODE_SHA256, platform ?? '')) fail('--platform 은 linux-x64, linux-arm64, darwin-arm64 중 하나여야 해.');
  if (!/^[1-9]\d{0,14}$/.test(values.release ?? '')) fail('--release 는 양의 정수여야 해.');
  const release = Number(values.release);
  if (!values.out || !isAbsolute(values.out)) fail('--out 은 절대 폴더여야 해.');
  const out = resolve(values.out);
  const dist = resolve(values.dist ?? join(ROOT, 'dist'));
  for (const part of DIST_PARTS) if (!existsSync(join(dist, part))) fail(`dist 에 ${part} 가 없어(먼저 서버 빌드가 필요해): ${dist}`);
  if (!existsSync(join(dist, 'server', 'cli.cjs'))) fail(`dist/server/cli.cjs 가 없어: ${dist}`);
  const mac = platform.startsWith('darwin-');
  const documents = join(dist, 'documents');
  const required = ['processes', 'checkpoints', 'codex-events', 'agent-tools', 'assets',
    'bm25', 'documents', 'engine-import', 'jpeg', 'vt', ...(mac ? [] : ['ocr'])]
    .map(name => `documents/native/${name}-${platform}.node`);
  const vision = join(documents, 'vision.node');
  if (mac && !lstatSync(vision, { throwIfNoEntry: false })?.isFile()) fail(`OCR 부품이 없어: ${vision}`);
  const natives = required.map(file => {
    const native = lstatSync(join(dist, file), { throwIfNoEntry: false });
    if (!native?.isFile() || !native.size) fail(`필수 네이티브 파일이 없거나 비어 있어: ${join(dist, file)}`);
    return { file, size: native.size };
  });
  // Requiring --release makes this a release package, so default to the official feed URL.
  const updateFeed = (process.env.LAIR_UPDATE_FEED ?? '').trim() || 'https://updates.lair.one/lair.json';
  if (updateFeed && !allowedFeed(updateFeed)) fail('LAIR_UPDATE_FEED 는 https 주소(시험용은 http://127.0.0.1·localhost)여야 해.');

  const rootName = `lair-server-${release}-${platform}`;
  const archiveName = `${rootName}.tar.gz`;
  const infoName = `${archiveName}.info.json`;
  const archivePath = join(out, archiveName);
  const infoPath = join(out, infoName);
  if (existsSync(archivePath) || existsSync(infoPath)) fail(`같은 이름의 결과가 이미 있어 덮어쓰지 않아: ${archivePath}`);

  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const storeMatch = /^export const STORE_VERSION = (\d+);/m.exec(readFileSync(join(ROOT, 'src', 'backend', 'store.ts'), 'utf8'));
  if (!storeMatch) fail('src/backend/store.ts 에서 STORE_VERSION 을 찾지 못했어.');
  const nodeName = `node-${NODE_VERSION}-${platform}.tar.gz`;
  const nodeTar = await pinnedArchive(nodeName, `https://nodejs.org/dist/${NODE_VERSION}/${nodeName}`, NODE_SHA256[platform]);
  // The two files required by the legacy validator are for server packaging only. The document worker never loads them.
  const pdfName = 'pdfjs-dist-6.3.289.tgz';
  const pdfTar = await pinnedArchive(pdfName, `https://registry.npmjs.org/pdfjs-dist/-/${pdfName}`,
    '06f25e887adc6489f04c9fcb14198c77e4e5623a59a0bba5c4cea5838a4f1241');

  mkdirSync(out, { recursive: true });
  const work = mkdtempSync(join(out, '.lair-server-pack-'));
  try {
    const pack = join(work, 'pack');
    const root = join(pack, rootName);
    mkdirSync(root, { recursive: true });

    // Include only bin/node and LICENSE from Node.
    const nodeRootName = `node-${NODE_VERSION}-${platform}`;
    const extract = join(work, 'node-extract');
    mkdirSync(extract);
    execFileSync('tar', ['-xzf', nodeTar, '-C', extract, `${nodeRootName}/bin/node`, `${nodeRootName}/LICENSE`], { stdio: 'pipe' });
    mkdirSync(join(root, 'node', 'bin'), { recursive: true });
    copyFileSync(join(extract, nodeRootName, 'bin', 'node'), join(root, 'node', 'bin', 'node'));
    chmodSync(join(root, 'node', 'bin', 'node'), 0o755);
    copyFileSync(join(extract, nodeRootName, 'LICENSE'), join(root, 'node', 'LICENSE'));
    chmodSync(join(root, 'node', 'LICENSE'), 0o644);

    // Preserve the repository's relative layout in app/dist for directories used by the server.
    const skip = path => path === join(documents, 'native', `engine-events-${platform}.node`) || (mac
      ? path === join(documents, 'lang')
        || (path.startsWith(join(documents, 'native', 'ocr-')) && path.endsWith('.node'))
        || (path.startsWith(join(documents, 'LICENSE-tesseract')) && path.endsWith('.txt'))
      : path === vision);
    for (const part of DIST_PARTS) copyTree(join(dist, part), join(root, 'app', 'dist', part), path => !skip(path));
    addLegacyOcr(join(root, 'app', 'dist', 'documents'), mac);
    addLegacyEngineEvents(join(root, 'app', 'dist', 'documents'), platform);
    const legacy = join(root, 'app', 'dist', 'documents', 'pdfjs');
    const pdfFiles = ['pdf.mjs', 'pdf.worker.mjs'];
    execFileSync('tar', ['-xzf', pdfTar, '-C', extract, 'package/LICENSE',
      ...pdfFiles.map(name => `package/legacy/build/${name}`)], { stdio: 'pipe' });
    for (const name of pdfFiles) copyTree(join(extract, 'package/legacy/build', name), join(legacy, name));
    copyTree(join(extract, 'package/LICENSE'), join(legacy, 'LICENSE'));
    for (const { file, size } of natives) {
      const packaged = `app/dist/${file}`;
      const copied = lstatSync(join(root, packaged));
      if (!copied.isFile() || copied.size !== size) throw new Error(`복사한 필수 네이티브 파일을 확인해 줘: ${packaged}`);
    }

    // Limit app/node_modules/node-pty to package.json, LICENSE, lib and prebuilds/<platform>.
    const pty = join(ROOT, 'node_modules', 'node-pty');
    const ptyOut = join(root, 'app', 'node_modules', 'node-pty');
    for (const name of ['package.json', 'LICENSE', 'lib']) copyTree(join(pty, name), join(ptyOut, name));
    if (!existsSync(join(pty, 'prebuilds', platform))) fail(`node-pty prebuild 가 없어: ${platform}`);
    copyTree(join(pty, 'prebuilds', platform), join(ptyOut, 'prebuilds', platform));

    // LICENSES
    const licenses = join(root, 'LICENSES');
    mkdirSync(licenses, { recursive: true });
    copyFileSync(join(root, 'node', 'LICENSE'), join(licenses, 'node-LICENSE'));
    copyFileSync(join(pty, 'LICENSE'), join(licenses, 'node-pty-LICENSE'));
    if (existsSync(join(ROOT, 'LICENSE'))) copyFileSync(join(ROOT, 'LICENSE'), join(licenses, 'lair-LICENSE'));
    copyFileSync(join(ROOT, 'NOTICE'), join(licenses, 'lair-NOTICE'));
    for (const name of ['skill-catalog-NOTICE.txt', 'LICENSE-Apache-2.0.txt']) {
      copyFileSync(join(ROOT, 'licenses', name), join(licenses, name));
    }
    for (const name of readdirSync(licenses)) chmodSync(join(licenses, name), 0o644);

    const notices = [
      'LICENSES/node-LICENSE', 'LICENSES/node-pty-LICENSE',
      'LICENSES/lair-NOTICE', 'LICENSES/skill-catalog-NOTICE.txt', 'LICENSES/LICENSE-Apache-2.0.txt',
      'app/dist/server/LICENSE-bundled.txt', 'app/dist/server/LICENSE-rust.txt',
      'app/dist/web/THIRD-PARTY-NOTICES.txt',
      'app/dist/documents/LICENSE-bundled.txt', 'app/dist/documents/LICENSE-adobe-cmaps.txt',
      'app/dist/documents/LICENSE-jpeg-js.txt', 'app/dist/documents/pdfjs/LICENSE',
      ...(mac ? [] : ['app/dist/documents/LICENSE-tesseract.txt', 'app/dist/documents/LICENSE-tesseract-data.txt']),
    ];
    for (const file of notices) {
      if (!statSync(join(root, file)).size) fail(`고지 파일이 비어 있어: ${file}`);
    }
    writeFileSync(join(root, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n') + '\n', { mode: 0o644 });

    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(join(root, 'bin', 'lair'), LAUNCHER, { mode: 0o755 });
    chmodSync(join(root, 'bin', 'lair'), 0o755);

    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const build = `${stamp}-${randomBytes(5).toString('hex')}`;
    const buildInfo = { kind: 'server', build, release, version: pkg.version, storeVersion: Number(storeMatch[1]), platform, ...(updateFeed ? { updateFeed } : {}) };
    writeFileSync(join(root, 'build.json'), JSON.stringify(buildInfo, null, 2) + '\n', { mode: 0o644 });

    const files = listFiles(root).filter((path) => path !== 'manifest.json').sort().map((path) => {
      const stat = statSync(join(root, path));
      return { path, size: stat.size, sha256: sha256File(join(root, path)), mode: stat.mode & 0o777 };
    });
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ format: 1, files }, null, 2) + '\n', { mode: 0o644 });

    const tempArchive = join(work, archiveName);
    execFileSync('tar', ['-czf', tempArchive, '-C', pack, rootName], { stdio: 'pipe', env: { ...process.env, COPYFILE_DISABLE: '1' } });
    const size = statSync(tempArchive).size;
    const sha256 = sha256File(tempArchive);
    const info = { kind: 'server', platform, archive: archiveName, size, sha256, build, release, version: pkg.version, storeVersion: Number(storeMatch[1]), ...(updateFeed ? { updateFeed } : {}) };
    // Creating a hard link fails if the destination exists, preventing overwrites.
    linkSync(tempArchive, archivePath);
    try {
      const tempInfo = join(work, infoName);
      writeFileSync(tempInfo, JSON.stringify(info, null, 2) + '\n', { mode: 0o644 });
      linkSync(tempInfo, infoPath);
    } catch (error) {
      rmSync(archivePath, { force: true });
      throw error;
    }
    console.log(JSON.stringify({ archive: archivePath, info: infoPath, ...info }, null, 2));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((error) => fail(error?.message ?? String(error)));
