use super::{Timed, X, deadline, err};
use napi::Result;
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::mpsc::{self, Receiver, Sender},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use x11rb::{
    CURRENT_TIME, NONE,
    connection::Connection,
    protocol::{Event, res::ConnectionExt as _, xproto::*},
    rust_connection::RustConnection,
    wrapper::ConnectionExt as _,
};

x11rb::atom_manager! {
    Atoms: AtomsCookie {
        CLIPBOARD, TARGETS, UTF8_STRING, INCR, MULTIPLE, TIMESTAMP, SAVE_TARGETS,
        DELETE, INSERT_SELECTION, INSERT_PROPERTY, TARGET_SIZES, CLIPBOARD_MANAGER,
    }
}

fn remaining(end: Instant) -> Duration {
    end.saturating_duration_since(Instant::now())
}

struct Paste {
    text: String,
    prepare: Instant,
    end: Instant,
    ready: Sender<()>,
    pressed: Receiver<()>,
    done: Sender<bool>,
}

// Dropping the only sender stops the owner, including when it is idle.
#[derive(Default)]
pub(super) struct Clipboard(RefCell<Option<(Sender<Paste>, JoinHandle<()>)>>);

impl Drop for Clipboard {
    fn drop(&mut self) {
        // The process may end right after the bridge: wait until the owner has handed its content on.
        if let Some((jobs, owner)) = self.0.get_mut().take() {
            drop(jobs);
            let _ = owner.join();
        }
    }
}

impl Clipboard {
    /// False when no paste keys were sent, so the text can be typed another way. Once they are sent the
    /// answer is true or an error.
    pub(super) fn paste(
        &self,
        text: &str,
        limit: Instant,
        press: impl FnOnce(Instant) -> Result<()>,
    ) -> Result<bool> {
        // Reserve time for the key fallback, even for a single character.
        let end = deadline(1500.).min(limit - Duration::from_millis(100));
        let prepare = deadline(350.).min(end - Duration::from_millis(100));
        if remaining(prepare).is_zero() {
            return Ok(false);
        }
        let (ready, wait) = mpsc::channel();
        let (pressed, key) = mpsc::channel();
        let (done, result) = mpsc::channel();
        let job = Paste {
            text: text.into(),
            prepare,
            end,
            ready,
            pressed: key,
            done,
        };
        let mut worker = self.0.borrow_mut();
        if worker.is_none() {
            let (tx, rx) = mpsc::channel();
            let spawned = thread::Builder::new()
                .name("x11-clipboard".into())
                .spawn(move || {
                    if let Ok(mut owner) = Owner::open(prepare) {
                        owner.run(rx);
                    }
                });
            let Ok(handle) = spawned else {
                return Ok(false);
            };
            *worker = Some((tx, handle));
        }
        if worker.as_ref().unwrap().0.send(job).is_err() {
            *worker = None;
            return Ok(false);
        }
        if wait.recv_timeout(remaining(prepare)).is_err() || remaining(prepare).is_zero() {
            return Ok(false);
        }
        let keys = press(end - Duration::from_millis(25));
        // Even a press that reported an error may have reached the program.
        let _ = pressed.send(());
        // Allow the worker to report a delivery even if restore took its full budget.
        let report = end + Duration::from_millis(10);
        let served = result.recv_timeout(remaining(report)).unwrap_or(false);
        keys.map_err(super::unconfirmed)?;
        // Typing it again would put the text there twice if the program only reads late.
        if !served {
            return Err(super::unconfirmed(napi::Error::from_reason("the paste was not read")));
        }
        Ok(true)
    }
}

type Saved = HashMap<Atom, GetPropertyReply>;

/// A paste whose keys were sent but whose text `pid` has not read. It stays on offer until `end`.
struct Unread {
    text: String,
    pid: u32,
    end: Instant,
}

struct Owner {
    c: RustConnection<Timed>,
    window: Window,
    a: Atoms,
    mime: Atom,
    saved: HashMap<Atom, Saved>,
    unread: Option<Unread>,
}

impl Owner {
    fn open(end: Instant) -> Result<Self> {
        let (c, root) = X::connection(end)?;
        if let Ok(query) = c.res_query_version(1, 2) {
            let _ = query.reply();
        }
        let a = Atoms::new(&c).map_err(err)?.reply().map_err(err)?;
        let mime = c
            .intern_atom(false, b"text/plain;charset=utf-8")
            .map_err(err)?
            .reply()
            .map_err(err)?
            .atom;
        let window = Self::window(&c, root)?;
        Ok(Self {
            c,
            window,
            a,
            mime,
            saved: HashMap::new(),
            unread: None,
        })
    }

