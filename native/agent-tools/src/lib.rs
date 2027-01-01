extern crate self as pruv_crypto;
extern crate self as pruv_fs;
extern crate self as pruv_str;
extern crate self as pruv_text;
include!(concat!(env!("OUT_DIR"), "/bridges.rs"));
// Generated bridge/fs path code calls path_host::path at the crate root.
extern crate self as path_host;
mod path {
    pub(crate) use crate::filesystem::*;
}
// bridge/fs realpath_generated.rs calls these at the crate root. `refuse` is private there; an invalid access
// mode is its public way in.
pub(crate) use filesystem::{access, readlink};
pub(crate) fn refuse(err: &mut i64) {
    filesystem::access("", -1, err);
}
pub use crypto::{Sha256, sha256_begin, sha256_finish, sha256_update};
pub use filesystem::{
    Cancel, Entry, Info, WriteFile, share_cancel, basename, cancelled, close_write, create_new_mode, dirname, interrupted,
    is_windows, join, last_os_error, lstat, mkdir_mode, new_cancel, open_read, pread_into, read_next, readdir, realpath,
    rename_replace, resolve, stat, temp_suffix, write_all,
};
pub use strings::{utf8_error_at, utf8_to_string};
pub use unicode::{UrlSpans, js_number_to_string, lowercase, nfc, nfc_same, url_parse};
// resolve() of a path that names its drive or server in full. An error reads as empty.
pub fn resolve_full(path: &str) -> String {
    let mut err = 0;
    let out = filesystem::resolve(true, "", path, &mut err);
    if err == 0 { out } else { String::new() }
}
#[allow(warnings)]
mod generated {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}
