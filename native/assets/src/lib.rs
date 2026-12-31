use napi::{
    Env, Result, Task,
    bindgen_prelude::{Array, AsyncTask, BufferSlice, Either, Object, Uint8ArraySlice},
};
use napi_derive::napi;
use std::sync::Arc;

extern crate self as pruv_crypto;
extern crate self as pruv_fs;
extern crate self as pruv_str;
include!(concat!(env!("OUT_DIR"), "/bridges.rs"));
// Generated path code in bridge/fs calls path_host::path at the crate root.
extern crate self as path_host;
mod path {
    pub(crate) use crate::filesystem::*;
}
pub use filesystem::{Cancel, Entry, Info, share_cancel, access, cancelled, close, last_os_error, lstat, new_cancel, open_read, pread_into, read_next, readdir, readdir_cancel_checked, stat};
pub use crypto::{
    Ed25519, Sha256, ed25519_begin, ed25519_finish, ed25519_update, sha256_begin, sha256_finish,
    sha256_finish_into, sha256_update,
};
pub use filesystem::{CancelScope, enter_cancel, interrupted, leave_cancel};
pub use filesystem::{basename, dirname, is_windows, join, realpath, resolve};
pub use strings::{utf8_error_at, utf8_to_string};

// pruv_fs::Info omits uid. Project all Unix fields from the same syscall,
// including the full device and inode bit patterns. Policy lives in Pruv.
#[derive(Clone, Debug, PartialEq)]
pub struct CldUnix {
    pub regular: bool,
    pub size: i64,
    pub uid: i64,
    pub mode: i64,
    pub dev: i64,
    pub ino: i64,
}

#[cfg(unix)]
fn cld_metadata(raw: std::io::Result<std::fs::Metadata>, os: &mut i64) -> Option<CldUnix> {
    use std::os::unix::fs::MetadataExt;
    let m = raw.map_err(|e| *os = i64::from(e.raw_os_error().unwrap_or_default())).ok()?;
    Some(CldUnix {
        regular: m.is_file(), size: m.len() as i64, uid: m.uid().into(),
        mode: m.mode().into(), dev: m.dev() as i64, ino: m.ino() as i64,
    })
}

#[cfg(unix)]
pub fn cld_symlink_metadata(path: &str, os: &mut i64) -> Option<CldUnix> {
    cld_metadata(std::fs::symlink_metadata(path), os)
}

#[cfg(unix)]
pub fn cld_file_metadata(file: &std::fs::File, os: &mut i64) -> Option<CldUnix> {
    cld_metadata(file.metadata(), os)
}

// The shared verifier links both signatures. Windows uses pruv_fs directly.
#[cfg(windows)]
pub fn cld_symlink_metadata(_: &str, _: &mut i64) -> Option<CldUnix> { None }
#[cfg(windows)]
pub fn cld_file_metadata(_: &std::fs::File, _: &mut i64) -> Option<CldUnix> { None }

#[allow(warnings)]
mod verifier {
    include!(concat!(env!("OUT_DIR"), "/verifier.rs"));
}

#[allow(warnings)]
mod p {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}

#[napi]
pub fn svg(text: String, limit: f64, arities: Uint8ArraySlice<'_>) -> bool {
    p::svg(&text, limit, &arities)
}

#[napi(object, object_from_js = false)]
pub struct ThemeEntry {
    pub path: String,
    pub method: u32,
    pub offset: u32,
    pub compressed_bytes: u32,
    pub bytes: u32,
    pub crc: u32,
}
#[napi]
pub fn archive_name(name: String) -> i64 {
    p::archive_name(&name)
}

fn theme_entry(path: String, m: p::Member) -> ThemeEntry {
    ThemeEntry {
        path,
        method: m.method as u32,
        offset: m.data as u32,
        compressed_bytes: m.packed as u32,
        bytes: m.bytes as u32,
        crc: m.crc as u32,
    }
}

#[napi(object, object_to_js = false)]
pub struct ThemeRules {
    pub manifest: String,
    pub signature_root: String,
    pub zip_name_limit: i64,
    pub signatures: i64,
    pub prefixes: Vec<String>,
    pub classes: napi::bindgen_prelude::Uint8Array,
    pub bounds: Vec<i64>,
    pub extensions: Vec<String>,
}

#[napi(object, object_from_js = false)]
pub struct ThemeMembers {
    pub members: Vec<ThemeEntry>,
    pub roles: Vec<i64>,
}

#[napi]
pub fn theme_members(
    data: Uint8ArraySlice<'_>, max_count: u32, limit: u32, rules: ThemeRules,
) -> Either<i64, ThemeMembers> {
    let end = p::theme_end(&data);
    let Some(ThemeDirectory { plan: ThemePlan(rows, paths), roles, .. }) =
        theme_index(&data, end, data.len() as i64, max_count, limit, rules)
    else { return Either::A(end) };
    let members = paths.into_iter().zip(rows).map(|(path, m)| theme_entry(path, m)).collect();
    Either::B(ThemeMembers { members, roles })
}

#[napi]
pub struct ZipReader(Arc<Cancel>);

#[napi]
impl ZipReader {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self(Arc::new(new_cancel(-1)))
    }
    #[napi]
    pub fn cancel(&self) {
        self.0.cancel();
    }
    #[napi]
    pub fn read(
        &self,
        path: napi::bindgen_prelude::Utf16String,
        limit: u32,
        unix_id: u32,
        listing: Option<String>,
        mac: Option<bool>,
        swaps: Option<u32>,
    ) -> AsyncTask<ReadIndex> {
        AsyncTask::new(ReadIndex {
            path: String::from_utf16(&path).ok(),
            limit,
            unix_id,
            listing,
            links: mac.zip(swaps),
            cancelled: self.0.clone(),
        })
    }
}

#[napi(object, object_from_js = false)]
pub struct ArchiveIndex {
    pub compared: bool,
    pub checked: Option<bool>,
    pub link_error: Option<u32>,
    pub error_code: u32,
    pub error_name: String,
    pub error_index: i64,
}

pub struct ReadIndex {
    links: Option<(bool, u32)>,
    listing: Option<String>,
    path: Option<String>,
    limit: u32,
    unix_id: u32,
    cancelled: Arc<Cancel>,
}

impl Task for ReadIndex {
    type Output = p::ZResult;
    type JsValue = ArchiveIndex;

    fn compute(&mut self) -> Result<Self::Output> {
        let (mac, swaps) = self.links.unwrap_or_default();
        Ok(p::zip_scan(
            &self.cancelled,
            self.path.as_deref().unwrap_or_default(),
            self.path.is_some(),
            self.limit.into(),
            self.unix_id.into(),
            self.listing.as_deref().unwrap_or_default(),
            self.listing.is_some(),
            self.links.is_some(),
            mac,
            swaps.into(),
        ))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(ArchiveIndex {
            compared: output.compared,
            checked: output.checked.then_some(true),
            link_error: std::num::NonZeroU32::new(output.link as u32).map(Into::into),
            error_code: output.code as u32,
            error_name: output.name,
            error_index: output.index,
        })
    }
}

