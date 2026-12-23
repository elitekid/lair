// Write the four src/shared/i18n/wire-*.ts dictionaries merged by wire.ts to one JSON file. The phone app copies it byte for byte
// to localize keys and arguments. Exclude the copy from the remote fingerprint because the sources are already covered.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';

const OUT = 'src/remote/phone-wire-text.json';

const sorted = table => Object.fromEntries(Object.keys(table).sort().map(key => [key, table[key]]));

export async function writePhoneWireText() {
  const bundled = await build({
    stdin: { contents: "export { wireTables } from './src/shared/i18n/wire';", resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent',
  });
  const { wireTables } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
  // Read the prefix table directly so phones can localize past activity entries for failed UI commands in the current language.
  const screen = await build({
    stdin: { contents: "export { keyedTables } from './src/renderer/keyed-text';", resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent',
  });
  const { keyedTables } = await import(`data:text/javascript;base64,${Buffer.from(screen.outputFiles[0].text).toString('base64')}`);
  const ko = { ...wireTables.ko }, en = { ...wireTables.en }, legacyArgs = { ...wireTables.legacyArgs };
  const taken = new Set(Object.keys(ko));
  for (const [prefix, catalog] of keyedTables.catalogs) {
    for (const key of catalog.raw.keys()) {
      if (!key.startsWith(prefix) || taken.has(key)) continue;
      const row = {};
      // Call functions with '{name}' placeholders. Phones use the template only when all arguments exist, falling back to the received text.
      const holes = new Proxy({}, { get: (_, name) => (typeof name === 'string' ? `{${name}}` : undefined) });
      for (const language of ['ko', 'en']) { try { row[language] = catalog.raw.in(language, key, holes); } catch { row[language] = undefined; } }
      if (typeof row.ko !== 'string' || typeof row.en !== 'string') continue;
      // Skip conditional phrases if empty arguments differ from simply removing placeholders. Phones use the received text instead.
      const empties = new Proxy({}, { get: (_, name) => (typeof name === 'string' ? '' : undefined) });
      const squash = text => text.replace(/\s+/g, ' ').trim();
      let conditional = false;
      for (const language of ['ko', 'en']) { try { if (squash(catalog.raw.in(language, key, empties)) !== squash(row[language].replace(/\{\w+\}/g, ''))) conditional = true; } catch { conditional = true; } }
      // Skip plural-sensitive keys if calling with all ones differs from substituting 1 into every placeholder.
      const ones = new Proxy({}, { get: (_, name) => (typeof name === 'string' ? '1' : undefined) });
      for (const language of ['ko', 'en']) { try { if (catalog.raw.in(language, key, ones) !== row[language].replace(/\{\w+\}/g, '1')) conditional = true; } catch { conditional = true; } }
      if (conditional) continue;
      ko[key] = row.ko; en[key] = row.en;
      const names = keyedTables.bilingual[key];
      if (names) {
        // English uses nameEn. For older records with only name, legacyArgs fills both fields with the same value.
        for (const name of names) en[key] = en[key].replaceAll(`{${name}}`, `{${name}En}`);
        legacyArgs[key] = Object.fromEntries(names.map(name => [`${name}En`, name]));
      }
    }
  }
  for (const [language, table] of Object.entries({ ko, en })) {
    for (const [key, value] of Object.entries(table)) if (typeof value !== 'string') throw new Error(`전송 사전 ${language} ${key} 값이 글이 아니야.`);
  }
  const body = `${JSON.stringify({ version: 1, legacyArgs: sorted(legacyArgs), ko: sorted(ko), en: sorted(en) }, null, 2)}\n`;
  const before = existsSync(OUT) ? await readFile(OUT, 'utf8') : '';
  if (before !== body) {
    await writeFile(OUT, body);
    console.log(`폰용 전송 사전을 새로 썼어: ${OUT} sha256 ${createHash('sha256').update(body).digest('hex')} (키 ${Object.keys(ko).length})`);
  }
}
