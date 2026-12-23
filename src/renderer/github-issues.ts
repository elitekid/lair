// Import GitHub issues, failure logs and review comments into the composer.
// Quote imports as external reference material without sending. Markup cannot guarantee injection protection, so users review and send manually.
import type { GithubCheck, GithubCheckLogResult, GithubIssueDetail, GithubReviewsResult, SessionSummary } from '../shared/contracts.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { GUEST_FEATURE_SESSION_PROJECT } from '../remote/shared.js';
import { statusText } from './changes.js';
import { drafts } from './edit-drafts.js';
import { hostSupports } from './host-features.js';
import { dismissModal, isTopModal, onModalDismiss, openModal, toast } from './modals.js';
import { fillComposer, focusComposer, syncComposer } from './composer.js';
import { deepestProject } from './project-paths.js';
import { app, focusedPane, openSession, paneSession, paneTargetSession, peekPane, setPaneDest, newChatText, setNewChatIssue, setNewChatText, openNewChat } from './state.js';
import { formatRelativeTime, messageOf, node } from './util.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { t } from '../shared/i18n/work-git.js';
import { t as commonText } from '../shared/i18n/common.js';
import { worktreeForFolder } from './worktree-ui.js';

/** Composer and draft limit matching service send and draft validation (50,000 characters). */
const COMPOSER_MAX = 50_000;
/** Maximum review comments per insertion. */
const REVIEW_MAX = 20;
/** Delay before issue picker search. */
const SEARCH_DELAY_MS = 300;

// Replace newlines, controls and Unicode line separators with spaces in every single-line field to prevent escaping the quote.
const oneLine = (text: string) => text.replace(/\s*[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]+\s*/g, ' ').trim();
const LINE_BREAKS = /\r\n?|[\n\u0085\u2028\u2029]/;
const clip = (text: string, max: number) => { const flat = oneLine(text); return flat.length > max ? `${flat.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')}…` : flat; };

/**
 * The UI cannot resolve symlinks. Compare folders normalizing only trailing separators, Windows case and macOS /tmp and /var aliases under /private.
 * Treat other unknown link differences as distinct to avoid unsafe insertion.
 */
export function sameFolderPath(a: string, b: string): boolean {
  const windows = (path: string) => /^([a-zA-Z]:|\\\\|\/\/)/.test(path);
  const norm = (path: string) => {
    if (windows(path)) return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return path.replace(/\/+$/, '').replace(/^\/private(?=\/(tmp|var|etc)(\/|$))/, '');
  };
  return Boolean(a) && Boolean(b) && norm(a) === norm(b);
}

export interface Quote { kind: 'issue' | 'check' | 'review'; author: string; url: string; title?: string; body: string; }

/** Quote external material with source and non-instruction notice, then title and body prefixed with "> ". Substitute kind for missing titles. */
export function quoteBlock(quote: Quote): string {
  const head = t('workGit.gh.quote.head', { source: 'GitHub', author: oneLine(quote.author) || t('workGit.gh.quote.unknown'), url: oneLine(quote.url) || t('workGit.gh.quote.noUrl') });
  const lines = [quote.title ? oneLine(quote.title) : t(`workGit.gh.quote.kind.${quote.kind}`), ...quote.body.split(LINE_BREAKS)];
  return [head, t('workGit.gh.quote.notInstruction'), ...lines.map(line => `> ${line}`.trimEnd())].join('\n');
}

/**
 * Fit existing and imported composer text within 50,000 characters. Preserve the first source and reference lines and trim the beginning of subsequent content.
 * Insert the omitted leading character count after the source. Return null if fewer than 200 characters can remain.
 */
function fitToComposer(existing: string, text: string): string | null {
  const base = existing.trim() ? existing.replace(/\s+$/, '').length + 2 : 0;
  if (base + text.length <= COMPOSER_MAX) return text;
  const lines = text.split('\n');
  const keepLines = lines.length > 2 ? lines.slice(0, 2) : [];
  const rest = lines.slice(keepLines.length).join('\n');
  const noteRoom = 40;
  const room = COMPOSER_MAX - base - keepLines.join('\n').length - noteRoom;
  if (room < 200) return null;
  let tail = rest.slice(rest.length - room).replace(/^[\uDC00-\uDFFF]/, '');
  // Resume at the next line start to avoid splitting a quoted line.
  const nl = tail.indexOf('\n');
  if (rest.length > room && nl >= 0 && nl < tail.length - 1) tail = tail.slice(nl + 1);
  const dropped = rest.length - tail.length;
  const [head = '', ...others] = keepLines;
  return [head, t('workGit.gh.quote.dropped', { n: dropped }), ...others, tail].join('\n');
}

