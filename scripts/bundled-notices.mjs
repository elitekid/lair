// Collect full licenses in one file using esbuild metafile entries so notices cover every bundled npm dependency.
import { readdir, readFile, writeFile } from 'node:fs/promises';

export const MIT_TERMS = 'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), '
  + 'to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, '
  + 'and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\n'
  + 'The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.\n\n'
  + 'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, '
  + 'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER '
  + 'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS '
  + 'IN THE SOFTWARE.';

async function packageText(folder) {
  const manifest = JSON.parse(await readFile(`${folder}/package.json`, 'utf8'));
  const license = typeof manifest.license === 'string' ? manifest.license : manifest.license?.type;
  const files = (await readdir(folder)).filter(name => /^(licen[cs]e|copying|notice)([-.].*)?$/i.test(name)).sort();
  let body = (await Promise.all(files.map(async name => (await readFile(`${folder}/${name}`, 'utf8')).trim()))).filter(Boolean).join('\n\n');
  if (!body && manifest.name.startsWith('@xterm/')) {
    // headless and serialize lack license files. Use the full @xterm/xterm license from the same xterm.js repository.
    body = (await readFile(`${folder}/../xterm/LICENSE`, 'utf8')).trim();
  } else if (!body) {
    // For packages declaring MIT only in package.json (isarray and worker-f), include the author and full MIT text.
    const author = typeof manifest.author === 'string' ? manifest.author : manifest.author?.name;
    if (license !== 'MIT' || !author) throw new Error(`${manifest.name}의 라이선스 전문을 찾지 못했어.`);
    body = `MIT License\n\nCopyright (c) ${author}\n\n${MIT_TERMS}`;
  }
  return `${manifest.name}@${manifest.version} (${license})\n\n${body}\n`;
}

export async function writeBundledNotices(results, outfile, extra = []) {
  const folders = new Set();
  for (const { metafile } of results) {
    for (const output of Object.values(metafile.outputs)) {
      for (const [path, input] of Object.entries(output.inputs)) {
        const folder = input.bytesInOutput ? /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1] : undefined;
        if (folder) folders.add(folder);
      }
    }
  }
  const notices = await Promise.all([...folders].sort().map(packageText));
  await writeFile(outfile, [...notices, ...extra].join('\n----------------------------------------\n\n'));
}
