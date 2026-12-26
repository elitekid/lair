import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export interface ManifestEntry { path: string; size: number; sha256: string; mode: number }
export type ManifestVerdict =
  | { ok: true; files: number; bytes: number; entries: ManifestEntry[] }
  | { ok: false; errors: string[] };

const MANIFEST = 'manifest.json';
const MAX_ERRORS = 20;

function safeRelative(path: unknown): path is string {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false;
  return path.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** List all file paths relative to the root. Report links in errors without following them. */
async function walk(root: string, rel: string, files: Set<string>, errors: string[]): Promise<void> {
  for (const name of await readdir(join(root, rel))) {
    const next = rel ? `${rel}/${name}` : name;
    const info = await lstat(join(root, next));
    if (info.isSymbolicLink()) errors.push(`링크가 있습니다: ${next}`);
    else if (info.isDirectory()) await walk(root, next, files, errors);
    else if (info.isFile()) files.add(next);
    else errors.push(`일반 파일이 아닙니다: ${next}`);
  }
}

/**
 * Check sizes, SHA-256 hashes and permissions against the root manifest.json. Reject links and unlisted files except manifest.json itself.
 * Both install and update can verify an extracted package or a copied release directory.
 */
export async function verifyPackageManifest(root: string): Promise<ManifestVerdict> {
  const errors: string[] = [];
  const fail = (): ManifestVerdict => ({ ok: false, errors: errors.slice(0, MAX_ERRORS) });
  let manifest: { format?: unknown; files?: unknown };
  try {
    const manifestInfo = await lstat(join(root, MANIFEST));
    if (!manifestInfo.isFile()) return { ok: false, errors: [`${MANIFEST} 파일이 일반 파일이 아닙니다.`] };
    manifest = JSON.parse(await readFile(join(root, MANIFEST), 'utf8')) as typeof manifest;
  } catch (error) {
    return { ok: false, errors: [`${MANIFEST} 파일을 읽지 못했습니다: ${(error as Error).message}`] };
  }
  if (manifest.format !== 1 || !Array.isArray(manifest.files)) return { ok: false, errors: [`${MANIFEST} 형식이 맞지 않습니다(format 1 과 files 목록이 필요합니다).`] };

  const entries: ManifestEntry[] = [];
  const listed = new Set<string>();
  for (const item of manifest.files as Array<Partial<ManifestEntry>>) {
    if (!item || !safeRelative(item.path) || item.path === MANIFEST || !Number.isInteger(item.size) || (item.size as number) < 0
      || typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256) || !Number.isInteger(item.mode) || (item.mode as number) < 0 || (item.mode as number) > 0o7777) {
      errors.push(`파일 목록의 항목이 잘못되었습니다: ${typeof item?.path === 'string' ? item.path : JSON.stringify(item)}`);
      continue;
    }
    if (listed.has(item.path)) { errors.push(`파일 목록에 같은 경로가 두 번 있습니다: ${item.path}`); continue; }
    listed.add(item.path);
    entries.push(item as ManifestEntry);
  }
  if (errors.length) return fail();

  const present = new Set<string>();
  try { await walk(root, '', present, errors); } catch (error) { errors.push(`폴더를 읽지 못했습니다: ${(error as Error).message}`); return fail(); }
  for (const path of present) if (path !== MANIFEST && !listed.has(path)) errors.push(`파일 목록에 없는 파일이 있습니다: ${path}`);

  let bytes = 0;
  for (const entry of entries) {
    if (errors.length >= MAX_ERRORS) break;
    if (!present.has(entry.path)) { errors.push(`파일 목록에 있는 파일이 없습니다: ${entry.path}`); continue; }
    const full = join(root, entry.path);
    const info = await lstat(full);
    if (info.size !== entry.size) { errors.push(`크기가 다릅니다: ${entry.path} (${info.size} ≠ ${entry.size})`); continue; }
    if ((info.mode & 0o777) !== (entry.mode & 0o777)) { errors.push(`권한이 다릅니다: ${entry.path} (${(info.mode & 0o777).toString(8)} ≠ ${(entry.mode & 0o777).toString(8)})`); continue; }
    if (await hashFile(full) !== entry.sha256) { errors.push(`SHA-256 이 다릅니다: ${entry.path}`); continue; }
    bytes += info.size;
  }
  return errors.length ? fail() : { ok: true, files: entries.length, bytes, entries };
}

