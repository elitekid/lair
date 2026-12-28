use napi::{
    bindgen_prelude::{FnArgs, FromNapiValue, Function, JsObjectValue, Object, Unknown, ValueType},
    check_status, sys, JsValue, Result,
};
use napi_derive::napi;
use std::{mem::size_of, ptr, slice};

#[allow(warnings)]
mod kernel {
    include!(concat!(env!("OUT_DIR"), "/limits.rs"));
}

// Reacquire the buffer after JS reentry because a key getter may detach or resize it.
// Avoid borrowing a SharedArrayBuffer as a Rust slice because another thread may write to it.
fn view(value: Unknown<'_>, expected: usize) -> Result<Option<*mut f64>> {
    let env = value.value().env;
    let mut kind = 0;
    let mut len = 0;
    let mut data = ptr::null_mut();
    let mut buffer = ptr::null_mut();
    let mut ordinary = false;
    unsafe {
        check_status!(sys::napi_get_typedarray_info(
            env,
            value.raw(),
            &mut kind,
            &mut len,
            &mut data,
            &mut buffer,
            ptr::null_mut()
        ))?;
        if kind != sys::TypedarrayType::float64_array || len != expected || len > isize::MAX as usize / size_of::<f64>() {
            return Ok(None);
        }
        check_status!(sys::napi_is_arraybuffer(env, buffer, &mut ordinary))?;
        if !ordinary {
            return Ok(None);
        }
        if len == 0 {
            let mut detached = false;
            check_status!(sys::napi_is_detached_arraybuffer(env, buffer, &mut detached))?;
            return Ok((!detached).then_some(ptr::NonNull::<f64>::dangling().as_ptr()));
        }
    }
    let data = data.cast::<f64>();
    Ok((!data.is_null() && data.is_aligned()).then_some(data))
}

struct Scope(sys::napi_env, sys::napi_escapable_handle_scope);

impl Scope {
    fn open(env: sys::napi_env) -> Result<Self> {
        let mut scope = ptr::null_mut();
        check_status!(unsafe { sys::napi_open_escapable_handle_scope(env, &mut scope) })?;
        Ok(Self(env, scope))
    }

    fn keep<'a>(self, current: Unknown<'a>) -> Result<Unknown<'a>> {
        let mut saved = ptr::null_mut();
        unsafe {
            check_status!(sys::napi_escape_handle(self.0, self.1, current.raw(), &mut saved))?;
            Unknown::from_napi_value(self.0, saved)
        }
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        unsafe { sys::napi_close_escapable_handle_scope(self.0, self.1) };
    }
}

fn key<'a>(keys: Object<'a>, index: u32) -> Result<Unknown<'a>> {
    let value = keys.get_element::<Unknown>(index)?;
    if value.get_type()? != ValueType::String {
        return Err(napi::Error::from_reason("Expected a window key string"));
    }
    Ok(value)
}

const BATCH: u32 = 64;
const SMALL: usize = 24;

// Compare only the two JS strings requested by Pruv, preserving NULs and unpaired surrogates.
fn compare_keys<'a>(
    keys: Object<'a>,
    index: u32,
    cached: &mut [Option<Unknown<'a>>],
    scope: &mut Option<Scope>,
) -> Result<bool> {
    let mut current = key(keys, index)?;
    let count = cached.len() as i64;
    let mut j = kernel::next_key(-1, count, false);
    while j >= 0 {
        let slot = &mut cached[j as usize];
        let other = match slot {
            Some(value) => *value,
            None => {
                if let Some(batch) = scope.take() {
                    current = batch.keep(current)?;
                }
                *slot.insert(key(keys, j as u32)?)
            }
        };
        let mut equal = false;
        check_status!(unsafe {
            sys::napi_strict_equals(keys.value().env, current.raw(), other.raw(), &mut equal)
        })?;
        j = kernel::next_key(j, count, equal);
    }
    Ok(j == -2)
}