function belongsTo(summary: SessionSummary, folder: string): boolean {
  if (sameFolderPath(summary.projectPath, folder)) return true;
  const worktree = worktreeForFolder(folder);
  return Boolean(worktree && summary.worktreeId === worktree.id);
}

/** Use the newest linked conversation for a worktree, otherwise the focused conversation if folders match. Undefined starts a new chat. */
function recipientFor(folder: string): SessionSummary | undefined {
  const sessions = (app.snapshot?.sessions ?? []).filter(item => !item.temporary);
  const worktree = worktreeForFolder(folder);
  if (worktree) {
    const ids = new Set(worktree.sessions.map(item => item.id));
    const latest = sessions.filter(item => ids.has(item.id) && !item.terminal).sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))[0];
    if (latest) return latest;
  }
  const pane = focusedPane();
  const session = pane.terminal ? null : paneSession(pane);
  const summary = session ? sessions.find(item => item.id === session.id) : undefined;
  return summary && !summary.terminal && sameFolderPath(summary.projectPath, folder) ? summary : undefined;
}

/** Open a new chat for the folder with project membership if applicable, otherwise only its path. */
function openNewChatFor(folder: string): boolean {
  const pane = openNewChat();
  if (!pane) return false;
  const project = deepestProject(folder, app.snapshot?.projects ?? []);
  setPaneDest(pane, project && hostSupports(GUEST_FEATURE_SESSION_PROJECT) ? { projectId: project.id, path: folder } : { path: folder });
  return true;
}

/** Append to new chat text and sync the composer. Return false on overflow. */
function appendToNewChat(text: string): boolean {
  const pane = focusedPane();
  const fitted = fitToComposer(newChatText(pane), text);
  if (fitted === null) { toast(t('workGit.gh.noRoom'), 5000); return false; }
  const before = newChatText(pane);
  setNewChatText(before.trim() ? `${before.replace(/\s+$/, '')}\n\n${fitted}` : fitted, pane);
  syncComposer();
  focusComposer();
  return true;
}

/**
 * Append without sending to a linked worktree conversation, then a matching focused conversation, then a new folder chat in priority order.
 * Just before insertion recheck conversation existence and folder. Trim leading imported text if combined length exceeds 50,000.
 */
export async function insertForFolder(folder: string, text: string): Promise<boolean> {
  if (!inputOpen()) { toast(inputBlockReason(), 4000); return false; }
  const target = recipientFor(folder);
  if (!target) {
    if (!openNewChatFor(folder)) { toast(t('workGit.gh.openChatFail'), 4000); return false; }
    if (!appendToNewChat(text)) return false;
    toast(t('workGit.gh.insertedNewChat'));
    return true;
  }
  // Opening a chat that is already previewed would move it into the set.
  if (!peekPane || paneTargetSession(peekPane) !== target.id) openSession(target.id, undefined, 'human');
  // Briefly await missing drafts in newly opened panes and recheck conversation and folder immediately before insertion.
  for (let tries = 0; tries < 20 && !drafts.get(target.id); tries++) await new Promise(resolve => setTimeout(resolve, 100));
  const again = app.snapshot?.sessions.find(item => item.id === target.id);
  if (!again || !belongsTo(again, folder)) { toast(t('workGit.gh.targetGone'), 5000); return false; }
  const fitted = fitToComposer(drafts.get(target.id)?.text ?? '', text);
  if (fitted === null) { toast(t('workGit.gh.noRoom'), 5000); return false; }
  if (!await fillComposer(target.id, fitted)) { toast(t('workGit.gh.insertFail'), 5000); return false; }
  toast(t('workGit.gh.insertedChat', { title: again.title || t('workGit.gh.untitled') }));
  return true;
}

// ---------------------------------------------------------------------------
// Use the openPrCreate .modal shell since confirmation dialogs close immediately on click.
// ---------------------------------------------------------------------------

