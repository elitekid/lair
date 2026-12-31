use napi::{
    bindgen_prelude::{
        Buffer, BufferSlice, Either, Either3, External, FnArgs, Function, Object, Uint32Array,
        Unknown,
    },
    Env, Error, JsValue, Result,
};
use napi_derive::napi;
use std::{
    cell::Cell,
    sync::atomic::{AtomicU8, Ordering},
};

extern crate self as pruv_str;
include!(concat!(env!("OUT_DIR"), "/poll.rs"));
#[allow(warnings)]
mod kernel {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}
mod archive_policy;
mod extract_policy;

thread_local! {
    static SIGNAL: Cell<*const AtomicU8> = const {Cell::new(std::ptr::null())};
    static DEADLINE: Cell<u64> = const {Cell::new(0)};
}
fn cancelled() -> bool {
    let p = SIGNAL.get();
    // The JS argument roots the one-byte shared buffer for this synchronous call.
    if !p.is_null() && unsafe { (*p).load(Ordering::Relaxed) & 1 != 0 } {
        return true;
    }
    let end = DEADLINE.get();
    end != 0
        && std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .is_ok_and(|t| t.as_millis() > end as u128)
}
struct Poll(*const AtomicU8, u64);
impl Drop for Poll {
    fn drop(&mut self) {
        SIGNAL.set(self.0);
        DEADLINE.set(self.1);
    }
}
fn poll(env: &Env, flag: Unknown<'_>) -> Result<Poll> {
    let mut data = std::ptr::null_mut();
    let mut size = 0;
    // Avoid forming a Rust slice over memory the parent updates with Atomics.store.
    let status =
        unsafe { napi::sys::napi_get_buffer_info(env.raw(), flag.raw(), &mut data, &mut size) };
    if status != 0 || size != 1 || data.is_null() {
        return Err(Error::from_reason("invalid cancellation buffer"));
    }
    Ok(Poll(SIGNAL.replace(data.cast()), DEADLINE.replace(0)))
}

#[napi(object, object_from_js = false)]
pub struct Archive {
    pub bin: Buffer,
    pub table: Buffer,
    pub index: Buffer,
    pub count: u32,
    pub chars: u32,
    pub lines: Option<u32>,
    pub kept: Option<u32>,
    pub encoding: Option<String>,
    pub blocks: Option<u32>,
    pub images: Option<u32>,
    pub image_notes: Option<Vec<Count>>,
    pub pages: Option<u32>,
    pub block_table: Option<Buffer>,
    pub preview: Option<Buffer>,
    pub dropped: Option<Vec<u32>>,
}
fn pack(chunks: Vec<kernel::chunker::Draft>) -> Result<Archive> {
    if cancelled() || !kernel::document_count(chunks.len() as i64) {
        return Err(Error::from_reason(
            "document interrupted or too many chunks",
        ));
    }
    let n = chunks.len();
    let data = kernel::pack(chunks);
    if cancelled() || data.count as usize != n || data.index.is_empty() {
        return Err(Error::from_reason("incomplete document archive"));
    }
    Ok(Archive {
        bin: data.bin.into(),
        table: data.table.into(),
        index: data.index.into(),
        count: n as u32,
        chars: data.chars as u32,
        lines: None,
        kept: None,
        encoding: None,
        blocks: None,
        images: None,
        image_notes: None,
        pages: None,
        block_table: None,
        preview: None,
        dropped: None,
    })
}

#[napi]
pub fn looks_binary(b: BufferSlice<'_>) -> bool {
    kernel::looks_binary(&b)
}

#[napi(object, object_from_js = false)]
pub struct OcrText {
    pub packed: Option<Archive>,
    pub empty: bool,
    pub text: String,
    pub confidence: f64,
    pub blurry: bool,
}

#[napi]
pub fn csv_sample(bytes: BufferSlice<'_>) -> Buffer {
    kernel::csv_sample(&bytes).into()
}

