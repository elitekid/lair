#[cfg(unix)]
extern crate self as lair_server;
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
    eprintln!("Windows에서는 Lair server host를 실행할 수 없습니다.");
    std::process::exit(1);
}
