// Build a single Markdown report of app, engine and storage status without conversation content.
// Redact potential secrets, emails and user directory paths. The app never sends this report anywhere.
// Render text in the UI language (ko or en via src/shared/i18n/diagnostics.ts). Redaction markers are language-independent.
import { redactProviderKeys, redactedValueCount } from './provider-accounts';
import { processes } from './process-native';
import { homedir } from 'node:os';
import { DIAGNOSTICS_SECTIONS, type DiagnosticsSection, type EngineInfo, type EngineState, type LimitWindow } from '../shared/contracts';
import { uiLocale, type UiLanguage } from '../shared/i18n/core';
import { t as diagText } from '../shared/i18n/diagnostics';
import type { StallPlace, StartupRecord, StartupStage, StartupStall } from '../shared/startup-record';
import { wire, WireError, wireLocal, type WireText } from '../shared/i18n/wire';

type DiagKey = Parameters<typeof diagText.in>[1];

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

/**
 * Keep up to 50 app errors from this run in memory only, including request processing errors
 * returned by the backend and errors reported by the main process.
 */
const appErrors: Array<{ at: number; text: string }> = [];
const appCounts = new Float64Array(50 * 4);
const appRows = Array.from({ length: 50 }, (_, i) => appCounts.subarray(i * 4, i * 4 + 4));
let appNext = 0;

export function recordAppError(kind: unknown, message: string, i18n?: WireText): void {
  // Redact request type and first error line before truncating to avoid exposing secrets spanning the cutoff, including quoted values with spaces.
  // Reuse this count in diagnostics without redacting those entries again. Count the entire first line,
  // including redactions beyond the visible 300 characters to avoid undercounting.
  // Leave missing types blank and supply a localized name at rendering time.
  const name = typeof kind === 'string' ? kind : '';
  const api = processes();
  const row = appRows[appNext];
  const provider = redactedValueCount() ? redactProviderKeys : undefined;
  const text = i18n || provider
    ? api.recordFailure(redactProviderKeys(name), message, homedir(), row,
      i18n ? redactProviderKeys(wireLocal(i18n, '', 'ko')) : undefined,
      i18n ? redactProviderKeys(wireLocal(i18n, '', 'en')) : undefined, provider)
    : api.recordFailure(name, message, homedir(), row);
  const item = appErrors[appNext];
  if (item) {
    item.at = Date.now();
    item.text = text;
  } else appErrors.push({ at: Date.now(), text });
  appNext = (appNext + 1) % 50;
}

const STATE: Record<EngineState, DiagKey> = {
  checking: 'diag.state.checking', ready: 'diag.state.ready', missing: 'diag.state.missing', 'unsupported-version': 'diag.state.unsupportedVersion',
  'login-required': 'diag.state.loginRequired', 'usage-limit': 'diag.state.usageLimit', unknown: 'diag.state.unknown',
};
const ACCOUNT: Record<string, DiagKey> = {
  chatgpt: 'diag.account.chatgpt', claude: 'diag.account.claude', 'api-key': 'diag.account.apiKey', bedrock: 'diag.account.bedrock',
  other: 'diag.account.other', none: 'diag.account.none',
};
const STATUS: Record<string, DiagKey> = {
  completed: 'diag.status.completed', failed: 'diag.status.failed', interrupted: 'diag.status.interrupted', unknown: 'diag.status.unknown',
  running: 'diag.status.running', 'waiting-approval': 'diag.status.waitingApproval', stopping: 'diag.status.stopping',
  timeout: 'diag.status.timeout', stopped: 'diag.status.stopped',
};
const FAILURE: Record<string, DiagKey> = {
  'usage-limit': 'diag.failure.usageLimit', 'context-window': 'diag.failure.contextWindow', 'retry-later': 'diag.failure.retryLater',
  auth: 'diag.failure.auth', policy: 'diag.failure.policy', sandbox: 'diag.failure.sandbox', other: 'diag.failure.other',
};
const WHAT: Record<DiagnosticsFailure['what'], DiagKey> = {
  turn: 'diag.what.turn', delegation: 'diag.what.delegation', compaction: 'diag.what.compaction', summary: 'diag.what.summary', restart: 'diag.what.restart',
};
const OS_NAME: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

