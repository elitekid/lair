use std::{env, fs, path::PathBuf, process::Command};

#[path = "../../door_tables.rs"]
mod door_tables;
#[path = "../../tailscale_tables.rs"]
mod tailscale_tables;

fn source(path: &str) -> String {
    println!("cargo:rerun-if-changed={path}");
    fs::read_to_string(path).unwrap().replace("\r\n", "\n")
}

// Share the static allowlist and browser policies with the TypeScript host.
fn web_tables(code: &mut String) {
    let web = source("../../../src/remote/web-static.ts");
    for name in ["WEB_PUBLIC_STATIC_KEYS", "BLOCKED_KEYS", "COMPRESSIBLE_EXTS"] {
        let start = format!("const {name} = new Set([");
        let (items, _) = web.split_once(&start).unwrap().1.split_once("]);").unwrap();
        let mut words = Vec::new();
        for item in items.split(',') {
            let (word, rest) = door_tables::literal(item);
            assert!(rest.is_empty() && !word.is_empty() && !word.contains(char::is_whitespace));
            words.push(word);
        }
        code.push_str(&format!(
            "fn ws_{}() -> String ! alloc {{ return rg_copy({:?}); }}\n",
            name.to_ascii_lowercase(), words.join(" ")
        ));
    }
    for name in ["REGISTRATION_HTML_CSP", "WORK_HTML_CSP", "INLINE_CSP"] {
        let start = format!("const {name} = ");
        let (policy, tail) = door_tables::literal(web.split_once(&start).unwrap().1);
        assert!(tail.starts_with(';'));
        code.push_str(&format!(
            "fn ws_{}() -> String ! alloc {{ return rg_copy({policy:?}); }}\n",
            name.to_ascii_lowercase()
        ));
    }
}

// The wording and message keys for an account that cannot be read.
fn owner_tables(code: &mut String) {
    let cli = source("../../../src/remote/tailscale-cli.ts");
    let (_, table) = cli.split_once("const OWNER_UNKNOWN = {").unwrap();
    let (table, _) = table.split_once("} satisfies").unwrap();
    let mut texts = String::new();
    let mut keys = String::new();
    for row in table.lines().filter(|row| !row.trim().is_empty()) {
        let (name, rest) = row.trim().split_once(": { unknown: ").unwrap();
        let (text, rest) = door_tables::literal(rest);
        let (key, _) = door_tables::literal(rest.strip_prefix(", unknownI18n: wire(").unwrap());
        texts.push_str(&format!("  if code == {name:?} {{ return rg_copy({text:?}); }}\n"));
        keys.push_str(&format!("  if code == {name:?} {{ return rg_copy({key:?}); }}\n"));
    }
    for (function, rows) in [("ts_owner_text", texts), ("ts_owner_key", keys)] {
        code.push_str(&format!(
            "fn {function}(code: str) -> String ! alloc {{\n{rows}  return string_new();\n}}\n"
        ));
    }
}

