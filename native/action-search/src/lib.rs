use napi_derive::napi;
use std::collections::HashMap;

mod p {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}

#[napi(object, object_to_js = false)]
pub struct Entry {
    pub name: String,
    pub channel: String,
    pub desc: bool,
    pub text: String,
    pub keys: String,
    pub item: String,
    pub extra: String,
}
#[derive(Clone, Copy, Default)]
struct Term {
    whole: u32,
    parts: u32,
    hits: u32,
}
struct Doc {
    e: Entry,
    lower: String,
}
#[napi]
pub struct Search {
    docs: Vec<Doc>,
    empty: Vec<usize>,
    all: Vec<usize>,
    grams: HashMap<(char, char), Vec<usize>>,
    limit: u32,
    budget: u32,
    other_window: u32,
    other_limit: u32,
    terms: Vec<Term>,
    scores: Vec<u32>,
    rank: Vec<usize>,
    out: String,
}
fn pairs(w: &str) -> impl Iterator<Item = (char, char)> + '_ {
    w.chars().zip(w.chars().skip(1))
}
impl Search {
    fn weigh(&mut self, w: &str, part: bool) {
        let mut ids = &self.all;
        for key in pairs(w) {
            let Some(list) = self.grams.get(&key) else {
                return;
            };
            if list.len() < ids.len() {
                ids = list
            }
        }
        for &i in ids {
            let d = &self.docs[i];
            let score = p::weigh(&d.lower, &d.e.text, &d.e.keys, w);
            if score > 0 {
                let term = &mut self.terms[i];
                if part {
                    term.parts += score;
                    term.hits += 1
                } else {
                    term.whole = score
                }
            }
        }
    }
    fn rank(&mut self, q: &str) {
        let tokens: Vec<_> = q
            .split(|c: char| {
                (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}' || ",.;:/·'\"()".contains(c)
            })
            .filter(|x| !x.is_empty())
            .collect();
        self.rank.clear();
        if tokens.is_empty() {
            self.rank.extend_from_slice(&self.empty);
            return;
        }
        let mut seen = tokens.clone();
        self.scores.fill(0);
        for t in tokens {
            self.terms.fill(Term::default());
            self.weigh(t, false);
            if t.contains('-') {
                let words: Vec<_> = t
                    .split('-')
                    .filter(|s| !s.is_empty() && !seen.contains(s))
                    .collect();
                for w in words {
                    self.weigh(w, true);
                    seen.push(w)
                }
            }
            for (s, t) in self.scores.iter_mut().zip(&self.terms) {
                *s += p::score_term(t.whole, t.parts, t.hits);
            }
        }
        for (i, s) in self.scores.iter_mut().enumerate() {
            if *s > 0 {
                *s += self.docs[i].e.desc as u32;
                self.rank.push(i)
            }
        }
        self.rank
            .sort_unstable_by_key(|&i| (std::cmp::Reverse(self.scores[i]), i));
    }
}
#[napi]
impl Search {
    #[napi(constructor)]
    pub fn new(
        entries: Vec<Entry>,
        limit: u32,
        budget: u32,
        other_window: u32,
        other_limit: u32,
    ) -> Self {
        let n = entries.len();
        let mut sorted: Vec<_> = entries.into_iter().enumerate().collect();
        sorted.sort_unstable_by(|a, b| a.1.name.cmp(&b.1.name));
        let mut empty = vec![0; n];
        let mut docs = Vec::with_capacity(n);
        let mut grams: HashMap<_, Vec<usize>> = HashMap::new();
        for (i, (p, e)) in sorted.into_iter().enumerate() {
            empty[p] = i;
            let lower = e.name.to_lowercase();
            for field in [&lower, &e.keys, &e.text] {
                for pair in pairs(field) {
                    let list = grams.entry(pair).or_default();
                    if list.last() != Some(&i) {
                        list.push(i)
                    }
                }
            }
            docs.push(Doc { lower, e })
        }
        Self {
            limit,
            budget,
            other_window,
            other_limit,
            terms: vec![Term::default(); n],
            docs,
            empty,
            all: (0..n).collect(),
            grams,
            scores: vec![0; n],
            rank: Vec::with_capacity(n),
            out: String::with_capacity(8192),
        }
    }
    #[napi]
    pub fn find(&mut self, q: String, ch: String, offset: u32) -> Option<&str> {
        self.rank(&q);
        let off = offset as usize;
        let mut other = String::new();
        if !ch.is_empty() && off == 0 {
            for e in self
                .rank
                .iter()
                .take(self.other_window as usize)
                .map(|&i| &self.docs[i].e)
                .filter(|e| e.channel != ch)
                .take(self.other_limit as usize)
            {
                other.push_str(if other.is_empty() {
                    ",\"otherChannels\":["
                } else {
                    ","
                });
                other.push_str(&e.extra);
            }
            if !other.is_empty() {
                other.push(']')
            }
        }
        // TS charges for the braces of {otherChannels: ...} instead of the leading comma.
        let mut size = 2 + other.len() + usize::from(!other.is_empty());
        let mut matched = 0usize;
        let mut count = 0usize;
        let out = &mut self.out;
        out.clear();
        out.push_str("{\"actions\":[");
        for &i in &self.rank {
            let e = &self.docs[i].e;
            if !ch.is_empty() && ch != e.channel {
                continue;
            }
            matched += 1;
            if matched <= off || count == self.limit as usize || size > self.budget as usize {
                continue;
            }
            size += e.item.len() + 1;
            if size > self.budget as usize {
                continue;
            }
            p::emit_item(out, &e.item, count > 0);
            count += 1;
        }
        // The first schema may need a shallower shape. TS owns that formatting.
        if count == 0 && matched > off {
            return None;
        }
        p::finish(
            out,
            matched as i64,
            (off + count) as i64,
            &other,
            self.docs.len() as i64,
        );
        Some(out)
    }
}
