import { build, transform } from 'esbuild';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { chmod, cp, mkdir, copyFile, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { buildNative } from '../native/build.mjs';
import { buildComputerUse } from '../native/computer-use/build.mjs';
import { writeRustNotices } from './rust-notices.mjs';
import { buildDocuments } from '../src/documents/build.mjs';
import { checkDictionaryTypes, checkMigrated, fillHtml, loadRuntimeLookups, reportRemaining } from './i18n-check.mjs';
import { webAppCss } from './web-tokens.mjs';
import { writePhoneWireText } from './phone-wire-text.mjs';
import { writeTerminalStyleIds } from './terminal-style-ids.mjs';
import { writeScheduleLists } from './schedule-lists.mjs';
import { writeThemeTokenCopies } from './theme-token-copies.mjs';
import { checkPersonalPaths } from './check-personal-paths.mjs';
import { buildAppActions } from './build-app-actions.mjs';
import { checkHotspots } from './hotspot-ratchet.mjs';
import { checkText } from './i18n-ratchet.mjs';
import { releaseNotesDefine } from './release-notes.mjs';
import { patchLairFragment, tokenizeRadius } from './lair-css-fragments.mjs';
import { writeIconSetScripts } from './icon-sets-out.mjs';
import { fillBrand } from './brand.mjs';
import { MIT_TERMS } from './bundled-notices.mjs';

// Fail the build if a hotspot file exceeds its line limit.
{
  const hotspots = checkHotspots({ requireTight: false });
  if (!hotspots.ok) {
    for (const problem of hotspots.problems) console.error(problem);
    process.exit(1);
  }
}

async function packageNotice(pkg, outfile, { licenseFile, spdx }) {
  const folder = `node_modules/${pkg}`;
  const licensePath = `${folder}/${licenseFile}`;
  if (!existsSync(licensePath)) throw new Error(`${pkg}의 라이선스 파일 ${licenseFile}을 찾지 못했어.`);
  const manifest = JSON.parse(await readFile(`${folder}/package.json`, 'utf8'));
  if (manifest.name !== pkg) throw new Error(`${pkg} package.json name이 ${manifest.name ?? '(없음)'}라서 기대 ${pkg}와 달라.`);
  if (!manifest.version?.trim()) throw new Error(`${pkg} package.json version이 비어 있어.`);
  const license = typeof manifest.license === 'string' ? manifest.license : manifest.license?.type;
  if (license !== spdx) throw new Error(`${pkg} package.json license가 ${license ?? '(없음)'}라서 기대 ${spdx}와 달라.`);
  const body = (await readFile(licensePath, 'utf8')).trim();
  if (!body) throw new Error(`${pkg} 라이선스 전문이 비어 있어.`);
  await mkdir(outfile.replace(/\/[^/]+$/, ''), { recursive: true });
  await writeFile(outfile, `${pkg}@${manifest.version}\n\n${body}\n`);
}

// For on-device dictation, Macs use the compute-window patch in vendor/whisper. Windows and Linux x64 use the npm Vulkan
// build and a patched AVX2 CPU build from vendor/whisper. Other platforms copy only the host's stock npm binaries.
// desktop/speech.ts tries Vulkan first and falls back to CPU if loading fails or no GPU is available.
// The app reads the load order from dist/speech/native.json at runtime. Packaging Windows on Mac regenerates this list.
const platform = `${process.platform}-${process.arch}`;
const npmNative = suffix => ({ from: `node_modules/@fugood/node-whisper-${platform}${suffix}`, name: `${platform}${suffix}`, fastWindow: false, vulkan: suffix === '-vulkan' });
const macNative = name => ({ from: `vendor/whisper/${name}`, name, fastWindow: true, vulkan: false });
const nativeSources = process.platform === 'darwin' ? [macNative(platform)]
  // The stock x64 CPU builds on npm have no AVX: nearly a minute per chunk on Windows, minutes on Linux.
  : platform === 'win32-x64' || platform === 'linux-x64' ? [npmNative('-vulkan'), { from: `vendor/whisper/${platform}`, name: platform, fastWindow: true, vulkan: false }]
  : [npmNative('-vulkan'), npmNative('')];
// Fail if files defining remote behavior change without a REMOTE_VERSION bump.
// Use --accept-remote-fingerprint for changes that preserve behavior. A version bump records both version and fingerprint.
// Regenerate schedule format lists before computing the fingerprint.
await writeScheduleLists();
await writeThemeTokenCopies();
{
  // Wire dictionaries (src/shared/i18n/wire*.ts) are part of the remote contract. Key or argument changes affect the fingerprint.
  // Include both validators extracted from contracts for question answers and tool form responses from remote computers and phones.
  // Session state sends run and attachment permission fields from src/shared/session-run.ts to remote computers.
  const files = ['src/shared/contracts.ts', 'src/shared/first-run.ts', 'src/shared/evidence-types.ts', 'src/shared/app-action-wire.ts', 'src/shared/delegation-types.ts', 'src/shared/workspace-types.ts', 'src/desktop/preload.ts', 'src/remote/shared.ts', 'src/desktop/guest-mode.ts', 'src/renderer/drafts.ts',
    'src/shared/i18n/wire.ts', 'src/shared/i18n/wire-engine.ts', 'src/shared/i18n/wire-work.ts', 'src/shared/i18n/wire-remote.ts', 'src/shared/i18n/wire-door.ts',
    'src/shared/i18n/wire-mcp.ts', 'src/shared/i18n/wire-github.ts', 'src/shared/i18n/wire-requests.ts', 'src/shared/i18n/wire-setup.ts', 'src/shared/i18n/wire-extra.ts',
    'src/shared/i18n/wire-docs.ts',
    'src/shared/requests/notes.ts', 'src/shared/requests/boards.ts', 'src/shared/board-types.ts', 'src/shared/board-video.ts', 'src/logic/elicitation.ts', 'src/backend/approval-shapes.ts', 'src/shared/input-limits.ts', 'src/shared/session-run.ts', 'src/shared/engine-thread.ts', 'src/shared/engine-model.ts',
    // Include external origin approval scopes and permission requests (browser-origins) and their supporting types (preview-agent, TurnBrowser).
    'src/shared/browser-origins.ts', 'src/shared/preview-agent.ts',
    // Schedule and base types extracted from contracts.
    'src/shared/core-types.ts', 'src/shared/schedules.ts',
    // Schedule request variants extracted from contracts.
    'src/shared/requests/ai-tools.ts',
    'src/shared/requests/schedules.ts',
    // Script action requests sent to remote computers.
    'src/shared/requests/task-actions.ts',
    // Include script settings, events and test run reports separately because the request file imports only their type names.
    'src/shared/task-actions.ts',
    // Generated phone format lists determine the meaning of the schedule types that import them.
    'src/shared/schedule-lists.ts',
    // Window IPC channel names, kinds and sender policies used by preload and connected mode.
    'src/shared/ipc-channels.ts',
    // Preload request argument and return types extracted from the channel table.
    'src/shared/ipc-bridge.ts',
    // The known and marker types for request and full-state deltas define compatibility with older hosts and renderers.
    'src/shared/turn-diff.ts',
    // Write delegation limit extracted from contracts.
    'src/shared/delegation-write-limits.ts',
    // Approval types extracted from contracts.
    'src/shared/approval.ts',
    // New session defaults extracted from contracts.
    'src/shared/new-chat-default.ts',
    // Requests to save and read delegation policies extracted from contracts.
    'src/shared/requests/role-policy-actions.ts', 'src/shared/role-policy.ts',
    // Remote requests and session state carry auto-compaction threshold levels, results, allowed values and working directory relocation records.
    'src/shared/requests/auto-compact.ts', 'src/shared/context-limits.ts', 'src/shared/relocation.ts',
    // App update result and status types extracted from contracts.
    'src/shared/app-update.ts',
    // Release notes by version and their request and snapshot fields.
    'src/shared/release-notes.ts', 'src/shared/requests/release-notes.ts',
    'src/logic/request-raise.ts',
    // Hash shared budget types, size tables, budget requests and send and accept requests with the contracts.
    'src/shared/request-budget.ts', 'src/shared/requests/budget.ts', 'src/shared/requests/session-run.ts',
    // Preview tabs, detached windows, renderer messaging and remote browser views. Remote tab results include the tab list.
    'src/shared/preview-tab.ts', 'src/shared/preview-bridge.ts',
    // Remote host action types use the restricted host settings action table.
    'src/shared/host-admin.ts',
    // Derive remote browser view actions from the shared table for gateway view/change checks.
    'src/logic/remote-browser-actions.ts',
    // Hash dictation language and model status types with the contracts that re-export them.
    'src/shared/speech-types.ts', 'src/shared/speech-models.ts',
    // Hash web connection status types with the contracts that re-export them.
    'src/shared/web-connection-types.ts',
    // Contracts re-export continuation types used in remote requests, sessions and settings.
    'src/shared/recovery-types.ts',
    // Contracts re-export file view types for thumbnail sources and previews, including SVG answers. Remote apps receive previews.
    'src/shared/file-view-types.ts',
    // Remote project lists and requests include extra folders and folder and project request variants.
    'src/shared/project.ts', 'src/shared/requests/project-folders.ts', 'src/shared/requests/projects.ts',
    // Remote session lists, settings and requests use the color palette, tag schema, name limit and tag request variants.
    'src/shared/conversation-color.ts', 'src/shared/requests/conversation-tags.ts',
    // Remote UI state and requests include project groups, saved filters and their request variants.
    'src/shared/requests/project-groups.ts',
    // Remote requests and responses for quick answer summaries.
    'src/shared/requests/reply-summary.ts',
    // Remote archive requests and the archived mark on session state, and diagnostic report types extracted from contracts.
    'src/shared/requests/archive.ts', 'src/shared/diagnostics-types.ts',
    // Remote MCP request variants extracted from contracts.
    'src/shared/requests/mcp.ts',
    // Remote worktree requests, including the worktree-list view request.
    'src/shared/requests/worktrees.ts',
    // Remote requests to remove attachments from pending batches.
    'src/shared/requests/attachment-clips.ts',
    'src/shared/requests/system-resources.ts',
    // The remote window bridge shares theme and window close types, including session colors.
    'src/shared/ui-theme-types.ts',
    // Remote engine state includes usage limits for windows and credits.
    'src/shared/limit-types.ts',
    // Remote session state includes changed file summaries, failure kinds, task reports, restart suggestions and plans.
    'src/shared/turn-parts.ts', 'src/shared/request-source.ts',
    // Remote session state and requests carry skill translations and pinned execution settings, including the output folder.
    'src/shared/skill-translate-types.ts', 'src/shared/turn-execution.ts',
    // Remote requests and lists include registered Lair skill scopes, copies and catalogs.
    'src/shared/custom-skill-types.ts',
    // Remote computers and phones use shared memory requests and results, including expiry and candidate status.
    'src/shared/common-memory-types.ts',
    // The phone app copies rule, memory and project instruction requests and the PROJECT_RULE_NAMES allowlist from contracts.ts.
    'src/shared/rules-types.ts',
    // Session summaries sent to remote computers and phones include child session parents and results (SessionParentSummary and related types).
    'src/shared/sub-session-types.ts',
    // Hash the byte-for-byte copy of the phone app's contract/phone-contract.ts to prevent drift.
    'src/remote/phone-contract.ts'];
  const hash = createHash('sha256');
  // Normalize to LF before hashing so CRLF files and Windows checkouts with core.autocrlf=true produce the same fingerprint.
  for (const file of files) hash.update(`${file}\n`).update((await readFile(file, 'utf8')).replace(/\r\n/g, '\n'));
  // Ignore comments by bundling in memory, importing REQUEST_POLICY via a data URL and hashing JSON sorted by kind and field name.
  const policyBundle = await build({ entryPoints: ['src/shared/request-policy.ts'], bundle: true, format: 'esm', platform: 'neutral', write: false });
  const { REQUEST_POLICY } = await import(`data:text/javascript;base64,${Buffer.from(policyBundle.outputFiles[0].text).toString('base64')}`);
  const byName = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);
  const policyRows = Object.entries(REQUEST_POLICY).sort(byName).map(([kind, cells]) => [kind, Object.fromEntries(Object.entries(cells).sort(byName))]);
  hash.update('request-policy\n').update(JSON.stringify(policyRows));
  const fingerprint = hash.digest('hex').slice(0, 16);
  const version = Number(/export const REMOTE_VERSION = (\d+);/.exec(await readFile('src/remote/shared.ts', 'utf8'))?.[1]);
  const recordPath = 'src/remote/fingerprint.json';
  const recorded = existsSync(recordPath) ? JSON.parse(await readFile(recordPath, 'utf8')) : null;
  if (!recorded || process.argv.includes('--accept-remote-fingerprint') || recorded.version !== version) {
    await writeFile(recordPath, `${JSON.stringify({ version, fingerprint, files }, null, 2)}\n`);
  } else if (recorded.fingerprint !== fingerprint) {
    console.error(`원격 판 지문이 바뀌었어(${recorded.fingerprint} → ${fingerprint}). 원격 동작의 뜻이 바뀌었으면 src/remote/shared.ts의 REMOTE_VERSION을 올리고, 아니면 --accept-remote-fingerprint 로 다시 빌드해 줘.`);
    process.exit(1);
  }
}

