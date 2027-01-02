import { build, transform } from 'esbuild';
import { compressBuffer } from '../src/remote/web-static.ts';
import { createHash } from 'node:crypto';
import { cp, mkdir, copyFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import { checkDictionaryTypes, checkMigrated, fillHtml, loadRuntimeLookups } from './i18n-check.mjs';
import { checkPersonalPaths } from './check-personal-paths.mjs';
import { webAppCss } from './web-tokens.mjs';
import { releaseNotesDefine } from './release-notes.mjs';
import { patchLairFragment, tokenizeRadius } from './lair-css-fragments.mjs';
import { writeIconSetScripts } from './icon-sets-out.mjs';
import { fillBrand } from './brand.mjs';
import { writeBundledNotices } from './bundled-notices.mjs';

const OUT = 'dist/web';
const RENDERER_OUT = `${OUT}/renderer`;

function scopeRules(text, scope) {
  const notes = text.match(/\/\*![\s\S]*?\*\//g) ?? [];
  const body = text.replace(/\/\*[\s\S]*?\*\//g, '');
  if (body.includes('@')) throw new Error(`${scope} 범위를 붙일 수 없는 규칙(@)이 코드 강조 스타일에 있어.`);
  const scoped = body.replace(/([^{}]+)\{([^{}]*)\}/g, (_, selectors, declarations) =>
    `${selectors.split(',').map(selector => `${scope} ${selector.trim()}`).join(',')}{${declarations}}`);
  return `${notes.join('\n')}\n${scoped}`;
}

async function buildRendererStyles() {
  const lairCss = 'src/renderer/lair/css';
  const parts = (await readdir(lairCss)).filter(name => /^\d\d-.*\.css$/.test(name)).sort();
  const cssSources = [
    ...await Promise.all(parts.map(async name => ({ text: patchLairFragment(name, await readFile(`${lairCss}/${name}`, 'utf8')) }))),
    { text: scopeRules(await readFile(`${lairCss}/hljs-github-dark-11.11.1.min.css`, 'utf8'), '[data-theme="dark"]') },
    { text: scopeRules(await readFile(`${lairCss}/hljs-github-11.11.1.min.css`, 'utf8'), '[data-theme="light"]') },
    { text: await readFile('node_modules/@xterm/xterm/css/xterm.css', 'utf8') },
    // Apply radius tokens after the original fragments and before app.css, as in build.mjs.
    { text: await readFile('src/renderer/styles/lair-radius.css', 'utf8') },
    { text: await readFile('src/renderer/app.css', 'utf8') },
    // Append shared and main styles after app.css in the same order as build.mjs.
    ...await Promise.all(['boot-veil.css', 'panel-kit.css', 'ui-style-common.css', 'ui-style-main.css', 'theme-areas.css', 'theme-controls.css', 'theme-text-scale.css', 'chat-ref.css', 'settings-v2-shell.css', 'settings-v2-theme.css', 'settings-v2-engines.css', 'settings-v2-accounts.css', 'settings-v2-about.css', 'settings-v2-conversation.css', 'settings-v2-mcp-skills.css', 'settings-v2-migrate.css', 'settings-v2-layout.css', 'settings-v2-keyboard.css', 'settings-v2-delegation.css', 'settings-v2-remote.css', 'start-board.css','work-simple-status.css', 'work-simple-rows.css', 'work-simple-card.css', 'reply-extras.css', 'reply-blocks.css', 'reply-files.css'].map(async name => ({ text: await readFile(`src/renderer/styles/${name}`, 'utf8') }))),
  ];
  const raw = tokenizeRadius(cssSources.map(source => source.text).join('\n')).replaceAll('url(/icons/ui/', 'url(./icons/ui/');
  return (await transform(raw, { loader: 'css', minify: true, target: 'chrome140' })).code;
}

// Precompress only initial assets. Reuse the request-time compressor for identical options and output format.
// The Pruv server compresses gzip itself but has no br compressor, so br comes only from these side files.
const initialWorkFiles = new Set(['renderer/styles.css', 'work.css', 'work.html', 'work.js',
  'index.html', 'app.css', 'app.js', 'theme-init.js', 'icons/icon.svg']);

async function addManifest(manifest, key, absPath, access) {
  const file = relative(OUT, absPath).replaceAll('\\', '/');
  const data = await readFile(absPath);
  const hash = createHash('sha256').update(data).digest('hex').slice(0, 16);
  const entry = { file, hash, access };
  if (initialWorkFiles.has(key)) {
    entry.compressed = { source: hash };
    for (const encoding of ['br', 'gzip']) {
      const packed = await compressBuffer(data, encoding, extname(file));
      await writeFile(`${absPath}.${encoding}`, packed);
      entry.compressed[encoding] = createHash('sha256').update(packed).digest('hex');
    }
  }
  manifest[key] = entry;
}

// Document why each desktop element ID is intentionally omitted from the web UI.
// remote-btn toggles the local gateway. Web clients cannot change host settings. The renderer skips the missing button and its remote-dot and remote-count children.
// row-speech-server and row-read-server hold the own-speech-server settings, which keep a key on the computer. The web bridge has no voice channel, so the renderer leaves them empty.
// read-speaker(-row) and read-style(-row) are choices of the downloadable voice, which web clients cannot use without a voice channel.
const WEB_OMITTED_IDS = ['remote-btn', 'remote-dot', 'remote-count', 'row-speech-server', 'row-read-server', 'read-speaker-row', 'read-speaker', 'read-style-row', 'read-style'];

function htmlIds(html) {
  return new Set([...html.matchAll(/(?<=\s)id=(?:"([^"]*)"|'([^']*)')/g)].map(match => match[1] ?? match[2]));
}

// Both pages share renderer code, so adding elements only to desktop can break the web UI.
export function missingWebIds(desktopHtml, webHtml, omitted = WEB_OMITTED_IDS) {
  const web = htmlIds(webHtml);
  return [...htmlIds(desktopHtml)].filter(id => !web.has(id) && !omitted.includes(id));
}

const missingIds = missingWebIds(await readFile('src/renderer/index.html', 'utf8'), await readFile('src/web/work.html', 'utf8'));
if (missingIds.length) {
  throw new Error(`웹 작업 화면(src/web/work.html)에 데스크톱 화면의 요소가 빠졌어: ${missingIds.join(', ')}. 같은 자리에 넣거나, 웹에 두지 않을 요소면 WEB_OMITTED_IDS 에 이유와 함께 적어 줘.`);
}

// Validate the UI dictionary and populate work.html and index.html with Korean text.
checkDictionaryTypes();
checkMigrated();
// At runtime, i18n-dom.ts translates the workspace and language.ts translates login and sharing pages.
const runtime = loadRuntimeLookups();
const workHtml = fillHtml(await fillBrand(await readFile('src/web/work.html', 'utf8')), { file: 'src/web/work.html', runtime: runtime.renderer });
const loginHtml = fillHtml(await fillBrand(await readFile('src/web/index.html', 'utf8')), { file: 'src/web/index.html', runtime: runtime.web });

await mkdir(OUT, { recursive: true });
await mkdir(RENDERER_OUT, { recursive: true });

const bundles = await Promise.all([
  build({ entryPoints: ['src/web/app.ts'], outfile: `${OUT}/app.js`, bundle: true, metafile: true, platform: 'browser', format: 'iife', target: 'chrome140' }),
  build({ entryPoints: ['src/renderer/md-changes/code-lines.ts'], outfile: `${RENDERER_OUT}/code-lines.js`, bundle: true, metafile: true, platform: 'browser', format: 'iife', target: 'chrome140' }),
  // Only the workspace shares desktop renderer code and needs the published release notes constant from build.mjs.
  build({ entryPoints: ['src/web/work.ts'], outfile: `${OUT}/work.js`, bundle: true, metafile: true, platform: 'browser', format: 'iife', target: 'chrome140', define: releaseNotesDefine() }),
  build({ entryPoints: ['src/renderer/code-view/index.ts'], outfile: `${OUT}/code-view.js`, bundle: true, metafile: true, platform: 'browser', format: 'iife', target: 'chrome140', minify: true }),
]);
// Include notices for bundled npm packages and inline Phosphor icons. The server package also ships this directory.
await writeBundledNotices(bundles, `${OUT}/LICENSE-bundled.txt`, [`Phosphor Icons (direct assets)\n\n${(await readFile('vendor/phosphor/LICENSE', 'utf8')).trim()}\n`]);
await copyFile('licenses/engine-trademark-NOTICE.txt', `${OUT}/engine-trademark-NOTICE.txt`);
await writeFile(`${OUT}/THIRD-PARTY-NOTICES.txt`, [
  'LICENSE-bundled.txt — npm packages (including highlight.js 11.11.1 and xterm.js styles) and Phosphor Icons',
  'engine-trademark-NOTICE.txt — engine names and logos',
  'renderer/fonts/d2coding/OFL.txt — D2Coding',
  'renderer/fonts/jetbrains-mono/OFL.txt — JetBrains Mono',
].join('\n') + '\n');

await Promise.all([
  writeFile(`${OUT}/index.html`, loginHtml),
  (async () => writeFile(`${OUT}/app.css`, await webAppCss()))(),
  copyFile('src/web/theme-init.js', `${OUT}/theme-init.js`),
  writeFile(`${OUT}/work.html`, workHtml),
  (async () => writeFile(`${OUT}/work.css`, tokenizeRadius(await readFile('src/web/work.css', 'utf8'))))(),
  writeFile(`${RENDERER_OUT}/styles.css`, await buildRendererStyles()),
  cp('vendor/fonts/d2coding', `${RENDERER_OUT}/fonts/d2coding`, { recursive: true, filter: path => !path.endsWith('SOURCE.md') }),
  cp('vendor/fonts/jetbrains-mono', `${RENDERER_OUT}/fonts/jetbrains-mono`, { recursive: true, filter: path => !path.endsWith('SOURCE.md') }),
]);

// Use the same icon paths and manifest keys as build.mjs (assets/icon/SOURCE.md).
await mkdir(`${OUT}/icons`, { recursive: true });
for (const name of ['favicon.ico', 'icon.svg', 'apple-touch-icon.png', 'notification-badge.png']) await copyFile(`assets/icon/generated/web/${name}`, `${OUT}/icons/${name}`);

await mkdir(`${RENDERER_OUT}/icons/ui`, { recursive: true });
await copyFile('src/renderer/lair/icons/circle-notch.svg', `${RENDERER_OUT}/icons/ui/circle-notch.svg`);
// Load icon weights from ./icon-sets/<name>.js relative to work.html, which sits directly in OUT.
const iconSetFiles = await writeIconSetScripts(`${OUT}/icon-sets`);

const manifest = {};
const publicFiles = [
  ['index.html', `${OUT}/index.html`],
  ['app.css', `${OUT}/app.css`],
  ['app.js', `${OUT}/app.js`],
  ['theme-init.js', `${OUT}/theme-init.js`],
  ['icons/favicon.ico', `${OUT}/icons/favicon.ico`],
  ['icons/icon.svg', `${OUT}/icons/icon.svg`],
  ['icons/apple-touch-icon.png', `${OUT}/icons/apple-touch-icon.png`],
  ['icons/notification-badge.png', `${OUT}/icons/notification-badge.png`],
];
const sessionFiles = [
  ['THIRD-PARTY-NOTICES.txt', `${OUT}/THIRD-PARTY-NOTICES.txt`],
  ['LICENSE-bundled.txt', `${OUT}/LICENSE-bundled.txt`],
  ['engine-trademark-NOTICE.txt', `${OUT}/engine-trademark-NOTICE.txt`],
  ['work.html', `${OUT}/work.html`],
  ['work.css', `${OUT}/work.css`],
  ['work.js', `${OUT}/work.js`],
  ['code-view.js', `${OUT}/code-view.js`],
  ['renderer/code-lines.js', `${RENDERER_OUT}/code-lines.js`],
  ['renderer/styles.css', `${RENDERER_OUT}/styles.css`],
  ['renderer/icons/ui/circle-notch.svg', `${RENDERER_OUT}/icons/ui/circle-notch.svg`],
];

for (const [key, path] of publicFiles) await addManifest(manifest, key, path, 'public');
for (const [key, path] of sessionFiles) await addManifest(manifest, key, path, 'session');
for (const path of iconSetFiles) await addManifest(manifest, relative(OUT, path).split('\\').join('/'), path, 'session');

for (const fontRoot of ['d2coding', 'jetbrains-mono']) {
  const dir = `${RENDERER_OUT}/fonts/${fontRoot}`;
  for (const name of await readdir(dir)) {
    if (name !== 'OFL.txt' && !/\.(ttf|woff2)$/i.test(name)) continue;
    const abs = join(dir, name);
    await addManifest(manifest, `renderer/fonts/${fontRoot}/${name}`, abs, 'session');
  }
}

await writeFile(`${OUT}/manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`);
// Check only this builder's public output in dist/web.
await checkPersonalPaths([OUT]);
console.log(`Lair web 자원 빌드 완료 · dist/web · manifest ${Object.keys(manifest).length}개`);
