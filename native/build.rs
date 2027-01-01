use std::{env, path::PathBuf, process::Command};

fn main() {
    napi_build::setup();
    let module = env!("CARGO_PKG_NAME").strip_suffix("_pruv").unwrap();
    // Among modules using the engineimport adapter, only checkpoints enables these cfgs below.
    println!("cargo::rustc-check-cfg=cfg(pruv_simdutf8)");
    println!("cargo::rustc-check-cfg=cfg(pruv_simdutf)");
    println!("cargo::rustc-check-cfg=cfg(pruv_xxh3)");
    if module != "bm25" {
        generate(module);
    }
    let os = env::var("CARGO_CFG_TARGET_OS").unwrap();
    if os == "macos" {
        println!("cargo:rustc-cdylib-link-arg=-Wl,-install_name,@rpath/{module}.node");
    }
    if module == "processes" {
        let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap();
        match (os.as_str(), arch.as_str()) {
            ("macos", "aarch64") => order_processes(),
            _ => {}
        }
    }
    if module == "assets" && os == "windows" {
        // Keep the link clock out of the native file fingerprint.
        match env::var("CARGO_CFG_TARGET_ENV").unwrap().as_str() {
            "msvc" => println!("cargo:rustc-cdylib-link-arg=/Brepro"),
            "gnu" => println!("cargo:rustc-cdylib-link-arg=-Wl,--no-insert-timestamp"),
            _ => {}
        }
    }
}

fn order_processes() {
    println!("cargo:rerun-if-env-changed=PRUV_FIRST_LINK");
    let Some(first) = env::var_os("PRUV_FIRST_LINK") else {
        return;
    };
    let first = PathBuf::from(first);
    assert!(first.is_absolute(), "PRUV_FIRST_LINK must be absolute");
    let tool = PathBuf::from(env::var_os("PRUVC").unwrap()).with_file_name("pruv-order");
    let order = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("first-call.order");
    println!("cargo:rerun-if-changed={}", first.display());
    println!("cargo:rerun-if-changed={}", tool.display());
    println!("cargo:rerun-if-changed=first-call.txt");
    let entries = PathBuf::from("first-call.txt");
    // By default pruv-order arranges only the supplied Mach-O symbols.
    let status = Command::new(tool)
        .arg(first)
        .arg(entries)
        .arg("-o")
        .arg(&order)
        .status()
        .expect("run pruv-order");
    assert!(status.success(), "pruv-order: {status}");
    let symbols = std::fs::read_to_string(&order).expect("read first-call.order");
    if symbols.lines().all(|line| {
        let line = line.trim();
        line.is_empty() || line.starts_with('#')
    }) {
        panic!("pruv-order matched no symbols in PRUV_FIRST_LINK");
    }
    println!(
        "cargo:rustc-cdylib-link-arg=-Wl,-order_file,{}",
        order.display()
    );
}

// Read only integer products and arrays of string literals without executing TypeScript.
fn rating_limits(output: &std::path::Path) {
    let path = "../../src/logic/limit-now.ts";
    println!("cargo:rerun-if-changed={path}");
    let source = std::fs::read_to_string(path).unwrap();
    let initializer = |prefix: &str| {
        source
            .split_once(prefix)
            .and_then(|(_, rest)| rest.split_once(';'))
            .map(|(value, _)| value.trim())
            .expect(prefix)
    };
    let stale = initializer("export const LIMIT_STALE_MS =")
        .split('*')
        .try_fold(1_u64, |value, factor| {
            let n = factor.trim().replace('_', "").parse::<u64>().ok()?;
            value.checked_mul(n)
        })
        .expect("LIMIT_STALE_MS");
    let ids: Vec<_> = initializer("export const REQUEST_ONLY_WINDOW_IDS: readonly string[] =")
        .strip_prefix('[')
        .and_then(|list| list.strip_suffix(']'))
        .expect("REQUEST_ONLY_WINDOW_IDS")
        .trim()
        .split_terminator(',')
        .map(|item| {
            let item = item.trim();
            let quote = item.chars().next().expect("window id");
            assert!(matches!(quote, '\'' | '"'));
            let id = item[1..].strip_suffix(quote).expect("quoted window id");
            assert!(!id.contains([quote, '\\', '\r', '\n']));
            id
        })
        .collect();
    std::fs::write(
        output.with_file_name("rating_limits.rs"),
        format!(
            "const LIMIT_STALE_MS: f64 = {stale}.0;\n\
             const REQUEST_ONLY_WINDOW_IDS: &[&str] = &{ids:?};\n"
        ),
    )
    .unwrap();
}

// All pruvc calls share proof and module caches. Default to OUT_DIR when LAIR_PRUV_CACHE is unset.
fn pruvc() -> Command {
    let cache = env::var_os("LAIR_PRUV_CACHE").unwrap_or_else(|| env::var_os("OUT_DIR").unwrap());
    let cache = PathBuf::from(cache);
    let mut command = Command::new(env::var_os("PRUVC").unwrap());
    command
        .arg("--proof-cache")
        .arg(cache.join("proofs"))
        .arg("--module-cache")
        .arg(cache.join("modules"));
    command
}

