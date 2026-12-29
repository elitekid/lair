// Extract only literal declarations. Fail the build on changes to their grammar.
use std::collections::HashSet;

fn invalid(item: &str) -> String {
    format!("unsupported phone view table: {item}")
}

fn read(module: &str) -> Result<String, String> {
    let path = format!("../../src/shared/{module}.ts");
    println!("cargo:rerun-if-changed={path}");
    std::fs::read_to_string(&path)
        .map(|s| s.replace("\r\n", "\n"))
        .map_err(|e| format!("{path}: {e}"))
}

fn value<'a>(source: &'a str, declaration: &str) -> Result<&'a str, String> {
    let prefix = format!("{declaration} = ");
    let mut starts = source
        .match_indices(&prefix)
        .filter(|(i, _)| *i == 0 || source.as_bytes()[*i - 1] == b'\n');
    let (i, _) = starts.next().ok_or_else(|| invalid(declaration))?;
    if starts.next().is_some() {
        return Err(invalid(declaration));
    }
    source[i + prefix.len()..]
        .split_once(";\n")
        .map(|(v, _)| v)
        .ok_or_else(|| invalid(declaration))
}

fn between<'a>(s: &'a str, prefix: &str, suffix: &str) -> Result<&'a str, String> {
    s.strip_prefix(prefix)
        .and_then(|v| v.strip_suffix(suffix))
        .ok_or_else(|| invalid(s))
}

fn word(s: &str) -> Result<&str, String> {
    let token = between(s, "'", "'")?;
    if token.is_empty()
        || !token
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
    {
        return Err(invalid(s));
    }
    Ok(token)
}

fn rows(s: &str) -> impl Iterator<Item = &str> {
    s.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("//"))
}

