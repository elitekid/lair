// The backend, main process and remote gateway send message keys and arguments through wire() and WireError.
// Desktop preload, the web bridge and the UI use wireLocal to select the viewer's language. Show the received sentence for unknown keys or malformed arguments.
// Avoid DOM and Node imports so all backend, remote, main, preload, renderer and web bundles can share this module.
import { makeText, uiLanguage, type ArgsOf, type UiLanguage } from './core';
import * as engine from './wire-engine';
import * as work from './wire-work';
import * as remote from './wire-remote';
import * as door from './wire-door';
import * as mcp from './wire-mcp';
import * as github from './wire-github';
import * as requests from './wire-requests';
import * as setup from './wire-setup';
import * as extra from './wire-extra';
import * as records from './wire-records';
import * as docs from './wire-docs';
import * as budget from './budget';

const ko = { ...engine.ko, ...work.ko, ...remote.ko, ...door.ko, ...mcp.ko, ...github.ko, ...requests.ko, ...setup.ko, ...extra.ko, ...records.ko, ...docs.ko, ...budget.ko };
const en = { ...engine.en, ...work.en, ...remote.en, ...door.en, ...mcp.en, ...github.en, ...requests.en, ...setup.en, ...extra.en, ...records.en, ...docs.en, ...budget.en };
// Wire dictionaries accept only strings with {placeholders}. tsc rejects functions here.
const stringsOnly: Readonly<Record<string, string>> = ko;
void stringsOnly;

export const t = makeText(ko, en);
export type WireKey = keyof typeof ko & string;

/** One display message with a wire dictionary key and string or number arguments. */
export interface WireText { key: string; args?: Record<string, string | number> }

/** Constructor with compile-time checks for keys and argument shapes. */
export function wire<Key extends WireKey>(key: Key, ...args: ArgsOf<(typeof ko)[Key]>): WireText {
  const params = args[0] as Record<string, string | number> | undefined;
  return params && Object.keys(params).length ? { key, args: { ...params } } : { key };
}

/** Array aligned with the original strings. Each entry localizes the corresponding string or holds null if it has no key. */
export type WireTexts = Array<WireText | null>;

export function isWireText(value: unknown): value is WireText {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { key, args } = value as { key?: unknown; args?: unknown };
  if (typeof key !== 'string' || !key || key.length > 200) return false;
  if (args === undefined) return true;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  return Object.values(args).every(item => typeof item === 'string' || (typeof item === 'number' && Number.isFinite(item)));
}

/**
 * Map renamed arguments from new placeholders to old names. Fill new placeholders from old values when older apps send only the original arguments.
 * Older apps send a single blocker list rendered in their own language as list.
 */
