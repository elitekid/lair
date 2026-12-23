use super::{cancelled, finish_ocr, kernel, poll, with_cancel, OcrText};
use napi::{
    bindgen_prelude::{Float64Array, Unknown},
    Env, Result,
};
use napi_derive::napi;

#[napi]
pub fn read_vision(
    env: Env,
    boxes: Float64Array,
    texts: Vec<String>,
    below: f64,
    flag: Unknown<'_>,
    limit: Option<u32>,
    budget: Option<u32>,
) -> Result<OcrText> {
    let _guard = poll(&env, flag)?;
    let mut score = [0.0];
    let text = with_cancel(cancelled, || kernel::vision_text(&boxes, &texts, &mut score));
    drop(texts);
    finish_ocr(&text, score[0], below, limit, budget)
}
