/**
 * Add Duration and seek indexes (Cues and SeekHead) to WebM from MediaRecorder.
 * Join Blob slices without copying cluster bodies to limit memory use. Stream reads through small windows.
 * Return null for unreadable structures or existing indexes so the caller keeps the original.
 */

const ID = {
  segment: 0x18538067, seekHead: 0x114d9b74, seek: 0x4dbb, seekId: 0x53ab, seekPos: 0x53ac, info: 0x1549a966,
  timecodeScale: 0x2ad7b1, duration: 0x4489, tracks: 0x1654ae6b, trackEntry: 0xae, trackNumber: 0xd7, trackType: 0x83,
  cluster: 0x1f43b675, timecode: 0xe7, simpleBlock: 0xa3, blockGroup: 0xa0, block: 0xa1, referenceBlock: 0xfb, cues: 0x1c53bb6b,
  cuePoint: 0xbb, cueTime: 0xb3, cueTrackPositions: 0xb7, cueTrack: 0xf7, cueClusterPos: 0xf1, cueRelPos: 0xf0, voidEl: 0xec,
  tags: 0x1254c367, chapters: 0x1043a770, attachments: 0x1941a469,
};
const LEVEL1 = new Set([ID.cluster, ID.cues, ID.tags, ID.tracks, ID.info, ID.seekHead, ID.chapters, ID.attachments]);
const WINDOW = 256 * 1024;
/** Minimum cue interval in milliseconds to bound cue growth even with dense keyframes. */
const CUE_MIN_GAP_MS = 1000;

interface Header { id: number; start: number; hdr: number; size: number | null }
interface Win { get(offset: number, len: number): Promise<Uint8Array> }

function makeWin(blob: Blob): Win {
  let buf = new Uint8Array(0);
  let start = 0;
  return {
    async get(offset, len) {
      if (offset < start || offset + len > start + buf.length) {
        start = offset;
        buf = new Uint8Array(await blob.slice(offset, offset + Math.max(len, WINDOW)).arrayBuffer());
      }
      return buf.subarray(offset - start, Math.min(offset - start + len, buf.length));
    },
  };
}

async function header(win: Win, at: number): Promise<Header> {
  const b = await win.get(at, 12);
  if (b.length < 2) throw new Error('eof');
  const idLen = Math.clz32(b[0]) - 24 + 1;
  if (idLen < 1 || idLen > 4) throw new Error('bad id');
  let id = 0;
  for (let i = 0; i < idLen; i++) id = id * 256 + b[i];
  const first = b[idLen];
  if (first === undefined) throw new Error('eof');
  const sizeLen = Math.clz32(first) - 24 + 1;
  if (sizeLen < 1 || sizeLen > 8 || idLen + sizeLen > b.length) throw new Error('bad size');
  let size = first & (0xff >> sizeLen);
  let allOnes = size === (0xff >> sizeLen);
  for (let i = 1; i < sizeLen; i++) { const v = b[idLen + i]; size = size * 256 + v; if (v !== 0xff) allOnes = false; }
  return { id, start: at, hdr: idLen + sizeLen, size: allOnes ? null : size };
}

const uintOf = (b: Uint8Array): number => { let v = 0; for (const x of b) v = v * 256 + x; return v; };

