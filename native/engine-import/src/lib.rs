use napi::bindgen_prelude::{AsyncTask, Buffer, Either};
use napi::{Env, Task};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex};
use napi_derive::napi;

extern crate self as pruv_str;
include!(concat!(env!("OUT_DIR"), "/strings.rs"));
#[path = "system.rs"]
pub mod io;
mod native;
mod sqlite;
// Generated code in path.rs calls path_host::path at the crate root.
extern crate self as path_host;
use io::path;
mod kernel {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}

#[napi(object, object_from_js = false)]
pub struct Turn {
    pub prompt: String,
    pub reply: String,
    pub tools: f64,
    pub created_at: Option<String>,
    pub completed_at: Option<String>,
    pub clipped: Option<bool>,
}

#[napi(object, object_from_js = false)]
pub struct Item {
    pub text: String,
    pub status: Option<String>,
}

#[napi(object, object_from_js = false)]
pub struct Plan {
    pub items: Vec<Item>,
    pub at: Option<String>,
    pub more: Option<f64>,
}

#[napi(object, object_from_js = false)]
pub struct History {
    pub error: Option<String>,
    pub turns: Vec<Turn>,
    pub omitted_before: bool,
    pub model: Option<String>,
    pub title: Option<String>,
    pub last_plan: Option<Plan>,
}

fn present(text: String) -> Option<String> {
    (!text.is_empty()).then_some(text)
}

mod limits;

#[napi]
pub fn configure(asked: Vec<u32>) -> Vec<u32> {
    let Ok(input) = asked.as_slice().try_into() else {
        return Vec::new();
    };
    if !limits::configure(input) {
        return Vec::new();
    }
    let mut values = limits::values().to_vec();
    values.push(kernel::export_limit() as u32);
    values
}

#[napi(object, object_from_js = false)]
pub struct Listing {
    pub thread: String,
    pub title: String,
    pub updated_at: Option<String>,
    pub path: Option<String>,
    pub origin: Option<String>,
}

#[napi]
pub fn project_name(folder: String, fixed: String) -> String {
    kernel::project_name(&folder, &fixed)
}
#[napi]
pub fn qwen_project_name(folder: String, windows: bool) -> String {
    kernel::qwen_project_name(&folder, windows)
}
#[napi]
pub fn valid_thread(thread: String) -> bool {
    kernel::valid_thread(&thread)
}
#[napi]
pub fn shorten(value: String, units: u32) -> String {
    kernel::shorten(&value, units.into())
}

#[napi(object, object_from_js = false)]
pub struct ChildAction {
    pub error: Option<String>,
    pub target: Option<String>,
    pub signal: Option<String>,
    pub next: Option<String>,
    pub delay: u32,
    pub done: bool,
}

#[napi]
pub fn child_event(
    event: String,
    rpc: bool,
    group: bool,
    windows: bool,
    success: bool,
) -> ChildAction {
    let a = kernel::child_event(&event, rpc, group, windows, success);
    ChildAction {
        error: present(a.error),
        target: present(a.target),
        signal: present(a.signal),
        next: present(a.next),
        delay: a.delay as u32,
        done: a.done,
    }
}

#[napi(object, object_from_js = false)]
pub struct Binding {
    pub key: String,
    pub session: String,
}

#[napi]
pub fn bindings(bytes: &[u8]) -> Vec<Binding> {
    kernel::bindings(bytes, "-")
        .into_iter()
        .map(|entry| Binding {
            key: entry.key,
            session: entry.session,
        })
        .collect()
}