export interface Frame { content: HTMLElement; buttons: HTMLElement; close: () => void; closed: () => boolean }

/** Attach to the supplied document body (such as a separate preview window) and handle Escape and focus restoration there. Default to the main document. */
export function openFrame(title: string, marker: string, opener: HTMLElement, wide = false, doc: Document = document): Frame {
  dismissModal(`.modal-overlay[data-${marker}]`, doc);
  const overlay = node('div', 'modal-overlay');
  overlay.dataset[marker] = '';
  const modal = node('div', `modal pr-create-modal gh-modal${wide ? ' is-wide' : ''}`);
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', title);
  const content = node('div', 'lair-merge gh-content');
  const buttons = node('div', 'modal-buttons');
  const cancel = node('button', 'btn btn-ghost modal-cancel', commonText('common.close'));
  cancel.type = 'button';
  buttons.append(cancel);
  modal.append(node('div', 'modal-title', title), content, buttons);
  overlay.append(modal);
  doc.body.append(overlay);
  const release = openModal(overlay, modal, cancel);
  let done = false;
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && isTopModal(overlay)) { event.preventDefault(); event.stopPropagation(); close(); }
  };
  const close = () => {
    if (done) return;
    done = true;
    doc.removeEventListener('keydown', onKey, true);
    overlay.remove();
    release();
    if (opener.isConnected) opener.focus();
  };
  onModalDismiss(overlay, close);
  doc.addEventListener('keydown', onKey, true);
  cancel.addEventListener('click', close);
  return { content, buttons, close, closed: () => done };
}

const note = (text: string, error = false) => node('p', `lair-wt-note${error ? ' lair-wt-error' : ''}`, text);

// ---------------------------------------------------------------------------
// Start from an issue
// ---------------------------------------------------------------------------

/** Open a folder chat with the selected issue quoted and a request to resolve it. Leave unsent and remember the issue for conversation creation on first send. */
function startFromIssue(folder: string, issue: GithubIssueDetail) {
  if (!openNewChatFor(folder)) { toast(t('workGit.gh.openChatFail'), 4000); return; }
  const block = quoteBlock({ kind: 'issue', author: issue.author, url: issue.url, title: `#${issue.number} ${issue.title}`, body: issue.body });
  const parts = [block];
  if (issue.truncated) parts[0] = `${block}\n${t('workGit.gh.issue.truncated')}`;
  const text = `${parts[0]}\n\n${t('workGit.gh.issue.solve')}`;
  if (!appendToNewChat(text)) return;
  setNewChatIssue({ folder, number: issue.number });
  toast(t('workGit.gh.issue.insertedNumber', { n: issue.number }));
}


/** GitHub host support for this item in project and plus menus. */
export const issuesAvailable = () => hostSupports('github-issues');

