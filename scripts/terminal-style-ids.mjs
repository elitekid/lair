// Export only terminal styles and color themes as JSON for desktop remote display settings. Importing values from
// src/remote/phone-contract.ts would bundle schemas and valibot. The fixed source contract already covers these lists in the remote fingerprint.
// Builds call writeTerminalStyleIds before bundling. Structural checks use checkTerminalStyleIds to compare without writing.
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = 'src/remote/terminal-style-ids.json';

async function expected() {
  const bundled = await build({
    stdin: { contents: "export { TERMINAL_LOOKS, TERMINAL_THEMES } from './src/remote/phone-contract';", resolveDir: root, loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent',
  });
  const { TERMINAL_LOOKS, TERMINAL_THEMES } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
  const body = `${JSON.stringify({ looks: [...TERMINAL_LOOKS], themes: [...TERMINAL_THEMES] }, null, 2)}\n`;
  const before = existsSync(join(root, OUT)) ? await readFile(join(root, OUT), 'utf8') : '';
  return { body, before, looks: TERMINAL_LOOKS.length, themes: TERMINAL_THEMES.length };
}

export async function writeTerminalStyleIds() {
  const { body, before, looks, themes } = await expected();
  if (before !== body) {
    await writeFile(join(root, OUT), body);
    console.log(`터미널 모양·테마 목록을 새로 썼어: ${OUT} (모양 ${looks}, 테마 ${themes})`);
  }
}

/** Compare generated lists with the phone contract, ignoring CRLF differences. */
export async function checkTerminalStyleIds() {
  const { body, before } = await expected();
  return before.replace(/\r\n/g, '\n') === body
    ? { ok: true }
    : { ok: false, problem: `${OUT} 가 폰 계약(src/remote/phone-contract.ts)의 TERMINAL_LOOKS·TERMINAL_THEMES 와 달라. node scripts/build.mjs 로 다시 만들어 줘.` };
}
