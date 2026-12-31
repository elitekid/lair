// Generate icon weight sets.
// Extract only paths for renderer keys from SVGs in the MIT-licensed dev dependency @phosphor-icons/core.
//   src/renderer/icons.ts                      regular icons embedded in the renderer bundle
//   src/renderer/assets/icon-sets/<weight>.json thin, light, bold, fill and duotone tables shipped as renderer assets
//   src/shared/icon-names.ts                   keys shared by main and renderer for imported icon validation
// Shapes use [{ d, o? }]. The lighter duotone layer has opacity o = 0.2.
// Strip '-fill' to get the Phosphor name for active keys and always draw them with fill weight.
// For pairs such as star/star-fill, draw the inactive icon at the selected weight except in the fill set,
// where regular keeps the two states distinct. Other keys use the selected weight.
// Report and fail on missing files or unsupported SVG elements or attributes.
// Sort by key for byte-identical output on reruns.
// Usage: node scripts/gen-icon-sets.mjs [--from <@phosphor-icons/core directory>]
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PALETTE_SLOTS } from '../src/renderer/palette-items.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Add new renderer icon keys here and regenerate. */
const KEYS = [...new Set([
  ...Object.values(PALETTE_SLOTS),
  'alarm', 'arrow-elbow-down-right', 'arrow-right', 'dot', 'exclamation-mark', 'question', 'arrow-bend-up-left', 'arrow-down', 'arrow-square-out', 'arrow-up', 'arrows-clockwise', 'arrows-in-simple',
  'bell', 'bell-fill', 'binoculars', 'book-open', 'brackets-curly', 'broom',
  'calendar-blank', 'calendar-dots', 'caret-down', 'caret-left', 'caret-right', 'caret-up', 'chart-bar', 'chat-circle', 'chat-circle-fill',
  'check', 'check-circle', 'circle', 'circle-half', 'circle-half-tilt', 'circle-notch', 'clipboard', 'clipboard-text', 'clock',
  'cloud', 'cloud-arrow-up', 'cloud-sun', 'code', 'copy', 'corners-in', 'corners-out', 'crop',
  'database', 'device-mobile-speaker', 'diamond', 'dots-three', 'dots-three-outline', 'download-simple', 'export', 'eye',
  'file', 'file-archive', 'file-arrow-down', 'file-arrow-up', 'file-audio', 'file-c', 'file-c-sharp', 'file-cloud', 'file-code',
  'file-cpp', 'file-css', 'file-csv', 'file-dashed', 'file-doc', 'file-html', 'file-image', 'file-ini', 'file-jpg', 'file-js',
  'file-jsx', 'file-lock', 'file-md', 'file-pdf', 'file-png', 'file-ppt', 'file-py', 'file-rs', 'file-sql', 'file-svg',
  'file-text', 'file-ts', 'file-tsx', 'file-video', 'file-vue', 'file-x', 'file-xls', 'file-zip', 'flow-arrow',
  'folder', 'folder-fill', 'folder-open', 'gear-six', 'gear-six-fill', 'git-branch', 'git-pull-request', 'github-logo', 'globe',
  'hourglass-high', 'image', 'info', 'keyboard', 'lightbulb', 'lightning', 'lightning-fill', 'list', 'list-bullets', 'list-dashes', 'lock',
  'magnifying-glass', 'map-pin', 'microphone', 'microphone-fill', 'monitor', 'moon', 'music-notes', 'note-pencil', 'notebook',
  'package', 'panes', 'panes-rows', 'paper-plane-tilt', 'paper-plane-tilt-fill', 'paperclip', 'pause', 'pencil-simple', 'play', 'plus', 'puzzle-piece',
  'shield-check', 'shuffle-angular', 'sparkle', 'speaker-high', 'speaker-simple-high', 'squares-four', 'star', 'star-fill', 'stop', 'stop-fill', 'sun',
  'tag', 'terminal-window', 'text-aa', 'trash', 'tree-structure', 'upload-simple', 'user', 'video-camera', 'warning', 'waveform', 'wrench', 'x', 'x-circle',
])].sort();

