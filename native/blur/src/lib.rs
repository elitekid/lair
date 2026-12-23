use napi::{bindgen_prelude::Uint8ArraySlice, Error, Result};
use napi_derive::napi;

#[allow(warnings)]
mod generated {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}

// pruvc --emit napi does not yet accept inout [u8]. Borrow only for this synchronous call.
#[napi]
pub fn blur(mut pixels: Uint8ArraySlice<'_>, width: u32, height: u32, sigma: u32, jpeg: bool) -> Result<bool> {
    if !(1..=1600).contains(&width)
        || !(1..=1600).contains(&height)
        || sigma > 24
        || pixels.len() != (4 * width * height) as usize
    {
        return Err(Error::from_reason("Invalid blur input"));
    }
    // SAFETY: The worker owns this transferred ArrayBuffer exclusively. There are no
    // JS callbacks during the borrow and the result is transferred only after return.
    let bytes = unsafe { pixels.as_mut() };
    Ok(generated::blur(bytes, width.into(), height.into(), sigma.into(), jpeg))
}
