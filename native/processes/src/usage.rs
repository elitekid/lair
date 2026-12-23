use napi::{
    bindgen_prelude::{Either, Function, JsObjectValue, JsValue, Object, ToNapiValue, Unknown, ValueType},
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
    kind: String,
    message: Unknown<'_>,
    home: String,
    row: Unknown<'_>,
    ko: Option<String>,
    en: Option<String>,
    provider: Option<Function<'_, String, String>>,
) -> Result<String> {
    let line = with_line(message, u32::MAX, |line| Ok(String::from_utf16_lossy(line)))?;
    let line = match provider {
        Some(mask) => mask.call(line)?,
        None => line,
    };
    with_output(row, |out| kernel::record_failure(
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
    parts: Either<String, Vec<String>>,
    rows: u32,
    home: String,
    language: String,
    data: Unknown<'_>,
    provider: Option<Function<'_, Vec<String>, Vec<String>>>,
) -> Result<String> {
    // Preserve empty and final fields even when receiving the JS string as UTF-8 in one call.
    let parts = match parts {
        Either::A(text) => text.split('\0').map(str::to_owned).collect(),
        Either::B(values) => values,
    };
    // JS owns the key registry. Leave the output array unborrowed during callbacks.
    let masked = match provider {
        Some(mask) => {
            let fields = with_output(data, |out| kernel::provider_parts(&parts, rows.into(), out))?;
            mask.call(fields)?
        }
        None => Vec::new(),
    };
    with_output(data, |out| kernel::diagnostic_batch(&parts, &masked, &home, rows.into(), &language, out))
}