/** Map the original 'panes' (side by side) and 'panes-rows' (stacked) keys to their Phosphor names. */
const PHOSPHOR_NAME = { panes: 'square-split-horizontal', 'panes-rows': 'square-split-vertical' };

/** Weights emitted as JSON. The regular set is embedded in icons.ts. */
const SET_WEIGHTS = ['thin', 'light', 'bold', 'fill', 'duotone'];

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Allow commands, numbers and separators in path d. Exclude quotes and angle brackets because the renderer builds attribute strings. */
const PATH_D = /^[MmLlHhVvCcSsQqTtAaZz0-9.,eE\s+-]+$/;
const ROOT_ATTRS = { xmlns: SVG_NS, viewBox: '0 0 256 256', fill: 'currentColor' };

function fail(message) {
  console.error(`gen-icon-sets: ${message}`);
  process.exit(1);
}

function argument(name) {
  const at = process.argv.indexOf(name);
  if (at < 0) return undefined;
  const value = process.argv[at + 1];
  if (!value || value.startsWith('--')) fail(`${name} 뒤에 폴더를 줘.`);
  return value;
}

/** Parse 'a="1" b="2"' into [name, value] pairs. Return null on unmatched text. */
function readAttributes(text) {
  const out = [];
  const pattern = /\s+([A-Za-z][A-Za-z0-9:-]*)="([^"<>]*)"/gy;
  let at = 0;
  while (at < text.length) {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (!match) return /^\s*$/.test(text.slice(at)) ? out : null;
    out.push([match[1], match[2]]);
    at = pattern.lastIndex;
  }
  return out;
}