#[napi(object, object_from_js = false)]
pub struct TarHeader {
    pub size: f64,
    pub mode: u32,
    pub posix: bool,
}

#[napi]
pub fn tar(data: BufferSlice<'_>) -> Option<TarHeader> {
    p::tar(&data).map(|header| TarHeader {
        size: header.size as f64,
        mode: header.mode as u32,
        posix: header.posix,
    })
}

#[napi(object, object_from_js = false)]
pub struct FontInfo {
    pub weight: u32,
    pub italic: bool,
    pub offset: u32,
    pub size: u32,
    pub roman: bool,
}

fn metadata(raw: p::FontMetadata) -> FontInfo {
    FontInfo {
        weight: raw.weight as u32,
        italic: raw.italic,
        offset: raw.offset as u32,
        size: raw.size as u32,
        roman: raw.roman,
    }
}

#[napi]
pub fn font_details(names: Uint8ArraySlice<'_>, style: Uint8ArraySlice<'_>, limit: i64, budget: i64) -> FontInfo {
    metadata(p::font_metadata(&names, &style, limit, budget))
}

#[napi(object, object_from_js = false)]
pub struct FontPlan {
    pub kind: u32,
    pub info: Option<FontInfo>,
    pub data: u32,
    pub packed: u32,
    pub need: u32,
    pub name: i64,
    pub name_size: u32,
    pub style: i64,
    pub style_size: u32,
}

#[napi]
pub fn font_plan(data: Uint8ArraySlice<'_>, unpack: i64, table: i64, limit: i64, budget: i64) -> FontPlan {
    let raw = p::font_plan(&data, unpack, table, limit, budget);
    let w = raw.compressed;
    FontPlan {
        kind: raw.kind as u32, info: raw.info.map(metadata),
        data: w.map_or(0, |v| v.data as u32),
        packed: w.map_or(0, |v| v.packed as u32),
        need: w.map_or(0, |v| v.need as u32),
        name: w.map_or(-1, |v| v.ranges.name),
        name_size: w.map_or(0, |v| v.ranges.name_size as u32),
        style: w.map_or(-1, |v| v.ranges.style),
        style_size: w.map_or(0, |v| v.ranges.style_size as u32),
    }
}

#[napi]
pub fn listed(text: String) -> bool {
    p::listed(&text)
}

// For large themes retain only the plan. Borrow the original central
// directory and one local header at a time from the checked file handle.
#[napi]
pub struct ThemePlan(Vec<p::Member>, Vec<String>);

#[napi(object, object_from_js = false)]
pub struct ThemeDirectory {
    pub end: i64,
    pub count: u32,
    pub plan: ThemePlan,
    pub roles: Vec<i64>,
}

#[napi]
pub fn theme_tail(
    tail: Uint8ArraySlice<'_>, size: u32, max_count: u32, limit: u32, rules: ThemeRules,
) -> Either<i64, ThemeDirectory> {
    let end = p::theme_end(&tail);
    match theme_index(&tail, end, size.into(), max_count, limit, rules) {
        Some(directory) => Either::B(directory),
        None => Either::A(end),
    }
}

fn theme_index(
    tail: &[u8], end: i64, size: i64, max_count: u32, limit: u32, rules: ThemeRules,
) -> Option<ThemeDirectory> {
    let p::ThemeIndex { rows, paths, roles } = p::theme_index(
        tail, end, size, max_count.into(), limit.into(), rules.signatures,
        &rules.manifest, &rules.signature_root, &rules.prefixes, &rules.classes,
        &rules.bounds, &rules.extensions,
    )?;
    Some(ThemeDirectory { end, count: rows.len() as u32, plan: ThemePlan(rows, paths), roles })
}

#[napi]
impl ThemePlan {
    #[napi]
    pub fn header_offset(&self, index: u32) -> u32 {
        self.0.get(index as usize).map_or(0, |m| p::theme_header_offset(*m) as u32)
    }

    #[napi]
    pub fn header_size(&self, index: u32) -> u32 {
        self.0.get(index as usize).map_or(0, |m| p::theme_header_size(*m) as u32)
    }

    #[napi]
    pub fn read(&mut self, index: u32, local: Uint8ArraySlice<'_>) -> Option<ThemeEntry> {
        let i = index as usize;
        let m = *self.0.get(i)?;
        let path = self.1.get_mut(i)?;
        if !p::matches_local(&local, path.as_bytes(), m, 0) {
            return None;
        }
        Some(theme_entry(std::mem::take(path), m))
    }
}

#[napi]
pub fn receive(status: u32, partial: bool, matches: bool, restarted: bool, codes: Vec<i64>) -> u32 {
    p::receive(status.into(), partial, matches, restarted, &codes) as u32
}

#[napi]
pub fn digest_bytes(bytes: Uint8ArraySlice<'_>) -> String {
    p::digest_bytes(&bytes)
}

mod hashing {
    use super::{Result, Uint8ArraySlice, napi, p};

    #[napi]
    pub struct Sha256(Option<super::Sha256>);

    #[napi]
    impl Sha256 {
        #[napi(constructor)]
        pub fn new() -> Self {
            Self(Some(p::begin_digest()))
        }

        #[napi]
        pub fn update(&mut self, bytes: Uint8ArraySlice<'_>) -> Result<()> {
            let h = self
                .0
                .as_mut()
                .ok_or_else(|| napi::Error::from_reason("DIGEST_FINALIZED"))?;
            super::sha256_update(h, &bytes);
            Ok(())
        }

        #[napi]
        pub fn finish(&mut self) -> Result<String> {
            self.0
                .take()
                .map(p::end_digest)
                .ok_or_else(|| napi::Error::from_reason("DIGEST_FINALIZED"))
        }
    }
}

#[napi(object, object_from_js = false)]
pub struct Attribute {
    pub name: String,
    pub value: String,
}

#[napi(object, object_from_js = false)]
pub struct Tag {
    pub style: i64,
    pub invalid: u32,
    pub name: String,
    pub attrs: Vec<Attribute>,
    pub parent: i64,
}

#[napi]
pub fn icon_paths(
    paths: Vec<String>, limit: f64, arity: Uint8ArraySlice<'_>, ends: Vec<i64>,
) -> Either<bool, napi::bindgen_prelude::Buffer> {
    let valid = p::icon_paths(&paths, limit, &arity, &ends);
    if valid.is_empty() {
        Either::A(true)
    } else {
        Either::B(valid.into())
    }
}

#[napi(object, object_from_js = false)]
pub struct IconFail {
    pub doc: u32,
    pub stage: i64,
    pub code: i64,
    pub note: String,
}

#[napi(object, object_from_js = false)]
pub struct IconBatch {
    pub order: Vec<i64>,
    pub docs: Vec<Option<Either<Vec<String>, Vec<Tag>>>>,
    pub fails: Vec<IconFail>,
}

fn attribute(a: p::XmlAttr) -> Attribute {
    Attribute { name: a.name, value: a.value }
}

