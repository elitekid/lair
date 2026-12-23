use napi::{
    bindgen_prelude::{Either, Float64Array, JsObjectValue, JsValue, Object, Uint8Array, Unknown, ValueType},
    check_status, sys, Result,
};
use napi_derive::napi;
use std::ptr;

#[allow(warnings)]
mod kernel {
    include!(concat!(env!("OUT_DIR"), "/models.rs"));
}

fn identical(a: Unknown<'_>, b: Unknown<'_>) -> Result<bool> {
    let mut same = false;
    // Both handles refer to JS values from the same synchronous call. Compare strings directly in JS too.
    check_status!(unsafe {
        sys::napi_strict_equals(a.value().env, a.raw(), b.raw(), &mut same)
    })?;
    Ok(same)
}

// Skip repeated is_array checks for enumeration results and previously verified arrays.
fn array_length(array: Object<'_>) -> Result<u32> {
    let mut len = 0;
    check_status!(unsafe {
        sys::napi_get_array_length(array.value().env, array.raw(), &mut len)
    })?;
    Ok(len)
}

const BATCH: u32 = 64;

struct KeyScope(sys::napi_env, sys::napi_escapable_handle_scope);

impl KeyScope {
    fn open(env: sys::napi_env) -> Result<Self> {
        let mut raw = ptr::null_mut();
        check_status!(unsafe { sys::napi_open_escapable_handle_scope(env, &mut raw) })?;
        Ok(Self(env, raw))
    }
}

impl Drop for KeyScope {
    fn drop(&mut self) {
        unsafe { sys::napi_close_escapable_handle_scope(self.0, self.1) };
    }
}

#[napi]
pub fn account_use_counts(mut bytes: Uint8Array, rows: u32, codes: u32) -> u32 {
    kernel::account_counts(unsafe { bytes.as_mut() }, rows.into(), codes.into()) as u32
}

#[napi]
pub fn same_models(a: Unknown<'_>, b: Unknown<'_>, previous: u32, count: u32) -> Result<bool> {
    Ok(kernel::same_models(previous.into(), count.into(), identical(a, b)?))
}

#[napi(object)]
pub struct AccountLines {
    pub names: Vec<String>,
    pub counts: Float64Array,
}

#[napi]
pub fn account_dictionary(
    mut bytes: Uint8Array, rows: u32, codes: u32, start: u32, end: u32,
) -> Result<Either<u32, AccountLines>> {
    let data: &mut [u8] = unsafe { bytes.as_mut() };
    let (table, names) = data.get_mut(..end as usize)
        .and_then(|part| part.split_at_mut_checked(start as usize))
        .ok_or_else(|| napi::Error::from_reason("invalid account dictionary span"))?;
    let result = kernel::account_dictionary(table, rows.into(), codes.into(), names);
    Ok(match u32::try_from(result.size) {
        Ok(count) => Either::A(count),
        Err(_) => Either::B(AccountLines {
            names: result.names,
            counts: Float64Array::new(result.counts),
        }),
    })
}

#[napi]
pub fn provider_response(mut bytes: Uint8Array, length: u32, maximum: u32) -> Result<i32> {
    let data: &mut [u8] = unsafe { bytes.as_mut() };
    let (body, output) = data.split_at_mut_checked(length as usize)
        .ok_or_else(|| napi::Error::from_reason("invalid provider response length"))?;
    Ok(kernel::provider_response(body, output, maximum.into()) as i32)
}

#[napi]
pub fn local_slots(names: Vec<String>, mut positions: Float64Array) {
    kernel::local_slots(&names, unsafe { positions.as_mut() });
}

#[napi]
pub struct CodexChildKeys {
    state: kernel::ChildKeys,
}

#[napi]
impl CodexChildKeys {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self { state: kernel::child_keys() }
    }

    #[napi]
    pub fn slots(&mut self, fresh: Vec<String>, mut data: Float64Array) -> u32 {
        kernel::child_slots(&mut self.state, &fresh, unsafe { data.as_mut() }) as u32
    }
}

fn provider_rows(rows: Object<'_>) -> Result<Vec<String>> {
    let count = array_length(rows)?;
    let mut names = Vec::new();
    let mut scope = None;
    for index in 0..count {
        if count > BATCH && index % BATCH == 0 {
            drop(scope.take());
            scope = Some(KeyScope::open(rows.value().env)?);
        }
        let value = rows.get_element::<Unknown>(index)?;
        names.push(match value.get_type()? {
            ValueType::String => unsafe { value.cast::<String>() }?,
            _ => String::new(),
        });
    }
    drop(scope);
    Ok(names)
}

#[napi]
pub fn provider_model_error(rows: Object<'_>) -> Result<i32> {
    let ids = provider_rows(rows)?;
    Ok(kernel::provider_error(&ids) as i32)
}

#[napi]
pub fn view_table() -> Vec<u32> {
    kernel::view_table().into_iter().map(|v| v as u32).collect()
}

#[napi]
pub fn update_table() -> Vec<u32> {
    kernel::update_table().into_iter().map(|v| v as u32).collect()
}
