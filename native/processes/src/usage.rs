use napi::{
    bindgen_prelude::{Either, FromNapiValue, Int32Array, JsObjectValue, JsValue, Object, ToNapiValue, Unknown, ValueType},
    check_status, sys, Env, Result,
};
use napi_derive::napi;
use std::{ffi::CStr, mem::size_of, ptr, slice};

#[allow(warnings)]
mod kernel {
    include!(concat!(env!("OUT_DIR"), "/usage.rs"));
}

pub(super) fn float_view(out: Unknown<'_>) -> Result<Option<(*mut f64, usize)>> {
    let raw = out.value();
    let mut kind = 0;
    let mut len = 0;
    let mut data = ptr::null_mut();
    let mut buffer = ptr::null_mut();
    let mut ordinary = false;
    unsafe {
        check_status!(sys::napi_get_typedarray_info(
            raw.env,
            raw.value,
            &mut kind,
            &mut len,
            &mut data,
            &mut buffer,
            ptr::null_mut()
        ))?;
        check_status!(sys::napi_is_arraybuffer(raw.env, buffer, &mut ordinary))?;
    }
    let data = data.cast::<f64>();
    if kind != sys::TypedarrayType::float64_array
        || !ordinary
        || len > isize::MAX as usize / size_of::<f64>()
        || (len != 0 && (data.is_null() || !data.is_aligned()))
    {
        return Ok(None);
    }
    Ok(Some((data, len)))
}

fn set_field(object: &Object<'_>, name: &CStr, value: impl ToNapiValue) -> Result<()> {
    let raw = object.value();
    // Convert values to JS within the same call and use static C strings directly for field names.
    unsafe {
        let value = ToNapiValue::to_napi_value(raw.env, value)?;
        check_status!(sys::napi_set_named_property(
            raw.env,
            raw.value,
            name.as_ptr(),
            value
        ))
    }
}

// N-API can read a UTF-16 string prefix. Pruv chooses the range and truncation marker.
fn with_line<T>(
    value: Unknown<'_>,
    maximum: u32,
    convert: impl FnOnce(&[u16]) -> Result<T>,
) -> Result<T> {
    let raw = value.value();
    let mut inline = [0u16; 513];
    let mut heap = Vec::new();
    let mut buf = &mut inline[..];
    loop {
        let mut written = 0;
        // Pass the buffer size including one slot for the terminator.
        check_status!(unsafe {
            sys::napi_get_value_string_utf16(
                raw.env,
                raw.value,
                buf.as_mut_ptr(),
                buf.len(),
                &mut written,
            )
        })?;
        let partial = written + 1 == buf.len();
        let range = kernel::line_range(&mut buf[..written], i64::from(maximum), partial);
        if !range.more {
            return convert(&buf[range.start as usize..range.end as usize]);
        }
        let mut length = 0;
        check_status!(unsafe {
            sys::napi_get_value_string_utf16(raw.env, raw.value, ptr::null_mut(), 0, &mut length)
        })?;
        let capacity = (written * 4).min(length) + 2;
        heap.resize(capacity, 0);
        buf = &mut heap;
    }
}

// Return the same JS handle for UTF-16 input with no redaction candidates.
#[napi]
pub fn redact_failure<'a>(
    env: &'a Env,
    text: Unknown<'a>,
    home: String,
    stored_log: bool,
    secrets: f64,
    emails: f64,
    paths: f64,
) -> Result<Object<'a>> {
    let object = Object::new(env)?;
    let raw = text.value();
    let mut len = 0;
    check_status!(unsafe {
        sys::napi_get_value_string_utf16(raw.env, raw.value, ptr::null_mut(), 0, &mut len)
    })?;
    let mut inline = [0u16; 513];
    let mut heap;
    let buf = if len < inline.len() {
        &mut inline[..]
    } else {
        heap = vec![0u16; len + 1];
        &mut heap[..]
    };
    let mut written = 0;
    check_status!(unsafe {
        sys::napi_get_value_string_utf16(
            raw.env,
            raw.value,
            buf.as_mut_ptr(),
            buf.len(),
            &mut written,
        )
    })?;
    let units = &buf[..written];
    let counts = if kernel::may_mask(units, &home) {
        let input = String::from_utf16_lossy(units);
        let result = kernel::redact_failure(&input, &home, stored_log, secrets, emails, paths);
        set_field(&object, c"text", result.text)?;
        (result.secrets, result.emails, result.paths)
    } else {
        set_field(&object, c"text", text)?;
        (secrets, emails, paths)
    };
    set_field(&object, c"secrets", counts.0)?;
    set_field(&object, c"emails", counts.1)?;
    set_field(&object, c"paths", counts.2)?;
    Ok(object)
}

fn with_output<T>(out: Unknown<'_>, convert: impl FnOnce(&mut [f64]) -> T) -> Result<T> {
    let Some((data, len)) = float_view(out)? else {
        return Err(napi::Error::from_reason("Expected an unshared Float64Array"));
    };
    // SAFETY: Exclusively borrow only unshared output after all JS reentry ends.
    Ok(convert(if len == 0 { &mut [] } else { unsafe { slice::from_raw_parts_mut(data, len) } }))
}