#[napi]
pub fn csv_korean(bytes: BufferSlice<'_>) -> Buffer {
    let ks = include_bytes!(concat!(env!("OUT_DIR"), "/documents/ks.bin"));
    kernel::csv_korean(&bytes, ks).into()
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn csv_charset(ko: String, sjis: String, eucjp: String, gbk: String, big5: String, latin: String,
    jis_common: String, gb_common: String, big5_common: String, tiny: bool) -> u32 {
    kernel::csv_charset(&ko, &sjis, &eucjp, &gbk, &big5, &latin, &jis_common, &gb_common, &big5_common, tiny) as u32
}

#[napi]
pub fn read_ocr(
    env: Env,
    text: String,
    score: f64,
    below: f64,
    flag: Unknown<'_>,
    limit: Option<u32>,
    budget: Option<u32>,
) -> Result<OcrText> {
    let _guard = poll(&env, flag)?;
    finish_ocr(&text, score, below, limit, budget)
}

fn finish_ocr(text: &str, score: f64, below: f64, limit: Option<u32>, budget: Option<u32>) -> Result<OcrText> {
    if let (Some(limit), Some(budget)) = (limit, budget) {
        if !kernel::document_limit(limit.into()) {
            return Err(Error::from_reason("invalid document limits"));
        }
        return with_cancel(cancelled, || {
            let image = kernel::read_image(text, score, below, limit.into(), budget.into());
            Ok(OcrText {
                packed: Some(pack_body(image.body)?),
                empty: image.empty,
                text: String::new(),
                confidence: image.confidence,
                blurry: image.blurry,
            })
        });
    }
    let ocr = with_cancel(cancelled, || kernel::read_ocr(text, score, below));
    if cancelled() {
        return Err(Error::from_reason("interrupted"));
    }
    Ok(OcrText {
        packed: None,
        empty: ocr.text.is_empty(),
        text: ocr.text,
        confidence: ocr.confidence,
        blurry: ocr.blurry,
    })
}

#[napi]
pub fn read_text(
    env: Env,
    b: BufferSlice<'_>,
    limit: u32,
    budget: u32,
    flag: Unknown<'_>,
) -> Result<Archive> {
    if !kernel::text_limits(limit.into(), b.len() as i64) {
        return Err(Error::from_reason("invalid document limits"));
    }
    let _guard = poll(&env, flag)?;
    with_cancel(cancelled, || {
        use kernel::decode::Encoding::*;
        let text = kernel::read_text(
            &b,
            include_bytes!(concat!(env!("OUT_DIR"), "/documents/ks.bin")),
            limit.into(),
            budget.into(),
        );
        let mut a = pack(text.chunks)?;
        a.lines = Some(text.lines as u32);
        a.kept = Some(text.kept as u32);
        a.encoding = Some(
            match text.encoding {
                Utf8 => "utf-8",
                Utf16Le => "utf-16le",
                Utf16Be => "utf-16be",
                Cp949 => "cp949",
            }
            .into(),
        );
        Ok(a)
    })
}

#[napi]
pub fn read_word(
    env: Env,
    bytes: BufferSlice<'_>,
    zip: u32,
    limit: u32,
    budget: u32,
    flag: Unknown<'_>,
) -> Result<Option<Either<Archive, String>>> {
    if !kernel::document_limit(limit.into()) {
        return Err(Error::from_reason("invalid document limits"));
    }
    let _guard = poll(&env, flag)?;
    with_cancel(cancelled, || {
        let mut detail = String::new();
        let Some(kernel::OfficeOpen { plan, data }) = kernel::word_open(&bytes, zip.into()) else {
            return Ok(None);
        };
        let Some(word) = word_document(
            &bytes,
            &plan,
            &data,
            limit.into(),
            budget.into(),
            &mut detail,
        ) else {
            return Ok((!detail.is_empty()).then_some(Either::B(detail)));
        };
        let mut archive = pack_body(word.body)?;
        archive.blocks = Some(word.blocks as u32);
        archive.images = Some(word.images as u32);
        archive.block_table = Some(word.table.into_bytes().into());
        archive.preview = Some(word.html.into_bytes().into());
        Ok(Some(Either::A(archive)))
    })
}

// Pass only values so the parser loop can be optimized independently without being inlined into the cancellation closure.
#[inline(never)]
fn word_document(
    zip: &[u8],
    plan: &[i64],
    data: &[u8],
    limit: i64,
    budget: i64,
    detail: &mut String,
) -> Option<kernel::RichBody> {
    kernel::word_document(zip, plan, data, limit, budget, detail)
}

#[napi(object, object_from_js = false)]
pub struct Size {
    pub name: String,
    pub rows: u32,
    pub cols: u32,
}

#[napi(object, object_from_js = false)]
pub struct Sheets {
    pub view: Option<Vec<i32>>,
    pub archive: Option<Archive>,
    pub name: String,
    pub window: Vec<WindowCell>,
    pub grid: Option<External<PreviewGrid>>,
    pub sizes: Vec<Size>,
    pub stopped: u32,
    pub row: u32,
    pub by_cells: bool,
}

#[napi(object, object_from_js = false)]
pub struct WindowCell {
    pub r: u32,
    pub c: u32,
    pub text: String,
    pub cut: bool,
}

impl From<kernel::sheets::Cell> for WindowCell {
    fn from(v: kernel::sheets::Cell) -> Self {
        Self {
            r: v.r as u32,
            c: v.c as u32,
            text: v.text,
            cut: v.cut,
        }
    }
}

type Utc<'a> = Function<'a, Either<f64, String>, Vec<i64>>;
type Decimal<'a> = Function<'a, FnArgs<(f64, i64)>, String>;

fn scalar_text(
    data: &[u8],
    scalar: &kernel::XScalar,
    decimal: &Decimal<'_>,
    utc: &Utc<'_>,
) -> Result<String> {
    let action = kernel::scalar_action(*scalar, data);
    let parts = match action.kind {
        0 => return Err(Error::from_reason(action.text)),
        1 => return Ok(action.text),
        2 => utc.call(Either::B(action.text))?,
        3 => utc.call(Either::A(action.number))?,
        4 => return decimal.call((action.number, action.digits).into()),
        _ => unreachable!(),
    };
    let result = kernel::scalar_date(*scalar, &parts);
    match result.kind {
        0 => Err(Error::from_reason(result.text)),
        1 => Ok(result.text),
        _ => unreachable!(),
    }
}

#[napi(object, object_from_js = false)]
pub struct CodecView {
    pub view: Vec<i32>,
    pub window: Vec<WindowCell>,
}

#[napi(object, object_to_js = false)]
pub struct WindowArea {
    pub row: u32,
    pub col: u32,
    pub rows: u32,
    pub cols: u32,
    pub cut: u32,
}

pub struct PreviewGrid {
    grids: Vec<kernel::sheets::Grid>,
    sheets: Vec<kernel::sheets::Sheet>,
}

impl PreviewGrid {
    fn view(&self, wanted: &str, area: &WindowArea) -> Vec<i32> {
        let v = kernel::viewport(
            &self.sheets,
            wanted,
            area.row.into(),
            area.col.into(),
            area.rows.into(),
            area.cols.into(),
        );
        vec![v.sheet as i32, v.rows as i32, v.cols as i32]
    }
}

#[napi]
pub fn sheet_window(
    env: Env,
    grid: &External<PreviewGrid>,
    wanted: String,
    area: WindowArea,
    flag: Unknown<'_>,
) -> Result<CodecView> {
    let _guard = poll(&env, flag)?;
    let view = grid.view(&wanted, &area);
    let request = kernel::sheets::Area {
        row: area.row.into(),
        col: area.col.into(),
        rows: area.rows.into(),
        cols: area.cols.into(),
        cut: area.cut.into(),
    };
    let cells = grid.grids.get(view[0] as usize).map_or_else(Vec::new, |g| {
        with_cancel(cancelled, || kernel::sheet_window(g, request))
    });
    Ok(CodecView {
        view,
        window: cells.into_iter().map(WindowCell::from).collect(),
    })
}

fn workbook(table: kernel::TableResult, area: Option<WindowArea>) -> Result<Sheets> {
    let book = table.book;
    let sizes = table
        .sheets
        .iter()
        .map(|s| Size {
            name: s.name.clone(),
            rows: s.rows as u32,
            cols: s.cols as u32,
        })
        .collect();
    let (grid, view) = if let Some(request) = area {
        let bytes: usize = table
            .grids
            .iter()
            .map(|g| {
                g.refs.capacity() * std::mem::size_of::<kernel::sheets::Offset>()
                    + g.body.capacity()
            })
            .sum();
        let grid = PreviewGrid {
            grids: table.grids,
            sheets: table.sheets,
        };
        let view = grid.view(&book.name, &request);
        (Some(External::new_with_size_hint(grid, bytes)), Some(view))
    } else {
        (None, None)
    };
    Ok(Sheets {
        archive: if grid.is_some() {
            None
        } else {
            Some(pack(book.chunks)?)
        },
        name: book.name,
        window: book.window.into_iter().map(WindowCell::from).collect(),
        grid,
        view,
        sizes,
        stopped: book.stopped as u32,
        row: book.row as u32,
        by_cells: book.by_cells,
    })
}

#[napi(object, object_to_js = false)]
pub struct TableRequest {
    pub zip: u32,
    pub deadline: Option<f64>,
    pub name: String,
    pub tab: bool,
    pub xlsx: bool,
    pub max: u32,
    pub cells: u32,
    pub chars: u32,
    pub row: u32,
    pub col: u32,
    pub rows: u32,
    pub cols: u32,
    pub cut: u32,
}
#[napi]
pub fn read_table(
    env: Env,
    b: BufferSlice<'_>,
    req: TableRequest,
    flag: Unknown<'_>,
    decimal: Decimal<'_>,
    utc: Utc<'_>,
) -> Result<Option<Sheets>> {
    if !kernel::document_limit(req.max.into()) {
        return Err(Error::from_reason("invalid document limits"));
    }
    let _guard = poll(&env, flag)?;
    DEADLINE.set(req.deadline.unwrap_or_default() as u64);
    let area = kernel::sheets::Area {
        row: req.row.into(),
        col: req.col.into(),
        rows: req.rows.into(),
        cols: req.cols.into(),
        cut: req.cut.into(),
    };
    let max = req.max.into();
    let cells = kernel::table_cell_limit(req.row.into(), req.cells.into());
    let chars = req.chars.into();
    with_cancel(cancelled, || {
        let book = if req.xlsx {
            let Some(kernel::OfficeOpen { plan, data }) = kernel::table_open(&b, req.zip.into()) else {
                return Ok(None);
            };
            if let Some(book) = kernel::table_dense(&b, &plan, &data, max, cells, chars, area) {
                return workbook(book, None).map(Some);
            }
            let Some(input) = kernel::table_parts(&b, &plan, &data) else {
                return Ok(None);
            };
            if !input.detail.is_empty() {
                return Err(Error::from_reason(input.detail));
            }
            let values = input
                .scalars
                .iter()
                .take(kernel::table_scalars(&input, cells, area) as usize)
                .enumerate()
                .map(|(i, item)| {
                    if i % 4096 == 0 && cancelled() {
                        return Err(Error::from_reason("interrupted"));
                    }
                    scalar_text(&data, item, &decimal, &utc)
                })
                .collect::<Result<Vec<_>>>()?;
            kernel::table_xlsx(&data, &input, &values, max, cells, chars, area)
        } else {
            kernel::table_csv(
                &b,
                include_bytes!(concat!(env!("OUT_DIR"), "/documents/ks.bin")),
                &req.name,
                req.tab,
                max,
                cells,
                chars,
                area,
            )
        };
        let window = (req.row != 0).then_some(WindowArea {
            row: req.row,
            col: req.col,
            rows: req.rows,
            cols: req.cols,
            cut: req.cut,
        });
        book.map(|v| workbook(v, window)).transpose()
    })
}

fn pack_body(body: kernel::Body) -> Result<Archive> {
    let mut a = pack(body.chunks)?;
    if body.dropped {
        a.dropped = Some(vec![body.first as u32, body.last as u32]);
    }
    Ok(a)
}

#[napi(object, object_from_js = false)]
pub struct PdfSource {
    pub pages: u32,
    pub readable: u32,
    pub source: External<kernel::PdfPages>,
}

#[napi(object, object_from_js = false)]
pub struct PdfImage {
    pub width: u32,
    pub height: u32,
    pub kind: u32,
    pub data: Buffer,
}

#[napi(object, object_from_js = false)]
pub struct PdfPaint {
    pub ocr: bool,
    pub images: Vec<PdfImage>,
    pub failed: bool,
}

#[napi]
pub fn read_pdf(
    env: Env,
    bytes: BufferSlice<'_>,
    limit: u32,
    budget: u32,
    pages: u32,
    flag: Unknown<'_>,
    minimum: u32,
) -> Result<Option<Either3<Archive, PdfSource, u32>>> {
    if !kernel::document_limit(limit.into()) {
        return Err(Error::from_reason("invalid document limits"));
    }
    let _guard = poll(&env, flag)?;
    with_cancel(cancelled, || {
        let read = kernel::pdf_document(
            include_bytes!("../adobe-cmaps.bin"),
            &bytes, limit.into(), budget.into(), pages.into(), minimum.into(), true,
        );
        let pdf = match (read.kind, read.pages) {
            (0, _) => return Ok(None),
            (-2, Some(pdf)) => {
                let size = pdf.text_bytes as usize;
                return Ok(Some(Either3::B(PdfSource {
                    pages: pdf.count as u32,
                    readable: pdf.order.len() as u32,
                    source: External::new_with_size_hint(pdf, size),
                })));
            }
            (-1, Some(pdf)) => pdf,
            (error, _) => return Ok(Some(Either3::C(error as u32))),
        };
        let mut archive = pack_body(pdf.body)?;
        archive.pages = Some(pdf.count as u32);
        if !pdf.images.is_empty() {
            archive.image_notes = Some(pdf_counts(pdf.images));
        }
        Ok(Some(Either3::A(archive)))
    })
}

#[napi(object, object_to_js = false)]
pub struct PdfOcrInput {
    pub texts: Vec<String>,
    pub scores: Vec<f64>,
    pub failed: bool,
}

#[napi(object, object_from_js = false)]
pub struct Count {
    pub page: u32,
    pub count: u32,
}

fn pdf_counts(items: Vec<kernel::Count>) -> Vec<Count> {
    items
        .into_iter()
        .map(|c| Count {
            page: c.page as u32,
            count: c.count as u32,
        })
        .collect()
}

#[napi(object, object_from_js = false)]
pub struct PdfResult {
    pub packed: Archive,
    pub image_notes: Vec<Count>,
    pub over_cap: Vec<Count>,
    pub lost: Vec<Count>,
    pub tiny_notes: Vec<Count>,
    pub ocr_skipped: Vec<u32>,
    pub unreadable: Vec<u32>,
    pub blank: Vec<u32>,
    pub blurry: Vec<u32>,
    pub skipped_count: bool,
    pub units: u32,
    pub confidence_sum: f64,
}

#[napi]
pub struct PdfDocument {
    state: kernel::PdfRenderer,
}

#[napi]
impl PdfDocument {
    #[napi(constructor)]
    pub fn new(
        total: u32,
        pages: u32,
        minimum: u32,
        limit: u32,
        tiny: u32,
        cap: u32,
        below: f64,
    ) -> Self {
        let empty_cache = || kernel::PdfJbCache {
            start: -1,
            shared: 0,
            saved: 0,
            symbols: Vec::new(),
            dicts: Vec::new(),
        };
        Self {
            state: kernel::PdfRenderer {
                job: kernel::start_pdf(
                    total.into(),
                    pages.into(),
                    minimum.into(),
                    limit.into(),
                    tiny.into(),
                    cap.into(),
                    below,
                ),
                cache: kernel::PdfJbCaches {
                    first: empty_cache(),
                    second: empty_cache(),
                    recent: false,
                },
                // No dropped page yet.
                truncated: -1,
            },
        }
    }
    #[napi(getter)]
    pub fn last(&self) -> u32 {
        self.state.job.last as u32
    }
    #[napi]
    pub fn paint(
        &mut self,
        env: Env,
        bytes: BufferSlice<'_>,
        source: &External<kernel::PdfPages>,
        flag: Unknown<'_>,
    ) -> Result<Option<PdfPaint>> {
        let _guard = poll(&env, flag)?;
        with_cancel(cancelled, || {
            let painted = kernel::pdf_paint(&mut self.state, &bytes, source);
            Ok(painted.map(|page| PdfPaint {
                ocr: page.ocr,
                failed: page.failed,
                images: page.images.into_iter().map(|image| PdfImage {
                    width: image.width as u32,
                    height: image.height as u32,
                    kind: image.kind as u32,
                    data: image.bytes.into(),
                }).collect(),
            }))
        })
    }
    #[napi]
    pub fn supply(&mut self, data: PdfOcrInput) -> Result<()> {
        if !kernel::pdf_supply(&mut self.state, &data.texts, &data.scores, data.failed) {
            return Err(Error::from_reason("unexpected PDF OCR results"));
        }
        Ok(())
    }
    #[napi]
    pub fn finish(
        &mut self,
        env: Env,
        limit: u32,
        budget: u32,
        flag: Unknown<'_>,
    ) -> Result<PdfResult> {
        if !kernel::document_limit(limit.into()) {
            return Err(Error::from_reason("invalid document limits"));
        }
        let _guard = poll(&env, flag)?;
        let state = &mut self.state;
        let packed = with_cancel(cancelled, || {
            pack_body(kernel::pdf_finish(state, limit.into(), budget.into()))
        })?;
        let s = &mut state.job;
        let counts = |items: &mut Vec<kernel::Count>| pdf_counts(std::mem::take(items));
        let numbers = |items: &mut Vec<i64>| items.drain(..).map(|n| n as u32).collect();
        Ok(PdfResult {
            packed,
            image_notes: counts(&mut s.image_notes),
            over_cap: counts(&mut s.over_cap),
            lost: counts(&mut s.lost),
            tiny_notes: counts(&mut s.small),
            ocr_skipped: numbers(&mut s.skipped),
            unreadable: numbers(&mut s.unreadable),
            blank: numbers(&mut s.blank),
            blurry: numbers(&mut s.blurry),
            skipped_count: s.skipped_count,
            units: s.units as u32,
            confidence_sum: s.confidence,
        })
    }
}

#[napi]
pub struct DocumentSearch {
    words: Vec<String>,
    minimum: f64,
    hits: Vec<kernel::search::Hit>,
}

#[napi]
impl DocumentSearch {
    #[napi(constructor)]
    pub fn new(query: String, minimum: f64) -> Self {
        Self {
            words: kernel::search_words(&query),
            minimum,
            hits: Vec::new(),
        }
    }

    #[napi]
    pub fn add(
        &mut self,
        env: Env,
        pos: u32,
        mut index: Object<'_>,
        table: &ChunkTable,
        flag: Unknown<'_>,
    ) -> Result<()> {
        use kernel::search::{Index, List, Posting, Source};
        use napi::bindgen_prelude::JsObjectValue;
        let _guard = poll(&env, flag)?;
        let words = &self.words;
        let parsed = (|| -> Result<Source> {
            let invalid = || Error::from_reason("invalid search index");
            if let Some(Either::A(bytes)) = index.get::<Either<Buffer, Unknown<'_>>>("bytes")? {
                use napi::bindgen_prelude::ExternalRef;
                let idx = if let Some(dir) =
                    index.get::<ExternalRef<kernel::search::Directory>>("directory")?
                {
                    with_cancel(cancelled, || kernel::recent_index(&bytes, words, &dir))
                } else {
                    let dir = with_cancel(cancelled, || kernel::term_directory(&bytes));
                    if cancelled() {
                        return Err(Error::from_reason("interrupted"));
                    }
                    let size = dir.ids.capacity() * std::mem::size_of::<kernel::search::Entry>();
                    let idx = with_cancel(cancelled, || kernel::recent_index(&bytes, words, &dir));
                    index.set("directory", External::new_with_size_hint(dir, size))?;
                    idx
                };
                return Ok(Source {
                    idx,
                    chars: table.inner.rows.iter().map(|r| r.chars).collect(),
                });
            }
            let terms = index.get::<Object>("terms")?.ok_or_else(invalid)?;
            let mut lists = Vec::new();
            for word in words {
                if cancelled() {
                    return Err(Error::from_reason("interrupted"));
                }
                if !terms.has_own_property(word)? {
                    continue;
                }
                if let Some(values) = terms.get::<Vec<u32>>(word)? {
                    lists.push(List {
                        postings: values
                            .chunks_exact(2)
                            .map(|p| Posting {
                                cell: p[0].into(),
                                tf: p[1].into(),
                            })
                            .collect(),
                    });
                }
            }
            let idx = Index {
                count: index.get::<u32>("count")?.ok_or_else(invalid)?.into(),
                avg: index.get::<f64>("avg")?.ok_or_else(invalid)?,
                lens: index
                    .get::<Uint32Array>("lens")?
                    .ok_or_else(invalid)?
                    .iter()
                    .copied()
                    .map(i64::from)
                    .collect(),
                lists,
            };
            Ok(Source {
                idx,
                chars: table.inner.rows.iter().map(|r| r.chars).collect(),
            })
        })();

        let source = parsed?;
        let found = with_cancel(cancelled, || {
            kernel::collect_hits(&source, pos.into(), self.minimum)
        });
        if cancelled() {
            return Err(Error::from_reason("interrupted"));
        }
        if self.hits.is_empty() {
            self.hits = found;
        } else {
            self.hits.extend(found);
        }
        Ok(())
    }
}

