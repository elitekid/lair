use std::{fs, io::Read};

pub fn bytes(path: &str, error: &mut i64) -> Vec<u8> {
    fs::read(path).unwrap_or_else(|e| {
        *error = e.raw_os_error().unwrap_or(-1).into();
        Vec::new()
    })
}

pub fn head(path: &str, buffer: &mut [u8]) -> i64 {
    fs::File::open(path)
        .and_then(|mut file| file.read(buffer))
        .map_or(-1, |n| n as i64)
}

pub fn entries(path: &str) -> Vec<String> {
    fs::read_dir(path)
        .and_then(|dir| dir.map(|entry| {
            entry.map(|e| e.file_name().to_string_lossy().into_owned())
        }).collect())
        .unwrap_or_default()
}

pub fn link(path: &str) -> String {
    fs::read_link(path).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

pub fn unix_millis() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(f64::NAN, |duration| duration.as_secs_f64() * 1000.0)
}

pub fn ps_stop() -> pruv_fs::Cancel {
    pruv_fs::new_cancel(-1)
}

pub fn ps_stop_end(_flag: pruv_fs::Cancel) -> bool {
    true
}

pub fn ps_env(name: &str, present: &mut bool) -> String {
    let value = std::env::var_os(name);
    *present = value.is_some();
    value.map_or_else(String::new, |v| v.to_string_lossy().into_owned())
}