await writePhoneWireText();
await writeTerminalStyleIds();

await rm('dist/speech/native', { recursive: true, force: true });
const speechNative = [];
for (const source of nativeSources) {
  if (!existsSync(`${source.from}/index.node`)) continue;
  await cp(source.from, `dist/speech/native/${source.name}`, { recursive: true, filter: path => !/(package\.json|README\.md)$/.test(path) });
  speechNative.push({ file: `native/${source.name}/index.node`, fastWindow: source.fastWindow, vulkan: source.vulkan });
}
// Ship the voice activity model and MIT notices for whisper.node, whisper.cpp and Silero VAD with native binaries.
await mkdir('dist/speech', { recursive: true });
if (speechNative.length) await Promise.all(['ggml-silero-v6.2.0.bin', 'LICENSE-whisper.node', 'LICENSE-whisper.cpp', 'LICENSE-silero-vad'].map(name => copyFile(`vendor/whisper/${name}`, `dist/speech/${name}`)));
await writeFile('dist/speech/native.json', JSON.stringify(speechNative));
// Both Mac packages come from one build. Keep the other architecture's module out of the list above; packaging picks it up.
if (process.platform === 'darwin') {
  const other = platform === 'darwin-arm64' ? 'darwin-x64' : 'darwin-arm64';
  if (existsSync(`vendor/whisper/${other}/index.node`)) await cp(`vendor/whisper/${other}`, `dist/speech/native/${other}`, { recursive: true });
}