#[napi(object, object_from_js = false)]
pub struct Pixels {
    pub w: u32,
    pub h: u32,
    pub data: Buffer,
}
#[napi(object, object_to_js = false)]
pub struct JpegData {
    pub width: u32,
    pub height: u32,
    pub data: Option<Buffer>,
    pub encoded: Option<Buffer>,
}

#[napi]
pub fn shrink_jpeg(
    env: Env,
    bytes: BufferSlice<'_>,
    attachment: bool,
    flag: Unknown<'_>,
    decode: Function<'_, FnArgs<(u32, u32, u32)>, JpegData>,
    encode: Function<'_, Pixels, Buffer>,
) -> Result<Option<Buffer>> {
    let _guard = poll(&env, flag)?;
    let orientation = kernel::jpeg_orientation(&bytes);
    if orientation == 0 {
        return Ok(None);
    }
    let (w, h) = if attachment {
        kernel::attachment_size(&bytes, orientation)
    } else {
        (0, 0)
    };
    let image = decode.call((orientation as u32, w as u32, h as u32).into())?;
    if image.encoded.is_some() {
        return Ok(image.encoded);
    }
    let Some(data) = image.data else {
        return Ok(None);
    };
    let Some(p) = with_cancel(cancelled, || {
        kernel::jpeg_pixels(&data, image.width.into(), image.height.into(), orientation)
    }) else {
        return Ok(None);
    };
    encode
        .call(Pixels {
            w: p.w as u32,
            h: p.h as u32,
            data: p.data.into(),
        })
        .map(Some)
}

