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
        Arc, Mutex,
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
    pub skipped: f64,
    pub list: Vec<Listing>,
    pub rows: Vec<Scan>,
    pub history: Option<History>,
    /// Rows counted by folder on the worker, when a scanner asked for them.
    pub count: u32,
    pub adds: Vec<ScanAdd>,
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
        scanner: Option<&Scanner>,
    ) -> AsyncTask<FileJob> {
        AsyncTask::new(FileJob {
            bytes,
            cancel: self.flag.clone(),
            flags,
            group: scanner.map(|s| s.shared.clone()),
        })
    }
}
pub struct FileJob {
    bytes: Buffer,
    cancel: Arc<AtomicBool>,
    flags: i32,
    group: Option<Arc<kernel::scan::Scanner>>,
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
        let mut rows = scope.rows;
        let mut count = 0;
        let mut grouped = Vec::new();
        if let Some(scanner) = &self.group {
            let taken = std::mem::take(&mut rows)
                .into_iter()
                .map(|r| kernel::scan::Conversation {
                    id: r.id,
                    folder: r.directory,
                    time: r.updated,
                })
                .collect::<Vec<_>>();
            count = taken.len() as u32;
            // Grouping stops with the job's cancellation; its partial counts are discarded.
            let scope = io::Scope {
                cancel: self.cancel.clone(),
                ..Default::default()
            };
            let (found, _) =
                guarded(|| io::scoped(scope, || kernel::scan_conversations(scanner, &taken)))?;
            grouped = adds(found);
        }
        Ok(Output {
            error: present(out.error),
            path: present(out.path),
            identity: present(out.identity),
            owned: out.owned,
            title: present(out.title),
            model: present(out.model),
            skipped: out.skipped as f64,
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
            count,
            adds: grouped,
            rows: rows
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

// Previous-work scan. The kernel owns rows and walk state. JS owns timers.
#[napi(object)]
pub struct ScanAdd {
    pub folder: String,
    pub count: f64,
    pub approx: bool,
    pub lair: f64,
    pub human: f64,
    pub last_ms: Option<f64>,
}
fn adds(list: Vec<kernel::scan::Add>) -> Vec<ScanAdd> {
    list.into_iter()
        .map(|a| ScanAdd {
            folder: a.folder,
            count: a.count as f64,
            approx: a.approx,
            lair: a.lair as f64,
            human: a.human as f64,
            last_ms: a.has_last.then_some(a.last),
        })
        .collect()
}
#[napi(object, object_from_js = false)]
pub struct ScanSlice {
    pub spent: u32,
    pub done: bool,
    pub names: Vec<String>,
    pub adds: Vec<ScanAdd>,
}
#[napi(object)]
pub struct ScanThread {
    pub id: String,
    pub cwd: String,
    pub ephemeral: bool,
    pub time: f64,
    pub originator: Option<String>,
    pub source: Option<String>,
    pub other: bool,
}
#[napi]
pub struct Scanner {
    shared: Arc<kernel::scan::Scanner>,
    cancel: Arc<AtomicBool>,
}
#[napi]
pub fn create_scanner(engine: String, home: String, bound: Vec<String>) -> Scanner {
    Scanner {
        shared: Arc::new(kernel::scan_scanner(engine, home, &bound, limits::values()[5].into())),
        cancel: Arc::default(),
    }
}
#[napi]
impl Scanner {
    #[napi]
    pub fn walk(&self, kind: String, name: String, first: i64, stride: i64) -> Walk {
        Walk {
            shared: self.shared.clone(),
            state: Arc::new(Mutex::new(kernel::scan_walk(&kind, &name, first, stride))),
            cancel: self.cancel.clone(),
        }
    }
    /// Stop every walk of this scanner at its next entry.
    #[napi]
    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::Relaxed)
    }
    #[napi]
    pub fn threads(
        &self,
        rows: Vec<ScanThread>,
        board: &mut Board,
        suggested: &mut Suggested,
    ) -> Batch {
        let rows = rows
            .into_iter()
            .map(|r| kernel::scan::Thread {
                id: r.id,
                cwd: r.cwd,
                ephemeral: r.ephemeral,
                time: r.time,
                originator: r.originator.unwrap_or_default(),
                has_source: r.source.is_some(),
                source: r.source.unwrap_or_default(),
                other: r.other,
            })
            .collect::<Vec<_>>();
        let adds = adds(kernel::scan_threads(&self.shared, &rows));
        board.add_all("codex".into(), adds, suggested)
    }
}
#[napi]
pub struct Walk {
    shared: Arc<kernel::scan::Scanner>,
    state: Arc<Mutex<kernel::scan::Walk>>,
    cancel: Arc<AtomicBool>,
}
#[napi]
impl Walk {
    #[napi]
    pub fn step(&self, flags: i32) -> AsyncTask<WalkStep> {
        AsyncTask::new(WalkStep {
            shared: self.shared.clone(),
            state: self.state.clone(),
            cancel: self.cancel.clone(),
            flags,
        })
    }
}
pub struct WalkStep {
    shared: Arc<kernel::scan::Scanner>,
    state: Arc<Mutex<kernel::scan::Walk>>,
    cancel: Arc<AtomicBool>,
    flags: i32,
}
fn scoped<T>(cancel: &Arc<AtomicBool>, flags: i32, call: impl FnOnce() -> T) -> napi::Result<T> {
    let scope = io::Scope {
        cancel: cancel.clone(),
        flags,
        ..Default::default()
    };
    guarded(|| io::scoped(scope, call).0)
}
impl Task for WalkStep {
    type Output = kernel::scan::Step;
    type JsValue = ScanSlice;
    fn compute(&mut self) -> Result<Self::Output> {
        scoped(&self.cancel, self.flags, || {
            kernel::scan_step(&mut self.state.lock().unwrap(), &self.shared)
        })
    }
    fn resolve(&mut self, _: Env, out: Self::Output) -> Result<ScanSlice> {
        Ok(ScanSlice {
            spent: out.used as u32,
            done: out.done,
            names: out.names,
            adds: adds(out.adds),
        })
    }
}

#[napi(object, object_from_js = false)]
pub struct ScanGuides {
    pub kiro: bool,
    pub folders: Vec<String>,
}
pub struct GuideTask {
    home: String,
    kiro: String,
    cancel: Arc<AtomicBool>,
    flags: i32,
}
impl Task for GuideTask {
    type Output = kernel::scan::Guides;
    type JsValue = ScanGuides;
    fn compute(&mut self) -> Result<Self::Output> {
        scoped(&self.cancel, self.flags, || kernel::scan_guides(&self.home, &self.kiro))
    }
    fn resolve(&mut self, _: Env, out: Self::Output) -> Result<ScanGuides> {
        Ok(ScanGuides {
            kiro: out.kiro,
            folders: out.keys,
        })
    }
}
#[napi]
pub fn scan_guides(home: String, kiro: String, flags: i32) -> AsyncTask<GuideTask> {
    AsyncTask::new(GuideTask {
        home,
        kiro,
        cancel: Arc::default(),
        flags,
    })
}

#[napi(object)]
pub struct Repo {
    pub key: String,
    pub root: String,
    pub name: String,
}
#[napi(object, object_from_js = false)]
pub struct Facts {
    pub other: Option<String>,
    pub branch: Option<String>,
    pub repo: Option<Repo>,
}
pub struct InspectTask {
    folder: String,
    roots: Vec<String>,
    flags: i32,
}
impl Task for InspectTask {
    type Output = kernel::scan::Facts;
    type JsValue = Facts;
    fn compute(&mut self) -> Result<Self::Output> {
        scoped(&Arc::default(), self.flags, || kernel::scan_inspect(&self.folder, &self.roots))
    }
    fn resolve(&mut self, _: Env, out: Self::Output) -> Result<Facts> {
        Ok(Facts {
            other: present(out.other),
            branch: present(out.branch),
            repo: out.repo.then_some(Repo {
                key: out.key,
                root: out.root,
                name: out.label,
            }),
        })
    }
}
#[napi]
pub fn inspect_folder(folder: String, roots: Vec<String>, flags: i32) -> AsyncTask<InspectTask> {
    AsyncTask::new(InspectTask {
        folder,
        roots,
        flags,
    })
}

#[napi(object, object_from_js = false)]
pub struct RowUse {
    pub engine: String,
    pub count: f64,
    pub approx: bool,
}
#[napi(object, object_from_js = false)]
pub struct FolderRow {
    pub id: String,
    pub folder: String,
    pub name: String,
    pub last_ms: Option<f64>,
    pub engines: Vec<RowUse>,
    pub lair_count: f64,
    pub branch: Option<String>,
    pub repo: Option<Repo>,
    pub other: Option<String>,
    pub broad: Option<bool>,
}
fn row(r: kernel::board::Row) -> FolderRow {
    FolderRow {
        id: r.id.to_string(),
        folder: r.folder,
        name: r.name,
        last_ms: r.has_last.then_some(r.last),
        engines: r
            .uses
            .into_iter()
            .map(|u| RowUse {
                engine: u.engine,
                count: u.count as f64,
                approx: u.approx,
            })
            .collect(),
        lair_count: r.lair as f64,
        branch: present(r.branch),
        repo: r.repo.then_some(Repo {
            key: r.key,
            root: r.root,
            name: r.label,
        }),
        other: present(r.other),
        broad: r.broad.then_some(true),
    }
}
#[napi(object, object_from_js = false)]
pub struct RowPage {
    pub rows: Vec<FolderRow>,
    pub end: f64,
    pub more: bool,
    pub total: f64,
    pub folded: f64,
}
fn page(p: kernel::board::Page) -> RowPage {
    RowPage {
        rows: p.rows.into_iter().map(row).collect(),
        end: p.end as f64,
        more: p.more,
        total: p.total as f64,
        folded: p.folded as f64,
    }
}
#[napi(object, object_from_js = false)]
pub struct Batch {
    pub fresh: Vec<f64>,
    pub folders: f64,
    pub conversations: Option<f64>,
}
#[napi]
pub struct Board {
    keys: kernel::board::Keys,
    state: kernel::board::Board,
}
#[napi]
pub fn create_board() -> Board {
    Board {
        keys: kernel::board_keys(),
        state: kernel::board_new(),
    }
}
#[napi]
impl Board {
    #[napi]
    pub fn add_all(
        &mut self,
        engine: String,
        adds: Vec<ScanAdd>,
        suggested: &mut Suggested,
    ) -> Batch {
        let adds = adds.into_iter().map(|a| {
            let last = a.last_ms;
            (a.folder, a.count as i64, a.approx, a.lair as i64, a.human as i64, last)
        });
        self.apply(&engine, adds, suggested)
    }
    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub fn inspected(
        &mut self,
        line: i64,
        other: Option<String>,
        branch: Option<String>,
        repo: Option<Repo>,
        broad: bool,
        suggested: &mut Suggested,
    ) {
        let has = repo.is_some();
        let repo = repo.unwrap_or(Repo {
            key: String::new(),
            root: String::new(),
            name: String::new(),
        });
        let suggest = kernel::board_inspected(
            &mut self.state,
            line,
            &other.unwrap_or_default(),
            &branch.unwrap_or_default(),
            has,
            &repo.key,
            &repo.root,
            &repo.name,
            broad,
        );
        if suggest {
            self.suggest(line, suggested);
        }
    }
    #[napi]
    pub fn folder_of(&self, line: i64) -> String {
        kernel::board_folder_of(&self.state, line)
    }
    #[napi]
    pub fn page(&mut self, offset: i64) -> RowPage {
        page(kernel::board_page(&mut self.state, offset))
    }
    #[napi]
    pub fn main_page(&self, offset: i64) -> RowPage {
        page(kernel::board_main_page(&self.state, offset))
    }
    #[napi]
    pub fn line_of(&self, id: i64) -> Option<FolderRow> {
        kernel::board_line_of(&self.state, id).into_iter().next().map(row)
    }
}
impl Board {
    /// Add scanner counts in order, remembering the folders to suggest. Returns the new lines.
    fn apply(
        &mut self,
        engine: &str,
        adds: impl Iterator<Item = (String, i64, bool, i64, i64, Option<f64>)>,
        suggested: &mut Suggested,
    ) -> Batch {
        let mut fresh = Vec::new();
        let mut conversations = None;
        for (folder, count, approx, lair, human, last) in adds {
            let next = kernel::board_size_of(&self.state);
            let place = kernel::board_place(&mut self.keys, &folder, next);
            let a = kernel::board_add(
                &mut self.state,
                place,
                &folder,
                engine,
                count,
                approx,
                lair,
                human,
                last.unwrap_or_default(),
                last.is_some(),
            );
            if a.fresh {
                fresh.push(a.line as f64);
            }
            if a.suggest {
                self.suggest(a.line, suggested);
            }
            conversations = Some(a.conversations as f64);
        }
        Batch {
            fresh,
            folders: kernel::board_size_of(&self.state) as f64,
            conversations,
        }
    }
    fn suggest(&self, line: i64, suggested: &mut Suggested) {
        let folder = kernel::board_folder_of(&self.state, line);
        kernel::suggested_remember(&mut suggested.state, &folder)
    }
}
#[napi]
pub struct Suggested {
    state: kernel::board::Suggested,
}
#[napi]
pub fn create_suggested() -> Suggested {
    Suggested {
        state: kernel::suggested_new(),
    }
}
#[napi]
impl Suggested {
    #[napi]
    pub fn remember(&mut self, folder: String) {
        kernel::suggested_remember(&mut self.state, &folder)
    }
    #[napi]
    pub fn has(&self, folder: String) -> bool {
        kernel::suggested_has(&self.state, &folder)
    }
}
