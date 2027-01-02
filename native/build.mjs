import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { proveOnce, sharedCompiler } from './shared-cache.mjs';
import { LINUX_CROSS, WINDOWS_ARM64, zigEnv, zigStamp, zigWindowsEnv } from './zig.mjs';

// Generate comparison inputs and expected values only at build time. Skip generation at app startup.
export function processTables() {
  const source = readFileSync('native/processes/index.pruv', 'utf8').replaceAll('\r\n', '\n');
  const login = source.match(new RegExp(String.raw`^pub fn login_stop_plan\(engine: str, windows: bool, has_pid: bool\) -> i64 \{
  if engine != "([a-z0-9-]+)" \|\| !has_pid \{ return (\d); \}
  if windows \{ return (\d); \}
  return (\d);
\}$`, 'm'));
  if (!login) throw new Error('login_stop_plan의 Pruv 형식을 확인해 줘.');

  const [, target, direct, taskkill, group] = login;
  const plans = [target, ''].flatMap(engine => [false, true].flatMap(windows =>
    [false, true].map(hasPid => [engine, windows, hasPid,
      Number(engine !== target || !hasPid ? direct : windows ? taskkill : group)])));

  return { loginStopPlan: plans };
}

// PRUV_ROOT points to Pruv sources (engineimport 0.5.1, documents 0.3.0, main at PRUV_PIN). pruvc and pruv-order are build tools. N-API builds without LLVM. Only the macOS Vision helper (buildVision) needs pruvc with LLVM 22.
const PRUV_PIN = '260e3ab328c7a9c3d65ad8a603a935de2b365d21';
// cross accepts a list of Linux targets or one Windows target (win32-x64 or win32-arm64) alone. The Vision helper runs only on macOS.
export async function buildNative(out, modules, cross) {
  const windows = cross?.find(name => name.startsWith('win32-'));
  if (windows && cross.length !== 1) throw new Error('Windows 교차 빌드는 단독으로 실행해 줘.');
  const requireProcesses = !modules || modules.includes('processes');
  if (!modules || modules.includes('engine-import')) {
    await mkdir(out, { recursive: true });
    for (const file of [
      'engine-import.cjs',
    ]) {
      await copyFile(join('native/engine-import', file), join(out, file));
    }
  }
  const platform = `${process.platform}-${process.arch}`;
  if (!['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64', 'linux-arm64'].includes(platform)) return;
  const arm64Modules = JSON.parse(readFileSync(new URL('./linux-arm64.json', import.meta.url), 'utf8'));
  if (platform === 'linux-arm64') modules = modules ? modules.filter(name => arm64Modules.includes(name)) : arm64Modules;
  const target = resolve(process.env.CARGO_TARGET_DIR || '.local/cargo');
  const cargoBin = join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'bin');
  const PATH = [process.env.PATH, cargoBin].filter(Boolean).join(delimiter);
  try {
    execFileSync('cargo', ['--version'], { env: { ...process.env, PATH } });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (requireProcesses) throw new Error('processes 빌드에 Cargo가 필요해.', { cause: error });
    console.warn('cargo가 없어 네이티브 빌드를 건너뛰어.');
    return;
  }
  const cargo = (cwd, dir, args, env) => execFileSync('cargo',
    ['build', '--release', '--locked', '--target-dir', dir, ...args],
    { cwd, stdio: 'inherit', env: { ...process.env, PATH, PRUV_FIRST_LINK: undefined, ...env } });
  // Run pruvc on the build host. macOS defaults to the current architecture. Set LAIR_MAC_UNIVERSAL=1 for dual-architecture app bundles.
  const mac = [['darwin-arm64', 'aarch64-apple-darwin'], ['darwin-x64', 'x86_64-apple-darwin']];
  const targets = windows ? [[windows, windows === 'win32-arm64' ? WINDOWS_ARM64 : 'x86_64-pc-windows-gnu']]
    : cross ? cross.map(name => [name, LINUX_CROSS[name]])
    : process.platform !== 'darwin' ? [[platform, '']]
    : mac.filter(([name]) => process.env.LAIR_MAC_UNIVERSAL === '1' || name === platform);
  // Modules listed in platforms.json ship only for those systems. An explicit module list still builds one elsewhere (test builds).
  const platforms = JSON.parse(readFileSync(new URL('./platforms.json', import.meta.url), 'utf8'));
  const shipped = module => targets.some(([name]) => !platforms[module] || platforms[module].includes(name.split('-')[0]));
  // Discover modules via native/<name>/Cargo.toml as in desktop packaging.
  const names = modules ?? (await readdir('native')).filter(name => existsSync(join('native', name, 'Cargo.toml')) && shipped(name));
  if (requireProcesses && (!names.includes('processes') || !existsSync('native/processes/Cargo.toml'))) {
    throw new Error(`${platform} 빌드 목록과 native/processes/Cargo.toml을 확인해 줘. processes는 필수야.`);
  }
  // Skip lld symbol ordering on Linux x64 because it raised incremental RSS above TypeScript for PTY and concurrent runs.
  const orderProcesses = name => name === 'darwin-arm64';
  const needOrderTool = names.includes('processes') && targets.some(([name]) => orderProcesses(name));
  // BM25 ships verified generated sources so it builds even without Pruv sources.
  const compiler = names.some(name => name !== 'bm25') && buildCompiler(target, cargo, needOrderTool);
  if (requireProcesses && !compiler) {
    throw new Error('processes 빌드에 필요한 Pruv 소스를 찾지 못했어. PRUV_ROOT를 확인해 줘.');
  }
  if (compiler && (names.includes('engine-import') || names.includes('assets') || names.includes('checkpoints') || names.includes('codex-events') || names.includes('agent-tools') || names.includes('processes') || names.includes('browser'))) {
    const digest = parserDigest(join(compiler.root, 'pkgs', 'engineimport'));
    if (digest !== 'bd6f5362c1d78b0a3c668cdb4f23d83fe2d754471b67fa477d83608b3a47ff64') {
      throw new Error(`engineimport 0.5.1 소스 지문이 달라: ${digest}`);
    }
  }
  // Updates and MCP OAuth both use fetch and its packages.
  if (compiler && (names.includes('assets') || names.includes('checkpoints') || names.includes('processes'))) {
    const packages = new Set();
    if (names.includes('checkpoints') || names.includes('processes')) packages.add('digest');
    if (names.includes('checkpoints')) packages.add('cipher');
    if (names.includes('assets') || names.includes('checkpoints')) {
      for (const name of ['fetch', 'http1', 'flate', 'tls', 'brotli']) packages.add(name);
    }
    if (names.includes('processes')) packages.add('ct').add('wire');
    for (const name of packages) {
      const expected = cryptoDigests[name];
      const root = join(compiler.root, 'pkgs', name);
      const digest = sourceDigest(root, readdirSync(root).filter(file => file.endsWith('.pruv') || file === 'pruv.json'));
      if (digest !== expected) throw new Error(`${name} 소스 지문이 달라: ${digest}`);
    }
  }
  if (compiler && names.includes('vt')) {
    const root = join(compiler.root, 'pkgs/vt');
    const digest = sourceDigest(root, readdirSync(root).filter(file => file.endsWith('.pruv') || file === 'pruv.json'));
    if (digest !== 'ae4f2675ceeea17eb0ff27f327546735c2ceca08c4a6fdd864d4e5aa88a78c5a') throw new Error(`vt 소스 지문이 달라: ${digest}`);
  }
  // Disable unused SQLite memory statistics and shared page cache cleanup to avoid global locks on each allocation and page read.
  const env = {
    ...(compiler && { PRUVC: compiler.binary, PRUV_ROOT: compiler.root, LAIR_PRUV_CACHE: compiler.proofCache }),
    CARGO_ENCODED_RUSTFLAGS: [process.env.CARGO_ENCODED_RUSTFLAGS || process.env.RUSTFLAGS?.trim().split(/\s+/).join('\x1f'), ...[homedir(), resolve('.'), target, ...(compiler ? [compiler.root] : [])].map(path => `--remap-path-prefix=${path}=/build`)].filter(Boolean).join('\x1f'),
    LIBSQLITE3_FLAGS: '-DSQLITE_DEFAULT_MEMSTATUS=0 -USQLITE_ENABLE_MEMORY_MANAGEMENT',
  };
  const stamp = windows === 'win32-x64' ? 'mingw' : cross ? zigStamp() : '';
  await mkdir(join(out, 'native'), { recursive: true });
  for (const module of names) {
    if (module !== 'bm25' && !compiler) continue;
    // macOS OCR uses the Vision helper and omits the Tesseract addon.
    if (module === 'ocr' && !cross && process.platform === 'darwin') continue;
    const wanted = cross ? targets.filter(([name]) => name !== 'linux-arm64' || arm64Modules.includes(module)) : targets;
    if (!wanted.length) continue;
    if (module === 'assets' || module === 'checkpoints' || module === 'ocr' || module === 'agent-tools' || module === 'browser') {
      checkBridges(compiler.root, module);
    }
    if (module === 'documents' && !existsSync(join(compiler.root, 'pkgs/documents/root.pruv'))) {
      if (windows) throw new Error('Windows 빌드에 필요한 Pruv documents 패키지가 없어.');
      console.warn('Pruv documents 패키지가 없어 문서 네이티브 빌드를 건너뛰어.');
      continue;
    }
    if (module === 'documents' || module === 'ocr') {
      const digest = parserDigest(join(compiler.root, 'pkgs/documents'), true);
      if (digest !== '274bbae3846e694bb6be45f3df83e7e40946f56b91e419f4124db8443fddd88b') throw new Error(`documents 0.3.0 소스 지문이 달라: ${digest}`);
    }
    const dir = join(target, stamp, module);
    const lib = module.replaceAll('-', '_') + '_pruv';
    const file = { darwin: `lib${lib}.dylib`, linux: `lib${lib}.so`, win32: `${lib}.dll` }[windows ? 'win32' : cross ? 'linux' : process.platform];
    const cwd = join('native', module);
    // Cargo path links for assets, OCR, checkpoints, agent-tools and browser must be removed on success or failure because packaging rejects leftover links.
    const link = (module === 'assets' || module === 'ocr' || module === 'checkpoints' || module === 'agent-tools' || module === 'browser') && join(cwd, 'pruv');
    const sources = module !== 'bm25' && proofSources(module);
    const prove = run => sources ? proveOnce(compiler.proofCache, module, sources, run) : run();
    const build = (args, env) => prove(() => {
      if (link) linkPruv(compiler.root, link);
      try { cargo(cwd, dir, args, { ...env, LAIR_PRUV_SOURCES: sources || undefined }); } finally { if (link) rmSync(link, { force: true }); }
    });
    // Pass Linux cross targets together so Cargo can build them in parallel.
    if (cross && !windows) build(wanted.flatMap(([, triple]) => ['--target', triple]), { ...env, ...zigEnv(target, module, wanted) });
    for (const [name, triple] of wanted) {
      const args = triple ? ['--target', triple] : [];
      let linkEnv = env;
      if (module === 'processes' && orderProcesses(name)) {
        // Separate Cargo caches to prevent the final link from overwriting the first link's output.
        const firstDir = join(dir, 'first-link');
        prove(() => cargo(cwd, firstDir, args, env));
        const firstLink = join(firstDir, triple, 'release', file);
        linkEnv = { ...env, PRUV_FIRST_LINK: firstLink };
      }
      if (windows === 'win32-arm64') {
        linkEnv = { ...env, ...zigWindowsEnv(join(target, stamp, module)) };
        // bridge/ocr skips C++ runtime linking on Windows. The zig c++ linker adds its static libc++.
        if (module === 'ocr') linkEnv = { ...linkEnv, CARGO_ENCODED_RUSTFLAGS: [env.CARGO_ENCODED_RUSTFLAGS, '-Clink-arg=-lc++'].join('\x1f') };
        build([...args, '--features', 'napi/dyn-symbols'], linkEnv);
      } else if (windows) {
        // bridge/ocr skips C++ runtime linking on Windows. Link the MinGW runtime statically.
        if (module === 'ocr') {
          const runtime = '-Clink-arg=-Wl,-Bstatic,--start-group,-lstdc++,-lgcc,-lgcc_eh,-lwinpthread,-lmingwex,-lmsvcrt,-lkernel32,--end-group,-Bdynamic';
          linkEnv = { ...env, CARGO_ENCODED_RUSTFLAGS: [env.CARGO_ENCODED_RUSTFLAGS, runtime].join('\x1f') };
        }
        // Link simdutf (C++) statically to avoid requiring libstdc++-6.dll on user machines.
        if (module === 'checkpoints') linkEnv = { ...env, CXXSTDLIB_STATIC: '1' };
        build([...args, '--features', 'napi/dyn-symbols'], linkEnv);
      } else if (!cross) build(args, linkEnv);
      const binary = resolve(out, 'native', `${module}-${name}.node`);
      await copyFile(join(dir, triple, 'release', file), binary);
      if (windows || module === 'processes') {
        const info = lstatSync(binary);
        if (!info.isFile() || !info.size) throw new Error(`${module} 빌드 결과를 확인해 줘: ${binary}`);
        if (windows && /lib(?:stdc\+\+-6|gcc_s_seh-1|winpthread-1|c\+\+|unwind)\.dll/.test(readFileSync(binary, 'latin1'))) throw new Error(`${module} 가 MinGW 런타임 DLL 을 찾아. 정적으로 묶어 줘: ${binary}`);
      }
      if (module === 'assets' && name === platform) checkResponseActions(binary);
    }
  }
  if (!cross && process.platform === 'darwin' && compiler && names.includes('documents')) buildVision(out, target, cargo);
}