#[napi]
pub fn record_failure(
    provider: &ProviderMask,
    kind: Unknown<'_>,
    message: Unknown<'_>,
    home: String,
    row: Unknown<'_>,
    ko: Option<Unknown<'_>>,
    en: Option<Unknown<'_>>,
) -> Result<String> {
    let line = with_line(message, u32::MAX, |line| Ok(String::from_utf16_lossy(line)))?;
    let line = provider.masked(&line);
    let kind = provider.masked_input(kind)?;
    let ko = ko.map(|s| provider.masked_input(s)).transpose()?;
    let en = en.map(|s| provider.masked_input(s)).transpose()?;
    with_output(row, |out| kernel::record_entry(
        &kind, &line, ko.as_deref().unwrap_or_default(), en.as_deref().unwrap_or_default(), &home, out,
    ))
}

#[napi]
pub fn diagnostic_sections(selected: Object<'_>, direct: bool) -> Result<i32> {
    let length = selected.get_array_length()?;
    if kernel::diagnostic_start(length.into(), direct) < 0 {
        return Ok(-1);
    }
    // Skip holes and represent non-string values as empty strings.
    let mut ids = Vec::with_capacity(length.min(16) as usize);
    for index in 0..length {
        let mut present = false;
        check_status!(unsafe {
            sys::napi_has_element(selected.value().env, selected.raw(), index, &mut present)
        })?;
        if present {
            let id = selected.get_element::<Unknown>(index)?;
            ids.push(match id.get_type()? {
                ValueType::String => unsafe { id.cast::<String>() }?,
                _ => String::new(),
            });
        }
    }
    Ok(kernel::diagnostic_sections(&ids, direct) as i32)
}

#[napi]
pub fn diagnostic_batch(
    provider: &ProviderMask,
    parts: Either<String, Vec<String>>,
    rows: u32,
    home: String,
    language: String,
    data: Unknown<'_>,
) -> Result<String> {
    // Preserve empty and final fields even when receiving the JS string as UTF-8 in one call.
    let parts = match parts {
        Either::A(text) => text.split('\0').map(str::to_owned).collect(),
        Either::B(values) => values,
    };
    let masked: Vec<String> = with_output(data, |out| {
        kernel::provider_parts(&parts, rows.into(), out, !provider.forms.is_empty())
    })?.into_iter().map(|s| provider.masked(&s)).collect();
    with_output(data, |out| kernel::diagnostic_batch(&parts, &masked, &home, rows.into(), &language, out))
}

#[allow(warnings)]
mod redact {
    include!(concat!(env!("OUT_DIR"), "/redact.rs"));
}

// Read short strings on the stack. Never normalize lone UTF-16 surrogates.
fn with_units<T>(value: Unknown<'_>, convert: impl FnOnce(&[u16]) -> Result<T>) -> Result<T> {
    let raw = value.value();
    let mut inline = [0u16; 513];
    let mut written = 0;
    unsafe {
        check_status!(sys::napi_get_value_string_utf16(
            raw.env, raw.value, inline.as_mut_ptr(), inline.len(), &mut written,
        ))?;
        if written + 1 < inline.len() { return convert(&inline[..written]); }
        let mut len = 0;
        check_status!(sys::napi_get_value_string_utf16(raw.env, raw.value, ptr::null_mut(), 0, &mut len))?;
        if len == written { return convert(&inline[..written]); }
        let mut data = vec![0; len + 1];
        check_status!(sys::napi_get_value_string_utf16(raw.env, raw.value, data.as_mut_ptr(), data.len(), &mut written))?;
        convert(&data[..written])
    }
}

pub(super) fn units(value: Unknown<'_>) -> Result<Vec<u16>> {
    with_units(value, |input| Ok(input.to_vec()))
}

pub(super) fn js_units<'a>(env: sys::napi_env, data: &[u16]) -> Result<Unknown<'a>> {
    let mut value = ptr::null_mut();
    unsafe {
        check_status!(sys::napi_create_string_utf16(env, data.as_ptr(), data.len() as isize, &mut value))?;
        Unknown::from_napi_value(env, value)
    }
}

#[napi]
pub struct ProviderMask {
    forms: Vec<u16>,
    ends: Vec<i64>,
    mark: Vec<u16>,
    forward: Vec<i64>,
    // Only screen cuts read it, so it is built on first use and costs no memory before that.
    backward: std::cell::OnceCell<Vec<i64>>,
}

// An empty result keeps the input; otherwise the new text follows one marker unit.
fn replaced(result: &[u16]) -> Option<&[u16]> {
    result.split_first().map(|(_, text)| text)
}

impl ProviderMask {
    fn masked_input(&self, value: Unknown<'_>) -> Result<String> {
        with_units(value, |input| {
            let result = redact::mask(&self.forward, input, &self.mark);
            Ok(String::from_utf16_lossy(replaced(&result).unwrap_or(input)))
        })
    }

