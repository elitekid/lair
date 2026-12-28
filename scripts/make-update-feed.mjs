#!/usr/bin/env node
// Publish app update feeds using only Node built-ins.
//   keygen --out <private key path> --key-id <id>
//   make --key <private key> --key-id <id> --release <integer> --version <x.y.z> --store-version <integer> [--notes <text|@file>]
//        --asset <.info.json beside .zip, .tar.gz, .AppImage, .deb or .rpm>=<public URL> [--asset ...] [--server-asset <server .tar.gz.info.json>=<public URL> ...] --out <feed> (--previous <previous feed> | --first)
//        Asset keys use info.json platform values darwin-arm64, darwin-x64, win32-x64, win32-arm64, linux-<arch> (.tar.gz), linux-<arch>-appimage (AppImage),
//        linux-<arch>-deb (.deb links) and linux-<arch>-rpm (.rpm links). .rpm checks need bsdtar and AppImage checks need unsquashfs.
//        Copy the matching release-notes.json version to payload.changes. Default notes to Korean plain text. Require --previous and a higher version except for --first.
//   verify --feed <file> --public <SPKI DER base64> [--assets-dir <directory>]  Check desktop, link and server asset keys and shapes, plus payload.changes shape and version if present.
//        --assets-dir also checks sizes and SHA-256 and requires "<hash>  <filename>\n" in <file>.sha256 for desktop and link assets only.
//   verify ... --remote-sha256  Fetch <public URL>.sha256?check=<random> for each desktop and link asset. Require HTTP 200 and "<hash>  <URL basename>\n".
//   sha256 --file <asset path>[=<public URL>] [--file ...]  For off-feed assets such as Windows setup.exe, compare SHA-256 with the local .sha256 and optionally compare the public copy. Output JSON.
//   make also checks adjacent .sha256 files for --asset packages only, excluding --server-asset.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
// Import the app's canonical asset keys directly from .ts using Node type stripping.
import { DESKTOP_ASSET_KEYS, LINK_ASSET_KEYS, UPDATE_EXECUTABLE_NAMES } from '../src/desktop/update/asset-keys.ts';
import { checkItem, checkNotes, compareVersions, parseVersion, plainNotes, readNotes } from './release-notes.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLATFORMS = [...DESKTOP_ASSET_KEYS, ...LINK_ASSET_KEYS];
const SERVER_PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-arm64'];
const CHANNEL = 'preview';

function fail(message) {
  console.error(`발행 도구 중단: ${message}`);
  process.exit(1);
}

/** Parse --name value pairs. Names in bare are flags set to true. */
function parseArgs(argv, multi = [], bare = []) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag.startsWith('--')) fail(`인자를 확인해 줘: ${flag}`);
    const name = flag.slice(2);
    if (bare.includes(name)) {
      if (name in values) fail(`같은 인자를 두 번 줬어: ${flag}`);
      values[name] = true;
      continue;
    }
    if (index + 1 >= argv.length) fail(`인자를 확인해 줘: ${flag}`);
    index += 1;
    if (multi.includes(name)) (values[name] ??= []).push(argv[index]);
    else if (name in values) fail(`같은 인자를 두 번 줬어: ${flag}`);
    else values[name] = argv[index];
  }
  return values;
}

function need(values, name) {
  if (typeof values[name] !== 'string' || values[name] === '') fail(`--${name} 이 필요해.`);
  return values[name];
}

function needInt(values, name) {
  const text = need(values, name);
  if (!/^[1-9]\d{0,14}$/.test(text)) fail(`--${name} 은 양의 정수여야 해: ${text}`);
  return Number(text);
}

/** Return true for real paths inside the repository. Use the nearest existing parent for missing files. */
function insideRepository(path) {
  let current = resolve(path);
  const tail = [];
  while (!existsSync(current)) {
    tail.unshift(basename(current));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const actual = join(realpathSync(current), ...tail);
  const root = realpathSync(ROOT);
  return actual === root || actual.startsWith(root + sep);
}

function checkUrl(text) {
  let url;
  try { url = new URL(text); } catch { fail(`공개 주소를 읽지 못했어: ${text}`); }
  const local = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  if (url.protocol !== 'https:' && !local) fail(`공개 주소는 https(시험용은 http://127.0.0.1·localhost)만 돼: ${text}`);
  if (url.username || url.password) fail(`공개 주소에 계정 정보를 넣지 마: ${text}`);
  return text;
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Require an adjacent <path>.sha256 containing "<sha256>  <filename>" with one optional trailing LF. Reject CRLF. */
function checkSha256Sidecar(path, sha256) {
  const sidecar = `${path}.sha256`;
  if (!existsSync(sidecar)) fail(`옆 .sha256 파일이 없어: ${sidecar}`);
  const expected = `${sha256}  ${basename(path)}`;
  const text = readFileSync(sidecar, 'utf8');
  if (text !== expected && text !== `${expected}\n`) fail(`옆 .sha256 내용이 "${expected}" 한 줄과 달라: ${sidecar}`);
}

function writeAtomic(path, text) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o644 });
  renameSync(temp, path);
}