export const LEGACY_ARGS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'wireRemote.blocked.restart': { listKo: 'list', listEn: 'list' },
  'wireRemote.blocked.backup': { listKo: 'list', listEn: 'list' },
  'wireRemote.blocked.restore': { listKo: 'list', listEn: 'list' },
  'wireRemote.blocked.import': { listKo: 'list', listEn: 'list' },
  'wireWork.held.nextStartFailed': { reasonEn: 'reason' },
  'wireWork.policy.reason.accountBlocked': { blockedEn: 'blocked' },
  'wireEngine.detail.accountUnknown': { reasonEn: 'reason' },
  'wireEngine.detail.agyLoginUnknown': { reasonEn: 'reason' },
  'wireWork.change.applyStoppedDetail': { detailEn: 'detail' },
  'wireWork.change.undoStoppedDetail': { detailEn: 'detail' },
  'wireWork.restore.planSnapshotFailed': { detailEn: 'detail' },
  'wireWork.change.copyRemoveRecordFailed': { detailEn: 'detail' },
  'wireWork.change.discardRecordFailed': { detailEn: 'detail' },
  'wireWork.change.scheduleSaveFailed': { detailEn: 'detail' },
  'wireRequests.service.compareNotRecorded': { reasonEn: 'reason' },
  'wireWork.held.folderWaitStartFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.undoOutside': { reasonEn: 'reason' },
  'wireWork.worktree.err.undoCommand': { reasonEn: 'reason', detailEn: 'detail' },
  'wireWork.worktree.err.createFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.compareFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.removeFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.branchListFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.statusReadFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.branchCreateFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.branchSwitchFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.branchRenameFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.mergeBaseNotFound': { reasonEn: 'reason' },
  'wireWork.worktree.err.baseDiffReadFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.fileReadFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.plannedReadFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.incomingReadFailed': { reasonEn: 'reason' },
  'wireWork.worktree.err.sourceSameNameFailed': { reasonEn: 'reason' },
  'wireWork.worktree.cleanedBranchFailed': { reasonEn: 'reason' },
  'wireWork.deleg.prepare.worktreeFailed': { detailEn: 'detail' },
  'wireWork.deleg.prepare.filesFailed': { detailEn: 'detail' },
  'wireRequests.service.restoreSkipped': { listEn: 'list' },
  'wireWork.worktree.err.undoHeadMoved': { reasonEn: 'reason' },
  'wireWork.worktree.err.undoLeftover': { reasonEn: 'reason' },
  'wireWork.worktree.err.undoUnverified': { reasonEn: 'reason', detailEn: 'detail' },
  'wireWork.worktree.err.manifestSaveFailed': { reasonEn: 'reason' },
  'wireWork.worktree.note.includeFailed': { reasonEn: 'reason' },
  'wireWork.worktree.copy.reasonCopyFailed': { reasonEn: 'reason' },
  'wireWork.worktree.copy.msgStopped': { reasonEn: 'reason' },
  'wireWork.worktree.copy.msgStoppedBackup': { reasonEn: 'reason' },
  'wireRecords.restore.result.interruptedStuck': { reasonEn: 'reason' },
  'wireRecords.restore.result.failedStuck': { reasonEn: 'reason' },
  'wireRecords.restore.result.failedRolledBack': { reasonEn: 'reason' },
  'wireEngine.detail.versionFailed': { reasonEn: 'reason' },
  'wireEngine.detail.grokPrepareApp': { reasonEn: 'reason' },
  'wireEngine.detail.grokPrepareAccount': { reasonEn: 'reason' },
  'wireEngine.detail.grokLoginUnknown': { reasonEn: 'reason' },
  'wireEngine.notice.grokNoAppTools': { reasonEn: 'reason' },
  'wireWork.deleg.item.snapshotUnreadable': { detailEn: 'detail' },
  'wireEngine.detail.readyWho': { headEn: 'head' },
  'wireEngine.detail.readyNoLogin': { headEn: 'head' },
  'wireEngine.detail.readyApiKey': { headEn: 'head' },
  'wireEngine.detail.readyOther': { headEn: 'head' },
  'wireEngine.detail.loginSignedOut': { headEn: 'head' },
  'wireEngine.detail.codexDamaged': { headEn: 'head' },
  'wireEngine.detail.codexUnsupportedFile': { headEn: 'head' },
  'wireEngine.detail.usageLimit': { headEn: 'head' },
  'wireEngine.detail.usageLimitUntil': { headEn: 'head' },
  'wireEngine.detail.modelsUnknownReason': { headEn: 'head', reasonEn: 'reason' },
  'wireEngine.detail.accountUnknownReason': { headEn: 'head', reasonEn: 'reason' },
  'wireEngine.detail.codexAccountCheckFailedReason': { headEn: 'head', reasonEn: 'reason' },
  'wireEngine.mcp.connectFailed': { reasonEn: 'reason' },
  'wireRequests.service.storageIncomplete': { reasonEn: 'reason' },
  'wireWork.unused.storageFailed': { detailEn: 'detail' },
  'wireExtra.import.storageError': { errorEn: 'error' },
  'wireWork.undo.storageFailed': { detailEn: 'detail' },
  'wireWork.worktree.err.recordSaveFailed': { reasonEn: 'reason' },
  'wireWork.worktree.note.setupRecordFailed': { reasonEn: 'reason' },
  'wireWork.notice.worktreePrepNotSaved': { reasonEn: 'reason' },
  'wireWork.notice.branchDraftNotFilled': { reasonEn: 'reason' },
  'wireWork.notice.scheduleCleanFailed': { reasonEn: 'reason' },
  'wireWork.schedule.endFailed': { reasonEn: 'reason' },
  'wireRecords.backup.upgradeFailed': { reasonEn: 'reason' },
  'wireWork.deleg.prepare.failed': { detailEn: 'detail' },
  'wireWork.rules.projectFolder': { detailEn: 'detail' },
  'wireWork.notice.memoryAutoSaveFailed': { reasonEn: 'reason' },
  'wireWork.notice.memoryAutoSaveResumeFailed': { reasonEn: 'reason' },
  'wireGithub.create.readFail': { reasonEn: 'reason' },
  'wireWork.held.engineNotReady': { problemEn: 'problem' },
  'wireWork.appAction.approvalBody': { actionEn: 'action' },
  'wireWork.attention.appAction': { actionEn: 'action' },
  // Older saved plan rows have only one title and step name, so reuse those values for English.
  'wireWork.appAction.planLineAll': { titleEn: 'title', namesEn: 'names' },
  'wireWork.appAction.planLineAllSkipped': { titleEn: 'title', namesEn: 'names' },
  'wireWork.appAction.planLineUser': { titleEn: 'title' },
  'wireWork.appAction.planLineAborted': { titleEn: 'title' },
  'wireWork.appAction.planLineStopped': { titleEn: 'title' },
};

