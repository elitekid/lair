// File import card under the app memory tab of migration settings.
// File selection and progress with stop control above imported files and archived chats. Clicking a chat opens its reader in place.
// On show() fetch both lists. Poll imported files every 500 ms only during a job, scheduling after each read completes.
// Refresh both lists once on completion and stop. On tab or page exit hide() clears timers and advances the generation to discard late responses.
// Avoid importing migrate-view.ts to prevent cycles. The caller provides requests and locks via deps. Use textContent except renderMarkdown for archived messages.
import { uiLanguage, uiLocale } from '../shared/i18n/core.js';
import { t } from '../shared/i18n/migrate.js';
import type { MigrateRequest } from '../shared/requests/migrate.js';
import { ARCHIVE_IMPORT_LIMIT } from '../shared/requests/migrate-archive.js';
import type {
  ArchiveConversationRow, ArchiveConversationsView, ArchiveCounts, ArchiveErrorCode, ArchiveJob, ArchiveLastJob, ArchiveMessage, ArchiveReadView,
  ArchiveSourceRow, ArchiveSourcesView, ArchiveStartResult, ArchiveState,
} from '../shared/requests/migrate-archive.js';
import { closeContextMenuIfDetached, type MenuGroup } from './context-menu.js';
import { confirmDialog } from './modals.js';
import { formatRelativeTime, formatSize, messageOf, node } from './util.js';

export interface ArchiveDeps {
  ask(request: MigrateRequest): Promise<unknown>;
  /** True for remote windows. Skip archive reads there. */
  locked(): boolean;
}

export interface ArchivePane {
  el: HTMLElement;
  /** Read both lists from scratch on tab display. */
  show(): void;
  /** Clear timers and discard late responses on tab or page exit. */
  hide(): void;
  /** Refresh only text on language or lock changes. */
  sync(): void;
  /** Synchronous context menu lookup using only attributes and in-memory rows. Return null outside this section. */
  menu(element: Element): MenuGroup[] | null;
}

/** Context menu target row in this section. */
export const ARCHIVE_ROW_SELECTOR = '.mg-ar-row, .mg-ar-conv';

/** Polling interval for imported files during a job. */
const POLL_MS = 500;

const fmt = (n: number): string => n.toLocaleString(uiLocale());

const ERR_KEY = {
  'format-unknown': 'migrate.arc.err.formatUnknown',
  'format-later': 'migrate.arc.err.formatLater',
  'origin-missing': 'migrate.arc.err.originMissing',
  'disk-full': 'migrate.arc.err.diskFull',
  'zip-invalid': 'migrate.arc.err.zipInvalid',
  'zip-limit': 'migrate.arc.err.zipLimit',
  'zip-encrypted': 'migrate.arc.err.zipEncrypted',
  'too-many-files': 'migrate.arc.err.tooManyFiles',
  'not-file': 'migrate.arc.err.notFile',
  'sensitive': 'migrate.arc.err.sensitive',
  'read-failed': 'migrate.arc.err.readFailed',
  'worker-failed': 'migrate.arc.err.workerFailed',
  'newer': 'migrate.arc.err.newer',
} as const satisfies Record<ArchiveErrorCode, string>;

const PHASE_KEY = { check: 'migrate.arc.phase.check', read: 'migrate.arc.phase.read', delete: 'migrate.arc.phase.delete' } as const;
const KIND_KEY = { import: 'migrate.arc.kind.import', resume: 'migrate.arc.kind.resume', delete: 'migrate.arc.kind.delete' } as const;
const STATE_KEY = { newer: 'migrate.arc.state.newer', broken: 'migrate.arc.state.broken' } as const;
const ROLE_KEY = { user: 'migrate.arc.role.user', assistant: 'migrate.arc.role.assistant', system: 'migrate.arc.role.system', tool: 'migrate.arc.role.tool', document: 'migrate.arc.role.document' } as const;

const errorText = (code: ArchiveErrorCode | undefined): string => (code && code in ERR_KEY ? t(ERR_KEY[code]) : t('migrate.arc.err.unknown'));

