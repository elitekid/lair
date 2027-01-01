// Build a single Markdown report of app, engine and storage status without conversation content.
// Redact potential secrets, emails and user directory paths. The app never sends this report anywhere.
// Render text in the UI language (ko or en via src/shared/i18n/diagnostics.ts). Redaction markers are language-independent.
import { providerMask } from './provider-accounts';
import { processes, type ProviderMask } from './process-native';
import type { DiagnosticState } from './process-native-diagnostics';
import { homedir } from 'node:os';
import { DIAGNOSTICS_SECTIONS, type DiagnosticsSection, type EngineInfo } from '../shared/contracts';
import { uiLocale, type UiLanguage } from '../shared/i18n/core';
import { t as diagText } from '../shared/i18n/diagnostics';
import type { StartupRecord } from '../shared/startup-record';
import { wire, WireError, wireLocal, type WireText } from '../shared/i18n/wire';

export interface DiagnosticsFailure {
  at: string;
  /** Failed operation. The renderer chooses its localized name. */
  what: 'turn' | 'delegation' | 'compaction' | 'summary' | 'restart';
  /** Engine name or null for operations without an engine such as shell delegations. The renderer supplies the shell command label. */
  source: string | null;
  model?: string;
  status: string;
  kind?: string;
  error?: string;
}

export interface FailureWriter {
  failure(at: string, what: DiagnosticsFailure['what'], source: string | null, model: string | undefined,
    status: string, kind?: string, error?: string): void;
}

export interface DiagnosticsInput {
  sections: DiagnosticsSection[];
  now: Date;
  app: { version: string; packaged: boolean; chrome?: string; node: string; platform: string; release: string;
    osVersion: string; arch: string; locale: string; uptimeSeconds: number; startups: StartupRecord[] };
  engines: Array<{ label: string; info: EngineInfo }>;
  storage: { dataDir: string; version: number; bytes: number; walBytes: number; check: string; sessions: number; turns: number;
    folders: number; queued: number; held: number; pendingResults: number; storageError: string;
    statuses: Record<string, number>; failureKinds: Record<string, number> };
  failures: DiagnosticsFailure[] | ((writer: FailureWriter) => void);
  settings: { newChat: string; autoCompact: number | null; delegation: boolean; notifications: boolean; claudeUserMcp: boolean;
    /** App MCP connection summary with counts and Codex toggles only. Exclude command arguments, addresses, environment and header values. */
    mcp?: { servers: number; enabled: number; codexUserMcp: boolean } };
  workspace: { path: string | null; pendingPath: string | null };
  log: { directory: string; files: Array<{ name: string; bytes: number }>; lines: string[]; error?: string };
}

export interface Redactions { secrets: number; emails: number; paths: number }

