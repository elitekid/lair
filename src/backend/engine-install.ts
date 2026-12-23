// Download and run the official installer in separate steps with user privileges.
// Avoid pipes. Capture descendants in a process group on macOS or via a supervisor in a dedicated Windows job object.
// runEngineUpdate takes one execution plan through the same steps.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32, posix } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { ENGINE_LABELS, type EngineId, type EngineInstallPhase } from '../shared/contracts';
import { logLine } from './app-log';
import { systemPowerShellPath, windowsSystemRoot } from './windows-system';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import { ENGINE_COMMANDS } from '../shared/engine-command-data';

const LIMIT_MS = 10 * 60 * 1000;
const STRIP = ['CODEX_INSTALL_DIR', 'CODEX_HOME', 'GROK_BIN_DIR', 'GROK_HOME'];

const SOURCES: Record<'claude' | 'codex' | 'grok' | 'kiro' | 'agy' | 'cursor', { sh: string; ps1: string; shell: string }> = {
  cursor: { sh: 'https://cursor.com/install', ps1: 'https://cursor.com/install?win32=true', shell: '/bin/bash' },
  claude: { sh: 'https://claude.ai/install.sh', ps1: 'https://claude.ai/install.ps1', shell: '/bin/bash' },
  grok: { sh: 'https://x.ai/cli/install.sh', ps1: 'https://x.ai/cli/install.ps1', shell: '/bin/bash' },
  agy: { sh: 'https://antigravity.google/cli/install.sh', ps1: 'https://antigravity.google/cli/install.ps1', shell: '/bin/bash' },
  kiro: { sh: 'https://cli.kiro.dev/install', ps1: 'https://cli.kiro.dev/install.ps1', shell: '/bin/bash' },
  codex: { sh: 'https://chatgpt.com/codex/install.sh', ps1: 'https://chatgpt.com/codex/install.ps1', shell: '/bin/sh' },
};

/** Truncation notice appended to output. Send wireSetup.install.outputOmitted via tailNoteI18n for localization. */
export const OUTPUT_OMITTED_NOTE = '\n…(일부 출력 생략)';
/** If job creation fails, terminate only the parent tree. Children cannot be tracked once the parent exits. Send wireSetup.install.jobFallback via tailI18n. */
export const JOB_OBJECT_FALLBACK = '작업 개체를 만들지 못했어. 부모 나무 끝내기(taskkill /T /F)로 대신한다. 부모가 먼저 끝나면 남은 자식은 추적하지 못한다.';

const POLICY = /executionpolicy|running scripts is disabled|PSSecurityException|AppLocker|application control|WDAC|0x800704ec|blocked by your organization|schannel|SSL certificate problem|curl: \(60\)|curl: \(35\)|proxy authentication|407 Proxy|access is denied/i;
/** Execution policy blocked the supervisor itself. Distinguish this from download failure. */
const EXEC_POLICY = /executionpolicy|running scripts is disabled|PSSecurityException|cannot be loaded because running scripts|UnauthorizedAccess/i;
/** Keep cleanup pending while the group survives SIGKILL. After this limit, notify and keep watching with the lock held. */
const CLEANUP_CAP_MS = 30_000;
/** Maximum wait for stdout/stderr end or close in macOS runGrouped finish. */
const STREAM_END_WAIT_MS = 100;
/** Overall installer cleanup deadline on shutdown, ahead of the 25-second desktop close limit. */
export const SHUTDOWN_CLEANUP_MS = 8_000;
/** Read at most this many bytes from the current output file position. */
const OUTPUT_READ_BYTES = 8 * 1024;
/** Per-file byte budget for each pull or finish round, renewed on every call. */
const DRAIN_BYTES_PER_CALL = OUTPUT_READ_BYTES * 4;
/** Total byte limit for the finish drain. Append an omission notice to the tail if exceeded. */
const DRAIN_FINISH_MAX_BYTES = DRAIN_BYTES_PER_CALL * 64;
/** Display buffer limit in UTF-16 units. */
const DISPLAY_UTF16_MAX = 8000;
/** Strip leading decorations (U+2705, U+274C, U+26A0, U+2713, U+2714, U+2717, U+2718, U+2022, U+25CF, U+2728, U+1F680, U+1F389, U+1F4E6) only before space, tab or line end. */
const LINE_DECORATION = new Set([
  0x2705, 0x274c, 0x26a0, 0x2713, 0x2714, 0x2717, 0x2718, 0x2022, 0x25cf, 0x2728, 0x1f680, 0x1f389, 0x1f4e6,
]);
/** Map 8-bit C1 controls to ESC forms (xterm/ECMA-48). Handle CSI (0x9b) separately in csi mode. */
const C1_KIND: Record<number, string> = { 0x9d: ']', 0x90: 'P', 0x9f: '_', 0x9e: '^', 0x98: 'X' };
/** Per-stream limit in UTF-16 units for decoded raw tails used in policy checks. */
const RAW_POLICY_MAX = 8000;
/** Four Windows stage files keyed by InstallOutput stream names. */
const STAGE_FILES: ReadonlyArray<{ suffix: string; key: string }> = [
  { suffix: 'download.out.txt', key: 'download.out' },
  { suffix: 'download.err.txt', key: 'download.err' },
  { suffix: 'execute.out.txt', key: 'execute.out' },
  { suffix: 'execute.err.txt', key: 'execute.err' },
];

interface InstallProc { engine: EngineId; jobId: string; pid: number; pgid: number }
const liveProcs: InstallProc[] = [];
/** Keep groups surviving the shutdown deadline locked here while processes remain. */
const leftoverGroups: InstallProc[] = [];
const abandonedJobs = new Set<string>();
const groupCleanup = new Map<number, Promise<void>>();
let shutdownAttempt: { at: number } | undefined;

/** Scope shutdown cleanup to this attempt, with a separate deadline per attempt. */
export function runInstallShutdown<T>(run: () => Promise<T>): Promise<T> {
  const attempt = { at: Date.now() };
  shutdownAttempt = attempt;
  return run().finally(() => {
    if (shutdownAttempt === attempt) shutdownAttempt = undefined;
  });
}

function shutdownExpired(): boolean {
  return shutdownAttempt !== undefined && Date.now() - shutdownAttempt.at >= SHUTDOWN_CLEANUP_MS;
}

function watchChild(engine: EngineId, jobId: string, child: ChildProcess): InstallProc | undefined {
  const pid = child.pid;
  if (!pid) return;
  const row: InstallProc = { engine, jobId, pid, pgid: pid };
  liveProcs.push(row);
  return row;
}

