#[cfg(unix)]
extern crate self as lair_server;
// The ct package names its compare after the Pruv crypto bridge.
#[cfg(unix)]
extern crate self as pruv_crypto;
#[cfg(unix)]
pub fn bytes_equal_ct(a: &[u8], b: &[u8]) -> bool {
    use subtle::ConstantTimeEq;
    a.ct_eq(b).into()
}
#[cfg(unix)]
pub mod host;

#[cfg(unix)]
#[allow(non_upper_case_globals, unused_parens, unused_unsafe)]
mod generated {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}

#[cfg(unix)]
fn main() {
    generated::main();
}

#[cfg(windows)]
fn main() {
    // The TypeScript host cannot run on Windows either: its data lock needs a Unix user id. Answer in the same shape.
    eprintln!("{{\n  \"ok\": false,\n  \"kind\": \"permission\",\n  \"error\": \"Unix 사용자 정보를 확인할 수 없습니다.\"\n}}");
    std::process::exit(1);
}