function countsText(counts: ArchiveCounts): string {
  const parts: string[] = [];
  if (counts.added > 0) parts.push(t('migrate.arc.cnt.added', { n: fmt(counts.added) }));
  if (counts.updated > 0) parts.push(t('migrate.arc.cnt.updated', { n: fmt(counts.updated) }));
  if (counts.same > 0) parts.push(t('migrate.arc.cnt.same', { n: fmt(counts.same) }));
  if (counts.older > 0) parts.push(t('migrate.arc.cnt.older', { n: fmt(counts.older) }));
  if (counts.skipped > 0) parts.push(t('migrate.arc.cnt.skipped', { n: fmt(counts.skipped) }));
  if (counts.unreadable > 0) parts.push(t('migrate.arc.cnt.unreadable', { n: fmt(counts.unreadable) }));
  if (counts.replacedChars > 0) parts.push(t('migrate.arc.cnt.replaced', { n: fmt(counts.replacedChars) }));
  return parts.join(' · ');
}

const sourceName = (row: ArchiveSourceRow): string => (row.fileCount > 1 ? t('migrate.arc.src.more', { name: row.fileName, n: fmt(row.fileCount - 1) }) : row.fileName);

function button(label: string, primary = false): HTMLButtonElement {
  const el = node('button', `btn ${primary ? 'btn-primary' : 'btn-ghost'} mg-btn`, label);
  el.type = 'button';
  return el;
}

/** A card row with a name, an optional description and controls on the right. */
function cardRow(className: string): { row: HTMLElement; name: HTMLElement; desc: HTMLElement; side: HTMLElement } {
  const row = node('div', `sp-row ${className}`);
  const label = node('div', 'sp-label');
  const name = node('span', 'cv-name');
  const desc = node('span', 'cv-desc');
  desc.hidden = true;
  label.append(name, desc);
  const side = node('div', 'cv-side');
  row.append(label, side);
  return { row, name, desc, side };
}

/** Offer the file picker only in local windows. Exclude web and remote apps as in sources.ts localPicker. */
type ArchivePicker = () => Promise<string[] | null>;
function localPicker(): ArchivePicker | null {
  const bridge = window.lair as unknown as { chooseArchiveFiles?: ArchivePicker; remote?: { mode?: string } };
  if (bridge.remote?.mode === 'remote' || typeof bridge.chooseArchiveFiles !== 'function') return null;
  return bridge.chooseArchiveFiles.bind(bridge);
}

type SourceAction = 'resume' | 'delete';

/** app.ts supplies the Markdown renderer to avoid a markdown.ts import cycle through panels and settings. */
let renderMarkdown: (text: string) => string = text => text.replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]!);
export function setArchiveMarkdown(render: (text: string) => string): void { renderMarkdown = render; }