    fn masked(&self, value: &str) -> String {
        if self.forms.is_empty() { return value.to_owned(); }
        let input: Vec<_> = value.encode_utf16().collect();
        let result = redact::mask(&self.forward, &input, &self.mark);
        replaced(&result).map_or_else(|| value.to_owned(), String::from_utf16_lossy)
    }
}

#[napi]
impl ProviderMask {
    #[napi(constructor)]
    pub fn new(values: Vec<Unknown<'_>>, marker: Unknown<'_>) -> Result<Self> {
        let mut forms = Vec::new();
        let mut ends = Vec::with_capacity(values.len());
        for value in values {
            forms.extend(units(value)?);
            ends.push(forms.len() as i64);
        }
        let mark = units(marker)?;
        let forward = redact::compile_forms(&forms, &ends, false);
        Ok(Self { forms, ends, mark, forward, backward: Default::default() })
    }

    #[napi]
    pub fn properties<'a>(&self, values: Vec<Unknown<'a>>) -> Result<Vec<Unknown<'a>>> {
        let mut names = redact::names();
        values.into_iter().map(|value| {
            with_units(value, |input| {
                let result = redact::mask(&self.forward, input, &self.mark);
                let changed = replaced(&result);
                let units = changed.unwrap_or(input);
                let key = super::models::encode_field(units);
                let suffix = redact::suffix(&mut names, &key);
                if suffix == 0 {
                    return if changed.is_some() { js_units(value.value().env, units) } else { Ok(value) };
                }
                let name = redact::numbered_name(&key, suffix);
                let units: Vec<_> = name.chars().map(|c| c as u16).collect();
                js_units(value.value().env, &units)
            })
        }).collect()
    }

    #[napi]
    pub fn tail<'a>(&self, value: Unknown<'a>, cap: f64, maximum: f64) -> Result<Unknown<'a>> {
        with_units(value, |input| {
            let result = redact::tail(&self.forward, input, &self.mark, cap, maximum);
            js_units(value.value().env, &result)
        })
    }

    #[napi]
    pub fn apply<'a>(&self, value: Unknown<'a>, cut: Option<u32>, edge: Option<u32>) -> Result<Unknown<'a>> {
        with_units(value, |input| {
            let result = match (cut, edge) {
                (Some(a), Some(b)) => {
                    let backward = self.backward.get_or_init(|| redact::compile_forms(&self.forms, &self.ends, true));
                    redact::screen(&self.forward, backward, input,
                        &self.mark, &self.forms, &self.ends, a.into(), b.into())
                }
                _ => redact::mask(&self.forward, input, &self.mark),
            };
            replaced(&result).map_or(Ok(value), |units| js_units(value.value().env, units))
        })
    }
}

#[napi]
pub fn provider_failure_table(pattern: Unknown<'_>) -> Result<Int32Array> {
    Ok(Int32Array::new(redact::failure(&units(pattern)?).into_iter().map(|v| v as i32).collect()))
}

#[napi]
pub struct PropertyNames {
    state: redact::Names,
}

#[napi]
impl PropertyNames {
    #[napi(constructor)]
    pub fn new() -> Self { Self { state: redact::names() } }

    #[napi]
    pub fn name<'a>(&mut self, value: Unknown<'a>) -> Result<Unknown<'a>> {
        let key = super::models::field_string(value)?;
        let suffix = redact::suffix(&mut self.state, &key);
        if suffix == 0 { return Ok(value); }
        let name = redact::numbered_name(&key, suffix);
        let units: Vec<_> = name.chars().map(|c| c as u16).collect();
        js_units(value.value().env, &units)
    }
}

#[napi]
pub struct ProviderWalk {
    state: redact::Walk,
}

#[napi]
impl ProviderWalk {
    #[napi(constructor)]
    pub fn new() -> Self { Self { state: redact::walk() } }

    #[napi]
    pub fn enter(&mut self, json: bool, depth: f64) -> f64 {
        redact::enter(&mut self.state, json, depth) as f64
    }
}

#[napi]
pub fn diagnostic_rows(rows: Unknown<'_>, ids: Vec<String>) -> Result<()> {
    with_output(rows, |out| kernel::diagnostic_rows(out, &ids))
}

#[napi]
pub fn provider_literals<'a>(text: Unknown<'a>, forms: Vec<Unknown<'a>>, failures: Vec<Int32Array>,
    mark: Unknown<'a>) -> Result<Unknown<'a>> {
    let mut packed = Vec::new();
    let mut ends = Vec::with_capacity(forms.len());
    let mut tables = Vec::new();
    for (form, failure) in forms.into_iter().zip(failures) {
        packed.extend(units(form)?);
        ends.push(packed.len() as i64);
        tables.extend(failure.iter().copied().map(i64::from));
    }
    let result = redact::literals(&units(text)?, &packed, &ends, &tables, &units(mark)?);
    replaced(&result).map_or(Ok(text), |units| js_units(text.value().env, units))
}
