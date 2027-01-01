//! libspeechd 0.12.0 release candidates (Ubuntu 24.04) treat the end of the daemon socket as "no data yet" and read it
//! forever. One CPU core stays busy, and a speech call waiting for a reply never returns, which blocks the app quit.

use napi_derive::napi;
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::io::{DupFlags, dup3};
use rustix::net::{SocketAddrUnix, getpeername};
use std::{
    env, fs,
    mem::ManuallyDrop,
    os::fd::{BorrowedFd, FromRawFd, OwnedFd},
};

/// Puts a write-only /dev/null on each speech-dispatcher socket whose daemon is gone. The next read of libspeechd
/// fails, so its own broken-socket path wakes the waiting caller and closes the descriptor.
#[napi]
pub fn release_dead_speech_sockets() {
    let address = env::var("SPEECHD_ADDRESS").unwrap_or_default();
    let custom = address.strip_prefix("unix_socket:").map(str::as_bytes);
    let Ok(descriptors) = fs::read_dir("/proc/self/fd") else {
        return;
    };
    for entry in descriptors.flatten() {
        let Some(raw) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse().ok())
        else {
            continue;
        };
        // SAFETY: only queried; a number closed meanwhile makes the calls fail.
        let fd = unsafe { BorrowedFd::borrow_raw(raw) };
        let Ok(Some(peer)) = getpeername(fd) else {
            continue;
        };
        let Ok(peer) = SocketAddrUnix::try_from(peer) else {
            continue;
        };
        let speech = peer
            .path_bytes()
            .is_some_and(|path| path.ends_with(b"/speechd.sock") || custom == Some(path));
        if !speech {
            continue;
        }
        let mut set = [PollFd::new(&fd, PollFlags::RDHUP)];
        if poll(&mut set, Some(&Timespec::default())).is_err()
            || !set[0]
                .revents()
                .intersects(PollFlags::RDHUP | PollFlags::HUP)
        {
            continue;
        }
        let Ok(null) = fs::OpenOptions::new().write(true).open("/dev/null") else {
            continue;
        };
        // SAFETY: libspeechd keeps owning this number and closes it, so it is not closed here.
        let mut target = ManuallyDrop::new(unsafe { OwnedFd::from_raw_fd(raw) });
        let _ = dup3(&null, &mut target, DupFlags::CLOEXEC);
    }
}