#[napi]
pub fn icon_documents(
    texts: Vec<String>, limit: f64, arity: Uint8ArraySlice<'_>, budget: u32,
    depth: u32, kinds: Uint8ArraySlice<'_>, maximum: u32, names: Vec<String>, allowed: String,
) -> IconBatch {
    let batch = p::icon_documents(
        &texts, &names, &allowed, &kinds, maximum.into(), limit, &arity, budget.into(), depth.into(),
    );
    let mut fails = Vec::new();
    let docs = batch.docs.into_iter().enumerate().map(|(doc, d)| d.tree.map(|mut tree| {
        if tree.stage >= 0 {
            let note = std::mem::take(&mut tree.note);
            fails.push(IconFail { doc: doc as u32, stage: tree.stage, code: tree.code, note });
        }
        icon_document(tree)
    })).collect();
    IconBatch {
        order: batch.order,
        docs,
        fails,
    }
}

fn icon_document(tree: p::IconTree) -> Either<Vec<String>, Vec<Tag>> {
    if tree.compact {
        return Either::A(
            tree.tags.into_iter()
                .enumerate()
                .map(|(i, mut t)| if i == 0 { t.name } else { t.attrs.swap_remove(0).value })
                .collect(),
        );
    }
    Either::B(
        tree.tags.into_iter().zip(tree.invalid)
            .map(|(t, invalid)| Tag {
                invalid: invalid.into(),
                style: t.style,
                name: t.name,
                parent: t.parent,
                attrs: t.attrs.into_iter().map(attribute).collect(),
            })
            .collect(),
    )
}

#[napi(object, object_to_js = false)]
pub struct ThemeSource {
    pub path: String,
    pub crc: u32,
    pub bytes: f64,
}

#[napi(object, object_from_js = false)]
pub struct ThemeHeaders {
    pub local: Vec<napi::bindgen_prelude::Buffer>,
    pub tail: napi::bindgen_prelude::Buffer,
}

#[napi]
pub fn theme_headers(
    items: Vec<ThemeSource>, limit: u32, rules: ThemeRules,
) -> Option<Either<ThemeHeaders, i64>> {
    let mut paths = Vec::with_capacity(items.len());
    let mut sizes = Vec::with_capacity(items.len());
    let mut bytes = Vec::with_capacity(items.len());
    let mut crcs = Vec::with_capacity(items.len());
    for item in items {
        paths.push(item.path);
        sizes.push(item.bytes);
        bytes.push(item.bytes as i64);
        crcs.push(i64::from(item.crc));
    }
    let raw = p::theme_headers(
        &paths, &sizes, &bytes, &crcs, limit.into(), rules.signatures, rules.zip_name_limit,
        &rules.manifest, &rules.signature_root, &rules.prefixes, &rules.classes,
        &rules.bounds, &rules.extensions,
    );
    Some(match raw.code {
        0 => Either::A(ThemeHeaders {
            local: raw.local.into_iter().map(|h| h.data.into()).collect(),
            tail: raw.tail.into(),
        }),
        code => Either::B(code),
    })
}

#[napi]
pub fn colors(values: Vec<String>) -> Vec<String> {
    p::colors(&values)
}

#[napi]
pub fn blob_order(requested: Vec<String>, available: Vec<String>) -> Option<Vec<u32>> {
    p::blob_order(&requested, &available)?
        .into_iter()
        .map(|i| u32::try_from(i).ok())
        .collect()
}

#[napi(object, object_from_js = false)]
pub struct BuildFlags {
    pub build: bool,
    pub release: bool,
    pub feed: bool,
    pub storage: bool,
}

#[napi]
pub fn build_flags(
    build: String,
    release: f64,
    feed: String,
    storage: String,
    limit: u32,
) -> BuildFlags {
    let flags = p::build_flags(&build, release, &feed, &storage, limit.into());
    BuildFlags {
        build: flags.build,
        release: flags.release,
        feed: flags.feed,
        storage: flags.storage,
    }
}

#[napi(object, object_to_js = false)]
pub struct ResumeState {
    pub stage: String,
    pub from_build: String,
    pub to_build: String,
    pub app_build: String,
    pub result_for_job: bool,
    pub steps: Vec<String>,
    pub failed: bool,
    pub swapped: bool,
}

#[napi]
pub fn update_resume(state: ResumeState, active: Vec<String>) -> u32 {
    p::update_resume(
        &state.stage,
        &state.from_build,
        &state.to_build,
        &state.app_build,
        state.result_for_job,
        &state.steps,
        state.failed,
        state.swapped,
        &active,
    ) as u32
}

#[napi]
pub fn executable_choice(
    current: String,
    target: String,
    folded_current: String,
    folded_target: String,
    allowed: Vec<String>,
) -> u32 {
    p::executable_choice(&current, &target, &folded_current, &folded_target, &allowed) as u32
}

#[napi]
pub fn platform_key(
    platform: String,
    arch: String,
    prefix: String,
    suffix: String,
    keys: Vec<String>,
) -> i32 {
    p::platform_key(&platform, &arch, &prefix, &suffix, &keys) as i32
}

#[napi]
pub fn newer(channel: String, requested: String, release: f64, current: f64) -> bool {
    p::newer(&channel, &requested, release, current)
}

#[napi(object, object_to_js = false)]
pub struct MacIdentity {
    pub signed: bool,
    pub team: String,
    pub installed_team: String,
    pub bundle: String,
    pub installed_bundle: String,
    pub executable: String,
    pub current: String,
    pub target: String,
    pub feed_bundle: String,
}

#[napi]
pub fn mac_identity(m: MacIdentity, allowed: Vec<String>) -> u32 {
    p::mac_identity(
        m.signed,
        &m.team,
        &m.installed_team,
        &m.bundle,
        &m.installed_bundle,
        &m.executable,
        &m.current,
        &m.target,
        &allowed,
        &m.feed_bundle,
    ) as u32
}

#[napi(object, object_to_js = false)]
pub struct AssetFacts {
    pub shape: bool,
    pub allowed: bool,
    pub sha: String,
    pub size: f64,
    pub build: bool,
    pub bundle: bool,
    pub executable: bool,
}

#[napi(object, object_to_js = false)]
pub struct NoteFacts {
    pub kind: String,
    pub ko: u32,
    pub en: u32,
}

#[napi(object, object_to_js = false)]
pub struct FeedFacts {
    pub format: bool,
    pub channel: bool,
    pub release: f64,
    pub fields: bool,
    pub store: f64,
    pub desktop: bool,
    pub server: bool,
    pub split: u32,
    pub assets: Vec<AssetFacts>,
    pub notes: Vec<NoteFacts>,
}

#[napi(object, object_from_js = false)]
pub struct FeedPlan {
    pub code: u32,
    pub index: u32,
    pub changes: bool,
}

#[napi]
pub fn feed_plan(
    f: FeedFacts,
    kinds: Vec<String>,
    count: u32,
    width: u32,
) -> FeedPlan {
    let assets: Vec<_> = f
        .assets
        .into_iter()
        .map(|a| p::FeedAsset {
            shape: a.shape,
            allowed: a.allowed,
            sha: a.sha,
            size: a.size,
            build: a.build,
            bundle: a.bundle,
            executable: a.executable,
        })
        .collect();
    let notes: Vec<_> = f
        .notes
        .into_iter()
        .map(|n| p::FeedNote {
            kind: n.kind,
            ko: n.ko.into(),
            en: n.en.into(),
        })
        .collect();
    let plan = p::feed_plan(
        f.format,
        f.channel,
        f.release,
        f.fields,
        f.store,
        f.desktop,
        f.server,
        f.split.into(),
        &assets,
        &notes,
        &kinds,
        count.into(),
        width.into(),
    );
    FeedPlan {
        code: plan.code as u32,
        index: plan.index as u32,
        changes: plan.changes,
    }
}