// The document worker starts and stops the macOS OCR helper as a child process (src/documents/ocr.ts).
// Link native/vision logic as a static library from the pruvc LLVM backend. vision.mm calls only those functions and the OS.
// Match the deployed server updater's required filename (documents/vision.node on Darwin). Always ship both architectures.
function buildVision(out, target, cargo) {
  const llvm = process.env.LLVM_SYS_221_PREFIX || ['/opt/homebrew/opt/llvm@22', '/usr/local/opt/llvm@22'].find(path => existsSync(path));
  if (!llvm) throw new Error('맥 Vision 도우미 빌드에 LLVM 22가 필요해(brew install llvm@22 또는 LLVM_SYS_221_PREFIX).');
  const { binary: pruvc, proofCache } = buildCompiler(target, cargo, false, llvm);
  const dir = join(target, 'vision');
  mkdirSync(dir, { recursive: true });
  const archives = ['aarch64-apple-darwin', 'x86_64-apple-darwin'].map(triple => {
    const archive = join(dir, `libvision-${triple}.a`);
    execFileSync(pruvc, ['--proof-cache', join(proofCache, 'proofs'), '--module-cache', join(proofCache, 'modules'), 'native/vision/vision.pruv', '--manifest', 'native/vision/pruv.json', '--emit', 'staticlib',
      '--target', triple, '-o', archive, '--c-header', join(dir, 'vision.h')], { stdio: 'inherit' });
    return archive;
  });
  execFileSync('xcrun', ['lipo', '-create', ...archives, '-output', join(dir, 'libvision.a')], { stdio: 'inherit' });
  execFileSync('xcrun', [
    'clang++', '-std=c++17', '-fobjc-arc', '-fobjc-arc-exceptions', '-mmacosx-version-min=13.0',
    '-arch', 'arm64', '-arch', 'x86_64', '-I', dir,
    '-framework', 'Foundation', '-framework', 'Vision', '-framework', 'ImageIO', '-framework', 'CoreGraphics',
    '-O2', 'src/documents/vision.mm', join(dir, 'libvision.a'), '-o', join(out, 'vision.node'),
  ], { stdio: 'inherit' });
}