function keygen(values) {
  const out = resolve(need(values, 'out'));
  const keyId = need(values, 'key-id');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) fail('--key-id 는 영문·숫자·._- 1~64자여야 해.');
  if (insideRepository(out)) fail(`개인키를 저장소 안에 두지 마: ${out}`);
  if (existsSync(out)) fail(`이미 있는 파일이라 덮어쓰지 않아: ${out}`);
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  // Create with mode 0600. wx fails if the file exists.
  const handle = openSync(out, 'wx', 0o600);
  try {
    writeFileSync(handle, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  } finally {
    closeSync(handle);
  }
  const publicKeyBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  console.log(JSON.stringify({ keyId, publicKey: publicKeyBase64, privateKeyPath: out }, null, 2));
}

/** Check the executable name against the allowlist for the platform preceding '-' in the key. */
function checkExecutable(platformKey, executable, where) {
  const allowed = UPDATE_EXECUTABLE_NAMES[platformKey.split('-')[0]];
  if (!allowed || !allowed.includes(executable)) fail(`executable(${JSON.stringify(executable)})이 허용 표 밖이야: ${where}`);
}

function readInfo(spec) {
  const split = spec.indexOf('=');
  if (split <= 0) fail(`--asset 은 <info.json 경로>=<공개 주소> 모양이어야 해: ${spec}`);
  const infoPath = resolve(spec.slice(0, split));
  const url = checkUrl(spec.slice(split + 1));
  let info;
  try { info = JSON.parse(readFileSync(infoPath, 'utf8')); } catch (error) { fail(`정보 파일을 읽지 못했어: ${infoPath} (${error.message})`); }
  if (!PLATFORMS.includes(info.platform)) fail(`정보 파일의 platform 이 맞지 않아: ${infoPath}`);
  const { field, suffix } = archiveKind(info.platform);
  for (const key of ['build', field, 'sha256', 'version']) {
    if (typeof info[key] !== 'string' || info[key] === '') fail(`정보 파일에 ${key} 가 없어: ${infoPath}`);
  }
  if (!Number.isInteger(info.size) || !Number.isInteger(info.storeVersion)) fail(`정보 파일의 size·storeVersion 이 정수가 아니야: ${infoPath}`);
  const fileName = info[field];
  const filePath = resolve(dirname(infoPath), fileName);
  if (basename(filePath) !== fileName || !fileName.endsWith(suffix)) fail(`정보 파일의 ${field} 는 ${suffix} 파일 이름이어야 해: ${fileName}`);
  if (!existsSync(filePath)) fail(`꾸러미가 정보 파일 옆에 없어: ${filePath}`);
  const size = statSync(filePath).size;
  const sha256 = sha256File(filePath);
  if (size !== info.size) fail(`꾸러미 크기가 정보 파일과 달라: ${filePath} (${size} != ${info.size})`);
  if (sha256 !== info.sha256) fail(`꾸러미 SHA-256 이 정보 파일과 달라: ${filePath}`);
  checkSha256Sidecar(filePath, sha256);
  checkBuildInfo(info, filePath);
  return { info, url, size, sha256, fileName };
}

/** Package name field and suffix in metadata. Mac and Windows use zip, Linux uses archive (.tar.gz, .deb, .rpm or .AppImage). */
function archiveKind(platform) {
  if (platform.startsWith('linux-')) {
    const suffix = platform.endsWith('-deb') ? '.deb' : platform.endsWith('-rpm') ? '.rpm' : platform.endsWith('-appimage') ? '.AppImage' : '.tar.gz';
    return { field: 'archive', suffix };
  }
  return { field: 'zip', suffix: '.zip' };
}