#[napi]
pub fn image_pixels(
    env: Env,
    w: u32,
    h: u32,
    kind: u32,
    data: BufferSlice<'_>,
    max_pixels: u32,
    flag: Unknown<'_>,
) -> Result<Option<Pixels>> {
    let _guard = poll(&env, flag)?;
    let pixels = with_cancel(cancelled, || {
        kernel::ocr_pixels(w.into(), h.into(), kind.into(), &data, max_pixels.into())
    });
    if cancelled() {
        return Err(Error::from_reason("interrupted"));
    }
    Ok(pixels.map(|p| Pixels {
        w: p.w as u32,
        h: p.h as u32,
        data: p.data.into(),
    }))
}

#[napi(object, object_from_js = false)]
pub struct Around {
    pub total_lines: f64,
    pub from: f64,
    pub to: f64,
    pub target: f64,
    pub text: String,
    pub truncated: bool,
    pub bytes: u32,
    pub target_truncated: Option<bool>,
}

#[napi]
pub struct AroundScan {
    state: kernel::AroundState,
}

#[napi]
impl AroundScan {
    #[napi(constructor)]
    pub fn new(line: i64, before: i64, after: i64, max: u32) -> Result<Self> {
        let state = kernel::around_new(line, before, after, max as usize)
            .ok_or_else(|| Error::from_reason("invalid line bounds"))?;
        Ok(Self { state })
    }