fn run(
    keys: Object<'_>,
    evidence: Unknown<'_>,
    incoming: f64,
    full: bool,
    now_ms: f64,
    max_windows: f64,
    ids: Option<&[String]>,
    clear_mode: i32,
    output: Unknown<'_>,
) -> Result<usize> {
    if !kernel::plan_size_valid(incoming, max_windows) {
        return Ok(0);
    }
    let count = keys.get_array_length()?;
    if !kernel::plan_counts(incoming, max_windows, count.into()) {
        return Ok(0);
    }
    let Some(inputs) = (count as usize).checked_mul(4) else {
        return Ok(0);
    };
    let mut plan = kernel::begin_plan(ids.is_some(), clear_mode.into());
    let header = plan.used as usize;
    let ids = ids.unwrap_or_default();
    let Some(capacity) = (max_windows as usize).checked_add(header) else {
        return Ok(0);
    };
    let incoming = incoming as u32;
    let mut replaced = false;
    let mut cached = [None; SMALL];
    let mut large_cache = Vec::new();
    let mut result = [0.0; SMALL + 3];
    let mut large_result = Vec::new();
    let limit = capacity.min(count as usize + header);
    let stage = count as usize <= SMALL && incoming > 0 && incoming < count;
    let mut pending = None;
    let mut scope = None;
    let mut batch_left = 0;
    loop {
        let Some(src) = view(evidence, inputs)? else {
            return Ok(0);
        };
        let Some(dst) = view(output, capacity)? else {
            return Ok(0);
        };
        // Allow nonoverlapping subviews of the same ArrayBuffer.
        let a = src as usize;
        let b = dst as usize;
        if inputs != 0
            && a.saturating_sub(b) < capacity * size_of::<f64>()
            && b.saturating_sub(a) < inputs * size_of::<f64>()
        {
            return Ok(0);
        }
        // Length, alignment, exclusive storage and disjoint ranges were checked. The borrow ends before key access.
        let out = unsafe { slice::from_raw_parts_mut(dst, capacity) };
        // Commit results only after key access finishes and both views pass revalidation.
        if let Some(used) = pending {
            out[..used].copy_from_slice(&result[..used]);
            return Ok(used);
        }
        let input = unsafe { slice::from_raw_parts(src, inputs) };
        let mut advance = |input: &[f64], out: &mut [f64], replaced| {
            kernel::limit_window_plan(
                &mut plan, input, ids, count.into(), incoming.into(), full, now_ms, out, replaced,
            )
        };
        if stage {
            let staged = &mut result[..limit];
            let mut index = advance(input, staged, false);
            if index < 0 {
                let used = plan.used as usize;
                out[..used].copy_from_slice(&staged[..used]);
                return Ok(used);
            }
            // Copy only when keys need comparison. Use only the stack during JS calls.
            let mut snapshot = [0.0; SMALL * 4];
            let snapshot = &mut snapshot[..inputs];
            snapshot.copy_from_slice(input);
            let slots = &mut cached[..incoming as usize];
            while index >= 0 {
                let equal = compare_keys(keys, index as u32, slots, &mut scope)?;
                index = advance(snapshot, staged, equal);
            }
            pending = Some(plan.used as usize);
            continue;
        }
        let index = if large_result.is_empty() {
            advance(input, out, replaced)
        } else {
            advance(input, &mut large_result, replaced)
        };
        if index < 0 {
            let used = plan.used as usize;
            if !large_result.is_empty() {
                out[..used].copy_from_slice(&large_result[..used]);
            }
            return Ok(used);
        }
        // Save the written prefix just before the first comparison. Even if reentry overwrites out,
        // continue in separate result storage and copy to the validated view at the end.
        if large_result.is_empty() {
            large_result.resize(limit, 0.0);
            let used = plan.used as usize;
            large_result[..used].copy_from_slice(&out[..used]);
        }
        let slots = if incoming as usize <= SMALL {
            &mut cached[..incoming as usize]
        } else {
            large_cache.resize(incoming as usize, None);
            large_cache.as_mut_slice()
        };
        replaced = compare_keys(keys, index as u32, slots, &mut scope)?;
        // Use the call scope for the first comparison, then release views and old keys per batch.
        if count > BATCH {
            if scope.is_none() || batch_left == 0 {
                drop(scope.take());
                scope = Some(Scope::open(keys.value().env)?);
                batch_left = BATCH;
            }
            batch_left -= 1;
        }
    }
}

#[napi]
pub fn limit_window_plan_into(
    keys: Object<'_>,
    evidence: Unknown<'_>,
    incoming: f64,
    full: bool,
    now_ms: f64,
    max_windows: f64,
    out: Unknown<'_>,
    ids: Option<Vec<String>>,
    clear_mode: Option<i32>,
) -> Result<f64> {
    run(keys, evidence, incoming, full, now_ms, max_windows, ids.as_deref(), clear_mode.unwrap_or_default(), out)
        .map(|used| used as f64)
}

// Share generated code with the private module in usage.rs to avoid sending raw text back to JS.
#[allow(warnings)]
mod usage_kernel {
    include!(concat!(env!("OUT_DIR"), "/usage.rs"));
}

// Convert only the ABI representation. Pass strings together with their JS UTF-16 lengths in one call.
fn output_size() -> usize {
    1 + kernel::window_capacity() as usize * 7
}

fn pack(rows: impl IntoIterator<Item = kernel::Window>, out: &mut [f64]) -> String {
    let mut text = String::new();
    let (count, body) = out.split_at_mut(1);
    count[0] = 0.0;
    for (i, row) in rows.into_iter().enumerate() {
        let dst = &mut body[i * 7..(i + 1) * 7];
        count[0] += 1.0;
        let scope = row.scope.as_deref().unwrap_or_default();
        let label = row.label.as_deref().unwrap_or_default();
        dst.copy_from_slice(&[
            row.id, row.minutes, row.percent, row.reset, row.kind as f64,
            row.scope.as_ref().map_or(-1.0, |s| s.encode_utf16().count() as f64),
            label.encode_utf16().count() as f64,
        ]);
        text.push_str(scope);
        text.push_str(label);
    }
    text
}

