extern crate self as pruv_str;
include!(concat!(env!("OUT_DIR"), "/bridges.rs"));
pub use strings::*;
#[allow(warnings)]
mod generated {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}
