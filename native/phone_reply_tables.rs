// Build-time extraction only. Reject changes to the supported literal grammar.
use std::io::{Error, ErrorKind, Result};

fn invalid(name: &str) -> Error {
    Error::new(
        ErrorKind::InvalidData,
        format!("unsupported reply table {name}"),
    )
}

fn read(path: &str) -> Result<String> {
    let path = format!("../../src/{path}.ts");
    println!("cargo:rerun-if-changed={path}");
    Ok(std::fs::read_to_string(path)?.replace("\r\n", "\n"))
}

fn value<'a>(src: &'a str, decl: &str) -> Result<&'a str> {
    let prefix = format!("\n{decl} = ");
    let mut parts = src.split(&prefix);
    parts.next();
    let rest = parts.next().ok_or_else(|| invalid(decl))?;
    if parts.next().is_some() {
        return Err(invalid(decl));
    }
    rest.split_once(";\n")
        .map(|p| p.0)
        .ok_or_else(|| invalid(decl))
}

fn between<'a>(s: &'a str, left: &str, right: &str) -> Result<&'a str> {
    s.strip_prefix(left)
        .and_then(|v| v.strip_suffix(right))
        .ok_or_else(|| invalid(s))
}

fn literal(s: &str) -> Result<&str> {
    let word = between(s.trim(), "'", "'")?;
    if word.is_empty() || word.contains(['\\', '\'', '"']) || word.chars().any(char::is_control) {
        return Err(invalid(s));
    }
    Ok(word)
}

// Only the English letters in these literals need case folding.
fn plain(s: &str) -> Result<&str> {
    if s.is_empty()
        || s.trim() != s
        || !s
            .chars()
            .all(|c| c.is_ascii_alphabetic() || ('가'..='힣').contains(&c) || c == ' ' || c == '·')
    {
        return Err(invalid(s));
    }
    Ok(s)
}

fn headings(src: &str) -> Result<Vec<&str>> {
    let decl = "export const REPORT_HEADINGS: Readonly<Record<'ko' | 'en', Readonly<Record<keyof AgentReport, string>>>>";
    let mut lines = between(value(src, decl)?, "{\n", "\n}")?.lines();
    let mut out = Vec::new();
    for lang in ["ko", "en"] {
        let row = lines.next().ok_or_else(|| invalid(decl))?;
        let pair = between(row.trim(), &format!("{lang}: {{ verified: "), " },")?;
        let (a, b) = pair
            .split_once(", remaining: ")
            .ok_or_else(|| invalid(row))?;
        out.push(plain(literal(a)?)?);
        out.push(plain(literal(b)?)?);
    }
    if lines.next().is_some() {
        return Err(invalid(decl));
    }
    let retired = value(
        src,
        "export const RETIRED_REPORT_HEADINGS: readonly string[]",
    )?;
    for word in between(retired, "[", "]")?.split(',') {
        out.push(plain(literal(word)?)?);
    }
    Ok(out)
}

