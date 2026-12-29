use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    napi_build::setup();
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let cache = env::var_os("LAIR_PRUV_CACHE").map(PathBuf::from).unwrap_or_else(|| out.clone());
    let compiler = env::var("PRUVC").unwrap();
    println!("cargo:rerun-if-env-changed=PRUVC");
    println!("cargo:rerun-if-changed={compiler}");
    if env::var("CARGO_CFG_TARGET_OS").unwrap() == "macos" {
        println!("cargo:rustc-cdylib-link-arg=-Wl,-install_name,@rpath/computer_judge.node");
    }

    // The shared build script only selects opaque states for known module names.
    let mut source = String::new();
    for path in ["index.pruv", "outline.pruv", "pixels.pruv", "settled.pruv"] {
        println!("cargo:rerun-if-changed={path}");
        source.push_str(&fs::read_to_string(path).unwrap());
        source.push('\n');
    }
    let input = out.join("computer_judge.pruv");
    fs::write(&input, source).unwrap();
    let status = Command::new(compiler)
        .arg("--proof-cache").arg(cache.join("proofs"))
        .arg("--module-cache").arg(cache.join("modules"))
        .arg(input)
        .args(["--emit", "napi", "--napi-state", "Settling", "-o"])
        .arg(out.join("generated.rs"))
        .status().expect("run pruvc");
    assert!(status.success(), "pruvc: {status}");
}