export function openIssuePicker(folder: string, opener: HTMLElement, github = issuesAvailable()) {
  if (!github) return;
  const frame = openFrame(t('workGit.gh.issue.pickerTitle'), 'ghIssues', opener);
  const search = node('input', 'lair-wt-input gh-search');
  search.type = 'text'; search.maxLength = 200;
  const list = node('div', 'gh-issue-list');
  const label = t('workGit.gh.issue.search');
  search.placeholder = label; search.setAttribute('aria-label', label);
  frame.content.append(search, list);
  let token = 0;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const show = (...nodes: HTMLElement[]) => { if (!frame.closed()) list.replaceChildren(...nodes); };
  const listNotes = (readError: string | undefined, rows: HTMLElement[], text: string): HTMLElement[] => {
    const notes: HTMLElement[] = [];
    if (readError) notes.push(note(t('workGit.gh.issue.readErrorColon', { reason: readError }), true));
    return [...notes, ...(rows.length ? rows : readError ? [] : [note(text ? t('workGit.gh.issue.noMatch') : t('workGit.gh.issue.none'))])];
  };
  async function load() {
    const mine = ++token;
    show(note(t('workGit.gh.issue.loading')));
    try {
      const text = search.value.trim();
      const { issues } = await window.lair.changes({ kind: 'read-issues', folder, ...(text ? { search: text } : {}) });
      if (frame.closed() || mine !== token) return;
      if (!issues) throw new Error(t('workGit.gh.issue.listFail'));
      if (issues.status.kind !== 'connected') { show(note(statusText(issues.status) || t('workGit.gh.issue.unavailable'), true)); return; }
      const rows = issues.issues.slice(0, 50).map(item => {
        const row = node('button', 'pr-check gh-issue-row');
        row.type = 'button';
        row.title = `${item.title}\n${item.url}`;
        row.append(node('span', 'gh-issue-number', `#${item.number}`), node('span', 'pr-check-name', item.title));
        const meta = [item.labels.join(', '), formatRelativeTime(item.updatedAt)].filter(Boolean).join(' · ');
        if (meta) row.append(node('span', 'pr-check-workflow gh-issue-meta', meta));
        row.addEventListener('click', () => { void choose(item.number); });
        return row;
      });
      show(...listNotes(issues.readError ? wireLocal(issues.readErrorI18n, issues.readError) : undefined, rows, text));
    } catch (reason) {
      if (frame.closed() || mine !== token) return;
      show(note(t('workGit.gh.issue.readFail', { reason: messageOf(reason) }), true));
    }
  }
  async function choose(number: number) {
    if (busy) return;
    busy = true;
    list.classList.add('is-busy');
    try {
      const { issue } = await window.lair.changes({ kind: 'read-issue', folder, number });
      if (frame.closed()) return;
      if (!issue?.issue) throw new Error(issue?.readError ? wireLocal(issue.readErrorI18n, issue.readError) : t('workGit.gh.issue.readFailPlain'));
      frame.close();
      startFromIssue(folder, issue.issue);
    } catch (reason) {
      if (frame.closed()) return;
      list.prepend(note(t('workGit.gh.issue.readFailNumber', { n: number, reason: messageOf(reason) }), true));
    } finally { busy = false; list.classList.remove('is-busy'); }
  }
  search.addEventListener('input', () => { if (timer) clearTimeout(timer); timer = setTimeout(() => { void load(); }, SEARCH_DELAY_MS); });
  void load();
}

// ---------------------------------------------------------------------------
// Request fixes using failure logs
// ---------------------------------------------------------------------------

const rawStatus = (check: GithubCheck) => [check.status && `status ${check.status}`, check.conclusion && `conclusion ${check.conclusion}`, check.state && `state ${check.state}`].filter(Boolean).join(' · ') || t('workGit.gh.check.unknown');

/** Preview guidance and initial field text depend on result type. */
function checkLogDraft(result: GithubCheckLogResult): { notes: string[]; text: string } {
  const check = result.check;
  // Use GitHub Actions as source author and put check or workflow names in the title.
  const source = { kind: 'check' as const, author: 'GitHub Actions', url: check.url ?? '', title: check.workflow ? t('workGit.gh.check.titleWorkflow', { name: check.name, workflow: check.workflow }) : t('workGit.gh.check.title', { name: check.name }) };
  if (result.kind === 'log') {
    const notes = [t('workGit.gh.check.redacted', { n: result.redactions })];
    if (result.droppedChars > 0) notes.push(t('workGit.gh.check.droppedHead', { n: result.droppedChars }));
    if (result.truncatedByLimit) notes.push(t('workGit.gh.check.over4mb'));
    return { notes, text: `${quoteBlock({ ...source, body: result.text })}\n\n${t('workGit.gh.check.fixRequest')}` };
  }
  if (result.kind === 'in-progress') return { notes: [t('workGit.gh.check.running')], text: quoteBlock({ ...source, body: t('workGit.gh.check.runningBody') }) };
  const reason = wireLocal(result.reasonI18n, result.reason);
  return { notes: [t('workGit.gh.check.noLogColon', { reason })], text: quoteBlock({ ...source, body: t('workGit.gh.check.noLogBody', { reason, summary: rawStatus(check) }) }) };
}