#[napi]
pub struct Transfer {
    state: p::TransferState,
    codes: Vec<i64>,
}

#[napi]
impl Transfer {
    #[napi(constructor)]
    pub fn new(total: f64, offset: f64, codes: Vec<i64>) -> Self {
        Self {
            state: p::start_transfer(total, offset),
            codes,
        }
    }

    #[napi]
    pub fn position(&self) -> f64 {
        self.state.position
    }

    #[napi]
    pub fn space(&self, free: f64, copies: f64) -> bool {
        p::transfer_space(self.state, free, copies)
    }

    #[napi]
    pub fn response(&mut self, status: u32, start: f64, total: f64) -> u32 {
        self.state = p::transfer_response(self.state, status.into(), start, total, &self.codes);
        self.state.action as u32
    }

    #[napi]
    pub fn length(&self, length: f64) -> bool {
        p::progress(self.state.position, length, self.state.total, true) >= 0.0
    }

    #[napi]
    pub fn complete(&self, size: f64) -> bool {
        p::progress(0.0, size, self.state.total, true) >= 0.0
    }

    #[napi]
    pub fn done(&self, size: f64, digest: String, expected: String) -> bool {
        p::transfer_done(self.state, size, &digest, &expected)
    }
}

#[napi]
pub fn has_suffix(path: String, suffix: String) -> bool {
    p::has_suffix(&path, &suffix)
}

#[napi]
pub fn stale_parts(names: Vec<String>, keep: String, suffix: String) -> Vec<u32> {
    p::stale_parts(&names, &keep, &suffix)
        .into_iter()
        .map(|i| i as u32)
        .collect()
}

#[napi]
pub fn url_allowed(protocol: String, host: String, credentials: bool) -> bool {
    p::url_allowed(&protocol, &host, credentials)
}

#[napi]
pub fn redirect(status: u32, location: bool, hop: u32, limit: u32) -> u32 {
    p::redirect(status.into(), location, hop.into(), limit.into()) as u32
}

#[napi]
pub fn transfer_failure(stalled: bool, aborted: bool, disconnected: bool) -> u32 {
    p::transfer_failure(stalled, aborted, disconnected) as u32
}

#[napi]
pub fn feed_envelope(format: f64, key: bool, payload: bool, signature: bool, known: bool) -> u32 {
    p::feed_envelope(format, key, payload, signature, known) as u32
}

#[napi]
pub fn note_index(notes: Array<'_>, version: String) -> Result<i32> {
    let mut versions = Vec::with_capacity(notes.len() as usize);
    for i in 0..notes.len() {
        let note = notes.get::<Object<'_>>(i)?;
        versions.push(match note { Some(note) => note.get::<String>("version")?.unwrap_or_default(), None => String::new() });
    }
    Ok(p::find_text(&versions, &version) as i32)
}

#[napi(object, object_from_js = false)]
pub struct StagedNames {
    pub code: u32,
    pub folder: String,
    pub app: String,
}

#[napi]
pub fn locate_bundle(staging: String, platform: String, executable: String) -> StagedNames {
    let found = p::locate_bundle(&staging, &platform, &executable);
    StagedNames { code: found.code as u32, folder: found.folder, app: found.app }
}

#[napi]
pub fn staged_platform(
    platform: String,
    executable: bool,
    publisher: bool,
    developer: bool,
) -> u32 {
    p::staged_platform(&platform, executable, publisher, developer) as u32
}

#[napi]
pub fn executable_mode(regular: bool, mode: u32, linux: bool) -> u32 {
    p::executable_mode(regular, mode.into(), linux) as u32
}

#[napi]
pub fn carry_sandbox(regular: bool, uid: u32, mode: u32) -> bool {
    p::carry_sandbox(regular, uid.into(), mode.into())
}

#[napi]
pub fn same_identity(found: String, expected: String) -> bool {
    p::same_identity(&found, &expected)
}

#[napi(object, object_from_js = false)]
pub struct SigningFields {
    pub team: String,
    pub bundle: String,
    pub authority: bool,
}

#[napi]
pub fn signing_fields(
    text: String,
    team: String,
    bundle: String,
    authority: String,
) -> SigningFields {
    let fields = p::signing_fields(&text, &team, &bundle, &authority);
    let value = |start: i64, end: i64| {
        text.get(start as usize..end as usize).unwrap_or_default().to_owned()
    };
    SigningFields {
        team: value(fields.team, fields.team_end),
        bundle: value(fields.bundle, fields.bundle_end),
        authority: fields.authority,
    }
}

#[napi]
pub fn pair_busy(phase: String) -> bool {
    p::pair_busy(&phase)
}

#[napi]
pub fn pair_start(
    ready: bool,
    target: String,
    phase: String,
    permission: bool,
    installed: String,
) -> bool {
    p::pair_start(ready, &target, &phase, permission, &installed)
}

#[napi]
pub fn pair_connection(
    phase: String,
    permission: bool,
    target: String,
    installed: String,
    hello: bool,
) -> u32 {
    p::pair_connection(&phase, permission, &target, &installed, hello) as u32
}

#[napi]
pub fn pair_failed(job: String, previous: String, outcome: String) -> bool {
    p::pair_failed(&job, &previous, &outcome)
}

#[napi]
pub fn pair_pending(phase: String, host: String, requested: String) -> bool {
    p::pair_pending(&phase, &host, &requested)
}

#[napi]
pub fn leading_args(line: String) -> Vec<String> {
    let args = p::leading_args(&line);
    [(args.exe, args.exe_end), (args.script, args.script_end)]
        .into_iter()
        .filter_map(|(start, end)| line.get(start as usize..end as usize).map(str::to_owned))
        .collect()
}

#[napi(object, object_to_js = false)]
pub struct WinObservation {
    pub pid: i64,
    pub parent: i64,
    pub start: i64,
    pub session: Option<i64>,
}

#[napi]
pub fn win_rows(rows: Vec<WinObservation>, own: u32, personal: bool) -> Option<Vec<u32>> {
    let facts: Vec<_> = rows.into_iter().map(|row| p::WinRow {
        pid: row.pid, parent: row.parent, start: row.start, session: row.session.unwrap_or(-1),
    }).collect();
    Some(p::win_rows(&facts, own.into(), personal)?.into_iter().map(|v| v as u32).collect())
}

#[napi]
pub fn win_owner(own: f64, recorded: f64, actual: String, expected: String) -> bool {
    p::win_owner(own, recorded, &actual, &expected)
}

#[napi]
pub fn win_icon(names: Vec<String>) -> i32 {
    p::win_icon(&names) as i32
}

#[napi]
pub fn win_publisher(id: String) -> bool {
    p::win_publisher(&id)
}