fn json_manifest(out: &std::path::Path, root: &std::path::Path, names: &[&str], module: &str) -> PathBuf {
    // Mount the published JSON modules unchanged, in the folder layout of the Pruv sources. The package
    // loader resolves their sibling dependencies relative to each manifest.
    let mut dependencies = Vec::new();
    for name in names {
        // `select` is an engine import module that depends on the shared JSON package.
        let lib = match *name {
            "select" => "pkgs/engineimport/lib",
            "digest" | "ct" | "wire" => "pkgs",
            _ => "pkgs/json/lib",
        };
        let source = root.join(lib).join(name);
        println!("cargo:rerun-if-changed={}", source.display());
        let target = out.join(lib).join(name);
        std::fs::create_dir_all(&target).unwrap();
        for file in ["pruv.json".to_owned(), format!("{name}.pruv")] {
            std::fs::copy(source.join(&file), target.join(file))
                .unwrap();
        }
        dependencies.push(format!(r#""{name}":{{"path":"{lib}/{name}","version":"0.1"}}"#));
    }
    let manifest = out.join("pruv.json");
    std::fs::write(&manifest, format!(
        r#"{{"name":"{module}","version":"0.1.0","root":"{module}.pruv","dependencies":{{{}}}}}"#,
        dependencies.join(",")
    )).unwrap();
    manifest
}

// Both update and OAuth requests need the same sibling layout for pkgs/fetch.
fn fetch_packages(out: &std::path::Path, root: &std::path::Path, packages: &mut String) {
    for name in ["fetch", "http1", "flate", "tls", "brotli"] {
        let source = root.join("pkgs").join(name);
        println!("cargo:rerun-if-changed={}", source.display());
        std::fs::create_dir_all(out.join("net").join(name)).unwrap();
        for entry in std::fs::read_dir(&source).unwrap() {
            let file = entry.unwrap().file_name().into_string().unwrap();
            if file == "pruv.json" || file.ends_with(".pruv") {
                std::fs::copy(source.join(&file), out.join("net").join(name).join(&file)).unwrap();
            }
        }
    }
    packages.push_str(r#""fetch":{"path":"net/fetch","version":"0.3"},"http1":{"path":"net/http1","version":"0.1"},"tls":{"path":"net/tls","version":"0.1"},"#);
}

/// One top-level Pruv function by name, from its header to the closing brace.
fn pruv_function(source: &str, name: &str) -> String {
    // A shared `pub fn` is private here, so it adds no export to the module that takes it.
    let shared = source.replace(&format!("\npub fn {name}("), &format!("\nfn {name}("));
    let source = shared.as_str();
    let start = source.find(&format!("\nfn {name}(")).or_else(|| source.find(&format!("\npub pred fn {name}(")))
        .unwrap_or_else(|| panic!("{name} is missing from the shared Pruv source")) + 1;
    let line = start + source[start..].find('\n').unwrap();
    if source[start..line].ends_with('}') {
        return source[start..line].to_owned();
    }
    let end = start + source[start..].find("\n}\n").unwrap() + 2;
    source[start..end].to_owned()
}

#[path = "phone_reply_tables.rs"]
mod phone_reply_tables;
#[path = "phone_view_tables.rs"]
mod phone_view_tables;
#[path = "door_tables.rs"]
mod door_tables;

// Read literal data only. An unsupported initializer must stop the build, never
// silently remove an approval option, a localization or a tool row.
mod phone_approval_tables {
    use std::collections::BTreeMap;
    use std::fmt::Write;

    type Table = BTreeMap<String, String>;

    fn read(name: &str) -> String {
        let path = format!("../../src/{name}.ts");
        println!("cargo:rerun-if-changed={path}");
        std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}")).replace("\r\n", "\n")
    }

    fn between<'a>(s: &'a str, head: &str, tail: &str) -> &'a str {
        let (before, rest) = s.split_once(head).expect(head);
        assert!(before.is_empty() || before.ends_with('\n'), "{head}");
        assert!(!rest.contains(head), "duplicate {head}");
        rest.split_once(tail).expect(head).0.trim()
    }

    pub(super) fn literal(s: &str) -> (String, &str) {
        let mut chars = s.trim_start().chars();
        let quote = chars.next().expect("missing string");
        assert!(matches!(quote, '\'' | '"'), "expected quoted literal: {s}");
        let mut value = String::new();
        while let Some(c) = chars.next() {
            if c == quote {
                return (value, chars.as_str().trim_start());
            }
            value.push(match c {
                '\\' => match chars.next().unwrap() {
                    c @ ('\'' | '"' | '\\') => c,
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    _ => panic!("unsupported escape: {s}"),
                },
                c if c.is_control() => panic!("control character: {s}"),
                _ => c,
            });
        }
        panic!("unterminated literal: {s}");
    }

    fn list(s: &str) -> Vec<String> {
        let mut rest = s.strip_prefix('[').unwrap().strip_suffix(']').unwrap().trim();
        let mut values = Vec::new();
        while !rest.is_empty() {
            let (value, tail) = literal(rest);
            values.push(value);
            if tail.is_empty() { break; }
            rest = tail.strip_prefix(',').expect("list separator").trim_start();
        }
        assert!(!values.is_empty());
        values
    }

    fn rows(s: &str) -> impl Iterator<Item = (String, &str)> {
        s.lines().map(str::trim).filter(|s| !s.is_empty() && !s.starts_with("//")).map(|line| {
            let (key, rest) = literal(line);
            (key, rest.strip_prefix(':').expect(line).trim_start())
        })
    }

    fn dictionary(s: &str, en: bool, browser: bool) -> Table {
        let head = match (browser, en) {
            (true, false) => "const ko = defineKo({",
            (true, true) => "const en = defineEn(ko, {",
            (false, false) => "export const ko = defineKo({",
            (false, true) => "export const en = defineEn(ko, {",
        };
        let mut table = Table::new();
        for (key, rhs) in rows(between(s, head, "\n});")) {
            if browser && !key.starts_with("browser.approval.status.")
                && !key.starts_with("browser.approval.handoff.status.")
                && key != "browser.approval.origin.title" && key != "browser.approval.handoff.noReason"
            {
                // Other browser messages can be functions and are never read by the phone.
                continue;
            }
            let (value, tail) = literal(rhs);
            assert!(key.is_ascii(), "non-ASCII dictionary key: {key}");
            for part in value.split('{').skip(1) {
                if let Some((name, _)) = part.split_once('}') {
                    assert!(!name.contains('|'), "ambiguous placeholder: {key}");
                }
            }
            let tail = if let Some(cast) = tail.strip_prefix("as unknown as ") {
                literal(cast).1
            } else {
                tail.strip_prefix("as never").unwrap_or(tail)
            };
            let end = tail.strip_prefix(',').expect(rhs).trim_start();
            assert!(end.is_empty() || end.starts_with("//"), "{rhs}");
            assert!(table.insert(key.clone(), value).is_none(), "duplicate {key}");
        }
        assert!(!table.is_empty(), "{head}");
        table
    }

    fn wire_tables() -> (Table, Table) {
        let wire = read("shared/i18n/wire");
        let mut ko = Table::new();
        let mut en = Table::new();
        let modules = |head, suffix: &str| {
            between(&wire, head, "};").split(',').map(|item| {
                item.trim().strip_prefix("...").unwrap().strip_suffix(suffix).unwrap()
            }).collect::<Vec<_>>()
        };
        let names = modules("const ko = {", ".ko");
        assert_eq!(names, modules("const en = {", ".en"));
        for name in names {
            let head = format!("import * as {name} from './");
            let module = between(&wire, &head, "';");
            assert!(module.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
            let source = read(&format!("shared/i18n/{module}"));
            let left = dictionary(&source, false, false);
            let right = dictionary(&source, true, false);
            assert!(left.keys().eq(right.keys()), "{module}: translation keys differ");
            ko.extend(left);
            en.extend(right);
        }
        // Encode an optional legacy argument name in the same placeholder.
        for (key, rhs) in rows(between(&wire, "export const LEGACY_ARGS: Readonly<Record<string, Readonly<Record<string, string>>>> = {", "};")) {
            let pairs = rhs.strip_prefix('{').unwrap().strip_suffix("},").unwrap();
            for pair in pairs.split(',') {
                let (name, raw) = pair.trim().split_once(':').unwrap();
                let (old, tail) = literal(raw);
                assert!(tail.is_empty() && !old.contains(['{', '}', '|']));
                assert!(!name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
                for table in [&mut ko, &mut en] {
                    let value = table.get_mut(&key).expect(&key);
                    *value = value.replace(&format!("{{{name}}}"), &format!("{{{name}|{old}}}"));
                }
            }
        }
        (ko, en)
    }

    pub fn generate() -> String {
        let scopes = list(between(&read("shared/schedule-lists"), "export const BROWSER_ORIGIN_SCOPES = ", " as const;"));
        let kinds = list(between(&read("logic/approval-rows"), "export const TOOL_KINDS = new Set<Activity['kind']>(", ");"));
        let answered = read("logic/answered-source");
        let host = between(&answered, "export const LEGACY_LOCAL_ANSWER = ", ";");
        let host = if host.starts_with("/*") { host.split_once("*/").unwrap().1 } else { host };
        let (local, tail) = literal(host);
        assert!(tail.is_empty());
        let mut out = format!(
            "fn phone_ap_host(d: crate::json::JsonDocument, id: i64) -> bool ! alloc {{ return phone_is(d,id,{local:?}); }}\n\
             fn phone_ap_tool(d: crate::json::JsonDocument, id: i64) -> bool ! alloc {{\n\
             let kinds: [str; {}] = {kinds:?};\n\
             for i in 0..len(kinds) {{ if phone_is(d,id,kinds[i]) {{ return true; }} }} return false;\n}}\n\
             fn phone_ap_scopes(inout out: [u8], origin: bool, remember: bool) -> () ! alloc {{\n\
             let scopes: [str; {}] = {scopes:?};\n\
             for i in 0..len(scopes) {{ phone_ap_scope(inout out,scopes[i],origin,remember); }}\n}}\n",
            kinds.len(), scopes.len()
        );
        let browser = read("shared/i18n/browser");
        let ko = dictionary(&browser, false, true);
        let en = dictionary(&browser, true, true);
        assert!(ko.keys().eq(en.keys()), "browser approval translations differ");
        for key in ["origin.title", "handoff.noReason", "handoff.status.agent"] {
            assert!(ko.contains_key(&format!("browser.approval.{key}")), "{key}");
        }
        out.push_str("fn phone_ap_browser_text(inout out: [u16], key: str, english: bool) -> () ! alloc {\n");
        for (key, value) in ko {
            writeln!(out, "if string_eq(key,{key:?}) {{ phone_ap_tx(inout out,english,{value:?},{:?}); return; }}", en[&key]).unwrap();
        }
        out.push_str("phone_literal(inout out,key);\n}\n");

        // A plan result or problem may reference any wire key. Split sorted
        // tables into small fixed arrays so only one chunk is used per lookup.
        let (ko, en) = wire_tables();
        let keys: Vec<_> = ko.keys().collect();
        let mut lookup = String::from("fn phone_ap_wire_text(inout out: [u16], d: crate::json::JsonDocument, args: i64, key: str, english: bool) -> bool ! alloc requires crate::json::doc_members(d) {\n");
        for (i, chunk) in keys.chunks(128).enumerate() {
            let count = chunk.len();
            let pad = |mut row: Vec<String>| { row.resize(128, String::new()); row };
            let names = pad(chunk.iter().map(|k| (*k).clone()).collect());
            let left = pad(chunk.iter().map(|k| ko[*k].clone()).collect());
            let right = pad(chunk.iter().map(|k| en[*k].clone()).collect());
            writeln!(out, "fn phone_ap_chunk_{i}(inout out: [u16], d: crate::json::JsonDocument, args: i64, key: str, english: bool) -> bool ! alloc requires crate::json::doc_members(d) {{\n\
                return phone_ap_translate(inout out,d,args,key,english,{count},{names:?},{left:?},{right:?});\n}}").unwrap();
            writeln!(lookup, "if str_cmp(key,{:?}) <= 0 {{ return phone_ap_chunk_{i}(inout out,d,args,key,english); }}", chunk.last().unwrap()).unwrap();
        }
        out.push_str(&lookup);
        out.push_str("return false;\n}\n");
        out
    }
}

fn tailscale_tables() -> String {
    fn initializer<'a>(source: &'a str, name: &str) -> &'a str {
        let prefix = format!("export const {name} = ");
        source.lines().find_map(|line| line.trim().strip_prefix(prefix.as_str()))
            .and_then(|s| s.strip_suffix(';')).map(str::trim)
            .unwrap_or_else(|| panic!("cannot read {name} initializer"))
    }
    fn port(text: &str) -> u16 {
        let s = text.trim();
        assert!(s.bytes().all(|c| c.is_ascii_digit()), "invalid Tailscale port {s:?}");
        s.parse::<u16>().ok().filter(|p| *p != 0)
            .unwrap_or_else(|| panic!("invalid Tailscale port {s:?}"))
    }
    let read = |name: &str| {
        let path = format!("../../src/remote/{name}.ts");
        println!("cargo:rerun-if-changed={path}");
        std::fs::read_to_string(path).unwrap()
    };
    let guide = read("route-guide");
    let shared = read("shared");
    let default = port(initializer(&guide, "DEFAULT_TAILSCALE_SERVE_PORT"));
    let canvas = port(initializer(&shared, "TAILSCALE_CANVAS_SERVE_PORT"));
    let ports: Vec<_> = initializer(&guide, "SUGGEST_PORTS")
        .strip_prefix('[').and_then(|s| s.strip_suffix(']')).expect("SUGGEST_PORTS array")
        .split(',').map(port).collect();
    let mac = u8::from(env::var("CARGO_CFG_TARGET_OS").unwrap() == "macos");
    let mut out = format!("const TS_DEFAULT_TAILSCALE_SERVE_PORT: i64 = {default};\n\
        const TS_TAILSCALE_CANVAS_SERVE_PORT: i64 = {canvas};\n\
        const TS_MAC: i64 = {mac};\nconst TS_COUNT: i64 = {};\n\
        const TS_SUGGEST_PORTS: [i64; TS_COUNT] = {ports:?};\n\
        fn ts_suggestion(i: i64) -> i64 {{\n", ports.len());
    // Pruv constant tables require constant indices.
    for i in 0..ports.len() {
        out.push_str(&format!("  if i == {i} {{ return TS_SUGGEST_PORTS[{i}]; }}\n"));
    }
    out.push_str("  return 0;\n}\n");
    for name in ["DEFAULT_TAILSCALE_PORT", "DEFAULT_CLOUDFLARE_PORT", "MAX_ADDRESSES"] {
        let value = port(initializer(&shared, name));
        out.push_str(&format!("const SA_{name}: i64 = {value};\n"));
    }
    for (source, name, function) in [(&shared, "WEB_APP_PATH", "sa_web_path"),
        (&guide, "GUIDE_PLACEHOLDER_ADDRESS", "sa_placeholder")] {
        let value = initializer(source, name).strip_prefix('\'').and_then(|v| v.strip_suffix('\'')).unwrap();
        out.push_str(&format!("fn {function}() -> String ! alloc {{ return rg_copy({value:?}); }}\n"));
    }
    out
}