export function checkResponseActions(binary) {
  const { packageAction, flowStep, themeRoute, assetAccess, targetChange, PruvCancel } = createRequire(import.meta.url)(binary);
  if (typeof PruvCancel !== 'function') throw new Error('공유 취소 플래그를 지원하는 Pruv 컴파일러가 필요해.');
  const packages = readFileSync('src/desktop/theme/package-actions.ts', 'utf8');
  const table = Array.from({ length: 5 * 2 * 3 * 3 }, (_, i) => {
    const kind = Math.floor(i / 3) % 3;
    return packageAction(Math.floor(i / 18), Boolean(Math.floor(i / 9) % 2), kind === 2 ? 't-000000000000' : '', kind !== 0, i % 3);
  }).join('');
  if (!packages.includes(`const packageActions = '${table}'`)) throw new Error(`테마 패키지 작업 표를 다시 생성해. ${table}`);
  const transfers = readFileSync('src/desktop/theme/transfer.ts', 'utf8');
  const steps = Array.from({ length: 5 * 2 * 6 }, (_, i) =>
    flowStep(Math.floor(i / 12), Boolean(Math.floor(i / 6) % 2), i % 6)).join('');
  if (!transfers.includes(`const flowSteps = '${steps}'`)) throw new Error(`테마 전송 표를 다시 생성해. ${steps}`);
  const flags = (width, decide) => Array.from({ length: 2 ** width }, (_, i) =>
    decide(...Array.from({ length: width }, (_, j) => Boolean(i & (1 << (width - 1 - j)))))).join('');
  const api = createRequire(import.meta.url)(binary);
  const sources = new Map([['desktop/theme/transfer', transfers]]);
  const sourceOf = path => {
    if (!sources.has(path)) sources.set(path, readFileSync(`src/${path}.ts`, 'utf8'));
    return sources.get(path);
  };
  const whyDepth = Number(/const MAX_DEPTH = (\d+);/.exec(sourceOf('logic/update-why'))[1]);
  if (Number(api.whyDepth()) !== whyDepth) throw new Error('갱신 사유 깊이를 다시 생성해.');
  const manager = sourceOf('desktop/update/manager');
  for (const [pattern, read] of [[/const updatePhase = (\{[^}]+\})/, api.updatePhase], [/const updateLimits = (\{[^}]+\})/, api.updateLimit]]) {
    for (const [key, value] of Object.entries(JSON.parse(pattern.exec(manager)[1]))) {
      if (Number(read(key)) !== value) throw new Error('업데이트 표를 다시 생성해. ' + key);
    }
  }
  const helper = sourceOf('desktop/update/helper-policy');
  for (const name of ['helperLimit', 'helperStage']) {
    const table = JSON.parse(new RegExp('const ' + name + ' = (\\{[^}]+\\})').exec(helper)[1]);
    for (const [key, value] of Object.entries(table)) {
      if (Number(api[name](key)) !== value) throw new Error('도우미 표를 다시 생성해. ' + key);
    }
  }
  const chars = Array.from({ length: 128 }, (_, i) => api.registrationChar(i)).join('');
  if (!helper.includes("const registrationChars = '" + chars + "'")) throw new Error('등록 문자 표를 다시 생성해.');
  const decisions = [
    ['desktop/update/helper-policy', { helperHandoff: 2, helperMismatch: 2, helperMissing: 5, helperClaim: 2, helperReopen: 2 }],
    ['desktop/update/helper-policy', { helperRecover: 2, helperResume: 5, helperExchange: 4, helperSwapped: 2, helperPark: 2 }],
    ['desktop/update/helper-policy', { helperStale: 2, helperPrevious: 2, helperBackExchange: 3, helperBackSwap: 5, helperStranded: 2 }],
    ['desktop/update/helper-policy', { helperPutBack: 2, helperClear: 3, helperRestore: 2, helperSaved: 2, helperMissingData: 4 }],
    ['desktop/update/helper-policy', { helperDataSkip: 3, helperNewer: 3, helperCarry: 3, helperSandbox: 2, helperAside: 2 }],
    ['desktop/update/helper-policy', { helperReady: 2, helperRetryLaunch: 4, helperHealth: 4, helperWatch: 5, helperObserve: 2 }],
    ['desktop/update/helper-policy', { helperTimeout: 2, helperVersion: 2, helperWriteStage: 2, helperCleanup: 2, helperCleanZip: 2 }],
    ['desktop/update/helper-policy', { helperUninstall: 4, helperPublisher: 2, helperKey: 5, helperPart: 3, helperDigest: 3 }],
    ['desktop/update/helper-policy', { helperFolder: 3, helperFiles: 2, helperFileHash: 2, helperBridge: 2, helperHost: 2 }],
    ['desktop/update/helper-policy', { helperProcess: 3, helperOwner: 2, registrationExec: 3, registrationBoundary: 2, registrationAuto: 2 }],
    ['desktop/update/helper-policy', { registrationValue: 2, registrationType: 2, registrationEntry: 2, registrationOwn: 2, registrationIcon: 2 }],
    ['desktop/update/helper-policy', { registrationBackup: 2, registrationStart: 2, registrationChange: 2, registrationRecord: 3, helperManifest: 2 }],
    ['desktop/update/helper-policy', { helperFinish: 3, helperClaimInvalid: 4, helperClaimOwner: 3, helperMoveStop: 2, helperWaitOwner: 2 }],
    ['desktop/update/helper-policy', { helperWaitPid: 2, helperProceed: 4, helperStaged: 2, helperParkExchanged: 3, helperBridgePath: 4 }],
    ['desktop/update/helper-policy', { helperLauncher: 2, registrationItem: 2, helperParkAfter: 3, helperSandboxTarget: 2, helperCopy: 2 }],
    ['logic/theme-values', { themeImport: 2, themeChannel: 3, themeList: 2 }],
    ['logic/theme-values', { themeName: 3, themeNumber: 5, themePaint: 2, themeFont: 4, themeArea: 2, themePosition: 4, themeIdentity: 5, themeFontInfo: 5, themeIcons: 3, themeVideoHead: 2, themeText: 3, themeRgb: 5, themeRange: 3, themeKey: 3 }],
    ['desktop/theme/package', { packageWhole: 2, packageIntegrity: 4, packageOrphan: 3 }],
    ['desktop/theme/package', { stagedAsset: 2, packageBackground: 4, packageImage: 4, packageVideo: 3, packageScene: 3, packageFont: 2, packageIcon: 2, packageCommit: 4, packageExport: 3, packageInspect: 2, packageNotice: 2, packageLoss: 2, packagePart: 2 }],
    ['desktop/theme/store', { storeSupply: 3, storeReshape: 4, storeMembership: 3, storeChange: 2 }],
    ['desktop/theme/store', { storeLimit: 3, storeHistory: 4, storeOwner: 5, storeName: 3, storeScheme: 3, storeFont: 4, storeFontDrop: 2, storeBackground: 4, storeVideo: 4, storeIcons: 3, storeScene: 5, storeSwitch: 2, storeUndo: 2, storePlanned: 3, storeNotice: 4, storeCopy: 3, storeRemoved: 3, storeViewer: 3, storeInstall: 3, storeAdd: 5, storeMovie: 4, storeReset: 3, storeRequest: 5 }],
    ['desktop/update/manager', { updateCheck: 2, updateClaim: 3, updateAccess: 5 }],
    ['desktop/update/manager', { updateStart: 4, updateApply: 7, updateOwner: 5, updateBoot: 5, updateWait: 6, updateRetry: 3, updatePick: 4, updateReceive: 4, updateNext: 5, updateClean: 5, updateCancel: 4, updateLock: 4, updateLink: 4, updateStartup: 3, updateNewer: 2, updateMark: 4, updateObserver: 3, updateOutcome: 4, updatePublisher: 6, updateRestore: 2, updateName: 4, updateSelected: 3 }],
    ['logic/update-why', { whyStep: 4, whyArg: 3 }],
    ['desktop/theme/remote-view', { savedView: 6, viewAccept: 3, viewSettle: 4, viewPick: 4, viewSwitch: 5 }],
    ['desktop/theme/targets', { targetImage: 5 }],
    ['desktop/theme/package', { stageAction: 6, assetMatch: 3, fontPolicy: 6, noticePolicy: 4 }],
    ['desktop/theme/icon-import', { iconRoute: 3 }],
    ['logic/icon-pack', { iconBounds: 5, iconNumber: 4, iconBranch: 3, iconSource: 4, iconList: 4 }],
    ['desktop/theme/video', { videoBox: 4, videoSource: 3, videoPoster: 4 }],
    ['logic/theme-version', { packageVersion: 5 }],
    ['logic/theme-values', { fileIconPair: 4, fileIconMap: 4, videoRef: 5, backgroundMedia: 4, backgroundSource: 5 }],
    ['logic/theme-apply', { styleBackground: 2, stylePair: 3, styleMarks: 5, styleIcons: 3 }],
    ['logic/theme-package', { packageCapacity: 3, backgroundRef: 4, referenceAction: 3 }],
  ];
  for (const [path, functions] of decisions) {
    const text = sourceOf(path);
    for (const [name, width] of Object.entries(functions)) {
      const expected = flags(width, api[name]);
      if (!text.includes(`const ${name} = '${expected}'`)) throw new Error(`자산 판단 표를 다시 생성해. ${name} ${expected}`);
    }
  }
  for (const [path, name] of [
    ['logic/theme-package', 'packageFields'],
    ['logic/theme-apply', 'styleFits'],
    ['logic/theme-apply', 'styleDerived'],
    ['desktop/theme/video', 'videoLimits'], ['logic/icon-pack', 'hexForms'], ['logic/icon-pack', 'iconMasks'],
    ['logic/icon-pack', 'iconRules'], ['logic/icon-pack', 'iconLimits'], ['logic/icon-pack', 'iconTransforms'],
    ['logic/theme-apply', 'styleKeys'], ['desktop/theme/transfer', 'importLabels'], ['logic/theme-package', 'licensePaths'],
  ]) {
    const expected = JSON.stringify(api[name]());
    if (!sourceOf(path).includes(`const ${name} = ${expected}`)) throw new Error(`테마 표를 다시 생성해. ${name} ${expected}`);
  }
  const access = flags(3, assetAccess);
  if (!readFileSync('src/host/theme-assets.ts', 'utf8').includes(`const assetAccess = '${access}'`)) throw new Error(`자산 읽기 표를 다시 생성해. ${access}`);
  const changes = flags(4, targetChange);
  if (!sourceOf('desktop/theme/targets').includes(`const targetChanges = '${changes}'`)) throw new Error(`대상 배경 표를 다시 생성해. ${changes}`);
  const view = sourceOf('desktop/theme/remote-view');
  const routes = JSON.parse(/const viewRoutes = (\{[^}]+\})/.exec(view)[1]);
  for (const [op, values] of Object.entries(routes)) {
    const expected = flags(2, (targets, explicit) => themeRoute(op, targets, explicit));
    if (values !== expected) throw new Error(`테마 요청 표를 다시 생성해. ${op} ${expected}`);
  }
}