fn settings(out: &mut String) -> Result<(), String> {
    let source = read("settings-catalog")?;
    if value(&source, "const def")? != "(id: SettingId, scope: SettingScope, apply: 'request' | 'open', type: SettingDef['type'], page: SettingPage, row?: string,\n  extra: Partial<Pick<SettingDef, 'values' | 'dynamic'>> = {}): SettingDef => ({ id, scope, apply, type, page, ...(row ? { row } : {}), ...extra })" {
        return Err(invalid("def"));
    }
    let mut ids = HashSet::new();
    for line in rows(between(
        value(&source, "export const SETTING_IDS")?,
        "[\n",
        "\n] as const",
    )?) {
        if !ids.insert(word(between(line, "", ",")?)?) {
            return Err(invalid(line));
        }
    }
    if ids.is_empty() {
        return Err(invalid("SETTING_IDS"));
    }
    let catalog = value(
        &source,
        "export const SETTINGS: Readonly<Record<SettingId, SettingDef>>",
    )?;
    out.push_str("fn pv_setting(inout out: [u8], d: crate::json::JsonDocument, id: i64) -> () ! alloc {\n  phone_key(inout out,\"apply\");\n");
    for line in rows(between(catalog, "{\n", "\n}")?) {
        let (key, args) = between(line, "", "),")?
            .split_once(": def(")
            .ok_or_else(|| invalid(line))?;
        let key = word(key)?;
        let mut args = args.split(", ");
        let mut next = || word(args.next().ok_or_else(|| invalid(line))?);
        let id = next()?;
        let scope = next()?;
        let apply = next()?;
        let ty = next()?;
        let page = next()?;
        if key != id
            || !ids.remove(id)
            || !matches!(scope, "global" | "project" | "session")
            || !matches!(apply, "open" | "request")
            || !matches!(ty, "enum" | "bool" | "none")
        {
            return Err(invalid(line));
        }
        let row = args.next().map(word).transpose()?;
        if let Some(extra) = args.next() {
            if extra != "{ dynamic: 'new-chat-model' }" {
                let name = between(extra, "{ values: ", " }")?;
                if name.is_empty() || !name.bytes().all(|b| b.is_ascii_uppercase() || b == b'_') {
                    return Err(invalid(line));
                }
            }
        }
        if args.next().is_some() {
            return Err(invalid(line));
        }
        let mut json = format!(r#""{apply}""#);
        if apply == "open" {
            json.push_str(&format!(r#","open":{{"page":"{page}""#));
            if let Some(row) = row {
                json.push_str(&format!(r#","row":"{row}""#));
            }
            json.push('}');
        }
        out.push_str(&format!(
            "  if phone_is(d,id,\"{id}\") {{ phone_write(inout out,{json:?}); return; }}\n"
        ));
    }
    if !ids.is_empty() {
        return Err(invalid("SETTINGS missing definitions"));
    }
    // Unknown legacy IDs have no location.
    out.push_str("  phone_write(inout out,\"\\\"open\\\"\");\n}\n");
    Ok(())
}

fn topics(out: &mut String) -> Result<(), String> {
    let source = read("settings-topics")?;
    let list = value(
        &source,
        "export const SETTINGS_TOPICS: readonly SettingsTopic[]",
    )?;
    let mut ids = HashSet::new();
    let mut review = String::new();
    out.push_str("fn pv_topic_rows(inout out: [u8], d: crate::json::JsonDocument, done: i64, current: i64, linked: bool) -> () ! alloc {\n");
    for line in rows(between(list, "[\n", "\n]")?) {
        let fields: Vec<_> = between(line, "{ ", " },")?.split(", ").collect();
        if !(4..=5).contains(&fields.len()) {
            return Err(invalid(line));
        }
        let id = word(between(fields[0], "id: ", "")?)?;
        word(between(fields[1], "labelKey: ", "")?)?;
        word(between(fields[2], "textKey: ", "")?)?;
        let kind = word(between(fields[3], "kind: ", "")?)?;
        let only = fields.len() == 5;
        if !ids.insert(id)
            || !matches!(kind, "review" | "propose")
            || (only && fields[4] != "sessionOnly: true")
        {
            return Err(invalid(line));
        }
        if kind == "review" {
            review.push_str(&format!(
                "  if phone_is(d,id,\"{id}\") {{ return true; }}\n"
            ));
        }
        out.push_str(&format!(
            "  pv_topic(inout out,d,done,current,linked,{only},\"{id}\");\n"
        ));
    }
    if ids.is_empty() {
        return Err(invalid("SETTINGS_TOPICS"));
    }
    out.push_str("}\nfn pv_review(d: crate::json::JsonDocument, id: i64) -> bool ! alloc {\n");
    out.push_str(&review);
    out.push_str("  return false;\n}\n");
    Ok(())
}

fn budget_counts(out: &mut String) -> Result<(), String> {
    let source = read("request-budget")?;
    let display = read("../logic/budget-display")?;
    let keys = value(&source, "export const BUDGET_COUNT_KEYS")?;
    let parts = value(&display, "  const parts: BudgetPart[]")?;
    let mut entries = rows(between(parts, "[\n", "\n  ]")?);
    if entries.next() != Some("{ kind: 'time', used: budgetShownMinutes(budget, now), ...(unlimited ? {} : { limit: limits.timeMinutes }) },") {
        return Err(invalid("budget time"));
    }
    let mut ids = HashSet::new();
    out.push_str("fn pv_budget_counts(inout out: [u8], d: crate::json::JsonDocument, used: i64, limits: i64) -> () ! alloc\n  requires crate::json::doc_members(d)\n{\n");
    for raw in between(keys, "[", "] as const")?.split(", ") {
        let key = word(raw)?;
        let expected = format!("{{ kind: '{key}', used: used.{key}, ...(unlimited ? {{}} : {{ limit: limits.{key} }}) }},");
        if !ids.insert(key) || entries.next() != Some(expected.as_str()) {
            return Err(invalid(key));
        }
        out.push_str(&format!("  pv_part(inout out,d,used,limits,\"{key}\");\n"));
    }
    if entries.next() != Some("...extra,") || entries.next().is_some() {
        return Err(invalid("budget parts"));
    }
    out.push_str("}\n");
    Ok(())
}

pub fn phone_view_tables() -> Result<String, String> {
    let mut out = String::new();
    for (module, key, name) in [
        ("session-run", "PANES_MAX", "pv_panes_max"),
        ("conversation-color", "CONVERSATION_TAG_MAX", "pv_tag_max"),
        ("project", "PROJECT_FOLDER_LIMIT", "pv_folder_max"),
    ] {
        let source = read(module)?;
        let raw = value(&source, &format!("export const {key}"))?;
        let n = raw.parse::<i64>().map_err(|_| invalid(key))?;
        if n <= 0 || n.to_string() != raw {
            return Err(invalid(key));
        }
        out.push_str(&format!("fn {name}() -> i64 {{ return {n}; }}\n"));
    }
    settings(&mut out)?;
    topics(&mut out)?;
    budget_counts(&mut out)?;
    Ok(out)
}
