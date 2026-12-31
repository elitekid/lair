// Document source UI includes read status, DOCX, spreadsheet and large text previews and the project Sources tab.
// evidence.ts handles evidence chips and rows.
import type { DocKindView, DocLocView, DocStateView, DocTarget, DocViewSpec, DocumentView, ProjectSourceList, ProjectSourceView, Session } from '../shared/contracts.js';
import type { SourceUploadBridge } from '../shared/web-gap-bridge.js';
import { DOC_FILE_BYTES, SOURCE_PICK_MAX } from '../shared/document-limits.js';
import { GUEST_FEATURE_SOURCE_UPLOAD } from '../remote/shared.js';
import { hostSupports } from './host-features.js';
import { } from './view-only.js';
import { closeContextMenuIn, type MenuGroup } from './context-menu.js';
import { panelNav, panelRow, panelState, syncRows, type PanelNav, type SyncItem } from './panel-kit.js';
import { confirmDialog, toast } from './modals.js';
import { beginToolTab, openDocument, toolPanelCurrent } from './panels.js';
import { projectOf } from './projects.js';
import { homeProject, insideFolder } from './project-paths.js';
import { projectTabs, rememberTab } from './project-panel.js';
import { app, focusedPane, paneDest, paneFolder, paneSession, scheduleRender } from './state.js';
import { messageOf, node } from './util.js';
import { fileNoteText, wireTextList } from './backend-text.js';
import { wireLocal, type WireText, type WireTexts } from '../shared/i18n/wire.js';
import { t } from '../shared/i18n/library.js';
import { t as commonText } from '../shared/i18n/common.js';

// Read status labels

type StateTone = 'reading' | 'done' | 'partial' | 'failed' | 'blur' | 'idle';

const IMAGE_BLURRY_KEY = 'wireDocs.note.imageBlurry';
const BLURRY_KEYS: ReadonlySet<string> = new Set([IMAGE_BLURRY_KEY, 'wireDocs.note.pdfBlurry']);

/** Key at index i in paired notesI18n. Missing or mismatched lengths leave older records displaying raw text. */
function noteKey(notes: readonly string[], paired: WireTexts | undefined, index: number): string | undefined {
  return paired && paired.length === notes.length ? paired[index]?.key : undefined;
}

/** Only ocr.blurry > 0 or either blurry note key signals blurry units. Never compare wording. Older records without keys and OCR count as clear. */
function blurred(state: DocStateView): boolean {
  if ((state.ocr?.blurry ?? 0) > 0) return true;
  return state.notes.some((_, index) => BLURRY_KEYS.has(noteKey(state.notes, state.notesI18n, index) ?? ''));
}

/** Short status and color category for attachment chips and source rows. */
export function docStateText(state: DocStateView): { text: string; tone: StateTone } {
  switch (state.state) {
    case 'queued': return { text: t('library.sources.queued'), tone: 'reading' };
    case 'reading': {
      const progress = state.progress;
      return { text: progress && progress.total > 0 ? t('library.sources.readingProgress', { done: progress.done, total: progress.total, unit: wireLocal(progress.unitI18n, progress.unit) }) : t('library.sources.reading'), tone: 'reading' };
    }
    case 'done': return blurred(state) ? { text: t(state.kind === 'image' ? 'library.sources.imageBlurred' : 'library.sources.blurred'), tone: 'blur' } : { text: t('library.sources.done'), tone: 'done' };
    case 'partial': return state.reasonI18n?.key === 'wireDocs.reason.noReadableText' ? { text: t('library.sources.noText'), tone: 'idle' } : { text: t('library.sources.partial'), tone: 'partial' };
    case 'failed': return { text: t('library.sources.failed'), tone: 'failed' };
    default: return { text: t('library.sources.unsupported'), tone: 'idle' };
  }
}

/** Amount read (3 pages, 15 paragraphs, sheet 2 or 40,000 lines). Empty if unknown. */
function extentLabel(state: DocStateView): string {
  if (state.kind === 'image') return '';
  if (state.pages) return t('library.sources.pages', { n: state.pages });
  if (state.blocks) return t('library.sources.blocks', { n: state.blocks });
  if (state.sheets?.length) return t('library.sources.sheets', { n: state.sheets.length });
  if (state.lines) return t('library.sources.lines', { lines: state.lines });
  return '';
}

/** Keep chip text short for narrow panes. Put partial, blurry and failed read reasons in title. */
export function docChipText(state: DocStateView): { text: string; tone: StateTone } {
  const base = docStateText(state);
  if (state.state === 'done' && base.tone === 'done') {
    if (state.kind === 'image') return { text: t('library.sources.imageRead'), tone: 'done' };
    const extent = extentLabel(state);
    return { text: extent ? t('library.sources.readExtent', { extent }) : t('library.sources.done'), tone: 'done' };
  }
  return base;
}

/** Title includes reason, omitted ranges, notes and OCR confidence for images and scans. */
export function docStateTitle(state: DocStateView): string {
  const lines: string[] = [];
  if (state.reason) lines.push(wireLocal(state.reasonI18n, state.reason));
  if (state.missing.length) lines.push(t('library.sources.missing', { range: wireTextList(state.missing, state.missingI18n).join(', ') }));
  if (state.ocr && state.ocr.units > 0 && (state.state === 'done' || state.state === 'partial')) {
    const where = state.kind === 'image' ? t('library.sources.ocrImage') : t('library.sources.ocrScan', { n: state.ocr.units });
    lines.push(`${where} · ${t('library.sources.ocrConfidence', { n: Math.round(state.ocr.confidence) })}${state.ocr.blurry ? ` · ${t('library.sources.ocrBlurry', { n: state.ocr.blurry })}` : ''}`);
  }
  // Identify blurry photos by imageBlurry. Omit duplicate notes beside OCR lines, otherwise shorten them. Preserve PDF notes with page ranges.
  const notes = wireTextList(state.notes, state.notesI18n);
  notes.forEach((note, index) => {
    if (state.kind === 'image' && noteKey(state.notes, state.notesI18n, index) === IMAGE_BLURRY_KEY) {
      if (!state.ocr) lines.push(t('library.sources.note', { note: t('library.sources.noteBlurry') }));
    } else {
      lines.push(t('library.sources.note', { note }));
    }
  });
  return lines.join('\n');
}