// The Pruv sources that decide whether a module still needs proving.
function proofSources(module) {
  const pruv = dir => readdirSync(join('native', dir)).filter(name => name.endsWith('.pruv')).map(name => join(dir, name));
  // checkpoints also compiles the engine output readers.
  return sourceDigest('native', [...pruv(module), ...pruv(''), ...(module === 'agent-tools' ? ['checkpoints/index.pruv'] : []), ...(module === 'checkpoints' ? pruv('engine-events') : [])]);
}

// Compare only the public parser manifest, Pruv sources and string and path adapters. Ignore automatic Windows line ending changes.
function parserDigest(root, documents = false) {
  const sources = dir => readdirSync(join(root, dir)).filter(name => name.endsWith('.pruv') || name === 'pruv.json')
    .map(name => dir + name);
  const libs = dir => readdirSync(join(root, dir)).flatMap(name => sources(`${dir}${name}/`));
  const files = documents ? [...sources(''), ...sources('zipfmt/'), 'ks.bin', '../json/adapter/src/lib.rs'] : [...sources(''), '../json/adapter/src/lib.rs', 'native/fs/src/path.rs', 'native/fs/src/path_generated.rs',
    ...libs('lib/'), ...libs('../json/lib/')];
  return sourceDigest(root, files);
}