/** Extract only paths from one SVG and throw a descriptive error for unsupported input. */
function shapesOfSvg(text, { allowOpacity }) {
  const whole = /^\s*<svg((?:\s+[^\s=>]+="[^"<>]*")*)\s*>([\s\S]*)<\/svg>\s*$/.exec(text);
  if (!whole) throw new Error('svg 최상위 요소 하나로 된 글이 아니야');
  const rootAttributes = readAttributes(whole[1]);
  if (!rootAttributes) throw new Error('svg 속성을 읽지 못했어');
  for (const [name, value] of rootAttributes) {
    if (!Object.hasOwn(ROOT_ATTRS, name)) throw new Error(`svg 에 허용하지 않은 속성 ${name}`);
    if (ROOT_ATTRS[name] !== value) throw new Error(`svg ${name}="${value}" 가 기대 값 "${ROOT_ATTRS[name]}" 와 달라`);
  }
  const shapes = [];
  // Accept both <path …/> and <path …></path> without inner text.
  const element = /\s*<path((?:\s+[^\s=>/]+="[^"<>]*")*)\s*(?:\/>|>\s*<\/path>)/y;
  const body = whole[2];
  let at = 0;
  while (at < body.length) {
    if (/^\s*$/.test(body.slice(at))) break;
    element.lastIndex = at;
    const match = element.exec(body);
    if (!match) throw new Error(`path 말고 다른 요소가 있어: ${body.slice(at, at + 40).trim()}`);
    at = element.lastIndex;
    const attributes = readAttributes(match[1]);
    if (!attributes) throw new Error('path 속성을 읽지 못했어');
    let d;
    let o;
    for (const [name, value] of attributes) {
      if (name === 'd' && d === undefined) {
        if (!PATH_D.test(value)) throw new Error('path d 에 허용하지 않은 글자가 있어');
        d = value.trim();
      } else if (name === 'opacity' && allowOpacity && o === undefined) {
        const number = Number(value);
        if (!/^(?:0|1|0?\.\d+)$/.test(value) || !(number >= 0 && number <= 1)) throw new Error(`path opacity="${value}" 를 받을 수 없어`);
        o = number;
      } else {
        throw new Error(`path 에 허용하지 않은 속성 ${name}`);
      }
    }
    if (!d) throw new Error('path 에 d 가 없어');
    shapes.push(o === undefined ? { d } : { d, o });
  }
  if (!shapes.length) throw new Error('path 가 하나도 없어');
  return shapes;
}

/** Resolve the Phosphor name and weight for this key and set. */
function planOf(key, weight) {
  if (key.endsWith('-fill')) return { name: key.slice(0, -'-fill'.length), weight: 'fill' };
  const name = Object.hasOwn(PHOSPHOR_NAME, key) ? PHOSPHOR_NAME[key] : key;
  const pairedOff = KEYS.includes(`${key}-fill`);
  return { name, weight: weight === 'fill' && pairedOff ? 'regular' : weight };
}

const cache = new Map();
async function shapesFor(source, name, weight) {
  const file = weight === 'regular' ? join(source, 'assets', 'regular', `${name}.svg`) : join(source, 'assets', weight, `${name}-${weight}.svg`);
  if (cache.has(file)) return cache.get(file);
  if (!existsSync(file)) fail(`${file} 가 없어(Phosphor 이름 ${name}, 굵기 ${weight}).`);
  let shapes;
  try {
    shapes = shapesOfSvg(await readFile(file, 'utf8'), { allowOpacity: weight === 'duotone' });
  } catch (error) {
    fail(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  cache.set(file, shapes);
  return shapes;
}

async function tableFor(source, weight) {
  const table = [];
  for (const key of [...KEYS].sort()) {
    const plan = planOf(key, weight);
    table.push([key, await shapesFor(source, plan.name, plan.weight)]);
  }
  return table;
}

const shapeText = shapes => JSON.stringify(shapes.map(shape => (shape.o === undefined ? { d: shape.d } : { d: shape.d, o: shape.o })));

function iconsModule(table) {
  return [
    '// Generated file: do not edit. scripts/gen-icon-sets.mjs builds it from the regular weight of @phosphor-icons/core.',
    '// Command: node scripts/gen-icon-sets.mjs',
    '// src/renderer/icon-render.ts draws icons and switches sets. Values are path d strings only, with no user input mixed in.',
    'export const ICON_SHAPES: Readonly<Record<string, ReadonlyArray<{ d: string; o?: number }>>> = {',
    ...table.map(([key, shapes]) => `  ${JSON.stringify(key)}: ${shapeText(shapes)},`),
    '};',
    '',
  ].join('\n');
}

function namesModule() {
  return [
    '// Generated from KEYS in scripts/gen-icon-sets.mjs. Do not edit manually. Regenerate with node scripts/gen-icon-sets.mjs.',
    '// UI icon keys. Imported icons can override only these names.',
    'export const ICON_NAMES: readonly string[] = [',
    ...[...KEYS, ...Object.keys(PALETTE_SLOTS)].sort().map(key => `  ${JSON.stringify(key)},`),
    '];',
    '',
  ].join('\n');
}

const setJson = table => `{\n${table.map(([key, shapes]) => `${JSON.stringify(key)}:${shapeText(shapes)}`).join(',\n')}\n}\n`;

async function main() {
  const source = resolve(argument('--from') ?? join(root, 'node_modules', '@phosphor-icons', 'core'));
  const manifestPath = join(source, 'package.json');
  if (!existsSync(manifestPath)) fail(`${source} 에 package.json 이 없어. npm install 뒤 다시 돌리거나 --from 으로 폴더를 줘.`);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.name !== '@phosphor-icons/core') fail(`${manifestPath} 의 name 이 ${manifest.name ?? '(없음)'} 라서 @phosphor-icons/core 가 아니야.`);
  if (new Set(KEYS).size !== KEYS.length) fail('KEYS 에 같은 키가 두 번 있어.');

  await writeFile(join(root, 'src/renderer/icons.ts'), iconsModule(await tableFor(source, 'regular')));
  await writeFile(join(root, 'src/shared/icon-names.ts'), namesModule());
  const outFolder = join(root, 'src/renderer/assets/icon-sets');
  await mkdir(outFolder, { recursive: true });
  for (const weight of SET_WEIGHTS) await writeFile(join(outFolder, `${weight}.json`), setJson(await tableFor(source, weight)));
  console.log(`아이콘 세트 생성 완료 · @phosphor-icons/core@${manifest.version} · 키 ${KEYS.length}개 · regular(icons.ts) + ${SET_WEIGHTS.join('·')}(JSON)`);
}

await main();
