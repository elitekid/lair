// Wrap JSON from scripts/gen-icon-sets.mjs in <out>/<name>.js so the renderer loads each weight on first selection.
// The renderer IIFE cannot split code and desktop file:// pages cannot fetch JSON. Use same-origin scripts as for
// the diff editor (code-view.js). src/renderer/icon-render.ts reads and validates the data.
// Both desktop (build.mjs) and web (build-web.mjs) builds use this module.
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const SOURCE = 'src/renderer/assets/icon-sets';

/** Clear out, write the icon set scripts and return their paths. */
export async function writeIconSetScripts(out) {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const written = [];
  // gen-icon-sets.mjs defines the set names. Wrap the generated JSON files unchanged.
  const names = existsSync(SOURCE) ? (await readdir(SOURCE)).filter(file => file.endsWith('.json')).map(file => file.slice(0, -5)).sort() : [];
  if (!names.length) throw new Error(`아이콘 세트 ${SOURCE} 가 비어 있어. node scripts/gen-icon-sets.mjs 를 돌려.`);
  for (const name of names) {
    const file = `${SOURCE}/${name}.json`;
    const table = JSON.parse(await readFile(file, 'utf8'));
    const target = join(out, `${name}.js`);
    await writeFile(target, `(globalThis.LairIconSets=globalThis.LairIconSets||{})[${JSON.stringify(name)}]=${JSON.stringify(table)};\n`);
    written.push(target);
  }
  return written;
}
