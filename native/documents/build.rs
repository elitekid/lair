use std::{env, fs, path::PathBuf, process::Command};
fn main() {
    napi_build::setup();
    if env::var("CARGO_CFG_TARGET_OS").unwrap() == "macos" {
        println!("cargo:rustc-cdylib-link-arg=-Wl,-install_name,@rpath/documents.node");
    }
    for var in ["PRUV_ROOT", "PRUVC"] {
        println!("cargo:rerun-if-env-changed={var}");
    }
    let packages = PathBuf::from(env::var_os("PRUV_ROOT").unwrap()).join("pkgs");
    let pkg = packages.join("documents");
    let compiler = env::var("PRUVC").unwrap();
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let source = out.join("documents");
    fs::create_dir_all(source.join("zipfmt")).unwrap();
    let adapter = packages.join("json/adapter/src/lib.rs");
    println!("cargo:rerun-if-changed={compiler}");
    println!("cargo:rerun-if-changed={}", pkg.display());
    println!("cargo:rerun-if-changed={}", adapter.display());
    println!("cargo:rerun-if-changed=../bm25/index.pruv");
    println!("cargo:rerun-if-changed=index.pruv");
    println!("cargo:rerun-if-changed=pdf-dictionary.pruv");
    println!("cargo:rerun-if-changed=pdf-flate.pruv");
    println!("cargo:rerun-if-changed=pdf-images.pruv");
    println!("cargo:rerun-if-changed=pdf-dct.pruv");
    println!("cargo:rerun-if-changed=pdf-fax.pruv");
    println!("cargo:rerun-if-changed=pdf-jbig2.pruv");
    println!("cargo:rerun-if-changed=pdf-jpx.pruv");
    println!("cargo:rerun-if-changed=pdf-encoding.pruv");
    println!("cargo:rerun-if-changed=pdf-cmap.pruv");
    println!("cargo:rerun-if-changed=pdf-fonts.pruv");
    println!("cargo:rerun-if-changed=pdf-text.pruv");
    println!("cargo:rerun-if-changed=pdf-reader.pruv");
    println!("cargo:rerun-if-changed=pdf-standard.pruv");
    println!("cargo:rerun-if-changed=pdf-recovery.pruv");
    println!("cargo:rerun-if-changed=pdf-annot.pruv");
    println!("cargo:rerun-if-changed=pdf-bidi.pruv");
    println!("cargo:rerun-if-changed=pdf-type1.pruv");
    println!("cargo:rerun-if-changed=word-runs.pruv");
    println!("cargo:rerun-if-changed=archive-policy.pruv");
    println!("cargo:rerun-if-changed=extract-policy.pruv");
    println!("cargo:rerun-if-changed=office-zip.pruv");
    println!("cargo:rerun-if-changed=sheet-book.pruv");
    println!("cargo:rerun-if-changed=sheet-csv.pruv");
    println!("cargo:rerun-if-changed=word-html.pruv");
    println!("cargo:rerun-if-changed=csv-charset.pruv");
    for file in fs::read_dir(&pkg).unwrap() {
        let e = file.unwrap();
        if e.file_type().unwrap().is_file() {
            fs::copy(e.path(), source.join(e.file_name())).unwrap();
        }
    }
    fs::copy(pkg.join("zipfmt/records.pruv"), source.join("zipfmt/records.pruv")).unwrap();
    fs::copy("../bm25/index.pruv", source.join("bm25.pruv")).unwrap();
    let checksum = packages.join("flate/checksum.pruv");
    println!("cargo:rerun-if-changed={}", checksum.display());
    fs::copy(&checksum, source.join("checksum.pruv")).unwrap();
    // The separate native/ocr addon that loads Tesseract builds the OCR entry point (mod ocr).
    let package = fs::read_to_string(pkg.join("root.pruv")).unwrap().replace("\r\n", "\n").replacen("mod ocr;\n", "", 1);
    let entry = fs::read_to_string("index.pruv").unwrap();
    let dictionary = fs::read_to_string("pdf-dictionary.pruv").unwrap();
    let flate = fs::read_to_string("pdf-flate.pruv").unwrap();
    let dct = fs::read_to_string("pdf-dct.pruv").unwrap();
    let fax = fs::read_to_string("pdf-fax.pruv").unwrap();
    let jbig2 = fs::read_to_string("pdf-jbig2.pruv").unwrap();
    let jpx = fs::read_to_string("pdf-jpx.pruv").unwrap();
    let images = fs::read_to_string("pdf-images.pruv").unwrap();
    println!("cargo:rerun-if-changed=adobe-cmaps.bin");
    // Generate the name dispatch from the very same directory as the lookup tables.
    let data = include_bytes!("adobe-cmaps.bin");
    let mut names = String::new();
    for i in 0..u16::from_le_bytes([data[0], data[1]]) as usize {
        let pos = 2 + 44 * i;
        let name = std::str::from_utf8(&data[pos..pos+32]).unwrap().trim_end_matches('\0');
        assert!(name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.' || b == b'_'));
        names.push_str(&format!("  if pdf_dict_name(b,at,end,\"{name}\") {{ return {}; }}\n", pos+32));
    }
    let encoding = fs::read_to_string("pdf-encoding.pruv").unwrap().replace("  // ADOBE_NAMES", &names);
    let cmap = fs::read_to_string("pdf-cmap.pruv").unwrap();
    let fonts = fs::read_to_string("pdf-fonts.pruv").unwrap();
    let text = fs::read_to_string("pdf-text.pruv").unwrap();
    let reader = fs::read_to_string("pdf-reader.pruv").unwrap();
    let standard = fs::read_to_string("pdf-standard.pruv").unwrap();
    let recovery = fs::read_to_string("pdf-recovery.pruv").unwrap();
    let annot = fs::read_to_string("pdf-annot.pruv").unwrap();
    let bidi = fs::read_to_string("pdf-bidi.pruv").unwrap();
    let type1 = fs::read_to_string("pdf-type1.pruv").unwrap();
    let word = fs::read_to_string("word-runs.pruv").unwrap();
    let archive = fs::read_to_string("archive-policy.pruv").unwrap();
    let extract = fs::read_to_string("extract-policy.pruv").unwrap();
    let office = fs::read_to_string("office-zip.pruv").unwrap();
    let book = fs::read_to_string("sheet-book.pruv").unwrap();
    let csv = fs::read_to_string("sheet-csv.pruv").unwrap();
    let word_html = fs::read_to_string("word-html.pruv").unwrap();
    let charset = fs::read_to_string("csv-charset.pruv").unwrap();
    fs::write(
        source.join("root.pruv"),
        format!("mod bm25;\nmod checksum;\n{package}\n{entry}\n{dictionary}\n{flate}\n{images}\n{dct}\n{fax}\n{jbig2}\n{jpx}\n{encoding}\n{cmap}\n{fonts}\n{text}\n{reader}\n{standard}\n{recovery}\n{annot}\n{bidi}\n{type1}\n{word}\n{archive}\n{extract}\n{office}\n{book}\n{csv}\n{word_html}\n{charset}"),
    )
    .unwrap();
    fs::copy(&adapter, out.join("poll.rs")).unwrap();
    let lib = out.join("libpruv_str.rlib");
    assert!(Command::new(env::var_os("RUSTC").unwrap())
        .args([
            "--edition=2021",
            "--crate-name",
            "pruv_str",
            "--crate-type",
            "rlib"
        ])
        .arg(&adapter)
        .arg("-o")
        .arg(&lib)
        .status()
        .unwrap()
        .success());
    let cache = env::var_os("LAIR_PRUV_CACHE").map(PathBuf::from).unwrap_or_default();
    assert!(Command::new(compiler)
        .current_dir(source)
        .arg("--rust-extern")
        .arg(format!("pruv_str={}", lib.display()))
        .args(["root.pruv", "--manifest", "pruv.json", "--emit", "rs", "-o"])
        .arg(out.join("generated.rs"))
        .arg("--proof-cache")
        .arg(cache.join("proofs"))
        .arg("--module-cache")
        .arg(cache.join("modules"))
        .status()
        .unwrap()
        .success());
}
