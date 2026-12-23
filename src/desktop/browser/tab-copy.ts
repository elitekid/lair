import { redactSecretText, secretCaptureState, secretRevision, unknownSecretNodes } from './secret-guard';
import { createHash } from 'node:crypto';
import { browserTargetOf } from '../../backend/browser-target';
import { redactText } from './net-redact';
import type { Snapshot } from '../../shared/contracts';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { NO_FOLDER_CHATS_DIR, NO_FOLDER_LEGACY_DIR } from '../../shared/no-folder-names';
import { engineText, type EngineTextEntry } from '../../shared/engine-text';
import { t as tDesktop } from '../../shared/i18n/desktop';
import { t } from '../../shared/i18n/desktop-browser';
import { WireError, wire } from '../../shared/i18n/wire';
import { tabMissingError } from './address';
import type { BuiltAttachment } from '../file-input';
import type { PreviewAttachCheck, PreviewAttachCheckState } from '../../shared/preview-bridge';
import { ATTACHMENTS_PER_REQUEST } from '../../shared/session-run';
import { markdownScript, parseMarkdownRead, settleMarkdownUrls, type MarkdownRead } from './read-markdown';
import { COPY_BODY_BYTES, COPY_CHECK_COUNT, COPY_CHECK_MS, COPY_READ_MS, COPY_READY_MS, COPY_TABLE_PER_SESSION, COPY_TABLE_SESSIONS } from './read-limits';

// Read the user-selected tab as Markdown without a debugger. Keep attachment IDs mapped to tab snapshots
// in memory until restart. The caller attaches the text via import-text in file-input.ts.

/** Current tab state. Compare document and restore generations around reads and during verification. */
export interface CopyState {
  closed: boolean;
  suspended: boolean;
  doc: number;
  restoreGen: number;
  projectKey: string;
  ownerSessionId: string | undefined;
  sharedSessionId: string | undefined;
  url: string;
  title: string;
}

/** Minimal tab interface supplied by preview-browser.ts. */
export interface CopyTab {
  id: string;
  secretOwner?: object;
  now(): CopyState;
  /** Revive a suspended tab and wait for document readiness. Throw on failure. */
  wake(): Promise<void>;
  /** Exclude the tab from suspension and cleanup during reads. Return a release function. */
  hold(): () => void;
  /** Run a script in the webContents isolated world without a debugger and return its value. */
  run(script: string): Promise<unknown>;
}

export function protectCopyView(secretOwner: object, view: CopyTab): CopyTab {
  return { ...view, secretOwner };
}

/** Reuse the original language for verification so localized field labels and frame lines produce matching fingerprints. */
export interface TabCopyRecord { sessionId: string; tabId: string; doc: number; restoreGen: number; url: string; title: string; hash: string; language: 'ko' | 'en' }

export interface TabCopyBuilt { name: string; text: string; record: TabCopyRecord }

export interface TabCopyRequest { view: CopyTab | null; sessionId: string; projectKey: string; language: 'ko' | 'en' }

function copyState(view: CopyTab): CopyState {
  const state = view.now();
  if (!view.secretOwner) return state;
  return { ...state, url: redactSecretText(view.secretOwner, state.url), title: redactSecretText(view.secretOwner, state.title) };
}

const oneLine = (value: string, limit: number): string => redactText(value.replace(/\s+/g, ' ').trim()).slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new WireError(wire('wireRemote.browser.copy.unreadable'), t('desktopBrowser.copy.unreadable'))), ms);
    work.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

/** Limit redacted Markdown and unreadable frame lines to 64 KB. cut indicates truncation. */
function bodyOf(read: MarkdownRead, language: 'ko' | 'en'): { text: string; cut: boolean } {
  const lines = [redactText(read.text), ...read.unread.map(origin => engineText(RT.copyUnreadFrame, language)(redactText(origin)))];
  let text = lines.filter(Boolean).join('\n\n');
  let cut = read.truncated;
  if (Buffer.byteLength(text) > COPY_BODY_BYTES) {
    text = Buffer.from(text).subarray(0, COPY_BODY_BYTES).toString('utf8').replace(/�+$/, '');
    cut = true;
  }
  return { text, cut };
}

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 24);

const fileStamp = (at: Date): string => at.toISOString().replace(/\..*$/, '').replace(/[-:]/g, '').replace('T', '-');

function hostOf(url: string): string {
  try { return new URL(url).hostname.toLowerCase().replace(/[^a-z0-9.-]/g, '-').slice(0, 60) || 'page'; } catch { return 'page'; }
}