// Preserve package exports and the relative paths used by the ESM loader and Koffi.
// Cross-packagers replace the two optional native packages for the target CPU.
const speechModules = 'dist/speech/node_modules';
await rm(speechModules, { recursive: true, force: true });
const { packages } = JSON.parse(await readFile('package-lock.json', 'utf8'));
const speechEngine = Object.keys(packages['node_modules/transcribe-cpp'].optionalDependencies)
  .find(name => name.startsWith(`@transcribe-cpp/${platform}-`));
const speechFfi = `@koromix/koffi-${platform}`;
if (speechEngine && (process.platform !== 'linux' ||
    [speechEngine, speechFfi].every(name => existsSync(`node_modules/${name}/package.json`)))) {
  for (const name of ['transcribe-cpp', 'koffi', speechEngine, speechFfi]) {
    const source = `node_modules/${name}`;
    const manifest = JSON.parse(await readFile(`${source}/package.json`, 'utf8'));
    if (manifest.name !== name || manifest.version !== packages[source].version) throw new Error(`${name} 설치 판이 package-lock.json과 달라.`);
    for (const file of await readdir(source, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const path = relative(source, join(file.parentPath, file.name));
      if (/(^|[/\\])(?:node_modules|tests?|examples?|docs?|[^/\\]+\.dSYM)[/\\]/i.test(path)) continue;
      const notice = /licen[cs]e|notice|third.party|copyright/i.test(file.name) || /(^|[/\\])licen[cs]es[/\\]/i.test(path);
      const native = name.startsWith('@') && /\.(?:node|dylib|dll|metallib|so(?:\.\d+)*)$/i.test(file.name);
      if (!notice && !native && !/\.(?:[cm]?js|json)$/i.test(file.name)) continue;
      const target = join(speechModules, name, path);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(source, path), target);
    }
  }
}

// Keep node-pty external. Copy only host runtime files into node_modules beside the helper process,
// excluding source maps, tests and debug symbols. Restore the Mac helper's executable bit stripped by npm.
// When packaging Windows on Mac, the packaging script substitutes Windows binaries.
const ptyTarget = 'dist/terminal/node_modules/node-pty';
await rm('dist/terminal', { recursive: true, force: true });
await mkdir(ptyTarget, { recursive: true });
await copyFile('node_modules/node-pty/package.json', `${ptyTarget}/package.json`);
await copyFile('node_modules/node-pty/LICENSE', `${ptyTarget}/LICENSE`);
await cp('node_modules/node-pty/lib', `${ptyTarget}/lib`, { recursive: true, filter: path => !/(\.map|\.test\.js|testUtils\.test\.js)$/.test(path) });
if (existsSync(`node_modules/node-pty/prebuilds/${platform}`)) {
  await cp(`node_modules/node-pty/prebuilds/${platform}`, `${ptyTarget}/prebuilds/${platform}`, { recursive: true, filter: path => !path.endsWith('.pdb') });
  if (existsSync(`${ptyTarget}/prebuilds/${platform}/spawn-helper`)) await chmod(`${ptyTarget}/prebuilds/${platform}/spawn-helper`, 0o755);
}