function dropWatch(row: InstallProc | undefined): void {
  if (!row) return;
  const index = liveProcs.indexOf(row);
  if (index >= 0) liveProcs.splice(index, 1);
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

function groupMembers(pgid: number): number[] {
  if (process.platform === 'win32') return pidAlive(pgid) ? [pgid] : [];
  try {
    const out = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,pgid='], { encoding: 'utf8', timeout: 1_000, maxBuffer: 4 * 1024 * 1024 });
    const ids: number[] = [];
    for (const line of out.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (match && Number(match[2]) === pgid) ids.push(Number(match[1]));
    }
    return ids.length ? ids : (groupAlive(pgid) ? [pgid] : []);
  } catch {
    return groupAlive(pgid) ? [pgid] : [];
  }
}

function procAlive(row: InstallProc): boolean {
  return process.platform === 'win32' ? pidAlive(row.pid) : groupAlive(row.pgid);
}

/** Remove vanished leftover entries and log one line without starting another timer. */
function pruneLeftover(engine?: EngineId): void {
  for (let index = leftoverGroups.length - 1; index >= 0; index -= 1) {
    const row = leftoverGroups[index];
    if (engine !== undefined && row.engine !== engine) continue;
    if (procAlive(row)) continue;
    installLog(row.engine, `leftover job ${row.jobId} pgid ${row.pgid} cleared`);
    leftoverGroups.splice(index, 1);
  }
}

/** True if this engine still has a live leftover installer group. */
export function engineHasLeftoverInstall(engine: EngineId): boolean {
  pruneLeftover(engine);
  return leftoverGroups.some(row => row.engine === engine);
}

/** Never record surviving processes as successfully cleaned up. Retain only PID, PGID and job ID in leftovers. */
function abandonProc(pid: number): void {
  const row = liveProcs.find(item => item.pid === pid || item.pgid === pid);
  if (!row) {
    const line = `engine-install unknown leftover pid ${pid} (tracking row missing)`;
    logLine('backend', line);
    return;
  }
  dropWatch(row);
  if (!procAlive(row)) return;
  const members = process.platform === 'win32' ? [row.pid] : groupMembers(row.pgid);
  installLog(row.engine, `leftover job ${row.jobId} pgid ${row.pgid} pid ${members.join(' ')}`);
  abandonedJobs.add(row.jobId);
  leftoverGroups.push(row);
}

export interface InstallResult {
  ok: boolean;
  kind: 'ok' | 'download' | 'execute' | 'timeout' | 'cancel';
  detail: string;
  /** Localization key and arguments for detail. The UI uses wireLocal. */
  detailI18n?: WireText;
  tail: string;
  jobFallback?: string;
  /** Raw output suffix for failure classification, combining stream tails. Keep it out of the UI. */
  raw?: string;
  /** Command for manual execution after errors such as permission failures. Keep separate from detail. */
  command?: string;
}

/** Single update plan shared by macOS, Linux, the Windows supervisor and the Windows fallback. */
export interface UpdatePlan {
  engine: EngineId;
  file: string;
  args: string[];
  /** Environment additions such as CODEX_NON_INTERACTIVE and GROK_CHANNEL. */
  env: Record<string, string>;
  /** Rerun the official Codex or Grok installer via the existing install flow, ignoring file and args. */
  installer: boolean;
  /** Copyable command for manual execution on failure. */
  command?: string;
}

export interface InstallHandle {
  cancel(): void;
  done: Promise<InstallResult>;
}

const NPM_INSTALL: Partial<Record<EngineId, string>> = { opencode: 'opencode-ai', qwen: '@qwen-code/qwen-code', gemini: '@google/gemini-cli', copilot: '@github/copilot' };
function installerSource(engine: EngineId): typeof SOURCES[keyof typeof SOURCES] {
  if (!(engine in SOURCES)) throw new WireError(wire('wireEngine.install.useNpm'), '이 엔진은 npm 설치 명령을 사용하세요.');
  return SOURCES[engine as keyof typeof SOURCES];
}
export function manualInstallCommand(engine: EngineId): string {
  if (!NPM_INSTALL[engine]) installerSource(engine);
  const install = ENGINE_COMMANDS[engine].install;
  return process.platform === 'win32' ? install.windows : install.unix;
}

function installLog(engine: EngineId, text: string): void {
  const line = `engine-install ${engine} ${text}`;
  logLine('backend', line);
}

interface AnsState { mode: 'plain' | 'esc' | 'csi' | 'str'; kind?: string; stEsc: boolean; escInt: boolean }

function freshAnsState(): AnsState {
  return { mode: 'plain', stEsc: false, escInt: false };
}

function resetAns(state: AnsState): void {
  state.mode = 'plain';
  state.kind = undefined;
  state.stEsc = false;
  state.escInt = false;
}

function charStep(data: string, index: number): number {
  const code = data.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < data.length) {
    const low = data.charCodeAt(index + 1);
    if (low >= 0xdc00 && low <= 0xdfff) return 2;
  }
  return 1;
}

/** ESC plus backslash (ST) ends OSC/DCS/SOS/PM/APC. Carry a trailing ESC into the next chunk via stEsc. */
function tryStEnd(state: AnsState, data: string, index: number): number | null {
  if (data.charCodeAt(index) !== 0x1b) return null;
  if (index + 1 < data.length) {
    if (data[index + 1] === '\\') { resetAns(state); return index + 2; }
    return index + 1;
  }
  state.stEsc = true;
  return index + 1;
}

/** Strip CSI, OSC (BEL/ST), DCS/SOS/PM/APC and C0/C1/DEL, preserving only tab, LF and CR among controls. Handle CR in applyCrLf. */
function plainFromAnsi(state: AnsState, data: string): string {
  let out = '';
  for (let index = 0; index < data.length; ) {
    if (state.stEsc) {
      state.stEsc = false;
      if (data.charCodeAt(index) === 0x5c) { resetAns(state); index += 1; continue; }
    }
    const code = data.charCodeAt(index);
    const step = charStep(data, index);
    const ch = step === 2 ? data.slice(index, index + 2) : data[index];
    if (state.mode === 'plain') {
      if (code === 0x1b && step === 1) { state.mode = 'esc'; index += 1; continue; }
      if (code === 0x9b && step === 1) { state.mode = 'csi'; index += 1; continue; }
      const eight = C1_KIND[code];
      if (eight && step === 1) { state.mode = 'str'; state.kind = eight; index += 1; continue; }
      if (code === 0x09 || code === 0x0a || code === 0x0d) { out += ch; index += step; continue; }
      if (code >= 0xdc00 && code <= 0xdfff) { index += step; continue; }
      if (code >= 0xd800 && code <= 0xdbff) {
        if (step === 2) { out += ch; index += 2; continue; }
        index += 1;
        continue;
      }
      if (code < 0x20 || code === 0x7f || (step === 1 && code >= 0x80 && code <= 0x9f)) { index += step; continue; }
      out += ch;
      index += step;
      continue;
    }
    if (state.mode === 'esc') {
      if (code >= 0x20 && code <= 0x2f) { state.escInt = true; index += step; continue; }
      if (!state.escInt) {
        if (ch === '[') { state.mode = 'csi'; index += step; continue; }
        if (ch === ']') { state.mode = 'str'; state.kind = ']'; index += step; continue; }
        if ('PX^_'.includes(ch)) { state.mode = 'str'; state.kind = ch; index += step; continue; }
      }
      if (code >= 0x30 && code <= 0x7e) { resetAns(state); index += step; continue; }
      resetAns(state);
      continue;
    }
    if (state.mode === 'csi') {
      if (code >= 0x40 && code <= 0x7e) resetAns(state);
      index += step;
      continue;
    }
    if (code === 0x07 || code === 0x9c) { resetAns(state); index += step; continue; }
    const st = tryStEnd(state, data, index);
    if (st !== null) { index = st; continue; }
    index += step;
  }
  return out;
}

/** Convert CR to LF and skip just one immediately following LF to collapse CRLF. */
function applyCrLf(skipLf: boolean, text: string): { text: string; skipLf: boolean } {
  let out = '';
  let skip = skipLf;
  for (let index = 0; index < text.length; ) {
    const code = text.charCodeAt(index);
    const step = charStep(text, index);
    const ch = step === 2 ? text.slice(index, index + 2) : text[index];
    if (skip) {
      skip = false;
      if (code === 0x0a) { index += step; continue; }
    }
    if (code === 0x0d) {
      out += '\n';
      skip = true;
      index += step;
      continue;
    }
    out += ch;
    index += step;
  }
  return { text: out, skipLf: skip };
}

/** Strip standalone decorations after leading indentation only before space, tab or line end. */
function stripOneDecorationLine(line: string): string {
  let index = 0;
  while (index < line.length && (line[index] === ' ' || line[index] === '\t')) index += 1;
  const cp = line.codePointAt(index);
  if (cp === undefined || !LINE_DECORATION.has(cp)) return line;
  let end = index + (cp > 0xffff ? 2 : 1);
  const after = line[end];
  if (after !== undefined && after !== ' ' && after !== '\t') return line;
  while (end < line.length && (line[end] === ' ' || line[end] === '\t')) end += 1;
  return line.slice(0, index) + line.slice(end);
}

function trimUtf16Safe(text: string): string {
  if (text.length <= DISPLAY_UTF16_MAX) return text;
  let start = text.length - DISPLAY_UTF16_MAX;
  const lead = text.charCodeAt(start);
  if (lead >= 0xdc00 && lead <= 0xdfff) start += 1;
  return text.slice(start);
}