/** Build-only table for generating the phone dictionary (src/remote/phone-wire-text.json). Unused by the UI and backend. */
export const wireTables = { ko: ko as Readonly<Record<string, string>>, en: en as Readonly<Record<string, string>>, legacyArgs: LEGACY_ARGS };

// Store only dictionary source text. Even slots hold literal text and odd slots hold placeholder names.
const templateParts = new Map<string, readonly string[]>();

/** Return localized text only for known keys with every placeholder filled. Otherwise return undefined. */
function render(language: UiLanguage, value: unknown): string | undefined {
  if (!isWireText(value) || !t.has(value.key)) return undefined;
  const table = (language === 'en' ? en : ko) as Readonly<Record<string, string>>;
  const template = Object.prototype.hasOwnProperty.call(table, value.key) ? table[value.key] : (ko as Readonly<Record<string, string>>)[value.key];
  if (typeof template !== 'string') return undefined;
  if (!template.includes('{')) return template;
  let parts = templateParts.get(template);
  if (!parts) {
    parts = template.split(/\{([^{}]+)\}/g);
    templateParts.set(template, parts);
  }
  const params = value.args;
  const legacy = Object.hasOwn(LEGACY_ARGS, value.key) ? LEGACY_ARGS[value.key] : undefined;
  let text = parts[0];
  for (let i = 1; i < parts.length; i += 2) {
    if (!params) return undefined;
    let name = parts[i];
    // For renamed arguments, prioritize new names only when enumerable, matching the existing { ...params } copy.
    const present = legacy ? Object.prototype.propertyIsEnumerable.call(params, name) : Object.hasOwn(params, name);
    if (!present) {
      if (!legacy || !Object.hasOwn(legacy, name) || !Object.hasOwn(params, legacy[name])) return undefined;
      name = legacy[name];
    }
    text += String(params[name]) + parts[i + 1];
  }
  return text;
}

/** Fixed Korean text independent of main process language. Use only for new messages without an existing sentence.
 * Local RemoteStatus string fields also use this helper because they never reach older apps. */
export function wireKo(value: WireText): string {
  return render('ko', value) ?? value.key;
}

/** Choose the current or specified UI language and fall back to the received sentence. */
export function wireLocal(value: unknown, fallback: string, language: UiLanguage = uiLanguage()): string {
  return render(language, value) ?? fallback;
}

/** Error carrying a key and arguments. Preserve the original message or fall back to fixed Korean. Use code for programmatic checks. */
export class WireError extends Error {
  readonly i18n: WireText;
  readonly code?: string;
  constructor(text: WireText, sentence?: string, code?: string) {
    super(sentence ?? wireKo(text));
    this.i18n = text;
    if (code) this.code = code;
  }
}

/** Return the i18n field of an error or value only when well formed. */
export function wireOf(value: unknown): WireText | undefined {
  const i18n = (value as { i18n?: unknown } | null | undefined)?.i18n;
  return isWireText(i18n) ? i18n : undefined;
}

// Electron desktop boundaries
// Both ipcMain.handle to invoke and contextBridge strip custom Error properties, leaving only message.
// The main process prefixes the sentence in message with a marker. Preload removes it and localizes the sentence. Remote JSON omits it.

