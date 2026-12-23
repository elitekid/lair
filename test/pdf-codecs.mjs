// node test/pdf-codecs.mjs dist/documents/native/documents-<platform>-<arch>.node
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';

const native = createRequire(import.meta.url)(resolve(process.argv[2]));
function imagePdf(filter, bytes, params = '') {
  const draw = 'q 512 0 0 512 0 0 cm /Im Do Q';
  const objects = [
    '/Type /Catalog /Pages 2 0 R >>',
    '/Type /Pages /Count 1 /Kids [3 0 R] >>',
    '/Type /Page /Parent 2 0 R /MediaBox [0 0 512 512] /Resources << /XObject << /Im 5 0 R >> >> /Contents 4 0 R >>',
    `/Length ${draw.length} >>\nstream\n${draw}\nendstream`,
    `/Type /XObject /Subtype /Image /Width 32 /Height 32 ${params} /Filter /${filter} /Length ${bytes.length} >>\nstream\n${bytes.toString('latin1')}\nendstream`,
  ];
  let pdf = '%PDF-1.7\n';
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (const [i, body] of objects.entries()) {
    xref += String(pdf.length).padStart(10, '0') + ' 00000 n \n';
    pdf += `${i+1} 0 obj\n<< ${body}\nendobj\n`;
  }
  return Buffer.from(pdf + xref + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`, 'latin1');
}

function paint(bytes) {
  const stop = Buffer.alloc(1);
  const pdf = native.readPdf(bytes, 1500, 1e7, 2000, stop, 10);
  const doc = new native.PdfDocument(pdf.pages, pdf.readable, 10, 100, 0, 16, 50);
  return doc.paint(bytes, pdf.source, stop).images;
}

test('JPX with only rTRC keeps the unprofiled RGB pixels', () => {
  // OpenJPEG lossless 32×32 constant RGB, no multi-component transform.
  const jp2 = Buffer.from('AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAIAAAACAAAwcHAAAAAAAPY29scgEAAAAAABAAAACzanAyY/9P/1EALwAAAAAAIAAAACAAAAAAAAAAAAAAACAAAAAgAAAAAAAAAAAAAwcBAQcBAQcBAf9SAAwAAAABAAUEBAAB/1wAE0BASEhQSEhQSEhQSEhQSEhQ/2QAJQABQ3JlYXRlZCBieSBPcGVuSlBFRyB2ZXJzaW9uIDIuNS4z/5AACgAAAAAALAAB/5PPtAgHX8PnBAQfz7QIBD+AgICAgICAgICAgICAgID/2Q==','base64');
  const icc = Buffer.alloc(156);
  icc.writeUInt32BE(icc.length);
  icc.write('mntrRGB XYZ ', 12);
  icc.write('acsp', 36);
  icc.writeUInt32BE(1, 128);
  icc.write('rTRC', 132);
  icc.writeUInt32BE(144, 136);
  icc.writeUInt32BE(12, 140);
  icc.write('curv', 144);
  const colr = jp2.indexOf('colr') - 4;
  const header = jp2.indexOf('jp2h') - 4;
  jp2.writeUInt32BE(jp2.readUInt32BE(header) + icc.length - 4, header);
  jp2.writeUInt32BE(11 + icc.length, colr);
  jp2[colr + 8] = 2;
  const pdf = imagePdf('JPXDecode', Buffer.concat([jp2.subarray(0, colr+11), icc, jp2.subarray(colr+15)]));
  assert.deepEqual(Buffer.from(paint(pdf)[0].data), Buffer.alloc(32*32*3, Buffer.from([63,147,203])));
});

// Guards the at_bytes==0 early exit; the old path also returned no image, so this checks outcome, not the shortcut.
test('JBIG2 rejects unknown-length arithmetic region with extended template 1', () => {
  const region = Buffer.alloc(18);
  region.writeUInt32BE(32);
  region.writeUInt32BE(32, 4);
  region[17] = 0x12;
  const bytes = Buffer.concat([
    Buffer.from('0000000130000100000013', 'hex'), region.subarray(0, 16), Buffer.from([64, 0, 0]),
    Buffer.from('00000002260001ffffffff', 'hex'), region,
    Buffer.from('ffac00000020', 'hex'),
  ]);
  assert.equal(paint(imagePdf('JBIG2Decode', bytes, '/ColorSpace /DeviceGray /BitsPerComponent 1')).length, 0);
});
