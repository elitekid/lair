use crate::{cancelled, kernel, poll, with_cancel, DocumentSearch};
use napi::{
    bindgen_prelude::{Float64Array, Unknown},
    Env, Error, Result,
};
use napi_derive::napi;

#[napi]
pub fn archive_victims() -> Vec<i64> {
    kernel::archive_victims()
}

#[napi]
pub fn archive_recent(size: i64) -> bool {
    kernel::archive_recent(size)
}

#[napi]
pub fn archive_index(samples: Float64Array) -> i64 {
    kernel::archive_index(&samples)
}

#[napi]
pub fn archive_skip(count: i64, first: String, keep: String) -> bool {
    kernel::archive_skip(count, &first, &keep)
}

#[napi]
pub fn archive_evict(
    names: Vec<String>,
    rows: Float64Array,
    keep: String,
    now: f64,
    limit: f64,
) -> Vec<i64> {
    kernel::archive_evict(&names, &rows, &keep, now, limit)
}

#[napi]
pub fn archive_finish(
    env: Env,
    search: &mut DocumentSearch,
    budget: f64,
    limit: f64,
    flag: Unknown<'_>,
) -> Result<Float64Array> {
    let _guard = poll(&env, flag)?;
    let hits = std::mem::take(&mut search.hits);
    let runs = with_cancel(cancelled, || kernel::archive_finish(hits, budget, limit));
    if cancelled() {
        return Err(Error::from_reason("interrupted"));
    }
    Ok(runs.into())
}
