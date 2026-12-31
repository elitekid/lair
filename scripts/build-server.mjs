import { build } from 'esbuild';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { buildNative } from '../native/build.mjs';
import { buildDocuments } from '../src/documents/build.mjs';
import { checkPersonalPaths } from './check-personal-paths.mjs';
import { writeBundledNotices } from './bundled-notices.mjs';
import { writeRustNotices } from './rust-notices.mjs';

const nodeExternal = ['bufferutil', 'utf-8-validate'];
await mkdir('dist/server', { recursive: true });
await mkdir('dist/backend', { recursive: true });
await mkdir('dist/remote', { recursive: true });

const bundles = await Promise.all([
  build({
    entryPoints: ['src/server/cli.ts'],
    outfile: 'dist/server/cli.cjs',
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    sourcemap: false,
  }),
  build({
    entryPoints: ['src/server/backend-worker.ts'],
    outfile: 'dist/server/backend-worker.cjs',
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['original-fs'],
    sourcemap: false,
  }),
  build({
    entryPoints: ['src/computer-use/browser-script-worker.ts'],
    outfile: 'dist/server/browser-script-worker.cjs',
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    sourcemap: false,
  }),
  build({
    entryPoints: ['src/server/remote-worker.ts'],
    outfile: 'dist/server/remote-worker.cjs',
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: nodeExternal,
    sourcemap: false,
  }),
  build({
    entryPoints: ['src/server/terminal-child.ts'],
    outfile: 'dist/server/terminal-child.cjs',
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['node-pty'],
    sourcemap: false,
  }),
  build({
    entryPoints: ['src/terminal/model-worker.ts'],
    outfile: 'dist/server/model-worker.cjs',
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    sourcemap: false,
  }),
  build({
    entryPoints: ['src/backend/codex-account-watcher.ts'],
    outfile: 'dist/server/codex-account-watcher.cjs',
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    sourcemap: false,
  }),
  build({
    entryPoints: ['src/backend/command-supervisor.ts'],
    outfile: 'dist/server/command-supervisor.cjs',
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    sourcemap: false,
  }),
  build({
    entryPoints: ['src/remote/index.ts'],
    outfile: 'dist/remote/index.cjs',
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: nodeExternal,
    sourcemap: false,
  }),
]);

// Include npm notices for server and remote bundles. The server package ships all of dist/server.
// The terminal screen model (native/vt) follows xterm.js and its serialize addon, which no bundle names.
await writeBundledNotices(bundles, 'dist/server/LICENSE-bundled.txt', [`native/vt (xterm.js)\n\n${(await readFile('node_modules/@xterm/xterm/LICENSE', 'utf8')).trim()}\n`]);

// The document processing worker shares dist/documents with backend-worker in server mode.
await buildDocuments();
const modules = ['bm25', 'engine-import', 'documents', 'jpeg', 'assets', 'processes', 'checkpoints', 'codex-events', 'engine-events', 'agent-tools', 'ocr', 'vt'];
await buildNative('dist/documents', modules);

await writeRustNotices('dist/server/LICENSE-rust.txt', modules);

await copyFile('src/backend/codex-account-windows-helper.ps1', 'dist/server/codex-account-windows-helper.ps1');
await copyFile('src/backend/codex-windows-bootstrap.ps1', 'dist/server/codex-windows-bootstrap.ps1');
// Check only this builder's public output in dist/server.
await checkPersonalPaths(['dist/server']);
console.log('Lair server(5a·5b·5c·5d) 빌드 완료 · dist/server · dist/remote/index.cjs · dist/documents');