// Join the engine setup sources into one module so installs, sources and homes call each other directly.
fn engine_setup(
    output: &std::path::Path,
    lib: &std::path::Path,
    fs: &std::path::Path,
    strings: &std::path::Path,
) {
    let root = PathBuf::from(env::var_os("PRUV_ROOT").unwrap());
    let out = output.with_file_name("setup");
    std::fs::create_dir_all(&out).unwrap();
    let manifest = json_manifest(&out, &root, &["json", "jstr", "lex", "parse", "access", "digest", "ct", "wire"], "setup");
    let mut source = String::from("mod json; mod jstr; mod lex; mod parse; mod access; mod digest; mod ct; mod wire;\n");
    source.push_str(&tailscale_tables());
    for name in ["setup.pruv", "../uv-errors.pruv", "installs.pruv", "sources.pruv", "homes.pruv", "finds.pruv", "locates.pruv", "login.pruv", "jobs.pruv", "group.pruv", "sandbox.pruv", "registry.pruv", "push.pruv", "tailscale.pruv",
        "log_tail.pruv", "phone_json.pruv", "phone_text.pruv", "phone_meta.pruv",
        "phone_reply.pruv", "phone_approval.pruv", "phone_turn.pruv", "session_export.pruv",
        "phone_view.pruv", "phone_state.pruv", "phone_watch.pruv", "phone_answer.pruv",
        "door_types.pruv", "door_base.pruv", "door_address.pruv", "door_registry.pruv",
        "server_settings.pruv", "server_admin.pruv",
        "desktop_guest.pruv", "desktop_host.pruv",
        "desktop_preferences.pruv", "desktop_speech.pruv",
        "desktop_secrets.pruv", "desktop_shell.pruv", "desktop_editors.pruv", "desktop_autostart.pruv",
        "door_auth.pruv", "door_state.pruv", "door_register.pruv", "door_manage.pruv",
        "ssh_files.pruv", "ssh_scripts.pruv", "ssh_host.pruv", "ssh_guest.pruv"] {
        println!("cargo:rerun-if-changed={name}");
        // The shared error name table stays internal here.
        source.push_str(&std::fs::read_to_string(name).unwrap().replace("pub fn os_error_name", "fn os_error_name"));
        source.push('\n');
    }
    println!("cargo:rerun-if-changed=../phone_reply_tables.rs");
    source.push_str(&phone_reply_tables::phone_reply_tables().expect("phone reply tables"));
    source.push('\n');
    source.push_str(&phone_approval_tables::generate());
    source.push('\n');
    println!("cargo:rerun-if-changed=../phone_view_tables.rs");
    source.push_str(&phone_view_tables::phone_view_tables().expect("phone view tables"));
    source.push('\n');
    println!("cargo:rerun-if-changed=../door_tables.rs");
    source.push_str(&door_tables::generate());
    let input = out.join("setup.pruv");
    std::fs::write(&input, source).unwrap();
    let mut command = pruvc();
    for (name, path) in [("lair_processes", lib), ("pruv_fs", fs), ("pruv_str", strings),
        ("pruv_crypto", lib), ("pruv_host", lib)] {
        command.arg("--rust-extern").arg(format!("{name}={}", path.display()));
    }
    let status = command
        .arg(input)
        .arg("--manifest")
        .arg(manifest)
        .args(["--emit", "napi", "--napi-state", "InState", "--napi-state", "WinJob"])
        .args(["--napi-state", "PushState", "--napi-state", "PhoneState", "--napi-sync", "push_new", "--napi-sync", "push_step"])
        .args(["--napi-state", "DoorState", "--napi-sync", "door_step"])
        .args(["--napi-sync", "server_admin"])
        .args(["device_read", "device_write", "device_theme", "window_read", "window_write",
            "guest_prefs_read", "guest_prefs_write", "guest_restore_wait", "keybindings_read",
            "keybindings_migrate", "speech_file", "live_voice_file"].iter().flat_map(|name| ["--napi-sync", name]))
        .args(["sealed_read", "sealed_update", "desktop_shells", "desktop_command", "desktop_terminal_env",
            "desktop_editors", "keeper_paths", "keeper_enabled", "keeper_set"].iter().flat_map(|name| ["--napi-sync", name]))
        .args(["guest_read_config", "guest_copied_hosts", "guest_mark_copied",
            "host_settings_write", "host_settings_access", "host_settings_read",
            "host_settings_cache_save", "host_settings_cache_read", "host_settings_logs"].iter().flat_map(|name| ["--napi-sync", name]))
        .args(["--napi-sync", "session_markdown"])
        .args(["--napi-state", "ShConnect", "--napi-state", "ShPty"])
        .args(["sh_probe", "sh_linux_plan", "sh_keyscan", "sh_keys", "sh_app_key"].iter().flat_map(|name| ["--napi-parallel", name]))
        .args(["ts_binary", "ts_patch", "ts_mark", "ts_approval_url", "ts_login_url", "ts_up_output", "ts_up_result"].iter().flat_map(|name| ["--napi-sync", name]))
        .args(["ts_state", "ts_change", "ts_read", "ts_owner", "ts_peers"].iter().flat_map(|name| ["--napi-parallel", name]))
        .args(["install_poll", "jo_attach", "jo_release", "jo_kill", "install_npm", "latest_plan", "engine_paths_read", "engine_probe", "real_folder", "engine_source", "same_codex_home",
            "codex_find", "codex_real_path", "engine_find", "read_log_tail"].iter().flat_map(|name| ["--napi-sync", name]))
        .arg("-o")
        .arg(output.with_file_name("setup.rs"))
        .status()
        .expect("run setup pruvc");
    assert!(status.success(), "setup pruvc: {status}");
}

