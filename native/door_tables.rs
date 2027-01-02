// Only accept the literal subset used by these declarations. Never evaluate TS.
use std::collections::BTreeSet;
use std::fmt::Write;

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

fn read(src: &str, name: &str) -> String {
    let path = format!("{src}/{name}.ts");
    println!("cargo:rerun-if-changed={path}");
    std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("{path}: {e}"))
        .replace("\r\n", "\n")
}

fn initializer<'a>(source: &'a str, name: &str) -> &'a str {
    let head = format!("export const {name} = ");
    let (before, tail) = source.split_once(&head).unwrap_or_else(|| panic!("missing {name}"));
    assert!(before.is_empty() || before.ends_with('\n'), "{name}");
    assert!(!tail.contains(&head), "duplicate {name}");
    tail.trim_start()
}

fn expect<'a>(s: &'a str, token: &str) -> &'a str {
    s.strip_prefix(token).unwrap_or_else(|| panic!("expected {token} at {:?}", s.lines().next()))
        .trim_start()
}

fn skip_comments(mut s: &str) -> &str {
    s = s.trim_start();
    while s.starts_with("//") {
        s = s.split_once('\n').map_or("", |(_, rest)| rest.trim_start());
    }
    s
}

fn number(s: &str) -> (i64, &str) {
    let n = s.bytes().take_while(u8::is_ascii_digit).count();
    let (value, tail) = s.split_at(n);
    assert!(n == 1 || !value.starts_with('0'), "invalid decimal {value}");
    (value.parse().expect("integer literal"), tail.trim_start())
}

fn string(s: &str) -> (String, &str) {
    let (value, tail) = literal(s);
    assert!(!value.chars().any(char::is_control), "unsupported control character");
    (value, tail)
}

fn features(out: &mut String, source: &str, name: &str) {
    let mut rest = skip_comments(expect(initializer(source, name), "["));
    let mut names = Vec::new();
    while !rest.starts_with(']') {
        let (value, tail) = string(rest);
        assert!(!value.is_empty(), "empty feature in {name}");
        names.push(value);
        rest = skip_comments(tail);
        if rest.starts_with(']') { break; }
        rest = skip_comments(expect(rest, ","));
    }
    expect(rest, "] as const;");
    assert!(!names.is_empty(), "{name}");
    writeln!(out, "fn dt_{}(name: str) -> bool {{", name.to_ascii_lowercase()).unwrap();
    writeln!(out, "  let names: [str; {}] = {names:?};", names.len()).unwrap();
    out.push_str("  for i in 0..len(names) { if string_eq(name,names[i]) { return true; } }\n  return false;\n}\n");
}

// Match the numeric public doorCheck results even if someone rearranges the TS table.
const CHECK: [&str; 7] = [
    "registryRebuilding", "registryCleanupFailed", "registryUnreadable",
    "registryChanged", "deviceRevoked", "deviceUnknown", "browserCredentialExpired",
];

