use std::{env, fs, path::PathBuf, process::Command};

fn source(path: &str) -> String {
    println!("cargo:rerun-if-changed={path}");
    fs::read_to_string(path).unwrap().replace("\r\n", "\n")
}

// The processes sources are fragments of a single module. Reuse selected
// functions without the Electron bindings.
fn helpers(root: &mut String, file: &str, names: &str) {
    let text = source(&format!("../../processes/{file}.pruv"));
    for name in names.split_whitespace() {
        let start = text
            .find(&format!("\nfn {name}("))
            .unwrap_or_else(|| panic!("{name}"));
        for line in text[start + 1..].lines() {
            root.push_str(line);
            root.push('\n');
            if line == "}" || (line.starts_with("fn ") && line.ends_with('}')) {
                break;
            }
        }
    }
}

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").unwrap() == "windows" {
        return;
    }
    for var in ["PRUVC", "PRUV_ROOT", "LAIR_PRUV_CACHE"] {
        println!("cargo:rerun-if-env-changed={var}");
    }
    let path = |name| PathBuf::from(env::var_os(name).unwrap());
    let out = path("OUT_DIR");
    let root = path("PRUV_ROOT");
    let cache = path("LAIR_PRUV_CACHE");
    let mut deps = Vec::new();
    for name in ["json", "lex", "parse", "access", "jstr", "sys", "wire"] {
        let base = if matches!(name, "sys" | "wire") {
            "pkgs"
        } else {
            "pkgs/json/lib"
        };
        let dir = format!("{base}/{name}");
        println!("cargo:rerun-if-changed={}", root.join(&dir).display());
        fs::create_dir_all(out.join(&dir)).unwrap();
        for file in ["pruv.json".to_string(), format!("{name}.pruv")] {
            fs::copy(root.join(&dir).join(&file), out.join(&dir).join(file)).unwrap();
        }
        deps.push(format!(r#""{name}":{{"path":"{dir}","version":"0.1"}}"#));
    }
    let manifest = out.join("pruv.json");
    fs::write(
        &manifest,
        format!(
            r#"{{"name":"server","version":"0.1.0","root":"main.pruv","dependencies":{{{}}}}}"#,
            deps.join(",")
        ),
    )
    .unwrap();
    fs::write(out.join("os.pruv"), source("../../processes/os.pruv")).unwrap();
    let mut code = source("../main.pruv");
    for file in ["config", "files", "lock", "metadata", "web-static", "manage"] {
        code.push_str(&source(&format!("../{file}.pruv")));
    }
    // Keep the wire limits and action list tied to the management client.
    let protocol = source("../../../src/server/data-life.ts");
    let value = |key: &str| {
        let prefix = format!("const {key} = ");
        protocol
            .lines()
            .find_map(|line| line.strip_prefix(&prefix))
            .unwrap()
            .strip_suffix(';')
            .unwrap()
    };
    for name in ["MAX_LINE", "REQUEST_TIMEOUT_MS", "FLUSH_TIMEOUT_MS"] {
        let expr = value(name).replace('_', "");
        code.push_str(&format!("const {name}: i64 = {expr};\n"));
    }
    let actions = value("ALLOWED")
        .strip_prefix("new Set([")
        .unwrap()
        .strip_suffix("])")
        .unwrap();
    code.push_str("fn allowed_action(action: str) -> bool {\n");
    for item in actions.split(',') {
        let name = item
            .trim()
            .strip_prefix('\'')
            .unwrap()
            .strip_suffix('\'')
            .unwrap();
        code.push_str(&format!("  if action == {name:?} {{ return true; }}\n"));
    }
    code.push_str("  return false;\n}\n");
    for (file, names) in [
        (
            "setup",
            "es_text es_json es_add es_digit es_octet es_space es_span",
        ),
        (
            "sources",
            "so_skip_spaces so_trimmed so_cat so_wrap so_number so_value so_add",
        ),
        (
            "registry",
            "rg_field rg_kind rg_add rg_copy rg_quote rg_raw rg_exists",
        ),
        (
            "push",
            "ps_eq ps_put ps_quote ps_append ps_number ps_errno ps_reason ps_key ps_num",
        ),
        ("ssh_host", "sh_lower sh_narrow sh_units_of sh_text_of"),
        ("ssh_guest", "sh_is_uuid"),
        ("phone_json", "phone_write phone_next phone_end phone_truth"),
        ("phone_state", "pe_pad pe_iso pe_calendar"),
        ("phone_view", "pv_number"),
        ("locates", "lo_bin_order"),
        ("tailscale", "ts_field ts_truth ts_values"),
        ("homes", "ho_add ho_escape ho_string"),
        ("desktop_preferences", "dp_members"),
        ("desktop_host", "hs_bom"),
    ] {
        helpers(&mut code, file, names);
    }
    let settings = source("../../processes/server_settings.pruv");
    code.push_str(
        &settings
            [settings.find("fn sa_position(").unwrap()..settings.find("fn sa_server(").unwrap()],
    );
    fs::write(out.join("main.pruv"), code).unwrap();

    let mut cmd = Command::new(path("PRUVC"));
    cmd.arg(out.join("main.pruv"))
        .arg("--manifest")
        .arg(manifest)
        .arg("--proof-cache")
        .arg(cache.join("proofs"))
        .arg("--module-cache")
        .arg(cache.join("modules"))
        .args(["--emit", "rs", "-o"])
        .arg(out.join("generated.rs"));
    for (name, file) in [
        ("pruv_fs", root.join("bridge/fs/src/lib.rs")),
        ("pruv_host", root.join("bridge/host/src/lib.rs")),
        ("pruv_sqlite", root.join("bridge/sqlite/src/lib.rs")),
        ("pruv_str", root.join("pkgs/json/adapter/src/lib.rs")),
        (
            "lair_server",
            path("CARGO_MANIFEST_DIR").join("src/main.rs"),
        ),
    ] {
        println!(
            "cargo:rerun-if-changed={}",
            file.parent().unwrap().display()
        );
        cmd.arg("--rust-extern")
            .arg(format!("{name}={}", file.display()));
    }
    assert!(cmd.status().unwrap().success());
}