/// Desktop main-process decisions. Each unit is its own N-API module on the processes addon.
fn desktop_units(
    output: &std::path::Path,
    lib: &std::path::Path,
    fs: &std::path::Path,
    strings: &std::path::Path,
) {
    let root = PathBuf::from(env::var_os("PRUV_ROOT").unwrap());
    let modules = ["json", "jstr", "lex", "parse", "access", "digest", "ct", "wire"];
    // Calls that touch files or processes stay synchronous like the TypeScript they replace.
    for (name, sync) in [
        ("desktop_life", &["data_directory", "canonical_path", "write_instance_record",
            "remove_instance_record", "clean_quit_requests", "write_quit_outcome", "read_instance_pid", "quit_start",
            "quit_tick", "takeover_start", "takeover_tick", "takeover_still_ready", "second_instance", "private_path_fault",
            "restore_previous", "path_exists", "first_existing"].map(|name| format!("life_{name}"))[..]),
        ("desktop_door", &["mkdir", "protect", "remove", "remove_stale", "write_record", "remove_own"].map(|name| format!("door_cli_{name}"))[..]),
        ("desktop_capture", &["desktop_file_installed"].map(|name| format!("cap_{name}"))[..]),
        ("desktop_windows", &[][..]),
        ("desktop_x11", &[][..]),
    ] {
        let out = output.with_file_name(name);
        std::fs::create_dir_all(&out).unwrap();
        let manifest = json_manifest(&out, &root, &modules, name);
        let file = format!("{name}.pruv");
        println!("cargo:rerun-if-changed={file}");
        println!("cargo:rerun-if-changed=../uv-errors.pruv");
        let mut source: String = modules.iter().map(|m| format!("mod {m};\n")).collect();
        source.push_str(&std::fs::read_to_string("../uv-errors.pruv").unwrap().replace("pub fn os_error_name", "fn os_error_name"));
        source.push('\n');
        source.push_str(&std::fs::read_to_string(&file).unwrap());
        let input = out.join(format!("{name}.pruv"));
        std::fs::write(&input, source).unwrap();
        let mut command = pruvc();
        for (name, path) in [("lair_processes", lib), ("pruv_fs", fs), ("pruv_str", strings),
            ("pruv_crypto", lib), ("pruv_host", lib)] {
            command.arg("--rust-extern").arg(format!("{name}={}", path.display()));
        }
        let status = command
            .arg(input)
            .arg("--manifest")
            .arg(manifest)
            .args(["--emit", "napi"])
            .args(sync.iter().flat_map(|export| ["--napi-sync", export]))
            .arg("-o")
            .arg(output.with_file_name(format!("{name}.rs")))
            .status()
            .unwrap_or_else(|err| panic!("run pruvc for {name}.pruv: {err}"));
        assert!(status.success(), "pruvc {name}.pruv: {status}");
    }
}