// Validate views after converting all JS arguments. Avoid JS calls during the borrow.
fn with_rows<T>(value: Unknown<'_>, len: u32, convert: impl FnOnce(&mut [f64]) -> T) -> Result<T> {
    let ptr = view(value, len as usize)?
        .ok_or_else(|| napi::Error::from_reason("Expected an unshared Float64Array"))?;
    Ok(convert(unsafe { slice::from_raw_parts_mut(ptr, len as usize) }))
}

type WallTime<'a> = Function<'a, FnArgs<(String, i32, f64, i32, i32, i32, i32, i32)>, Vec<f64>>;

fn resolve(mut clock: kernel::Clock, now: f64, wall: &WallTime<'_>) -> Result<f64> {
    while clock.phase != 0 {
        let values = wall.call((
            clock.zone.clone(), clock.phase as i32, clock.at, clock.year as i32,
            clock.month as i32, clock.day as i32, clock.hour as i32, clock.minute as i32,
        ).into())?;
        kernel::wall_response(&mut clock, now, &values);
    }
    Ok(clock.at)
}

#[napi]
pub fn limit_reset_time(text: String, now: f64, wall: WallTime<'_>) -> Result<f64> {
    resolve(kernel::reset_clock(&text, now), now, &wall)
}

#[napi]
pub fn limit_usage_windows_into(
    text: String, maximum: f64, now: f64, wall: WallTime<'_>, out: Unknown<'_>,
) -> Result<()> {
    let count = kernel::usage_count(usage_kernel::row_limit(&text, maximum));
    // Keep data on the stack until copying finishes because the JS clock callback can reenter.
    let mut rows = [0.0; 122];
    let count = usage_kernel::usage_rows(&text, count, &mut rows);
    let mut batch = kernel::begin_usage();
    while let Some(clock) = kernel::usage_clock(&mut batch, &text, count, now, &mut rows) {
        batch.at = resolve(clock, now, &wall)?;
    }
    with_rows(out, rows.len() as u32, |data| data.copy_from_slice(&rows))
}

#[napi]
pub fn limit_event_windows_into(keys: String, rows: Unknown<'_>, len: u32) -> Result<String> {
    let size = len.checked_add(output_size() as u32).ok_or_else(|| napi::Error::from_reason("Invalid length"))?;
    with_rows(rows, size, |data| {
        let (out, input) = data.split_at_mut(output_size());
        kernel::event_windows(&keys, input, out)
    })
}

#[napi]
pub fn limit_codex_update_into(rows: Unknown<'_>, len: u32, fields: String) -> Result<Option<String>> {
    with_rows(rows, len, |data| kernel::codex_update(data, &fields))
}

#[napi]
pub fn limit_grok_text_into(text: String, out: Unknown<'_>) -> Result<bool> {
    with_rows(out, 2, |data| {
        let Some(row) = kernel::grok_text(&text) else { return false };
        data.copy_from_slice(&[row.minutes, row.percent]);
        true
    })
}

#[napi]
pub fn limit_grok_period_into(used: f64, period: String, end: f64, out: Unknown<'_>) -> Result<String> {
    with_rows(out, 8, |data| pack(kernel::grok_period(used, &period, end), data))
}

#[napi]
pub fn limit_agy_windows_into(fields: String, rows: Unknown<'_>, len: u32, used: u32) -> Result<String> {
    if (len as usize) < output_size() || used as usize > len as usize - output_size() {
        return Err(napi::Error::from_reason("Invalid length"));
    }
    with_rows(rows, len, |data| {
        let (out, input) = data.split_at_mut(output_size());
        kernel::agy_windows(&fields, &input[..used as usize], out)
    })
}

#[napi]
pub fn limit_inspect_windows_into(
    ids: String, rows: Unknown<'_>, len: u32, now: f64, mode: i32, stamps: Option<Vec<String>>,
) -> Result<f64> {
    with_rows(rows, len, |data| kernel::inspect_cached(&ids, data, now, mode.into(),
        stamps.as_deref().unwrap_or_default(), stamps.is_some()) as f64)
}

#[napi]
pub fn limit_merge_into(
    ids: Vec<Unknown<'_>>, scopes: Vec<Unknown<'_>>, stamps: Vec<String>, meta: Unknown<'_>, evidence: Unknown<'_>,
    incoming: u32, full: bool, now: f64, mode: i32, output: Unknown<'_>,
) -> Result<f64> {
    let ids = ids.into_iter().map(super::models::field_string).collect::<Result<Vec<_>>>()?;
    let scopes = scopes.into_iter().map(super::models::field_string).collect::<Result<Vec<_>>>()?;
    let count = u32::try_from(ids.len()).ok().filter(|n| *n <= u32::MAX / 5)
        .ok_or_else(|| napi::Error::from_reason("Invalid length"))?;
    let meta = with_rows(meta, count * 5, |data| data.to_vec())?;
    let evidence = with_rows(evidence, count * 4, |data| data.to_vec())?;
    with_rows(output, kernel::window_capacity() as u32 + 3, |out| {
        kernel::merge_plan(&ids, &scopes, &stamps, &meta, &evidence, incoming.into(), full, now, mode.into(), out) as f64
    })
}