    #[napi]
    pub fn feed(&mut self, data: BufferSlice<'_>) -> Result<()> {
        match kernel::around_feed(&mut self.state.scan, &data) {
            true => Ok(()),
            false => Err(Error::from_reason("invalid block size")),
        }
    }

    #[napi]
    pub fn range(&self) -> Vec<f64> {
        let plan = kernel::around_plan(self.state.scan, self.state.limit);
        vec![plan.offset as f64, plan.length as f64]
    }

    #[napi]
    pub fn finish(&self, env: Env, bytes: BufferSlice<'_>, flag: Unknown<'_>) -> Result<Around> {
        let _guard = poll(&env, flag)?;
        let plan = kernel::around_plan(self.state.scan, self.state.limit);
        let result = with_cancel(cancelled, || {
            kernel::around_finish(
                plan,
                &bytes,
                include_bytes!(concat!(env!("OUT_DIR"), "/documents/ks.bin")),
            )
        });
        match result.error {
            0 => Ok(Around {
                total_lines: result.total as f64,
                from: result.from as f64,
                to: result.to as f64,
                target: result.target as f64,
                text: result.text,
                truncated: result.truncated,
                bytes: result.bytes as u32,
                target_truncated: result.target_truncated,
            }),
            1 => Err(Error::from_reason("short read")),
            2 => Err(Error::from_reason("line offsets changed")),
            _ => unreachable!(),
        }
    }
}

