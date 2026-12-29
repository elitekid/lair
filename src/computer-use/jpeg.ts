import type { Frame } from './bridge';

// Baseline sequential JPEG, 4:4:4 to retain coloured edges on small glyphs.
const zigzag = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
const quant = [
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 58, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
].map(n => Math.round(n * 0.6));
const basis = Float64Array.from({ length: 64 }, (_, i) => {
  const k = i >> 3;
  return Math.cos(Math.PI * (2 * (i % 8) + 1) * k / 16) * (k ? 0.5 : Math.SQRT1_2 / 2);
});

function transform(src: Float64Array, tmp: Float64Array) {
  for (let row = 0; row < 64; row += 8) {
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let i = 0; i < 8; i++) s += src[row + i] * basis[8 * u + i];
      tmp[row + u] = s;
    }
  }
  for (let v = 0; v < 64; v += 8) {
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let i = 0; i < 8; i++) s += tmp[8 * i + u] * basis[v + i];
      src[v + u] = Math.round(s / quant[v + u]);
    }
  }
}

class Encoder {
  bytes = [255, 216];
  private bits = 0;
  private count = 0;
  private tmp = new Float64Array(64);
  private codes = new Int32Array(256);
  private lengths = new Int32Array(256);
  private dc = [0, 0, 0];

  private segment(marker: number, data: number[]) {
    const length = data.length + 2;
    this.bytes.push(255, marker, length >> 8, length & 255, ...data);
  }

  constructor(w: number, h: number) {
    this.segment(224, [74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
    this.segment(219, [0, ...zigzag.map(i => quant[i])]);
    this.segment(192, [8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 17, 0, 2, 17, 0, 3, 17, 0]);
    const dc = Array.from({ length: 12 }, (_, i) => i);
    const counts = new Array<number>(16).fill(0);
    counts[3] = dc.length;
    this.segment(196, [0, ...counts, ...dc]);

    // Short codes for EOB and common run/size pairs. The remaining symbols
    // share one length. Generate both the DHT and the encoder from this list.
    const ac = [0, 1, 2, 3, 4, 240];
    for (let run = 0; run < 16; run++) {
      for (let size = 1; size <= 10; size++) {
        if (run || size > 4) ac.push(run * 16 + size);
      }
    }
    counts[1] = 1;
    counts[3] = 4;
    counts[8] = ac.length - 5;
    this.segment(196, [16, ...counts, ...ac]);
    let code = 0;
    let index = 0;
    counts.forEach((n, i) => {
      for (let k = 0; k < n; k++) {
        const symbol = ac[index++];
        this.codes[symbol] = code++;
        this.lengths[symbol] = i + 1;
      }
      code <<= 1;
    });
    this.segment(218, [3, 1, 0, 2, 0, 3, 0, 0, 63, 0]);
  }

  private write(value: number, length: number) {
    this.bits = (this.bits << length) | value;
    this.count += length;
    while (this.count >= 8) {
      this.count -= 8;
      const byte = (this.bits >>> this.count) & 255;
      this.bytes.push(byte);
      if (byte === 255) this.bytes.push(0);
    }
  }

  private ac(symbol: number) {
    this.write(this.codes[symbol], this.lengths[symbol]);
  }

  block(data: Float64Array, channel: number) {
    transform(data, this.tmp);
    let zeros = 0;
    for (const i of zigzag) {
      const value = i ? data[i] : data[i] - this.dc[channel];
      if (i && !value) {
        zeros++;
        continue;
      }
      const length = 32 - Math.clz32(Math.abs(value));
      if (i === 0) {
        this.dc[channel] = data[i];
        this.write(length, 4);
      } else {
        while (zeros >= 16) {
          this.ac(240);
          zeros -= 16;
        }
        this.ac(zeros * 16 + length);
        zeros = 0;
      }
      this.write(value < 0 ? value + (1 << length) - 1 : value, length);
    }
    if (zeros) this.ac(0);
  }

  finish() {
    const pad = (8 - this.count) % 8;
    this.write((1 << pad) - 1, pad);
    this.bytes.push(255, 217);
    return Buffer.from(this.bytes).toString('base64');
  }
}

export function jpeg(frame: Frame) {
  const { width, height, data } = frame;
  if (width < 1 || height < 1) throw Error('empty picture');
  const scale = Math.min(1, 1200 / width, 1000 / height);
  const w = Math.max(1, Math.floor(width * scale));
  const h = Math.max(1, Math.floor(height * scale));
  const encoder = new Encoder(w, h);
  const channels = Array.from({ length: 3 }, () => new Float64Array(64));
  for (let top = 0; top < h; top += 8) {
    for (let left = 0; left < w; left += 8) {
      for (let i = 0; i < 64; i++) {
        const x = Math.min(w - 1, left + (i & 7));
        const y = Math.min(h - 1, top + (i >> 3));
        const x0 = Math.floor(x * width / w);
        const x1 = Math.floor((x + 1) * width / w);
        const y0 = Math.floor(y * height / h);
        const y1 = Math.floor((y + 1) * height / h);
        let r = 0;
        let g = 0;
        let b = 0;
        for (let row = y0; row < y1; row++) {
          for (let col = x0; col < x1; col++) {
            const offset = (row * width + col) * 4;
            b += data[offset];
            g += data[offset + 1];
            r += data[offset + 2];
          }
        }
        const n = (x1 - x0) * (y1 - y0);
        channels[0][i] = (0.299 * r + 0.587 * g + 0.114 * b) / n - 128;
        channels[1][i] = (-0.168736 * r - 0.331264 * g + 0.5 * b) / n;
        channels[2][i] = (0.5 * r - 0.418688 * g - 0.081312 * b) / n;
      }
      channels.forEach((data, c) => encoder.block(data, c));
    }
  }
  return { type: 'image/jpeg', data: encoder.finish(), scale, w, h };
}