export function createArchivePane(deps: ArchiveDeps): ArchivePane {
  const el = node('div', 'mg-archive');

  // Build the structure once and update only text.
  const listBox = node('section', 'cv-section mg-ar-main');
  const sectionHead = node('div', 'cv-section-head');
  const sectionTitle = node('h3');
  sectionHead.append(sectionTitle);
  const card = node('div', 'sp-card cv-card');
  const add = cardRow('mg-ar-top');
  const addBtn = button('', true);
  addBtn.dataset.mgArAdd = '';
  add.side.append(addBtn);
  const lockNote = node('p', 'cv-note');
  const progress = node('div', 'sp-row mg-ar-progress');
  const progressText = node('span', 'mg-ar-progress-text');
  progressText.setAttribute('role', 'status');
  const stopBtn = button('');
  stopBtn.dataset.mgArStop = '';
  progress.append(progressText, stopBtn);
  const lastLine = node('p', 'mg-line');
  lastLine.setAttribute('role', 'status');
  const noticeLine = node('p', 'mg-line is-fail');
  noticeLine.setAttribute('role', 'status');
  const stateLine = node('p', 'mg-line');
  const files = cardRow('mg-ar-head');
  const filesNone = node('span', 'cv-value');
  files.side.append(filesNone);
  const srcList = node('div', 'mg-ar-list');
  srcList.setAttribute('role', 'list');
  const srcMoreBtn = button('');
  srcMoreBtn.classList.add('mg-more');
  srcMoreBtn.dataset.mgArSrcMore = '';
  const chats = cardRow('mg-ar-head');
  const chatsNone = node('span', 'cv-value');
  chats.side.append(chatsNone);
  const convList = node('div', 'mg-ar-list');
  convList.setAttribute('role', 'list');
  const convMoreBtn = button('');
  convMoreBtn.classList.add('mg-more');
  convMoreBtn.dataset.mgArConvMore = '';
  card.append(add.row, progress, files.row, srcList, srcMoreBtn, chats.row, convList, convMoreBtn);
  listBox.append(sectionHead, card, lockNote, lastLine, noticeLine, stateLine);

  const reader = node('div', 'mg-ar-reader');
  const backBtn = button('');
  backBtn.dataset.mgArBack = '';
  const readTitle = node('h3', 'mg-ar-read-title');
  const readMeta = node('p', 'mg-line');
  const readStatus = node('p', 'mg-line');
  const readBody = node('div', 'mg-ar-msgs');
  readBody.setAttribute('aria-live', 'off');
  const readCut = node('p', 'mg-line');
  const readMoreBtn = button('');
  readMoreBtn.dataset.mgArReadMore = '';
  reader.append(backBtn, readTitle, readMeta, readStatus, readBody, readCut, readMoreBtn);
  reader.hidden = true;
  el.append(listBox, reader);

  // State
  let gen = 0;
  let active = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let phase: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
  let reason = '';
  let state: ArchiveState = 'absent';
  let job: ArchiveJob | undefined;
  let lastJob: ArchiveLastJob | undefined;
  let sources: ArchiveSourceRow[] = [];
  /** Map rendered import IDs to row data for context menus. Update alongside list rendering. */
  let srcRows = new Map<string, ArchiveSourceRow>();
  let srcNext = 0;
  let srcMore = false;
  let convs: ArchiveConversationRow[] = [];
  let convNext = 0;
  let convMore = false;
  /** If the first read after starting shows no job, assume completion and reload lists. */
  let watching = false;
  /** Request in flight to prevent repeated clicks. */
  let sending = false;
  let notice = '';
  let srcBusy = false;
  let convBusy = false;
  let srcSig = '';
  let convSig = '';
  let lastSig = '';

  const clearTimer = (): void => { if (timer !== null) { clearTimeout(timer); timer = null; } };
  const lockedNow = (): boolean => deps.locked();
  const sigNow = (): string => `${uiLanguage()}|${lockedNow() ? 1 : 0}`;

  /** Right-side row buttons double as context menu entries. Hide during jobs. */
  function actionsOf(row: ArchiveSourceRow): SourceAction[] {
    if (job || sending) return [];
    if (row.state === 'importing') return row.errorCode === 'origin-missing' ? ['delete'] : ['resume', 'delete'];
    return ['delete'];
  }

  // Rendering
  function sourceRow(row: ArchiveSourceRow): HTMLElement {
    const item = node('div', 'mg-ar-row');
    item.setAttribute('role', 'listitem');
    item.dataset.mgArSrc = row.id;
    const main = node('div', 'mg-ar-rowmain');
    main.append(node('div', 'mg-ar-name', sourceName(row)));
    const meta: string[] = [];
    const when = formatRelativeTime(row.importedAt);
    if (when) meta.push(when);
    meta.push(t('migrate.arc.src.convs', { n: row.conversations }));
    if (row.fileSize > 0) meta.push(formatSize(row.fileSize));
    main.append(node('div', 'mg-ar-meta', meta.join(' · ')));
    const counts = countsText(row.counts);
    if (counts) main.append(node('div', 'mg-ar-meta', counts));
    if (row.errorCode) main.append(node('div', 'mg-ar-meta is-fail', errorText(row.errorCode)));
    const side = node('div', 'mg-ar-side');
    const running = row.state === 'importing' && !!job && (job.sourceId === undefined || job.sourceId === row.id);
    if (row.state === 'done') side.append(node('span', 'mg-tag is-ok', t('migrate.arc.src.done')));
    else if (running) side.append(node('span', 'mg-tag is-need', t('migrate.arc.src.running')));
    else side.append(node('span', 'mg-tag is-need', t('migrate.arc.src.stopped')));
    for (const action of actionsOf(row)) {
      const act = button(t(action === 'resume' ? 'migrate.arc.resume' : 'migrate.arc.delete'));
      act.dataset.mgArAct = action;
      act.dataset.mgArId = row.id;
      side.append(act);
    }
    item.append(main, side);
    return item;
  }

  function convRow(row: ArchiveConversationRow): HTMLElement {
    const item = node('button', 'mg-ar-conv');
    item.type = 'button';
    item.setAttribute('role', 'listitem');
    item.dataset.mgArConv = String(row.id);
    item.append(
      node('span', 'mg-ar-title', row.title || t('migrate.arc.untitled')),
      node('span', 'mg-ar-meta', formatRelativeTime(row.updatedAt ?? row.createdAt)),
      node('span', 'mg-ar-meta', t('migrate.arc.conv.msgs', { n: row.messageCount })),
    );
    return item;
  }

  function progressLine(): string {
    if (!job) return '';
    const phaseText = t(PHASE_KEY[job.phase]);
    return job.bytesTotal > 0
      ? t('migrate.arc.job.line', { phase: phaseText, read: formatSize(job.bytesRead) || '0B', total: formatSize(job.bytesTotal), n: job.conversations })
      : t('migrate.arc.job.lineNoTotal', { phase: phaseText, n: job.conversations });
  }

  function lastText(): { text: string; fail: boolean } {
    if (!lastJob) return { text: '', fail: false };
    if (lastJob.stopped) return { text: t('migrate.arc.last.stopped'), fail: false };
    if (!lastJob.ok) return { text: t('migrate.arc.last.fail', { kind: t(KIND_KEY[lastJob.kind]), reason: errorText(lastJob.errorCode) }), fail: true };
    if (lastJob.kind === 'delete') return { text: t('migrate.arc.last.okDelete'), fail: false };
    return { text: t('migrate.arc.last.ok', { kind: t(KIND_KEY[lastJob.kind]), counts: lastJob.counts ? countsText(lastJob.counts) : '' }).trim(), fail: false };
  }

  function render(): void {
    const locked = lockedNow();
    const showLists = !locked && phase === 'ready' && state === 'ready';
    const picker = localPicker();
    sectionTitle.textContent = t('migrate.arc.section');
    card.hidden = locked;
    add.name.textContent = t('migrate.arc.add');
    addBtn.textContent = t('migrate.arc.add');
    addBtn.hidden = locked || !picker;
    addBtn.disabled = !!job || sending;
    add.desc.textContent = picker ? t('migrate.arc.addHint') : t('migrate.arc.addRemote');
    add.desc.hidden = false;
    lockNote.textContent = locked ? t('migrate.arc.locked') : '';
    lockNote.hidden = !locked;
    const showJob = !locked && !!job;
    progress.hidden = !showJob;
    progressText.textContent = showJob ? progressLine() : '';
    stopBtn.textContent = t('migrate.arc.stop');
    stopBtn.disabled = sending;
    const last = locked || job ? { text: '', fail: false } : lastText();
    lastLine.textContent = last.text;
    lastLine.classList.toggle('is-fail', last.fail);
    lastLine.hidden = !last.text;
    noticeLine.textContent = locked ? '' : notice;
    noticeLine.hidden = locked || !notice;

    let stateText = '';
    if (!locked) {
      if (phase === 'loading' && sources.length === 0 && convs.length === 0) stateText = t('migrate.arc.loading');
      else if (phase === 'error') stateText = t('migrate.arc.error', { reason });
      else if (phase === 'ready' && (state === 'newer' || state === 'broken')) stateText = t(STATE_KEY[state]);
    }
    stateLine.textContent = stateText;
    stateLine.classList.toggle('is-fail', phase === 'error' || state === 'broken');
    stateLine.hidden = !stateText;

    // "None" is stated only for a confirmed empty result, never while loading, locked or failed.
    const nothingYet = !locked && phase === 'ready' && state === 'absent';
    files.name.textContent = t('migrate.arc.files.title');
    files.row.hidden = !showLists && !nothingYet;
    filesNone.textContent = nothingYet || (showLists && sources.length === 0) ? t('migrate.arc.none') : '';
    srcList.setAttribute('aria-label', t('migrate.arc.files.label'));
    const nextSrcSig = `${uiLanguage()}|${state}|${job ? `${job.kind}:${job.sourceId ?? ''}` : ''}|${sending ? 1 : 0}|${sources.map(row => `${row.id}:${row.state}:${row.conversations}:${row.fileCount}:${row.errorCode ?? ''}:${Object.values(row.counts).join('.')}`).join(',')}`;
    if (nextSrcSig !== srcSig) {
      srcSig = nextSrcSig;
      const rows = showLists ? sources : [];
      srcRows = new Map(rows.map(row => [row.id, row]));
      srcList.replaceChildren(...rows.map(sourceRow));
      closeContextMenuIfDetached(ARCHIVE_ROW_SELECTOR);
    }
    srcMoreBtn.textContent = t('migrate.arc.more');
    srcMoreBtn.hidden = !showLists || !srcMore;
    srcMoreBtn.disabled = srcBusy;

    chats.name.textContent = t('migrate.arc.convs.title');
    chats.row.hidden = !showLists && !nothingYet;
    chatsNone.textContent = nothingYet || (showLists && convs.length === 0) ? t('migrate.arc.none') : '';
    convList.setAttribute('aria-label', t('migrate.arc.convs.label'));
    const nextConvSig = `${uiLanguage()}|${convs.map(row => `${row.id}:${row.title}:${row.updatedAt ?? ''}:${row.messageCount}`).join(',')}`;
    if (nextConvSig !== convSig) {
      convSig = nextConvSig;
      convList.replaceChildren(...convs.map(convRow));
      closeContextMenuIfDetached(ARCHIVE_ROW_SELECTOR);
    }
    convList.hidden = !showLists;
    convMoreBtn.textContent = t('migrate.arc.more');
    convMoreBtn.hidden = !showLists || !convMore;
    convMoreBtn.disabled = convBusy;
    backBtn.textContent = t('migrate.arc.read.back');
    readMoreBtn.textContent = t('migrate.arc.read.continue');
  }

  // Reading imported files and archived chats
  function absorbSources(view: ArchiveSourcesView, mode: 'replace' | 'head' | 'append'): void {
    state = view.state;
    job = view.job;
    lastJob = view.lastJob;
    if (mode === 'replace') {
      sources = view.sources;
      srcNext = view.nextOffset;
      srcMore = view.more;
    } else if (mode === 'head') {
      // Only the page prefix was refreshed. Replace matching IDs and retain previously fetched later rows.
      const ids = new Set(view.sources.map(row => row.id));
      sources = [...view.sources, ...sources.filter(row => !ids.has(row.id))];
      if (srcNext === 0) { srcNext = view.nextOffset; srcMore = view.more; }
    } else {
      const known = new Set(sources.map(row => row.id));
      sources = [...sources, ...view.sources.filter(row => !known.has(row.id))];
      srcNext = view.nextOffset;
      srcMore = view.more;
    }
  }

  function absorbConvs(view: ArchiveConversationsView, replace: boolean): void {
    if (replace) convs = view.conversations;
    else {
      const known = new Set(convs.map(row => row.id));
      convs = [...convs, ...view.conversations.filter(row => !known.has(row.id))];
    }
    convNext = view.nextOffset;
    convMore = view.more;
  }

  /** Reload both lists from scratch on tab display and job completion. */
  async function loadAll(mine: number): Promise<void> {
    phase = 'loading';
    render();
    try {
      const view = await deps.ask({ kind: 'migrate-archive-sources', offset: 0 }) as ArchiveSourcesView;
      if (mine !== gen) return;
      absorbSources(view, 'replace');
      if (view.state === 'ready') {
        const list = await deps.ask({ kind: 'migrate-archive-conversations', offset: 0 }) as ArchiveConversationsView;
        if (mine !== gen) return;
        absorbConvs(list, true);
      } else { convs = []; convNext = 0; convMore = false; }
      phase = 'ready';
    } catch (failure) {
      if (mine !== gen) return;
      phase = 'error';
      reason = messageOf(failure);
    }
    render();
    follow();
  }

  /** Schedule only after the previous read completes to avoid overlapping reads. */
  function follow(): void {
    clearTimer();
    if (!active || (!job && !watching)) return;
    const mine = gen;
    timer = setTimeout(() => { timer = null; void poll(mine); }, POLL_MS);
  }

  async function poll(mine: number): Promise<void> {
    if (mine !== gen || !active) return;
    let ended = false;
    try {
      const view = await deps.ask({ kind: 'migrate-archive-sources', offset: 0 }) as ArchiveSourcesView;
      if (mine !== gen) return;
      absorbSources(view, 'head');
      watching = false;
      ended = !view.job;
    } catch (failure) {
      if (mine !== gen) return;
      watching = false;
      phase = 'error';
      reason = messageOf(failure);
      render();
      return;
    }
    render();
    // Refresh both lists once on completion and stop. loadAll follows any intervening new job.
    if (ended) void loadAll(mine); else follow();
  }

  async function moreSources(): Promise<void> {
    if (srcBusy || !srcMore) return;
    const mine = gen;
    srcBusy = true;
    render();
    try {
      const view = await deps.ask({ kind: 'migrate-archive-sources', offset: srcNext }) as ArchiveSourcesView;
      if (mine !== gen) return;
      absorbSources(view, 'append');
    } catch (failure) {
      if (mine !== gen) return;
      notice = t('migrate.arc.error', { reason: messageOf(failure) });
    }
    srcBusy = false;
    render();
  }

  async function moreConvs(): Promise<void> {
    if (convBusy || !convMore) return;
    const mine = gen;
    convBusy = true;
    render();
    try {
      const view = await deps.ask({ kind: 'migrate-archive-conversations', offset: convNext }) as ArchiveConversationsView;
      if (mine !== gen) return;
      absorbConvs(view, false);
    } catch (failure) {
      if (mine !== gen) return;
      notice = t('migrate.arc.error', { reason: messageOf(failure) });
    }
    convBusy = false;
    render();
  }

  // Starting and stopping
  const refusedText = (refused: Extract<ArchiveStartResult, { refused: unknown }>['refused']): string => (refused === 'busy' ? t('migrate.arc.refused.busy') : errorText(refused));

  async function start(request: MigrateRequest): Promise<void> {
    if (sending || lockedNow()) return;
    const mine = gen;
    sending = true;
    notice = '';
    render();
    try {
      const result = await deps.ask(request) as ArchiveStartResult;
      if (mine !== gen) return;
      if ('started' in result) {
        // Clear previous results on new work and read progress immediately to track the job.
        lastJob = undefined;
        watching = true;
        sending = false;
        clearTimer();
        void poll(mine);
        render();
        return;
      }
      notice = refusedText(result.refused);
    } catch (failure) {
      if (mine !== gen) return;
      notice = t('migrate.arc.fail.request', { reason: messageOf(failure) });
    }
    sending = false;
    render();
  }

  async function addFiles(): Promise<void> {
    const pick = localPicker();
    if (!pick || job || sending) return;
    const mine = gen;
    let paths: string[] | null = null;
    try { paths = await pick(); }
    catch (failure) { if (mine === gen) { notice = t('migrate.arc.fail.request', { reason: messageOf(failure) }); render(); } return; }
    if (mine !== gen || !paths || paths.length === 0) return;
    // Report excess selections with the same too-many-files message before request validation rejects them.
    if (paths.length > ARCHIVE_IMPORT_LIMIT) { notice = refusedText('too-many-files'); render(); return; }
    await start({ kind: 'migrate-archive-import', paths });
  }

  async function stop(): Promise<void> {
    if (sending) return;
    const mine = gen;
    sending = true;
    render();
    try { await deps.ask({ kind: 'migrate-archive-stop' }); }
    catch (failure) { if (mine === gen) notice = t('migrate.arc.fail.request', { reason: messageOf(failure) }); }
    if (mine !== gen) return;
    sending = false;
    watching = true;
    clearTimer();
    void poll(mine);
    render();
  }

  async function runAction(action: SourceAction, id: string): Promise<void> {
    const row = sources.find(item => item.id === id);
    if (!row || !actionsOf(row).includes(action)) return;
    if (action === 'resume') { await start({ kind: 'migrate-archive-resume', sourceId: id }); return; }
    const mine = gen;
    const ok = await confirmDialog({ title: t('migrate.arc.delete.title'), body: t('migrate.arc.delete.body', { name: sourceName(row) }), confirmLabel: t('migrate.arc.delete'), danger: true, defaultCancel: true });
    if (!ok || mine !== gen) return;
    await start({ kind: 'migrate-archive-delete', sourceId: id });
  }

  // Reader
  /** Per-message code fence state holds the opening line when a chunk ends inside a fence. */
  interface Fence { char: string; len: number; line: string; quote: string }
  interface Shown { seq: number; text: string; body: HTMLElement; fence: Fence | null }

  /** Scan chunk lines for the final fence state, inheriting open from the previous chunk. */
  function fenceAfter(text: string, open: Fence | null): Fence | null {
    let fence = open;
    for (const raw of text.split('\n')) {
      const full = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      // Handle quoted fences likewise, stripping leading > markers for detection and restoring them when reopening.
      const quote = /^(?: {0,3}> ?)*/.exec(full)![0];
      const line = full.slice(quote.length);
      if (fence) {
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (close && close[1]![0] === fence.char && close[1]!.length >= fence.len) fence = null;
      } else {
        const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (m && !(m[1]![0] === '`' && m[2]!.includes('`'))) fence = { char: m[1]![0]!, len: m[1]!.length, line: full, quote };
      }
    }
    return fence;
  }

  /** Render chunk HTML by prepending any inherited opening fence and appending a closing fence if a nonfinal chunk ends inside one. */
  function pieceHtml(message: ArchiveMessage, open: Fence | null): { html: string; fence: Fence | null } {
    const fence = fenceAfter(message.text, open);
    let text = open ? `${open.line}\n${message.text}` : message.text;
    if (message.cut && fence) text += `${text.endsWith('\n') ? '' : '\n'}${fence.quote}${fence.char.repeat(fence.len)}`;
    return { html: renderMarkdown(text), fence };
  }
  let readId = 0;
  let readToken = 0;
  let readNext = { offset: 0, from: 0 };
  let readHasMore = false;
  let readCutNow = false;
  let readBusy = false;
  let shown: Shown[] = [];

  function messageEl(message: ArchiveMessage): Shown {
    const block = node('div', 'mg-ar-msg');
    const head = node('div', 'mg-ar-msghead');
    const roleKey = message.role in ROLE_KEY ? ROLE_KEY[message.role as keyof typeof ROLE_KEY] : null;
    if (roleKey) head.append(node('span', 'mg-tag', t(roleKey)));
    const when = formatRelativeTime(message.createdAt);
    if (when) head.append(node('span', 'mg-ar-meta', when));
    const body = node('div', 'mg-ar-md message-content');
    // Insert only Markdown renderer output, which escapes raw HTML as text. Never insert source directly.
    const piece = pieceHtml(message, null);
    body.innerHTML = piece.html;
    if (head.childElementCount) block.append(head);
    block.append(body);
    readBody.append(block);
    return { seq: message.seq, text: message.text, body, fence: piece.fence };
  }

  function absorbRead(view: ArchiveReadView): void {
    if (view.conversation) {
      readTitle.textContent = view.conversation.title || t('migrate.arc.untitled');
      // Show each Markdown file's name because each is one chat and a multi-file batch takes its first file's name.
      const conv = view.conversation;
      readMeta.textContent = conv.app === 'markdown' ? t('migrate.arc.read.file', { name: conv.externalId.split(/[\\/]/).pop() ?? conv.externalId })
        : conv.sourceNames.length ? t('migrate.arc.read.files', { names: conv.sourceNames.join(', ') }) : '';
      readMeta.hidden = !readMeta.textContent;
    }
    for (const message of view.messages) {
      const last = shown[shown.length - 1];
      if (last && last.seq === message.seq && message.from > 0) {
        // Append the remainder of a truncated message in place without rerendering the prefix or rebuilding long documents on each page.
        const more = node('div', 'mg-ar-md message-content');
        const piece = pieceHtml(message, last.fence);
        more.innerHTML = piece.html;
        last.body.after(more);
        last.body = more;
        last.fence = piece.fence;
      } else shown.push(messageEl(message));
    }
    readNext = { offset: view.nextOffset, from: view.nextFrom };
    readHasMore = view.more;
    readCutNow = view.messages.some(message => message.cut);
  }

  function renderRead(status = ''): void {
    readStatus.textContent = status;
    readStatus.hidden = !status;
    readCut.textContent = readCutNow && readHasMore ? t('migrate.arc.read.cut') : '';
    readCut.hidden = !readCut.textContent;
    readMoreBtn.hidden = !readHasMore;
    readMoreBtn.disabled = readBusy;
    readMoreBtn.textContent = t('migrate.arc.read.continue');
    backBtn.textContent = t('migrate.arc.read.back');
    readBody.setAttribute('aria-label', t('migrate.arc.read.label'));
  }

  async function readPage(first: boolean): Promise<void> {
    if (readBusy) return;
    const mine = readToken;
    const id = readId;
    readBusy = true;
    renderRead(first ? t('migrate.arc.read.loading') : '');
    let status = '';
    try {
      const request: MigrateRequest = first
        ? { kind: 'migrate-archive-read', conversationId: id }
        : { kind: 'migrate-archive-read', conversationId: id, offset: readNext.offset, from: readNext.from };
      const view = await deps.ask(request) as ArchiveReadView;
      if (mine !== readToken) return;
      if (view.state !== 'ready' || !view.conversation) { status = t('migrate.arc.read.gone'); readHasMore = false; }
      else absorbRead(view);
    } catch (failure) {
      if (mine !== readToken) return;
      status = t('migrate.arc.error', { reason: messageOf(failure) });
    }
    readBusy = false;
    renderRead(status);
  }

  function openConversation(id: number): void {
    const row = convs.find(item => item.id === id);
    readToken++;
    readId = id;
    readBusy = false;
    shown = [];
    readNext = { offset: 0, from: 0 };
    readHasMore = false;
    readCutNow = false;
    readBody.replaceChildren();
    readTitle.textContent = row?.title || t('migrate.arc.untitled');
    readMeta.textContent = '';
    readMeta.hidden = true;
    listBox.hidden = true;
    reader.hidden = false;
    // The list sits below the paste section, so bring the reader's start into view.
    reader.scrollIntoView({ block: 'nearest' });
    void readPage(true);
  }

  function closeReader(): void {
    readToken++;
    readBusy = false;
    shown = [];
    readBody.replaceChildren();
    reader.hidden = true;
    listBox.hidden = false;
  }

  // Handle clicks only within this section.
  el.addEventListener('click', event => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const act = target.closest<HTMLElement>('[data-mg-ar-act]');
    if (act) { void runAction(act.dataset.mgArAct as SourceAction, act.dataset.mgArId ?? ''); return; }
    if (target.closest('[data-mg-ar-add]')) { void addFiles(); return; }
    if (target.closest('[data-mg-ar-stop]')) { void stop(); return; }
    if (target.closest('[data-mg-ar-src-more]')) { void moreSources(); return; }
    if (target.closest('[data-mg-ar-conv-more]')) { void moreConvs(); return; }
    const conv = target.closest<HTMLElement>('[data-mg-ar-conv]');
    if (conv) { openConversation(Number(conv.dataset.mgArConv)); return; }
    if (target.closest('[data-mg-ar-back]')) { closeReader(); return; }
    if (target.closest('[data-mg-ar-read-more]')) void readPage(false);
  });

  function reset(): void {
    gen++;
    clearTimer();
    readToken++;
    readBusy = false;
    shown = [];
    readBody.replaceChildren();
    reader.hidden = true;
    listBox.hidden = false;
    phase = 'idle';
    reason = '';
    state = 'absent';
    job = undefined;
    lastJob = undefined;
    sources = []; srcRows = new Map(); srcNext = 0; srcMore = false;
    convs = []; convNext = 0; convMore = false;
    watching = false;
    sending = false;
    notice = '';
    srcBusy = false;
    convBusy = false;
    srcSig = '';
    convSig = '';
  }

  render();
  lastSig = sigNow();

  return {
    el,
    show() {
      reset();
      active = true;
      lastSig = sigNow();
      if (lockedNow()) { render(); return; }
      void loadAll(gen);
    },
    hide() {
      active = false;
      reset();
    },
    sync() {
      const sig = sigNow();
      if (sig === lastSig) return;
      lastSig = sig;
      if (!active) return;
      srcSig = '';
      convSig = '';
      if (lockedNow()) { reset(); active = true; }
      else if (phase === 'idle') { void loadAll(gen); return; }
      render();
      if (!reader.hidden) renderRead(readStatus.textContent ?? '');
    },
    menu(element) {
      if (!(element instanceof HTMLElement)) return null;
      const srcId = element.dataset.mgArSrc;
      if (srcId !== undefined) {
        const row = srcRows.get(srcId);
        if (!row) return null;
        const items = actionsOf(row).map(action => ({
          label: t(action === 'resume' ? 'migrate.arc.resume' : 'migrate.arc.delete'),
          ...(action === 'delete' ? { danger: true } : {}),
          run: () => { void runAction(action, srcId); },
        }));
        return items.length ? [items] : null;
      }
      const convId = element.dataset.mgArConv;
      if (convId !== undefined) return [[{ label: t('migrate.arc.menu.open'), run: () => openConversation(Number(convId)) }]];
      return null;
    },
  };
}