/** Local machine time in YYYY-MM-DD HH:mm format. */
function time(value: string | Date | undefined): string {
  if (!value) return '';
  const date = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return '';
  const pad = (number: number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function offset(date: Date): string {
  const minutes = -date.getTimezoneOffset();
  const sign = minutes >= 0 ? '+' : '-';
  const pad = (number: number) => String(Math.floor(number)).padStart(2, '0');
  return `UTC${sign}${pad(Math.abs(minutes) / 60)}:${pad(Math.abs(minutes) % 60)}`;
}

/**
 * Redact potential secrets, emails and user directory paths in that order and count each category.
 * Automatic redaction is imperfect. Prompt manual review in the UI and report header. Markers stay fixed across languages.
 */
export function redact(text: string, home = homedir()): { text: string; redactions: Redactions } {
  const { text: masked, secrets, emails, paths } = processes().redactFailure(text, home, false, 0, 0, 0);
  return { text: masked, redactions: { secrets, emails, paths } };
}

/** Build diagnostics from selected sections. Compute the header redaction count after redacting the body. */
export function diagnosticsText(input: DiagnosticsInput, language: UiLanguage): { text: string; redactions: Redactions } {
  const { text, redactions } = buildDiagnosticsText(input.sections, language, input);
  return { text, redactions };
}

let state: DiagnosticState<ProviderMask> | undefined;
function history(): DiagnosticState<ProviderMask> {
  return state ??= new (processes().DiagnosticState)();
}

export function recordAppError(kind: unknown, message: string, i18n?: WireText): void {
  const ko = i18n ? wireLocal(i18n, '', 'ko') : undefined;
  const en = i18n ? wireLocal(i18n, '', 'en') : undefined;
  history().recordError(providerMask(), Date.now(), typeof kind === 'string' ? kind : '', message, homedir(), ko, en);
}

const order = DIAGNOSTICS_SECTIONS.map(section => section.id);
const translations: Partial<Record<UiLanguage, Record<string, string>>> = {};

// Bind placeholder names to stable slots so each language can reorder them.
// Engine and failure codes use kebab case on the wire and camel case in i18n.
function templates(language: UiLanguage): Record<string, string> {
  const cached = translations[language];
  if (cached) return cached;
  const labels: Record<string, string> = {
    'head.made': diagText.in(language, 'diag.head.made', { time: '\x01', offset: '\x02' }),
    'head.included': diagText.in(language, 'diag.head.included', { list: '\x01' }),
    'head.excluded': diagText.in(language, 'diag.head.excluded', { left: '\x01' }),
    'head.excludedLeft': diagText.in(language, 'diag.head.excludedLeft', { list: '\x01' }),
    'head.redacted': diagText.in(language, 'diag.head.redacted', { secrets: '\x01', emails: '\x02', paths: '\x03' }),
    'app.version': diagText.in(language, 'diag.app.version', { version: '\x01', build: '\x02' }),
    'app.language': diagText.in(language, 'diag.app.language', { locale: '\x01' }),
    'app.uptime': diagText.in(language, 'diag.app.uptime', { duration: '\x01' }),
    'duration.hm': diagText.in(language, 'diag.duration.hm', { hours: '\x01', minutes: '\x02' }),
    'duration.m': diagText.in(language, 'diag.duration.m', { minutes: '\x01' }),
    'startup.head': diagText.in(language, 'diag.startup.head', {
      time: '\x01', version: '\x02', kind: '\x03', paint: '\x04', input: '\x05', stalls: '\x06', stalled: '\x07' }),
    'startup.afterUpdate': diagText.in(language, 'diag.startup.afterUpdate', { previous: '\x01' }),
    'startup.seconds': diagText.in(language, 'diag.startup.seconds', { value: '\x01' }),
    'startup.format': diagText.in(language, 'diag.startup.format', { from: '\x01', to: '\x02' }),
    'startup.cleanup': diagText.in(language, 'diag.startup.cleanup', { start: '\x01', end: '\x02', files: '\x03', matched: '\x04' }),
    'startup.cleanupRunning': diagText.in(language, 'diag.startup.cleanupRunning', { start: '\x01', files: '\x02' }),
    'startup.sizes': diagText.in(language, 'diag.startup.sizes', {
      chats: '\x01', requests: '\x02', app: '\x03', backend: '\x04', free: '\x05', total: '\x06', disk: '\x07' }),
    'window.hours': diagText.in(language, 'diag.window.hours', { hours: '\x01' }),
    'engine.line': diagText.in(language, 'diag.engine.line', { label: '\x01', parts: '\x02' }),
    'engine.version': diagText.in(language, 'diag.engine.version', { version: '\x01', minimum: '\x02' }),
    'engine.versionMinimum': diagText.in(language, 'diag.engine.versionMinimum', { version: '\x01' }),
    'engine.minimumOnly': diagText.in(language, 'diag.engine.minimumOnly', { version: '\x01' }),
    'engine.resetsAt': diagText.in(language, 'diag.engine.resetsAt', { time: '\x01' }),
    'engine.checked': diagText.in(language, 'diag.engine.checked', { time: '\x01' }),
    'engine.limits': diagText.in(language, 'diag.engine.limits', { list: '\x01' }),
    'engine.windowReset': diagText.in(language, 'diag.engine.windowReset', { time: '\x01' }),
    'engine.limitError': diagText.in(language, 'diag.engine.limitError', { error: '\x01' }),
    'engine.detail': diagText.in(language, 'diag.engine.detail', { detail: '\x01' }),
    'storage.dir': diagText.in(language, 'diag.storage.dir', { path: '\x01' }),
    'storage.format': diagText.in(language, 'diag.storage.format', { version: '\x01', size: '\x02', wal: '\x03', check: '\x04' }),
    'storage.counts': diagText.in(language, 'diag.storage.counts', {
      sessions: '\x01', turns: '\x02', folders: '\x03', queued: '\x04', held: '\x05', pending: '\x06' }),
    'storage.error': diagText.in(language, 'diag.storage.error', { error: '\x01' }),
    'storage.statuses': diagText.in(language, 'diag.storage.statuses', { list: '\x01' }),
    'storage.failureKinds': diagText.in(language, 'diag.storage.failureKinds', { list: '\x01' }),
    'settings.newChat': diagText.in(language, 'diag.settings.newChat', { value: '\x01' }),
    'settings.autoCompact': diagText.in(language, 'diag.settings.autoCompact', { value: '\x01' }),
    'settings.autoCompactTokens': diagText.in(language, 'diag.settings.autoCompactTokens', { value: '\x01' }),
    'settings.delegation': diagText.in(language, 'diag.settings.delegation', { value: '\x01' }),
    'settings.claudeMcp': diagText.in(language, 'diag.settings.claudeMcp', { value: '\x01' }),
    'settings.mcp': diagText.in(language, 'diag.settings.mcp', { servers: '\x01', enabled: '\x02', codex: '\x03' }),
    'settings.notifications': diagText.in(language, 'diag.settings.notifications', { value: '\x01' }),
    'workspace.current': diagText.in(language, 'diag.workspace.current', { path: '\x01' }),
    'workspace.pending': diagText.in(language, 'diag.workspace.pending', { path: '\x01' }),
    'log.dir': diagText.in(language, 'diag.log.dir', { path: '\x01' }),
    'log.files': diagText.in(language, 'diag.log.files', { files: '\x01' }),
    'log.readError': diagText.in(language, 'diag.log.readError', { error: '\x01' }),
    'log.tail': diagText.in(language, 'diag.log.tail', { count: '\x01' }),
  };
  for (const key of diagText.keys()) {
    let name = key.slice('diag.'.length);
    if (/^(state|account|status|failure)\./.test(name)) name = name.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
    labels[name] ??= (diagText.in as (language: UiLanguage, key: string) => string)(language, key);
  }
  return translations[language] = labels;
}

function size(bytes: number | undefined, optionalMemory = false): string {
  if (bytes == null) return '';
  const { unit, amount } = processes().diagnosticSize(bytes, optionalMemory);
  if (unit < 0) return '';
  return (unit >= 2 ? amount.toFixed(1) : String(amount)) + ['B', 'KB', 'MB', 'GB'][unit];
}

function startup(item: StartupRecord, locale: string) {
  const seconds = (ms?: number) => ms == null || Number.isNaN(ms) ? '' : (ms / 1000).toFixed(1);
  const number = (n?: number) => n?.toLocaleString(locale) ?? '';
  const { stages: s, memory, stalls, cleanup } = item;
  const spans = processes().diagnosticSpans([item.appCode, item.backend, s.open, s.backup, s.convert, s.compact,
    s.load, s.prepare, s.ready].map(value => value ?? NaN));
  return {
    time: time(new Date(item.at)), version: item.version, previous: item.previous ?? '', updated: item.afterUpdate,
    paint: seconds(item.firstPaint), input: seconds(item.inputReady), count: number(stalls.count), stalled: seconds(stalls.ms),
    steps: spans.map(seconds), before: item.format?.from.toString() ?? '', after: item.format?.to.toString() ?? '',
    stalls: stalls.list.map(stall => ({ at: seconds(stall.at), place: stall.place, duration: (stall.ms / 1000).toFixed(2), work: stall.work ?? '' })),
    start: seconds(cleanup?.start), end: seconds(cleanup?.end), files: number(cleanup?.files), matched: number(cleanup?.matched),
    chats: number(item.chats), requests: number(item.requests), app: size(memory?.app), backend: size(memory?.backend, true),
    free: size(memory?.free, true), total: size(memory?.total, true), disk: size(item.diskFree),
  };
}

function engine({ label, info }: DiagnosticsInput['engines'][number], language: UiLanguage) {
  const stamp = (value?: string) => value ? time(value) : null;
  return {
    label, state: info.state, version: info.version ?? '', minimum: info.minimumVersion ?? '',
    account: info.account?.kind ?? '', plan: info.account?.plan ?? '',
    reset: stamp(info.limitResetsAt), checked: stamp(info.checkedAt),
    windows: (info.limits?.windows ?? []).map(window => ({
      id: window.id, minutes: window.minutes ?? NaN, remainder: (window.minutes ?? NaN) % 60, scope: window.scope ?? '',
      used: String(window.usedPercent), reset: stamp(window.resetsAt),
    })),
    error: info.limits?.error ?? '', detail: info.detail ? wireLocal(info.detailI18n, info.detail, language) : null,
    searched: info.detail && info.detailI18n ? info.locate?.searchedI18n?.map(part => wireLocal(part, '', language)) ?? [] : [],
  };
}

function storage(s: DiagnosticsInput['storage'], locale: string) {
  const counts = (values: Record<string, number>) => Object.entries(values).map(([code, count]) =>
    ({ code, count, formatted: count.toLocaleString(locale) }));
  return {
    dataDir: s.dataDir, version: String(s.version), size: size(s.bytes), wal: size(s.walBytes), check: s.check,
    sessions: s.sessions.toLocaleString(locale), turns: s.turns.toLocaleString(locale), folders: String(s.folders),
    queued: String(s.queued), held: String(s.held), pending: String(s.pendingResults), error: s.storageError,
    statuses: counts(s.statuses), kinds: counts(s.failureKinds),
  };
}

export function buildDiagnosticsText(selected: readonly unknown[], language: UiLanguage,
  source: DiagnosticsInput | ((sections: DiagnosticsSection[], language: UiLanguage) => DiagnosticsInput)) {
  const doc = processes().diagnosticBegin(selected, typeof source !== 'function', order, language, templates(language));
  if (doc == null) throw new WireError(wire('wireWork.export.sectionsAgain'));
  const sections = doc.sections();
  const input = typeof source === 'function' ? source(sections, language) : source;
  const locale = uiLocale(language);
  // Read only the getter requested by the native document. A throwing getter
  // discards this document without exposing a partial report to the cache.
  for (;;) {
    const section = doc.nextSection();
    if (section == null) break;
    switch (section) {
      case 'app': {
        const a = input.app;
        doc.app({ version: a.version, packaged: a.packaged, chrome: a.chrome ?? '', node: a.node, platform: a.platform,
          osVersion: a.osVersion, release: a.release, arch: a.arch, locale: a.locale, uptime: a.uptimeSeconds, remainder: a.uptimeSeconds % 3600,
          startups: a.startups.map(item => startup(item, locale)) });
        break;
      }
      case 'engines': doc.engines(input.engines.map(item => engine(item, language))); break;
      case 'storage': doc.storage(storage(input.storage, locale)); break;
      case 'failures': {
        const writer: FailureWriter = {
          failure(at, what, source, model, status, kind, error) {
            doc.failure(time(at), what, source, model ?? '', status, kind ?? '', error ?? '');
          },
        };
        const failures = input.failures;
        if (typeof failures === 'function') failures.call(input, writer);
        else for (const item of failures) {
          writer.failure(item.at, item.what, item.source, item.model, item.status, item.kind, item.error);
        }
        break;
      }
      case 'errors': {
        const errors = history();
        doc.errors(errors, errors.dates().map(at => time(new Date(at))));
        break;
      }
      case 'settings': {
        const s = input.settings;
        doc.settings({ newChat: s.newChat, compact: s.autoCompact?.toLocaleString('en-US') ?? '',
          delegation: s.delegation, claude: s.claudeUserMcp, notifications: s.notifications, mcp: s.mcp != null,
          servers: String(s.mcp?.servers ?? ''), enabled: String(s.mcp?.enabled ?? ''), codex: s.mcp?.codexUserMcp ?? false });
        break;
      }
      case 'workspace': {
        const w = input.workspace;
        doc.workspace(w.path, w.pendingPath ?? '');
        break;
      }
      case 'log': {
        const log = input.log;
        doc.log({ directory: log.directory, error: log.error ?? '', lines: log.lines,
          files: log.files.map(file => ({ name: file.name, size: size(file.bytes) })) });
        break;
      }
    }
  }
  const now = input.now;
  const { text, secrets, emails, paths } = doc.finish(providerMask(), homedir(), time(now), offset(now));
  return { text, redactions: { secrets, emails, paths }, sections };
}