    fn window(c: &RustConnection<Timed>, parent: Window) -> Result<Window> {
        let w = c.generate_id().map_err(err)?;
        c.create_window(
            0, w, parent, 0, 0, 1, 1, 0, WindowClass::INPUT_ONLY, 0, &CreateWindowAux::new(),
        )
        .map_err(err)?
        .check()
        .map_err(err)?;
        Ok(w)
    }

    fn run(&mut self, jobs: Receiver<Paste>) {
        loop {
            let job = if self.saved.is_empty() && self.unread.is_none() {
                let Ok(job) = jobs.recv() else { break };
                job
            } else {
                self.c.stream().1.set(deadline(100.));
                if self.wait_for_readers().is_err() {
                    return;
                }
                match jobs.recv_timeout(Duration::from_millis(5)) {
                    Ok(job) => job,
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(_) => break,
                }
            };
            let success = self.paste(&job).unwrap_or(false);
            let _ = job.done.send(success);
        }
        self.close();
    }

    /// Serves between pastes: the user's content, or the text of a paste not read yet.
    fn wait_for_readers(&mut self) -> Result<()> {
        let Some(mut late) = self.unread.take() else {
            self.serve(None, None)?;
            return Ok(());
        };
        if self.serve(Some(late.text.as_bytes()), Some(late.pid))? {
            late.end = deadline(80.);
        }
        if Instant::now() < late.end {
            self.unread = Some(late);
        } else {
            self.give_back();
        }
        Ok(())
    }

    /// This thread ends with the bridge, so the user's clipboard goes to the clipboard manager, if there is one.
    fn close(&mut self) {
        // A paste that is still unread gets a last chance before the user's content comes back.
        let end = deadline(1000.);
        self.c.stream().1.set(deadline(1500.));
        while self.unread.is_some() && Instant::now() < end {
            if self.wait_for_readers().is_err() {
                return;
            }
            thread::sleep(Duration::from_millis(5));
        }
        if self.unread.take().is_some() {
            self.give_back();
        }
        let (clipboard, manager, save) =
            (self.a.CLIPBOARD, self.a.CLIPBOARD_MANAGER, self.a.SAVE_TARGETS);
        let Some(saved) = self.saved.get(&clipboard).filter(|s| !s.is_empty()) else {
            return;
        };
        let targets: Vec<_> = saved.keys().copied().collect();
        if self.owner(clipboard).ok() != Some(self.window)
            || self.owner(manager).ok().is_none_or(|w| w == NONE)
        {
            return;
        }
        let _ = self.c.change_property32(PropMode::REPLACE, self.window, save, AtomEnum::ATOM, &targets);
        // The manager reads the content from us while this waits for its answer.
        let _ = self.convert(self.window, manager, save);
    }

    /// Ends the offer of pasted text: what was saved is served again, other selections are let go.
    fn give_back(&mut self) {
        for selection in [self.a.CLIPBOARD, AtomEnum::PRIMARY.into()] {
            let Ok(owner) = self.owner(selection) else {
                continue;
            };
            if owner != self.window {
                self.saved.remove(&selection);
                continue;
            }
            // Re-announce restored formats to clients caching TARGETS.
            let restored = if self.saved.get(&selection).is_none_or(Saved::is_empty) {
                self.saved.remove(&selection);
                NONE
            } else {
                self.window
            };
            let _ = self.c.set_selection_owner(restored, selection, CURRENT_TIME);
        }
        let _ = self.c.flush();
    }

    fn owner(&self, selection: Atom) -> Result<Window> {
        Ok(self.c
            .get_selection_owner(selection)
            .map_err(err)?
            .reply()
            .map_err(err)?
            .owner)
    }