// Compare Cargo.toml and all bridge crate sources loaded by the module, including files loaded via mod.
const bridgeFiles = {
  assets: ['crypto/Cargo.toml', 'crypto/src/lib.rs', 'fs/Cargo.toml', 'fs/src/lib.rs', 'fs/src/kind_generated.rs', 'fs/src/realpath_generated.rs', 'fs/src/fstype_generated.rs', '../pkgs/engineimport/native/fs/src/path.rs', '../pkgs/engineimport/native/fs/src/path_generated.rs', 'fs/src/checkpoint.rs', 'fs/src/batch.rs', 'fs/src/bounded.rs',
    'text/Cargo.toml', 'text/src/lib.rs', 'tls/Cargo.toml', 'tls/src/lib.rs', 'brotli/Cargo.toml', 'brotli/src/lib.rs'],
  checkpoints: ['crypto/Cargo.toml', 'crypto/src/lib.rs', 'fs/Cargo.toml', 'fs/src/lib.rs', 'fs/src/kind_generated.rs', 'fs/src/realpath_generated.rs', 'fs/src/fstype_generated.rs', '../pkgs/engineimport/native/fs/src/path.rs', '../pkgs/engineimport/native/fs/src/path_generated.rs', 'fs/src/checkpoint.rs', 'fs/src/batch.rs',
    'fs/src/bounded.rs', 'collate/Cargo.toml', 'collate/src/lib.rs',
    'regex/Cargo.toml', 'regex/src/lib.rs', 'regex/NOTICE.md', 'regex/vendor/SHA256SUMS', '../bench/l3/pkgs/regex/regex.pruv', '../bench/l3/pkgs/regex/engine.pruv',
    'host/Cargo.toml', 'host/src/lib.rs', 'host/src/proc.rs', 'host/src/stdio.rs', 'host/src/sys.rs', 'host/src/tether.rs', 'host/src/zone.rs', 'host/src/zstream.rs',
    'watch/Cargo.toml', 'watch/src/lib.rs', 'watch/src/batch.rs', 'watch/src/linux.rs', 'watch/src/macos.rs', 'watch/src/windows.rs', 'watch/src/watch_generated.rs',
    'sqlite/Cargo.toml', 'sqlite/src/lib.rs', 'tls/Cargo.toml', 'tls/src/lib.rs', 'brotli/Cargo.toml', 'brotli/src/lib.rs'],
};
bridgeFiles['agent-tools'] = ['crypto/Cargo.toml', 'crypto/src/lib.rs', 'fs/Cargo.toml', 'fs/src/lib.rs', 'fs/src/kind_generated.rs', 'fs/src/realpath_generated.rs', 'fs/src/fstype_generated.rs', '../pkgs/engineimport/native/fs/src/path.rs', '../pkgs/engineimport/native/fs/src/path_generated.rs', 'fs/src/checkpoint.rs', 'fs/src/batch.rs',
  'fs/src/bounded.rs', 'text/Cargo.toml', 'text/src/lib.rs', 'collate/Cargo.toml', 'collate/src/lib.rs'];