#[napi]
pub fn replace_installer(folder: String, same: bool) -> bool {
    p::replace_installer(&folder, same)
}

#[napi]
pub fn other_mac(
    args: Vec<String>,
    executables: Vec<String>,
    directory: String,
    script: String,
) -> bool {
    p::other_mac(&args, &executables, &directory, &script)
}

#[napi(object, object_to_js = false)]
pub struct ProcessObservation {
    pub pid: i64,
    pub ppid: i64,
    pub comm: String,
}

#[napi]
pub fn other_processes(
    rows: Vec<ProcessObservation>,
    own: i64,
    prefix: String,
) -> Option<Vec<u32>> {
    let rows: Vec<_> = rows
        .into_iter()
        .map(|row| p::ProcessRow {
            pid: row.pid,
            parent: row.ppid,
            path: row.comm,
        })
        .collect();
    Some(
        p::other_processes(&rows, own, &prefix)?
            .into_iter()
            .map(|i| i as u32)
            .collect(),
    )
}

#[napi]
pub fn proc_candidates(paths: Vec<String>, prefix: String) -> Vec<u32> {
    p::proc_candidates(&paths, &prefix)
        .into_iter()
        .map(|i| i as u32)
        .collect()
}

#[napi]
pub fn other_linux(first: bool, live: bool, ancestor: i64, own: i64) -> bool {
    p::other_linux(first, live, ancestor, own)
}

#[napi]
pub fn pair_event(phase: String, event: String, success: bool) -> i64 {
    p::pair_event(&phase, &event, success)
}

#[napi]
pub fn process_start(ticks: f64, boot: f64) -> f64 {
    p::process_start(ticks, boot)
}

#[napi]
pub fn same_start(actual: f64, saved: f64, exact: bool) -> bool {
    p::same_start(actual, saved, exact)
}

#[napi]
pub fn claim_result(probe: String, status: String, actual: f64, saved: f64) -> i64 {
    p::claim_result(&probe, &status, actual, saved)
}

#[napi]
pub fn helper_probe(claim: String, stage: String) -> i64 {
    p::helper_probe(&claim, &stage)
}

#[napi]
pub fn lock_probe(alive: bool, own: bool, held: bool, clock: bool, probe: bool) -> i64 {
    p::lock_probe(alive, own, held, clock, probe)
}

#[napi]
pub fn lock_clock(kind: String, actual: f64, saved: f64, exact: bool) -> bool {
    p::lock_clock(&kind, actual, saved, exact)
}

#[napi]
pub fn release_stale(claim: String, unchanged: bool) -> bool {
    p::release_stale(&claim, unchanged)
}

#[napi]
pub fn stale_job(stage: String, same: bool, active: Vec<String>, helper: String, installed: bool, previous: bool) -> i64 {
    p::stale_job(&stage, same, &active, &helper, installed, previous)
}

#[napi]
pub fn install_place(path: String, mac: bool) -> i64 {
    p::install_place(&path, mac)
}

#[napi]
pub fn valid_mark(same: bool, numeric: bool) -> bool {
    p::valid_mark(same, numeric)
}

#[napi]
pub fn helper_kind(platform: String) -> i64 {
    p::helper_kind(&platform)
}

#[napi]
pub fn launch_pid(text: String, pid: f64) -> bool {
    p::launch_pid(&text, pid)
}

#[napi]
pub fn handoff_record(present: bool, same: bool) -> i64 {
    p::handoff_record(present, same)
}

#[napi]
pub fn stop_helper(kind: i64, managed: bool, recorded: bool) -> bool {
    p::stop_helper(kind, managed, recorded)
}

#[napi]
pub fn copy_action(regular: bool, versioned: bool) -> i64 {
    p::copy_action(regular, versioned)
}

#[napi]
pub fn image_plan(b: Uint8ArraySlice<'_>, limit: i64, side: i64, pixels: i64) -> i64 {
    p::image_plan(&b, limit, side, pixels)
}

#[napi]
pub fn image_output(large: bool, size: i64, limit: i64) -> i64 {
    p::image_output(large, size, limit)
}

#[napi(object, object_from_js = false)]
pub struct TarStep {
    pub name: String,
    pub action: u32,
    pub size: f64,
    pub executable: bool,
    pub create: Vec<String>,
    pub offset: u32,
}

#[napi]
pub struct TarReader {
    state: Arc<std::sync::Mutex<p::TarState>>,
    cancelled: Arc<Cancel>,
    long_limit: i64,
}

#[napi]
impl TarReader {
    #[napi(constructor)]
    pub fn new(entries: u32, bytes: i64, long_limit: u32) -> Self {
        let state = p::TarState {
            paths: Default::default(),
            top: String::new(),
            left: entries.into(),
            room: bytes,
            zeros: 0,
            body: 0,
            pad: 0,
            long_size: 0,
            pending: false,
            long: String::new(),
        };
        Self {
            state: Arc::new(std::sync::Mutex::new(state)),
            cancelled: Arc::new(new_cancel(-1)),
            long_limit: long_limit.into(),
        }
    }

    #[napi]
    pub fn cancel(&self) {
        self.cancelled.cancel();
    }

    #[napi]
    pub fn batch(&self, data: napi::bindgen_prelude::Buffer, eof: bool) -> AsyncTask<TarBatch> {
        AsyncTask::new(TarBatch {
            state: self.state.clone(),
            cancelled: self.cancelled.clone(),
            data,
            eof,
            limit: self.long_limit,
        })
    }
}

pub struct TarBatch {
    state: Arc<std::sync::Mutex<p::TarState>>,
    cancelled: Arc<Cancel>,
    data: napi::bindgen_prelude::Buffer,
    eof: bool,
    limit: i64,
}

impl Task for TarBatch {
    type Output = Vec<p::TStep>;
    type JsValue = Vec<TarStep>;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut state = self
            .state
            .lock()
            .map_err(|e| napi::Error::from_reason(e.to_string()))?;
        let scope = enter_cancel(&self.cancelled);
        let steps = p::tar_batch(&mut state, &self.data, self.eof, self.limit);
        leave_cancel(scope);
        Ok(steps)
    }

    fn resolve(&mut self, _env: Env, steps: Self::Output) -> Result<Self::JsValue> {
        Ok(steps
            .into_iter()
            .map(|step| TarStep {
                name: step.name,
                action: step.action as u32,
                size: step.size as f64,
                executable: step.executable,
                create: step.create,
                offset: step.offset as u32,
            })
            .collect())
    }
}

#[napi]
pub fn stream_range(header: String, size: i64) -> Vec<i64> {
    let range = p::stream_range(&header, size);
    vec![range.kind, range.first, range.last]
}

#[napi]
pub fn preview_image_path(path: String, windows: bool) -> bool {
    p::preview_image_path(&path, windows)
}

#[napi]
pub fn preview_image_size(regular: bool, size: i64, maximum: i64) -> bool {
    p::preview_image_size(regular, size, maximum)
}

#[napi(object, object_from_js = false)]
pub struct PreviewImage {
    pub ok: bool,
    pub width: i64,
    pub height: i64,
}