/** Small status beside attachment chips or null without status (unsupported type or reading yet to start). */
export function docStateBadge(state: DocStateView | undefined): HTMLElement | null {
  if (!state || state.state === 'unsupported') return null;
  const { text, tone } = docChipText(state);
  const badge = node('span', `doc-state is-${tone}`, text);
  badge.dataset.docState = state.state;
  const title = docStateTitle(state);
  if (title) badge.title = title;
  return badge;
}

const KIND_PLAIN: Partial<Record<DocKindView, string>> = { pdf: 'PDF', docx: 'DOCX', xlsx: 'XLSX', csv: 'CSV' };
export const docKindLabel = (kind: DocKindView): string => KIND_PLAIN[kind]
  ?? (kind === 'text' ? t('library.sources.kindText') : kind === 'image' ? t('library.sources.kindImage') : t('library.sources.kindFile'));

// Document view requests

export function fetchDocument(target: DocTarget, view: DocViewSpec, expectSource?: string): Promise<DocumentView> {
  return window.lair.request({ kind: 'source-view', action: 'document', target, view, ...(expectSource ? { expectSource } : {}) });
}

/**
 * Consume the expected source SHA-256 from evidence extraction at render start for one opening. Attach to every request including more sheet rows.
 * On backend reason changed invoke changed to show excerpts. Avoid retaining this state for ordinary openings.
 */
interface ExpectedSource { version: string; changed: () => void; at: number }
const expectedSources = new Map<string, ExpectedSource>();
const targetKey = (target: DocTarget): string => {
  if ('projectId' in target) return `p:${target.projectId}:${target.sourceId}`;
  if ('workspacePath' in target) return `w:${target.workspacePath}`;
  return `a:${target.sessionId}:${target.turnId ?? ''}:${'attachmentId' in target ? target.attachmentId : 'resultPath' in target ? target.resultPath : 'generatedPath' in target ? target.generatedPath : 'replyPath' in target ? `${target.delegationId ? `${target.delegationId}:` : ''}${target.replyPath}` : target.replyImage}`;
};
export function expectSource(target: DocTarget, version: string | undefined, changed: () => void): void {
  if (version) expectedSources.set(targetKey(target), { version, changed, at: Date.now() });
}
function takeExpected(target: DocTarget): ExpectedSource | undefined {
  const key = targetKey(target);
  const found = expectedSources.get(key);
  expectedSources.delete(key);
  return found && Date.now() - found.at < 15_000 ? found : undefined;
}

const failReason = (reason?: string, reasonI18n?: WireText): string => !reason ? t('library.sources.openFailed') : reason === 'changed' ? t('library.sources.fileChanged') : wireLocal(reasonI18n, reason);
const notice = (text: string) => node('p', 'lair-preview-notice', text);

// ---- DOCX ----