    fn paste(&mut self, job: &Paste) -> Result<bool> {
        // While an earlier paste is unread, a second one could end its offer and hand it the user's content.
        if remaining(job.prepare).is_zero() || self.unread.is_some() {
            return Ok(false);
        }
        let selections = [self.a.CLIPBOARD, AtomEnum::PRIMARY.into()];
        self.c.stream().1.set(job.prepare);
        let focus = self.c
            .get_input_focus()
            .map_err(err)?
            .reply()
            .map_err(err)?
            .focus;
        // Without the program typed into, its read cannot be told from that of a clipboard watcher.
        let Some(pid) = (focus > 1).then(|| X::client_pid(&self.c, focus)).flatten() else {
            return Ok(false);
        };
        let mut previous = Vec::new();
        let owners = [self.owner(selections[0])?, self.owner(selections[1])?];
        // GTK 3 drops its selection when it loses PRIMARY, and the paste would add to the text instead of
        // replacing it.
        if owners[1] != NONE
            && owners[1] != self.window
            && X::client_pid(&self.c, owners[1]) == Some(pid)
        {
            return Ok(false);
        }
        for (selection, owner) in selections.into_iter().zip(owners) {
            if owner != self.window {
                self.saved.remove(&selection);
                if owner != NONE {
                    previous.push((selection, self.snapshot(selection)?));
                }
            }
        }
        for (selection, owner) in selections.into_iter().zip(owners) {
            if self.owner(selection)? != owner {
                return Ok(false);
            }
        }
        self.serve(None, None)?;
        self.saved.extend(previous);

        let mut sent = false;
        let result: Result<bool> = (|| {
            for selection in selections {
                if remaining(job.prepare).is_zero() {
                    return Ok(false);
                }
                self.c
                    .set_selection_owner(self.window, selection, CURRENT_TIME)
                    .map_err(err)?;
                if self.owner(selection)? != self.window {
                    return Ok(false);
                }
            }
            // The sender answers after its key press, or is dropped without one.
            if job.ready.send(()).is_err() || job.pressed.recv().is_err() {
                return Ok(false);
            }
            sent = true;
            let until = deadline(1000.).min(job.end - Duration::from_millis(25));
            self.c.stream().1.set(until);
            // A program can read more than once for one paste (for its event and for the field), so the text
            // stays offered until it has been quiet for a moment.
            let mut quiet = None;
            while Instant::now() < quiet.map_or(until, |q: Instant| q.min(until)) {
                if self.serve(Some(job.text.as_bytes()), Some(pid))? {
                    quiet = Some(deadline(80.));
                }
                thread::sleep(remaining(until).min(Duration::from_millis(2)));
            }
            Ok(quiet.is_some())
        })();

        if sent && !matches!(result, Ok(true)) {
            // The keys are out: a program that reads late must get this text, never what the user had.
            self.unread = Some(Unread {
                text: job.text.clone(),
                pid,
                end: deadline(10_000.),
            });
        } else {
            // Subsequent requests see the saved formats, even when no key was pressed.
            self.c.stream().1.set(job.end);
            self.give_back();
        }
        result
    }

    fn snapshot(&mut self, selection: Atom) -> Result<Saved> {
        // A fresh requestor isolates late replies and abandoned INCR transfers.
        let w = Self::window(&self.c, self.window)?;
        let data = (|| {
            let targets = self.convert(w, selection, self.a.TARGETS)?;
            let targets: Vec<_> = match targets.as_ref().and_then(|p| p.value32()) {
                Some(values) => values.collect(),
                None => vec![self.a.UTF8_STRING, self.mime, AtomEnum::STRING.into()],
            };
            let a = &self.a;
            let meta = [
                NONE, a.TARGETS, a.INCR, a.MULTIPLE, a.TIMESTAMP, a.SAVE_TARGETS,
                a.DELETE, a.INSERT_SELECTION, a.INSERT_PROPERTY, a.TARGET_SIZES,
            ];
            let mut saved = Saved::new();
            for target in targets {
                if !meta.contains(&target) && !saved.contains_key(&target) {
                    if let Some(value) = self.convert(w, selection, target)? {
                        saved.insert(target, value);
                    }
                }
            }
            Ok(saved)
        })();
        let _ = self.c.destroy_window(w);
        let _ = self.c.flush();
        data
    }

    fn property_words(&self) -> u32 {
        // ChangeProperty has a six-word header.
        u32::from(self.c.setup().maximum_request_length) - 6
    }

    fn convert(
        &mut self,
        w: Window,
        selection: Atom,
        target: Atom,
    ) -> Result<Option<GetPropertyReply>> {
        let end = self.c.stream().1.get();
        self.c
            .convert_selection(w, selection, target, target, CURRENT_TIME)
            .map_err(err)?;
        self.c.flush().map_err(err)?;
        while Instant::now() < end {
            match self.c.poll_for_event().map_err(err)? {
                Some(Event::SelectionNotify(e))
                    if e.requestor == w && e.selection == selection && e.target == target =>
                {
                    if e.property == NONE {
                        return Ok(None);
                    }
                    let p = self.c
                        .get_property(false, w, e.property, AtomEnum::ANY, 0, self.property_words())
                        .map_err(err)?
                        .reply()
                        .map_err(err)?;
                    // Content too large to keep would be lost by the paste, so there is none then.
                    if p.type_ == self.a.INCR || p.bytes_after > 0 {
                        return Err(err("the selection is too large to keep"));
                    }
                    let complete = p.type_ != NONE && matches!(p.format, 8 | 16 | 32);
                    return Ok(complete.then_some(p));
                }
                Some(event) => {
                    self.handle(event, None, None);
                }
                None => thread::sleep(remaining(end).min(Duration::from_millis(2))),
            }
        }
        Err(err("selection conversion timed out"))
    }

