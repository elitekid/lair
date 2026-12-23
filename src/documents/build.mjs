// Both scripts/build.mjs and scripts/build-server.mjs build the document worker into dist/documents/.
// Bundle pure JS dependencies and copy resources read as files at runtime.
// The worker resolves resources relative to its own directory without relying on the repository's node_modules.
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { writeBundledNotices } from '../../scripts/bundled-notices.mjs';

const OUT = 'dist/documents';

async function manifestOf(pkg) {
  const manifest = JSON.parse(await readFile(`node_modules/${pkg}/package.json`, 'utf8'));
  if (manifest.name !== pkg) throw new Error(`${pkg} package.json name 이 ${manifest.name} 라서 달라.`);
  return manifest;
}

/** Check that both training packages share the langData version used in the extraction key. */
async function checkPartVersions() {
  const lang = (await manifestOf('@tesseract.js-data/kor')).version;
  if (lang !== (await manifestOf('@tesseract.js-data/eng')).version) throw new Error('학습 자료 kor·eng 버전이 서로 달라.');
}

async function notice(pkg, file, { licenseFile, spdx }) {
  const manifest = await manifestOf(pkg);
  const license = typeof manifest.license === 'string' ? manifest.license : manifest.license?.type;
  if (license !== spdx) throw new Error(`${pkg} package.json license 가 ${license ?? '(없음)'} 라서 기대 ${spdx} 와 달라.`);
  const path = `node_modules/${pkg}/${licenseFile}`;
  if (!existsSync(path)) throw new Error(`${pkg} 의 라이선스 파일 ${licenseFile} 을 찾지 못했어.`);
  const body = (await readFile(path, 'utf8')).trim();
  if (!body) throw new Error(`${pkg} 라이선스 전문이 비어 있어.`);
  await writeFile(`${OUT}/${file}`, `${pkg}@${manifest.version}\n\n${body}\n`);
}

// Patch jpeg-js 0.4.4 only in the document worker bundle. Leave installed files and the video worker intact.
// Share coefficient storage across a row while retaining block size and memory checks.
const jpegBuffers = {
  name: 'jpeg-buffers',
  setup(builder) {
    builder.onLoad({ filter: /[/\\]jpeg-js[/\\]lib[/\\](decoder|encoder)\.js$/ }, async ({ path }) => {
      let contents = await readFile(path, 'utf8');
      const edits = path.endsWith('decoder.js') ? [
        ['new Uint8Array(jpegData)', 'jpegData instanceof Uint8Array ? jpegData : new Uint8Array(jpegData)'],
        ['var row = [];', 'var row = [], pool = new Int32Array(64 * blocksPerLineForMcu);'],
        ['row.push(new Int32Array(64))', 'row.push(pool.subarray(j * 64, j * 64 + 64))'],
        // Preserve the original RGBA cost for OCR fallback decisions. getData accounts for components separately.
        ['decoder.parse(arr);', `decoder.parse(arr);
          if (opts.useTArray && !opts.formatAsRGBA) {
            const direct = decoder.components.length === 3;
            // Count all four bytes for direct RGB output. For grayscale or CMYK, count only alpha beyond the RGB allocation below.
            JpegImage.requestMemoryAllocation(decoder.width * decoder.height * (direct ? 4 : 1));
            if (direct) {
              const data = decoder.getData(decoder.width, decoder.height);
              return data.encoded ? data : { width: decoder.width, height: decoder.height, data };
            }
          }`],
        // Downscale only after getData's original RGB limit check, just before allocating RGB.
        ['requestMemoryAllocation(dataLength);', `requestMemoryAllocation(dataLength);
          if (this.components.length === 3 && this.opts.reduceAttachment) {
            const encoded = this.opts.reduceAttachment(this);
            if (encoded) return { encoded };
          }`],
      ] : [
        ['var byteout = [];', 'var byteout, used;'],
        ['byteout = new Array();', 'byteout = Buffer.alloc(image.width * image.height + 1024); used = 0;'],
        ['byteout.push(value);', `if (used === byteout.length) {
          const grown = Buffer.alloc(used * 2);
          byteout.copy(grown);
          byteout = grown;
        }
        byteout[used++] = value;`],
        // Worker messages clone the entire backing buffer, so trim the dedicated buffer to the used length.
        ['return Buffer.from(byteout);', 'return Buffer.from(byteout.buffer.transferToFixedLength(used));'],
      ];
      for (const [from, to] of edits) {
        if (!contents.includes(from) || contents.indexOf(from) !== contents.lastIndexOf(from)) {
          throw new Error('jpeg-js 버퍼 최적화 대상이 바뀌었어. ' + from);
        }
        contents = contents.replace(from, to);
      }
      return { contents };
    });
  },
};

export async function buildDocuments() {
  await checkPartVersions();
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  const common = { metafile: true, bundle: true, platform: 'node', format: 'cjs', target: 'node22', logLevel: 'warning' };
  const bundles = await Promise.all([
    build({ ...common, entryPoints: ['src/documents/worker.ts'], outfile: `${OUT}/worker.cjs`, plugins: [jpegBuffers], external: ['*.node'] }),
    // The video contact sheet worker runs separately from the document worker.
    build({ ...common, entryPoints: ['src/documents/clip-sheet-worker.ts'], outfile: `${OUT}/clip-sheet-worker.cjs` }),
  ]);
  // Ship only the LSTM-only 4.0.0_best_int training data.
  await mkdir(`${OUT}/lang`, { recursive: true });
  for (const lang of ['kor', 'eng']) {
    const packed = await readFile(`node_modules/@tesseract.js-data/${lang}/4.0.0_best_int/${lang}.traineddata.gz`);
    await writeFile(`${OUT}/lang/${lang}.traineddata`, gunzipSync(packed));
  }
  // License notices
  await writeBundledNotices(bundles, `${OUT}/LICENSE-bundled.txt`);
  await cp('native/documents/LICENSE-adobe-cmaps', OUT + '/LICENSE-adobe-cmaps.txt');
  await cp('native/ocr/NOTICE.md', `${OUT}/LICENSE-tesseract.txt`);
  await notice('jpeg-js', 'LICENSE-jpeg-js.txt', { licenseFile: 'LICENSE', spdx: 'BSD-3-Clause' });
  const kor = await manifestOf('@tesseract.js-data/kor');
  const eng = await manifestOf('@tesseract.js-data/eng');
  for (const item of [kor, eng]) if (item.license !== 'MIT') throw new Error(`${item.name} license 가 ${item.license} 라서 기대 MIT 와 달라.`);
  await writeFile(`${OUT}/LICENSE-tesseract-data.txt`,
    `${kor.name}@${kor.version} · ${eng.name}@${eng.version}\n\n`
    + 'lair-next 는 이 두 꾸러미의 4.0.0_best_int 학습 자료(kor.traineddata.gz, eng.traineddata.gz)의 압축을 풀어 싣는다.\n'
    + `꾸러미 package.json 의 license 는 MIT 다(저장소 ${typeof kor.repository === 'string' ? kor.repository : kor.repository?.url ?? '정보 없음'}). 꾸러미는 별도 라이선스 파일을 싣지 않는다.\n`
    + '네이티브 Tesseract 가 이 자료를 직접 읽는다. 원본 tessdata_best 의 Apache-2.0 전문은 LICENSE-tesseract.txt 의 tesseract/LICENSE 절에 있다.\n');
  console.log('문서 작업자 산출물 완료 · dist/documents');
}