bridgeFiles.browser = ['crypto/Cargo.toml', 'crypto/src/lib.rs', 'fs/Cargo.toml', 'fs/src/lib.rs', 'fs/src/kind_generated.rs', 'fs/src/realpath_generated.rs', 'fs/src/fstype_generated.rs', '../pkgs/engineimport/native/fs/src/path.rs', '../pkgs/engineimport/native/fs/src/path_generated.rs', 'fs/src/checkpoint.rs', 'fs/src/batch.rs',
  'fs/src/bounded.rs', 'text/Cargo.toml', 'text/src/lib.rs', '../pkgs/digest/pruv.json', '../pkgs/digest/digest.pruv'];
bridgeFiles.ocr = ['ocr/CMakeLists.txt', 'ocr/Cargo.toml', 'ocr/NOTICE.md', 'ocr/build.rs', 'ocr/checkpoints.cmake', 'ocr/image.cpp', 'ocr/monitor.h', 'ocr/pruv_qsort.h', 'ocr/qsort.c',
  'ocr/src/header.rs', 'ocr/src/lib.rs', 'ocr/vendor/SHA256SUMS', 'fs/Cargo.toml', 'fs/src/lib.rs', 'fs/src/kind_generated.rs', 'fs/src/realpath_generated.rs', 'fs/src/fstype_generated.rs', 'fs/src/checkpoint.rs', 'fs/src/batch.rs', 'fs/src/bounded.rs',
  '../pkgs/engineimport/native/fs/src/path.rs', '../pkgs/engineimport/native/fs/src/path_generated.rs', '../pkgs/json/adapter/Cargo.toml'];