// Writing
const concat = (parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const idBytes = (id: number): Uint8Array => {
  const out: number[] = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v % 256);
  return Uint8Array.from(out);
};
const sizeBytes = (n: number, width?: number): Uint8Array => {
  let w = width ?? 1;
  while (!width && n >= 2 ** (7 * w) - 1) w++;
  const out = new Uint8Array(w);
  let v = n;
  for (let i = w - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
  out[0] |= 0x80 >> (w - 1);
  return out;
};
const el = (id: number, payload: Uint8Array): Uint8Array => concat([idBytes(id), sizeBytes(payload.length), payload]);
const uintFixed = (v: number, width: number): Uint8Array => {
  const out = new Uint8Array(width);
  let x = v;
  for (let i = width - 1; i >= 0; i--) { out[i] = x % 256; x = Math.floor(x / 256); }
  return out;
};
const float64 = (v: number): Uint8Array => { const out = new Uint8Array(8); new DataView(out.buffer).setFloat64(0, v); return out; };

interface Cue { time: number; track: number; cluster: number; rel: number }

/** Use fixed-width numbers throughout Cues so positions do not affect element size. */
const CUE_BYTES = 29;
const buildCues = (cues: Cue[], shift: number): Uint8Array => {
  const size = sizeBytes(cues.length * CUE_BYTES);
  const bytes = new Uint8Array(4 + size.length + cues.length * CUE_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, ID.cues);
  bytes.set(size, 4);
  let at = 4 + size.length;
  for (const cue of cues) {
    // Single-byte EBML size equals 0x80 | payload length. TrackPositions accounts for 19 payload bytes within the 27-byte CuePoint payload.
    view.setUint32(at, (ID.cuePoint << 24) | 0x9b0000 | (ID.cueTime << 8) | 0x84);
    view.setUint32(at + 4, cue.time);
    view.setUint32(at + 8, (ID.cueTrackPositions << 24) | 0x930000 | (ID.cueTrack << 8) | 0x81);
    bytes[at + 12] = cue.track;
    view.setUint16(at + 13, (ID.cueClusterPos << 8) | 0x88);
    const position = cue.cluster + shift;
    view.setUint32(at + 15, Math.floor(position / 2 ** 32));
    view.setUint32(at + 19, position);
    view.setUint16(at + 23, (ID.cueRelPos << 8) | 0x84);
    view.setUint32(at + 25, cue.rel);
    at += CUE_BYTES;
  }
  return bytes;
};

const seekEntry = (id: number, pos: number): Uint8Array => el(ID.seek, concat([el(ID.seekId, idBytes(id)), el(ID.seekPos, uintFixed(pos, 8))]));

interface Scan { cues: Cue[]; firstCluster: number; maxTime: number }

/** Scan all clusters for keyframe cues and the last block timestamp. */
async function scanClusters(win: Win, from: number, end: number, segData: number, videoTrack: number | null, scale: number): Promise<Scan> {
  const cues: Cue[] = [];
  let maxTime = 0;
  let lastCue = -Infinity;
  let at = from;
  const gap = Math.max(1, Math.round(CUE_MIN_GAP_MS * 1e6 / scale));
  while (at < end) {
    const h = await header(win, at);
    if (h.id === ID.cues || h.id === ID.seekHead) throw new Error('already indexed');
    if (h.id !== ID.cluster) {
      if (h.size === null || at + h.hdr + h.size > end) throw new Error('bad element');
      at += h.hdr + h.size;
      continue;
    }
    const dataStart = at + h.hdr;
    if (h.size !== null && dataStart + h.size > end) throw new Error('truncated cluster');
    const clusterEnd = h.size === null ? end : Math.min(end, dataStart + h.size);
    let tc = 0;
    let p = dataStart;
    while (p < clusterEnd) {
      const c = await header(win, p);
      if (h.size === null && LEVEL1.has(c.id)) break;
      if (c.size === null) throw new Error('unknown child size');
      const payload = p + c.hdr;
      if (payload + c.size > clusterEnd) throw new Error('truncated child');
      if (c.id === ID.timecode) tc = uintOf(await win.get(payload, c.size));
      else if (c.id === ID.simpleBlock || c.id === ID.blockGroup) {
        let blockAt = payload;
        let referenced = false;
        if (c.id === ID.blockGroup) {
          let q = payload;
          blockAt = -1;
          while (q < payload + c.size) {
            const g = await header(win, q);
            if (g.size === null || q + g.hdr + g.size > payload + c.size) throw new Error('bad group child');
            if (g.id === ID.block) blockAt = q + g.hdr;
            else if (g.id === ID.referenceBlock) referenced = true;
            q += g.hdr + g.size;
          }
        }
        if (blockAt >= 0) {
          const b = await win.get(blockAt, 4);
          const tl = Math.clz32(b[0]) - 24 + 1;
          if (tl < 1 || tl > 2 || b.length < tl + 3) throw new Error('bad block');
          const track = b[0] & (0xff >> tl);
          const rel = (((b[tl] << 8) | b[tl + 1]) << 16) >> 16;
          const time = Math.max(0, tc + rel);
          if (time > maxTime) maxTime = time;
          const key = c.id === ID.simpleBlock ? (b[tl + 2] & 0x80) !== 0 : !referenced;
          if (key && (videoTrack === null || track === videoTrack) && time - lastCue >= gap) {
            cues.push({ time, track, cluster: at - segData, rel: p - dataStart });
            lastCue = time;
          }
        }
      }
      p += c.hdr + c.size;
    }
    at = h.size === null ? p : clusterEnd;
  }
  return { cues, firstCluster: from, maxTime };
}

/** New WebM Blob with duration and index, or null to keep the original when insertion is impossible. */
export async function indexWebm(blob: Blob): Promise<Blob | null> {
  try {
    const win = makeWin(blob);
    const ebml = await header(win, 0);
    if (ebml.size === null) return null;
    const seg = await header(win, ebml.hdr + ebml.size);
    if (seg.id !== ID.segment) return null;
    const segData = seg.start + seg.hdr;
    if (seg.size !== null && segData + seg.size > blob.size) return null;
    const segEnd = seg.size === null ? blob.size : segData + seg.size;

    // Discard index elements before clusters and rewrite Info.
    const kept: Uint8Array[] = [];
    let infoIdx = -1;
    let tracksIdx = -1;
    let scale = 1_000_000;
    let videoTrack: number | null = null;
    let at = segData;
    for (;;) {
      if (at >= segEnd) return null;
      const h = await header(win, at);
      if (h.id === ID.cluster) break;
      if (h.size === null || h.size > 1024 * 1024) return null;
      if (h.id === ID.cues || h.id === ID.seekHead) return null;
      const whole = await win.get(at, h.hdr + h.size);
      if (whole.length < h.hdr + h.size) return null;
      if (h.id === ID.info) {
        infoIdx = kept.length;
        const parts: Uint8Array[] = [];
        for (let p = h.hdr; p < whole.length;) {
          const sub = sliceHeader(whole, p);
          if (sub.id === ID.timecodeScale) scale = uintOf(whole.subarray(p + sub.hdr, p + sub.hdr + sub.size)) || scale;
          if (sub.id !== ID.duration) parts.push(whole.slice(p, p + sub.hdr + sub.size));
          p += sub.hdr + sub.size;
        }
        kept.push(concat(parts)); // Payload only. Append Duration later.
      } else if (h.id === ID.voidEl) {
        // Discard this element.
      } else {
        if (h.id === ID.tracks) { tracksIdx = kept.length; videoTrack = findVideoTrack(whole, h.hdr); }
        kept.push(whole.slice());
      }
      at += h.hdr + h.size;
    }
    if (infoIdx < 0 || tracksIdx < 0) return null;

    const scan = await scanClusters(win, at, segEnd, segData, videoTrack, scale);
    if (scan.cues.length === 0) return null;
    const durationEl = el(ID.duration, float64(scan.maxTime));
    kept[infoIdx] = el(ID.info, concat([kept[infoIdx], durationEl]));

    const seekHeadSize = el(ID.seekHead, concat([seekEntry(ID.info, 0), seekEntry(ID.tracks, 0), seekEntry(ID.cues, 0)])).length;
    const cuePayload = scan.cues.length * CUE_BYTES;
    const cuesSize = 4 + sizeBytes(cuePayload).length + cuePayload;
    let pos = seekHeadSize;
    const offsets: number[] = [];
    for (const part of kept) { offsets.push(pos); pos += part.length; }
    const cuesPos = pos;
    const newFirstCluster = pos + cuesSize;
    const shift = newFirstCluster - (scan.firstCluster - segData);
    const seekHead = el(ID.seekHead, concat([
      seekEntry(ID.info, offsets[infoIdx]),
      ...(tracksIdx >= 0 ? [seekEntry(ID.tracks, offsets[tracksIdx])] : []),
      seekEntry(ID.cues, cuesPos),
    ]));
    const head = concat([seekHead, ...kept, buildCues(scan.cues, shift)]);
    // Clusters have unknown sizes, so preserve the Segment's unknown size (all ones).
    const segHeader = concat([idBytes(ID.segment), Uint8Array.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])]);
    return new Blob([blob.slice(0, segData - seg.hdr), segHeader, head, blob.slice(scan.firstCluster, segEnd)], { type: blob.type });
  } catch {
    return null;
  }
}