fn refusals(out: &mut String, source: &str) {
    let mut rest = skip_comments(expect(skip_comments(source), "export const DOOR_REFUSALS = {"));
    let mut seen = BTreeSet::new();
    let mut lookup = String::from("fn db_refuse(row: i64) -> DrRefusal ! alloc {\n");
    let mut numbered = String::from("fn db_numbered(row: i64, n: i64) -> DrRefusal ! alloc {\n");
    let mut fallback = None;
    while !rest.starts_with('}') {
        let (name, tail) = rest.split_once(':').expect("refusal name");
        assert!(name.starts_with(|c: char| c.is_ascii_lowercase())
            && name.bytes().all(|b| b.is_ascii_alphanumeric()), "bad refusal name {name}");
        let mut symbol = String::from("DR_");
        for c in name.chars() {
            if c.is_ascii_uppercase() { symbol.push('_'); }
            symbol.push(c.to_ascii_uppercase());
        }
        assert!(seen.insert(symbol.clone()), "duplicate refusal {name}");
        let id = seen.len();
        if id <= CHECK.len() { assert_eq!(name, CHECK[id - 1], "doorCheck id {id}"); }
        let (status, tail) = number(expect(tail.trim_start(), "["));
        let (code, tail) = string(expect(tail, ","));
        let (key, tail) = string(expect(tail, ","));
        let (message, tail) = string(expect(tail, ","));
        rest = skip_comments(expect(tail, "],"));
        assert!((status == 0 && code.is_empty()) || ((400..=599).contains(&status) && !code.is_empty()), "{name}");
        assert!(!key.is_empty() && !message.is_empty(), "empty refusal {name}");
        writeln!(out, "const {symbol}: i64 = {id};").unwrap();
        let value = format!("db_row({status},{code:?},{key:?},{message:?})");
        if let Some((prefix, rest)) = message.split_once('{') {
            let (arg, suffix) = rest.split_once('}').expect("unclosed refusal argument");
            assert!(matches!(arg, "max" | "n") && !suffix.contains(['{', '}']), "{name}");
            writeln!(numbered, "  if row == {symbol} {{ return db_number_row({status},{code:?},{key:?},{prefix:?},{suffix:?},{arg:?},n); }}").unwrap();
        }
        if name == "doorFailed" {
            fallback = Some(value);
        } else {
            writeln!(lookup, "  if row == {symbol} {{ return {value}; }}").unwrap();
        }
    }
    assert!(skip_comments(expect(rest, "} as const;")).is_empty(), "unexpected refusal source");
    assert!(seen.len() >= CHECK.len(), "missing doorCheck refusals");
    writeln!(lookup, "  return {};\n}}", fallback.expect("missing doorFailed")).unwrap();
    out.push_str(&lookup);
    numbered.push_str("  return db_refuse(row);\n}\n");
    out.push_str(&numbered);
}

pub fn generate(src: &str) -> String {
    let shared = read(src, "remote/shared");
    let phone = read(src, "remote/phone-contract");
    let mut out = String::new();
    for name in ["REMOTE_VERSION", "REMOTE_MIN_VERSION", "TAILSCALE_CANVAS_SERVE_PORT"] {
        let (n, tail) = number(initializer(&shared, name));
        expect(tail, ";");
        writeln!(out, "const DT_{name}: i64 = {n};").unwrap();
    }
    for name in [
        "WEB_CONTRACT", "WEB_DEVICE_COOKIE", "WEB_PREP_COOKIE",
        "WEB_DEVICE_COOKIE_DEV", "WEB_PREP_COOKIE_DEV", "WEB_DEVICE_COOKIE_SSH",
        "WEB_PREP_COOKIE_SSH", "WEB_CSRF_HEADER", "WEB_PROTOCOL_HEADER", "CODE_ALPHABET",
    ] {
        let (value, tail) = string(initializer(&shared, name));
        expect(tail, ";");
        assert!(!value.is_empty(), "empty {name}");
        if name == "CODE_ALPHABET" {
            // Each random byte maps uniformly to one of 32 distinct ASCII symbols.
            assert!(value.is_ascii() && value.len() == 32 && value.bytes().collect::<BTreeSet<_>>().len() == 32,
                "invalid CODE_ALPHABET");
        }
        writeln!(out, "fn dt_{}() -> String ! alloc {{ return rg_copy({value:?}); }}",
            name.to_ascii_lowercase()).unwrap();
    }
    let accepts = initializer(&phone, "CONTRACT_ACCEPTS");
    let (min, rest) = number(expect(accepts, "{ min:"));
    let (max, rest) = number(expect(rest, ", max:"));
    expect(rest, "} as const;");
    assert!(min <= max, "invalid CONTRACT_ACCEPTS");
    writeln!(out, "const DT_CONTRACT_MIN: i64 = {min};\nconst DT_CONTRACT_MAX: i64 = {max};").unwrap();
    features(&mut out, &phone, "BASE_FEATURES");
    features(&mut out, &phone, "FEATURES");
    refusals(&mut out, &read(src, "shared/door-refusals"));
    out
}
