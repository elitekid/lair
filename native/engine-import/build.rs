use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    napi_build::setup();
    if env::var("CARGO_CFG_TARGET_OS").unwrap() == "macos" {
        println!("cargo:rustc-cdylib-link-arg=-Wl,-install_name,@rpath/engine_import.node");
    }
    println!("cargo:rerun-if-env-changed=PRUV_ROOT");
    println!("cargo:rerun-if-env-changed=PRUVC");
    println!("cargo:rerun-if-changed=index.pruv");
    let compiler = env::var("PRUVC").unwrap();
    println!("cargo:rerun-if-changed={compiler}");
    let packages = PathBuf::from(env::var_os("PRUV_ROOT").unwrap()).join("pkgs");
    let source = packages.join("engineimport");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    // Extend the public engineimport 0.5.0 package in OUT_DIR. Never mutate PRUV_ROOT.
    let root = out.join("engineimport");
    fs::create_dir_all(&root).unwrap();
    let copy = |path: &str| {
        let src = source.join(path);
        println!("cargo:rerun-if-changed={}", src.display());
        fs::copy(&src, root.join(path)).unwrap_or_else(|e| panic!("{}: {e}", src.display()));
    };
    // The package manifest reaches the shared JSON modules through ../json/lib.
    for name in ["json", "jstr", "lex", "parse", "access"] {
        let target = out.join("json/lib").join(name);
        fs::create_dir_all(&target).unwrap();
        for file in ["pruv.json".to_owned(), format!("{name}.pruv")] {
            let src = packages.join("json/lib").join(name).join(&file);
            println!("cargo:rerun-if-changed={}", src.display());
            fs::copy(&src, target.join(file)).unwrap_or_else(|e| panic!("{}: {e}", src.display()));
        }
    }
    for name in ["text", "time", "claudehead", "tailtext"] {
        fs::create_dir_all(root.join("lib").join(name)).unwrap();
        copy(&format!("lib/{name}/pruv.json"));
        let file = if matches!(name, "claudehead" | "tailtext") {
            "root"
        } else {
            name
        };
        copy(&format!("lib/{name}/{file}.pruv"));
    }
    for file in [
        "pruv.json",
        "data.pruv",
        "plan.pruv",
        "messages.pruv",
        "window.pruv",
        "exports.pruv",
        "catalog.pruv",
        "bound.pruv",
        "limits.pruv",
        "turns.pruv",
        "policy.pruv",
    ] {
        copy(file);
    }
    let entry = source.join("root.pruv");
    println!("cargo:rerun-if-changed={}", entry.display());
    let package = fs::read_to_string(entry).unwrap();
    let local = fs::read_to_string("index.pruv").unwrap();
    fs::write(
        root.join("root.pruv"),
        format!("mod board;\nmod files;\nmod rpc;\nmod scan;\nmod slots;\n{package}\n{local}"),
    )
    .unwrap();
    for name in ["board.pruv", "files.pruv", "rpc.pruv", "scan.pruv", "slots.pruv"] {
        println!("cargo:rerun-if-changed={name}");
        fs::copy(name, root.join(name)).unwrap();
    }
    println!("cargo:rerun-if-changed=src/io.rs");
    let adapter = packages.join("json/adapter/src/lib.rs");
    println!("cargo:rerun-if-changed={}", adapter.display());
    let code = fs::read_to_string(adapter).unwrap();
    fs::write(out.join("strings.rs"), &code).unwrap();
    let path = source.join("native/fs/src/path.rs");
    println!("cargo:rerun-if-changed={}", path.display());
    fs::write(
        out.join("path.rs"),
        fs::read_to_string(path).unwrap().replacen("//!", "//", 1),
    )
    .unwrap();
    // path.rs loads generated files from the same directory via mod.
    let generated = source.join("native/fs/src/path_generated.rs");
    println!("cargo:rerun-if-changed={}", generated.display());
    fs::copy(generated, out.join("path_generated.rs")).unwrap();
    let io = fs::read_to_string("src/io.rs").unwrap();
    fs::write(
        out.join("adapter.rs"),
        format!("{code}\npub mod io {{\n{io}\n}}"),
    )
    .unwrap();
    // pruvc checks the foreign signature on the build machine, even when cross-compiling.
    let lib = out.join("libpruv_str.rlib");
    let status = Command::new(env::var_os("RUSTC").unwrap())
        .args([
            "--edition=2021",
            "--crate-name",
            "pruv_str",
            "--crate-type",
            "rlib",
        ])
        .arg(out.join("adapter.rs"))
        .arg("-o")
        .arg(&lib)
        .status()
        .expect("build pruv_str");
    assert!(status.success(), "pruv_str: {status}");
    let cache = env::var_os("LAIR_PRUV_CACHE").map(PathBuf::from).unwrap_or_default();
    let status = Command::new(compiler)
        .current_dir(root)
        .arg("--rust-extern")
        .arg(format!("pruv_str={}", lib.display()))
        .args(["root.pruv", "--manifest", "pruv.json", "--emit", "rs", "-o"])
        .arg(out.join("generated.rs"))
        .arg("--proof-cache")
        .arg(cache.join("proofs"))
        .arg("--module-cache")
        .arg(cache.join("modules"))
        .status()
        .expect("run pruvc");
    assert!(status.success(), "pruvc: {status}");
}
