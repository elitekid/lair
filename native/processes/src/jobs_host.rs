use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Row {
    pub pid: i64,
    pub parent: i64,
    /// Creation time, or the negated Win32 error if the process could not be opened.
    pub started: i64,
}

pub fn current() -> i64 {
    std::process::id().into()
}

pub fn elapsed(clock: &Instant) -> i64 {
    clock.elapsed().as_millis() as i64
}

pub fn wait(ms: i64) {
    std::thread::sleep(Duration::from_millis(ms.max(0) as u64));
}

pub use platform::*;

#[cfg(not(windows))]
mod platform {
    use super::Row;

    const UNSUPPORTED: i64 = 50;
    pub struct Handle;
    pub fn create(err: &mut i64) -> Handle { *err = UNSUPPORTED; Handle }
    pub fn limit(_: &Handle) -> i64 { UNSUPPORTED }
    pub fn open(_: i64, _: bool, err: &mut i64) -> Handle { create(err) }
    pub fn time(_: &Handle) -> i64 { 0 }
    pub fn exited(_: &Handle) -> i64 { 0 }
    pub fn assign(_: &Handle, _: &Handle) -> i64 { UNSUPPORTED }
    pub fn snapshot(_: &mut i64, err: &mut i64) -> Handle { create(err) }
    pub fn next(_: &Handle, _: bool, err: &mut i64) -> Option<Row> { *err = UNSUPPORTED; None }
    pub fn member(_: &Handle, _: &Handle) -> bool { false }
    pub fn clear(_: &mut Handle) {}
    pub fn terminate(_: &Handle) {}
    pub fn count(_: &Handle) -> i64 { -1 }
}

#[cfg(windows)]
mod platform {
    use super::Row;
    use std::mem::{size_of, zeroed};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{
        GetLastError, ERROR_INVALID_PARAMETER, ERROR_NO_MORE_FILES, FILETIME, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::System::{
        Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS},
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JobObjectBasicAccountingInformation,
            JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
            TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        SystemInformation::GetSystemTimePreciseAsFileTime,
        Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
    };

    pub struct Handle(Option<OwnedHandle>);

    impl Handle {
        fn raw(&self) -> HANDLE {
            self.0.as_ref().map_or(null_mut(), AsRawHandle::as_raw_handle)
        }

        // Only newly owned job, process and snapshot handles enter here.
        unsafe fn from_call(raw: HANDLE, err: &mut i64) -> Self {
            if raw.is_null() || raw == INVALID_HANDLE_VALUE {
                *err = GetLastError().into();
                return Self(None);
            }
            *err = 0;
            Self(Some(OwnedHandle::from_raw_handle(raw)))
        }
    }

    pub fn create(err: &mut i64) -> Handle {
        unsafe { Handle::from_call(CreateJobObjectW(null(), null()), err) }
    }

    pub fn limit(job: &Handle) -> i64 {
        unsafe {
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(job.raw(), JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32) == 0 {
                return GetLastError().into();
            }
        }
        0
    }

    pub fn open(pid: i64, assign: bool, err: &mut i64) -> Handle {
        let Ok(pid) = u32::try_from(pid) else {
            *err = ERROR_INVALID_PARAMETER.into();
            return Handle(None);
        };
        let mut rights = PROCESS_QUERY_LIMITED_INFORMATION;
        if assign { rights |= PROCESS_SET_QUOTA | PROCESS_TERMINATE; }
        unsafe { Handle::from_call(OpenProcess(rights, 0, pid), err) }
    }

    fn ticks(value: FILETIME) -> i64 {
        (i64::from(value.dwHighDateTime) << 32) | i64::from(value.dwLowDateTime)
    }

    fn times(process: &Handle) -> (i64, i64) {
        unsafe {
            let mut start = zeroed();
            let mut exit = zeroed();
            let mut kernel = zeroed();
            let mut user = zeroed();
            if GetProcessTimes(process.raw(), &mut start, &mut exit, &mut kernel, &mut user) == 0 { return (0, 0); }
            (ticks(start), ticks(exit))
        }
    }

    // Creation time, which a process keeps while it is still exiting.
    pub fn time(process: &Handle) -> i64 {
        times(process).0
    }

    pub fn exited(process: &Handle) -> i64 {
        times(process).1
    }

    pub fn assign(job: &Handle, process: &Handle) -> i64 {
        unsafe {
            if AssignProcessToJobObject(job.raw(), process.raw()) == 0 { return GetLastError().into(); }
        }
        0
    }

    pub fn clear(job: &mut Handle) {
        job.0 = None;
    }

    pub fn member(job: &Handle, process: &Handle) -> bool {
        let mut inside = 0;
        unsafe { IsProcessInJob(process.raw(), job.raw(), &mut inside) != 0 && inside != 0 }
    }

    pub fn snapshot(cutoff: &mut i64, err: &mut i64) -> Handle {
        unsafe {
            let mut before = zeroed();
            GetSystemTimePreciseAsFileTime(&mut before);
            *cutoff = ticks(before);
            Handle::from_call(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0), err)
        }
    }

    pub fn next(snap: &Handle, first: bool, err: &mut i64) -> Option<Row> {
        unsafe {
            let mut entry: PROCESSENTRY32W = zeroed();
            entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
            let ok = if first {
                Process32FirstW(snap.raw(), &mut entry)
            } else {
                Process32NextW(snap.raw(), &mut entry)
            };
            if ok == 0 {
                let code = GetLastError();
                *err = if code == ERROR_NO_MORE_FILES { 0 } else { code.into() };
                return None;
            }
            let pid = i64::from(entry.th32ProcessID);
            let mut access = 0;
            let process = open(pid, false, &mut access);
            let started = if access == 0 { time(&process) } else { -access };
            Some(Row { pid, parent: entry.th32ParentProcessID.into(), started })
        }
    }

    pub fn terminate(job: &Handle) {
        unsafe { TerminateJobObject(job.raw(), 1); }
    }

    pub fn count(job: &Handle) -> i64 {
        unsafe {
            let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = zeroed();
            if QueryInformationJobObject(job.raw(), JobObjectBasicAccountingInformation,
                (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, null_mut()) == 0 {
                return -1;
            }
            info.ActiveProcesses.into()
        }
    }
}
