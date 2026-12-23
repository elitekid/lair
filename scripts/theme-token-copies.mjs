// Generated source token values used by custom themes (structure rule 2, "define once"). The sources are the original Lair CSS fragments and the common style, which are not edited; only the needed values are extracted here into two files.
//  - src/renderer/styles/theme-text-scale.css: declarations multiplying the 9 font sizes by the text factor (--text-ui-k). The original value has to be multiplied, so the source cannot be referenced.
//  - src/logic/theme-fonts.ts: the two default font lists (a theme overrides --font-sans and --font-mono, so referencing the source would be circular).
// The build rewrites them before computing fingerprints (writeThemeTokenCopies); the structure check does not write and only compares them with the sources (checkThemeTokenCopies). The original CSS is not read at runtime.
import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSS_OUT = 'src/renderer/styles/theme-text-scale.css';
const TS_OUT = 'src/logic/theme-fonts.ts';
const read = file => readFileSync(join(root, file), 'utf8');
const readOr = file => existsSync(join(root, file)) ? read(file).replace(/\r\n/g, '\n') : '';
const valueOf = (text, name) => text.match(new RegExp(`${name.replace(/-/g, '\\-')}:\\s*([^;]+);`))?.[1].trim();
const need = (value, name) => { if (!value) throw new Error(`원본에서 ${name} 값을 못 찾았어(theme-token-copies)`); return value; };

function expected() {
  const tokens = read('src/renderer/lair/css/00-tokens.css');
  const common = read('src/renderer/styles/ui-style-common.css');
  const scaled = (text, name) => `${name}: calc(${need(valueOf(text, name), name)} * var(--text-ui-k, 1));`;
  const rem = ['--text-xs', '--text-sm', '--text-base', '--text-md', '--text-lg'].map(name => `  ${scaled(tokens, name)}`);
  const px = ['--ux-fs-xs', '--ux-fs-sm', '--ux-fs-md', '--ux-fs-lg'].map(name => `  ${scaled(common, name)}`);
  const css = [
    '/* Generated file, do not edit. Regenerate with node scripts/build.mjs (generator: scripts/theme-token-copies.mjs). */',
    '/* Screen-wide text factor (text.scale → --text-ui-k). Applied to the original text tokens (lair/css/00-tokens.css, styles/ui-style-common.css) only under html[data-theme-text].',
    '   Wins by selector specificity: html[data-theme-text] (0,1,1) overrides :root and [data-ui-style] (0,1,0) regardless of file order, and body definitions are overridden by html[data-theme-text] body (0,1,2). */',
    'html[data-theme-text] {', ...rem, '}', 'html[data-theme-text], html[data-theme-text] body {', ...px, '}', '',
  ].join('\n');
  const ts = [
    '// Generated file, do not edit. Regenerate with node scripts/build.mjs (generator: scripts/theme-token-copies.mjs).',
    '// The source of truth is --font-sans and --font-mono in the original Lair fragment src/renderer/lair/css/00-tokens.css.',
    `export const SANS_FALLBACK = ${JSON.stringify(need(valueOf(tokens, '--font-sans'), '--font-sans'))};`,
    `export const MONO_FALLBACK = ${JSON.stringify(need(valueOf(tokens, '--font-mono'), '--font-mono'))};`, '',
  ].join('\n');
  return { css, ts };
}

export async function writeThemeTokenCopies() {
  const { css, ts } = expected();
  for (const [file, body] of [[CSS_OUT, css], [TS_OUT, ts]]) {
    if (readOr(file) !== body) { await writeFile(join(root, file), body); console.log(`꾸민 테마 원본 토큰 생성물을 새로 썼어: ${file}`); }
  }
}

/** Checks that the generated files match the sources. Returns an empty list when they match. */
export function checkThemeTokenCopies() {
  const { css, ts } = expected();
  return [[CSS_OUT, css], [TS_OUT, ts]].filter(([file, body]) => readOr(file) !== body)
    .map(([file]) => `${file} 가 원본 토큰(00-tokens.css·ui-style-common.css)과 달라. node scripts/build.mjs 로 다시 만들어 줘.`);
}
