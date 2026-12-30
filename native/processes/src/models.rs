use napi::{
    bindgen_prelude::{Either, Float64Array, JsObjectValue, JsValue, Object, Uint8Array, Unknown, ValueType},
    check_status, sys, Env, Result,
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

fn object_value(value: Unknown<'_>) -> Result<Option<Object<'_>>> {
    match value.get_type()? {
        ValueType::Object => unsafe { value.cast::<Object>() }.map(Some),
        _ => Ok(None),
    }
}

fn string_field(object: &Object<'_>, name: &str) -> Result<bool> {
    match object.get::<Unknown>(name)? {
        Some(value) => Ok(value.get_type()? == ValueType::String),
        None => Ok(false),
    }
}

// Project JS types only. Model arrays, their elements and string fields stay in JS.
fn model_types(row: &Object<'_>, types: &mut Vec<u8>) -> Result<bool> {
    let Some(models) = row.get::<Unknown>("models")? else { return Ok(false) };
    let mut array = false;
    check_status!(unsafe { sys::napi_is_array(models.value().env, models.raw(), &mut array) })?;
    if !array { return Ok(false); }
    let models = unsafe { models.cast::<Object>() }?;
    let count = array_length(models)?;
    let mut scope = None;
    for index in 0..count {
        if count > BATCH && index % BATCH == 0 {
            drop(scope.take());
            scope = Some(KeyScope::open(models.value().env)?);
        }
        let item = object_value(models.get_element::<Unknown>(index)?)?;
        if let Some(item) = item {
            types.extend([1, string_field(&item, "id")? as u8, string_field(&item, "label")? as u8]);
        } else {
            types.extend([0, 0, 0]);
        }
    }
    drop(scope);
    Ok(array)
}

#[napi]
pub fn saved_model_rows(keys: Vec<Unknown<'_>>, values: Vec<Unknown<'_>>, accounts: Vec<Unknown<'_>>) -> Result<Vec<i32>> {
    let keys = keys.into_iter().map(field_string).collect::<Result<Vec<_>>>()?;
    let accounts = accounts.into_iter().map(field_string).collect::<Result<Vec<_>>>()?;
    let mut actions = kernel::saved_model_plan(&keys, &accounts);
    let mut types = Vec::new();
    for (action, value) in actions.iter_mut().zip(values) {
        if *action < 0 { continue; }
        let row = object_value(value)?;
        types.clear();
        let (array, version) = match &row {
            Some(row) => (model_types(row, &mut types)?, string_field(row, "version")?),
            None => (false, false),
        };
        *action = kernel::saved_model_row(row.is_some(), array, &types, version);
    }
    Ok(actions.into_iter().map(|action| action as i32).collect())
}

#[napi]
pub fn forgotten_model_keys(keys: Vec<Unknown<'_>>, account: Unknown<'_>) -> Result<Vec<u32>> {
    let keys = keys.into_iter().map(field_string).collect::<Result<Vec<_>>>()?;
    Ok(kernel::forgotten_model_keys(&keys, &field_string(account)?).into_iter().map(|i| i as u32).collect())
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

#[napi]
pub fn provider_url(raw: Unknown<'_>, maximum: u32, parsed: Vec<String>, local: bool) -> Result<String> {
    Ok(kernel::provider_url(&super::usage::units(raw)?, maximum.into(), &parsed, local))
}

#[napi]
pub fn provider_config(engine: String, kind: String, need: i32, addressed: bool, count: u32, auth: String, api: String) -> i32 {
    kernel::provider_config(&engine, &kind, need.into(), addressed, count.into(), &auth, &api) as i32
}

#[napi]
pub fn provider_keys(ids: Vec<String>, old_ids: Vec<String>, values: Vec<Unknown<'_>>, cols: Float64Array,
    maximum: u32, extra: bool) -> Result<Vec<u32>> {
    let mut packed = Vec::new();
    let mut ends = Vec::with_capacity(values.len());
    for value in values {
        packed.extend(super::usage::units(value)?);
        ends.push(packed.len() as i64);
    }
    Ok(kernel::provider_keys(&ids, &old_ids, &packed, &ends, &cols, maximum.into(), extra)
        .into_iter().map(|v| v as u32).collect())
}

// One scalar per JS code unit for string assembly. No input unit can
// collide with the supplementary range used to transport surrogates.
pub(super) fn field_string(value: Unknown<'_>) -> Result<String> {
    Ok(encode_field(&super::usage::units(value)?))
}

pub(super) fn encode_field(input: &[u16]) -> String {
    input.iter().copied().map(|u| {
        char::from_u32(u.into()).unwrap_or_else(|| char::from_u32(0x10000 + u as u32).unwrap())
    }).collect()
}

#[napi]
pub fn provider_launch<'a>(env: &'a Env, engine: String, kind: String, values: Vec<Unknown<'a>>,
    request: bool, has_key: bool) -> Result<Vec<Unknown<'a>>> {
    let fields = values.into_iter().map(field_string).collect::<Result<Vec<_>>>()?;
    kernel::provider_launch(&engine, &kind, &fields, request, has_key).into_iter().map(|s| {
        let units: Vec<_> = s.chars().map(|c| c as u16).collect();
        super::usage::js_units(env.raw(), &units)
    }).collect()
}

#[napi]
pub fn response_policy(status: f64, ok: bool) -> i32 {
    kernel::response_policy(status, ok) as i32
}