function boundedTail(current: string, piece: string): string {
  if (!piece) return current;
  const merged = current + piece;
  if (merged.length <= RAW_POLICY_MAX) return merged;
  let start = merged.length - RAW_POLICY_MAX;
  const lead = merged.charCodeAt(start);
  if (lead >= 0xdc00 && lead <= 0xdfff) start += 1;
  return merged.slice(start);
}

function lastLines(text: string, count = 8): string {
  const lines = text.split('\n');
  let end = lines.length;
  while (end > 0 && lines[end - 1] === '') end -= 1;
  return lines.slice(Math.max(0, end - count), end).join('\n');
}

/** Apply the same ANSI, CRLF and decoration rules to one-off inputs such as exception messages without streaming. */
function sanitizeDisplayText(text: string): string {
  const state = freshAnsState();
  const cr = applyCrLf(false, plainFromAnsi(state, text));
  const lines = cr.text.split('\n');
  const body = lines.slice(0, Math.max(0, lines.length - 1)).map(stripOneDecorationLine).join('\n');
  const pending = lines.length ? stripOneDecorationLine(lines[lines.length - 1]) : '';
  const merged = lines.length > 1 ? `${body}\n${pending}` : pending;
  return trimUtf16Safe(merged);
}

interface StreamRow {
  decoder: StringDecoder;
  ansi: AnsState;
  skipLf: boolean;
  linePending: string;
  /** False when truncation (e.g. at 8000 characters) or similar leaves the line start uncertain. */
  lineStartKnown: boolean;
  rawTail: string;
}

/** Collect plain display text with per-stream StringDecoder, ANSI, CRLF and line state. */
class InstallOutput {
  private readonly streams = new Map<string, StreamRow>();
  private buffer = '';
  private activeKey?: string;

  private slot(key: string): StreamRow {
    let row = this.streams.get(key);
    if (!row) {
      row = {
        decoder: new StringDecoder('utf8'),
        ansi: freshAnsState(),
        skipLf: false,
        linePending: '',
        lineStartKnown: true,
        rawTail: '',
      };
      this.streams.set(key, row);
    }
    return row;
  }

  /** Discard pending data on replacement or reset to avoid merging it with the new file. */
  resetStream(key: string): void {
    const row = this.streams.get(key);
    if (row) this.finalizePendingRow(row, true);
    this.streams.delete(key);
    if (this.activeKey === key) this.activeKey = undefined;
  }

  private finalizePendingRow(row: StreamRow, discard: boolean): void {
    if (!row.linePending) {
      if (discard) row.lineStartKnown = true;
      return;
    }
    if (discard) {
      row.linePending = '';
      row.lineStartKnown = true;
      return;
    }
    this.buffer = trimUtf16Safe(this.buffer + row.linePending + '\n');
    row.linePending = '';
    row.lineStartKnown = false;
  }

  private ensureActive(key: string): void {
    if (this.activeKey === key) return;
    if (this.activeKey) {
      const prev = this.streams.get(this.activeKey);
      if (prev) this.finalizePendingRow(prev, false);
    }
    this.activeKey = key;
  }

  private feedPlain(row: StreamRow, plain: string): void {
    if (!plain) return;
    row.linePending += plain;
    if (row.linePending.length > DISPLAY_UTF16_MAX) {
      row.linePending = trimUtf16Safe(row.linePending);
      row.lineStartKnown = false;
    }
    const lines = row.linePending.split('\n');
    row.linePending = lines.pop() ?? '';
    let known = row.lineStartKnown;
    for (const line of lines) {
      const text = known ? stripOneDecorationLine(line) : line;
      this.buffer = trimUtf16Safe(this.buffer + text + '\n');
      known = true;
    }
    if (lines.length > 0) row.lineStartKnown = true;
  }

  pushBytes(key: string, chunk: Buffer): void {
    if (!chunk.length) return;
    this.ensureActive(key);
    const row = this.slot(key);
    const piece = row.decoder.write(chunk);
    if (!piece) return;
    row.rawTail = boundedTail(row.rawTail, piece);
    const ansi = plainFromAnsi(row.ansi, piece);
    const cr = applyCrLf(row.skipLf, ansi);
    row.skipLf = cr.skipLf;
    this.feedPlain(row, cr.text);
  }

  flushDecoders(): void {
    for (const row of this.streams.values()) {
      const rest = row.decoder.end();
      if (!rest) continue;
      row.rawTail = boundedTail(row.rawTail, rest);
      const ansi = plainFromAnsi(row.ansi, rest);
      const cr = applyCrLf(row.skipLf, ansi);
      row.skipLf = cr.skipLf;
      this.feedPlain(row, cr.text);
    }
  }

  rawTails(): ReadonlyMap<string, string> {
    return new Map([...this.streams.entries()].map(([key, row]) => [key, row.rawTail]));
  }

  tail(count = 8): string {
    let pending = '';
    if (this.activeKey) {
      const row = this.streams.get(this.activeKey);
      if (row?.linePending) pending = row.lineStartKnown ? stripOneDecorationLine(row.linePending) : row.linePending;
    }
    return trimUtf16Safe(lastLines(this.buffer + pending, count));
  }
}

interface OutputSnap { tail: string; rawTails: ReadonlyMap<string, string> }

function buildSnap(output: InstallOutput, omission = false): OutputSnap {
  let tail = output.tail();
  if (omission) {
    const note = OUTPUT_OMITTED_NOTE;
    const merged = tail + note;
    tail = merged.length <= DISPLAY_UTF16_MAX ? merged : trimUtf16Safe(merged);
  }
  return { tail, rawTails: output.rawTails() };
}

function snapOutput(output: InstallOutput, omission = false): OutputSnap {
  output.flushDecoders();
  return buildSnap(output, omission);
}

function policySuffix(tails: ReadonlyMap<string, string>, engine: EngineId): string {
  for (const text of tails.values()) {
    if (POLICY.test(text)) return ` 회사 컴퓨터면 관리자가 허용한 설치 방법을 써 줘. 직접 설치: ${manualInstallCommand(engine)}`;
  }
  return '';
}

/** Manual install command only for corporate policy blocks, using the same check as policySuffix. */
function policyCommand(tails: ReadonlyMap<string, string>, engine: EngineId): string | undefined {
  for (const text of tails.values()) if (POLICY.test(text)) return manualInstallCommand(engine);
  return undefined;
}

function execPolicyHit(tails: ReadonlyMap<string, string>): boolean {
  for (const text of tails.values()) if (EXEC_POLICY.test(text)) return true;
  return false;
}

function detailOf(engine: EngineId, kind: InstallResult['kind'], snap: OutputSnap, fallbackLine?: string): { detail: string; detailI18n?: WireText } {
  const clean = snap.tail;
  const head = kind === 'download' ? '받기 실패.'
    : kind === 'execute' ? '실행 실패.'
      : kind === 'timeout' ? '설치가 10분을 넘겼어.'
        : kind === 'cancel' ? '설치를 취소했어.'
          : '';
  let body = '';
  if (kind === 'cancel') body = head;
  else if (kind === 'execute') {
    const lines = lastLines(clean, 3);
    body = lines ? `${head}\n${lines}` : head;
  } else {
    const line = lastLines(clean, 1) || fallbackLine || '';
    body = head ? `${head}${line ? ` ${line}` : ''}` : '';
  }
  const command = policyCommand(snap.rawTails, engine);
  const detail = `${body}${policySuffix(snap.rawTails, engine)}`;
  if (kind === 'ok') return { detail };
  if (kind === 'cancel') return { detail, detailI18n: command ? wire('wireEngine.install.fail.cancelPolicy', { command }) : wire('wireEngine.install.fail.cancel') };
  const extra = kind === 'execute' ? lastLines(clean, 3) : lastLines(clean, 1) || fallbackLine || '';
  if (kind === 'execute') {
    const lines = extra ? `\n${extra}` : '';
    return { detail, detailI18n: command ? wire('wireEngine.install.fail.executePolicy', { lines, command }) : wire('wireEngine.install.fail.execute', { lines }) };
  }
  const line = extra ? ` ${extra}` : '';
  if (kind === 'timeout') return { detail, detailI18n: command ? wire('wireEngine.install.fail.timeoutPolicy', { line, command }) : wire('wireEngine.install.fail.timeout', { line }) };
  if (kind === 'download' && !lastLines(clean, 1) && fallbackLine) return { detail, detailI18n: command ? wire('wireEngine.install.fail.downloadCurlPolicy', { command }) : wire('wireEngine.install.fail.downloadCurl') };
  return { detail, detailI18n: command ? wire('wireEngine.install.fail.downloadPolicy', { line, command }) : wire('wireEngine.install.fail.download', { line }) };
}