#[napi]
pub fn preview_image_png(data: Uint8ArraySlice<'_>, maximum: i64) -> PreviewImage {
    let raw = p::preview_image_png(&data, maximum);
    PreviewImage { ok: raw.ok, width: raw.width, height: raw.height }
}

#[napi]
pub fn preview_range(header: String, size: i64) -> Vec<i64> {
    let range = p::preview_range(&header, size);
    vec![range.kind, range.first, range.last]
}

#[napi]
pub fn preview_container(head: Uint8ArraySlice<'_>, media: String) -> String {
    p::preview_container(&head, &media)
}

#[napi]
pub fn preview_unchanged(regular: bool, size: f64, wanted: f64, mtime: String, modified: String) -> bool {
    p::preview_unchanged(regular, size, wanted, &mtime, &modified)
}

#[napi]
pub fn preview_media_source(media: String, path: String, size: f64, modified: String, windows: bool) -> String {
    p::preview_media_source(&media, &path, size, &modified, windows)
}

#[napi]
pub fn preview_audio_readable(media: String, size: f64) -> bool {
    p::preview_audio_readable(&media, size)
}

#[napi(object, object_from_js = false)]
pub struct PreviewHead {
    pub status: i64,
    pub first: i64,
    pub last: i64,
    pub body: bool,
    pub headers: Vec<String>,
}

fn preview_head(raw: p::PreviewHead) -> PreviewHead {
    PreviewHead { status: raw.status, first: raw.first, last: raw.last, body: raw.body, headers: raw.headers }
}

#[napi]
pub fn preview_media_head(range: String, size: i64, mime: String) -> PreviewHead {
    preview_head(p::preview_media_head(&range, size, &mime))
}

#[napi(object, object_from_js = false)]
pub struct PreviewCanvasPath {
    pub ok: bool,
    pub parts: Vec<String>,
    pub mime: String,
}

#[napi]
pub fn preview_canvas_parts(pathname: String, windows: bool) -> PreviewCanvasPath {
    let raw = p::preview_canvas_parts(&pathname, windows);
    PreviewCanvasPath { ok: raw.ok, parts: raw.parts, mime: raw.mime }
}

#[napi]
pub fn preview_canvas_headers(internet: bool, scheme: String, sandbox: String) -> Vec<String> {
    p::preview_canvas_headers(internet, &scheme, &sandbox)
}

#[napi]
pub fn preview_same_file(regular: bool, present: bool, opened: String, current: String) -> bool {
    p::preview_same_file(regular, present, &opened, &current)
}

#[napi(object, object_from_js = false)]
pub struct PreviewSpan {
    pub status: i64,
    pub first: i64,
    pub last: i64,
    pub scan: i64,
}

#[napi]
pub fn preview_canvas_span(range: String, size: i64, scan_limit: i64) -> PreviewSpan {
    let raw = p::preview_canvas_span(&range, size, scan_limit);
    PreviewSpan { status: raw.status, first: raw.first, last: raw.last, scan: raw.scan }
}

#[napi]
pub fn preview_canvas_head(mime: String, size: i64, status: i64, first: i64, last: i64, style: i64) -> Vec<String> {
    p::preview_canvas_head(&mime, size, status, first, last, style)
}