    fn serve(&mut self, text: Option<&[u8]>, pid: Option<u32>) -> Result<bool> {
        while Instant::now() < self.c.stream().1.get() {
            let Some(event) = self.c.poll_for_event().map_err(err)? else {
                break;
            };
            if self.handle(event, text, pid) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn handle(&mut self, event: Event, text: Option<&[u8]>, pid: Option<u32>) -> bool {
        match event {
            Event::SelectionClear(e) if e.owner == self.window => {
                self.saved.remove(&e.selection);
            }
            Event::SelectionRequest(e)
                if e.owner == self.window
                    && (e.selection == self.a.CLIPBOARD || e.selection == u32::from(AtomEnum::PRIMARY)) =>
            {
                // Check before SelectionNotify can cause the requestor to disappear.
                let requester = if pid.is_some() && e.target != self.a.TARGETS {
                    X::client_pid(&self.c, e.requestor)
                } else {
                    None
                };
                // Serve clipboard managers too, but don't count their reads.
                return self.answer(e, text).unwrap_or(false)
                    && pid.zip(requester).is_none_or(|(focus, reader)| focus == reader);
            }
            _ => {}
        }
        false
    }

    fn answer(&self, e: SelectionRequestEvent, text: Option<&[u8]>) -> Result<bool> {
        let property = if e.property == NONE {
            e.target
        } else {
            e.property
        };
        let mut notify = SelectionNotifyEvent {
            response_type: SELECTION_NOTIFY_EVENT,
            sequence: 0,
            time: e.time,
            requestor: e.requestor,
            selection: e.selection,
            target: e.target,
            property: NONE,
        };
        let mut served = false;
        if e.target == self.a.MULTIPLE {
            // Clipboard managers ask for all formats at once, as pairs of (format, property); the property
            // of a format that cannot be given is set to NONE.
            let list = self.c
                .get_property(false, e.requestor, property, AtomEnum::ANY, 0, self.property_words())
                .map_err(err)?
                .reply()
                .map_err(err)?;
            let mut pairs: Vec<u32> = list.value32().map(|v| v.collect()).unwrap_or_default();
            for pair in pairs.chunks_exact_mut(2) {
                match self.put(&e, pair[0], pair[1], text)? {
                    Some(pasted) => served |= pasted,
                    None => pair[1] = NONE,
                }
            }
            self.c
                .change_property32(PropMode::REPLACE, e.requestor, property, list.type_, &pairs)
                .map_err(err)?
                .check()
                .map_err(err)?;
            notify.property = property;
        } else if let Some(pasted) = self.put(&e, e.target, property, text)? {
            served = pasted;
            notify.property = property;
        }
        self.c
            .send_event(false, e.requestor, EventMask::NO_EVENT, notify)
            .map_err(err)?
            .check()
            .map_err(err)?;
        Ok(served)
    }

    /// Writes one format into a property of the requestor. None when there is no such format; true when it
    /// was the pasted text.
    fn put(
        &self,
        e: &SelectionRequestEvent,
        target: Atom,
        property: Atom,
        text: Option<&[u8]>,
    ) -> Result<Option<bool>> {
        let saved = self.saved.get(&e.selection);
        let utf8 = [self.a.UTF8_STRING, self.mime];
        if target == self.a.TARGETS {
            let mut targets = vec![self.a.TARGETS];
            if text.is_some() {
                targets.extend(utf8);
            } else if let Some(data) = saved {
                targets.extend(data.keys().copied());
            }
            self.c
                .change_property32(PropMode::REPLACE, e.requestor, property, AtomEnum::ATOM, &targets)
                .map_err(err)?
                .check()
                .map_err(err)?;
        } else if let Some(bytes) = text {
            if !utf8.contains(&target) {
                return Ok(None);
            }
            let mut mode = PropMode::REPLACE;
            for chunk in bytes.chunks(self.property_words() as usize * 4) {
                if remaining(self.c.stream().1.get()).is_zero() {
                    return Err(err("paste timed out"));
                }
                self.c
                    .change_property8(mode, e.requestor, property, target, chunk)
                    .map_err(err)?
                    .check()
                    .map_err(err)?;
                mode = PropMode::APPEND;
            }
            return Ok(Some(true));
        } else if let Some(p) = saved.and_then(|s| s.get(&target)) {
            let count = p.value.len() as u32 / (u32::from(p.format) / 8);
            self.c
                .change_property(
                    PropMode::REPLACE, e.requestor, property, p.type_, p.format, count, &p.value,
                )
                .map_err(err)?
                .check()
                .map_err(err)?;
        } else {
            return Ok(None);
        }
        Ok(Some(false))
    }
}
