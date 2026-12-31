// Adapters for WHATWG resolution and the TLS clock.
use std::sync::OnceLock;
use std::time::Instant;

pub fn monotonic_ns() -> i64 {
    static ORIGIN: OnceLock<Instant> = OnceLock::new();
    ORIGIN
        .get_or_init(Instant::now)
        .elapsed()
        .as_nanos()
        .min(i64::MAX as u128) as i64
}

pub fn resolve_location(base: &str, location: &str) -> String {
    url::Url::parse(base)
        .and_then(|url| url.join(location))
        .map(String::from)
        .unwrap_or_default()
}