/** Compare packaged build.json with metadata build, release and updateFeed. Reject ZIPs if unzip is missing or fails. */
function checkBuildInfo(info, path) {
  let text;
  if (info.platform.endsWith('-rpm')) text = readRpmBuildJson(path);
  else if (info.platform.endsWith('-appimage')) text = readAppImageBuildJson(path);
  else if (info.platform.startsWith('linux-')) text = readLinuxBuildJson(info.platform, path);
  else {
    const inside = info.platform.startsWith('darwin-') ? '*/Contents/Resources/app/build.json' : '*/resources/app/build.json';
    try { text = execFileSync('/usr/bin/unzip', ['-p', path, inside], { encoding: 'utf8', maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { return fail(`ZIP 안 build.json 을 읽지 못해 거절해(unzip 필요): ${path} (${error.message.split('\n')[0]})`); }
  }
  let actual;
  try { actual = JSON.parse(text); } catch { return fail(`꾸러미 안 build.json 을 해석하지 못했어: ${path}`); }
  for (const key of ['build', 'release', 'updateFeed']) {
    if (actual?.[key] !== info[key]) fail(`꾸러미 안 build.json 의 ${key}(${JSON.stringify(actual?.[key])})가 정보 파일(${JSON.stringify(info[key])})과 달라: ${path}`);
  }
}

/** Run a package reading tool and return its stdout. Reject the package if the tool is missing or fails. */
function readWithTool(command, args, path) {
  try { return execFileSync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) { return fail(`꾸러미를 읽지 못해 거절해(${basename(command)} 필요): ${path} (${error.message.split('\n')[0]})`); }
}

/** Read build.json from a .rpm with bsdtar. Require resources/install-kind containing "rpm\n". */
function readRpmBuildJson(path) {
  const bsdtar = process.platform === 'darwin' ? '/usr/bin/tar' : 'bsdtar';
  const read = (name) => readWithTool(bsdtar, ['-xOf', path, `./opt/lair/resources/${name}`], path);
  if (read('install-kind') !== 'rpm\n') fail(`.rpm 안 install-kind 내용이 "rpm" 이 아니야: ${path}`);
  return read('app/build.json');
}

/** Read build.json from the squashfs that follows the AppImage runtime, at the end of the runtime's ELF section header table. */
function readAppImageBuildJson(path) {
  const data = readFileSync(path);
  if (data.length < 64 || data.subarray(0, 4).toString('latin1') !== '\x7fELF' || data[4] !== 2 || data[5] !== 1) {
    fail(`AppImage 런타임이 64비트 리틀엔디언 ELF 가 아니야: ${path}`);
  }
  const offset = String(Number(data.readBigUInt64LE(40)) + data.readUInt16LE(58) * data.readUInt16LE(60));
  if (/\/resources\/install-kind$/m.test(readWithTool('unsquashfs', ['-o', offset, '-l', path], path))) {
    fail(`AppImage 안에 install-kind 가 있어(앱이 링크 모드가 돼): ${path}`);
  }
  return readWithTool('unsquashfs', ['-o', offset, '-cat', path, 'resources/app/build.json'], path);
}

/**
 * Read <root>/resources/app/build.json in Linux .tar.gz or ./opt/<package>/resources/app/build.json inside the .deb ar member data.tar.gz.
 * Require resources/install-kind containing "deb\n" only in .deb. Reject it in .tar.gz because it would enable link mode.
 */
function readLinuxBuildJson(platform, path) {
  const deb = platform.endsWith('-deb');
  const data = readFileSync(path);
  let tar;
  try { tar = gunzipSync(deb ? arMember(data, 'data.tar.gz', path) : data); }
  catch (error) { return fail(`꾸러미의 gzip 을 풀지 못했어: ${path} (${error.message})`); }
  const buildPattern = deb ? /^\.\/opt\/[^/]+\/resources\/app\/build\.json$/ : /^[^/]+\/resources\/app\/build\.json$/;
  const kindPattern = deb ? /^\.\/opt\/[^/]+\/resources\/install-kind$/ : /^[^/]+\/resources\/install-kind$/;
  const found = tarFiles(tar, (name) => buildPattern.test(name) || kindPattern.test(name), path);
  const builds = found.filter((entry) => buildPattern.test(entry.name));
  const kinds = found.filter((entry) => kindPattern.test(entry.name));
  if (builds.length !== 1) fail(`꾸러미 안 build.json 이 하나가 아니야(${builds.length}개): ${path}`);
  if (deb) {
    const expected = builds[0].name.replace(/app\/build\.json$/, 'install-kind');
    if (kinds.length !== 1 || kinds[0].name !== expected || kinds[0].data.toString('utf8') !== 'deb\n') fail(`.deb 안 ${expected} 가 없거나 내용이 "deb" 가 아니야: ${path}`);
  } else if (kinds.length > 0) fail(`.tar.gz 안에 install-kind 가 있어(앱이 링크 모드가 돼): ${path}`);
  return builds[0].data.toString('utf8');
}

/** Read the wanted ar (.deb) member. Reject missing members or malformed 60-byte headers ending in "`\n". */
function arMember(data, wanted, path) {
  if (data.subarray(0, 8).toString('latin1') !== '!<arch>\n') fail(`.deb 전역 머리가 ar 가 아니야: ${path}`);
  let position = 8;
  while (position + 60 <= data.length) {
    const header = data.subarray(position, position + 60);
    if (header.subarray(58, 60).toString('latin1') !== '`\n') fail(`.deb ar 항목 머리가 규격과 달라: ${path}`);
    const name = header.subarray(0, 16).toString('latin1').trimEnd().replace(/\/$/, '');
    const sizeText = header.subarray(48, 58).toString('latin1').trim();
    if (!/^\d+$/.test(sizeText)) fail(`.deb ar 항목 ${name} 의 크기 칸이 이상해: ${path}`);
    const size = Number(sizeText);
    const start = position + 60;
    if (start + size > data.length) fail(`.deb ar 항목 ${name} 이 잘렸어: ${path}`);
    if (name === wanted) return data.subarray(start, start + size);
    position = start + size + (size % 2);
  }
  return fail(`.deb 안에 ${wanted} 가 없어: ${path}`);
}

/** Read text up to the first NUL. */
function cString(buffer) {
  const end = buffer.indexOf(0);
  return buffer.subarray(0, end < 0 ? buffer.length : end).toString('utf8');
}

/** Return regular tar files matching want(name) as [{name, data}]. Verify header checksums, honor GNU long names (L) and reject pax headers. */
function tarFiles(tar, want, path) {
  const found = [];
  let longName = null;
  let position = 0;
  while (position + 512 <= tar.length) {
    const header = tar.subarray(position, position + 512);
    if (header.every((byte) => byte === 0)) return found;
    let sum = 0;
    for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 32 : header[index];
    const sumText = cString(header.subarray(148, 156)).trim();
    if (!/^[0-7]+$/.test(sumText) || parseInt(sumText, 8) !== sum) fail(`tar 머리 checksum 이 맞지 않아: ${path}`);
    const sizeText = cString(header.subarray(124, 136)).trim();
    if (!/^[0-7]+$/.test(sizeText)) fail(`tar 항목 크기 칸을 읽지 못했어: ${path}`);
    const size = parseInt(sizeText, 8);
    const type = String.fromCharCode(header[156]);
    const start = position + 512;
    if (start + size > tar.length) fail(`tar 항목이 잘렸어: ${path}`);
    const data = tar.subarray(start, start + size);
    position = start + Math.ceil(size / 512) * 512;
    if (type === 'x' || type === 'g') fail(`tar 에 pax 머리가 있어 거절해: ${path}`);
    if (type === 'L') { longName = cString(data); continue; }
    let name = longName ?? cString(header.subarray(0, 100));
    const prefix = cString(header.subarray(345, 500));
    if (longName === null && header.subarray(257, 263).toString('latin1') === 'ustar\0' && prefix) name = `${prefix}/${name}`;
    longName = null;
    if ((type === '0' || type === '\0') && want(name)) found.push({ name, data });
  }
  return fail(`tar 끝 블록이 없어: ${path}`);
}

/** Compare build.json in the server tar with .info.json and recompute size and SHA-256. */
function readServerInfo(spec) {
  const split = spec.indexOf('=');
  if (split <= 0) fail(`--server-asset 은 <info.json 경로>=<공개 주소> 모양이어야 해: ${spec}`);
  const infoPath = resolve(spec.slice(0, split));
  const url = checkUrl(spec.slice(split + 1));
  let info;
  try { info = JSON.parse(readFileSync(infoPath, 'utf8')); } catch (error) { fail(`서버 정보 파일을 읽지 못했어: ${infoPath} (${error.message})`); }
  if (info.kind !== 'server') fail(`서버 정보 파일의 kind 가 server 가 아니야: ${infoPath}`);
  if (!SERVER_PLATFORMS.includes(info.platform)) fail(`서버 정보 파일의 platform 이 맞지 않아: ${infoPath}`);
  for (const key of ['archive', 'sha256', 'build', 'version']) {
    if (typeof info[key] !== 'string' || info[key] === '') fail(`서버 정보 파일에 ${key} 가 없어: ${infoPath}`);
  }
  if (!Number.isInteger(info.size) || !Number.isInteger(info.release) || !Number.isInteger(info.storeVersion)) fail(`서버 정보 파일의 size·release·storeVersion 이 정수가 아니야: ${infoPath}`);
  const archivePath = resolve(dirname(infoPath), info.archive);
  if (basename(archivePath) !== info.archive) fail(`서버 정보 파일의 archive 는 파일 이름이어야 해: ${info.archive}`);
  if (basename(new URL(url).pathname) !== info.archive) fail(`공개 주소의 파일 이름이 archive(${info.archive})와 달라: ${url}`);
  if (!existsSync(archivePath)) fail(`서버 꾸러미가 정보 파일 옆에 없어: ${archivePath}`);
  const size = statSync(archivePath).size;
  const sha256 = sha256File(archivePath);
  if (size !== info.size) fail(`서버 꾸러미 크기가 정보 파일과 달라: ${archivePath} (${size} != ${info.size})`);
  if (sha256 !== info.sha256) fail(`서버 꾸러미 SHA-256 이 정보 파일과 달라: ${archivePath}`);
  const rootName = `lair-server-${info.release}-${info.platform}`;
  if (info.archive !== `${rootName}.tar.gz`) fail(`서버 꾸러미 이름이 release·platform 과 맞지 않아: ${info.archive}`);
  let text;
  try { text = execFileSync('tar', ['-xzOf', archivePath, `${rootName}/build.json`], { encoding: 'utf8', maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) { return fail(`서버 꾸러미 안 build.json 을 읽지 못해 거절해: ${archivePath} (${error.message.split('\n')[0]})`); }
  let actual;
  try { actual = JSON.parse(text); } catch { return fail(`서버 꾸러미 안 build.json 을 해석하지 못했어: ${archivePath}`); }
  for (const key of ['kind', 'platform', 'build', 'release', 'version', 'storeVersion', 'updateFeed']) {
    if (actual?.[key] !== info[key]) fail(`서버 꾸러미 안 build.json 의 ${key}(${JSON.stringify(actual?.[key])})가 정보 파일(${JSON.stringify(info[key])})과 달라: ${archivePath}`);
  }
  return { info, url, size, sha256 };
}

/** Read release, version and per-platform hashes from the same publisher's previous feed without checking its signature here. */
function readPrevious(path) {
  let outer;
  try {
    outer = JSON.parse(readFileSync(path, 'utf8'));
    const payload = JSON.parse(outer.payload);
    const hashes = {};
    for (const [platform, asset] of Object.entries(payload.assets ?? {})) hashes[platform] = asset.sha256;
    for (const [key, asset] of Object.entries(payload.serverAssets ?? {})) hashes[key] = asset.sha256;
    if (!Number.isInteger(payload.release)) throw new Error('release 없음');
    return { release: payload.release, version: payload.version, hashes };
  } catch (error) {
    return fail(`이전 갱신 정보를 읽지 못했어: ${path} (${error.message})`);
  }
}

/** Return published { version, items } from release-notes.json. Reject invalid files or missing versions. */
function releaseChanges(version) {
  let data;
  try { data = readNotes(); } catch (error) { return fail(`release-notes.json 을 읽지 못했어: ${error.message}`); }
  const problems = checkNotes(data);
  if (problems.length) fail(`release-notes.json 검사에 걸렸어:\n${problems.map((line) => `- ${line}`).join('\n')}`);
  const entry = data.versions.find((candidate) => candidate.version === version);
  if (!entry) fail(`release-notes.json 의 확정 판에 ${version} 이 없어. node scripts/release-notes.mjs cut 으로 판을 확정해 줘.`);
  return { version, items: entry.items.map(({ kind, ko, en }) => ({ kind, ko, en })) };
}

function make(values, assetSpecs, serverSpecs = []) {
  const keyPath = resolve(need(values, 'key'));
  const keyId = need(values, 'key-id');
  const release = needInt(values, 'release');
  const version = need(values, 'version');
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) fail(`--version 형식을 확인해 줘: ${version}`);
  const storeVersion = needInt(values, 'store-version');
  // Prevent republication by requiring --previous except for the first release marked --first.
  if (values.first === true && values.previous !== undefined) fail('--first 와 --previous 는 함께 못 써.');
  if (values.first !== true && values.previous === undefined) fail('--previous <이전 갱신 정보 파일> 이 필요해(첫 판만 --first).');
  const changes = releaseChanges(version);
  const notesArg = values.notes;
  const notes = notesArg === undefined ? plainNotes(changes.items) : notesArg.startsWith('@') ? readFileSync(notesArg.slice(1), 'utf8') : notesArg;
  const out = resolve(need(values, 'out'));
  if (assetSpecs.length === 0 && serverSpecs.length === 0) fail('--asset 또는 --server-asset 이 하나 이상 필요해.');

  const assets = {};
  const feeds = new Set();
  for (const spec of assetSpecs) {
    const { info, url, size, sha256, fileName } = readInfo(spec);
    if (assets[info.platform]) fail(`같은 platform 의 자산이 둘이야: ${info.platform}`);
    if (info.release !== release) fail(`꾸러미 release(${info.release})가 --release(${release})와 달라: ${fileName}`);
    if (info.version !== version) fail(`꾸러미 version(${info.version})이 --version(${version})과 달라: ${fileName}`);
    if (info.storeVersion !== storeVersion) fail(`꾸러미 storeVersion(${info.storeVersion})이 --store-version(${storeVersion})과 달라: ${fileName}`);
    if (typeof info.updateFeed !== 'string' || info.updateFeed === '') fail(`꾸러미 정보에 updateFeed 가 없어(갱신 기능이 꺼진 꾸러미): ${fileName}`);
    feeds.add(info.updateFeed);
    if (feeds.size > 1) fail(`꾸러미끼리 updateFeed 가 달라: ${[...feeds].join(' / ')}`);
    const asset = { url, sha256, size, build: info.build };
    if (info.platform.startsWith('darwin-')) {
      if (typeof info.bundleId !== 'string') fail(`맥 정보 파일에 bundleId 가 없어: ${fileName}`);
      asset.bundleId = info.bundleId;
    }
    // Include allowlisted executable names in the signed feed for all desktop assets except .deb and .rpm links. Reject unknown names.
    if (DESKTOP_ASSET_KEYS.includes(info.platform)) {
      if (typeof info.executable !== 'string') fail(`정보 파일에 executable 이 없어: ${fileName}`);
      checkExecutable(info.platform, info.executable, fileName);
      asset.executable = info.executable;
    }
    assets[info.platform] = asset;
  }

  const serverAssets = {};
  for (const spec of serverSpecs) {
    const { info, url, size, sha256 } = readServerInfo(spec);
    const key = `server-${info.platform}`;
    if (serverAssets[key]) fail(`같은 platform 의 서버 자산이 둘이야: ${info.platform}`);
    if (info.release !== release) fail(`서버 꾸러미 release(${info.release})가 --release(${release})와 달라: ${info.archive}`);
    if (info.version !== version) fail(`서버 꾸러미 version(${info.version})이 --version(${version})과 달라: ${info.archive}`);
    if (info.storeVersion !== storeVersion) fail(`서버 꾸러미 storeVersion(${info.storeVersion})이 --store-version(${storeVersion})과 달라: ${info.archive}`);
    if (typeof info.updateFeed !== 'string' || info.updateFeed === '') fail(`서버 꾸러미 정보에 updateFeed 가 없어(갱신 기능이 꺼진 꾸러미): ${info.archive}`);
    feeds.add(info.updateFeed);
    if (feeds.size > 1) fail(`꾸러미끼리 updateFeed 가 달라: ${[...feeds].join(' / ')}`);
    serverAssets[key] = { url, sha256, size, build: info.build };
  }

  // Require increasing release numbers. With --previous, the numeric x.y.z version must also increase.
  const previous = values.previous === undefined ? null : readPrevious(resolve(values.previous));
  if (previous) {
    if (!parseVersion(previous.version)) fail(`이전 갱신 정보의 version 이 x.y.z 가 아니야: ${JSON.stringify(previous.version)}`);
    if (compareVersions(version, previous.version) <= 0) fail(`새 version(${version})이 이전 갱신 정보의 version(${previous.version})보다 커야 해. 같은 버전을 다시 내지 못해.`);
  }
  const priors = [previous, existsSync(out) ? readPrevious(out) : null].filter(Boolean);
  for (const prior of priors) {
    if (release < prior.release) fail(`이전 발행 순번(${prior.release})보다 작아: ${release}`);
    if (release === prior.release) {
      const all = { ...assets, ...serverAssets };
      const same = Object.keys(all).length === Object.keys(prior.hashes).length
        && Object.entries(all).every(([platform, asset]) => prior.hashes[platform] === asset.sha256);
      if (!same) fail(`같은 발행 순번(${release})에 다른 자산을 다시 내지 못해. 순번을 올려 줘.`);
    }
  }

  const updateInfo = {
    format: 1, channel: CHANNEL, release, version, storeVersion,
    publishedAt: new Date().toISOString(), notes, changes, assets,
    ...(serverSpecs.length > 0 ? { serverAssets } : {}),
  };
  const payload = JSON.stringify(updateInfo);
  let privateKey;
  try { privateKey = createPrivateKey(readFileSync(keyPath)); } catch (error) { fail(`개인키를 읽지 못했어: ${keyPath} (${error.message})`); }
  if (privateKey.asymmetricKeyType !== 'ed25519') fail('개인키가 Ed25519 가 아니야.');
  const signature = sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64');
  const feed = { format: 1, keyId, payload, signature };
  mkdirSync(dirname(out), { recursive: true });
  writeAtomic(out, JSON.stringify(feed, null, 2) + '\n');
  console.log(JSON.stringify({ out, release, assets: Object.keys(assets), serverAssets: Object.keys(serverAssets) }, null, 2));
}

/** Validate a signed asset list against keys. If given a directory, locate each URL basename and verify size and SHA-256. */
function checkAssetGroup(group, keys, label, assetsDir, sidecar = true) {
  if (typeof group !== 'object' || group === null || Array.isArray(group)) fail(`${label} 목록 모양이 틀려.`);
  for (const [key, asset] of Object.entries(group)) {
    if (!keys.includes(key)) fail(`모르는 ${label} 키야: ${key}`);
    if (typeof asset?.url !== 'string') fail(`${label} ${key} 의 주소가 없어.`);
    checkUrl(asset.url);
    if (typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(asset.sha256)) fail(`${label} ${key} 의 SHA-256 모양이 틀려.`);
    if (!Number.isSafeInteger(asset.size) || asset.size <= 0) fail(`${label} ${key} 의 크기가 틀려.`);
    if (typeof asset.build !== 'string' || asset.build === '') fail(`${label} ${key} 의 build 가 없어.`);
    if (keys === PLATFORMS && DESKTOP_ASSET_KEYS.includes(key)) {
      if (typeof asset.executable !== 'string') fail(`${label} ${key} 에 executable 이 없어.`);
      checkExecutable(key, asset.executable, `${label} ${key}`);
    }
    if (assetsDir) {
      const file = join(assetsDir, basename(new URL(asset.url).pathname));
      if (!existsSync(file)) fail(`${label} ${key} 파일이 자산 폴더에 없어: ${file}`);
      if (statSync(file).size !== asset.size) fail(`${label} ${key} 크기가 서명 내용과 달라: ${file}`);
      if (sha256File(file) !== asset.sha256) fail(`${label} ${key} SHA-256 이 서명 내용과 달라: ${file}`);
      if (sidecar) checkSha256Sidecar(file, asset.sha256);
    }
  }
}

/** Check payload.changes { version, items } against payload.version and release note rules, including the app parser's 30-item limit. */
function checkChanges(changes, version) {
  if (typeof changes !== 'object' || changes === null || Array.isArray(changes)) fail('changes 모양이 틀려.');
  if (changes.version !== version) fail(`changes.version(${JSON.stringify(changes.version)})이 payload.version(${JSON.stringify(version)})과 달라.`);
  if (!Array.isArray(changes.items) || changes.items.length < 1 || changes.items.length > 30) fail('changes.items 는 1~30개 배열이어야 해.');
  const problems = changes.items.flatMap((item, index) => checkItem(item, `changes.items[${index}]`));
  if (problems.length) fail(`changes 항목이 정책에 맞지 않아:\n${problems.map((line) => `- ${line}`).join('\n')}`);
}

/** Check desktop and link assets plus serverAssets when present. */
function checkAssets(info, assetsDir) {
  checkAssetGroup(info.assets, PLATFORMS, '자산', assetsDir);
  if (info.serverAssets !== undefined) checkAssetGroup(info.serverAssets, SERVER_PLATFORMS.map((platform) => `server-${platform}`), '서버 자산', assetsDir, false);
}

/** Fetch <URL>.sha256 as bytes with ?check=<random> to bypass caches. Require HTTP 200. */
async function fetchSha256Sidecar(url) {
  const target = new URL(`${url}.sha256`);
  target.searchParams.set('check', randomBytes(8).toString('hex'));
  let response;
  try { response = await fetch(target, { cache: 'no-store' }); } catch (error) { return fail(`공개 .sha256 을 받지 못했어: ${url}.sha256 (${error.message})`); }
  if (response.status !== 200) fail(`공개 .sha256 상태가 200 이 아니야(${response.status}): ${url}.sha256`);
  return Buffer.from(await response.arrayBuffer());
}

/** Check each desktop and link asset's public .sha256 for "<sha256>  <URL basename>\n". */
async function checkRemoteSha256(group) {
  for (const [key, asset] of Object.entries(group)) {
    const expected = `${asset.sha256}  ${basename(new URL(asset.url).pathname)}\n`;
    const text = (await fetchSha256Sidecar(asset.url)).toString('utf8');
    if (text !== expected) fail(`자산 ${key} 의 공개 .sha256 내용이 서명 내용과 달라: ${asset.url}.sha256`);
  }
}

/** For each --file <asset path>[=<public URL>], compare the computed hash with its .sha256 and optionally compare public and local copies. */
async function checkFiles(specs) {
  if (specs.length === 0) fail('--file 이 하나 이상 필요해.');
  const results = [];
  for (const spec of specs) {
    const match = /=(https?:\/\/.*)$/.exec(spec);
    const pathText = match ? spec.slice(0, match.index) : spec;
    const url = match ? checkUrl(match[1]) : null;
    if (pathText === '') fail(`--file 은 <자산 경로>[=<공개 주소>] 모양이어야 해: ${spec}`);
    const path = resolve(pathText);
    if (!existsSync(path)) fail(`자산 파일이 없어: ${path}`);
    const sha256 = sha256File(path);
    checkSha256Sidecar(path, sha256);
    if (url !== null) {
      const urlName = basename(new URL(url).pathname);
      if (urlName !== basename(path)) fail(`공개 주소의 파일 이름(${urlName})이 로컬 파일 이름(${basename(path)})과 달라: ${url}`);
      const remote = await fetchSha256Sidecar(url);
      if (!remote.equals(readFileSync(`${path}.sha256`))) fail(`공개 .sha256 이 로컬 .sha256 과 바이트가 달라: ${url}.sha256`);
    }
    results.push({ file: path, sha256, remoteChecked: url !== null });
  }
  console.log(JSON.stringify({ files: results }, null, 2));
}

async function verifyFeed(values) {
  const feedPath = resolve(need(values, 'feed'));
  const publicBase64 = need(values, 'public');
  let feed;
  try { feed = JSON.parse(readFileSync(feedPath, 'utf8')); } catch (error) { fail(`갱신 정보를 읽지 못했어: ${error.message}`); }
  if (feed?.format !== 1 || typeof feed.keyId !== 'string' || typeof feed.payload !== 'string' || typeof feed.signature !== 'string') {
    fail('갱신 정보 겉 모양이 맞지 않아.');
  }
  const publicKey = createPublicKey({ key: Buffer.from(publicBase64, 'base64'), format: 'der', type: 'spki' });
  const ok = verify(null, Buffer.from(feed.payload, 'utf8'), publicKey, Buffer.from(feed.signature, 'base64'));
  if (!ok) fail('서명이 맞지 않아.');
  const info = JSON.parse(feed.payload);
  if (info.changes !== undefined) checkChanges(info.changes, info.version);
  checkAssets(info, values['assets-dir'] ? resolve(values['assets-dir']) : null);
  if (values['remote-sha256'] === true) await checkRemoteSha256(info.assets);
  console.log(JSON.stringify({ keyId: feed.keyId, verified: true, info }, null, 2));
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'keygen') keygen(parseArgs(rest));
else if (command === 'make') {
  const values = parseArgs(rest, ['asset', 'server-asset'], ['first']);
  make(values, values.asset ?? [], values['server-asset'] ?? []);
} else if (command === 'verify') await verifyFeed(parseArgs(rest, [], ['remote-sha256']));
else if (command === 'sha256') await checkFiles(parseArgs(rest, ['file'])['file'] ?? []);
else fail('명령은 keygen, make, verify, sha256 중 하나야.');
