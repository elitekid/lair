// Keep the IPC Uint16Array representation across N-API. The generated N-API
// adapter for [u16] would convert both inputs and the result via Vec<f64>.
use napi::bindgen_prelude::Uint16Array;
use napi_derive::napi;

mod kernel {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}

#[napi]
pub fn align(a: Uint16Array, b: Uint16Array) -> Uint16Array {
    kernel::align(&a, &b).into()
}

use napi::{Env, Result, Task, bindgen_prelude::AsyncTask};
use rustc_hash::FxHashMap;

include!(concat!(env!("OUT_DIR"), "/line_limit.rs"));

fn lines(s: &str) -> Vec<&str> {
    let mut ends = Vec::new();
    kernel::line_ends(s, &mut ends);
    let mut i = 0;
    ends.into_iter()
        .map(|j| {
            let l = &s[i..j as usize];
            i = j as usize;
            let l = l.strip_suffix('\n').unwrap_or(l);
            l.strip_suffix('\r').unwrap_or(l)
        })
        .collect()
}

// Renumber each pair independently. Across ten versions the union can
// exceed u16 even though every individual comparison fits the kernel.
fn compare<'a>(a: &[&'a str], b: &[&'a str]) -> Result<Vec<u16>> {
    if a.len() + b.len() > LINE_LIMIT {
        return Err(napi::Error::from_reason("line limit"));
    }
    let mut ids = FxHashMap::with_capacity_and_hasher(a.len() + b.len(), Default::default());
    let mut left = Vec::with_capacity(a.len());
    let mut right = Vec::with_capacity(b.len());
    encode(a, &mut ids, &mut left);
    encode(b, &mut ids, &mut right);
    let mut edits = vec![0; 4 * (b.len() + 1)];
    let size = kernel::changes(&left, &right, &mut edits);
    edits.truncate(size as usize);
    Ok(edits)
}

fn encode<'a>(items: &[&'a str], ids: &mut FxHashMap<&'a str, u16>, out: &mut Vec<u16>) {
    out.clear();
    out.extend(items.iter().map(|item| {
        let next = ids.len() as u16 + 1;
        *ids.entry(*item).or_insert(next)
    }));
}

#[derive(Default)]
struct Words<'a> {
    left: Vec<&'a str>,
    right: Vec<&'a str>,
    ids: FxHashMap<&'a str, u16>,
    x: Vec<u16>,
    y: Vec<u16>,
    edits: Vec<u16>,
    packed: Vec<u16>,
}

impl<'a> Words<'a> {
    fn pair(&mut self, a: &'a str, b: &'a str) {
        let over = |s: &str| s.len() > WORD_LIMIT && s.encode_utf16().count() > WORD_LIMIT;
        if over(a) || over(b) {
            self.packed.push(0);
            return;
        }
        kernel::token_ends(a, &mut self.left);
        kernel::token_ends(b, &mut self.right);
        self.ids.clear();
        encode(&self.left, &mut self.ids, &mut self.x);
        encode(&self.right, &mut self.ids, &mut self.y);
        // The renderer's private-use encoding switches to surrogate pairs here.
        if self.ids.len() > SINGLE_UNIT_IDS {
            self.packed.push(u16::MAX);
            return;
        }
        self.edits.resize(4 * (self.y.len() + 1), 0);
        let size = kernel::word_changes(&self.x, &self.y, &mut self.edits);
        if size < 0 {
            self.packed.push(u16::MAX);
            return;
        }
        let count = |tokens: &[&str]| tokens.iter().filter(|s| kernel::is_word(s)).count();
        let mut changed = 0;
        let start = self.packed.len();
        self.packed
            .extend([1, self.x.len() as u16, self.y.len() as u16]);
        for r in self.edits[..size as usize].chunks_exact(4) {
            if r[0] == r[1] && r[2] == r[3] {
                continue;
            }
            changed += count(&self.left[r[0] as usize..r[1] as usize])
                + count(&self.right[r[2] as usize..r[3] as usize]);
            self.packed[start] += 1;
            self.packed.extend_from_slice(r);
        }
        let total = count(&self.left) + count(&self.right);
        if total != 0 && changed as f64 / total as f64 > WORD_RATIO {
            self.packed.truncate(start + 1);
            self.packed[start] = 0;
            return;
        }
        self.packed.extend(
            self.left
                .iter()
                .chain(&self.right)
                .map(|t| t.encode_utf16().count() as u16),
        );
    }
}

#[napi(object)]
pub struct CodeChanges {
    pub ranges: Uint16Array,
    pub labels: Uint16Array,
    pub words: Uint16Array,
}

pub struct CodeTask {
    texts: Vec<String>,
    labels: bool,
}

#[napi]
impl Task for CodeTask {
    type Output = (Vec<u16>, Vec<u16>, Vec<u16>);
    type JsValue = CodeChanges;

    fn compute(&mut self) -> Result<Self::Output> {
        let versions: Vec<_> = self.texts.iter().map(|t| lines(t)).collect();
        let first = &versions[0];
        let last = versions.last().unwrap();
        let changes = compare(first, last)?;
        let mut labels = Vec::new();
        if self.labels {
            labels.resize(first.len(), 0);
            for (v, pair) in versions.windows(2).enumerate() {
                let adjacent;
                let edits = if versions.len() == 2 {
                    &changes
                } else {
                    adjacent = compare(&pair[0], &pair[1])?;
                    &adjacent
                };
                labels = kernel::origins(&labels, edits, pair[1].len() as i64, v as i64 + 1);
            }
        }
        let mut words = Words::default();
        for r in changes.chunks_exact(4) {
            let before = &first[r[0] as usize..r[1] as usize];
            let now = &last[r[2] as usize..r[3] as usize];
            for (a, b) in before.iter().zip(now) {
                words.pair(a, b);
            }
        }
        Ok((changes, labels, words.packed))
    }

    fn resolve(&mut self, _: Env, (ranges, labels, words): Self::Output) -> Result<CodeChanges> {
        Ok(CodeChanges {
            ranges: ranges.into(),
            labels: labels.into(),
            words: words.into(),
        })
    }
}

// Large rewrites can make Myers expensive. Keep it off Electron's main thread.
#[napi]
pub fn compare_code(texts: Vec<String>, labels: bool) -> Result<AsyncTask<CodeTask>> {
    if texts.len() < 2 || texts.iter().any(|text| text.len() > 2_400_000) {
        return Err(napi::Error::from_reason("invalid code versions"));
    }
    Ok(AsyncTask::new(CodeTask { texts, labels }))
}