const bridgeDigests = {
  'agent-tools': 'd3b17b3a48fbefb4d13ef52c73d4989ff59b0e06de3808be729bde687a0a0a10',
  assets: 'd633a58598d291e2f4cd0eae3bd4d6e37adb8ed8cdda640ee2cc738b19693da7',
  checkpoints: '9fe8a52620b34580f552cea4df7beb0c38bb9549f82e8e86d6a5de8b90d113ac',
  browser: '89e62ab320b6507d3b06272f35046678dab48bda8ae08875c0f30d2257771fe0',
  ocr: '9c504fd6711e0944d30d08bc8334c7045cbbf1881a696c2fabdc9351db9c6a24',
};
const cryptoDigests = {
  digest: 'af3dedc8c9a32a8a7a06ca8e3190bd9ed06ff43da4f0c46ed2485f4dc2affeba',
  cipher: '5feb3547a095ed7db48260c21af1f844c3bb9170baa4e066da903e20788611c8',
  ct: '83a4b76d1e539615e9014e0261cd9a9b704bf84cb396d56db119aba403c4763e',
  wire: '994dd2f38a59411d7a6cb2537c3d4f4693980b6d2258824a8d6a4930b0acfef1',
  fetch: '5024458b5ddf08a6fc8a4a4a79fa1a1bc4d600237ea547f21dd2089a7e4ea353',
  http1: 'b6e84265185ab8941623b862f6c62c0cf0f86bf6563f2f3a96759d59d7c4700b',
  flate: '146062740a32c053b518a66b4f11e98e50d1e4976a8e8d9d828fb9d2448b29d5',
  tls: '24e0901034525b9fb8cb7323b054d2f7954a15b2c666e164ee96036a9bdeba9e',
  brotli: '9d3d9eb7ac36b469b73a2d5cf808a2e233983c7da340c3b178893ee87de6ef9d',
};