#[napi(object, object_to_js = false)]
pub struct Strip {
    pub left: u32,
    pub top: u32,
    pub w: u32,
    pub h: u32,
    pub x: i32,
    pub y: u32,
    pub glyphs: Buffer,
}
#[napi(object, object_to_js = false)]
pub struct Frame {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    pub sw: u32,
    pub sh: u32,
    pub data: Buffer,
    pub strips: Vec<Strip>,
}
#[napi]
pub fn clip_sheet(
    width: u32,
    height: u32,
    background: BufferSlice<'_>,
    count: u32,
    decode: Function<'_, u32, Frame>,
) -> Result<Buffer> {
    let invalid = || Error::from_reason("invalid frame dimensions");
    if !kernel::plate_bounds(width.into(), height.into(), background.len() as i64) {
        return Err(invalid());
    }
    let stride = width.into();
    let mut pixels = kernel::plate(stride, height.into(), &background);
    for i in 0..count {
        let f = decode.call(i)?;
        if !kernel::frame_bounds(
            width.into(), height.into(), f.x.into(), f.y.into(), f.w.into(), f.h.into(),
            f.sw.into(), f.sh.into(), f.data.len() as i64,
        ) {
            return Err(invalid());
        }
        kernel::frame(
            &mut pixels,
            stride,
            f.x.into(),
            f.y.into(),
            f.w.into(),
            f.h.into(),
            &f.data,
            f.sw.into(),
            f.sh.into(),
        );
        for s in f.strips {
            if !kernel::strip_bounds(
                s.left.into(), s.top.into(), s.w.into(), s.h.into(), s.x.into(), s.y.into(),
                s.glyphs.len() as i64,
            ) {
                return Err(invalid());
            }
            kernel::label(
                &mut pixels,
                stride,
                s.left.into(),
                s.top.into(),
                s.w.into(),
                s.h.into(),
                s.x.into(),
                s.y.into(),
                &s.glyphs,
            );
        }
    }
    Ok(pixels.into())
}

