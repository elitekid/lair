pub fn is_file(path: &str) -> bool {
    std::path::Path::new(path).is_file()
}

/// Raw reparse data of the entry itself. Empty when it has none, and always empty outside Windows.
#[cfg(windows)]
pub fn reparse(path: &str) -> Vec<u8> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT};
    use windows_sys::Win32::System::{Ioctl::FSCTL_GET_REPARSE_POINT, IO::DeviceIoControl};
    let Ok(file) = std::fs::OpenOptions::new().access_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).open(path) else { return Vec::new() };
    let mut data = vec![0u8; 16 * 1024];
    let mut size = 0u32;
    // SAFETY: The handle stays open during the call and the length matches the buffer.
    let ok = unsafe {
        DeviceIoControl(file.as_raw_handle() as _, FSCTL_GET_REPARSE_POINT, std::ptr::null(), 0,
            data.as_mut_ptr().cast(), data.len() as u32, &mut size, std::ptr::null_mut())
    };
    data.truncate(if ok == 0 { 0 } else { size as usize });
    data
}

#[cfg(not(windows))]
pub fn reparse(_: &str) -> Vec<u8> {
    Vec::new()
}

/// UTF-16LE bytes from start to end as text.
pub fn wide(data: &[u8], start: i64, end: i64) -> String {
    let units: Vec<u16> = data.get(start as usize..end as usize).unwrap_or_default()
        .chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
    String::from_utf16_lossy(&units)
}