/** Preview received logs with secret-like patterns masked in an editable field. Users review, remove or edit material before inserting. */
export function openCheckLogPreview(folder: string, number: number, check: GithubCheck, opener: HTMLElement) {
  const frame = openFrame(t('workGit.gh.check.previewTitle', { name: check.name }), 'ghCheckLog', opener, true);
  frame.content.append(note(t('workGit.gh.check.loading')));
  const insert = node('button', 'btn btn-primary');
  insert.type = 'button'; insert.textContent = t('workGit.gh.check.insert'); insert.disabled = true;
  frame.buttons.prepend(insert);
  void (async () => {
    try {
      const { checkLog } = await window.lair.changes({ kind: 'read-check-log', folder, number, runId: check.runId ?? '', jobId: check.jobId ?? '' });
      if (frame.closed()) return;
      if (!checkLog) throw new Error(t('workGit.gh.check.noResult'));
      const draft = checkLogDraft(checkLog);
      const area = node('textarea', 'lair-wt-input pr-create-body gh-textarea');
      area.rows = 14; area.value = draft.text;
      area.setAttribute('aria-label', t('workGit.gh.check.areaLabel'));
      frame.content.replaceChildren(...draft.notes.map(text => note(text, checkLog.kind === 'unavailable')), area);
      insert.disabled = false;
      insert.addEventListener('click', () => {
        if (insert.disabled) return;
        insert.disabled = true;
        void insertForFolder(folder, area.value.trim()).then(done => { if (done) frame.close(); }).finally(() => { insert.disabled = false; });
      });
    } catch (reason) {
      if (frame.closed()) return;
      frame.content.replaceChildren(note(t('workGit.gh.check.noLog', { reason: messageOf(reason) }), true));
    }
  })();
}

// ---------------------------------------------------------------------------
// Review comments support reading and composer insertion only. No replies, resolution or review submission.
// ---------------------------------------------------------------------------

const REVIEW_STATES = ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'] as const;
const reviewState = (state: string): string => (REVIEW_STATES as readonly string[]).includes(state) ? t(`workGit.gh.review.${state as typeof REVIEW_STATES[number]}`) : state;

interface ReviewEntry { result?: GithubReviewsResult; error?: string; loading: boolean; at: number; picked: Set<string> }
const reviewCache = new Map<string, ReviewEntry>();
/** Keep the latest render callback per key so completed reads refresh the visible cell even after card redraws. */
const reviewPainters = new Map<string, () => void>();
/** Refetch on reopening after this interval. */
const REVIEW_STALE_MS = 60_000;

function reviewText(result: GithubReviewsResult, picked: Set<string>, prUrl: string): string {
  const blocks: string[] = [];
  result.threads.forEach((thread, index) => {
    if (!picked.has(`t:${index}`) || !thread.comments.length) return;
    const first = thread.comments[0]!;
    const line = thread.line ?? thread.originalLine;
    blocks.push(quoteBlock({ kind: 'review', author: first.author, url: first.url || prUrl,
      title: `${thread.path}${line ? `:${line}` : ''}${thread.outdated ? t('workGit.gh.review.outdatedParen') : ''}`,
      body: thread.comments.map(comment => `${comment.author}: ${comment.body}${comment.truncated ? t('workGit.gh.review.truncated') : ''}`).join('\n\n') }));
  });
  result.reviews.forEach((review, index) => {
    if (!picked.has(`r:${index}`)) return;
    blocks.push(quoteBlock({ kind: 'review', author: review.author, url: review.url || prUrl, title: t('workGit.gh.review.titleReview', { state: reviewState(review.state) }),
      body: `${review.body}${review.truncated ? t('workGit.gh.review.truncated') : ''}` }));
  });
  return `${blocks.join('\n\n')}\n\n${t('workGit.gh.review.apply')}`;
}

/**
 * Call read-pr-reviews on first PR review expansion. Keep results and selections across card renders.
 * Dim resolved threads and leave unselected initially. Show the selected count and insertion action below with a 20-item limit.
 */