const DOCX_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'strong', 'b', 'em', 'i', 'u', 'sup', 'sub', 'br']);
const DOCX_DROP = new Set(['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'template', 'noscript', 'img', 'video', 'audio', 'link', 'meta', 'form', 'input', 'button', 'textarea', 'select']);

function copyAllowed(from: Node, into: Node): void {
  for (const child of Array.from(from.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) { into.appendChild(document.createTextNode(child.textContent ?? '')); continue; }
    if (!(child instanceof Element)) continue;
    const tag = child.tagName.toLowerCase();
    if (DOCX_DROP.has(tag)) continue;
    if (tag === 'a') {
      // Prevent links navigating the app window. Keep text with addresses only in tooltips.
      const span = document.createElement('span');
      span.className = 'lair-doc-link';
      const href = child.getAttribute('href') ?? '';
      if (/^https:\/\//i.test(href)) span.title = href;
      copyAllowed(child, span);
      into.appendChild(span);
      continue;
    }
    if (!DOCX_TAGS.has(tag)) { copyAllowed(child, into); continue; }
    const made = document.createElement(tag);
    const block = child.getAttribute('data-block');
    if (block && /^\d{1,7}$/.test(block)) made.setAttribute('data-block', block);
    for (const name of ['colspan', 'rowspan']) {
      const value = child.getAttribute(name);
      if ((tag === 'td' || tag === 'th') && value && /^\d{1,3}$/.test(value)) made.setAttribute(name, value);
    }
    copyAllowed(child, made);
    into.appendChild(made);
  }
}

/** Reapply tag and attribute allowlists to backend-filtered HTML as the final safeguard. Remove address-bearing elements, scripts and images. */
export function sanitizeDocx(html: string): DocumentFragment {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const fragment = document.createDocumentFragment();
  copyAllowed(parsed.body, fragment);
  return fragment;
}

function markBlocks(body: HTMLElement, loc: Extract<DocLocView, { kind: 'block' }>): void {
  let first: HTMLElement | null = null;
  for (const item of Array.from(body.querySelectorAll<HTMLElement>('[data-block]'))) {
    const number = Number(item.dataset.block);
    if (number < loc.from || number > loc.to) continue;
    item.classList.add('lair-doc-hit');
    first ??= item;
  }
  if (!first) return;
  first.scrollIntoView({ block: 'center' });
  window.setTimeout(() => { body.querySelectorAll('.lair-doc-hit').forEach(item => item.classList.add('is-fading')); }, 2500);
  window.setTimeout(() => { body.querySelectorAll('.lair-doc-hit').forEach(item => item.classList.remove('lair-doc-hit', 'is-fading')); }, 3600);
}

/** After rendering read failure guidance return the Error so opening reports failure. */
async function renderDocx(target: DocTarget, content: HTMLElement, loc: DocLocView | undefined, current: () => boolean, expect?: ExpectedSource): Promise<Error | undefined> {
  const view = await fetchDocument(target, { kind: 'docx' }, expect?.version);
  if (!current()) return undefined;
  if (view.reason === 'changed' && expect) { expect.changed(); return undefined; }
  if (view.kind !== 'docx' || !view.ok) {
    const text = failReason(view.reason, view.reasonI18n);
    content.append(notice(text));
    return new Error(text);
  }
  const body = node('div', 'lair-preview-docx lair-preview-markdown');
  body.dataset.role = 'docx-body';
  body.append(sanitizeDocx(view.html));
  content.append(body);
  if (loc?.kind === 'block') markBlocks(body, loc);
  return undefined;
}

// Spreadsheets (XLSX and CSV)

export function colName(index: number): string {
  let value = index; let name = '';
  while (value > 0) { const rest = (value - 1) % 26; name = String.fromCharCode(65 + rest) + name; value = Math.floor((value - 1) / 26); }
  return name || 'A';
}

const SHEET_ROWS = 200;
const SHEET_COLS = 50;

async function renderSheet(target: DocTarget, content: HTMLElement, loc: DocLocView | undefined, current: () => boolean, expect?: ExpectedSource): Promise<void> {
  const mark = loc?.kind === 'cells' ? loc : undefined;
  let sheet: string | undefined = mark?.sheet;
  let row = mark ? Math.max(1, mark.row1 - 2) : 1;
  let col = mark ? Math.max(1, mark.col1 - 1) : 1;
  let firstDraw = Boolean(mark);
  const host = node('div', 'lair-doc-sheet');
  content.append(host);
  const load = async () => {
    host.setAttribute('aria-busy', 'true');
    let view: DocumentView;
    try { view = await fetchDocument(target, { kind: 'sheet', ...(sheet ? { sheet } : {}), row, col, rows: SHEET_ROWS, cols: SHEET_COLS }, expect?.version); }
    catch (reason) { if (current()) host.replaceChildren(node('p', 'lair-inline-error', t('library.sources.sheetFailed', { reason: fileNoteText(messageOf(reason)) }))); return; }
    if (!current()) return;
    host.removeAttribute('aria-busy');
    if (view.reason === 'changed' && expect) { expect.changed(); return; }
    if (view.kind !== 'sheet' || !view.ok) { host.replaceChildren(notice(failReason(view.reason, view.reasonI18n))); return; }
    sheet = view.sheet; row = view.row; col = view.col;
    draw(view);
  };
  const go = (nextRow: number, nextCol: number, nextSheet?: string) => {
    row = Math.max(1, nextRow); col = Math.max(1, nextCol);
    if (nextSheet !== undefined) { sheet = nextSheet; row = 1; col = 1; }
    void load();
  };
  const draw = (view: Extract<DocumentView, { kind: 'sheet' }>) => {
    const parts: HTMLElement[] = view.reason ? [notice(failReason(view.reason, view.reasonI18n))] : [];
    if (view.sheets.length > 1) {
      const tabs = node('div', 'lair-sheet-tabs');
      tabs.setAttribute('role', 'tablist');
      for (const item of view.sheets) {
        const tab = node('button', `lair-sheet-tab${item.name === view.sheet ? ' active' : ''}`, item.name);
        tab.type = 'button';
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-selected', String(item.name === view.sheet));
        tab.title = t('library.sources.sheetSize', { rows: item.rows, cols: item.cols });
        if (item.name !== view.sheet) tab.addEventListener('click', () => go(1, 1, item.name));
        tabs.append(tab);
      }
      parts.push(tabs);
    }
    const last = view.row + view.rowCount - 1;
    const lastCol = view.col + view.colCount - 1;
    const bar = node('div', 'lair-doc-bar');
    const range = view.rowCount && view.colCount
      ? t('library.sources.range', { from: view.row, to: last, rows: view.totalRows, colFrom: colName(view.col), colTo: colName(lastCol), cols: colName(view.totalCols) })
      : t('library.sources.rangeEmpty', { rows: view.totalRows, cols: view.totalCols });
    const info = node('span', 'lair-doc-info', range);
    info.title = range;
    bar.append(info);
    // Keep buttons short with full tooltips for one line in narrow panes. Shorten range text on overflow.
    const more = (label: string, enabled: boolean, run: () => void, full?: string) => {
      const button = node('button', 'lair-handoff-open', label);
      button.type = 'button';
      if (full) { button.title = full; button.setAttribute('aria-label', full); }
      button.disabled = !enabled;
      button.addEventListener('click', run);
      bar.append(button);
    };
    more(t('library.sources.up'), view.row > 1, () => go(view.row - SHEET_ROWS / 2, view.col), t('library.sources.moreUp'));
    more(t('library.sources.down'), last < view.totalRows, () => go(view.row + SHEET_ROWS / 2, view.col), t('library.sources.moreDown'));
    more(t('library.sources.left'), view.col > 1, () => go(view.row, view.col - SHEET_COLS / 2));
    more(t('library.sources.right'), lastCol < view.totalCols, () => go(view.row, view.col + SHEET_COLS / 2));
    parts.push(bar);
    const cut = new Set(view.cut.map(([r, c]) => `${r}:${c}`));
    const hit = mark && mark.sheet === view.sheet ? mark : undefined;
    const scroll = node('div', 'lair-sheet-scroll');
    const table = node('table', 'lair-sheet-table');
    const head = node('tr');
    head.append(node('th', 'lair-sheet-corner'));
    for (let c = 0; c < view.colCount; c++) head.append(node('th', 'lair-sheet-col', colName(view.col + c)));
    const thead = node('thead'); thead.append(head);
    const tbody = node('tbody');
    let firstHit: HTMLElement | null = null;
    view.cells.forEach((cells, r) => {
      const absRow = view.row + r;
      const line = node('tr');
      line.append(node('th', 'lair-sheet-row', String(absRow)));
      cells.forEach((text, c) => {
        const absCol = view.col + c;
        const cell = node('td', 'lair-sheet-cell', text);
        if (cut.has(`${r}:${c}`)) { cell.classList.add('is-cut'); cell.title = t('library.sources.cellCut'); }
        if (hit && absRow >= hit.row1 && absRow <= hit.row2 && absCol >= hit.col1 && absCol <= hit.col2) {
          cell.classList.add('lair-doc-hit');
          firstHit ??= cell;
        }
        line.append(cell);
      });
      tbody.append(line);
    });
    table.append(thead, tbody);
    scroll.append(table);
    parts.push(scroll);
    host.replaceChildren(...parts);
    if (firstDraw && firstHit) { (firstHit as HTMLElement).scrollIntoView({ block: 'center', inline: 'center' }); }
    firstDraw = false;
  };
  await load();
}

// Large text context view

async function renderTextAround(target: DocTarget, content: HTMLElement, loc: DocLocView | undefined, current: () => boolean, expect?: ExpectedSource): Promise<void> {
  const mark = loc?.kind === 'lines' ? loc : undefined;
  let line = mark?.from ?? 1;
  let before = 200;
  let after = 200;
  let firstDraw = Boolean(mark);
  const host = node('div', 'lair-doc-text');
  content.append(host);
  const load = async () => {
    host.setAttribute('aria-busy', 'true');
    let view: DocumentView;
    try { view = await fetchDocument(target, { kind: 'text', line, before, after }, expect?.version); }
    catch (reason) { if (current()) host.replaceChildren(node('p', 'lair-inline-error', t('library.sources.textFailed', { reason: fileNoteText(messageOf(reason)) }))); return; }
    if (!current()) return;
    host.removeAttribute('aria-busy');
    if (view.reason === 'changed' && expect) { expect.changed(); return; }
    if (view.kind !== 'text' || !view.ok) { host.replaceChildren(notice(failReason(view.reason, view.reasonI18n))); return; }
    draw(view);
  };
  const draw = (view: Extract<DocumentView, { kind: 'text' }>) => {
    const bar = node('div', 'lair-doc-bar');
    bar.append(node('span', 'lair-doc-info', t('library.sources.lineRange', { from: view.from, to: view.to, total: view.totalLines })));
    const more = (label: string, enabled: boolean, next: number, back: number, ahead: number) => {
      const button = node('button', 'lair-handoff-open', label);
      button.type = 'button';
      button.disabled = !enabled;
      button.addEventListener('click', () => { line = Math.max(1, next); before = back; after = ahead; void load(); });
      bar.append(button);
    };
    // Continue immediately adjacent to the returned range, 400 lines before or after without gaps or overlap.
    const up = (view.from - 1) > 0;
    const down = view.to < view.totalLines;
    more(t('library.sources.moreUp'), up, view.from - 1, 400, 0);
    more(t('library.sources.moreDown'), down, view.to + 1, 0, 400);
    const parts: HTMLElement[] = [bar];
    if (view.targetTruncated) parts.push(notice(t('library.sources.lineTooLong') + (down ? ` ${t('library.sources.lineTooLongNext')}` : '')));
    else if (view.truncated) parts.push(notice(t('library.sources.chunkCut')));
    const lines = node('div', 'lair-doc-lines');
    let firstHit: HTMLElement | null = null;
    view.text.split('\n').forEach((text, index) => {
      const number = view.from + index;
      const item = node('div', 'lair-doc-line');
      item.dataset.line = String(number);
      item.append(node('span', 'lair-doc-no', String(number)), node('span', 'lair-doc-code', text));
      if (mark && number >= mark.from && number <= mark.to) { item.classList.add('lair-doc-hit'); firstHit ??= item; }
      lines.append(item);
    });
    parts.push(lines);
    host.replaceChildren(...parts);
    if (firstDraw && firstHit) (firstHit as HTMLElement).scrollIntoView({ block: 'center' });
    firstDraw = false;
  };
  await load();
}

/**
 * Render docx, sheet and text-large previews inside content only while current remains true.
 * Return the cause after guidance for DOCX read failures or rendering exceptions, otherwise undefined.
 */
export async function renderDocKind(kind: 'docx' | 'sheet' | 'text-large', target: DocTarget, content: HTMLElement, loc: DocLocView | undefined, current: () => boolean): Promise<unknown> {
  const expect = takeExpected(target);
  try {
    if (kind === 'docx') return await renderDocx(target, content, loc, current, expect);
    if (kind === 'sheet') await renderSheet(target, content, loc, current, expect);
    else await renderTextAround(target, content, loc, current, expect);
    return undefined;
  } catch (reason) {
    if (!current()) return undefined;
    content.append(node('p', 'lair-inline-error', t('library.sources.docFailed', { reason: fileNoteText(messageOf(reason)) })));
    return reason ?? new Error('document');
  }
}

// Project Sources tab

/** upload tracks web file index, total and name, preserving progress and disabling file addition across redraws. reloadAfter coalesces changes during upload into one later read. */
interface PanelState { folder: string; projectId: string; ticket: number; upload?: { index: number; total: number; name: string }; reloadAfter?: boolean }
let currentPanel: PanelState | null = null;
let listening = false;
let reload: number | undefined;

const content = () => document.getElementById('file-preview-content')!;
const alive = (state: PanelState) => currentPanel === state && toolPanelCurrent(state.ticket);

function button(label: string, className = 'lair-handoff-open'): HTMLButtonElement {
  const element = node('button', className, label);
  element.type = 'button';
  return element;
}

/** Offer the local picker only in local windows. Exclude web and apps connected to another computer. */
type SourcePicker = () => Promise<string[] | null>;
function localPicker(): SourcePicker | null {
  const bridge = window.lair as unknown as { chooseSourceFiles?: SourcePicker; remote?: { mode?: string } };
  if (bridge.remote?.mode === 'remote' || typeof bridge.chooseSourceFiles !== 'function') return null;
  return bridge.chooseSourceFiles.bind(bridge);
}

/** Web workspaces upload selected files as sources only without a local picker and with an upload bridge. */
type SourceUploader = NonNullable<SourceUploadBridge['uploadSourceFile']>;
function webUploader(): SourceUploader | null {
  const bridge = window.lair as unknown as SourceUploadBridge & { chooseSourceFiles?: unknown };
  if (typeof bridge.chooseSourceFiles === 'function' || typeof bridge.uploadSourceFile !== 'function') return null;
  return bridge.uploadSourceFile.bind(bridge);
}

/**
 * Connected app windows use this device's picker to upload if the host advertises source-upload.
 * Never send device paths to host source-change. The device main process handles selection and upload in one renderer call.
 */
function guestUploadOpen(): boolean {
  return window.lair.remote.mode === 'remote' && window.lair.appInfo.version !== 'web' && hostSupports(GUEST_FEATURE_SOURCE_UPLOAD);
}

/** Filter only notifications from conversations confirmed unrelated to this project. Accept missing IDs, unknown conversations or unknown membership. */
function unrelated(sessionId: string | undefined, projectId: string): boolean {
  if (!sessionId) return false;
  const summary = app.snapshot?.sessions.find(item => item.id === sessionId);
  if (!summary || !app.snapshot) return false;
  const home = homeProject(summary, app.snapshot.projects ?? [], app.snapshot.worktrees);
  return home ? home.id !== projectId : false;
}

/**
 * Engines receive sources from the conversation's owning project. If the focused pane works at the displayed location but belongs to another project,
 * return guidance and a button to view the owning project's sources. Return an empty list without a mismatch.
 * Skip guidance for conversations with sources disabled since service.ts omits project sources.
 */
function ownerNotice(folder: string, shown: { id: string; name: string } | undefined): HTMLElement[] {
  const snapshot = app.snapshot;
  if (!snapshot) return [];
  const pane = focusedPane();
  const session = paneSession(pane);
  const projects = snapshot.projects ?? [];
  const dest = paneDest(pane);
  const owner = session ? (session.sourcesOff === true ? undefined : homeProject(session, projects, snapshot.worktrees))
    : dest?.projectId ? projects.find(project => project.id === dest.projectId) : undefined;
  if (!owner || owner.id === shown?.id || !insideFolder(paneFolder(pane), folder)) return [];
  const open = button(t('library.sources.openOwner', { name: owner.name }));
  open.addEventListener('click', () => { void openSources(owner.path, open); });
  const text = shown ? t('library.sources.otherProject', { name: owner.name, shown: shown.name }) : t('library.sources.ownerOnly', { name: owner.name });
  return [notice(text), open];
}

/** Redraw membership guidance only when ownership, displayed project or disabled state changes. Show needProject without guidance on the no-project screen. */
function drawOwner(host: HTMLElement, folder: string, bare: boolean): void {
  if (!host.isConnected && host.dataset.key !== undefined) return;
  const shown = projectOf(folder);
  const pane = focusedPane();
  const session = paneSession(pane);
  const dest = paneDest(pane);
  const key = [session?.id ?? dest?.projectId ?? '', session?.projectId ?? '', session?.sourcesOff === true, shown?.id ?? '', paneFolder(pane)].join('|');
  if (host.dataset.key === key) return;
  host.dataset.key = key;
  const owner = ownerNotice(folder, shown);
  host.replaceChildren(...(owner.length || !bare ? owner : [notice(t('library.sources.needProject'))]));
}

export async function openSources(folder: string, opener: HTMLElement) {
  if (app.backendUnavailable || app.restarting || !folder) return;
  rememberTab('sources');
  const ticket = beginToolTab('sources', folder, opener, t('library.sources.loading'));
  const project = projectOf(folder);
  if (!project) {
    currentPanel = null;
    rendered = null;
    const ownerHost = node('div', 'sources-owner-host');
    bareOwner = { folder, host: ownerHost };
    drawOwner(ownerHost, folder, true);
    projectTabs('sources', folder);
    content().replaceChildren(ownerHost);
    scheduleRender();
    return;
  }
  bareOwner = null;
  currentPanel = { folder, projectId: project.id, ticket };
  if (!listening && typeof window.lair.onChanged === 'function') {
    listening = true;
    window.lair.onChanged((sessionId?: string, _change?: unknown, scope?: string) => {
      const state = currentPanel;
      if (scope === 'pane-sets' || scope === 'schedules' || !state || !alive(state)) return;
      if (unrelated(sessionId, state.projectId)) return;
      window.clearTimeout(reload);
      reload = window.setTimeout(() => {
        if (currentPanel !== state || !alive(state)) return;
        if (state.upload) { state.reloadAfter = true; return; }
        void load(state, undefined, true);
      }, 300);
    });
  }
  await load(currentPanel);
}

/** Block late Sources replies when the file browser or another view covers the viewer. */
export function abandonSourcesPanel() { currentPanel = null; bareOwner = null; }

async function load(state: PanelState, status?: string, quiet = false) {
  try {
    const list = await window.lair.request({ kind: 'source-view', action: 'list', projectId: state.projectId });
    if (alive(state)) render(state, list, status);
  } catch (reason) {
    if (alive(state) && !quiet) {
      // Close menus from old rows first and move existing focus to a surviving tab.
      const box = content();
      closeContextMenuIn(box);
      const hadFocus = box.contains(document.activeElement);
      const tabs = projectTabs('sources', state.folder);
      box.replaceChildren(node('p', 'lair-inline-error', t('library.sources.listFailed', { reason: messageOf(reason) })));
      if (hadFocus) tabs.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    }
  } finally { scheduleRender(); }
}

function timeLabel(iso?: string): string {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return '';
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Prioritize source health and show read status when healthy. */
export function sourceStatus(item: ProjectSourceView): { text: string; tone: StateTone } {
  if (item.health === 'original-missing') return { text: t('library.sources.originalMissing'), tone: 'failed' };
  if (item.health === 'changed') return { text: t('library.sources.changed'), tone: 'partial' };
  if (item.read?.state === 'failed') {
    const shown = docStateText(item.read);
    return { text: item.read.reason ? `${shown.text}: ${wireLocal(item.read.reasonI18n, item.read.reason).split('\n')[0].slice(0, 80).replace(/[\uD800-\uDBFF]$/, '')}` : shown.text, tone: shown.tone };
  }
  if (item.health === 'needs-reread') return { text: t('library.sources.needsReread'), tone: 'partial' };
  if (item.read?.reasonI18n?.key === 'wireWork.sources.chunkLimit') return { text: wireLocal(item.read?.reasonI18n, item.read?.reason ?? ''), tone: 'partial' };
  if (item.read) return docStateText(item.read);
  return item.health === 'unread' ? { text: t('library.sources.queued'), tone: 'reading' } : { text: t('library.sources.done'), tone: 'done' };
}

/** Keep the source query across panel reopening. Clear on project change. */
const sourceQuery = { projectId: '', text: '' };

function render(state: PanelState, list: ProjectSourceList, status?: string) {
  const project = projectOf(state.folder);
  const picker = localPicker();
  const uploader = picker ? null : webUploader();
  const guestAdd = !picker && !uploader && guestUploadOpen();
  const shown = state.upload ? uploadingText(state.upload) : status;
  const sig = JSON.stringify([list, shown ?? '', Boolean(picker), Boolean(uploader), guestAdd, project?.name]);
  const same = rendered?.state === state && rendered.rows?.isConnected ? rendered : null;
  if (same) syncSwitch(same);
  if (same?.sig === sig) return; // Leave DOM untouched if unchanged.
  // Keep search, guidance, switch, membership and row containers stable per panel revision to preserve typing and Korean IME composition.
  const statusLine = same?.statusLine ?? node('p', 'lair-rule-status');
  statusLine.textContent = shown ?? '';
  statusLine.hidden = !shown;
  const head = node('div', 'changes-head');
  const where = node('span', 'changes-folder', t('library.sources.count', { n: list.items.length, limit: list.limit }));
  where.title = project ? t('library.sources.projectSources', { name: project.name }) : state.folder;
  head.append(where);
  let addButton: HTMLButtonElement | undefined;
  if (picker || uploader || guestAdd) {
    const add = button(t('library.sources.addFile'), 'lair-handoff-open primary');
    addButton = add;
    add.dataset.role = 'source-add';
    add.title = t('library.sources.addHint');
    if (state.upload) add.setAttribute('disabled', '');
    add.addEventListener('click', () => { if (picker) void addFiles(state, picker, add, statusLine); else if (uploader) chooseUploads(state, uploader); else if (guestAdd) void guestUpload(state, add, statusLine); });
    head.append(add);
  }
  if (same) {
    same.head?.replaceWith(head);
    same.head = head; same.add = addButton; same.list = list; same.sig = sig;
    if (same.ownerHost) drawOwner(same.ownerHost, state.folder, false);
    paintSources(same);
    return;
  }
  if (sourceQuery.projectId !== state.projectId) { sourceQuery.projectId = state.projectId; sourceQuery.text = ''; }
  // Redraw the switch on pane focus changes via resyncSwitch. Recheck the focused conversation on click too.
  const switchHost = node('div', 'sources-switch-host');
  const ownerHost = node('div', 'sources-owner-host');
  const nav = panelNav({ search: { placeholder: t('library.sources.search'), label: t('library.sources.search'), value: sourceQuery.text,
    onInput: value => { sourceQuery.text = value; if (rendered?.state === state) paintSources(rendered); } }, trailing: switchHost });
  const rows = node('div', 'sources-list');
  rows.tabIndex = -1;
  const body = node('div', 'sources-body');
  body.append(nav.el, statusLine, ownerHost, rows);
  rendered = { state, statusLine, host: switchHost, sessionId: undefined, add: addButton, ownerHost, head, nav, rows, list, sig };
  bareOwner = null;
  drawSwitch();
  drawOwner(ownerHost, state.folder, false);
  paintSources(rendered);
  projectTabs('sources', state.folder);
  content().replaceChildren(head, body);
}

/** Use syncRows for filtered rows, retaining unchanged sources. */
function paintSources(view: SourcesView) {
  const { state, statusLine, nav, rows, list } = view;
  if (!nav || !rows || !list) return;
  nav.el.hidden = !list.items.length;
  const query = sourceQuery.text.trim().toLowerCase();
  const matched = query ? list.items.filter(item => item.name.toLowerCase().includes(query) || (item.path ?? '').toLowerCase().includes(query)) : list.items;
  const items: SyncItem[] = matched.map(item => ({ key: item.id, sig: JSON.stringify(item), build: () => sourceRow(state, item, statusLine) }));
  if (!list.items.length) items.push({ key: 'state:empty', sig: '', build: () => notice(t('library.sources.empty')) });
  else if (!matched.length) {
    items.push({ key: 'state:no-match', sig: '', build: () => panelState({ kind: 'no-match', title: t('library.sources.noMatch'),
      action: { label: commonText('common.clearFilter'), run: () => { sourceQuery.text = ''; nav.setQuery(''); paintSources(view); } } }) });
  }
  syncRows(rows, items);
}

/** Focused conversation only if it belongs to this project. */
function switchSession(state: PanelState): Session | undefined {
  const session = paneSession(focusedPane());
  return session && session.projectId === state.projectId ? session : undefined;
}

interface SourcesView {
  state: PanelState; statusLine: HTMLElement; host: HTMLElement; sessionId: string | undefined; add?: HTMLButtonElement; ownerHost?: HTMLElement;
  head?: HTMLElement; nav?: PanelNav; rows?: HTMLElement; list?: ProjectSourceList; sig?: string;
}
let rendered: SourcesView | null = null;
/** Membership placeholder on the no-project screen or null elsewhere. Skip detached placeholders. */
let bareOwner: { folder: string; host: HTMLElement } | null = null;

function drawSwitch(): void {
  const shown = rendered;
  if (!shown) return;
  const session = switchSession(shown.state);
  shown.sessionId = session?.id;
  shown.host.replaceChildren(...(session ? [sessionSwitch(shown.state, session.sourcesOff !== true, shown.statusLine)] : []));
}

/** Redraw if the switch differs from the focused conversation. Never overwrite during a pending change while locked. */
function syncSwitch(shown: SourcesView): void {
  const box = shown.host.querySelector<HTMLInputElement>('input');
  if (box?.disabled) return;
  const session = switchSession(shown.state);
  if (session?.id !== shown.sessionId || (session && box?.checked !== (session.sourcesOff !== true))) drawSwitch();
}

/** After pane focus changes redraw the Sources switch if still showing another conversation. */
function resyncSwitch(): void {
  if (bareOwner && !currentPanel) { if (bareOwner.host.isConnected) drawOwner(bareOwner.host, bareOwner.folder, true); return; }
  const shown = rendered;
  if (!shown || currentPanel !== shown.state || !alive(shown.state)) return;
  if (shown.ownerHost?.isConnected) drawOwner(shown.ownerHost, shown.state.folder, false);
  syncSwitch(shown);
}
document.addEventListener('pointerdown', () => { window.setTimeout(resyncSwitch, 0); }, true);
document.addEventListener('focusin', () => { window.setTimeout(resyncSwitch, 0); }, true);
document.addEventListener('keyup', () => { window.setTimeout(resyncSwitch, 0); }, true);

function sessionSwitch(state: PanelState, on: boolean, statusLine: HTMLElement): HTMLElement {
  const line = node('label', 'pk-switch');
  line.title = t('library.sources.switchHint');
  const wrap = node('span', 'cron-card-toggle-wrap');
  const input = node('input', 'cron-card-toggle') as HTMLInputElement;
  input.type = 'checkbox';
  input.setAttribute('aria-label', t('library.sources.switchLabel'));
  input.checked = on;
  input.addEventListener('change', async () => {
    input.disabled = true;
    // Use the conversation focused at click time. Skip changes outside this project.
    const session = switchSession(state);
    if (!session) {
      input.checked = !input.checked;
      statusLine.textContent = t('library.sources.switchNotMine');
      statusLine.hidden = false;
      input.disabled = false;
      drawSwitch();
      return;
    }
    try {
      await window.lair.request({ kind: 'set-session-sources', sessionId: session.id, off: !input.checked });
      statusLine.textContent = input.checked ? t('library.sources.switchOn') : t('library.sources.switchOff');
      statusLine.hidden = false;
    } catch (reason) {
      input.checked = !input.checked;
      toast(messageOf(reason));
    } finally { input.disabled = false; }
  });
  wrap.append(input, node('span', 'cron-card-toggle-slider'));
  line.append(document.createTextNode(t('library.sources.switchLabel')), wrap);
  return line;
}

async function addFiles(state: PanelState, picker: SourcePicker, opener: HTMLElement, statusLine: HTMLElement) {
  opener.setAttribute('disabled', '');
  try {
    const paths = await picker();
    if (!paths?.length) return;
    const failed: string[] = [];
    for (const path of paths) {
      try { await window.lair.request({ kind: 'source-change', action: 'add', projectId: state.projectId, path }); }
      catch (reason) { failed.push(`${path.split(/[\\/]/).pop() ?? path}: ${messageOf(reason)}`); }
    }
    if (alive(state)) await load(state, failed.length ? failed.join('\n') : t('library.sources.added', { n: paths.length - failed.length }));
  } catch (reason) {
    statusLine.textContent = messageOf(reason);
    statusLine.hidden = false;
  } finally { opener.removeAttribute('disabled'); }
}

/** Connected windows delegate picking and upload to the local main process. Ignore null cancellation, otherwise reload as after web uploads. */
async function guestUpload(state: PanelState, opener: HTMLElement, statusLine: HTMLElement) {
  opener.setAttribute('disabled', '');
  try {
    const answer = await window.lair.remote.guest({ kind: 'source-upload', projectId: state.projectId });
    if (answer !== null && alive(state)) await load(state);
  } catch (reason) {
    statusLine.textContent = messageOf(reason);
    statusLine.hidden = false;
  } finally { opener.removeAttribute('disabled'); }
}

/** Open a hidden multiple-file input and upload selections individually. Clear input after selection. */
function chooseUploads(state: PanelState, upload: SourceUploader) {
  if (state.upload) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length) void uploadFiles(state, upload, files);
  }, { once: true });
  input.click();
}

const uploadingText = (upload: { index: number; total: number; name: string }) => t('library.sources.uploading', { n: upload.index, total: upload.total, name: upload.name });

/** Update current status and add controls with upload state without retaining detached DOM. */
function showUpload(state: PanelState, text: string | undefined): void {
  const shown = rendered;
  if (!shown || shown.state !== state) return;
  shown.statusLine.textContent = text ?? '';
  shown.statusLine.hidden = !text;
  if (state.upload) shown.add?.setAttribute('disabled', '');
  else shown.add?.removeAttribute('disabled');
}

/** Upload sequentially to avoid simultaneous large buffers. Preserve panel progress across renders, collect per-file failures and redraw once with the final result. */
async function uploadFiles(state: PanelState, upload: SourceUploader, files: File[]) {
  if (state.upload) return;
  const picked = files.slice(0, SOURCE_PICK_MAX);
  state.upload = { index: 1, total: picked.length, name: picked[0].name };
  showUpload(state, uploadingText(state.upload));
  try {
    if (files.length > SOURCE_PICK_MAX) toast(t('library.sources.uploadTooMany', { max: SOURCE_PICK_MAX }));
    const failed: string[] = [];
    let last: ProjectSourceList | null = null;
    for (const [index, file] of picked.entries()) {
      if (!alive(state)) return;
      state.upload = { index: index + 1, total: picked.length, name: file.name };
      showUpload(state, uploadingText(state.upload));
      if (file.size > DOC_FILE_BYTES) { failed.push(`${file.name}: ${t('library.sources.uploadTooBig', { mib: DOC_FILE_BYTES / 1024 / 1024 })}`); continue; }
      try { last = await upload(state.projectId, file); }
      catch (reason) { failed.push(`${file.name}: ${messageOf(reason)}`); }
    }
    if (!alive(state)) return;
    const result = failed.length ? failed.join('\n') : t('library.sources.added', { n: picked.length });
    state.upload = undefined;
    const again = state.reloadAfter === true;
    state.reloadAfter = false;
    // Write results to current status first so progress clears even if the subsequent list reload silently fails.
    showUpload(state, result);
    if (again) await load(state, result, true);
    else if (last) { render(state, last, result); scheduleRender(); }
    else showUpload(state, result);
  } catch (reason) {
    state.upload = undefined;
    showUpload(state, messageOf(reason));
  } finally {
    state.upload = undefined;
    state.reloadAfter = false;
    showUpload(state, rendered?.state === state ? rendered.statusLine.textContent || undefined : undefined);
  }
}

const sourceMenus = new WeakMap<Element, () => MenuGroup[]>();
/** Supply shared menus using only values attached to rows. */
export function sourceMenuGroups(el: Element): MenuGroup[] | null { return sourceMenus.get(el)?.() ?? null; }

function sourceRow(state: PanelState, item: ProjectSourceView, statusLine: HTMLElement): HTMLElement {
  const status = sourceStatus(item);
  const detail = node('span', 'scripts-detail');
  detail.append(node('span', '', docKindLabel(item.kind)), document.createTextNode(' · '), node('span', `doc-state is-${status.tone}`, status.text));
  const when = timeLabel(item.readAt);
  if (when) detail.append(document.createTextNode(` · ${t('library.sources.readAt', { when })}`));
  const row = panelRow({ cls: 'sources-row', key: item.id, title: item.name, sub: detail,
    onOpen: from => { void openSource(item, from.querySelector<HTMLElement>('.pk-main') ?? from); },
    more: { label: t('library.sources.menu', { name: item.name }) } });
  row.dataset.sourceId = item.id;
  row.querySelector<HTMLElement>('.pk-main')!.title = [item.mode === 'copy' ? t('library.sources.copy') : item.path, item.read ? docStateTitle(item.read) : ''].filter(Boolean).join('\n');
  sourceMenus.set(row, () => [
    [{ label: commonText('common.open'), icon: 'arrow-square-out', run: () => { void openSource(item, row.querySelector<HTMLElement>('.pk-main') ?? row); } },
     { label: t('library.sources.reread'), icon: 'arrows-clockwise', run: () => { void change(state, { kind: 'source-change', action: 'reread', projectId: state.projectId, sourceId: item.id }, statusLine, t('library.sources.rereadStarted')); } }],
    [{ label: t('library.sources.remove'), icon: 'trash', danger: true, run: () => { void removeSource(state, item, statusLine); } }],
  ]);
  return row;
}

async function change(state: PanelState, request: { kind: 'source-change'; action: 'remove' | 'reread'; projectId: string; sourceId: string }, statusLine: HTMLElement, done: string) {
  try {
    const list = await window.lair.request(request);
    if (alive(state)) render(state, list, done);
  } catch (reason) {
    statusLine.textContent = messageOf(reason);
    statusLine.hidden = false;
  } finally { scheduleRender(); }
}

async function removeSource(state: PanelState, item: ProjectSourceView, statusLine: HTMLElement) {
  const sure = await confirmDialog({ title: t('library.sources.removeTitle'), confirmLabel: t('library.sources.remove'), danger: true,
    body: t('library.sources.removeBody', { name: item.name }) });
  if (!sure) return;
  await change(state, { kind: 'source-change', action: 'remove', projectId: state.projectId, sourceId: item.id }, statusLine, t('library.sources.removed', { name: item.name }));
}

/** Open sources in the document viewer. Use existing file preview with project source targets for PDFs and images. */
export async function openSource(item: ProjectSourceView, opener: HTMLElement) {
  await openDocument({ projectId: item.projectId, sourceId: item.id }, { name: item.name, kind: item.kind }, opener, undefined);
}
