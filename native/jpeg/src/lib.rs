#[allow(warnings)]
mod generated {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

// Read 4:2:0 rows decoded by jpeg-js only during the synchronous call. TS determines dimensions and orientation.
#[napi]
pub fn reduce(
    lum: Vec<&[u8]>,
    cb: Vec<&[u8]>,
    cr: Vec<&[u8]>,
    width: u32,
    height: u32,
    out_width: u32,
    out_height: u32,
    orient: u32,
) -> Option<Buffer> {
    let (w, h) = (width as usize, height as usize);
    let (a, b) = (out_width as usize, out_height as usize);
    if w == 0
        || w > 8192
        || w % 2 != 0
        || h == 0
        || h > 8192
        || !(1..=w.min(2048)).contains(&a)
        || !(1..=h.min(2048)).contains(&b)
        || w.div_ceil(a) * h.div_ceil(b) > 64
        || !matches!(orient, 1 | 6)
        || lum.len() < h
        || cb.len() < h.div_ceil(2)
        || cr.len() < h.div_ceil(2)
    {
        return None;
    }
    let mut rgb = vec![[0u8; 3]; a * b];
    let mut sums = [0i64; 2048];
    let mut bins = vec![0u16; w];
    for (t, slot) in bins.iter_mut().enumerate() {
        *slot = (((t + 1) * a - 1) / w) as u16;
    }
    let mut lut = [[0.; 4]; 256];
    for i in 0..256 {
        let v = i as f64 - 128.;
        lut[i] = [1.402 * v, 0.3441363 * v, 0.71413636 * v, 1.772 * v]
    }
    let edges: Vec<_> = (0..=a).map(|x| x * w / a).collect();
    for j in 0..b {
        let lo = j * h / b;
        let hi = (j + 1) * h / b;
        sums.fill(0);
        for y in lo..hi {
            let (l, u, v) = (lum[y], cb[y / 2], cr[y / 2]);
            if l.len() < w || u.len() < w / 2 || v.len() < w / 2 {
                return None;
            }
            generated::accumulate(
                l,
                u,
                v,
                lut.as_flattened(),
                &bins,
                &mut sums,
                (w / 2) as i64,
            );
        }
        for x in 0..a {
            let count = ((hi - lo) * (edges[x + 1] - edges[x])) as u32;
            let i = match orient {
                6 => x * b + b - 1 - j,
                1 => j * a + x,
                _ => unreachable!(),
            };
            rgb[i] = std::array::from_fn(|ch| {
                (((sums[x] >> (16 * ch)) as u16 as u32 + count / 2) / count) as u8
            })
        }
    }
    let (w, h) = if orient == 6 { (b, a) } else { (a, b) };
    Some(encode(&rgb, w, h).into())
}
struct Stream {
    buf: Vec<u8>,
    bits: u32,
    n: u32,
}
impl Stream {
    fn push(&mut self, (bits, n): (u32, u32)) {
        self.bits = (self.bits << n) | bits;
        self.n += n;
        while self.n >= 8 {
            self.n -= 8;
            let b = (self.bits >> self.n) as u8;
            self.buf.push(b);
            if b == 255 {
                self.buf.push(0)
            }
        }
    }
    fn emit(&mut self, table: &[(u32, u32); 256], run: usize, x: i32) {
        let n = 32 - x.unsigned_abs().leading_zeros();
        self.push(table[run * 16 + n as usize]);
        self.push((((x - (x < 0) as i32) as u32) & ((1 << n) - 1), n));
    }
}
fn encode(rgb: &[[u8; 3]], w: usize, h: usize) -> Vec<u8> {
    // SOI through SOS from jpeg-js 0.4.4 at quality 85. Replace only height and width below.
    let hdr = include_bytes!("../q85.bin");
    let mut out = Stream {
        buf: Vec::with_capacity(w * h / 2 + 1024),
        bits: 0,
        n: 0,
    };
    out.buf.extend_from_slice(hdr);
    out.buf[159..161].copy_from_slice(&(h as u16).to_be_bytes());
    out.buf[161..163].copy_from_slice(&(w as u16).to_be_bytes());
    let mut tables = [[(0, 0); 256]; 4];
    let mut off = 177;
    for tab in &mut tables {
        let lens = &hdr[off + 1..off + 17];
        off += 17;
        let mut code = 0;
        for (j, &n) in lens.iter().enumerate() {
            code *= 2;
            for _ in 0..n {
                tab[hdr[off] as usize] = (code, j as u32 + 1);
                code += 1;
                off += 1
            }
        }
    }
    const Z: [usize; 64] = [
        0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27,
        20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
        58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
    ];
    let scale = [
        1.,
        1.387039845,
        1.306562965,
        1.175875602,
        1.,
        0.785694958,
        0.5411961,
        0.275899379,
    ];
    let mut quant = [[0.; 64]; 2];
    for k in 0..2 {
        for (j, &i) in Z.iter().enumerate() {
            quant[k][i] = 1. / (hdr[25 + k * 65 + j] as f64 * scale[i / 8] * scale[i % 8] * 8.)
        }
    }
    let mut dc = [0; 3];
    for y in (0..h).step_by(8) {
        for x in (0..w).step_by(8) {
            let mut block = [[[0.; 8]; 8]; 3];
            for j in 0..8 {
                for i in 0..8 {
                    let [r, g, b] = rgb[(y + j).min(h - 1) * w + (x + i).min(w - 1)].map(i32::from);
                    block[0][j][i] =
                        (((19595 * r + 38470 * g + 7471 * b + 32768) >> 16) - 128) as f64;
                    block[1][j][i] = ((-11059 * r - 21709 * g + 32768 * b + 32767) >> 16) as f64;
                    block[2][j][i] = ((32768 * r - 27439 * g - 5329 * b + 32767) >> 16) as f64;
                }
            }
            for k in 0..3 {
                let t = k.min(1);
                let mut coef = [0; 64];
                let data = block[k].as_flattened_mut();
                generated::transform(data);
                for n in 0..64 {
                    coef[n] = (data[n] * quant[t][n]).round() as i32;
                }
                out.emit(&tables[t * 2], 0, coef[0] - dc[k]);
                dc[k] = coef[0];
                let ac = &tables[t * 2 + 1];
                let mut zeros = 0;
                for &i in &Z[1..] {
                    if coef[i] == 0 {
                        zeros += 1;
                        continue;
                    }
                    while zeros >= 16 {
                        out.push(ac[240]);
                        zeros -= 16
                    }
                    out.emit(ac, zeros, coef[i]);
                    zeros = 0;
                }
                if zeros > 0 {
                    out.push(ac[0])
                }
            }
        }
    }
    let n = 8 - out.n;
    out.push(((1 << n) - 1, n));
    out.buf.extend([255, 217]);
    out.buf
}
