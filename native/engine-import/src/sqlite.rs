// SQLite is compiled into the addon, so every OS reads the same version and
// nothing has to be installed. A connection is opened, stepped and dropped on
// one worker thread.
use super::io::Row;
use libsqlite3_sys::*;
use std::{
    ffi::{c_int, c_void, CString},
    sync::atomic::{AtomicBool, Ordering},
};
pub struct Db(*mut sqlite3);
impl Drop for Db {
    fn drop(&mut self) {
        unsafe {
            sqlite3_close(self.0);
        }
    }
}
struct Statement(*mut sqlite3_stmt);
impl Drop for Statement {
    fn drop(&mut self) {
        unsafe {
            sqlite3_finalize(self.0);
        }
    }
}
unsafe extern "C" fn stopped(flag: *mut c_void) -> c_int {
    (*flag.cast::<AtomicBool>()).load(Ordering::Relaxed) as c_int
}
impl Db {
    pub fn open(path: &str) -> Option<Self> {
        let path = CString::new(path).ok()?;
        let mut p = std::ptr::null_mut();
        let rc = unsafe {
            sqlite3_open_v2(
                path.as_ptr(),
                &mut p,
                SQLITE_OPEN_READONLY,
                std::ptr::null(),
            )
        };
        let db = Self(p);
        (rc == SQLITE_OK).then_some(db)
    }
    pub fn query(
        &self,
        sql: &str,
        args: &[&str],
        slot: c_int,
        limit: i64,
        cancel: &AtomicBool,
    ) -> Option<Vec<Row>> {
        let code = CString::new(sql).ok()?;
        let mut p = std::ptr::null_mut();
        // SQLite uses the borrowed arguments only until finalize. The statement
        // drops and the progress handler is cleared before this call returns.
        unsafe {
            sqlite3_progress_handler(
                self.0,
                512,
                Some(stopped),
                std::ptr::from_ref(cancel).cast_mut().cast(),
            );
            let result = (|| {
                if sqlite3_prepare_v2(self.0, code.as_ptr(), -1, &mut p, std::ptr::null_mut())
                    != SQLITE_OK
                    || p.is_null()
                {
                    return None;
                }
                let _stmt = Statement(p);
                for (i, x) in args.iter().enumerate() {
                    if sqlite3_bind_text(
                        p,
                        i as i32 + 1,
                        x.as_ptr().cast(),
                        x.len().try_into().ok()?,
                        None,
                    ) != 0
                    {
                        return None;
                    }
                }
                if slot > 0 && sqlite3_bind_int64(p, slot, limit) != 0 {
                    return None;
                }
                let text = |i| {
                    if sqlite3_column_type(p, i) != SQLITE_TEXT {
                        return String::new();
                    }
                    let bytes = sqlite3_column_text(p, i);
                    if bytes.is_null() {
                        return String::new();
                    }
                    String::from_utf8_lossy(std::slice::from_raw_parts(
                        bytes,
                        sqlite3_column_bytes(p, i) as usize,
                    ))
                    .into_owned()
                };
                let counted = sqlite3_column_count(p) > 4;
                let mut rows = Vec::new();
                while !cancel.load(Ordering::Relaxed) {
                    match sqlite3_step(p) {
                        SQLITE_ROW => {
                            let time = sqlite3_column_double(p, 3);
                            rows.push(Row {
                                id: text(0),
                                directory: text(1),
                                title: text(2),
                                updated: if time.is_finite() { time } else { 0. },
                                // A missing or NULL fifth column is -1.
                                messages: if counted && sqlite3_column_type(p, 4) != SQLITE_NULL {
                                    sqlite3_column_int64(p, 4)
                                } else {
                                    -1
                                },
                            });
                        }
                        SQLITE_DONE => return Some(rows),
                        _ => return None,
                    }
                }
                None
            })();
            sqlite3_progress_handler(self.0, 0, None, std::ptr::null_mut());
            result
        }
    }
}
