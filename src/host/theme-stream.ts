import { requireAssets } from './assets-native';
import { Readable } from 'node:stream';

const TRANSPARENT_TAIL = Buffer.from('\n<style>:root{color-scheme:normal!important}</style>\n');

/** Append TRANSPARENT_TAIL to the file stream and close the stream even if the response ends early. */
export function withSceneTail(source: Readable): Readable {
  async function* parts(): AsyncGenerator<Buffer> {
    yield* source;
    yield TRANSPARENT_TAIL;
  }
  const joined = Readable.from(parts(), { objectMode: false });
  joined.once('close', () => source.destroy());
  return joined;
}

export function sceneCsp(source: string): string {
  return `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${source}; style-src 'unsafe-inline' ${source}; img-src ${source} data: blob:; media-src ${source} blob:; font-src ${source} data:; connect-src ${source}; base-uri 'none'; form-action 'none'; sandbox allow-scripts`;
}

/** Accept one 'bytes=a-b' range. Return null for missing or unrecognized input (full file) and 'bad' for an out-of-bounds range. */
function byteRange(header: string | null, size: number): { start: number; end: number } | 'bad' | null {
  if (header && Number.isSafeInteger(size) && size >= 0) {
    const plan = requireAssets().streamRange(header.trim(), size);
    return plan[0] === 2 ? 'bad' : plan[0] === 1 ? { start: plan[1], end: plan[2] } : null;
  }
  return null;
}

export function themeStreamPlan(size: number, rangeHeader: string | null, entry = false) {
  const range = entry ? null : byteRange(rangeHeader, size);
  if (range === 'bad') return { status: 416, range: null, headers: { 'Content-Range': `bytes */${size}` } };
  return {
    status: range ? 206 : 200,
    range,
    headers: {
      'Content-Length': String(range ? range.end - range.start + 1 : size + (entry ? TRANSPARENT_TAIL.byteLength : 0)),
      ...(entry ? {} : { 'Accept-Ranges': 'bytes' }),
      ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${size}` } : {}),
    },
  };
}