// Keep robotjs 0.9.1 external. Copy only the host Node-API prebuild and MIT notice (including libpng) to dist/screen.
// The main process loads it on first remote input. Windows packaging on Mac substitutes Windows binaries.
await rm('dist/screen', { recursive: true, force: true });
await mkdir('dist/screen', { recursive: true });
if (existsSync(`node_modules/robotjs/prebuilds/${platform}/node.napi.node`)) {
  await mkdir(`dist/screen/native/${platform}`, { recursive: true });
  await copyFile(`node_modules/robotjs/prebuilds/${platform}/node.napi.node`, `dist/screen/native/${platform}/robotjs.node`);
}
await copyFile('node_modules/robotjs/LICENSE.md', 'dist/screen/LICENSE-robotjs.txt');
await copyFile('node_modules/robotjs/LICENSES/libpng.txt', 'dist/screen/LICENSE-robotjs-libpng.txt');
await copyFile('src/screen/capture.html', 'dist/screen/capture.html');

// The local model helper has its own repository, which is not published. Ship a built dist/<platform> folder when one is given.
await rm('dist/local-model', { recursive: true, force: true });
if (process.env.LAIR_LOCALMODEL_DIST) await cp(process.env.LAIR_LOCALMODEL_DIST, 'dist/local-model', { recursive: true });

// Put the capture board's system source picker page, renderer and bridge in dist/capture.
await rm('dist/capture', { recursive: true, force: true });
await mkdir('dist/capture', { recursive: true });
await copyFile('src/capture/overlay.html', 'dist/capture/overlay.html');
await copyFile('src/capture/record-bar.html', 'dist/capture/record-bar.html');

// Put the Lair confirmation dialog page, renderer and bridge in dist/dialog.
await rm('dist/dialog', { recursive: true, force: true });
await mkdir('dist/dialog', { recursive: true });
await writeFile('dist/dialog/message-box.html', await fillBrand(await readFile('src/dialog/message-box.html', 'utf8')));
await copyFile('src/dialog/popup-window.html', 'dist/dialog/popup-window.html');

// Collect the document processing worker, assets and notices in dist/documents/.
await buildDocuments();
await buildNative('dist/documents');
await buildComputerUse('dist/computer-use');
await writeRustNotices('dist/documents/LICENSE-rust.txt');

// Generate dist/backend/app-actions.json from contracts for the backend to read at runtime. Fail the build on errors.
await buildAppActions();

// Fail if generated icons are stale after a source SVG change (assets/icon/SOURCE.md).
{
  // Normalize CRLF to LF before hashing to match scripts/make-icons.py across checkouts.
  const hash = createHash('sha256');
  for (const name of ['icon', 'icon-maskable', 'icon-macos', 'mark']) hash.update((await readFile(`assets/icon/${name}.svg`, 'utf8')).replace(/\r\n/g, '\n'));
  const sourceHash = hash.digest('hex');
  const recordedPath = 'assets/icon/generated/source.sha256';
  const recordedHash = existsSync(recordedPath) ? (await readFile(recordedPath, 'utf8')).trim() : '';
  if (recordedHash !== sourceHash) throw new Error('아이콘 원본이 바뀌었는데 생성 파일이 낡았어. python3 scripts/make-icons.py 를 돌려.');
}