export interface TabCopies {
  /** Build attachment text and a snapshot. Check access, revive suspended tabs and compare document generations around the read. */
  build(request: TabCopyRequest): Promise<TabCopyBuilt>;
  /** Register the new attachment ID. Keep 32 per conversation, evicting the oldest first. */
  remember(attachmentId: string, record: TabCopyRecord): void;
  /** Drop entries absent from pending attachments after removal or sending to bound table growth. */
  prune(sessionId: string, keep: ReadonlySet<string>): void;
  /** Before sending, check up to ATTACHMENTS_PER_REQUEST tracked attachments. Return { state: same|changed|closed|unknown, tabId, url, title } with redacted URLs. */
  check(find: (tabId: string) => CopyTab | null, sessionId: string, attachmentIds: readonly string[]): Promise<PreviewAttachCheck>;
}

/**
 * Central desktop tab key calculation. Infer neutral folders from path structure because the runtime registry lives in another process.
 * For folderless chats, use the path itself if its leaf matches the legacy shared folder or its parent is the per-chat root. Avoid merging into ancestors such as home.
 */
export function projectKeyOf(folder: string, state: Pick<Snapshot, 'projects' | 'worktrees'>, noFolder?: boolean): string {
  // Prefer explicit conversation metadata. A folder-backed chat uses a real folder even if the name matches.
  if (noFolder !== undefined) return noFolder ? folder : browserTargetOf(folder, state.projects, state.worktrees).key;
  const parts = folder.split(/[\\/]+/).filter(Boolean);
  // Real project folders with matching names are not neutral.
  const trimmed = folder.replace(/[\\/]+$/, '');
  if ((parts.at(-1) === NO_FOLDER_LEGACY_DIR || parts.at(-2) === NO_FOLDER_CHATS_DIR) && !state.projects.some(project => project.path.replace(/[\\/]+$/, '') === trimmed)) return folder;
  return browserTargetOf(folder, state.projects, state.worktrees).key;
}

/** Attach via file-input.ts attachBuiltFromWindow locally, guest-mode.ts attachBuilt on connected hosts or RemoteFileInputs.attachBuilt remotely. All share locking and conversation checks. */
export type TabCopyAttach = (make: (state: Snapshot) => Promise<BuiltAttachment>) => Promise<{ snapshot: Snapshot; attachmentId: string | null }>;

/**
 * Build and attach a tab copy and update the table for both window IPC and remote attach-tab.
 * Fall back to the caller's language ('en' or otherwise 'ko') only when the conversation instruction language is unavailable.
 */
export async function attachTabCopy(deps: { copies: TabCopies; copyView: ((tabId: string) => CopyTab | null) | undefined },
  tabId: string, language: unknown, attach: TabCopyAttach): Promise<{ snapshot: Snapshot; attachmentId: string | null }> {
  const { copies, copyView } = deps;
  if (!copyView) throw new WireError(wire('wireRemote.browser.copy.noBridge'), t('desktopBrowser.copy.noBridge'));
  const made: { record?: TabCopyRecord } = {};
  const attached = await attach(async state => {
    const session = state.session;
    if (!session) throw new Error(tDesktop('desktop.browser.badRequest'));
    const built = await copies.build({ view: copyView(tabId), sessionId: session.id, projectKey: projectKeyOf(session.projectPath, state, session.noFolder === true),
      language: session.instructionLanguage ?? (language === 'en' ? 'en' : 'ko') });
    made.record = built.record;
    return { name: built.name, text: built.text };
  });
  const record = made.record;
  if (record && attached.attachmentId) copies.remember(attached.attachmentId, record);
  if (record) copies.prune(record.sessionId, new Set(attached.snapshot.session?.pendingAttachments?.map(item => item.id) ?? []));
  return attached;
}

