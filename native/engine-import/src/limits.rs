use super::kernel;
use std::sync::OnceLock;

// One immutable configuration per addon.
// A different host configuration must never change an in-flight parse.
static APPLIED: OnceLock<[u32; 8]> = OnceLock::new();

fn settings([window, line, turns, reply, total, head, items, text]: [u32; 8]) -> kernel::Limits {
    kernel::Limits {
        window: window.into(),
        line: line.into(),
        turns: turns.into(),
        reply: reply.into(),
        total: total.into(),
        head: head.into(),
        items: items.into(),
        text: text.into(),
    }
}

pub fn configure(asked: [u32; 8]) -> bool {
    let effective = kernel::effective_limits(settings(asked));
    if !effective.rejected.is_empty() {
        return false;
    }
    let l = effective.applied;
    let actual = [
        l.window, l.line, l.turns, l.reply, l.total, l.head, l.items, l.text,
    ]
    .map(|n| n as u32);
    actual == asked && *APPLIED.get_or_init(|| actual) == asked
}

pub fn values() -> [u32; 8] {
    *APPLIED.get().expect("engine-import: missing limits")
}

pub fn current() -> kernel::Limits {
    settings(values())
}