function installerEnv(engine: EngineId, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (STRIP.some(name => name.toUpperCase() === key.toUpperCase())) delete env[key];
  }
  if (engine === 'codex' && process.platform !== 'win32') env.CODEX_NON_INTERACTIVE = '1';
  // Overlay plan variables on the installer environment (CODEX_NON_INTERACTIVE and GROK_CHANNEL for official reruns).
  Object.assign(env, extra);
  return env;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolvePromise => { setTimeout(resolvePromise, ms).unref(); });
}

function streamSettled(stream: ChildProcess['stdout']): Promise<void> {
  if (!stream) return Promise.resolve();
  if (stream.readableEnded || stream.destroyed) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      stream.removeListener('end', done);
      stream.removeListener('close', done);
      stream.removeListener('error', done);
      resolve();
    };
    stream.once('end', done);
    stream.once('close', done);
    stream.once('error', done);
  });
}

function groupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); } catch { /* Group gone. */ }
}

/** Share one cleanup promise per group between the timer and close wait. */
function cleanupGroup(pid: number, onStuck: () => void): Promise<void> {
  const existing = groupCleanup.get(pid);
  if (existing) return existing;
  const promise = killGroup(pid, onStuck).finally(() => { groupCleanup.delete(pid); });
  groupCleanup.set(pid, promise);
  return promise;
}

/**
 * Wait for the group to disappear. Ordinary cancellation keeps watching with the lock held even after SIGKILL.
 * On shutdown, return within SHUTDOWN_CLEANUP_MS after recording any survivors.
 */
async function killGroup(pid: number, onStuck: () => void): Promise<void> {
  if (!groupAlive(pid)) return;
  const giveUp = async (): Promise<boolean> => {
    signalGroup(pid, 'SIGKILL');
    await delay(200);
    if (!groupAlive(pid)) return true;
    abandonProc(pid);
    return false;
  };
  if (shutdownExpired()) { await giveUp(); return; }
  signalGroup(pid, 'SIGTERM');
  const termEnd = Date.now() + 5_000;
  while (Date.now() < termEnd) {
    if (!groupAlive(pid)) return;
    if (shutdownExpired()) { await giveUp(); return; }
    await delay(200);
  }
  if (!groupAlive(pid)) return;
  signalGroup(pid, 'SIGKILL');
  if (shutdownExpired()) { await giveUp(); return; }
  const start = Date.now();
  let noted = false;
  while (groupAlive(pid)) {
    if (shutdownExpired()) {
      await delay(200);
      if (!groupAlive(pid)) return;
      abandonProc(pid);
      return;
    }
    if (!noted && Date.now() - start >= CLEANUP_CAP_MS) {
      noted = true;
      onStuck();
    }
    await delay(noted ? 1_000 : 200);
  }
}

function taskkillExe(): string {
  const root = windowsSystemRoot();
  return win32.join(root, 'System32', 'taskkill.exe');
}