// Minify all bundles to reduce startup I/O, parsing and backend memory. Omit source maps because packaging lists and hashes dist files.
// keepNames preserves class and function names for errors, logging and other consumers.
// Injected strings such as executeJavaScript survive minification. Update and restart helpers inject function source via toString(),
// so avoid outer references and nested declarations or arrows that trigger keepNames helpers. Method shorthand works (registrations.ts desktopEntry).
// Later steps do not parse dist bundles and only hash web bundles.
const shrunk = options => build({ ...options, minify: true, keepNames: true });
// Load a single UI dictionary file on the first runtime lookup, then reuse its functions.
// Core language selection shares a Symbol.for slot within the process.
const backendTexts = ['browser', 'sidebar', 'work-panels', 'app-actions'];
const backendTextPlugin = {
  name: 'backend-request-text',
  setup(builder) {
    builder.onResolve({ filter: /^\.\/request-text\.cjs$/ }, ({ path }) => ({ path, external: true }));
    builder.onLoad({ filter: /[\\/]shared[\\/]i18n[\\/][\w-]+\.ts$/ }, ({ path }) => {
      const name = path.split(/[\\/]/).pop().slice(0, -3);
      if (!backendTexts.includes(name)) return;
      return {
        contents: `let text;
          Object.defineProperty(exports, 't', { enumerable: true,
            get: () => text ??= require('./request-text.cjs')[${JSON.stringify(name)}] });`,
      };
    });
  },
};
const backendOptions = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', charset: 'utf8' };
await Promise.all([
  // Renderer and bridge for the hidden remote screen capture window.
  shrunk({ entryPoints: ['src/screen/capture.ts'], outfile: 'dist/screen/capture.js', bundle: true, platform: 'browser', format: 'iife', target: 'chrome140' }),
  shrunk({ entryPoints: ['src/screen/capture-preload.ts'], outfile: 'dist/screen/capture-preload.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' }),
  // Renderer and bridge for the capture board picker.
  shrunk({ entryPoints: ['src/capture/overlay.ts'], outfile: 'dist/capture/overlay.js', bundle: true, platform: 'browser', format: 'iife', target: 'chrome140' }),
  shrunk({ entryPoints: ['src/capture/overlay-preload.ts'], outfile: 'dist/capture/overlay-preload.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' }),
  // Renderer and bridge for the video recording toolbar.
  shrunk({ entryPoints: ['src/capture/record-bar.ts'], outfile: 'dist/capture/record-bar.js', bundle: true, platform: 'browser', format: 'iife', target: 'chrome140' }),
  shrunk({ entryPoints: ['src/capture/record-bar-preload.ts'], outfile: 'dist/capture/record-bar-preload.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' }),
  // Renderer and bridge for the Lair confirmation dialog.
  shrunk({ entryPoints: ['src/dialog/message-box.ts'], outfile: 'dist/dialog/message-box.js', bundle: true, platform: 'browser', format: 'iife', target: 'chrome140' }),
  shrunk({ entryPoints: ['src/dialog/message-box-preload.ts'], outfile: 'dist/dialog/message-box-preload.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' }),
  // Address bar and bridge for small page windows.
  shrunk({ entryPoints: ['src/dialog/popup-window.ts'], outfile: 'dist/dialog/popup-window.js', bundle: true, platform: 'browser', format: 'iife', target: 'chrome140' }),
  shrunk({ entryPoints: ['src/dialog/popup-window-preload.ts'], outfile: 'dist/dialog/popup-window-preload.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' }),
  // The hidden font probe bridge opens binary font data with FontFace.
  shrunk({ entryPoints: ['src/desktop/theme/font-check-preload.ts'], outfile: 'dist/desktop/theme/font-check-preload.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' }),
  // The hidden background image bridge decodes, resizes and encodes outside the main process.
  shrunk({ entryPoints: ['src/desktop/theme/image-render-preload.ts'], outfile: 'dist/desktop/theme/image-render-preload.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' }),
  shrunk({ entryPoints: ['src/desktop/image-blur-worker.ts'], outfile: 'dist/desktop/image-blur-worker.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22' }),
  shrunk({ entryPoints: ['src/terminal/index.ts'], outfile: 'dist/terminal/index.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['node-pty'], target: 'node22' }),
  // The helper launches the terminal screen model worker from its own directory.
  shrunk({ entryPoints: ['src/terminal/model-worker.ts'], outfile: 'dist/terminal/model-worker.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22' }),
  // The main process sends this version's notes to connected computers in update state (src/desktop/update/current-notes.ts).
  shrunk({ entryPoints: ['src/desktop/main.ts'], outfile: 'dist/desktop/main.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'original-fs'], target: 'node22', define: releaseNotesDefine() }),
  // The app runs the lair CLI as a Node bundle with ELECTRON_RUN_AS_NODE=1, so it must avoid importing electron.
  // The computer use runner of Windows and Linux, run by the app executable as Node.
  shrunk({ entryPoints: ['src/computer-use/runner.ts'], outfile: 'dist/computer-use/runner.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22' }),
  shrunk({ entryPoints: ['src/computer-use/browser-script-worker.ts'], outfile: 'dist/backend/browser-script-worker.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22' }),
  shrunk({ entryPoints: ['src/cli/lair.ts'], outfile: 'dist/cli/lair.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22' }),
  // qr-read.ts launches the two-factor QR reader worker from the directory containing main.cjs.
  shrunk({ entryPoints: ['src/desktop/browser/qr-worker.ts'], outfile: 'dist/desktop/qr-worker.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22' }),
  // job.ts launches the browser login import worker beside main.cjs. The worker has no electron import.
  // The app runs the Chrome extension's Native Messaging host (src/desktop/browser/chrome/host.ts) with ELECTRON_RUN_AS_NODE=1.
  shrunk({ entryPoints: ['src/desktop/browser/chrome/host.ts'], outfile: 'dist/desktop/browser-bridge-host.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22' }),
  shrunk({ entryPoints: ['src/desktop/browser/import/worker.ts'], outfile: 'dist/desktop/browser-import-worker.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22' }),
  shrunk({ entryPoints: ['src/speech/index.ts'], outfile: 'dist/speech/index.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['transcribe-cpp', 'koffi'] }),
  // Omit optional ws dependencies (bufferutil, utf-8-validate) from the remote gateway helper.
  shrunk({ entryPoints: ['src/remote/index.ts'], outfile: 'dist/remote/index.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['bufferutil', 'utf-8-validate'] }),
  // The main process loads the guest connection module only for guest mode and connection registration.
  shrunk({ entryPoints: ['src/desktop/remote-guest.ts'], outfile: 'dist/desktop/remote-guest.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'bufferutil', 'utf-8-validate'], target: 'node22' }),
  shrunk({ entryPoints: ['src/desktop/preload.ts'], outfile: 'dist/desktop/preload.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' }),
  shrunk({ ...backendOptions, entryPoints: ['src/backend/index.ts'], outfile: 'dist/backend/index.cjs', external: ['original-fs'],
    plugins: [backendTextPlugin] }),
  shrunk({ ...backendOptions, outfile: 'dist/backend/request-text.cjs', stdin: {
    resolveDir: 'src/shared/i18n',
    contents: backendTexts.map(name => `exports["${name}"] = require('./${name}').t;`).join('\n'),
  } }),
  shrunk({ entryPoints: ['src/backend/codex-account-watcher.ts'], outfile: 'dist/backend/codex-account-watcher.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22' }),
  // The backend launches the delegated command supervisor as a detached fork.
  shrunk({ entryPoints: ['src/backend/command-supervisor.ts'], outfile: 'dist/backend/command-supervisor.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22' }),
  // Embed published release-notes.json versions (excluding next) as a constant only in the renderer bundle.
  shrunk({ entryPoints: ['src/renderer/app.ts'], outfile: 'dist/renderer/app.js', bundle: true, platform: 'browser', format: 'iife', target: 'chrome140', define: releaseNotesDefine() }),
  shrunk({ entryPoints: ['src/web/app.ts'], outfile: 'dist/web/app.js', bundle: true, platform: 'browser', format: 'iife', target: 'chrome140' }),
  shrunk({ entryPoints: ['src/renderer/md-changes/code-lines.ts'], outfile: 'dist/renderer/code-lines.js', bundle: true, platform: 'browser', format: 'iife', target: 'chrome140' }),
]);
await mkdir('dist/web', { recursive: true });
await writeFile('dist/web/index.html', await fillBrand(await readFile('src/web/index.html', 'utf8')));
await writeFile('dist/web/app.css', await webAppCss());
// Window, notification, tray and favicon assets share paths and manifest keys with build-web.mjs (assets/icon/SOURCE.md).
await mkdir('dist/desktop/icons', { recursive: true });
await Promise.all(['app.png', 'app.ico', 'mac-dock.png'].map(name => copyFile(`assets/icon/generated/${name}`, `dist/desktop/icons/${name}`)));
await mkdir('dist/web/icons', { recursive: true });
await Promise.all(['favicon.ico', 'icon.svg', 'apple-touch-icon.png', 'notification-badge.png'].map(name => copyFile(`assets/icon/generated/web/${name}`, `dist/web/icons/${name}`)));
// Preserve other manifest entries whose files still exist so rerunning build.mjs after build-web retains workspace entries.
// These files and hashes come from the last web build. Rerun build-web.mjs after renderer changes.
{
  const manifest = {};
  let previous = {};
  try {
    const parsed = JSON.parse(await readFile('dist/web/manifest.json', 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) previous = parsed;
  } catch {}
  for (const [key, entry] of Object.entries(previous)) {
    const file = entry?.file;
    if (typeof file !== 'string' || isAbsolute(file) || file.split(/[\\/]/).includes('..')) continue;
    if (existsSync(join('dist/web', file))) manifest[key] = entry;
  }
  for (const [key, file] of [['index.html', 'index.html'], ['app.css', 'app.css'], ['app.js', 'app.js']]) {
    const text = await readFile(`dist/web/${file}`, 'utf8');
    manifest[key] = { file, hash: createHash('sha256').update(text).digest('hex').slice(0, 16) };
  }
  for (const name of ['favicon.ico', 'icon.svg', 'apple-touch-icon.png', 'notification-badge.png']) {
    const data = await readFile(`dist/web/icons/${name}`);
    manifest[`icons/${name}`] = { file: `icons/${name}`, hash: createHash('sha256').update(data).digest('hex').slice(0, 16), access: 'public' };
  }
  await writeFile('dist/web/manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
}
// Copy the Windows helper and bootstrap for additional Codex accounts to dist/backend on all platforms.
await copyFile('src/backend/codex-account-windows-helper.ps1', 'dist/backend/codex-account-windows-helper.ps1');
await copyFile('src/backend/codex-windows-bootstrap.ps1', 'dist/backend/codex-windows-bootstrap.ps1');
// Apache-2.0 notice and full license for the translated official skill catalog (src/shared/skill-catalog.json).
await copyFile('licenses/skill-catalog-NOTICE.txt', 'dist/backend/LICENSE-skill-catalog-NOTICE.txt');
await copyFile('licenses/LICENSE-Apache-2.0.txt', 'dist/backend/LICENSE-skill-catalog-Apache-2.0.txt');

// Bundle CodeMirror 6 separately and load it when the diff editor first opens.
// Collect the full licenses of all bundled components (all MIT) in one file.
const codeView = await build({ entryPoints: ['src/renderer/code-view/index.ts'], outfile: 'dist/renderer/code-view.js', bundle: true, platform: 'browser',
  format: 'iife', target: 'chrome140', minify: true, keepNames: true, metafile: true });
const bundled = new Set(Object.keys(codeView.metafile.inputs).map(path => /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1]).filter(Boolean));
const notices = [];
for (const name of [...bundled].sort()) {
  const folder = `node_modules/${name}`;
  const license = (await readdir(folder)).find(file => /^licen[cs]e(\.md|\.txt)?$/i.test(file));
  const { version } = JSON.parse(await readFile(`${folder}/package.json`, 'utf8'));
  if (!license) throw new Error(`${name}의 라이선스 파일을 찾지 못했어.`);
  notices.push(`${name}@${version}\n\n${(await readFile(`${folder}/${license}`, 'utf8')).trim()}\n`);
}
await writeFile('dist/renderer/LICENSE-codemirror.txt', notices.join('\n----------------------------------------\n\n'));
// Chat Markdown and syntax highlighting ship in the renderer bundle (dist/renderer/app.js).
await Promise.all([
  packageNotice('marked', 'dist/renderer/LICENSE-marked.txt', { licenseFile: 'LICENSE.md', spdx: 'MIT' }),
  packageNotice('highlight.js', 'dist/renderer/LICENSE-highlight.js.txt', { licenseFile: 'LICENSE', spdx: 'BSD-3-Clause' }),
]);
// Remote gateway and guest connection dependencies ship in dist/remote/index.cjs and dist/desktop/remote-guest.cjs.
await Promise.all([
  packageNotice('ws', 'dist/remote/LICENSE-ws.txt', { licenseFile: 'LICENSE', spdx: 'MIT' }),
  packageNotice('valibot', 'dist/remote/LICENSE-valibot.txt', { licenseFile: 'LICENSE.md', spdx: 'MIT' }),
]);

// Concatenate style fragments in numeric order as in scripts/build-css.mjs, then append syntax themes and app styles.
const lairCss = 'src/renderer/lair/css';
const parts = (await readdir(lairCss)).filter(name => /^\d\d-.*\.css$/.test(name)).sort();
// Keep both GitHub light and dark themes for chat code. The previous app swapped links. This app bundles styles in one file,
// so scope each rule by theme. Both source files are unchanged copies from the previous app's public/css/vendor.
function scopeRules(text, scope) {
  const notes = text.match(/\/\*![\s\S]*?\*\//g) ?? [];
  const body = text.replace(/\/\*[\s\S]*?\*\//g, '');
  if (body.includes('@')) throw new Error(`${scope} 범위를 붙일 수 없는 규칙(@)이 코드 강조 스타일에 있어.`);
  const scoped = body.replace(/([^{}]+)\{([^{}]*)\}/g, (_, selectors, declarations) =>
    `${selectors.split(',').map(selector => `${scope} ${selector.trim()}`).join(',')}{${declarations}}`);
  return `${notes.join('\n')}\n${scoped}`;
}
const cssSources = [
  ...await Promise.all(parts.map(async name => ({ path: `${lairCss}/${name}`, text: patchLairFragment(name, await readFile(`${lairCss}/${name}`, 'utf8')) }))),
  { path: `${lairCss}/hljs-github-dark-11.11.1.min.css`, text: scopeRules(await readFile(`${lairCss}/hljs-github-dark-11.11.1.min.css`, 'utf8'), '[data-theme="dark"]') },
  { path: `${lairCss}/hljs-github-11.11.1.min.css`, text: scopeRules(await readFile(`${lairCss}/hljs-github-11.11.1.min.css`, 'utf8'), '[data-theme="light"]') },
  { path: 'node_modules/@xterm/xterm/css/xterm.css', text: await readFile('node_modules/@xterm/xterm/css/xterm.css', 'utf8') },
  // Override hardcoded fragment radii with tokens before app.css so later app and theme overrides still win.
  { path: 'src/renderer/styles/lair-radius.css', text: await readFile('src/renderer/styles/lair-radius.css', 'utf8') },
  { path: 'src/renderer/app.css', text: await readFile('src/renderer/app.css', 'utf8') },
  // Append shared and main styles after app.css, then session reference chips last.
  ...await Promise.all(['boot-veil.css', 'panel-kit.css', 'ui-style-common.css', 'ui-style-main.css', 'theme-areas.css', 'theme-controls.css', 'theme-text-scale.css', 'chat-ref.css', 'settings-v2-shell.css', 'settings-v2-theme.css', 'settings-v2-engines.css', 'settings-v2-accounts.css', 'settings-v2-about.css', 'settings-v2-conversation.css', 'settings-v2-mcp-skills.css', 'settings-v2-migrate.css', 'settings-v2-layout.css', 'settings-v2-keyboard.css', 'settings-v2-delegation.css', 'settings-v2-remote.css','start-board.css', 'work-simple-status.css', 'work-simple-rows.css', 'work-simple-card.css', 'reply-extras.css', 'reply-blocks.css', 'reply-files.css'].map(async name => ({ path: `src/renderer/styles/${name}`, text: await readFile(`src/renderer/styles/${name}`, 'utf8') }))),
];

// Check var(--name) references in merged styles, renderer code and HTML against --name definitions.
// Include var(--name, value) because missing definitions lock colors to the fallback (usually dark) across themes.
// Collect runtime definitions from setProperty calls and inline --name declarations in renderer code.
{
  const defined = new Set(cssSources.flatMap(source => [...source.text.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)].map(match => match[1])));
  const codeFiles = (await readdir('src/renderer', { recursive: true })).filter(file => /\.(ts|html)$/.test(file)).map(file => `src/renderer/${file}`);
  const code = await Promise.all(codeFiles.map(async path => ({ path, text: await readFile(path, 'utf8') })));
  const runtime = new Set(code.flatMap(({ text }) => [...text.matchAll(/setProperty\(\s*['"`](--[A-Za-z0-9_-]+)/g), ...text.matchAll(/['"`;{\s](--[A-Za-z0-9_-]+)\s*:/g)]
    .map(match => match[1])));
  // Allow these variables here only. Embedding apps supply them and the original styles provide fallbacks.
  const vendorNames = new Set(['--vscode-scrollbar-shadow']);
  const missing = new Map();
  for (const { path, text } of [...cssSources, ...code]) {
    for (const match of text.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)\s*[,)]/g)) {
      if (defined.has(match[1]) || runtime.has(match[1]) || vendorNames.has(match[1])) continue;
      missing.set(match[1], new Set([...(missing.get(match[1]) ?? []), path]));
    }
  }
  if (missing.size) throw new Error(`정의 없는 색 이름을 썼어: ${[...missing].map(([name, where]) => `${name}(${[...where].join(', ')})`).join(' · ')}`);
}
// A :has() selector whose final target starts with * or : can force document-wide style recalculation on a single insertion.
// Split on commas and combinators only outside parentheses, brackets and strings.
{
  const splitOutside = (text, isCut) => {
    const out = [];
    let depth = 0, quote = '', start = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quote) { if (ch === '\\') i += 1; else if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(' || ch === '[') depth += 1;
      else if (ch === ')' || ch === ']') depth -= 1;
      else if (depth === 0 && isCut(ch)) { out.push(text.slice(start, i)); start = i + 1; }
    }
    out.push(text.slice(start));
    return out;
  };
  const bad = [];
  for (const { path, text } of cssSources) {
    const body = text.replace(/\/\*[\s\S]*?\*\//g, '');
    // Read the selector list before each opening brace, including nested rules in @media and @container.
    for (const match of body.matchAll(/(?:^|[{};])([^{};@]+)\{/g)) {
      for (const selector of splitOutside(match[1], ch => ch === ',')) {
        if (!selector.includes(':has(')) continue;
        const last = splitOutside(selector.trim(), ch => /[\s>+~]/.test(ch)).filter(Boolean).pop() ?? '';
        if (last.startsWith('*') || last.startsWith(':')) bad.push(`${selector.trim().replace(/\s+/g, ' ')} (${path})`);
      }
    }
  }
  if (bad.length) throw new Error(`:has()가 든 선택자의 마지막 대상이 * 나 : 로 시작해 문서 전체 스타일을 다시 계산하게 해. 마지막 대상에 클래스·태그를 둬: ${bad.join(' · ')}`);
}
const raw = tokenizeRadius(cssSources.map(source => source.text).join('\n'))
  // Convert absolute icon URLs to paths relative to the app page.
  .replaceAll('url(/icons/ui/', 'url(./icons/ui/');
const css = (await transform(raw, { loader: 'css', minify: true, target: 'chrome140' })).code;
await mkdir('dist/renderer/icons/ui', { recursive: true });
// Give each terminal font its own directory to avoid OFL notice filename collisions (vendor/fonts/*/SOURCE.md).
await rm('dist/renderer/fonts', { recursive: true, force: true });
for (const font of ['d2coding', 'jetbrains-mono'])
  await cp(`vendor/fonts/${font}`, `dist/renderer/fonts/${font}`, { recursive: true, filter: path => !path.endsWith('SOURCE.md') });
// Include full MIT licenses for xterm.js and add-ons in renderer and terminal bundles because copyright notices differ.
// The terminal screen model (native/vt) follows xterm.js too and is covered by the same license.
{
  const { dependencies, devDependencies } = JSON.parse(await readFile('package.json', 'utf8'));
  const names = Object.keys({ ...dependencies, ...devDependencies }).filter(name => name.startsWith('@xterm/')).sort();
  const texts = await Promise.all(names.map(async name => `${name}\n\n${(await readFile(`node_modules/${name}/LICENSE`, 'utf8')
    // Use the same repository's full xterm license for add-ons that lack license files.
    .catch(() => readFile('node_modules/@xterm/xterm/LICENSE', 'utf8'))).trim()}\n`));
  await writeFile('dist/renderer/LICENSE-xterm.txt', texts.join('\n----------------------------------------\n\n'));
}
// Remote registration QR codes use qrcode-generator. The package lacks a license file,
// so ship the source header (copyright and trademark notices) and full MIT license.
{
  const pkg = JSON.parse(await readFile('node_modules/qrcode-generator/package.json', 'utf8'));
  const header = /^\/\/-+\n([\s\S]*?)\/\/-+\n/.exec(await readFile('node_modules/qrcode-generator/dist/qrcode.js', 'utf8'))?.[1]
    .split('\n').map(line => line.replace(/^\/\/ ?/, '')).join('\n').trim();
  if (pkg.license !== 'MIT' || !header?.includes('Copyright (c)')) throw new Error('qrcode-generator의 라이선스를 확인하지 못했어.');
  const copyright = /Copyright \(c\) .+/.exec(header)[0];
  await writeFile('dist/renderer/LICENSE-qrcode-generator.txt', `qrcode-generator@${pkg.version}\n\n${header}\n\n----------------------------------------\n\nMIT License\n\n${copyright}\n\n${MIT_TERMS}\n`);
}
// Full Apache-2.0 license for jsQR in the browser's two-factor QR reader worker.
{
  const pkg = JSON.parse(await readFile('node_modules/jsqr/package.json', 'utf8'));
  const license = await readFile('node_modules/jsqr/LICENSE', 'utf8').catch(() => '');
  if (pkg.license !== 'Apache-2.0' || !license.trim()) throw new Error('jsqr의 라이선스를 확인하지 못했어.');
  await mkdir('dist/desktop', { recursive: true });
  await writeFile('dist/desktop/LICENSE-jsqr.txt', `jsqr@${pkg.version}\n\n${license.trim()}\n`);
}
// Ship a separate notice for inline Phosphor SVGs and paths from vendor/phosphor.
{
  const license = 'vendor/phosphor/LICENSE';
  const source = 'vendor/phosphor/SOURCE.md';
  if (!existsSync(license) || !existsSync(source)) throw new Error('Phosphor 고지 원본을 찾지 못했어.');
  await writeFile('dist/renderer/LICENSE-phosphor.txt',
    `Phosphor Icons (direct assets)\n\n${(await readFile(source, 'utf8')).trim()}\n\n----------------------------------------\n\n${(await readFile(license, 'utf8')).trim()}\n`);
}
// Icon weight scripts (scripts/icon-sets-out.mjs).
await writeIconSetScripts('dist/renderer/icon-sets');
// Fail on remaining Hangul in migrated files or missing HTML dictionary keys. Populate HTML with Korean values.
checkDictionaryTypes();
checkMigrated();
reportRemaining();
// Fail if unclassified Hangul literals in backend or remote code exceed the cap.
{
  const text = checkText({ requireTight: false });
  if (!text.ok) {
    for (const problem of text.problems) console.error(problem);
    process.exit(1);
  }
  console.log(`다국어 래칫: ${text.results.map(({ folder, limit, count }) => `${folder} ${count}/${limit}`).join(' · ')}`);
}
await Promise.all([
  writeFile('dist/renderer/styles.css', css),
  writeFile('dist/renderer/index.html', fillHtml(await fillBrand(await readFile('src/renderer/index.html', 'utf8')), { file: 'src/renderer/index.html', runtime: loadRuntimeLookups().renderer })),
  copyFile('src/renderer/lair/icons/circle-notch.svg', 'dist/renderer/icons/ui/circle-notch.svg'),
]);
// Check only this builder's dist output. The web and server builders check dist/web and dist/server separately.
await checkPersonalPaths(['dist'], ['dist/web', 'dist/server']);
console.log(`Lair 화면 빌드 완료 · 스타일 조각 ${parts.length}개 · 음성 부품 ${speechNative.length ? speechNative.map(item => item.file).join(', ') : '없음'}`);