// The processes sources are fragments of a single module. Reuse selected
// functions without the Electron bindings.
fn helpers(root: &mut String, file: &str, names: &str) {
    let text = source(&format!("../../processes/{file}.pruv"));
    for name in names.split_whitespace() {
        let start = text
            .find(&format!("\nfn {name}("))
            .or_else(|| text.find(&format!("\npub fn {name}(")))
            .unwrap_or_else(|| panic!("{name}"));
        for line in text[start + 1..].lines() {
            root.push_str(line);
            root.push('\n');
            if line == "}" || ((line.starts_with("fn ") || line.starts_with("pub fn ")) && line.ends_with('}')) {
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
    for name in ["json", "lex", "parse", "access", "jstr", "digest", "ct", "sys", "wire", "http1", "flate"] {
        let base = if matches!(name, "sys" | "wire" | "digest" | "ct" | "http1" | "flate") {
            "pkgs"
        } else {
            "pkgs/json/lib"
        };
        let dir = format!("{base}/{name}");
        println!("cargo:rerun-if-changed={}", root.join(&dir).display());
        fs::create_dir_all(out.join(&dir)).unwrap();
        // A package may span several modules, so take every source next to its manifest.
        for entry in fs::read_dir(root.join(&dir)).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|ext| ext == "pruv") || path.ends_with("pruv.json") {
                fs::copy(&path, out.join(&dir).join(path.file_name().unwrap())).unwrap();
            }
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
    for file in ["config", "files", "lock", "metadata", "web-static", "web-http", "manage", "door-host", "owner-probe",
        "url-path", "http", "http-wait"] {
        code.push_str(&source(&format!("../{file}.pruv")));
    }
    web_tables(&mut code);
    owner_tables(&mut code);
    // The TypeScript host's limit on a request body.
    let runtime = source("../../../src/remote/runtime.ts");
    let limit = runtime
        .lines()
        .find_map(|line| line.strip_prefix("const MAX_BODY = "))
        .unwrap()
        .strip_suffix(';')
        .unwrap();
    code.push_str(&format!("const HTTP_BODY_MAX: i64 = {limit};\n"));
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
            "sources",
            "so_skip_spaces so_trimmed so_cat so_wrap so_number so_value so_add so_find so_before so_alpha",
        ),
        (
            "push",
            "ps_eq ps_put ps_quote ps_append ps_number ps_errno ps_reason ps_key ps_num ps_raw ps_sep ps_obj ps_raw_owned ps_prop ps_in ps_length ps_hex ps_strings ps_contains ps_field ps_int ps_inc ps_true ps_truthy ps_file_error",
        ),
        ("ssh_host", "sh_lower sh_narrow sh_units_of sh_text_of"),
        ("ssh_guest", "sh_is_uuid"),
        ("phone_json", "phone_write phone_next phone_end phone_truth phone_units phone_decode phone_quote phone_hex phone_is"),
        ("phone_state", "pe_pad pe_iso pe_calendar pe_add pe_empty pe_text pe_num pe_map pe_int pe_true"),
        ("phone_view", "pv_number"),
        ("locates", "lo_bin_order"),
        ("tailscale", "ts_field ts_truth ts_values ts_decimal ts_string ts_true ts_origin ts_bool ts_number_key ts_integer \
            ts_binary ts_prop ts_args ts_arg ts_status_args ts_object ts_query_failure ts_answer ts_candidates ts_login \
            ts_peer_name ts_peer_tags ts_same_user ts_keys"),
        ("homes", "ho_add ho_escape ho_string ho_read_config ho_missing"),
        ("desktop_preferences", "dp_members"),
        ("desktop_host", "hs_bom"),
        ("server_settings", "sa_syntax sa_skip sa_position sa_quoted sa_number_token sa_word sa_token sa_end sa_unit sa_hex sa_digits"),
        ("phone_text", "phone_append phone_space phone_literal"),
        ("installs", "in_put in_units"),
    ] {
        helpers(&mut code, file, names);
    }
    // The door and the settings reader are the sources the processes module compiles.
    for file in [
        "setup",
        "../uv-errors",
        "registry",
        "door_types",
        "door_base",
        "door_address",
        "door_registry",
        "door_auth",
        "door_state",
        "door_register",
        "door_manage",
    ] {
        // The shared error name table stays internal here, as in the processes module.
        let text = source(&format!("../../processes/{file}.pruv"));
        code.push_str(&text.replace("pub fn os_error_name", "fn os_error_name"));
        code.push('\n');
    }
    // Writing and the management commands come after this point and are not served yet.
    let settings = source("../../processes/server_settings.pruv");
    code.push_str(&settings[..settings.find("fn sa_write(").unwrap()]);
    // These two externs live in the processes library, which the server does not link.
    let code_text = code
        .replace("::lair_processes::setup_host::", "::lair_server::host::")
        .replace("::pruv_host::random_bytes", "::lair_server::host::random_bytes");
    let mut code = code_text;
    code.push_str(&tailscale_tables::generate("../../../src"));
    code.push_str(&door_tables::generate("../../../src"));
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
        ("pruv_crypto", path("CARGO_MANIFEST_DIR").join("src/main.rs")),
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