export function reviewsSection(folder: string, number: number, prUrl: string, open: boolean, setOpen: (open: boolean) => void): HTMLElement {
  const key = `${folder}\n${number}`;
  const details = node('details', 'pr-details gh-reviews');
  details.open = open;
  const body = node('div', 'gh-review-body');
  details.append(node('summary', 'pr-details-summary', t('workGit.gh.review.summary')), body);

  const paint = () => {
    const entry = reviewCache.get(key);
    if (!entry || entry.loading) { body.replaceChildren(note(t('workGit.gh.review.loading'))); return; }
    const nodes: HTMLElement[] = [];
    if (entry.error) nodes.push(note(t('workGit.gh.review.readFail', { reason: entry.error }), true));
    const result = entry.result;
    if (result) {
      if (result.readError) nodes.push(note(t('workGit.gh.review.partialFail', { reason: wireLocal(result.readErrorI18n, result.readError) }), true));
      const row = (id: string, dim: boolean, parts: Array<string | HTMLElement>) => {
        const line = node('label', `pr-check gh-review-row${dim ? ' is-resolved' : ''}`);
        const box = node('input');
        box.type = 'checkbox'; box.checked = entry.picked.has(id);
        box.addEventListener('change', () => { if (box.checked) entry.picked.add(id); else entry.picked.delete(id); paint(); });
        line.append(box, ...parts.map(part => typeof part === 'string' ? node('span', 'gh-review-text', part) : part));
        return line;
      };
      result.threads.forEach((thread, index) => {
        const first = thread.comments[0];
        const line = thread.line ?? thread.originalLine;
        const where = node('span', 'gh-review-where', `${thread.path}${line ? `:${line}` : ''}${thread.outdated ? t('workGit.gh.review.outdated') : ''}`);
        where.title = thread.path;
        const text = node('span', 'pr-check-name', first ? `${first.author}: ${clip(first.body, 80)}` : t('workGit.gh.review.noComment'));
        nodes.push(row(`t:${index}`, thread.resolved, [where, text, node('span', 'pr-check-time', t('workGit.gh.review.count', { n: thread.comments.length }))]));
      });
      result.reviews.forEach((review, index) => {
        const text = node('span', 'pr-check-name', `${review.author} · ${reviewState(review.state)} · ${clip(review.body, 80)}`);
        nodes.push(row(`r:${index}`, false, [text]));
      });
      if (!result.threads.length && !result.reviews.length && !result.readError) nodes.push(note(t('workGit.gh.review.empty')));
      if (result.threads.length || result.reviews.length) {
        const over = entry.picked.size > REVIEW_MAX;
        const insert = node('button', 'lair-handoff-open pr-small', t('workGit.gh.review.insertPicked', { n: entry.picked.size }));
        insert.type = 'button';
        insert.disabled = !entry.picked.size || over;
        insert.title = over ? t('workGit.gh.review.overTitle', { max: REVIEW_MAX }) : t('workGit.gh.review.insertTitle');
        insert.addEventListener('click', () => {
          if (insert.disabled) return;
          insert.disabled = true;
          void insertForFolder(folder, reviewText(result, entry.picked, prUrl)).finally(() => { insert.disabled = !entry.picked.size || entry.picked.size > REVIEW_MAX; });
        });
        const foot = node('div', 'gh-review-foot');
        foot.append(insert);
        if (over) foot.append(node('span', 'pr-status-note', t('workGit.gh.review.overNote', { max: REVIEW_MAX })));
        nodes.push(foot);
      }
    }
    body.replaceChildren(...nodes);
  };
  reviewPainters.set(key, paint);
  const load = () => {
    const entry: ReviewEntry = { loading: true, at: Date.now(), picked: new Set() };
    reviewCache.set(key, entry);
    paint();
    void window.lair.changes({ kind: 'read-pr-reviews', folder, number }).then(({ reviews }) => {
      if (!reviews) throw new Error(t('workGit.gh.review.noReceive'));
      entry.result = reviews;
      // Preselect unresolved threads and review bodies, excluding resolved threads.
      // Cap initial selection at 20 to keep insertion enabled.
      reviews.threads.forEach((thread, index) => { if (!thread.resolved && entry.picked.size < REVIEW_MAX) entry.picked.add(`t:${index}`); });
      reviews.reviews.forEach((_review, index) => { if (entry.picked.size < REVIEW_MAX) entry.picked.add(`r:${index}`); });
    }).catch(reason => { entry.error = messageOf(reason); }).finally(() => { entry.loading = false; reviewPainters.get(key)?.(); });
  };
  if (open) { const entry = reviewCache.get(key); if (entry) paint(); else load(); }
  details.addEventListener('toggle', () => {
    setOpen(details.open);
    if (!details.open) return;
    const entry = reviewCache.get(key);
    if (!entry || (!entry.loading && Date.now() - entry.at > REVIEW_STALE_MS)) load(); else paint();
  });
  return details;
}
