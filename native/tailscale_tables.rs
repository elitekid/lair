// Constants shared by the processes module and the standalone server build.
use std::env;

pub fn generate(src: &str) -> String {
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
        let path = format!("{src}/remote/{name}.ts");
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