function sliceHeader(b: Uint8Array, at: number): { id: number; hdr: number; size: number } {
  const idLen = Math.clz32(b[at]) - 24 + 1;
  let id = 0;
  for (let i = 0; i < idLen; i++) id = id * 256 + b[at + i];
  const first = b[at + idLen];
  const sizeLen = Math.clz32(first) - 24 + 1;
  let size = first & (0xff >> sizeLen);
  for (let i = 1; i < sizeLen; i++) size = size * 256 + b[at + idLen + i];
  if (idLen < 1 || idLen > 4 || sizeLen < 1 || sizeLen > 8 || at + idLen + sizeLen > b.length) throw new Error('bad element');
  if (at + idLen + sizeLen + size > b.length) throw new Error('truncated element');
  return { id, hdr: idLen + sizeLen, size };
}

function findVideoTrack(whole: Uint8Array, hdr: number): number | null {
  for (let p = hdr; p < whole.length;) {
    const e = sliceHeader(whole, p);
    if (e.id === ID.trackEntry) {
      let number = 0;
      let type = 0;
      for (let q = p + e.hdr; q < p + e.hdr + e.size;) {
        const f = sliceHeader(whole, q);
        if (f.id === ID.trackNumber) number = uintOf(whole.subarray(q + f.hdr, q + f.hdr + f.size));
        else if (f.id === ID.trackType) type = uintOf(whole.subarray(q + f.hdr, q + f.hdr + f.size));
        q += f.hdr + f.size;
      }
      if (type === 1) return number;
    }
    p += e.hdr + e.size;
  }
  return null;
}