#[napi]
pub struct ChunkTable {
    inner: kernel::archive::Catalog,
}

#[napi(object, object_from_js = false)]
pub struct ChunkSelection {
    pub heads: String,
    pub start: u32,
    pub end: u32,
    pub cuts: Uint32Array,
}

#[napi]
impl ChunkTable {
    #[napi(constructor)]
    pub fn new(env: Env, bytes: BufferSlice<'_>, flag: Unknown<'_>) -> Result<Self> {
        let _guard = poll(&env, flag)?;
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| Error::from_reason("invalid chunk encoding"))?;
        let inner = with_cancel(cancelled, || kernel::open_chunks(text))
            .ok_or_else(|| Error::from_reason("invalid chunk table"))?;
        Ok(Self { inner })
    }

    #[napi]
    pub fn heads(&self) -> &str {
        &self.inner.heads
    }

    #[napi]
    pub fn select(&self, first: f64, last: f64) -> ChunkSelection {
        let part = kernel::chunks(&self.inner, first.ceil() as i64, last.floor() as i64);
        ChunkSelection {
            heads: part.heads,
            start: part.start as u32,
            end: part.end as u32,
            cuts: part
                .cuts
                .into_iter()
                .map(|n| n as u32)
                .collect::<Vec<_>>()
                .into(),
        }
    }
}

#[napi]
pub fn docx_preview(env: Env, table: BufferSlice<'_>, flag: Unknown<'_>) -> Result<i32> {
    let _guard = poll(&env, flag)?;
    let Ok(text) = std::str::from_utf8(&table) else {
        return Ok(-1);
    };
    Ok(with_cancel(cancelled, || kernel::docx_preview(text)) as i32)
}