#[napi(object, object_from_js = false)]
pub struct PreviewRelay {
    pub status: i64,
    pub relay: bool,
    pub styled: bool,
    pub headers: Vec<String>,
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn preview_guest_head(
    status: i64, mime: String, method_head: bool, has_range: bool, range: String,
    has_length: bool, length: String, style_type: bool,
) -> PreviewRelay {
    let raw = p::preview_guest_head(status, &mime, method_head, has_range, &range, has_length, &length, style_type);
    PreviewRelay { status: raw.status, relay: raw.relay, styled: raw.styled, headers: raw.headers }
}

#[napi]
pub fn preview_styled_length(total: f64, style: i64) -> String {
    p::preview_styled_length(total, style)
}

#[napi]
pub fn preview_canvas_source(path: String, windows: bool) -> bool {
    p::preview_canvas_source(&path, windows)
}

#[napi]
pub fn preview_guest_canvas(id: String, entry: String, windows: bool) -> bool {
    p::preview_guest_canvas(&id, &entry, windows)
}

#[napi(object, object_from_js = false)]
pub struct PreviewBoardPath {
    pub ok: bool,
    pub id: String,
    pub version: i64,
    pub variant: String,
}

#[napi]
pub fn preview_board_path(host: String, pathname: String, version_max: i64, variants: Vec<String>) -> PreviewBoardPath {
    let raw = p::preview_board_path(&host, &pathname, version_max, &variants);
    PreviewBoardPath { ok: raw.ok, id: raw.id, version: raw.version, variant: raw.variant }
}

#[napi]
pub fn preview_board_head(
    stream: bool, size: i64, mtime_ms: f64, mime: String, range: String, has_if_range: bool, if_range: String,
) -> PreviewHead {
    preview_head(p::preview_board_head(stream, size, mtime_ms, &mime, &range, has_if_range, &if_range))
}

#[napi(object, object_from_js = false)]
pub struct PreviewBytes {
    pub ok: bool,
    pub data: napi::bindgen_prelude::Buffer,
}

#[napi]
pub fn preview_thumb(value: String, maximum: i64) -> PreviewBytes {
    let raw = p::preview_thumb(&value, maximum);
    PreviewBytes { ok: raw.ok, data: raw.data.into() }
}

#[napi(object, object_from_js = false)]
pub struct PreviewEncoded {
    pub ok: bool,
    pub width: i64,
    pub height: i64,
    pub short_side: i64,
    pub square: bool,
}

#[napi]
pub fn preview_encoded_size(data: Uint8ArraySlice<'_>) -> PreviewEncoded {
    let raw = p::preview_encoded_size(&data);
    PreviewEncoded { ok: raw.ok, width: raw.width, height: raw.height, short_side: raw.short_side, square: raw.square }
}

#[napi(object, object_from_js = false)]
pub struct PreviewSourceImage {
    pub ok: bool,
    pub mime: String,
    pub original: bool,
}

#[napi]
pub fn preview_source_image(data: Uint8ArraySlice<'_>, reply: bool) -> PreviewSourceImage {
    let raw = p::preview_source_image(&data, reply);
    PreviewSourceImage { ok: raw.ok, mime: raw.mime, original: raw.original }
}

#[napi(object, object_from_js = false)]
pub struct PreviewSource {
    pub kind: i64,
    pub key: String,
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn preview_thumbnail_source(
    media: String, path: String, size: f64, modified: String, windows: bool, no_bytes: bool, reply: bool,
    svg_candidate: bool,
) -> PreviewSource {
    let raw = p::preview_thumbnail_source(&media, &path, size, &modified, windows, no_bytes, reply, svg_candidate);
    PreviewSource { kind: raw.kind, key: raw.key }
}

#[napi(object, object_from_js = false)]
pub struct PreviewRoute {
    pub kind: i64,
    pub encode_first: bool,
    pub reject_transparent: bool,
}

#[napi]
pub fn preview_thumbnail_route(
    media: String, platform: String, forced: String, svg_candidate: bool, has_bytes: bool, has_os: bool,
) -> PreviewRoute {
    let raw = p::preview_thumbnail_route(&media, &platform, &forced, svg_candidate, has_bytes, has_os);
    PreviewRoute { kind: raw.kind, encode_first: raw.encode_first, reject_transparent: raw.reject_transparent }
}

#[napi]
pub fn preview_thumbnail_fallback(media: String, platform: String, has_os: bool, data: Uint8ArraySlice<'_>) -> bool {
    p::preview_thumbnail_fallback(&media, &platform, has_os, &data)
}

#[napi]
pub fn preview_same_source(
    path: String, size: f64, modified: String, next_path: String, next_size: f64, next_modified: String,
) -> bool {
    p::preview_same_source(&path, size, &modified, &next_path, next_size, &next_modified)
}

#[napi]
pub fn preview_cover(remote: bool, length: i64) -> i64 {
    p::preview_cover(remote, length)
}

#[napi]
pub fn preview_cacheable(length: i64) -> bool {
    p::preview_cacheable(length)
}

#[napi(object, object_from_js = false)]
pub struct PreviewBox {
    pub ok: bool,
    pub width: f64,
    pub height: f64,
}

#[napi]
pub fn preview_svg_box(width: f64, height: f64, reply: bool) -> PreviewBox {
    let raw = p::preview_svg_box(width, height, reply);
    PreviewBox { ok: raw.ok, width: raw.width, height: raw.height }
}

#[napi]
pub fn preview_view_box(width: f64, height: f64, side: f64, pixels: f64, root: f64) -> PreviewBox {
    let raw = p::preview_view_box(width, height, side, pixels, root);
    PreviewBox { ok: raw.ok, width: raw.width, height: raw.height }
}

#[napi]
pub fn preview_view_fits(bytes: i64) -> bool {
    p::preview_view_fits(bytes)
}

#[napi(object, object_from_js = false)]
pub struct PreviewFit {
    pub code: i64,
    pub width: f64,
    pub height: f64,
}

#[napi]
pub fn preview_fit(width: f64, height: f64, mode: i64) -> PreviewFit {
    let raw = p::preview_fit(width, height, mode);
    PreviewFit { code: raw.code, width: raw.width, height: raw.height }
}

#[napi]
pub fn preview_retry_box(width: i64, height: i64, initial: i64) -> i64 {
    p::preview_retry_box(width, height, initial)
}

#[napi]
pub fn preview_transparent(pixels: Uint8ArraySlice<'_>) -> bool {
    p::preview_transparent(&pixels)
}

#[napi]
pub fn preview_painted(bitmap: Uint8ArraySlice<'_>) -> bool {
    p::preview_painted(&bitmap)
}

#[napi]
pub fn preview_page_painted(pixels: Uint8ArraySlice<'_>, width: i64, height: i64) -> bool {
    p::preview_page_painted(&pixels, width, height)
}

#[napi(object, object_from_js = false)]
pub struct PreviewCrop {
    pub ok: bool,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[napi]
pub fn preview_backdrop(pixels: Uint8ArraySlice<'_>, width: i64, height: i64, scale: f64) -> PreviewCrop {
    let raw = p::preview_backdrop(&pixels, width, height, scale);
    PreviewCrop { ok: raw.ok, x: raw.x, y: raw.y, width: raw.width, height: raw.height }
}

#[napi]
pub fn theme_target(id: String, global: bool, name: String, extensions: Vec<String>) -> bool {
    p::theme_target(&id, global, &name, &extensions)
}

#[napi]
pub fn stage_plan(
    kind: String, data: Uint8ArraySlice<'_>, held: Vec<f64>, now: f64, count: i64, capacity: f64,
) -> Vec<i64> {
    p::stage_plan(&kind, &data, &held, now, count, capacity)
}

#[napi]
pub fn scene_request(id: String, path: String, maximum: i64, depth: i64, known: bool) -> bool {
    p::scene_request(&id, &path, maximum, depth, known)
}

#[napi]
pub fn history_numbers(names: Vec<String>) -> Vec<i64> {
    let mut numbers = p::history_numbers(&names);
    numbers.sort_unstable_by(|a, b| b.cmp(a));
    numbers
}

#[napi]
pub fn history_fit(charges: Vec<f64>, limit: f64) -> i64 {
    p::history_fit(&charges, limit)
}

#[napi]
pub fn scene_problem(
    paths: Vec<String>, sizes: Vec<f64>, stored: Vec<String>, extensions: Vec<String>,
    maximum: i64, depth: i64, per_file: f64, total: f64, payload: f64, extension_limit: i64,
    entry: String, layer: String, layers: Vec<String>, entry_types: Vec<String>,
) -> i64 {
    p::scene_problem(&paths, &sizes, &stored, &extensions, maximum, depth, per_file, total, payload, extension_limit,
        &entry, &layer, &layers, &entry_types)
}

#[napi]
pub fn transfer_ids(ids: Vec<String>, limit: i64, single: bool) -> bool {
    p::transfer_ids(&ids, limit, single)
}

#[napi]
pub fn transfer_choices(
    keys: Vec<String>, edits: Vec<String>, picks: Vec<String>, allowed: Vec<String>, ends: Vec<i64>,
) -> Vec<i64> {
    p::transfer_choices(&keys, &edits, &picks, &allowed, &ends)
}

#[napi]
pub fn flow_step(op: i64, incoming: bool, phase: i64) -> i64 {
    p::flow_step(op, incoming, phase)
}

#[napi]
pub fn package_rows(
    paths: Vec<String>, sizes: Vec<f64>, hashes: Vec<String>, archive: Vec<String>, rules: ThemeRules,
) -> Vec<i64> {
    p::package_rows(&paths, &sizes, &hashes, &archive, &rules.manifest, &rules.signature_root,
        &rules.prefixes, &rules.classes, &rules.bounds, &rules.extensions)
}

#[napi]
pub fn remote_rows(local: Vec<String>, remote: Vec<String>) -> Vec<i64> {
    p::remote_rows(&local, &remote)
}

pub struct DirectoryCheck {
    paths: Vec<String>,
    ids: Vec<i64>,
    file: String,
    regular: bool,
}

#[napi]
pub fn same_directories(paths: Vec<String>, ids: Vec<i64>, file: String, regular: bool) -> AsyncTask<DirectoryCheck> {
    AsyncTask::new(DirectoryCheck { paths, ids, file, regular })
}

impl Task for DirectoryCheck {
    type Output = i64;
    type JsValue = i64;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(p::same_directories(&self.paths, &self.ids, &self.file, self.regular))
    }