const MARK = 'LAIR_I18N:';
const SEPARATOR = '\u001f';
/**
 * Only errors that affect UI behavior get a LAIR_CODE prefix, which messageOf strips. Keep the list narrow to avoid leaking prefixes
 * where the UI displays message directly. Add codes here when new UI branches need them.
 */
/** Host rejection code for remote registration, shared by the UI code list and connection checklist. */
export const REFUSAL_CODES: ReadonlySet<string> = new Set(['code-invalid', 'code-expired', 'code-used', 'code-locked', 'invite-expired', 'throttled', 'password-invalid', 'password-paused', 'device-revoked', 'owner-only', 'request-conflict', 'identity-rejected']);
export const SCREEN_CODES: ReadonlySet<string> = new Set(['engine-installing', 'share-claim-changed', 'send-cancelled', 'pr-head-changed', 'engine-terminal-full',
  'rules-conflict', 'rules-revision-required', 'project-folders-missing',
  'broad-scope-consent', 'broad-scope-ai',
  // Host rejection during remote registration marks the rejected stage in the connection checklist.
  ...REFUSAL_CODES,
  // Reply summary failure codes (reply-summary-run) match ReplySummaryErrorCode.
  'reply-growing', 'too-short', 'too-long', 'unsupported-engine', 'no-reply', 'failed',
  // Remote window timeouts in remote-guest.ts use timeout without a receipt ID and unknown for changes with one. The resource view distinguishes unknown outcomes.
  'timeout', 'unknown',
  // App messages for screen command failures map back to keys so app action rows follow the UI language.
  'computer-in-use', 'computer-unknown', 'update-unavailable', 'terminal-folder-missing']);

/** Return 'LAIR_CODE:<code>:' for listed codes or an empty string otherwise. Shared by desktop output and the web bridge. */
export function screenCodeHead(code: unknown): string {
  return typeof code === 'string' && SCREEN_CODES.has(code) ? `LAIR_CODE:${code}:` : '';
}
/** Insert the marker after existing machine prefixes such as LAIR_SEND_REJECTED:. */
const HEADS = /^((?:LAIR_[A-Z_]+:)*)/;

/** At the main process boundary, mark messages on errors carrying i18n and leave other errors unchanged. */
export function markIpcError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const i18n = wireOf(error);
  const code = (error as { code?: unknown }).code;
  if (!i18n) {
    // Include the machine prefix for SCREEN_CODES even without a text marker.
    const head = screenCodeHead(code);
    if (!head) return error;
    const coded = new Error(`${head}${error.message}`);
    Object.assign(coded, { code });
    return coded;
  }
  const heads = HEADS.exec(error.message)?.[1] ?? '';
  const sentence = error.message.slice(heads.length);
  const codeHead = screenCodeHead(code);
  const marked = new Error(`${heads}${codeHead}${MARK}${JSON.stringify(i18n)}${SEPARATOR}${sentence}`);
  if (typeof code === 'string') Object.assign(marked, { code });
  return marked;
}

/** markIpcError marker with message JSON in group 1 and the sentence in group 2. Desktop preload removes it in src/desktop/marked-errors.ts. */
export const MARKED_MESSAGE = /LAIR_I18N:(\{[^\u001f]*\})\u001f([\s\S]*)$/;

/**
 * Desktop preload exposes this bridge because contextBridge drops error i18n fields. Look up recent marked error text
 * by the translated message. Web errors retain i18n directly and need no bridge.
 */
export interface WireErrorBridge { wireOfError?(message: string): WireText | undefined }

/**
 * Read LAIR_CODE only from the error message prefix, after any IPC prefix, 'Error:' or other LAIR_ prefixes.
 * Ignore matching text in the body, such as file paths.
 */
export function screenCodeOf(reason: unknown): string | undefined {
  const message = reason instanceof Error ? reason.message : String(reason ?? '');
  return /^\s*(?:Error invoking remote method (?:'[^']*'|"[^"]*"):\s*)?(?:Error:\s*)*(?:LAIR_(?!CODE:)[A-Z_]+:\s*)*LAIR_CODE:([a-z][a-z0-9-]{0,40}):/.exec(message)?.[1];
}
