extern crate self as pruv_host;
include!(concat!(env!("OUT_DIR"), "/bridges.rs"));
pub use host::{LocalZone, local_zone, offset_minutes, release_zone};
#[allow(warnings)]
mod generated {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}