/** Private temp directory for this installation. Remove only this directory when done. */
function jobDir(jobId: string): string {
  if (!/^[A-Za-z0-9-]{8,80}$/.test(jobId)) throw new WireError(wire('wireEngine.install.badJobId'), '설치 작업 번호가 올바르지 않아.');
  const dir = join(tmpdir(), 'lair-next-engine-install', jobId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

interface ChildEnd { code: number | null; why: 'ok' | 'timeout' | 'cancel' | 'error'; snap: OutputSnap }

/** Download or execute in a new macOS process group. Return what is needed to hold the lock until the group empties even after parent exit. */
function runGrouped(command: string, args: string[], env: NodeJS.ProcessEnv, onTail: (tail: string) => void,
  deadline: number, cancelled: () => boolean,   hold: { current?: ChildProcess }, onStuck: () => void,
  engine: EngineId, jobId: string): Promise<ChildEnd> {
  const child = spawn(command, args, {
    cwd: tmpdir(), env, detached: true, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  hold.current = child;
  const tracked = watchChild(engine, jobId, child);
  const output = new InstallOutput();
  const emit = () => { onTail(output.tail()); };
  const onStdout = (chunk: Buffer) => { output.pushBytes('stdout', chunk); emit(); };
  const onStderr = (chunk: Buffer) => { output.pushBytes('stderr', chunk); emit(); };
  child.stdout?.on('data', onStdout);
  child.stderr?.on('data', onStderr);
  return new Promise(resolvePromise => {
    let settled = false;
    let finalizing = false;
    let stopping = false;
    const detachOutput = () => {
      child.stdout?.removeListener('data', onStdout);
      child.stderr?.removeListener('data', onStderr);
    };
    const finish = async (value: Omit<ChildEnd, 'snap'>) => {
      if (settled || finalizing) return;
      finalizing = true;
      await Promise.race([
        Promise.all([streamSettled(child.stdout), streamSettled(child.stderr)]),
        delay(STREAM_END_WAIT_MS),
      ]);
      detachOutput();
      if (settled) return;
      settled = true;
      clearInterval(timer);
      dropWatch(tracked);
      resolvePromise({ ...value, snap: snapOutput(output) });
    };
    const timer = setInterval(() => {
      if (stopping || !child.pid) return;
      if (cancelled() || Date.now() >= deadline) {
        stopping = true;
        const why = cancelled() ? 'cancel' : 'timeout';
        void cleanupGroup(child.pid, onStuck).then(() => finish({ code: null, why }));
      }
    }, 200);
    child.once('error', () => { void finish({ code: null, why: 'error' }); });
    child.once('close', code => {
      if (stopping) return;
      if (cancelled() || Date.now() >= deadline) return;
      const pid = child.pid;
      if (!pid) { void finish({ code, why: 'ok' }); return; }
      void (async () => {
        while (Date.now() < deadline && !cancelled() && !shutdownExpired()) {
          if (!groupAlive(pid)) { void finish({ code, why: 'ok' }); return; }
          await delay(200);
        }
        await cleanupGroup(pid, onStuck);
        void finish({ code, why: cancelled() ? 'cancel' : 'timeout' });
      })();
    });
  });
}

function rawOf(snap: OutputSnap): string {
  return [...snap.rawTails.values()].join('\n');
}

async function runMac(engine: EngineId, jobId: string, dir: string, onPhase: (phase: EngineInstallPhase, tail: string) => void, deadline: number, cancelled: () => boolean, onStuck: () => void, extraEnv: Record<string, string> = {}): Promise<InstallResult> {
  const file = join(dir, 'install.sh');
  const source = installerSource(engine);
  const hold: { current?: ChildProcess } = {};
  let tail = '';
  const note = (text: string) => { tail = text; onPhase('receiving', tail); };
  try {
    onPhase('receiving', '');
    const received = await runGrouped('/usr/bin/curl', ['-fsSL', '--proto', '=https', source.sh, '-o', file], installerEnv(engine, extraEnv), note, deadline, cancelled, hold, onStuck, engine, jobId);
    tail = received.snap.tail;
    if (received.why === 'cancel' || received.why === 'timeout') return { ok: false, kind: received.why, ...detailOf(engine, received.why, received.snap), tail };
    let size = 0;
    try { size = statSync(file).size; } catch { size = 0; }
    if (received.code !== 0 || size < 1 || received.why === 'error') {
      return { ok: false, kind: 'download', ...detailOf(engine, 'download', received.snap, 'curl이 파일을 받지 못했어.'), tail };
    }
    onPhase('installing', tail);
    const ran = await runGrouped(source.shell, [file], installerEnv(engine, extraEnv), text => { tail = text; onPhase('installing', text); }, deadline, cancelled, hold, onStuck, engine, jobId);
    tail = ran.snap.tail || tail;
    if (ran.why === 'cancel' || ran.why === 'timeout') return { ok: false, kind: ran.why, ...detailOf(engine, ran.why, ran.snap), tail };
    if (ran.code !== 0 || ran.why === 'error') return { ok: false, kind: 'execute', ...detailOf(engine, 'execute', ran.snap), tail, raw: rawOf(ran.snap) };
    return { ok: true, kind: 'ok', detail: '', tail };
  } finally {
    try { rmSync(file, { force: true }); } catch { /* Already gone. */ }
  }
}

/** The supervisor creates and joins a job object before spawning the download or execution child. Save the parent exit code, wait until alone, then exit with that code. */
function watcherScript(plan = false): string {
  const head = [
    "$ErrorActionPreference = 'Continue'",
    "$status = $env:LAIR_INSTALL_STATUS",
    "function Write-Stage([string]$name) { Set-Content -LiteralPath $status -Value $name -Encoding ascii }",
    "$csharp = @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class LairJob {',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr info, uint length);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  public static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr info, uint length, out uint returned);',
    '  [DllImport("kernel32.dll")]',
    '  public static extern IntPtr GetCurrentProcess();',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct BasicLimit {',
    '    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;',
    '    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;',
    '    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;',
    '  }',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct IoCounters {',
    '    public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;',
    '    public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;',
    '  }',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct ExtendedLimit {',
    '    public BasicLimit BasicLimitInformation; public IoCounters IoInfo;',
    '    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;',
    '  }',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct Accounting {',
    '    public long TotalUserTime; public long TotalKernelTime; public long ThisPeriodTotalUserTime; public long ThisPeriodTotalKernelTime;',
    '    public uint TotalPageFaultCount; public uint TotalProcesses; public uint ActiveProcesses; public uint TotalTerminatedProcesses;',
    '  }',
    '  public static IntPtr Open() {',
    '    IntPtr job = CreateJobObject(IntPtr.Zero, null);',
    '    if (job == IntPtr.Zero) return IntPtr.Zero;',
    '    ExtendedLimit info = new ExtendedLimit();',
    '    info.BasicLimitInformation.LimitFlags = 0x2000;',
    '    int size = Marshal.SizeOf(info);',
    '    IntPtr ptr = Marshal.AllocHGlobal(size);',
    '    try {',
    '      Marshal.StructureToPtr(info, ptr, false);',
    '      if (!SetInformationJobObject(job, 9, ptr, (uint)size)) return IntPtr.Zero;',
    '    } finally { Marshal.FreeHGlobal(ptr); }',
    '    if (!AssignProcessToJobObject(job, GetCurrentProcess())) return IntPtr.Zero;',
    '    return job;',
    '  }',
    '  public static int ActiveCount(IntPtr job) {',
    '    int size = Marshal.SizeOf(typeof(Accounting));',
    '    IntPtr ptr = Marshal.AllocHGlobal(size);',
    '    try {',
    '      uint returned;',
    '      if (!QueryInformationJobObject(job, 1, ptr, (uint)size, out returned)) return -1;',
    '      Accounting row = (Accounting)Marshal.PtrToStructure(ptr, typeof(Accounting));',
    '      return (int)row.ActiveProcesses;',
    '    } finally { Marshal.FreeHGlobal(ptr); }',
    '  }',
    '}',
    "'@",
    '$job = [IntPtr]::Zero',
    'try {',
    '  Add-Type -TypeDefinition $csharp -ErrorAction Stop',
    '  $job = [LairJob]::Open()',
    '  if ($job -eq [IntPtr]::Zero) { throw "job" }',
    '} catch {',
    "  Write-Stage 'no-job'",
    '  exit 81',
    '}',
    'function Get-Active { return [LairJob]::ActiveCount($job) }',
    'function Wait-OnlySelf {',
    '  $deadline = [int64]$env:LAIR_INSTALL_DEADLINE',
    '  while ($true) {',
    '    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $deadline) { exit 99 }',
    '    $active = Get-Active',
    '    if ($active -eq 1) { return }',
    '    Start-Sleep -Milliseconds 300',
    '  }',
    '}',
    'function Invoke-Child([string]$command, [string]$stage) {',
    "  $ps = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'",
    "  $out = $env:LAIR_INSTALL_FILE + '.' + $stage + '.out.txt'",
    "  $err = $env:LAIR_INSTALL_FILE + '.' + $stage + '.err.txt'",
    "  $proc = Start-Process -FilePath $ps -ArgumentList @('-NoProfile','-NonInteractive','-Command',$command) -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err",
    '  if ($null -eq $proc -or $null -eq $proc.ExitCode) { return 1 }',
    '  return [int]$proc.ExitCode',
    '}',
  ];
  // Skip download for updates. Run only the plan via Start-Process during execution and propagate its exit code. Node quotes arguments and passes them through the environment.
  const planTail = [
    'function Invoke-Plan {',
    "  $out = $env:LAIR_INSTALL_FILE + '.execute.out.txt'",
    "  $err = $env:LAIR_INSTALL_FILE + '.execute.err.txt'",
    "  if ([string]::IsNullOrWhiteSpace($env:LAIR_PLAN_FILE)) { return 2 }",
    "  if ([string]::IsNullOrWhiteSpace($env:LAIR_PLAN_ARGS)) {",
    "    $proc = Start-Process -FilePath $env:LAIR_PLAN_FILE -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err",
    '  } else {',
    "    $proc = Start-Process -FilePath $env:LAIR_PLAN_FILE -ArgumentList $env:LAIR_PLAN_ARGS -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err",
    '  }',
    '  if ($null -eq $proc -or $null -eq $proc.ExitCode) { return 1 }',
    '  return [int]$proc.ExitCode',
    '}',
    "Write-Stage 'execute'",
    '$code = Invoke-Plan',
    'Wait-OnlySelf',
    'if ($null -eq $code) { exit 1 }',
    'exit $code',
  ];
  const installTail = [
    "$download = @'",
    "$ErrorActionPreference='Stop'; $url=$env:LAIR_INSTALL_URL; $file=$env:LAIR_INSTALL_FILE; if ([string]::IsNullOrWhiteSpace($url) -or [string]::IsNullOrWhiteSpace($file)) { exit 2 }; $body=Invoke-RestMethod -Uri $url; if ($null -eq $body) { exit 1 }; [System.IO.File]::WriteAllText($file, [string]$body); if (-not (Test-Path -LiteralPath $file) -or (Get-Item -LiteralPath $file).Length -lt 1) { exit 1 }",
    "'@",
    "$execute = @'",
    "$file=$env:LAIR_INSTALL_FILE; if ($env:LAIR_INSTALL_CODEX -eq '1') { $env:CODEX_NON_INTERACTIVE='1' }; $body=[System.IO.File]::ReadAllText($file); Invoke-Expression $body; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }",
    "'@",
    "Write-Stage 'download'",
    "$code = Invoke-Child $download 'download'",
    'Wait-OnlySelf',
    'if ($code -ne 0) { exit $code }',
    "Write-Stage 'execute'",
    "$code = Invoke-Child $execute 'execute'",
    'Wait-OnlySelf',
    'if ($null -eq $code) { exit 1 }',
    'exit $code',
  ];
  return [...head, ...(plan ? planTail : installTail)].join('\r\n');
}

function readStage(path: string): string {
  try { return readFileSync(path, 'utf8').trim(); } catch { return ''; }
}

/** Quote one Windows argument per MSVCRT rules, doubling backslashes before quotes and at the end. */
function quoteWinArg(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === '\\') { slashes += 1; continue; }
    if (ch === '"') { out += '\\'.repeat(slashes * 2 + 1) + '"'; slashes = 0; continue; }
    out += '\\'.repeat(slashes) + ch;
    slashes = 0;
  }
  return `${out}${'\\'.repeat(slashes * 2)}"`;
}

async function runWindows(engine: EngineId, jobId: string, dir: string, onPhase: (phase: EngineInstallPhase, tail: string) => void, deadline: number, cancelled: () => boolean,
  extraEnv: Record<string, string> = {}, plan?: UpdatePlan): Promise<InstallResult> {
  const file = win32.join(dir, 'install.ps1');
  const status = win32.join(dir, 'status.txt');
  // Overlay plan variables on the app environment. Official reruns use the existing installer environment with location variables removed.
  const env = plan ? mergePlanEnv(plan.env) : installerEnv(engine, extraEnv);
  env.LAIR_INSTALL_URL = plan ? '' : installerSource(engine).ps1;
  env.LAIR_INSTALL_FILE = file;
  env.LAIR_INSTALL_STATUS = status;
  env.LAIR_INSTALL_CODEX = engine === 'codex' ? '1' : '0';
  env.LAIR_INSTALL_DEADLINE = String(deadline);
  if (plan) {
    env.LAIR_PLAN_FILE = plan.file;
    env.LAIR_PLAN_ARGS = plan.args.map(quoteWinArg).join(' ');
  }
  onPhase(plan ? 'installing' : 'receiving', '');
  const watched = await runWatcher(env, onPhase, deadline, cancelled, engine, jobId, plan !== undefined);
  const stage = readStage(status);
  if (stage === 'no-job' || watched.code === 81) {
    installLog(engine, 'job-object unavailable');
    const fallback = await runWindowsFallback(engine, jobId, env, onPhase, deadline, cancelled, plan);
    return { ...fallback, jobFallback: JOB_OBJECT_FALLBACK, detail: fallback.ok ? fallback.detail : `${fallback.detail} ${JOB_OBJECT_FALLBACK}`, ...(fallback.ok ? {} : { detailI18n: undefined }) };
  }
  if (!stage && execPolicyHit(watched.snap.rawTails)) {
    installLog(engine, 'policy');
    const line = lastLines(watched.snap.tail, 1);
    const detail = `실행 정책이 감시 단계를 막았어.${line ? ` ${line}` : ''}${plan ? '' : policySuffix(watched.snap.rawTails, engine)}`;
    const command = plan ? undefined : policyCommand(watched.snap.rawTails, engine);
    const detailI18n = command ? wire('wireEngine.install.fail.watchBlockedPolicy', { line: line ? ` ${line}` : '', command }) : wire('wireEngine.install.fail.watchBlocked', { line: line ? ` ${line}` : '' });
    return { ok: false, kind: 'execute', detail, detailI18n, tail: watched.snap.tail };
  }
  return mapWindows(engine, watched, stage, plan !== undefined);
}

interface WinEnd { code: number | null; why: 'ok' | 'timeout' | 'cancel' | 'error'; snap: OutputSnap }

function encodeCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Pass supervisor code via -EncodedCommand instead of -File. Diagnose execution policy from output independently of script files. */
function runWatcher(env: NodeJS.ProcessEnv, onPhase: (phase: EngineInstallPhase, tail: string) => void,
  deadline: number, cancelled: () => boolean, engine: EngineId, jobId: string, plan = false): Promise<WinEnd> {
  const file = env.LAIR_INSTALL_FILE ?? '';
  const child = spawn(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeCommand(watcherScript(plan))], {
    cwd: tmpdir(), env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return finishWindowsChild(child, (tail, stage) => onPhase(stage, tail), deadline, cancelled, false, engine, jobId, {
    status: env.LAIR_INSTALL_STATUS ?? '',
    file,
  });
}

/** Download and run directly without a job object. Cancel with taskkill /T /F. Skip waiting for grandchildren after parent exit. */
async function runWindowsFallback(engine: EngineId, jobId: string, env: NodeJS.ProcessEnv, onPhase: (phase: EngineInstallPhase, tail: string) => void,
  deadline: number, cancelled: () => boolean, plan?: UpdatePlan): Promise<InstallResult> {
  const ps = systemPowerShellPath();
  if (plan) {
    // Run only the plan without downloading the official installer again.
    onPhase('installing', JOB_OBJECT_FALLBACK);
    const ran = await finishWindowsChild(spawn(plan.file, plan.args, {
      cwd: tmpdir(), env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    }), tail => onPhase('installing', tail), deadline, cancelled, true, plan.engine, jobId);
    return planResult(ran);
  }
  const download = "$ErrorActionPreference='Stop'; $url=$env:LAIR_INSTALL_URL; $file=$env:LAIR_INSTALL_FILE; if ([string]::IsNullOrWhiteSpace($url) -or [string]::IsNullOrWhiteSpace($file)) { exit 2 }; $body=Invoke-RestMethod -Uri $url; if ($null -eq $body) { exit 1 }; [System.IO.File]::WriteAllText($file, [string]$body); if (-not (Test-Path -LiteralPath $file) -or (Get-Item -LiteralPath $file).Length -lt 1) { exit 1 }";
  onPhase('receiving', JOB_OBJECT_FALLBACK);
  const received = await finishWindowsChild(spawn(ps, ['-NoProfile', '-NonInteractive', '-Command', download], {
    cwd: tmpdir(), env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }), tail => onPhase('receiving', tail), deadline, cancelled, true, engine, jobId);
  if (received.why === 'cancel' || received.why === 'timeout') return { ok: false, kind: received.why, ...detailOf(engine, received.why, received.snap), tail: received.snap.tail };
  if (received.code !== 0 || received.why === 'error') return { ok: false, kind: 'download', ...detailOf(engine, 'download', received.snap), tail: received.snap.tail };
  const execute = "$file=$env:LAIR_INSTALL_FILE; if ($env:LAIR_INSTALL_CODEX -eq '1') { $env:CODEX_NON_INTERACTIVE='1' }; $body=[System.IO.File]::ReadAllText($file); Invoke-Expression $body; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }";
  onPhase('installing', received.snap.tail);
  const ran = await finishWindowsChild(spawn(ps, ['-NoProfile', '-NonInteractive', '-Command', execute], {
    cwd: tmpdir(), env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }), tail => onPhase('installing', tail), deadline, cancelled, true, engine, jobId);
  if (ran.why === 'cancel' || ran.why === 'timeout') return { ok: false, kind: ran.why, ...detailOf(engine, ran.why, ran.snap), tail: ran.snap.tail };
  if (ran.code !== 0 || ran.why === 'error') return { ok: false, kind: 'execute', ...detailOf(engine, 'execute', ran.snap), tail: ran.snap.tail, raw: rawOf(ran.snap) };
  return { ok: true, kind: 'ok', detail: '', tail: ran.snap.tail };
}

interface WinWatch { status: string; file: string }

interface FileStat { size: number; mtimeMs: number; dev: number; ino: number }

interface FileTrack { pos: number; stat: FileStat }

function statFile(path: string): FileStat | undefined {
  try {
    const st = statSync(path);
    return { size: st.size, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino };
  } catch { return undefined; }
}

function fileReplaced(track: FileTrack, stat: FileStat): boolean {
  if (stat.size < track.pos) return true;
  if (stat.dev !== track.stat.dev || stat.ino !== track.stat.ino) return true;
  return false;
}

/** Read a bounded number of bytes from pos and advance it by the actual count. */
function readSlice(path: string, pos: number): { data: Buffer; next: number } {
  let fd: number | undefined;
  try {
    const size = statSync(path).size;
    if (size <= pos) return { data: Buffer.alloc(0), next: pos };
    const length = Math.min(OUTPUT_READ_BYTES, size - pos);
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(length);
    const got = readSync(fd, buf, 0, length, pos);
    return { data: buf.subarray(0, got), next: pos + got };
  } catch {
    return { data: Buffer.alloc(0), next: pos };
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* Already gone. */ } }
  }
}

/** Read one stage file incrementally within byteBudget. Return true if more bytes remain. */
function ingestOneStageFile(
  base: string,
  entry: { suffix: string; key: string },
  output: InstallOutput,
  tracks: Map<string, FileTrack>,
  byteBudget: { left: number },
): boolean {
  const path = `${base}.${entry.suffix}`;
  let track = tracks.get(entry.key);
  while (byteBudget.left > 0) {
    const stat = statFile(path);
    if (!stat) return false;
    if (!track) {
      track = { pos: 0, stat };
      tracks.set(entry.key, track);
    } else if (fileReplaced(track, stat)) {
      output.resetStream(entry.key);
      track = { pos: 0, stat };
      tracks.set(entry.key, track);
    }
    if (track.pos >= stat.size) return false;
    const part = readSlice(path, track.pos);
    track.pos = part.next;
    track.stat = stat;
    if (!part.data.length) return false;
    output.pushBytes(entry.key, part.data);
    byteBudget.left -= part.data.length;
  }
  const stat = statFile(path);
  return !!stat && !!track && track.pos < stat.size;
}

/** Read four stage files incrementally. Reset only the affected stream on replacement, shrinkage or dev/ino change. */
function ingestStageFiles(base: string, output: InstallOutput, tracks: Map<string, FileTrack>, byteBudget: { left: number }): void {
  for (const entry of STAGE_FILES) {
    ingestOneStageFile(base, entry, output, tracks, byteBudget);
    if (byteBudget.left <= 0) return;
  }
}

/** At finish, read all four files round-robin until EOF and stable size. Return true if over budget. */
async function drainStageFilesFinish(base: string, output: InstallOutput, tracks: Map<string, FileTrack>): Promise<boolean> {
  let totalRead = 0;
  const prevSizes = new Map<string, number>();
  while (totalRead < DRAIN_FINISH_MAX_BYTES) {
    let grew = false;
    let anyHasMore = false;
    for (const entry of STAGE_FILES) {
      const budget = { left: DRAIN_BYTES_PER_CALL };
      if (ingestOneStageFile(base, entry, output, tracks, budget)) anyHasMore = true;
      totalRead += DRAIN_BYTES_PER_CALL - budget.left;
      const stat = statFile(`${base}.${entry.suffix}`);
      const size = stat?.size ?? 0;
      if (prevSizes.get(entry.key) !== size) grew = true;
      prevSizes.set(entry.key, size);
    }
    if (!anyHasMore && !grew) break;
    await delay(0);
  }
  return totalRead >= DRAIN_FINISH_MAX_BYTES;
}

/** Only download and execute in the stage file indicate downloading and installing. Never infer stages from output words. */
function phaseOfStage(stage: string): EngineInstallPhase {
  return stage === 'execute' ? 'installing' : 'receiving';
}

function finishWindowsChild(child: ChildProcess, onTail: (tail: string, phase: EngineInstallPhase) => void, deadline: number, cancelled: () => boolean, treeKill: boolean, engine: EngineId, jobId: string, watch?: WinWatch): Promise<WinEnd> {
  const tracked = watchChild(engine, jobId, child);
  const output = new InstallOutput();
  const fileTracks = new Map<string, FileTrack>();
  const pull = () => {
    if (!watch) return;
    ingestStageFiles(watch.file, output, fileTracks, { left: DRAIN_BYTES_PER_CALL });
  };
  let sentTail = '';
  let sentPhase: EngineInstallPhase | '' = '';
  const emit = () => {
    const phase = watch ? phaseOfStage(readStage(watch.status)) : 'receiving';
    const tail = output.tail();
    if (tail === sentTail && phase === sentPhase) return;
    sentTail = tail;
    sentPhase = phase;
    onTail(tail, phase);
  };
  const publish = () => { pull(); emit(); };
  const add = (key: string) => (chunk: Buffer) => { output.pushBytes(key, chunk); emit(); };
  child.stdout?.on('data', add('pipe.out'));
  child.stderr?.on('data', add('pipe.err'));
  return new Promise(resolvePromise => {
    let settled = false;
    let stopping = false;
    const finish = async (value: Omit<WinEnd, 'snap'>) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      let omission = false;
      if (watch) omission = await drainStageFilesFinish(watch.file, output, fileTracks);
      output.flushDecoders();
      dropWatch(tracked);
      resolvePromise({ ...value, snap: buildSnap(output, omission) });
    };
    const stop = () => {
      if (stopping) return;
      stopping = true;
      const pid = child.pid;
      if (!pid) return;
      if (treeKill) spawn(taskkillExe(), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else { try { child.kill(); } catch { /* Already exited. */ } }
    };
    let abandoning = false;
    const timer = setInterval(() => {
      if (watch) publish();
      if (shutdownExpired()) {
        if (abandoning) return;
        abandoning = true;
        if (!stopping) {
          stopping = true;
          const pid = child.pid;
          if (pid && process.platform === 'win32') spawn(taskkillExe(), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          else if (pid) { try { child.kill(); } catch { /* Already exited. */ } }
        }
        void (async () => {
          await delay(300);
          if (child.pid) abandonProc(child.pid);
          void finish({ code: null, why: 'cancel' });
        })();
        return;
      }
      if (cancelled()) { stop(); }
      else if (Date.now() >= deadline) { stop(); }
    }, 200);
    child.once('error', () => { void finish({ code: null, why: 'error' }); });
    child.once('close', code => {
      if (watch) { pull(); emit(); }
      const why = cancelled() ? 'cancel' : Date.now() >= deadline || code === 99 ? 'timeout' : 'ok';
      void finish({ code, why });
    });
  });
}

function mapWindows(engine: EngineId, ended: WinEnd, stage: string, plan = false): InstallResult {
  if (plan) return planResult(ended);
  if (ended.why === 'cancel' || ended.why === 'timeout') return { ok: false, kind: ended.why, ...detailOf(engine, ended.why, ended.snap), tail: ended.snap.tail };
  if (ended.code === 0 && ended.why === 'ok') return { ok: true, kind: 'ok', detail: '', tail: ended.snap.tail };
  const kind = stage === 'download' || stage === '' ? 'download' : 'execute';
  return { ok: false, kind, ...detailOf(engine, kind, ended.snap), tail: ended.snap.tail, raw: rawOf(ended.snap) };
}

/** Convert plan completion to a result without installer-specific download errors or manual install commands. */
function planResult(ended: ChildEnd | WinEnd): InstallResult {
  const tail = ended.snap.tail;
  if (ended.why === 'cancel') return { ok: false, kind: 'cancel', detail: '업데이트를 취소했어.', detailI18n: wire('wireEngine.update.cancelled'), tail };
  if (ended.why === 'timeout') return { ok: false, kind: 'timeout', detail: '업데이트가 10분을 넘겼어.', detailI18n: wire('wireEngine.update.timeout'), tail };
  if (ended.code === 0 && ended.why === 'ok') return { ok: true, kind: 'ok', detail: '', tail };
  const lines = lastLines(tail, 3);
  return { ok: false, kind: 'execute', detail: lines ? `실행 실패.\n${lines}` : '실행 실패.', detailI18n: wire('wireEngine.update.failed', { lines: lines ? `\n${lines}` : '' }), tail, raw: rawOf(ended.snap) };
}

const BUSY_OUTPUT = /EBUSY|being used by another process|sharing violation/i;
const PERMISSION_OUTPUT = /EACCES|EPERM|permission denied/i;

/** Classify update failures from output without assuming a permission issue. Return manual commands separately from messages. */
export function classifyUpdateFailure(result: InstallResult, command?: string): { detail: string; detailI18n?: WireText; command?: string } {
  const same = { detail: result.detail, ...(result.detailI18n ? { detailI18n: result.detailI18n } : {}) };
  if (result.ok || result.kind === 'cancel' || result.kind === 'timeout') return same;
  const text = `${result.raw ?? ''}\n${result.tail}\n${result.detail}`;
  if (BUSY_OUTPUT.test(text)) return { detail: '이 엔진이 다른 곳(터미널·데스크톱 앱)에서 실행 중이라 파일을 바꾸지 못했어. 그 프로그램을 끈 뒤 다시 눌러 줘.', detailI18n: wire('wireEngine.update.busy') };
  if (PERMISSION_OUTPUT.test(text)) return { detail: '설치 폴더에 쓸 권한이 없거나 다른 프로그램이 파일을 잡고 있어. 아래 명령을 직접 실행해 줘.', detailI18n: wire('wireEngine.update.permission'), ...(command ? { command } : {}) };
  return same;
}

/** Overlay plan variables on the parent environment. Remove earlier case-insensitive matches on Windows to avoid duplicate Path and PATH keys. */
function mergePlanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(extra)) {
    if (process.platform === 'win32') {
      for (const existing of Object.keys(env)) if (existing !== key && existing.toUpperCase() === key.toUpperCase()) delete env[existing];
    }
    env[key] = value;
  }
  return env;
}


/**
 * Start installation. The returned promise resolves after the owned child exits.
 * The caller returns the job ID immediately and the backend retains the promise.
 * Keep temporary files only in this job's directory and delete it on completion.
 */
export function runEngineInstall(engine: EngineId, jobId: string, onPhase: (phase: EngineInstallPhase, tail: string) => void, onStuck: () => void, extraEnv: Record<string, string> = {}): InstallHandle {
  if (NPM_INSTALL[engine]) {
    const win = process.platform === 'win32';
    const pathApi = win ? win32 : posix;
    const env = { ...process.env, ...extraEnv };
    const folders = [...(env.PATH ?? env.Path ?? '').split(win ? ';' : ':'), ...(win ? [] : ['/opt/homebrew/bin', '/usr/local/bin'])].filter(Boolean);
    let file: string | undefined; let prefix: string[] = []; let nodeFolder: string | undefined;
    for (const folder of folders) {
      const node = pathApi.join(folder, win ? 'node.exe' : 'node');
      const cli = win ? pathApi.join(folder, 'node_modules', 'npm', 'bin', 'npm-cli.js') : pathApi.join(folder, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
      try { if (statSync(node).isFile() && statSync(cli).isFile()) { file = node; prefix = [cli]; nodeFolder = folder; break; } } catch { /* Next candidate. */ }
      if (!win) { const npm = pathApi.join(folder, 'npm'); try { if (statSync(npm).isFile()) { file = npm; nodeFolder = folder; break; } } catch { /* Next candidate. */ } }
    }
    if (!file || !nodeFolder) return { cancel: () => {}, done: Promise.resolve({ ok: false, kind: 'execute', detail: 'npm을 찾지 못했습니다. 터미널에서 설치 명령을 실행하세요.', detailI18n: wire('wireEngine.install.npmNotFound'), tail: '', command: manualInstallCommand(engine) }) };
    const pathKey = win ? Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'Path' : 'PATH';
    const plan: UpdatePlan = { engine, file, args: [...prefix, 'install', '-g', `--allow-scripts=${NPM_INSTALL[engine]}`, NPM_INSTALL[engine]!], env: { ...extraEnv, [pathKey]: `${nodeFolder}${win ? ';' : ':'}${env[pathKey] ?? ''}` }, installer: false, command: manualInstallCommand(engine) };
    return startJob(engine, jobId, '', (dir, deadline, cancelled) => win ? runWindows(engine, jobId, dir, onPhase, deadline, cancelled, {}, plan) : runPlanMac(plan, jobId, onPhase, deadline, cancelled, onStuck));
  }
  return startJob(engine, jobId, '', (dir, deadline, cancelled) => process.platform === 'win32'
    ? runWindows(engine, jobId, dir, onPhase, deadline, cancelled, extraEnv)
    : runMac(engine, jobId, dir, onPhase, deadline, cancelled, onStuck, extraEnv));
}

/**
 * Start an engine update from a single plan.
 * Rerun official Codex and Grok installers with the plan environment via the install flow. Otherwise run the file and arguments without a shell
 * (process group on macOS/Linux, supervised Start-Process on Windows). Reuse installer output tails, cancellation, ten-minute timeout and leftover handling.
 * Classify failures in the result with classifyUpdateFailure.
 */
export function runEngineUpdate(plan: UpdatePlan, jobId: string, onPhase: (phase: EngineInstallPhase, tail: string) => void, onStuck: () => void): InstallHandle {
  const engine = plan.engine;
  const handle = plan.installer
    ? startJob(engine, jobId, 'update ', (dir, deadline, cancelled) => process.platform === 'win32'
      ? runWindows(engine, jobId, dir, onPhase, deadline, cancelled, plan.env)
      : runMac(engine, jobId, dir, onPhase, deadline, cancelled, onStuck, plan.env))
    : startJob(engine, jobId, 'update ', (dir, deadline, cancelled) => process.platform === 'win32'
      ? runWindows(engine, jobId, dir, onPhase, deadline, cancelled, {}, plan)
      : runPlanMac(plan, jobId, onPhase, deadline, cancelled, onStuck));
  const wording = (result: InstallResult): { detail: string; detailI18n?: WireText; command?: string } => result.kind === 'cancel' ? { detail: '업데이트를 취소했어.', detailI18n: wire('wireEngine.update.cancelled') }
    : result.kind === 'timeout' ? { detail: '업데이트가 10분을 넘겼어.', detailI18n: wire('wireEngine.update.timeout') } : classifyUpdateFailure(result, plan.command);
  return { cancel: handle.cancel, done: handle.done.then(result => result.ok ? result : { ...result, ...wording(result) }) };
}

/** Run the plan in a new macOS/Linux process group without a shell. */
async function runPlanMac(plan: UpdatePlan, jobId: string, onPhase: (phase: EngineInstallPhase, tail: string) => void, deadline: number, cancelled: () => boolean, onStuck: () => void): Promise<InstallResult> {
  onPhase('installing', '');
  const hold: { current?: ChildProcess } = {};
  const ran = await runGrouped(plan.file, plan.args, mergePlanEnv(plan.env), text => onPhase('installing', text), deadline, cancelled, hold, onStuck, plan.engine, jobId);
  return planResult(ran);
}

/** Job with its own directory, ten-minute timeout, logging and cancellation handle. The promise resolves after the owned child exits. */
function startJob(engine: EngineId, jobId: string, tag: string, run: (dir: string, deadline: number, cancelled: () => boolean) => Promise<InstallResult>): InstallHandle {
  let cancelled = false;
  let dir = '';
  try {
    const deadline = Date.now() + LIMIT_MS;
    dir = jobDir(jobId);
    installLog(engine, `${tag}start`);
    const done = run(dir, deadline, () => cancelled)
      .then(result => {
        if (abandonedJobs.delete(jobId)) return result;
        installLog(engine, `${tag}${result.ok ? 'done' : `fail ${result.kind}`}`);
        return result;
      })
      .catch(error => {
        abandonedJobs.delete(jobId);
        const text = sanitizeDisplayText(error instanceof Error ? error.message : String(error));
        installLog(engine, `${tag}fail execute`);
        return { ok: false, kind: 'execute' as const, detail: `실행 실패. ${text}`, detailI18n: wire('wireEngine.install.fail.execute', { lines: ` ${text}` }), tail: '' };
      })
      .finally(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Already gone. */ } });
    return { cancel: () => { cancelled = true; installLog(engine, `${tag}cancel`); }, done };
  } catch (error) {
    if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Already gone. */ } }
    const text = sanitizeDisplayText(error instanceof Error ? error.message : String(error));
    if (error instanceof WireError) throw error;
    const sentence = `${tag ? '업데이트' : '설치'} 작업을 시작하지 못했어. ${text}`;
    throw new WireError(wire(tag ? 'wireEngine.update.startFailed' : 'wireEngine.install.startFailed', { text }), sentence);
  }
}

/** Key and arguments for notFoundDetail. The service stores them alongside detail. */
export function notFoundWire(engine: EngineId, tail: string): WireText {
  const line = lastLines(tail, 1);
  return wire('wireEngine.install.notFound', { name: ENGINE_LABELS[engine], line: line ? ` ${line}` : '' });
}

export function notFoundDetail(engine: EngineId, tail: string): string {
  const line = lastLines(tail, 1);
  return `${ENGINE_LABELS[engine]} 설치기는 끝났지만 실행 파일을 찾지 못했어.${line ? ` ${line}` : ''}`;
}