export function createTabCopies(deps:{ redactUrl(url: string): string; now?(): Date }): TabCopies {
  const clock = deps.now ?? (() => new Date());
  const table = new Map<string, Map<string, TabCopyRecord>>();

  /** Allow reads only for tabs in this conversation's project that no other conversation owns. */
  function access(state: CopyState, sessionId: string, projectKey: string): void {
    if (state.closed) throw tabMissingError();
    if (state.ownerSessionId && state.ownerSessionId !== sessionId) throw new WireError(wire('wireRemote.browser.copy.otherSession'), t('desktopBrowser.copy.otherSession'));
    if (state.projectKey !== projectKey) throw new WireError(wire('wireRemote.browser.copy.otherProject'), t('desktopBrowser.copy.otherProject'));
  }

  /** Read once. Return null if document or restore generations change during the read. */
  async function readOnce(view: CopyTab, language: 'ko' | 'en', ms: number): Promise<{ read: MarkdownRead; before: CopyState } | null> {
    const before = copyState(view);
    const owner = view.secretOwner;
    const revision = owner ? secretRevision(owner) : undefined;
    if (owner && unknownSecretNodes(owner)) throw new WireError(wire('wireRemote.browser.copy.unreadable'), t('desktopBrowser.copy.unreadable'));
    if (before.closed || before.suspended) throw tabMissingError();
    const read = parseMarkdownRead(await withTimeout(view.run(markdownScript({ whole: false, frames: true, language, ...(owner && secretCaptureState(owner) ? { protectedRevision: revision } : {}) })), ms));
    if (!read) throw new WireError(wire('wireRemote.browser.copy.unreadable'), t('desktopBrowser.copy.unreadable'));
    if (owner) {
      if (secretRevision(owner) !== revision) return null;
      read.text = redactSecretText(owner, read.text);
      read.unread = read.unread.map(value => redactSecretText(owner, value));
    }
    read.text = settleMarkdownUrls(read.text, deps.redactUrl, redactText); // Redact URLs before truncating and escaping parentheses.
    const after = copyState(view);
    if (after.closed || after.suspended || after.doc !== before.doc || after.restoreGen !== before.restoreGen) return null;
    return { read, before };
  }

  return {
    async build({ view, sessionId, projectKey, language }) {
      if (!view) throw tabMissingError();
      access(view.now(), sessionId, projectKey);
      const release = view.hold();
      try {
        await withTimeout(view.wake(), COPY_READ_MS + COPY_READY_MS);
        let done: { read: MarkdownRead; before: CopyState } | null = null;
        // Retry once on document change, then fail to avoid pairing old content with a new URL.
        for (let attempt = 0; attempt < 2 && !done; attempt++) done = await readOnce(view, language, COPY_READ_MS);
        if (!done) throw new WireError(wire('wireRemote.browser.copy.changed'), t('desktopBrowser.copy.changed'));
        const state = view.now();
        access(state, sessionId, projectKey);
        const { read, before } = done;
        const body = bodyOf(read, language);
        const usable = state.ownerSessionId === sessionId || state.sharedSessionId === sessionId;
        const say = <V>(entry: EngineTextEntry<V>): V => engineText(entry, language);
        const url = deps.redactUrl(before.url);
        const title = oneLine(before.title, 200);
        const text = [
          `# ${say(RT.copyTitle)}`, '',
          `- ${say(RT.copyTab)(view.id)}`,
          `- ${usable ? say(RT.copyUsable) : say(RT.copyReadOnly)}`,
          `- ${say(RT.copyUrl)(url)}`,
          `- ${say(RT.copyPageTitle)(title)}`,
          `- ${say(RT.copyAt)(clock().toISOString())}`, '',
          say(RT.mdNotInstruction), '',
          body.text || say(RT.mdEmpty),
          ...(body.cut ? ['', say(RT.copyCut)] : []),
        ].join('\n');
        const record: TabCopyRecord = { sessionId, tabId: view.id, doc: before.doc, restoreGen: before.restoreGen, url: before.url, title: before.title, hash: hashOf(body.text), language };
        return { name: `tab-${hostOf(url)}-${fileStamp(clock())}.md`, text, record };
      } finally { release(); }
    },

    remember(attachmentId, record) {
      const mine = table.get(record.sessionId) ?? new Map<string, TabCopyRecord>();
      table.delete(record.sessionId);
      mine.delete(attachmentId);
      mine.set(attachmentId, record);
      while (mine.size > COPY_TABLE_PER_SESSION) mine.delete(mine.keys().next().value as string);
      table.set(record.sessionId, mine);
      while (table.size > COPY_TABLE_SESSIONS) table.delete(table.keys().next().value as string);
    },

    prune(sessionId, keep) {
      const mine = table.get(sessionId);
      if (!mine) return;
      for (const id of [...mine.keys()]) if (!keep.has(id)) mine.delete(id);
      if (mine.size === 0) table.delete(sessionId);
    },

    async check(find, sessionId, attachmentIds) {
      const mine = table.get(sessionId);
      const checked: PreviewAttachCheck = {};
      let hashed = 0;
      for (const id of attachmentIds.slice(0, ATTACHMENTS_PER_REQUEST)) {
        const record = mine?.get(id);
        if (!record) continue;
        const set = (state: PreviewAttachCheckState): void => {
          checked[id] = { state, tabId: record.tabId, url: deps.redactUrl(record.url), title: oneLine(record.title, 200) };
        };
        const view = find(record.tabId);
        const now = view ? copyState(view) : undefined;
        if (!view || !now || now.closed) { set('closed'); continue; }
        if (now.ownerSessionId && now.ownerSessionId !== sessionId) { set('unknown'); continue; }
        if (now.doc !== record.doc || now.restoreGen !== record.restoreGen || now.url !== record.url || now.title !== record.title) {
          // Suspension increments the document generation. With matching URL and title, report unknown for a suspended tab.
          set(now.suspended && now.url === record.url && now.title === record.title ? 'unknown' : 'changed');
          continue;
        }
        if (now.suspended || hashed >= COPY_CHECK_COUNT) { set('unknown'); continue; }
        hashed++;
        try {
          const again = await readOnce(view, record.language, COPY_CHECK_MS);
          set(!again ? 'changed' : hashOf(bodyOf(again.read, record.language).text) === record.hash ? 'same' : 'changed');
        } catch { set('unknown'); }
      }
      return checked;
    },
  };
}