fn generate(module: &str) {
    if module != "ocr" {
        println!("cargo:rerun-if-changed=index.pruv");
    }
    if module == "speech_rules" {
        println!("cargo:rerun-if-changed=spoken.pruv");
    }
    println!("cargo:rerun-if-env-changed=PRUVC");
    let compiler = env::var("PRUVC").unwrap();
    println!("cargo:rerun-if-changed={compiler}");
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("generated.rs");
    if module == "md_diff" {
        let shared = "../../src/shared/ipc-channels.ts";
        println!("cargo:rerun-if-changed={shared}");
        let limit = std::fs::read_to_string(shared)
            .unwrap()
            .lines()
            .find_map(|line| line.strip_prefix("export const MD_CODE_LINE_LIMIT = "))
            .expect("MD_CODE_LINE_LIMIT")
            .trim_end_matches(';')
            .replace('_', "")
            .parse::<usize>()
            .unwrap();
        let source = std::fs::read_to_string("index.pruv").unwrap();
        let contract = format!("requires len(a)+len(b) <= {limit}");
        for name in ["align", "changes", "word_changes"] {
            let entry = source.split_once(&format!("pub fn {name}(")).unwrap().1;
            assert!(
                entry.lines().nth(1).unwrap().trim().split(" &&").next() == Some(contract.as_str()),
                "Pruv {name} line limit must match MD_CODE_LINE_LIMIT"
            );
        }
        let words = "../../src/renderer/md-changes/diff.ts";
        println!("cargo:rerun-if-changed={words}");
        let source = std::fs::read_to_string(words).unwrap();
        let value = |prefix: &str| {
            source
                .lines()
                .find_map(|s| s.strip_prefix(prefix))
                .expect(prefix)
                .trim_end_matches(';')
                .replace('_', "")
        };
        let chars = value("export const MAX_WORD_CHARS = ")
            .parse::<usize>()
            .unwrap();
        let ratio = value("export const MAX_WORD_RATIO = ")
            .parse::<f64>()
            .unwrap();
        let single = value("export const SINGLE_UNIT_IDS = ")
            .parse::<usize>()
            .unwrap();
        assert!(chars * 2 <= limit);
        std::fs::write(
            output.with_file_name("line_limit.rs"),
            format!(
                "const LINE_LIMIT: usize = {limit};
                     const WORD_LIMIT: usize = {chars};
                     const WORD_RATIO: f64 = {ratio:?};
                     const SINGLE_UNIT_IDS: usize = {single};"
            ),
        )
        .unwrap();
    }
    let emit = if matches!(
        module,
        "assets" | "blur" | "jpeg" | "md_diff"
    ) {
        "rs"
    } else {
        "napi"
    };
    let mut command = pruvc();
    if module == "assets" {
        println!("cargo:rerun-if-env-changed=PRUV_ROOT");
        let root = PathBuf::from(env::var_os("PRUV_ROOT").unwrap());
        let engine = root.join("pkgs/engineimport");
        let fs = root.join("bridge/fs/src/lib.rs");
        let strings = root.join("pkgs/json/adapter/src/lib.rs");
        let crypto = root.join("bridge/crypto/src/lib.rs");
        let unicode = root.join("bridge/text/src/lib.rs");
        for path in [&crypto, &engine.join("native/fs/src"), &strings, &unicode, fs.parent().unwrap()] {
            println!("cargo:rerun-if-changed={}", path.display());
        }
        let out = output.parent().unwrap();
        // The manifest binds the parser polling hook to its file worker during parsing.
        std::fs::write(out.join("bridges.rs"), format!(
            "#[allow(dead_code, unused_imports)] #[path = {fs:?}] mod filesystem;\n#[allow(dead_code)] #[path = {strings:?}] mod strings;\n#[path = {crypto:?}] mod crypto;\n#[allow(dead_code)] #[path = {unicode:?}] mod unicode;"
        )).unwrap();

        let manifest = json_manifest(out, &root, &["json", "jstr", "lex", "parse", "access"], module);
        let mut packages = String::from(r#""dependencies":{"#);
        fetch_packages(out, &root, &mut packages);
        let text = std::fs::read_to_string(&manifest).unwrap();
        std::fs::write(&manifest, text.replacen(r#""dependencies":{"#, &packages, 1)).unwrap();
        // Let pruvc own the file and network workers and their cancellation flags.
        let read = |name: &str| {
            println!("cargo:rerun-if-changed={name}");
            std::fs::read_to_string(name).unwrap()
        };
        let shared = read("shared.pruv");
        let input = out.join("assets.pruv");
        std::fs::write(&input, [
            "mod json; mod jstr; mod lex; mod parse; mod access; mod fetch; mod http1; mod tls;\n", &shared, &read("../uv-errors.pruv"), &read("manifest.pruv"), &read("video.pruv"), &read("decisions.pruv"),
            &read("cli_door.pruv"), &read("preview_file.pruv"), &read("../net-proxy.pruv"), &read("network.pruv")
        ].join("\n")).unwrap();
        let configure = |cmd: &mut Command| {
            for (name, path) in [("pruv_crypto", &crypto), ("pruv_fs", &fs)] {
                cmd.arg("--rust-extern").arg(format!("{name}={}", path.display()));
            }
        };
        let mut verifier = pruvc();
        configure(&mut verifier);
        for name in ["tls", "brotli"] {
            let path = root.join("bridge").join(name).join("src/lib.rs");
            println!("cargo:rerun-if-changed={}", path.parent().unwrap().display());
            verifier.arg("--rust-extern").arg(format!("pruv_{name}={}", path.display()));
        }
        verifier.arg("--rust-extern").arg(format!("pruv_text={}", unicode.display()))
            .arg("--rust-extern").arg("pruv_host=src/network.rs")
            .args(["--napi-parallel", "update_download", "--napi-parallel", "update_feed"]);
        let status = verifier.arg(input).arg("--manifest").arg(manifest)
            .arg("--rust-extern").arg(format!("pruv_str={}", strings.display()))
            .args(["--emit", "napi", "-o"]).arg(out.join("verifier.rs"))
            .status().expect("run verifier pruvc");
        assert!(status.success(), "verifier pruvc: {status}");

        let core = out.join("core.pruv");
        std::fs::write(&core, [shared, read("index.pruv"), read("theme.pruv"), read("update.pruv"), read("preview.pruv")].join("\n")).unwrap();
        configure(&mut command);
        command.arg(core);
    } else if module == "ocr" {
        // Export only OCR entry points from the Pruv documents package. Make other public functions private in this addon.
        // The pruv_ocr path dependency (pruv/bridge/ocr) builds Tesseract and Leptonica statically via build.rs.
        println!("cargo:rerun-if-env-changed=PRUV_ROOT");
        let root = PathBuf::from(env::var_os("PRUV_ROOT").unwrap());
        let pkg = root.join("pkgs/documents");
        println!("cargo:rerun-if-changed={}", pkg.display());
        let source = output.with_file_name("documents");
        std::fs::create_dir_all(source.join("zipfmt")).unwrap();
        for entry in std::fs::read_dir(&pkg).unwrap() {
            let entry = entry.unwrap();
            if entry.file_type().unwrap().is_file() {
                std::fs::copy(entry.path(), source.join(entry.file_name())).unwrap();
            }
        }
        std::fs::copy(pkg.join("zipfmt/records.pruv"), source.join("zipfmt/records.pruv")).unwrap();
        let rootfile = source.join("root.pruv");
        let text = std::fs::read_to_string(&rootfile).unwrap().replace("\r\n", "\n");
        let kept = ["stopped(", "jpeg_orientation("];
        let text: Vec<String> = text
            .lines()
            .map(|line| match line.strip_prefix("pub fn ") {
                Some(rest) if !kept.iter().any(|name| rest.starts_with(name)) => format!("fn {rest}"),
                _ => line.to_owned(),
            })
            .collect();
        std::fs::write(&rootfile, text.join("\n") + "\n").unwrap();
        for (name, path) in [
            ("pruv_fs", root.join("bridge/fs")),
            ("pruv_ocr", root.join("bridge/ocr")),
            ("pruv_str", root.join("pkgs/json/adapter")),
        ] {
            command.arg("--rust-extern").arg(format!("{name}={}", path.display()));
        }
        command.arg(rootfile).args(["--napi-state", "crate::ocr::OcrState"]);
        for name in ["open", "status", "close", "image", "raw"] {
            command.arg("--napi-entry").arg(format!("crate::ocr::ocr_{name}"));
        }
    } else if module == "checkpoints" {
        // The engineimport adapter's utf8_error_at uses simdutf8 linked into this crate.
        println!("cargo:rustc-cfg=pruv_simdutf8");
        // Convert napi input strings with one UTF-16 copy and simdutf (generated pruv_text). Use XXH3-128 for turn fingerprints (pruv_crypto::print128).
        println!("cargo:rustc-cfg=pruv_simdutf");
        println!("cargo:rustc-cfg=pruv_xxh3");
        // Load zlib, SHA-1 and file bridges for Git object reads as modules and re-export them at the crate root (extern crate self in lib.rs).
        println!("cargo:rerun-if-env-changed=PRUV_ROOT");
        let root = PathBuf::from(env::var_os("PRUV_ROOT").unwrap());
        let bridges = [
            ("pruv_host", "host", root.join("bridge/host/src/lib.rs")),
            (
                "pruv_crypto",
                "crypto",
                root.join("bridge/crypto/src/lib.rs"),
            ),
            ("pruv_fs", "filesystem", root.join("bridge/fs/src/lib.rs")),
            // Used by the engine JSON package's string parser (jstr).
            ("pruv_str", "strings", root.join("pkgs/json/adapter/src/lib.rs")),
            // Lowercase and normalize names to NFC for comparison, matching JS toLowerCase and normalize.
            ("pruv_text", "unicode", root.join("bridge/text/src/lib.rs")),
        ];
        let mut mods = String::new();
        for (name, local, path) in &bridges {
            println!(
                "cargo:rerun-if-changed={}",
                path.parent().unwrap().display()
            );
            mods.push_str(&format!(
                "#[allow(dead_code, unused_imports)] #[path = {path:?}] mod {local};\n"
            ));
            command
                .arg("--rust-extern")
                .arg(format!("{name}={}", path.display()));
        }
        std::fs::write(output.parent().unwrap().join("bridges.rs"), mods).unwrap();
        command.arg("--rust-extern").arg(format!("pruv_sqlite={}", root.join("bridge/sqlite/src/lib.rs").display()));
        // Link directory watching via pruv_watch in Cargo.toml. Only this crate name enables watchOpen.
        command.arg("--rust-extern").arg(format!("pruv_watch={}", root.join("bridge/watch/src/lib.rs").display()));
        command.arg("--rust-extern").arg(format!("pruv_collate={}", root.join("bridge/collate/src/lib.rs").display()));
        command.arg("--rust-extern").arg(format!("pruv_regex={}", root.join("bridge/regex/src/lib.rs").display()));
        // TLS and brotli of pkgs/fetch are Cargo path dependencies too.
        command.arg("--rust-extern").arg(format!("pruv_tls={}", root.join("bridge/tls/src/lib.rs").display()));
        command.arg("--rust-extern").arg(format!("pruv_brotli={}", root.join("bridge/brotli/src/lib.rs").display()));
        for bridge in ["sqlite", "watch", "collate", "regex", "tls", "brotli"] {
            println!("cargo:rerun-if-changed={}", root.join("bridge").join(bridge).join("src").display());
        }
        for entry in std::fs::read_dir(".").unwrap() {
            let name = entry.unwrap().file_name().into_string().unwrap();
            if name.ends_with(".pruv") {
                println!("cargo:rerun-if-changed={name}");
            }
        }
        let out = output.parent().unwrap();
        let manifest = json_manifest(out, &root, &["json", "jstr", "lex", "parse", "access"], module);
        // Mount the Pruv JS regex driver (bench/l3/pkgs/regex with regress from bridge/regex) as the regex package.
        let regex = root.join("bench/l3/pkgs/regex");
        std::fs::create_dir_all(out.join("regex")).unwrap();
        for file in ["pruv.json", "regex.pruv", "engine.pruv"] {
            println!("cargo:rerun-if-changed={}", regex.join(file).display());
            std::fs::copy(regex.join(file), out.join("regex").join(file)).unwrap();
        }
        let text = std::fs::read_to_string(&manifest).unwrap();
        // The decryption of other browsers' logins (browser_import*.pruv) uses the digest and cipher packages.
        let mut packages = String::from(r#""dependencies":{"regex":{"path":"regex","version":"0.1"},"#);
        for name in ["digest", "cipher"] {
            std::fs::create_dir_all(out.join(name)).unwrap();
            for file in ["pruv.json".to_owned(), format!("{name}.pruv")] {
                let source = root.join("pkgs").join(name).join(&file);
                println!("cargo:rerun-if-changed={}", source.display());
                std::fs::copy(source, out.join(name).join(file)).unwrap();
            }
            packages.push_str(&format!(r#""{name}":{{"path":"{name}","version":"0.1"}},"#));
        }
        fetch_packages(out, &root, &mut packages);
        std::fs::write(&manifest, text.replacen(r#""dependencies":{"#, &packages, 1)).unwrap();
        let input = out.join("checkpoints.pruv");
        // Append the same libuv Windows error table file used by assets.
        println!("cargo:rerun-if-changed=../uv-errors.pruv");
        // Append the other *.pruv files to index.pruv in filename order.
        // Added or removed files change the digest. Watching "." would rebuild every time because of the pruv link.
        println!("cargo:rerun-if-env-changed=LAIR_PRUV_SOURCES");
        let mut parts: Vec<_> = std::fs::read_dir(".").unwrap().map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|n| n.ends_with(".pruv") && n != "index.pruv").collect();
        parts.sort();
        let mut sources = vec!["mod json; mod jstr; mod lex; mod parse; mod access; mod regex; mod digest; mod cipher; mod fetch; mod http1; mod tls;".to_string(), std::fs::read_to_string("index.pruv").unwrap()];
        sources.extend(parts.iter().map(|n| std::fs::read_to_string(n).unwrap()));
        // The CJK bigram kernel of the archive import (archive_text.pruv) lives once in bm25/index.pruv. It stays private here.
        println!("cargo:rerun-if-changed=../bm25/index.pruv");
        let kernel = std::fs::read_to_string("../bm25/index.pruv").unwrap().replace("\r\n", "\n").replace("\npub fn archive(", "\nfn archive(");
        sources.extend(["cjk", "archive"].iter().map(|name| pruv_function(&kernel, name)));
        // The shared rule block of the agent tools (work_rules.pruv): its entries stay private here.
        // Watch the two files only: agent-tools builds create and remove a pruv link inside that folder.
        println!("cargo:rerun-if-changed=../agent-tools/index.pruv");
        println!("cargo:rerun-if-changed=../agent-tools/rules.pruv");
        let agent = |name: &str| std::fs::read_to_string(format!("../agent-tools/{name}.pruv")).unwrap().replace("\r\n", "\n");
        sources.push(pruv_function(&agent("index"), "js_space"));
        sources.push(agent("rules").replace("\npub fn ", "\nfn "));
        println!("cargo:rerun-if-changed=../net-proxy.pruv");
        sources.push(std::fs::read_to_string("../net-proxy.pruv").unwrap());
        sources.push(std::fs::read_to_string("../uv-errors.pruv").unwrap());
        std::fs::write(&input, sources.join("\n")).unwrap();
        let status = command.arg(input).arg("--manifest").arg(manifest)
            .args(["--emit", "napi", "--napi-state", "CheckpointStore", "--napi-state", "PathMemo", "--napi-state", "SessionDb", "--napi-state", "RuleBook", "--napi-state", "TfApplyJob", "--napi-state", "TfPlanJob", "--napi-state", "Connector", "--napi-state", "Script", "--napi-sync", "script_send", "--napi-loop", "script_next", "--napi-sync", "turn_changes", "--napi-owned-output", "--napi-external-string", "--napi-sync", "path_state_sync", "--napi-sync", "path_state_memo"])
            // MCP stdio servers (mcp_stdio.pruv): reads wait on the event loop, start and end run on their own lanes.
            .args(["--napi-state", "McpStdio", "--napi-sync", "mcp_send", "--napi-loop", "mcp_next", "--napi-loop", "mcp_leave"])
            // MCP login (mcp_oauth.pruv): a request can wait 10 s, so requests run on the module's own workers, not the libuv
            // pool that serves Node's file reads (those entries declare proc only to be given such a lane). The addresses are
            // synchronous, and the two that read the random source have to say so.
            .args(["--napi-sync", "oa_pkce", "--napi-sync", "oa_state"])
            .args(["oa_discover", "oa_register", "oa_exchange", "oa_refresh", "oa_revoke"].iter().flat_map(|name| ["--napi-parallel", name]))
            // MCP over HTTP (mcp_http.pruv): a reply can take minutes, so each call runs on the module's own workers.
            .args(["--napi-state", "MhState", "--napi-parallel", "mh_call"])
            // One login import from another browser (browser_import*.pruv).
            .args(["--napi-state", "BiJob", "--napi-sync", "bi_open", "--napi-sync", "bi_open_file"])
            // Claude CLI settings are composed synchronously. SessionEnd detection runs on a worker.
            .args(["--napi-state", "ClaudeChannels", "--napi-sync", "ch_settings"])
            // Reserve the new generation before yielding to the CLI launch.
            .args(["--napi-state", "TerminalRegistry", "--napi-sync", "te_reset"])
            // Engine history cleanup (retention.pruv).
            .args(["--napi-state", "RtJob"])
            // Desktop browsing publishes one batch per call. PNG strips share native storage.
            .args(["--napi-state", "DesktopBrowse", "--napi-state", "DesktopPng"])
            // Archive jobs (archive_job.pruv): the states are created on the JS thread and each step returns a Promise.
            .args(["--napi-state", "ArchiveImport", "--napi-state", "ArchiveDelete", "--napi-sync", "ar_import_new", "--napi-sync", "ar_delete_new"])
            .args(["--napi-state", "BkLane"])
            // Other tools' rules and memories (other_tool*.pruv, memory_split.pruv, work_rules.pruv): states are created and text is changed on the JS thread.
            .args(["--napi-state", "OtRules", "--napi-state", "OmCollector", "--napi-state", "RuleView", "--napi-state", "WrState", "--napi-state", "WmApply", "--napi-state", "WrRun", "--napi-state", "WuRules"])
            // Git and gh children (github.pruv, candidate.pruv) and shell commands (commands.pruv, connector.pruv, script.pruv) run side by side on their own lanes.
            .args(["git_identity", "git_draft", "gh_run", "gh_read", "gl_history", "place_need", "check_write_base", "merge_three", "observe_command", "precheck_command", "connector_start", "connector_next", "script_start", "script_end", "mcp_start", "mcp_end"].iter().flat_map(|name| ["--napi-parallel", name]))
            .args(["gs_read", "gs_author", "gs_set_author", "gs_account", "gs_check", "gs_install", "gs_link", "gs_ssh_key"].iter().flat_map(|name| ["--napi-parallel", name]))
            // The changes view and Git actions (git_changes.pruv); the failure kind of a push is read on the JS thread.
            .args(["--napi-parallel", "gc_run"])
            // Emit synchronous path checks (paths.pruv), relocation (relocate.pruv) and schedule times (due.pruv) for synchronous callers.
            .args(["folder_check", "attachment_location", "piece_plan", "scope_flags", "move_target", "folder_batch", "image_location", "image_remap", "restore_location", "relocate_paths", "linked_image", "next_due", "pick_due"].iter().flat_map(|name| ["--napi-sync", name]))
            .args(["answer_write", "answer_read", "answer_remove", "answer_list"].iter().flat_map(|name| ["--napi-sync", name]))
            .args(["su_read", "su_commit"].iter().flat_map(|name| ["--napi-sync", name]))
            .args(["tf_sweep_packages", "tf_stage_small", "tf_hash_small", "tf_write_small"].iter().flat_map(|name| ["--napi-sync", name]))
            .args(["--napi-sync", "ssv_read_unit"])
            // Emit synchronous store entries (`pub fn ... ! fs` in store_*.pruv) for SessionStore. Entries ending in _async return Promises for long operations such as backups and archiving. Exclude alloc-only entries such as store_open_result.
            .args(parts.iter().filter(|n| n.starts_with("store_")).flat_map(|n| std::fs::read_to_string(n).unwrap().lines()
                .filter(|l| l.starts_with("pub fn ") && l.contains("! fs"))
                .map(|l| l["pub fn ".len()..].split('(').next().unwrap().trim().to_string())
                .filter(|name| !name.ends_with("_async")).collect::<Vec<_>>())
                .flat_map(|name| ["--napi-sync".to_string(), name]))
            .arg("-o")
            .arg(&output)
            .status()
            .expect("run checkpoints pruvc");
        assert!(status.success(), "checkpoints pruvc: {status}");
        return;
    } else if module == "agent_tools" {
        println!("cargo:rerun-if-env-changed=PRUV_ROOT");
        let root = PathBuf::from(env::var_os("PRUV_ROOT").unwrap());
        let mut mods = String::new();
        for (name, local, path) in [
            ("pruv_crypto", "crypto", root.join("bridge/crypto/src/lib.rs")),
            ("pruv_fs", "filesystem", root.join("bridge/fs/src/lib.rs")),
            ("pruv_str", "strings", root.join("pkgs/json/adapter/src/lib.rs")),
            ("pruv_text", "unicode", root.join("bridge/text/src/lib.rs")),
        ] {
            println!("cargo:rerun-if-changed={}", path.parent().unwrap().display());
            mods.push_str(&format!("#[allow(dead_code, unused_imports)] #[path = {path:?}] mod {local};\n"));
            command.arg("--rust-extern").arg(format!("{name}={}", path.display()));
        }
        command.arg("--rust-extern").arg(format!("pruv_collate={}", root.join("bridge/collate/src/lib.rs").display()));
        println!("cargo:rerun-if-changed={}", root.join("bridge/collate/src").display());
        let out = output.parent().unwrap();
        std::fs::write(out.join("bridges.rs"), mods).unwrap();
        let manifest = json_manifest(out, &root, &["json", "jstr", "lex", "parse", "access"], module);
        // Path comparison and JS sort order live once in checkpoints/index.pruv. Take those functions from there instead of copying them.
        println!("cargo:rerun-if-changed=../checkpoints/index.pruv");
        let shared = std::fs::read_to_string("../checkpoints/index.pruv").unwrap().replace("\r\n", "\n");
        let taken: Vec<_> = ["resolved_posix", "path_sep", "drive_letter", "long_unc", "windows_form", "path_form", "one_form", "compare_paths", "share_end", "path_root",
            "full_form", "windows_key", "win_keys", "win_inside", "inside_key", "within_key", "within_path", "posix_normal", "posix_plain", "under_text", "mac_form", "mac_plain",
            "mac_forms_equal", "mac_under", "device_prefix", "u16_cmp", "cw_sensitive"].iter().map(|name| pruv_function(&shared, name)).collect();
        let mut names: Vec<_> = std::fs::read_dir(".").unwrap().map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|n| n.ends_with(".pruv") && n != "index.pruv").collect();
        names.sort();
        // As in checkpoints, watch the files and their digest instead of "." with its pruv link.
        println!("cargo:rerun-if-env-changed=LAIR_PRUV_SOURCES");
        for name in &names {
            println!("cargo:rerun-if-changed={name}");
        }
        println!("cargo:rerun-if-changed=../uv-errors.pruv");
        let mut sources = vec!["mod json; mod jstr; mod lex; mod parse; mod access;".to_string(), std::fs::read_to_string("index.pruv").unwrap()];
        sources.extend(taken);
        // The final link check before a skill move reports the same errors as path_state.
        sources.push(shared.lines().find(|line| line.starts_with("const PIECE: ")).unwrap().to_owned());
        sources.push(pruv_function(&shared, "fail_code"));
        // Approval pins must use the same single-line memory text as the migration splitter.
        println!("cargo:rerun-if-changed=../checkpoints/archive_text.pruv");
        println!("cargo:rerun-if-changed=../checkpoints/memory_split.pruv");
        let archive = std::fs::read_to_string("../checkpoints/archive_text.pruv").unwrap().replace("\r\n", "\n");
        let memory = std::fs::read_to_string("../checkpoints/memory_split.pruv").unwrap().replace("\r\n", "\n");
        sources.push(archive.lines().find(|line| line.starts_with("struct ArSpan ")).unwrap().to_owned());
        sources.extend(["ar_space", "ar_trim"].map(|name| pruv_function(&archive, name)));
        sources.extend(["ms_text", "ms_trim_text", "ms_break", "ms_plain", "ms_single"].map(|name| pruv_function(&memory, name)));
        sources.extend(names.iter().map(|n| std::fs::read_to_string(n).unwrap()));
        sources.push(std::fs::read_to_string("../uv-errors.pruv").unwrap());
        let input = out.join("agent_tools.pruv");
        std::fs::write(&input, sources.join("\n")).unwrap();
        command.arg(input).arg("--manifest").arg(manifest).args(["--napi-owned-output", "--napi-external-string", "--napi-state", "McpScan", "--napi-state", "AppFind", "--napi-state", "AjRules", "--napi-state", "AaState", "--napi-state", "ConfirmState"]);
        // Entries marked `// sync` on the line above are called on the JS thread. Other file entries return Promises.
        for source in &sources {
            let lines: Vec<_> = source.lines().collect();
            for pair in lines.windows(2).filter(|pair| pair[0].trim() == "// sync") {
                let name = pair[1].strip_prefix("pub fn ").expect("// sync must precede a pub fn").split('(').next().unwrap();
                command.args(["--napi-sync", name]);
            }
        }
    } else if module == "browser" {
        println!("cargo:rerun-if-env-changed=PRUV_ROOT");
        let root = PathBuf::from(env::var_os("PRUV_ROOT").unwrap());
        let mut mods = String::new();
        for (name, local, path) in [
            ("pruv_crypto", "crypto", root.join("bridge/crypto/src/lib.rs")),
            ("pruv_fs", "filesystem", root.join("bridge/fs/src/lib.rs")),
            ("pruv_str", "strings", root.join("pkgs/json/adapter/src/lib.rs")),
            ("pruv_text", "unicode", root.join("bridge/text/src/lib.rs")),
        ] {
            println!("cargo:rerun-if-changed={}", path.parent().unwrap().display());
            mods.push_str(&format!("#[allow(dead_code, unused_imports)] #[path = {path:?}] mod {local};\n"));
            command.arg("--rust-extern").arg(format!("{name}={}", path.display()));
        }
        let out = output.parent().unwrap();
        std::fs::write(out.join("bridges.rs"), mods).unwrap();
        let manifest = json_manifest(out, &root, &["json", "jstr", "lex", "parse", "access", "digest"], module);
        let mut names: Vec<_> = std::fs::read_dir(".").unwrap().map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|n| n.ends_with(".pruv") && n != "index.pruv").collect();
        names.sort();
        // As in checkpoints, watch the files and their digest instead of "." with its pruv link.
        println!("cargo:rerun-if-env-changed=LAIR_PRUV_SOURCES");
        for name in &names {
            println!("cargo:rerun-if-changed={name}");
        }
        println!("cargo:rerun-if-changed=../uv-errors.pruv");
        let mut sources = vec!["mod json; mod jstr; mod lex; mod parse; mod access; mod digest;".to_string(), std::fs::read_to_string("index.pruv").unwrap()];
        sources.push(std::fs::read_to_string("../uv-errors.pruv").unwrap());
        sources.extend(names.iter().map(|n| std::fs::read_to_string(n).unwrap()));
        let input = out.join("browser.pruv");
        std::fs::write(&input, sources.join("\n")).unwrap();
        command.arg(input).arg("--manifest").arg(manifest).args(["--napi-owned-output", "--napi-external-string"]);
        // Types of native state objects are declared with a `// state Name` line.
        for source in &sources {
            let lines: Vec<_> = source.lines().collect();
            for pair in lines.windows(2) {
                if let Some(name) = pair[0].trim().strip_prefix("// state ") {
                    command.args(["--napi-state", name]);
                }
                if pair[0].trim() == "// sync" {
                    let name = pair[1].strip_prefix("pub fn ").expect("// sync must precede a pub fn").split('(').next().unwrap();
                    command.args(["--napi-sync", name]);
                }
            }
        }
    } else if module == "codex_events" || module == "engine_events" {
        // Engine event reading (index.pruv) uses the JSON packages and string bridge of the pinned Pruv source.
        println!("cargo:rerun-if-env-changed=PRUV_ROOT");
        let root = PathBuf::from(env::var_os("PRUV_ROOT").unwrap());
        let strings = root.join("pkgs/json/adapter/src/lib.rs");
        println!("cargo:rerun-if-changed={}", strings.parent().unwrap().display());
        let out = output.parent().unwrap();
        std::fs::write(out.join("bridges.rs"), format!("#[allow(dead_code, unused_imports)] #[path = {strings:?}] mod strings;\n")).unwrap();
        let manifest = json_manifest(out, &root, &["json", "jstr", "lex", "select"], module);
        let input = out.join(format!("{module}.pruv"));
        println!("cargo:rerun-if-changed=../event-text.pruv");
        let shared = std::fs::read_to_string("../event-text.pruv").unwrap();
        let mut source = std::fs::read_to_string("index.pruv").unwrap();
        if module == "engine_events" {
            command.args(["--napi-state", "AcpSession"]);
            for name in ["claude-aux.pruv", "agy-run.pruv", "acp-session.pruv"] {
                println!("cargo:rerun-if-changed={name}");
                source.push_str(&std::fs::read_to_string(name).unwrap());
            }
        }
        std::fs::write(&input, format!("mod json; mod jstr; mod lex; mod select;\n{shared}{source}")).unwrap();
        command.arg(input).arg("--manifest").arg(manifest);
        command.arg("--rust-extern").arg(format!("pruv_str={}", strings.display()));
        command.args(["--napi-state", "State"]);
    } else if module == "processes" {
        // Resource grouping uses functions of index.pruv, so it is appended to the same module.
        println!("cargo:rerun-if-changed=resources.pruv");
        let input = output.with_file_name("processes.pruv");
        std::fs::copy("rating.pruv", output.with_file_name("rating.pruv")).unwrap();
        let sources = ["index.pruv", "resources.pruv"].map(|name| std::fs::read_to_string(name).unwrap());
        std::fs::write(&input, sources.join("\n")).unwrap();
        command.arg(input);
    } else if module == "vt" {
        // The screen model is the pinned Pruv package, mounted under the name the root imports.
        println!("cargo:rerun-if-env-changed=PRUV_ROOT");
        let pkg = PathBuf::from(env::var_os("PRUV_ROOT").unwrap()).join("pkgs/vt");
        println!("cargo:rerun-if-changed={}", pkg.display());
        let out = output.parent().unwrap();
        std::fs::create_dir_all(out.join("vt")).unwrap();
        for entry in std::fs::read_dir(&pkg).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|ext| ext == "pruv" || ext == "json") {
                std::fs::copy(&path, out.join("vt").join(path.file_name().unwrap())).unwrap();
            }
        }
        std::fs::write(out.join("pruv.json"), r#"{"name":"vt_model","version":"0.1.0","root":"vt_model.pruv","dependencies":{"vt":{"path":"vt","version":"0.1"}}}"#).unwrap();
        std::fs::copy("index.pruv", out.join("vt_model.pruv")).unwrap();
        command.arg(out.join("vt_model.pruv")).arg("--manifest").arg(out.join("pruv.json"));
        command.args(["--napi-state", "Screen"]);
    } else {
        command.arg("index.pruv");
    }
    command.args(["--emit", emit]);
    if module == "processes" {
        rating_limits(&output);
        // File reads and time conversions in index.pruv call handwritten Rust in this crate (extern crate self in lib.rs).
        println!("cargo:rerun-if-changed=src/resource_io.rs");
        let lib = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("src/lib.rs");
        command.arg("--rust-extern").arg(format!("lair_processes={}", lib.display()));
        println!("cargo:rerun-if-env-changed=PRUV_ROOT");
        let root = PathBuf::from(env::var_os("PRUV_ROOT").unwrap());
        let fs = root.join("bridge/fs/src/lib.rs");
        let strings = root.join("pkgs/json/adapter/src/lib.rs");
        for path in [&fs, &strings] {
            println!("cargo:rerun-if-changed={}", path.parent().unwrap().display());
        }
        std::fs::write(
            output.with_file_name("bridges.rs"),
            format!(
                "#[allow(dead_code, unused_imports)] #[path = {fs:?}] mod filesystem;\n\
                 #[allow(dead_code)] #[path = {strings:?}] mod strings;\n"
            ),
        )
        .unwrap();
        command.arg("--rust-extern").arg(format!("pruv_fs={}", fs.display()));
        engine_setup(&output, &lib, &fs, &strings);
        desktop_units(&output, &lib, &fs, &strings);
    }
    let status = command
        .arg("-o")
        .arg(&output)
        .status()
        .expect("run pruvc");
    assert!(status.success(), "pruvc: {status}");
    if module == "processes" {
        for (name, option) in [
            ("tree", "--napi-owned-output"),
            // The compiler generates an async queue for proc functions.
            ("run", "--napi-external-string"),
        ] {
            println!("cargo:rerun-if-changed={name}.pruv");
            if name == "tree" {
                println!("cargo:rerun-if-changed=terminal.pruv");
            }
            let status = pruvc()
                .arg(format!("{name}.pruv"))
                .args(["--emit", "napi", option, "-o"])
                .arg(output.with_file_name(format!("{name}.rs")))
                .status()
                .unwrap_or_else(|err| panic!("run pruvc for {name}.pruv: {err}"));
            assert!(status.success(), "pruvc {name}.pruv: {status}");
        }

        for name in ["os", "limits", "rating", "usage", "models", "redact", "recovery"] {
            println!("cargo:rerun-if-changed={name}.pruv");
            let status = pruvc()
                .arg(format!("{name}.pruv"))
                .args(["--emit", "rs", "-o"])
                .arg(output.with_file_name(format!("{name}.rs")))
                .status()
                .unwrap_or_else(|err| panic!("run pruvc for {name}.pruv: {err}"));
            assert!(status.success(), "pruvc {name}.pruv: {status}");
        }
    }
}