fn decode(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

fn history(record: kernel::data::Record) -> History {
    let turns = record
        .turns
        .into_iter()
        .map(|turn| Turn {
            prompt: decode(turn.prompt),
            reply: decode(turn.reply),
            tools: turn.tools as f64,
            created_at: turn.created,
            completed_at: turn.completed,
            clipped: turn.clipped.then_some(true),
        })
        .collect();
    let plan = record.plan;
    History {
        error: present(record.error),
        turns,
        omitted_before: record.omitted,
        model: present(record.model),
        title: present(record.title),
        last_plan: (!plan.items.is_empty()).then(|| Plan {
            items: plan
                .items
                .into_iter()
                .map(|item| Item {
                    text: item.text,
                    status: present(item.status),
                })
                .collect(),
            at: present(plan.at),
            more: (plan.more > 0).then_some(plan.more as f64),
        }),
    }
}

#[napi(object, object_from_js = false)]
pub struct ScanRow {
    pub id: String,
    pub cwd: String,
    pub ephemeral: bool,
    pub updated_at: Option<Either<f64, String>>,
    pub originator: Option<String>,
    pub source: Option<Either<String, bool>>,
}

#[napi(object, object_from_js = false)]
pub struct Step {
    pub heavy: bool,
    pub write: Option<Buffer>,
    pub done: bool,
    pub error: Option<String>,
    pub detail: Option<String>,
    pub rpc: bool,
    pub rpc_code: Option<f64>,
    pub history: Option<History>,
    pub list: Option<Vec<Listing>>,
    pub rows: Option<Vec<ScanRow>>,
}

impl From<kernel::rpc::Step> for Step {
    fn from(value: kernel::rpc::Step) -> Self {
        Self {
            write: (!value.write.is_empty()).then(|| value.write.into()),
            done: value.done,
            error: present(value.error),
            detail: present(value.detail),
            rpc: value.rpc,
            rpc_code: value.rpc_code.map(|code| code as f64),
            history: value.has_history.then(|| history(value.history)),
            list: value.has_list.then(|| {
                value.list.into_iter()
                    .map(|row| Listing {
                        thread: row.thread,
                        title: row.title,
                        updated_at: present(row.updated),
                        path: present(row.path),
                        origin: present(row.origin),
                    })
                    .collect()
            }),
            heavy: value.heavy,
            rows: value.has_rows.then(|| {
                value.rows.into_iter().map(|row| ScanRow {
                    id: row.id,
                    cwd: row.cwd,
                    ephemeral: row.ephemeral,
                    updated_at: row.numeric_time.map(Either::A)
                        .or_else(|| present(row.updated_at).map(Either::B)),
                    originator: present(row.originator),
                    source: row.source.map(Either::A).or_else(|| row.source_other.map(Either::B)),
                }).collect()
            }),
        }
    }
}

#[napi]
pub struct Dialogue {
    cancel: Arc<AtomicBool>,
    state: Arc<Mutex<kernel::rpc::Dialogue>>,
}

#[napi]
pub fn create_dialogue(
    mode: String,
    jsonrpc: bool,
    folder: String,
    thread: String,
    limit: u32,
    windows: bool,
) -> Dialogue {
    Dialogue {
        cancel: Arc::default(),
        state: Arc::new(Mutex::new(kernel::create_dialogue(
            &mode, jsonrpc, &folder, &thread, limit.into(), windows, limits::current(),
        ))),
    }
}

fn guarded<T>(call: impl FnOnce() -> T) -> napi::Result<T> {
    catch_unwind(AssertUnwindSafe(call))
        .map_err(|_| napi::Error::from_reason("invalid history"))
}

#[napi]
impl Dialogue {
    #[napi]
    pub fn start(&self) -> napi::Result<Step> {
        guarded(|| kernel::start(&mut self.state.lock().unwrap()).into())
    }

    #[napi]
    pub fn feed(&self, bytes: &[u8]) -> napi::Result<Step> {
        guarded(|| kernel::feed(&mut self.state.lock().unwrap(), bytes).into())
    }

    #[napi]
    pub fn work(&self) -> AsyncTask<DialogueWork> {
        AsyncTask::new(DialogueWork(self.state.clone(), self.cancel.clone()))
    }

    #[napi]
    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::Relaxed);
        // Never block the event loop on a running task. The host drops late results.
        if let Ok(mut state) = self.state.try_lock() {
            kernel::cancel(&mut state);
        }
    }
}

pub struct DialogueWork(Arc<Mutex<kernel::rpc::Dialogue>>, Arc<AtomicBool>);

impl Task for DialogueWork {
    type Output = kernel::rpc::Step;
    type JsValue = Step;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let scope = io::Scope {
            cancel: self.1.clone(),
            ..Default::default()
        };
        guarded(|| io::scoped(scope, || kernel::work(&mut self.0.lock().unwrap())).0)
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> napi::Result<Step> {
        guarded(|| output.into())
    }
}

#[napi]
pub fn iso_of(value: String) -> Option<String> {
    present(kernel::iso_of(&value))
}

#[napi]
pub fn folder_key(folder: String) -> String {
    kernel::folder_key(&folder)
}
