// Build the characterization test harness.
// Bundle the backend child process and gateway entry points as CommonJS in dist/char/. Git ignores dist.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';

await mkdir('dist/char', { recursive: true });

// Windows cannot start a script by its header, so the fake engines need a real executable there.
if (process.platform === 'win32') {
  const built = spawnSync('rustc', ['--edition', '2021', '-O', '-o', 'dist/char/fake-engine.exe', 'test/characterization/harness/fake-engine.rs'],
    { stdio: 'inherit', env: { ...process.env, FAKE_ENGINE_NODE: process.execPath } });
  if (built.status !== 0) throw new Error(`가짜 엔진 실행기를 만들지 못했어: ${built.error?.message ?? `rustc 종료 코드 ${built.status}`}`);
}

const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', sourcemap: false, external: ['electron', 'original-fs'], logLevel: 'warning' };

await Promise.all([
  // Separate bundles prevent the renderer and backend from overwriting policy functions in a shared module.
  build({ ...common, stdin: { resolveDir: process.cwd(), contents: `
    export { browserListedModelIndex } from './src/renderer/listed-model-browser';
    export { browserStartLimit } from './src/renderer/start-limit-browser';
  ` }, outfile: 'dist/char/screen-ratings.cjs' }),
  build({ ...common, stdin: { resolveDir: process.cwd(), contents: `
    import './src/backend/start-account';
    export { processes } from './src/backend/process-native';
    export { startLimit } from './src/logic/start-pick';
  ` }, outfile: 'dist/char/native-ratings.cjs' }),
  // Mirror src/server/backend-worker.ts over child process IPC. Prepend the home directory isolation code.
  build({ ...common, entryPoints: ['test/characterization/harness/worker-entry.mjs'], outfile: 'dist/char/backend-worker.cjs' }),
  // The desktop entry sets previewBrowser: true on the same worker to enable linked account and key storage.
  build({ ...common, entryPoints: ['test/characterization/harness/worker-desktop-entry.mjs'], outfile: 'dist/char/backend-worker-desktop.cjs' }),
  build({ ...common, entryPoints: ['test/characterization/harness/gate-entry.mjs'], outfile: 'dist/char/gate-entry.cjs' }),
  // Write delegation scenarios use repository, checkpoint and change collection entry points in the test process.
  build({ ...common, entryPoints: ['test/characterization/harness/write-fixture-entry.mjs'], outfile: 'dist/char/write-fixture.cjs' }),
]);
console.log('특성화 하니스 번들 완료 · dist/char');