pub fn phone_reply_tables() -> std::io::Result<String> {
    let shared = read("shared/reply-blocks")?;
    let blocks = read("logic/reply-blocks")?;
    let memory = read("shared/common-memory")?;
    let narration = read("logic/narration")?;
    let mut out = String::new();
    // The body projection flattens both sets of report labels. Reject
    // new label sources or different matching rules before doing so.
    for (decl, expected) in [
        ("const DELIMS", "[NEXT_DELIM, REPORT_DELIM, MEMORY_DELIM]"),
        (
            "const label",
            r#"(word: string) => new RegExp(`^(?:\\*\\*|__)?\\s*${word.split(' ').join('\\s*')}\\s*(?:\\*\\*|__)?\\s*[:：]\\s*(?:\\*\\*|__)?\\s*`, 'i')"#,
        ),
        (
            "const REPORT_LABELS: Array<[keyof AgentReport | null, RegExp]>",
            r#"[
  ...Object.values(REPORT_HEADINGS).flatMap(headings =>
    (Object.keys(headings) as Array<keyof AgentReport>).map((field): [keyof AgentReport, RegExp] => [field, label(headings[field])])),
  ...RETIRED_REPORT_HEADINGS.map((word): [null, RegExp] => [null, label(word)]),
]"#,
        ),
        ("const JUNK", r#"'(?:[^\\w\\s<`]|<(?!<)){0,4}'"#),
        (
            "const DELIM_LINE",
            r#"new RegExp(`^${JUNK}<{3,}\\s*(\\w+)\\s*>*$`)"#,
        ),
        (
            "const DELIM_PART",
            r#"new RegExp(`^${JUNK}<{3,}\\s*(\\w*)$`)"#,
        ),
    ] {
        if value(&blocks, decl)? != expected {
            return Err(invalid(decl));
        }
    }
    out.push_str("fn phone_reply_name(s: [u16], partial: bool) -> i64 {\n");
    let mut names = Vec::new();
    for (i, key) in ["NEXT_DELIM", "REPORT_DELIM", "MEMORY_DELIM"]
        .iter()
        .enumerate()
    {
        let delim = literal(value(&shared, &format!("export const {key}"))?)?;
        let name = between(delim, "<<<", ">>>")?;
        if name.is_empty()
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            || names.contains(&name)
        {
            return Err(invalid(key));
        }
        names.push(name);
        out.push_str(&format!(
            "  if phone_reply_exact(s,\"{name}\",partial) {{ return {}; }}\n",
            i + 1
        ));
    }
    out.push_str("  return 0;\n}\n");
    let fragment = blocks
        .lines()
        .find(|l| l.contains("end > from && lines[at].includes("))
        .ok_or_else(|| invalid("memoryBlock"))?;
    let token = literal(between(
        fragment.trim(),
        "} else if (end > from && lines[at].includes(",
        ")) {",
    )?)?;
    if !token.is_ascii() {
        return Err(invalid(fragment));
    }
    out.push_str(&format!("fn phone_reply_fragment(s: [u16]) -> bool {{ return phone_reply_contains(s,\"{token}\"); }}\n"));

    let plans = between(value(&blocks, "const PLAN_MARKS")?, "[", "]")?;
    out.push_str("fn phone_reply_plan(s: [u16], partial: bool) -> bool {\n");
    for item in plans.split(',') {
        let mark = literal(item)?;
        if !mark.starts_with('<') || !mark.ends_with('>') {
            return Err(invalid(item));
        }
        out.push_str(&format!(
            "  if phone_reply_exact(s,\"{mark}\",partial) {{ return true; }}\n"
        ));
    }
    out.push_str("  return false;\n}\n");

    let pattern = value(&memory, "export const CANDIDATE_LINE")?;
    let scopes = between(
        pattern,
        r"/^\s*(?:[-*•·]\s+)?(?:\*\*|__)?\s*(",
        r")\s*(?:\[\s*~\s*([^\]]*?)\s*\])?\s*(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*(.*)$/i",
    )?;
    for (name, entries, candidate) in [
        ("labels", headings(&shared)?, false),
        ("scopes", scopes.split('|').collect(), true),
    ] {
        out.push_str(&format!("fn phone_reply_{name}(s: [u16]) -> bool {{\n"));
        for word in entries {
            let word = plain(word)?;
            out.push_str(&format!(
                "  if phone_reply_label(s,\"{word}\",{candidate}) {{ return true; }}\n"
            ));
        }
        out.push_str("  return false;\n}\n");
    }

    let pattern = between(value(&narration, "const ASKING_TITLE")?, "/^(?:", "$/")?;
    let (prefixes, rest) = pattern
        .split_once(")(?: |$)|^(?:")
        .ok_or_else(|| invalid(pattern))?;
    let (pending, suffix) = rest.split_once(')').ok_or_else(|| invalid(pattern))?;
    out.push_str("fn phone_reply_asking(s: [u16], plan: bool) -> bool {\n");
    for part in prefixes.split('|') {
        let prefix = plain(part)?;
        out.push_str(&format!(
            "  if phone_reply_title(s,\"{prefix}\") {{ return true; }}\n"
        ));
    }
    for base in pending.split('|') {
        let title = format!("{}{suffix}", plain(base)?);
        plain(&title)?;
        out.push_str(&format!(
            "  if phone_reply_exact(s,\"{title}\",false) {{ return true; }}\n"
        ));
    }
    for key in ["PLAN_HANDOFF_TITLE", "PLAN_HANDOFF_PENDING_TITLE"] {
        let raw = value(&narration, &format!("const {key}"))?;
        let body = if raw.starts_with("/*") {
            raw.split_once("*/").ok_or_else(|| invalid(key))?.1
        } else {
            raw
        };
        let title = literal(body)?;
        out.push_str(&format!(
            "  if plan && phone_reply_exact(s,\"{title}\",false) {{ return true; }}\n"
        ));
    }
    out.push_str("  return false;\n}\n");
    for key in ["FOLD_LINES", "FOLD_CHARS"] {
        let limit = value(&narration, &format!("const {key}"))?
            .parse::<u32>()
            .map_err(|_| invalid(key))?;
        if limit == 0 {
            return Err(invalid(key));
        }
        out.push_str(&format!(
            "fn phone_reply_{}() -> i64 {{ return {limit}; }}\n",
            key.to_ascii_lowercase()
        ));
    }
    let mark = literal(value(&narration, "const MARK")?)?;
    if mark != "› " {
        return Err(invalid("MARK"));
    }
    out.push_str(&format!(
        "fn phone_reply_mark() -> i64 {{ return {}; }}\n",
        mark.encode_utf16().next().unwrap()
    ));
    Ok(out)
}