// Point Cargo path dependencies (native/<module>/pruv/...) at the pinned Pruv sources. Windows junctions require no administrator privileges.
export function linkPruv(root, link) {
  const target = resolve(root);
  try {
    if (resolve(dirname(link), readlinkSync(link)) === target) return;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'EINVAL') throw error;
  }
  rmSync(link, { recursive: false, force: true });
  symlinkSync(target, link, 'junction');
}

export function checkBridges(root, module) {
  const digest = sourceDigest(join(root, 'bridge'), bridgeFiles[module]);
  if (digest !== bridgeDigests[module]) throw new Error(`Pruv bridge 소스 지문이 달라(${module}): ${digest}`);
}

function sourceDigest(root, files) {
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    hash.update(file).update('\0').update(file === 'ks.bin' ? readFileSync(join(root, file)) : readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n')).update('\0');
  }
  return hash.digest('hex');
}

// Without PRUV_ROOT, extract only the pinned commit from the adjacent source repository. For distributions or older clones without it, check fingerprints in place.
function pinnedPruv(target) {
  const dir = join(target, 'pruv-pin');
  if (existsSync(join(dir, '.pin')) && readFileSync(join(dir, '.pin'), 'utf8') === PRUV_PIN) return dir;
  const repo = ['../pruv', '../../pruv'].map(path => resolve(path)).find(path => existsSync(join(path, 'pruvc-rs', 'Cargo.toml')));
  if (!repo) return;
  try {
    execFileSync('git', ['-C', repo, 'cat-file', '-e', `${PRUV_PIN}^{commit}`], { stdio: 'ignore' });
  } catch {
    return repo;
  }
  const temp = `${dir}.tmp`;
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  mkdirSync(temp, { recursive: true });
  execFileSync('git', ['-C', repo, 'archive', '--format=tar', '-o', join(temp, 'src.tar'), PRUV_PIN]);
  // Extract with current timestamps so Cargo and build.rs rebuild after pin changes.
  execFileSync('tar', ['-xmf', 'src.tar'], { cwd: temp });
  rmSync(join(temp, 'src.tar'));
  writeFileSync(join(temp, '.pin'), PRUV_PIN);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  renameSync(temp, dir);
  return dir;
}

export function buildCompiler(target, cargo, needOrderTool, llvm = undefined) {
  const root = process.env.PRUV_ROOT;
  const source = root ?? pinnedPruv(target);
  const pruv = source && resolve(source, 'pruvc-rs');
  if (!pruv || !existsSync(join(pruv, 'Cargo.toml'))) {
    if (root !== undefined) throw new Error(`PRUV_ROOT에 Pruv 소스가 없어: ${root}`);
    return;
  }
  // Verify pruvc and pruv-order inputs even in source distributions without Git metadata.
  const sources = readdirSync(join(pruv, 'crates'), { recursive: true })
    .filter(file => /\.(rs|toml|c|ll)$/.test(file))
    .map(file => 'crates/' + file.replaceAll('\\', '/'));
  const digest = sourceDigest(pruv, ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', ...sources]);
  if (digest !== '55ac205c38fd2c65eb50404c492d29a9e690cb2375a4681a109e0195ebdb1b1b') {
    throw new Error(`Pruv 빌드 도구 소스 지문이 달라(고정 Pruv ${PRUV_PIN}이 필요해): ${digest}`);
  }
  return sharedCompiler(pruv, digest, sourceDigest, cargo, needOrderTool, llvm);
}
