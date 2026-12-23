use super::{guarded, history, io, kernel, limits, present, History};
use napi::{
    bindgen_prelude::{AsyncTask, Buffer},
    Env, Result, Task,
};
use napi_derive::napi;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

#[napi]
pub fn route(engine: String, op: String, thread: String, ready: bool) -> String {
    kernel::route(&engine, &op, &thread, ready)
}
#[napi]
pub fn copy_next(owned: bool, checked: bool, failed: bool, aborted: bool) -> String {
    kernel::copy_next(owned, checked, failed, aborted)
}
#[napi]
pub fn launch(engine: String) -> String {
    kernel::launch(&engine)
}
#[napi]
pub fn setting_names() -> Vec<String> {
    kernel::setting_names()
}
#[napi]
pub fn home(engine: String, root: String, env: HashMap<String, String>) -> String {
    io::scoped(
        io::Scope {
            env,
            ..Default::default()
        },
        || kernel::home(&engine, &root),
    )
    .0
}
#[napi(object, object_from_js = false)]
pub struct Source {
    pub source: String,
    pub engine: String,
    pub home: String,
    pub kind: String,
    pub account: Option<String>,
    pub account_name: Option<String>,
}
#[napi]
pub fn sources(bytes: &[u8], env: HashMap<String, String>) -> Vec<Source> {
    io::scoped(
        io::Scope {
            env,
            ..Default::default()
        },
        || kernel::sources(bytes),
    )
    .0
    .into_iter()
    .map(|a| {
        let account = present(a.account);
        Source {
            source: a.id,
            engine: a.engine,
            home: a.home,
            kind: a.kind,
            account_name: account.as_ref().map(|_| a.label),
            account,
        }
    })
    .collect()
}
#[napi(object, object_from_js = false)]
pub struct Listing {
    pub thread: String,
    pub title: String,
    pub updated_at: Option<String>,
    pub path: Option<String>,
    pub entrypoint: Option<String>,
    pub size: Option<f64>,
    pub messages: Option<f64>,
    pub maybe_open: Option<bool>,
}
#[napi(object, object_from_js = false)]
pub struct Scan {
    pub id: String,
    pub directory: String,
    pub title: String,
    pub updated_ms: f64,
}
#[napi(object, object_from_js = false)]
pub struct Output {
    pub error: Option<String>,
    pub path: Option<String>,
    pub identity: Option<String>,
    pub owned: bool,
    pub title: Option<String>,
    pub model: Option<String>,
    pub size: Option<f64>,
    pub skipped: f64,
    pub cwd: Option<String>,
    pub entrypoint: Option<String>,
    pub last_at: Option<String>,
    pub sample: Option<String>,
    pub mtime_ms: Option<f64>,
    pub list: Vec<Listing>,
    pub rows: Vec<Scan>,
    pub history: Option<History>,
}
#[napi]
pub struct Job {
    flag: Arc<AtomicBool>,
}
#[napi]
pub fn create_job() -> Job {
    Job {
        flag: Arc::default(),
    }
}
#[napi]
impl Job {
    #[napi]
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::Relaxed)
    }
    #[napi]
    pub fn run(
        &self,
        bytes: Buffer,
        flags: i32,
    ) -> AsyncTask<FileJob> {
        AsyncTask::new(FileJob {
            bytes,
            cancel: self.flag.clone(),
            flags,
        })
    }
}
pub struct FileJob {
    bytes: Buffer,
    cancel: Arc<AtomicBool>,
    flags: i32,
}
impl Task for FileJob {
    type Output = Output;
    type JsValue = Output;
    fn compute(&mut self) -> Result<Output> {
        let scope = io::Scope {
            cancel: self.cancel.clone(),
            flags: self.flags,
            ..Default::default()
        };
        let (result, scope) = guarded(|| io::scoped(scope, || {
            kernel::file_job(
                &self.bytes,
                limits::values()[5].into(),
                limits::values()[0].into(),
                kernel::export_limit(),
                limits::current(),
            )
        }))?;
        let out = result.output;
        let e = out.head;
        Ok(Output {
            error: present(out.error),
            path: present(out.path),
            identity: present(out.identity),
            owned: out.owned,
            title: present(out.title),
            model: present(out.model),
            size: (out.size >= 0).then_some(out.size as f64),
            skipped: out.skipped as f64,
            cwd: e.has_cwd.then_some(e.cwd),
            entrypoint: e.has_entry.then_some(e.entry),
            last_at: present(e.at),
            mtime_ms: (!out.sample.is_empty()).then_some(out.mtime),
            sample: present(out.sample),
            list: out
                .list
                .into_iter()
                .map(|r| Listing {
                    thread: r.thread,
                    title: r.title,
                    updated_at: present(r.updated),
                    path: present(r.path),
                    entrypoint: present(r.entry),
                    size: (r.size >= 0).then_some(r.size as f64),
                    messages: (r.messages.is_finite() && r.messages >= 0.).then_some(r.messages),
                    maybe_open: r.open.then_some(true),
                })
                .collect(),
            rows: scope
                .rows
                .into_iter()
                .map(|r| Scan {
                    id: r.id,
                    directory: r.directory,
                    title: r.title,
                    updated_ms: r.updated,
                })
                .collect(),
            history: result.history.map(history),
        })
    }
    fn resolve(&mut self, _: Env, out: Output) -> Result<Output> {
        Ok(out)
    }
}