/** One dictionary entry without parameters. Call diagText.in directly for placeholders. */
const word = (language: UiLanguage, key: DiagKey): string => (diagText.in as (language: UiLanguage, key: string) => string)(language, key);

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

function size(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
}

function duration(seconds: number, language: UiLanguage): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours ? diagText.in(language, 'diag.duration.hm', { hours, minutes }) : diagText.in(language, 'diag.duration.m', { minutes: Math.max(minutes, 0) });
}

function counts(values: Record<string, number>, labels: Record<string, DiagKey>, language: UiLanguage): string {
  let text = '';
  for (const key in values) {
    if (!Object.hasOwn(values, key)) continue;
    const value = values[key];
    if (!(value > 0)) continue;
    if (text) text += ' · ';
    text += (labels[key] ? word(language, labels[key]) : key) + ' ' + value.toLocaleString(uiLocale(language));
  }
  return text || word(language, 'diag.none');
}

function appLines(app: DiagnosticsInput['app'], language: UiLanguage, lines: DocumentParts) {
  lines.line(diagText.in(language, 'diag.app.version', { version: app.version || word(language, 'diag.app.versionUnknown'),
      build: word(language, app.packaged ? 'diag.app.packaged' : 'diag.app.dev') }));
  lines.line(`- ${app.chrome ? `Chromium ${app.chrome} · ` : ''}Node ${app.node}`);
  lines.line(`- ${OS_NAME[app.platform] ?? app.platform} ${app.osVersion || ''} (${app.platform} ${app.release}) · ${app.arch} · ${
      diagText.in(language, 'diag.app.language', { locale: app.locale || word(language, 'diag.app.localeUnknown') })}`.replace(/\s+\(/, ' ('));
  lines.line(diagText.in(language, 'diag.app.uptime', { duration: duration(app.uptimeSeconds, language) }));
  app.startups.forEach((item, index) => startupLines(item, index === 0 || item.afterUpdate, language, lines));
}

const STAGE: Array<[StartupStage, DiagKey]> = [
  ['open', 'diag.startup.stage.open'], ['backup', 'diag.startup.stage.backup'], ['convert', 'diag.startup.stage.convert'],
  ['compact', 'diag.startup.stage.compact'], ['load', 'diag.startup.stage.load'], ['prepare', 'diag.startup.stage.prepare'], ['ready', 'diag.startup.stage.ready'],
];
const PLACE: Record<StallPlace, DiagKey> = { screen: 'diag.startup.place.screen', main: 'diag.startup.place.main', backend: 'diag.startup.place.backend' };

/** One startup. Ordinary earlier ones take a single line. */
function startupLines(item: StartupRecord, full: boolean, language: UiLanguage, lines: DocumentParts) {
  const seconds = (ms: number | undefined) => ms === undefined ? word(language, 'diag.startup.unknown') : diagText.in(language, 'diag.startup.seconds', { value: (ms / 1000).toFixed(1) });
  const number = (value: number | undefined) => value === undefined ? word(language, 'diag.startup.unknown') : value.toLocaleString(uiLocale(language));
  const bytes = (value: number | undefined) => value === undefined ? word(language, 'diag.startup.unknown') : size(value);
  const { stages, stalls, cleanup, memory } = item;
  const kind = !item.afterUpdate ? word(language, 'diag.startup.ordinary')
    : diagText.in(language, 'diag.startup.afterUpdate', { previous: item.previous || word(language, 'diag.app.versionUnknown') });
  lines.line(diagText.in(language, 'diag.startup.head', { time: time(new Date(item.at)), version: item.version || word(language, 'diag.app.versionUnknown'), kind,
    paint: seconds(item.firstPaint), input: seconds(item.inputReady), stalls: number(stalls.count), stalled: seconds(stalls.ms) }));
  if (!full) return;
  let steps = `${word(language, 'diag.startup.stage.appCode')} ${seconds(item.appCode)} · ${word(language, 'diag.startup.stage.backend')} ${seconds(item.backend - item.appCode)}`;
  for (let i = 0; i < STAGE.length - 1; i++) {
    const from = stages[STAGE[i][0]];
    const to = stages[STAGE[i + 1][0]];
    if (from !== undefined && to !== undefined) steps += ` · ${word(language, STAGE[i][1])} ${seconds(to - from)}`;
  }
  lines.line(`  - ${steps}`);
  if (item.format) lines.line(diagText.in(language, 'diag.startup.format', item.format));
  if (stalls.list.length) {
    const one = (stall: StartupStall) => `+${seconds(stall.at)} ${word(language, PLACE[stall.place])} ${diagText.in(language, 'diag.startup.seconds', { value: (stall.ms / 1000).toFixed(2) })}${stall.work ? ` (${stall.work})` : ''}`;
    lines.line(`  - ${word(language, item.afterUpdate ? 'diag.startup.stalls' : 'diag.startup.longestStalls')}: ${stalls.list.map(one).join(' · ')}`);
  }
  if (cleanup) lines.line(cleanup.end === undefined
    ? diagText.in(language, 'diag.startup.cleanupRunning', { start: seconds(cleanup.start), files: number(cleanup.files) })
    : diagText.in(language, 'diag.startup.cleanup', { start: seconds(cleanup.start), end: seconds(cleanup.end), files: number(cleanup.files), matched: number(cleanup.matched) }));
  lines.line(diagText.in(language, 'diag.startup.sizes', { chats: number(item.chats), requests: number(item.requests), app: bytes(memory?.app), backend: bytes(memory?.backend || undefined),
    free: bytes(memory?.free || undefined), total: bytes(memory?.total || undefined), disk: bytes(item.diskFree) }));
}

/** Label quota windows by engine-reported duration such as five hours or weekly. Keep the engine label for unknown durations. */
function windowLabel(window: LimitWindow, language: UiLanguage): string {
  const base = window.minutes === 10080 || window.id === 'seven_day' ? word(language, 'diag.window.weekly')
    : window.minutes && window.minutes % 60 === 0 ? diagText.in(language, 'diag.window.hours', { hours: window.minutes / 60 })
      : window.id === 'five_hour' ? diagText.in(language, 'diag.window.hours', { hours: 5 }) : window.id;
  return window.scope ? `${base}(${window.scope})` : base;
}

function engineLines(engines: DiagnosticsInput['engines'], language: UiLanguage, lines: DocumentParts) {
  for (const { label, info } of engines) {
    // Include only account type and plan. Exclude email.
    const account = info.account ? `${ACCOUNT[info.account.kind] ? word(language, ACCOUNT[info.account.kind]) : info.account.kind}${info.account.plan ? `(${info.account.plan})` : ''}` : '';
    const version = info.version
      ? diagText.in(language, 'diag.engine.version', { version: info.version,
        minimum: info.minimumVersion ? diagText.in(language, 'diag.engine.versionMinimum', { version: info.minimumVersion }) : '' })
      : info.minimumVersion ? diagText.in(language, 'diag.engine.minimumOnly', { version: info.minimumVersion }) : '';
    let parts = STATE[info.state] ? word(language, STATE[info.state]) : info.state;
    if (version) parts += (parts ? ' · ' : '') + version;
    if (account) parts += (parts ? ' · ' : '') + account;
    if (info.limitResetsAt) parts += (parts ? ' · ' : '') + diagText.in(language, 'diag.engine.resetsAt', { time: time(info.limitResetsAt) });
    if (info.checkedAt) parts += (parts ? ' · ' : '') + diagText.in(language, 'diag.engine.checked', { time: time(info.checkedAt) });
    lines.line(diagText.in(language, 'diag.engine.line', { label, parts }));
    const windows = info.limits?.windows;
    if (windows?.length) {
      let list = '';
      for (const window of windows) {
        if (list) list += ' / ';
        list += windowLabel(window, language) + ' ' + window.usedPercent + '%';
        if (window.resetsAt) list += diagText.in(language, 'diag.engine.windowReset', { time: time(window.resetsAt) });
      }
      lines.line(diagText.in(language, 'diag.engine.limits', { list }));
    }
    if (info.limits?.error) lines.line({ text: info.limits.error, maximum: 300, prefix: diagText.in(language, 'diag.engine.limitError', { error: '' }) });
    if (info.detail) {
      // detailI18n omits searched locations. Localize and append them when available.
      let detail = wireLocal(info.detailI18n, info.detail, language);
      if (info.detailI18n && info.locate?.searchedI18n) {
        let separator = detail ? ' ' : '';
        for (const part of info.locate.searchedI18n) {
          const text = wireLocal(part, '', language);
          if (!text) continue;
          detail += separator + text;
          separator = ', ';
        }
      }
      lines.line({ text: detail, maximum: 400, prefix: diagText.in(language, 'diag.engine.detail', { detail: '' }) });
    }
  }
  if (!engines.length) lines.line(word(language, 'diag.engine.empty'));
}

function storageLines(storage: DiagnosticsInput['storage'], language: UiLanguage, lines: DocumentParts) {
  const locale = uiLocale(language);
  lines.line(diagText.in(language, 'diag.storage.dir', { path: storage.dataDir }));
  lines.line(diagText.in(language, 'diag.storage.format', { version: storage.version, size: size(storage.bytes), wal: size(storage.walBytes), check: storage.check }));
  lines.line(diagText.in(language, 'diag.storage.counts', { sessions: storage.sessions.toLocaleString(locale), turns: storage.turns.toLocaleString(locale),
      folders: storage.folders, queued: storage.queued, held: storage.held, pending: storage.pendingResults }));
  lines.line(storage.storageError ? { text: storage.storageError, maximum: 400, prefix: diagText.in(language, 'diag.storage.error', { error: '' }) }
      : diagText.in(language, 'diag.storage.error', { error: word(language, 'diag.none') }));
  lines.line(diagText.in(language, 'diag.storage.statuses', { list: counts(storage.statuses, STATUS, language) }));
  lines.line(diagText.in(language, 'diag.storage.failureKinds', { list: counts(storage.failureKinds, FAILURE, language) }));
}

// Separate short strings with NUL and otherwise send arrays. The numeric buffer holds only totals, app error counts and field types.
let spare: Float64Array | undefined;
let sparePieces: string[] | undefined;

function maskFields(values: string[]) {
  for (let i = 0; i < values.length; i++) values[i] = redactProviderKeys(values[i]);
  return values;
}

type DeferredLine = string | { text: string; maximum: number; prefix: string };

class DocumentParts implements FailureWriter {
  private data: Float64Array;
  private readonly pieces: string[];
  private used: number;
  private packed = true;
  private plain = false;
  private piece = '';
  private split = false;
  private lastAt?: string;
  private stamp = '';
  private hasFailure = false;

  private readonly rows: number;
  private readonly layout: SectionLayout;

  constructor(rows: number, layout: SectionLayout) {
    this.rows = rows;
    this.layout = layout;
    this.used = 3 + rows * 4;
    this.data = spare && spare.length >= this.used ? spare : new Float64Array(this.used + 32);
    this.pieces = sparePieces ?? [];
    spare = undefined;
    sparePieces = undefined;
    for (let i = 0; i < rows * 4; i++) this.data[3 + i] = appCounts[i];
  }

  add(value: string, mode = 0) {
    // Send consecutive unredacted lines together. Native code also joins them only with newlines.
    if (mode === 0 && this.plain && !value.includes('\0')) {
      this.pieces[this.pieces.length - 1] += '\n' + value;
      return;
    }
    this.plain = mode === 0;
    if (this.used === this.data.length) {
      const larger = new Float64Array(this.used * 2);
      larger.set(this.data);
      this.data = larger;
    }
    // Preserve array boundaries for NUL-containing values and long inputs to avoid large intermediate strings.
    if (this.packed && (value.length > 2048 || value.includes('\0'))) this.packed = false;
    this.pieces.push(value);
    this.data[this.used++] = mode;
  }

  beginSection(label: string) {
    this.piece = '## ' + label + '\n';
    this.split = false;
  }

  line(line: DeferredLine) {
    if (typeof line === 'string') {
      this.piece += '\n' + line;
      return;
    }
    this.split = true;
    this.add(this.piece + '\n' + line.prefix, 7);
    this.add(line.text, -line.maximum);
    this.piece = '';
  }

  endSection(mode: number) {
    this.add(this.piece + '\n', this.split ? mode + 7 : mode);
  }

  failure(at: string, what: DiagnosticsFailure['what'], source: string | null, model: string | undefined,
    status: string, kind?: string, error?: string) {
    this.hasFailure = true;
    if (at !== this.lastAt) {
      this.lastAt = at;
      this.stamp = time(at);
    }
    const labels = this.layout.failure;
    this.add(labels.what[what], 10);
    this.add(this.stamp, 11);
    this.add(source ?? labels.shell, 11);
    this.add(model ?? '', 11);
    this.add(labels.status[status] ?? status, 11);
    this.add(kind ? labels.kind[kind] ?? kind : '', 11);
    if (error) this.add(error, 3);
  }

  failures(input: DiagnosticsInput) {
    const labels = this.layout.failure;
    this.add(labels.note);
    const failures = input.failures;
    if (typeof failures === 'function') failures.call(input, this);
    else for (const item of failures) {
      this.failure(item.at, item.what, item.source, item.model, item.status, item.kind, item.error);
    }
    if (!this.hasFailure) this.add(labels.empty);
  }

  finish(now: Date, sections: DiagnosticsSection[]) {
    this.add(this.layout.head, 6);
    this.add(time(now), 11);
    this.add(offset(now), 11);
    const data = this.data;
    const parts = this.packed ? this.pieces.join('\0') : this.pieces;
    const text = processes().diagnosticBatch(parts, this.rows, homedir(), this.layout.language, data,
      redactedValueCount() ? maskFields : undefined);
    const redactions = { secrets: data[0], emails: data[1], paths: data[2] };
    if (data.length <= 4096) spare = data;
    if (this.pieces.length <= 2048) {
      this.pieces.length = 0;
      sparePieces = this.pieces;
    }
    return { text, redactions, sections };
  }
}

function appendErrorLines(lines: DocumentParts, language: UiLanguage): void {
  lines.add(word(language, 'diag.errors.note'));
  lines.add('');
  if (!appErrors.length) lines.add(word(language, 'diag.errors.empty'));
  let lastMinute: number | undefined;
  let stamp = '';
  for (let i = 0; i < appErrors.length; i++) {
    const index = (appNext + 49 - i) % 50;
    const item = appErrors[index];
    const minute = Math.floor(item.at / 60_000);
    if (minute !== lastMinute) {
      lastMinute = minute;
      stamp = time(new Date(item.at));
    }
    const length = appCounts[index * 4 + 3];
    const kind = item.text.slice(0, length) || word(language, 'diag.errors.unknownKind');
    const message = item.text.slice(length);
    lines.add(`- ${stamp} · ${kind}`);
    lines.add(message, 5);
  }
}

function settingLines(settings: DiagnosticsInput['settings'], language: UiLanguage, lines: DocumentParts) {
  const onOff = (value: boolean) => word(language, value ? 'diag.on' : 'diag.off');
  lines.line(diagText.in(language, 'diag.settings.newChat', { value: settings.newChat }));
  lines.line(diagText.in(language, 'diag.settings.autoCompact', { value: settings.autoCompact === null ? word(language, 'diag.settings.autoCompactOff') : diagText.in(language, 'diag.settings.autoCompactTokens', { value: settings.autoCompact.toLocaleString('en-US') }) }));
  lines.line(diagText.in(language, 'diag.settings.delegation', { value: onOff(settings.delegation) }));
  lines.line(diagText.in(language, 'diag.settings.claudeMcp', { value: onOff(settings.claudeUserMcp) }));
  if (settings.mcp) lines.line(diagText.in(language, 'diag.settings.mcp', { servers: settings.mcp.servers, enabled: settings.mcp.enabled, codex: onOff(settings.mcp.codexUserMcp) }));
  lines.line(diagText.in(language, 'diag.settings.notifications', { value: onOff(settings.notifications) }));
}

/** Recent logs were redacted at write time. Redact again when composing the full report. */
function logLines(log: DiagnosticsInput['log'], language: UiLanguage, lines: DocumentParts) {
  let files = '';
  for (const file of log.files) {
    if (files) files += ', ';
    files += file.name + '(' + size(file.bytes) + ')';
  }
  lines.line(diagText.in(language, 'diag.log.dir', { path: log.directory }));
  lines.line(diagText.in(language, 'diag.log.files', { files: files || word(language, 'diag.log.filesNone') }));
  if (log.error) lines.line({ text: log.error, maximum: 300, prefix: diagText.in(language, 'diag.log.readError', { error: '' }) });
  lines.line(diagText.in(language, 'diag.log.tail', { count: log.lines.length }));
  if (!log.lines.length) return;
  lines.line('');
  lines.line('````text');
  for (const line of log.lines) {
    lines.line(line.length > 500 ? `${line.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '')}…` : line);
  }
  lines.line('````');
}

function workspaceLines(workspace: DiagnosticsInput['workspace'], language: UiLanguage, lines: DocumentParts) {
  lines.line(diagText.in(language, 'diag.workspace.current', { path: workspace.path ?? word(language, 'diag.workspace.unset') }));
  if (workspace.pendingPath && workspace.pendingPath !== workspace.path) lines.line(diagText.in(language, 'diag.workspace.pending', { path: workspace.pendingPath }));
}

/**
 * Redact potential secrets, emails and user directory paths in that order and count each category.
 * Automatic redaction is imperfect. Prompt manual review in the UI and report header. Markers stay fixed across languages.
 */
export function redact(text: string, home = homedir()): { text: string; redactions: Redactions } {
  const { text: masked, secrets, emails, paths } = processes().redactFailure(text, home, false, 0, 0, 0);
  return { text: masked, redactions: { secrets, emails, paths } };
}

/** Diagnostic section name keys. UI selector labels use UI dictionary keys. */
const SECTION_LABELS: Readonly<Record<DiagnosticsSection, DiagKey>> = {
  app: 'diag.section.app', engines: 'diag.section.engines', storage: 'diag.section.storage', failures: 'diag.section.failures',
  errors: 'diag.section.errors', settings: 'diag.section.settings', workspace: 'diag.section.workspace', log: 'diag.section.log',
};

const SECTION_LINES: Readonly<Record<Exclude<DiagnosticsSection, 'errors' | 'failures'>, (input: DiagnosticsInput, language: UiLanguage, lines: DocumentParts) => void>> = {
  app: (input, language, lines) => appLines(input.app, language, lines),
  engines: (input, language, lines) => engineLines(input.engines, language, lines),
  storage: (input, language, lines) => storageLines(input.storage, language, lines),
  settings: (input, language, lines) => settingLines(input.settings, language, lines),
  workspace: (input, language, lines) => workspaceLines(input.workspace, language, lines),
  log: (input, language, lines) => logLines(input.log, language, lines),
};

/** Build diagnostics from selected sections. Compute the header redaction count after redacting the body. */
export function diagnosticsText(input: DiagnosticsInput, language: UiLanguage): { text: string; redactions: Redactions } {
  const { text, redactions } = buildDiagnosticsText(input.sections, language, input);
  return { text, redactions };
}

export function buildDiagnosticsText(selected: readonly unknown[], language: UiLanguage,
  source: DiagnosticsInput | ((sections: DiagnosticsSection[], language: UiLanguage) => DiagnosticsInput)) {
  const direct = typeof source !== 'function';
  const layout = sectionLayout(sectionMask(selected, direct), language);
  const sections = layout.sections.slice();
  const input = direct ? source : source(sections, language);
  return prepareDocument(layout, language, input, sections);
}

function failureLabels(language: UiLanguage) {
  const translate = (keys: Record<string, DiagKey>): Record<string, string> => {
    const labels = Object.create(null);
    for (const key of Object.keys(keys)) labels[key] = word(language, keys[key]);
    return labels;
  };
  return {
    what: translate(WHAT), status: translate(STATUS), kind: translate(FAILURE),
    shell: word(language, 'diag.source.shell'), note: word(language, 'diag.failures.note') + '\n',
    empty: word(language, 'diag.failures.empty'),
  };
}

// Reuse only fixed translations for identical selections and language. Read diagnostic data and time anew.
interface SectionLayout {
  mask: number;
  language: UiLanguage;
  sections: DiagnosticsSection[];
  labels: string[];
  head: string;
  failure: ReturnType<typeof failureLabels>;
}

let lastLayout: SectionLayout | undefined;
let lastSelected: { ids: unknown[]; direct: boolean; mask: number } | undefined;

function sectionMask(selected: readonly unknown[], direct: boolean): number {
  const last = lastSelected;
  if (last?.direct === direct && last.ids.length === selected.length && last.ids.every((id, i) => id === selected[i])) return last.mask;
  const mask = processes().diagnosticSections(selected, direct);
  if (mask < 0) throw new WireError(wire('wireWork.export.sectionsAgain'));
  // Discard sparse slots because they read like explicit undefined values but affect decisions differently.
  if (!selected.includes(undefined)) lastSelected = { ids: selected.slice(), direct, mask };
  return mask;
}

function sectionLayout(mask: number, language: UiLanguage): SectionLayout {
  if (lastLayout?.mask === mask && lastLayout.language === language) return lastLayout;
  const sections: DiagnosticsSection[] = [];
  const labels: string[] = [];
  let chosen = '';
  let left = '';
  for (let index = 0; index < DIAGNOSTICS_SECTIONS.length; index++) {
    const { id } = DIAGNOSTICS_SECTIONS[index];
    const label = word(language, SECTION_LABELS[id]);
    if (!(mask & (1 << index))) {
      left += (left ? ', ' : '') + label;
      continue;
    }
    chosen += (chosen ? ', ' : '') + label;
    sections.push(id);
    labels.push(label);
  }
  const title = word(language, 'diag.title') + '\n\n';
  const tail = '\n' + diagText.in(language, 'diag.head.included', { list: chosen || word(language, 'diag.none') }) + '\n'
    + diagText.in(language, 'diag.head.excluded', { left: left ? diagText.in(language, 'diag.head.excludedLeft', { list: left }) : '' }) + '\n'
    + diagText.in(language, 'diag.head.redacted', { secrets: '\x01', emails: '\x02', paths: '\x03' }) + '\n'
    + word(language, 'diag.head.noSend');
  const head = title + diagText.in(language, 'diag.head.made', { time: '\x04', offset: '\x05' }) + tail;
  const failure = lastLayout?.language === language ? lastLayout.failure : failureLabels(language);
  return lastLayout = { mask, language, sections, labels, head, failure };
}

function prepareDocument(layout: SectionLayout, language: UiLanguage, input: DiagnosticsInput, sections: DiagnosticsSection[]) {
  const rows = layout.sections.includes('errors') ? appErrors.length : 0;
  const parts = new DocumentParts(rows, layout);
  for (let i = 0; i < layout.sections.length; i++) {
    const id = layout.sections[i];
    const label = layout.labels[i];
    // Use counts recorded with app errors. Redact the first line of raw failures before truncation.
    if (id === 'errors' || id === 'failures') {
      parts.add('## ' + label + '\n');
      if (id === 'errors') appendErrorLines(parts, language);
      else parts.failures(input);
      parts.add('');
    } else {
      parts.beginSection(label);
      SECTION_LINES[id](input, language, parts);
      parts.endSection(id === 'log' ? 2 : 1);
    }
  }
  return parts.finish(input.now, sections);
}
