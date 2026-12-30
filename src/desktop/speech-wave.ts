import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { t } from '../shared/i18n/desktop-system';
import { SPEECH_MAX_SECONDS as MAX_SECONDS, SPEECH_SAMPLE_RATE as SAMPLE_RATE } from '../shared/speech-types';

const MAX_WAVE_BYTES = 16 * 1024 * 1024;
const invalid = () => new Error(t('desktopSystem.speech.badWave'));

/** Bound the read even if the file grows after stat. Never open a pipe or follow a final symlink. */
export async function readSpeechWave(file: unknown): Promise<ArrayBuffer> {
  if (typeof file !== 'string' || !isAbsolute(file) || !(await lstat(file)).isFile()) throw invalid();
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < 44 || info.size > MAX_WAVE_BYTES) throw invalid();
    const buffer = Buffer.allocUnsafe(info.size);
    for (let offset = 0; offset < info.size;) {
      const { bytesRead } = await handle.read(buffer, offset, info.size - offset, offset);
      if (!bytesRead) throw invalid();
      offset += bytesRead;
    }
    return decode(buffer);
  } finally { await handle.close(); }
}

function decode(buffer: Buffer): ArrayBuffer {
  const tag = (i: number) => buffer.toString('latin1', i, i + 4);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE' || buffer.readUInt32LE(4) + 8 !== buffer.length) throw invalid();
  let rate = 0;
  let channels = 0;
  let data: Buffer | undefined;
  for (let i = 12; i < buffer.length;) {
    if (i + 8 > buffer.length) throw invalid();
    const size = buffer.readUInt32LE(i + 4);
    const start = i + 8;
    if (start + size > buffer.length) throw invalid();
    if (tag(i) === 'fmt ') {
      if (rate || size < 16) throw invalid();
      const format = buffer.readUInt16LE(start);
      const extendedPcm = format === 0xfffe && size >= 40 && buffer.readUInt16LE(start + 18) === 16
        && buffer.toString('hex', start + 24, start + 40) === '0100000000001000800000aa00389b71';
      if ((format !== 1 && !extendedPcm) || buffer.readUInt16LE(start + 14) !== 16) throw invalid();
      channels = buffer.readUInt16LE(start + 2);
      rate = buffer.readUInt32LE(start + 4);
      if (!channels || !rate || buffer.readUInt16LE(start + 12) !== channels * 2
        || buffer.readUInt32LE(start + 8) !== rate * channels * 2) throw invalid();
    } else if (tag(i) === 'data') {
      if (data) throw invalid();
      data = buffer.subarray(start, start + size);
    }
    i = start + size + (size & 1);
  }
  if (!rate || !data?.length || data.length % (channels * 2)) throw invalid();
  const frames = data.length / (channels * 2);
  if (frames > rate * MAX_SECONDS) throw invalid();
  const step = rate / SAMPLE_RATE;
  const output = new Int16Array(Math.ceil(frames * SAMPLE_RATE / rate));
  // Downmix and average over each output interval when reducing the sample rate.
  const mono = (frame: number) => {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) sum += data.readInt16LE((frame * channels + ch) * 2);
    return sum / channels;
  };
  const source = step < 1 ? Float32Array.from({ length: frames }, (_, i) => mono(i)) : null;
  for (let i = 0; i < output.length; i++) {
    const at = i * step;
    const start = Math.floor(at);
    if (source) {
      const left = source[start];
      output[i] = Math.round(left + (source[Math.min(start + 1, frames - 1)] - left) * (at - start));
    } else {
      const end = Math.min((i + 1) * step, frames);
      let sum = 0;
      for (let j = start; j < end; j++) sum += mono(j) * (Math.min(end, j + 1) - Math.max(at, j));
      output[i] = Math.round(sum / (end - at));
    }
  }
  return output.buffer;
}
