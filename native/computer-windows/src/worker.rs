use crate::{desktop, uia::Tree};
use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc::{self, Sender},
    },
    time::{Duration, Instant},
};
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};

type Job = Box<dyn FnOnce(&mut Option<Tree>) + Send>;
#[derive(Default)]
pub struct Automation(Option<Sender<Job>>);
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
const LIMIT: usize = 10;

struct Permit;
impl Drop for Permit {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::AcqRel);
    }
}

pub fn spawn(cleanup: bool, task: impl FnOnce() + Send + 'static) -> Result<(), String> {
    // Reserve a cleanup slot even if external providers have stalled.
    let ceiling = LIMIT + cleanup as usize;
    let active = ACTIVE.fetch_add(1, Ordering::AcqRel);
    let permit = Permit;
    if active >= ceiling {
        return Err("Too many outstanding Windows calls".into());
    }
    std::thread::Builder::new()
        .name("lair-win32".into())
        .stack_size(8 * 1024 * 1024)
        .spawn(move || {
            let _permit = permit;
            desktop::init_dpi();
            unsafe {
                if RoInitialize(RO_INIT_MULTITHREADED).is_err() {
                    return;
                }
                task();
                RoUninitialize();
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn receive<T>(rx: mpsc::Receiver<Result<T, String>>, end: Instant) -> Result<T, String> {
    rx.recv_timeout(end.saturating_duration_since(Instant::now())).map_err(|e| match e {
        mpsc::RecvTimeoutError::Timeout => "Windows call timed out",
        mpsc::RecvTimeoutError::Disconnected => "Windows worker initialization or call failed",
    })?
}

// Some providers ignore COM timeouts. Never join a blocked third-party call
// from the Node thread. Bound abandoned workers and never replay an action.
pub fn run<T: Send + 'static>(
    ms: u64,
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let end = Instant::now() + Duration::from_millis(ms);
    let (tx, rx) = mpsc::channel();
    spawn(false, move || {
        if Instant::now() < end {
            let _ = tx.send(f());
        }
    })?;
    receive(rx, end)
}

impl Automation {
    pub fn started(&self) -> bool {
        self.0.is_some()
    }
    pub fn call<T: Send + 'static>(
        &mut self,
        ms: u64,
        f: impl FnOnce(&mut Tree, Instant) -> T + Send + 'static,
    ) -> Result<T, String> {
        let end = Instant::now() + Duration::from_millis(ms);
        if self.0.is_none() {
            let (queue, jobs) = mpsc::channel::<Job>();
            spawn(false, move || {
                let mut tree = None;
                while let Ok(job) = jobs.recv() {
                    job(&mut tree);
                }
            })?;
            self.0 = Some(queue);
        }
        let (tx, rx) = mpsc::channel();
        let job: Job = Box::new(move |tree| {
            let result = (|| {
                if tree.is_none() {
                    *tree = Some(unsafe { Tree::new() }.map_err(|e| e.to_string())?);
                }
                if Instant::now() >= end {
                    return Err("Automation deadline reached".into());
                }
                Ok(f(tree.as_mut().unwrap(), end))
            })();
            let _ = tx.send(result);
        });
        if self.0.as_ref().unwrap().send(job).is_err() {
            self.0.take();
            return Err("Automation worker unavailable".into());
        }
        // Keep the apartment and all retained handles across short scan deadlines.
        receive(rx, end)
    }
}