const SERVER_WORKERS = ['cli.cjs', 'backend-worker.cjs', 'remote-worker.cjs', 'terminal-child.cjs', 'model-worker.cjs', 'codex-account-watcher.cjs', 'command-supervisor.cjs'];

/**
 * Check for the launcher, Node, server workers, web manifest, document tools, node-pty and its platform prebuild.
 * Manifest verification only checks that files match the list. It cannot detect missing requirements in the list itself.
 * Require exactly 0755 for bin/lair, node/bin/node and the macOS Vision helper. Return all omissions together.
 */
export async function verifyRequiredLayout(root: string, platform: string): Promise<{ ok: true } | { ok: false; errors: string[] }> {
  const errors: string[] = [];
  const need = async (rel: string, mode?: number): Promise<void> => {
    let info;
    try { info = await lstat(join(root, rel)); } catch { errors.push(`필수 파일이 없습니다: ${rel}`); return; }
    if (!info.isFile()) { errors.push(`필수 파일이 일반 파일이 아닙니다: ${rel}`); return; }
    if (info.size === 0) { errors.push(`필수 파일이 비어 있습니다: ${rel}`); return; }
    if (mode !== undefined && (info.mode & 0o777) !== mode) errors.push(`필수 파일의 실행 권한이 ${mode.toString(8).padStart(4, '0')} 값이 아닙니다: ${rel} (${(info.mode & 0o777).toString(8)})`);
  };
  await need('bin/lair', 0o755);
  await need('node/bin/node', 0o755);
  for (const name of SERVER_WORKERS) await need(`app/dist/server/${name}`);
  await need(`app/dist/documents/native/processes-${platform}.node`);
  await need(`app/dist/documents/native/checkpoints-${platform}.node`);
  await need(`app/dist/documents/native/codex-events-${platform}.node`);
  await need(`app/dist/documents/native/agent-tools-${platform}.node`);
  await need(`app/dist/documents/native/engine-events-${platform}.node`);
  await need(`app/dist/documents/native/documents-${platform}.node`);
  for (const name of ['manifest.json', 'index.html', 'work.html']) await need(`app/dist/web/${name}`);
  // Check the document worker (backend/documents.ts opens dist/documents/worker.cjs) and its assets.
  // Require only OCR components used on this OS. Ignore placeholders added by package-server.mjs for older updaters.
  const ocr = platform.startsWith('darwin-') ? ['vision.node'] : [
    `native/ocr-${platform}.node`, 'lang/eng.traineddata', 'lang/kor.traineddata',
  ];
  // The document worker launches the macOS Vision helper, so check execute permissions too.
  for (const rel of ['worker.cjs', ...ocr]) await need(`app/dist/documents/${rel}`, rel === 'vision.node' ? 0o755 : undefined);
  // Only layouts shared with older releases need both files. Later packages may omit this directory.
  const legacyPdf = await lstat(join(root, 'app/dist/documents/pdfjs')).then(() => true, () => false);
  if (legacyPdf) {
    for (const name of ['pdf.mjs', 'pdf.worker.mjs']) await need(`app/dist/documents/pdfjs/${name}`);
  }
  await need('app/node_modules/node-pty/package.json');
  // Terminal startup needs node-pty's package.json main entry and the JavaScript it loads from lib.
  let ptyMain = 'lib/index.js';
  try {
    const main = (JSON.parse(await readFile(join(root, 'app/node_modules/node-pty/package.json'), 'utf8')) as { main?: unknown }).main;
    if (typeof main === 'string' && main) ptyMain = main.replace(/^\.\//, '');
  } catch { /* need already reported package.json issues */ }
  if (ptyMain.split('/').includes('..') || isAbsolute(ptyMain)) errors.push(`node-pty main 이 패키지 밖을 가리킵니다: ${ptyMain}`);
  else await need(`app/node_modules/node-pty/${ptyMain}`);
  for (const name of ['terminal.js', 'unixTerminal.js', 'utils.js', 'eventEmitter2.js', 'types.js', 'interfaces.js']) await need(`app/node_modules/node-pty/lib/${name}`);
  await need(`app/node_modules/node-pty/prebuilds/${platform}/pty.node`);
  return errors.length ? { ok: false, errors: errors.slice(0, MAX_ERRORS) } : { ok: true };
}