    fn resolve(&mut self, _: Env, output: i64) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn package_action(op: i64, web: bool, id: String, present: bool, name: i64) -> i64 {
    p::package_action(op, web, &id, present, name)
}

#[napi]
pub fn target_rows(
    hosts: Vec<String>, kinds: Vec<String>, ids: Vec<String>, allowed: Vec<String>,
    host_limit: i64, id_limit: i64,
) -> Vec<i64> {
    p::target_rows(&hosts, &kinds, &ids, &allowed, host_limit, id_limit)
}

#[napi]
pub fn asset_start(
    total: f64, encoded: f64, padding: f64, chunk: f64, video: bool, ordinary: f64, large: f64,
) -> f64 {
    p::asset_start(total, encoded, padding, chunk, video, ordinary, large)
}

#[napi]
pub fn asset_access(owner: bool, expired: bool, matching: bool) -> i64 {
    p::asset_access(owner, expired, matching)
}

#[napi]
pub fn theme_route(op: String, targets: bool, explicit: bool) -> i64 {
    p::theme_route(&op, targets, explicit)
}

#[napi]
pub fn target_change(remove: bool, present: bool, image: bool, full: bool) -> i64 {
    p::target_change(remove, present, image, full)
}

#[napi]
pub fn import_names(installed: Vec<String>, keys: Vec<String>, width: i64) -> Vec<i64> {
    p::import_names(&installed, &keys, width)
}

#[napi]
pub fn import_labels() -> Vec<String> {
    p::import_labels()
}

#[napi]
pub fn saved_view(legacy: bool, local: bool, host: bool, valid: bool, empty: bool, body: bool) -> i64 {
    p::saved_view(legacy, local, host, valid, empty, body)
}

#[napi]
pub fn view_accept(late: bool, same: bool, older: bool) -> i64 {
    p::view_accept(late, same, older)
}

#[napi]
pub fn view_settle(selected: bool, healthy: bool, listed: bool, current: bool) -> i64 {
    p::view_settle(selected, healthy, listed, current)
}

#[napi]
pub fn view_pick(local: bool, missing: bool, fresh: bool, cached: bool) -> i64 {
    p::view_pick(local, missing, fresh, cached)
}

#[napi]
pub fn view_switch(accepted: bool, available: bool, listed: bool, matches: bool, failed: bool) -> i64 {
    p::view_switch(accepted, available, listed, matches, failed)
}

#[napi]
pub fn target_image(replace: bool, changed: bool, blurred: bool, source: bool, image: bool) -> i64 {
    p::target_image(replace, changed, blurred, source, image)
}

#[napi]
pub fn stage_action(
    expire: bool, discard: bool, owned: bool,
    expired: bool, busy: bool, committed: bool,
) -> i64 {
    p::stage_action(expire, discard, owned, expired, busy, committed)
}

#[napi]
pub fn asset_match(present: bool, same: bool, large: bool) -> i64 {
    p::asset_match(present, same, large)
}

#[napi]
pub fn background_ref(named: bool, found: bool, video: bool, range: bool) -> i64 {
    p::background_ref(named, found, video, range)
}

#[napi]
pub fn reference_action(font: bool, local: bool, mapped: bool) -> i64 {
    p::reference_action(font, local, mapped)
}

#[napi]
pub fn package_fields() -> Vec<String> {
    p::package_fields()
}

#[napi]
pub fn license_paths() -> Vec<String> {
    p::license_paths()
}

#[napi]
pub fn package_capacity(manifest: bool, equal: bool, above: bool) -> i64 {
    p::package_capacity(manifest, equal, above)
}

#[napi]
pub fn package_version(format_ok: bool, integer: bool, positive: bool, newer: bool, older: bool) -> i64 {
    p::package_version(format_ok, integer, positive, newer, older)
}

#[napi]
pub fn icon_rules() -> Vec<String> {
    p::icon_rules()
}

#[napi]
pub fn icon_list(points: bool, empty: bool, odd: bool, negative: bool) -> i64 {
    p::icon_list(points, empty, odd, negative)
}

#[napi]
pub fn icon_transforms() -> Vec<String> {
    p::icon_transforms()
}

#[napi]
pub fn icon_limits() -> Vec<i64> {
    p::icon_limits()
}

#[napi]
pub fn icon_route(xml: bool, json: bool, named: bool) -> i64 {
    p::icon_route(xml, json, named)
}

#[napi]
pub fn icon_number(negative: bool, zero: bool, above_one: bool, outside: bool) -> i64 {
    p::icon_number(negative, zero, above_one, outside)
}

#[napi]
pub fn icon_bounds(index: bool, negative: bool, zero: bool, equal: bool, above: bool) -> i64 {
    p::icon_bounds(index, negative, zero, equal, above)
}

#[napi]
pub fn icon_source(source: bool, text_ok: bool, notice: bool, notice_ok: bool) -> i64 {
    p::icon_source(source, text_ok, notice, notice_ok)
}

#[napi]
pub fn icon_branch(children: bool, group: bool, at_limit: bool) -> i64 {
    p::icon_branch(children, group, at_limit)
}

#[napi]
pub fn style_background(image: bool, known: bool) -> i64 {
    p::style_background(image, known)
}

#[napi]
pub fn style_pair(shared: bool, light: bool, dark: bool) -> i64 {
    p::style_pair(shared, light, dark)
}

#[napi]
pub fn style_marks(sidebar: bool, pane: bool, scale: bool, body: bool, mono: bool) -> i64 {
    p::style_marks(sidebar, pane, scale, body, mono)
}

#[napi]
pub fn style_icons(known: bool, finite: bool, hidden: bool) -> i64 {
    p::style_icons(known, finite, hidden)
}

#[napi]
pub fn style_derived() -> Vec<String> {
    p::style_derived()
}

#[napi]
pub fn style_fits() -> Vec<String> {
    p::style_fits()
}

#[napi]
pub fn style_keys() -> Vec<String> {
    p::style_keys()
}

#[napi]
pub fn font_policy(
    known: bool, user: bool, source: bool, valid: bool, notice: bool, legacy: bool,
) -> i64 {
    p::font_policy(known, user, source, valid, notice, legacy)
}

#[napi]
pub fn notice_policy(required: bool, text: bool, pinned: bool, matches: bool) -> i64 {
    p::notice_policy(required, text, pinned, matches)
}

#[napi]
pub fn hex_forms() -> Vec<i64> {
    p::hex_forms()
}

#[napi]
pub fn icon_masks() -> Vec<i64> {
    p::icon_masks()
}

#[napi]
pub fn video_limits() -> Vec<i64> {
    p::video_limits()
}

#[napi]
pub fn video_source(exists: bool, regular: bool, large: bool) -> i64 {
    p::video_source(exists, regular, large)
}

#[napi]
pub fn video_poster(data: bool, large: bool, width: bool, height: bool) -> i64 {
    p::video_poster(data, large, width, height)
}

#[napi]
pub fn video_ref(file: bool, name: bool, integer: bool, positive: bool, large: bool) -> i64 {
    p::video_ref(file, name, integer, positive, large)
}

#[napi]
pub fn background_media(window: bool, supplied: bool, image: bool, valid: bool) -> i64 {
    p::background_media(window, supplied, image, valid)
}

#[napi]
pub fn background_source(target: bool, supplied: bool, image: bool, blurred: bool, distinct: bool) -> i64 {
    p::background_source(target, supplied, image, blurred, distinct)
}

#[napi]
pub fn file_icon_pair(pair: bool, ext: bool, named: bool, known: bool) -> i64 {
    p::file_icon_pair(pair, ext, named, known)
}

#[napi]
pub fn file_icon_map(unknown: bool, bad: bool, empty: bool, large: bool) -> i64 {
    p::file_icon_map(unknown, bad, empty, large)
}
